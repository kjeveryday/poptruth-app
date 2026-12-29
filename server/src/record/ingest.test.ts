// ── Ingest tests ─────────────────────────────────────────────────────────────
//
// RecordIngest covers prds/session-record.md §4.1-4.2, §4.7, §5 (write-failure and
// gap rows), and acceptance 2/3/10. No real waiting anywhere — the reorder-window
// scheduler and the backoff timer are both injected fakes.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope, EventType, PayloadFor } from '../core/envelope.ts';
import type { EventLogStore, RecordAlert, SessionListQuery, SessionSummary } from './types.ts';
import { SqliteEventLogStore } from './log-store.ts';
import { RecordIngest, type Scheduler, type SchedulerHandle, type BusLike } from './ingest.ts';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import { rerunSessionId } from '../core/ids.ts';
import type { TimerFn } from '../feed/ingest/backoff.ts';

// ── Test doubles ─────────────────────────────────────────────────────────────

/** Resolves instantly regardless of requested delay — no real waiting for backoff. */
const instantTimer: TimerFn = async () => {};

/** Manually-advanced scheduler standing in for the reorder-window gap timer. */
class FakeScheduler implements Scheduler {
  #now = 0;
  #pending: { dueAt: number; fn: () => void }[] = [];

  after(ms: number, fn: () => void): SchedulerHandle {
    const entry = { dueAt: this.#now + ms, fn };
    this.#pending.push(entry);
    return {
      cancel: () => {
        const i = this.#pending.indexOf(entry);
        if (i >= 0) this.#pending.splice(i, 1);
      },
    };
  }

  /** Advance the clock and synchronously fire anything now due, including timers
   *  armed by callbacks that fire during this same advance. */
  advance(ms: number): void {
    this.#now += ms;
    for (;;) {
      const idx = this.#pending.findIndex((e) => e.dueAt <= this.#now);
      if (idx === -1) return;
      const [entry] = this.#pending.splice(idx, 1);
      entry?.fn();
    }
  }
}

/**
 * A minimal bus double. Real `SessionBus` assigns seq and delivers to subscribers
 * synchronously and atomically, so it can never actually hand `onAll` an
 * out-of-order sequence (see the note in ingest.ts). `deliver()` bypasses that to
 * simulate arrival order the real bus's contract forbids, for the reordering tests.
 */
class FakeBus implements BusLike {
  readonly sessionId: string;
  #seq: number;
  readonly #subscribers = new Set<(e: Envelope) => void>();
  readonly emitted: Envelope[] = [];

  constructor(sessionId: string, startSeq = 0) {
    this.sessionId = sessionId;
    this.#seq = startSeq;
  }

  get seq(): number {
    return this.#seq;
  }

  onAll(fn: (e: Envelope) => void): () => void {
    this.#subscribers.add(fn);
    return () => this.#subscribers.delete(fn);
  }

  emit<T extends EventType>(type: T, payload: PayloadFor<T>, mediaTs = 0): Envelope<T> {
    const event = {
      v: 1,
      id: `evt_${type}_${this.#seq + 1}`,
      session_id: this.sessionId,
      type,
      seq: ++this.#seq,
      emitted_at: '2026-07-30T20:00:00.000Z',
      media_ts: mediaTs,
      payload,
    } as Envelope<T>;
    this.emitted.push(event);
    this.#deliver(event);
    return event;
  }

  /** Test-only: hand a pre-built envelope straight to subscribers. */
  deliver(event: Envelope): void {
    if (event.seq > this.#seq) this.#seq = event.seq;
    this.#deliver(event);
  }

  #deliver(event: Envelope): void {
    for (const fn of [...this.#subscribers]) fn(event);
  }
}

/** In-memory EventLogStore double with a controllable failure count, for the
 *  write-failure/backoff/alert tests without touching real SQLite. */
class FakeStore implements EventLogStore {
  readonly events: Envelope[] = [];
  appendCalls = 0;
  /** How many upcoming append() calls should throw before succeeding. */
  failNext = 0;
  onAppend?: (event: Envelope) => void;

  append(event: Envelope): void {
    this.appendCalls++;
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('simulated write failure');
    }
    this.onAppend?.(event);
    this.events.push(event);
  }

  getEvents(sessionId: string): Envelope[] {
    return this.events.filter((e) => e.session_id === sessionId).sort((a, b) => a.seq - b.seq);
  }

  listSessions(_query?: SessionListQuery): SessionSummary[] {
    return [];
  }

  lastContiguousSeq(sessionId: string): number {
    const seqs = this.events
      .filter((e) => e.session_id === sessionId)
      .map((e) => e.seq)
      .sort((a, b) => a - b);
    let expected = 1;
    for (const s of seqs) {
      if (s === expected) expected++;
      else if (s > expected) break;
    }
    return expected - 1;
  }

  close(): void {}
}

function makeEnvelope(sessionId: string, seq: number, mediaTs = seq): Envelope {
  return {
    v: 1,
    id: `evt_${sessionId}_${seq}`,
    session_id: sessionId,
    type: 'utterance',
    seq,
    emitted_at: '2026-07-30T20:00:00.000Z',
    media_ts: mediaTs,
    payload: {
      text: `utterance ${seq}`,
      speaker: { diarization_id: 0, roster_id: 'spk_A', label: 'Harris', binding: 'auto' },
      media_ts_start: mediaTs,
      media_ts_end: mediaTs + 1,
      asr_confidence: 0.9,
      low_confidence_spans: [],
      suppressed: false,
    },
  } as Envelope;
}

function makeRealBus(sessionId = 'ses_A'): { bus: SessionBus; clock: ManualMediaClock } {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId, clock, onSubscriberError: () => {} });
  return { bus, clock };
}

// ── Out-of-order arrival ──────────────────────────────────────────────────────

describe('out-of-order arrival (4.2 rule 7)', () => {
  test('buffers arrivals ahead of the expected seq and writes everything in seq order', async () => {
    const bus = new FakeBus('ses_A');
    const store = new FakeStore();
    const scheduler = new FakeScheduler();
    const ingest = new RecordIngest(bus, store, { scheduler, timer: instantTimer, reorderWindowMs: 100 });
    ingest.start();

    // Arrival order: 2, 1, 3 — seq 1 fills the hole before the reorder window closes.
    bus.deliver(makeEnvelope('ses_A', 2));
    bus.deliver(makeEnvelope('ses_A', 1));
    bus.deliver(makeEnvelope('ses_A', 3));

    await ingest.flush();

    assert.deepEqual(
      store.events.map((e) => e.seq),
      [1, 2, 3],
      'writes must land in seq order regardless of arrival order',
    );
    // No gap should have been declared — the hole filled well inside the window.
    assert.ok(!store.events.some((e) => e.type === 'record.gap_detected'));
  });
});

// ── Gap detection ────────────────────────────────────────────────────────────

describe('gap detection (4.2 rule 8, acceptance 2)', () => {
  test('a gap past the reorder window emits record.gap_detected, alerts, and ingestion continues', async () => {
    const bus = new FakeBus('ses_A');
    const store = new FakeStore();
    const scheduler = new FakeScheduler();
    const alerts: RecordAlert[] = [];
    const ingest = new RecordIngest(bus, store, {
      scheduler,
      timer: instantTimer,
      reorderWindowMs: 100,
      alertSink: (a) => alerts.push(a),
    });
    ingest.start();

    // seq 1 never arrives. seq 2 arrives and waits on the hole.
    bus.deliver(makeEnvelope('ses_A', 2));
    await ingest.flush();
    assert.equal(store.events.length, 0, 'seq 2 must not be written while seq 1 might still fill in');

    scheduler.advance(100); // the reorder window closes without seq 1 ever showing up
    await ingest.flush();

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.kind, 'gap_detected');
    assert.equal(alerts[0]?.session_id, 'ses_A');
    assert.match(alerts[0]?.detail ?? '', /expected seq 1/);

    const gapEvent = store.events.find((e) => e.type === 'record.gap_detected');
    assert.ok(gapEvent, 'the gap must be recorded as its own durable event, per docs/event-vocabulary.md');
    assert.deepEqual(gapEvent?.payload, { expected_seq: 1, detected_at_seq: 2 });
    assert.ok(
      store.events.some((e) => e.seq === 2),
      'the event that was waiting behind the hole must still be written once the gap is declared',
    );

    // §5: keep accepting events after a gap — never stop.
    const nextSeq = bus.seq + 1;
    bus.deliver(makeEnvelope('ses_A', nextSeq));
    await ingest.flush();
    assert.ok(store.events.some((e) => e.seq === nextSeq), 'ingestion must continue after the gap');
  });

  test('a gap that fills within the window never fires an alert', async () => {
    const bus = new FakeBus('ses_A');
    const store = new FakeStore();
    const scheduler = new FakeScheduler();
    const alerts: RecordAlert[] = [];
    const ingest = new RecordIngest(bus, store, {
      scheduler,
      timer: instantTimer,
      reorderWindowMs: 100,
      alertSink: (a) => alerts.push(a),
    });
    ingest.start();

    bus.deliver(makeEnvelope('ses_A', 2));
    await ingest.flush();
    scheduler.advance(50); // still inside the window
    bus.deliver(makeEnvelope('ses_A', 1));
    await ingest.flush();
    scheduler.advance(100); // whatever timer was armed should have been cancelled

    assert.equal(alerts.length, 0);
    assert.deepEqual(
      store.events.map((e) => e.seq),
      [1, 2],
    );
  });
});

// ── Interim channel ──────────────────────────────────────────────────────────

describe('interim channel (4.1 rule 5)', () => {
  test('publishing an interim transcript writes nothing to the store', async () => {
    const { bus } = makeRealBus();
    const store = new SqliteEventLogStore(':memory:');
    const ingest = new RecordIngest(bus, store, { timer: instantTimer });
    ingest.start();

    bus.publishInterim('unstable partial text', 'Harris');
    await ingest.flush();

    assert.equal(store.getEvents('ses_A').length, 0);
    store.close();
  });
});

// ── Non-blocking writes ──────────────────────────────────────────────────────

describe('async writes never block the emitter (4.1 rule 3, §6)', () => {
  test('bus.emit() returns before the write lands', async () => {
    const { bus, clock } = makeRealBus();
    clock.advanceTo(5);
    const store = new FakeStore();
    let appended = false;
    store.onAppend = () => {
      appended = true;
    };
    const ingest = new RecordIngest(bus, store, { timer: instantTimer });
    ingest.start();

    bus.emit('session.created', { title: 'T', source_type: 'file', language: 'en', roster: [] });
    assert.equal(appended, false, 'append must not happen synchronously during emit()');

    await ingest.flush();
    assert.equal(appended, true);
  });
});

// ── Write failure / retry / permanent alert ──────────────────────────────────

describe('write failure retried with backoff (4.1 rule 4, §5)', () => {
  test('retries on failure, succeeds, and never propagates to the emitter', async () => {
    const { bus } = makeRealBus();
    const store = new FakeStore();
    store.failNext = 2; // first two attempts throw, third succeeds
    const alerts: RecordAlert[] = [];
    const ingest = new RecordIngest(bus, store, {
      timer: instantTimer,
      backoffOptions: { baseMs: 1, factor: 1, jitterRatio: 0, ceiling: 8 },
      alertSink: (a) => alerts.push(a),
    });
    ingest.start();

    assert.doesNotThrow(() => {
      bus.emit('session.created', { title: 'T', source_type: 'file', language: 'en', roster: [] });
    });

    await ingest.flush();

    assert.equal(store.events.length, 1);
    assert.equal(store.appendCalls, 3);
    assert.equal(alerts.length, 0, 'a write that eventually succeeds must not alert');
  });

  test('a permanently failing write is logged, alerted, and does not block the live path', async () => {
    const { bus } = makeRealBus();
    const store = new FakeStore();
    store.failNext = Infinity;
    const alerts: RecordAlert[] = [];
    const ingest = new RecordIngest(bus, store, {
      timer: instantTimer,
      backoffOptions: { baseMs: 1, factor: 1, jitterRatio: 0, ceiling: 3 },
      alertSink: (a) => alerts.push(a),
    });
    ingest.start();

    assert.doesNotThrow(() => {
      bus.emit('session.created', { title: 'T', source_type: 'file', language: 'en', roster: [] });
    });

    await ingest.flush();

    assert.equal(store.events.length, 0, 'the failing write never lands');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.kind, 'write_failed');
  });
});

// ── Restart / resume ─────────────────────────────────────────────────────────

describe('restart resumes from lastContiguousSeq (acceptance 3)', () => {
  test('killing and restarting the record loses only the down-window events, and reports the gap', async () => {
    const { bus } = makeRealBus();
    const store = new SqliteEventLogStore(':memory:');

    const ingest1 = new RecordIngest(bus, store, { timer: instantTimer });
    ingest1.start();
    bus.emit('session.created', { title: 'T', source_type: 'file', language: 'en', roster: [] }); // seq 1
    bus.emit('session.started', { started_at: '2026-07-30T20:00:00.000Z', source_type: 'file' }); // seq 2
    await ingest1.flush();
    assert.equal(store.lastContiguousSeq('ses_A'), 2);

    // "Kill" the record: stop the old ingest without flushing further, then something
    // is emitted while nobody is listening — this is genuinely lost, modeling a crash.
    ingest1.stop();
    bus.emit('turn.changed', { from_roster_id: null, to_roster_id: 'spk_A' }); // seq 3 — lost forever

    // "Restart": a fresh ingest against the same durable store resumes from where the
    // store left off, not from zero.
    const scheduler = new FakeScheduler();
    const alerts: RecordAlert[] = [];
    const ingest2 = new RecordIngest(bus, store, {
      scheduler,
      timer: instantTimer,
      reorderWindowMs: 50,
      alertSink: (a) => alerts.push(a),
    });
    assert.equal(ingest2.nextExpectedSeq, 3, 'must resume immediately after the last contiguous seq');
    ingest2.start();

    bus.emit('utterance', {
      text: 'a real utterance after restart',
      speaker: { diarization_id: 0, roster_id: 'spk_A', label: 'Harris', binding: 'auto' },
      media_ts_start: 0,
      media_ts_end: 1,
      asr_confidence: 0.9,
      low_confidence_spans: [],
      suppressed: false,
    }); // seq 4 — arrives ahead of the permanently-missing seq 3

    await ingest2.flush();
    scheduler.advance(50); // reorder window closes; seq 3 is declared gone for good
    await ingest2.flush();

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.kind, 'gap_detected');
    assert.match(alerts[0]?.detail ?? '', /expected seq 3/);

    const all = store.getEvents('ses_A');
    assert.deepEqual(
      all.map((e) => e.seq),
      [1, 2, 4, 5], // 3 is permanently missing; 5 is the record.gap_detected event itself
    );
    assert.equal(store.lastContiguousSeq('ses_A'), 2, 'contiguity can never repair past a genuine loss');

    const [summary] = store.listSessions();
    assert.equal(summary?.has_gaps, true);
    store.close();
  });
});

// ── Re-runs ──────────────────────────────────────────────────────────────────

describe('re-runs (4.7 rules 27-28, acceptance 10)', () => {
  test('a re-run is recorded under its own session id and never touches the original', async () => {
    const store = new SqliteEventLogStore(':memory:');

    const { bus: liveBus } = makeRealBus('ses_ORIGINAL');
    const liveIngest = new RecordIngest(liveBus, store, { timer: instantTimer });
    liveIngest.start();
    liveBus.emit('session.created', { title: 'Live', source_type: 'file', language: 'en', roster: [] });
    liveBus.emit('utterance', {
      text: 'said on the live broadcast',
      speaker: { diarization_id: 0, roster_id: 'spk_A', label: 'Harris', binding: 'auto' },
      media_ts_start: 0,
      media_ts_end: 1,
      asr_confidence: 0.9,
      low_confidence_spans: [],
      suppressed: false,
    });
    await liveIngest.flush();

    const rerunSessionIdValue = rerunSessionId('ses_ORIGINAL', 1);
    const { bus: rerunBus } = makeRealBus(rerunSessionIdValue);
    const rerunIngest = new RecordIngest(rerunBus, store, { timer: instantTimer });
    rerunIngest.start();
    rerunBus.emit('session.created', {
      title: 'Re-run',
      source_type: 'file',
      language: 'en',
      roster: [],
    });
    rerunBus.emit('verdict', {
      claim: 'a claim only the re-run produced',
      verdict: 'FALSE',
      explanation: 'reprocessed with a corrected model',
      speaker_roster_id: null,
      source_utterance_ids: [],
      sources: [],
      panel: { outcome: 'unanimous', lens_verdicts: {} },
      confidence: 0.8,
      confidence_label: 'HIGH',
    });
    await rerunIngest.flush();

    const originalEvents = store.getEvents('ses_ORIGINAL');
    const rerunEvents = store.getEvents(rerunSessionIdValue);

    assert.equal(originalEvents.length, 2, 'the original session must be exactly what it was before the re-run');
    assert.equal(rerunEvents.length, 2);
    assert.ok(!originalEvents.some((e) => e.type === 'verdict'), 're-run output must never land in the original log');
    assert.equal(rerunSessionIdValue, 'ses_ORIGINAL.r1');

    store.close();
  });
});
