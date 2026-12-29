// ── Bus tests ─────────────────────────────────────────────────────────────────
//
// Two properties here are non-negotiables from CLAUDE.md and prds/live-event-feed.md,
// not merely nice behavior:
//   - seq is gapless within a session. A gap is a defect, not a warning. (§6)
//   - a re-run is incapable of reaching the live bus. (4.3 rule 12)

import test from 'node:test';
import assert from 'node:assert/strict';

import { BusRegistry, SessionBus } from './bus.ts';
import { ManualMediaClock } from './clock.ts';
import { ENVELOPE_VERSION, type Envelope } from './envelope.ts';
import { rerunSessionId, isRerunSessionId, newId, originalSessionIdOf } from './ids.ts';

function makeBus(sessionId = 'ses_TEST'): { bus: SessionBus; clock: ManualMediaClock } {
  const clock = new ManualMediaClock();
  const bus = new SessionBus({ sessionId, clock, onSubscriberError: () => {} });
  return { bus, clock };
}

// ── Envelope shape ──────────────────────────────────────────────────────────

test('emit produces the envelope shape the whole system shares', () => {
  const { bus, clock } = makeBus();
  clock.start();
  clock.advanceTo(1834.22);

  const evt = bus.emit('session.started', {
    started_at: '2026-07-30T20:00:00.000Z',
    source_type: 'rtmp',
  });

  assert.equal(evt.v, ENVELOPE_VERSION);
  assert.equal(evt.session_id, 'ses_TEST');
  assert.equal(evt.type, 'session.started');
  assert.equal(evt.seq, 1);
  assert.equal(evt.media_ts, 1834.22);
  assert.match(evt.id, /^evt_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.match(evt.emitted_at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
});

test('an explicit media_ts overrides the clock — utterances use ASR word timings, not arrival time', () => {
  const { bus, clock } = makeBus();
  clock.start();
  clock.advanceTo(500);

  const evt = bus.emit(
    'utterance',
    {
      text: 'inflation peaked at 9.1 percent in 2022',
      speaker: { diarization_id: 0, roster_id: null, label: 'Unknown', binding: 'unbound' },
      media_ts_start: 1834.22,
      media_ts_end: 1839.1,
      asr_confidence: 0.94,
      low_confidence_spans: [],
      suppressed: false,
    },
    1834.22,
  );

  assert.equal(evt.media_ts, 1834.22, 'arrival time drifts under load; word timings do not');
});

test('envelopes are frozen — a consumer cannot mutate the record', () => {
  const { bus } = makeBus();
  const evt = bus.emit('producer.killed_all', {});
  assert.throws(() => {
    (evt as unknown as { seq: number }).seq = 99;
  }, TypeError);
});

// ── Gapless seq ─────────────────────────────────────────────────────────────

test('seq starts at 1 and is gapless across many emits', () => {
  const { bus } = makeBus();
  const seen: number[] = [];
  bus.onAll((e) => seen.push(e.seq));

  for (let i = 0; i < 500; i++) {
    bus.emit('pipeline.stage', { track: 'verdict', stage: 'done', detail: '', claim_ref: null });
  }

  assert.equal(seen.length, 500);
  assert.equal(seen[0], 1);
  assert.deepEqual(
    seen,
    seen.map((_, i) => i + 1),
  );
});

test('a throwing subscriber does not put a gap in seq or starve other subscribers', () => {
  const clock = new ManualMediaClock();
  const errors: string[] = [];
  const bus = new SessionBus({
    sessionId: 'ses_TEST',
    clock,
    onSubscriberError: (r) => errors.push(r.event_type),
  });

  const good: number[] = [];
  bus.onAll(() => {
    throw new Error('consumer bug');
  });
  bus.onAll((e) => good.push(e.seq));

  bus.emit('producer.killed_all', {});
  bus.emit('producer.killed_all', {});

  assert.deepEqual(good, [1, 2], 'a consumer bug must not become a hole in the log');
  assert.deepEqual(errors, ['producer.killed_all', 'producer.killed_all']);
});

test('unsubscribing mid-delivery does not skip an already-scheduled subscriber', () => {
  const { bus } = makeBus();
  const hits: string[] = [];
  const offB = bus.onAll(() => hits.push('b'));
  bus.onAll(() => {
    hits.push('a');
    offB();
  });

  bus.emit('producer.killed_all', {});
  assert.deepEqual(hits, ['b', 'a']);
});

// ── Subscription routing ────────────────────────────────────────────────────

test('typed subscription receives only its type; onAll receives everything', () => {
  const { bus } = makeBus();
  const utterances: Envelope<'utterance'>[] = [];
  const all: string[] = [];

  bus.on('utterance', (e) => utterances.push(e));
  bus.onAll((e) => all.push(e.type));

  bus.emit('turn.changed', { from_roster_id: null, to_roster_id: 'spk_1' });
  bus.emit('utterance', {
    text: 'hello',
    speaker: { diarization_id: 0, roster_id: 'spk_1', label: 'Harris', binding: 'auto' },
    media_ts_start: 1,
    media_ts_end: 2,
    asr_confidence: 0.99,
    low_confidence_spans: [],
    suppressed: false,
  });

  assert.equal(utterances.length, 1);
  assert.equal(utterances[0]?.payload.text, 'hello');
  assert.deepEqual(all, ['turn.changed', 'utterance']);
});

test('emit after close throws rather than silently dropping an event', () => {
  const { bus } = makeBus();
  bus.close();
  assert.throws(() => bus.emit('producer.killed_all', {}), /emit after close/);
});

// ── Interim channel ─────────────────────────────────────────────────────────

test('interim transcripts carry no seq and never reach durable subscribers', () => {
  const { bus } = makeBus();
  const durable: string[] = [];
  const ticker: string[] = [];

  bus.onAll((e) => durable.push(e.type));
  bus.onInterim((t) => ticker.push(t.text));

  bus.publishInterim('inflation peaked at nine', 'Harris');
  bus.publishInterim('inflation peaked at nine point one', 'Harris');

  assert.deepEqual(ticker, ['inflation peaked at nine', 'inflation peaked at nine point one']);
  assert.deepEqual(durable, [], 'analysis tracks must never see unstable text');
  assert.equal(bus.seq, 0, 'the interim channel does not consume seq');
});

test('a throwing interim subscriber cannot disturb the durable bus', () => {
  const { bus } = makeBus();
  bus.onInterim(() => {
    throw new Error('ticker bug');
  });
  assert.doesNotThrow(() => bus.publishInterim('partial', 'Harris'));
  assert.equal(bus.emit('producer.killed_all', {}).seq, 1);
});

// ── Re-run isolation (4.3 rule 12) ──────────────────────────────────────────

test('a re-run session id is derived from the original and leaves it intact', () => {
  const original = 'ses_01J8X2A0';
  const rerun = rerunSessionId(original, 1);

  assert.equal(rerun, 'ses_01J8X2A0.r1');
  assert.ok(isRerunSessionId(rerun));
  assert.ok(!isRerunSessionId(original));
  assert.equal(originalSessionIdOf(rerun), original);
});

test('the registry refuses to open a re-run as the live bus', () => {
  const registry = new BusRegistry();
  const rerun = new SessionBus({
    sessionId: rerunSessionId('ses_A', 1),
    clock: new ManualMediaClock(),
  });

  assert.throws(() => registry.openLive(rerun), /refusing to open re-run/);
  assert.equal(registry.live, null);
});

test('the registry refuses a second live session while one is running', () => {
  const registry = new BusRegistry();
  registry.openLive(new SessionBus({ sessionId: 'ses_A', clock: new ManualMediaClock() }));

  assert.throws(
    () => registry.openLive(new SessionBus({ sessionId: 'ses_B', clock: new ManualMediaClock() })),
    /ses_A is already live/,
  );
});

test('a re-run emits nothing onto the live bus — structural, not a policy toggle', () => {
  const registry = new BusRegistry();
  const live = registry.openLive(
    new SessionBus({ sessionId: 'ses_A', clock: new ManualMediaClock() }),
  );
  const rerun = registry.openRerun(
    new SessionBus({ sessionId: rerunSessionId('ses_A', 1), clock: new ManualMediaClock() }),
  );

  const overlaySaw: string[] = [];
  live.onAll((e) => overlaySaw.push(e.type));

  for (let i = 0; i < 50; i++) {
    rerun.emit('utterance', {
      text: `replayed ${i}`,
      speaker: { diarization_id: 0, roster_id: null, label: 'Unknown', binding: 'unbound' },
      media_ts_start: i,
      media_ts_end: i + 1,
      asr_confidence: 0.9,
      low_confidence_spans: [],
      suppressed: false,
    });
  }

  assert.equal(overlaySaw.length, 0, 'a background re-run must be incapable of reaching the overlay');
  assert.equal(rerun.seq, 50, 'the re-run still keeps its own gapless sequence');
  assert.equal(live.seq, 0);
});

test('closing the live session does not close a running re-run', () => {
  const registry = new BusRegistry();
  registry.openLive(new SessionBus({ sessionId: 'ses_A', clock: new ManualMediaClock() }));
  const rerun = registry.openRerun(
    new SessionBus({ sessionId: rerunSessionId('ses_A', 1), clock: new ManualMediaClock() }),
  );

  registry.closeLive();

  assert.equal(registry.live, null);
  assert.equal(rerun.closed, false, 'a re-run must never be delayed or torn down by the live path');
  assert.equal(rerun.emit('producer.killed_all', {}).seq, 1);
});

// ── Ids ─────────────────────────────────────────────────────────────────────

test('ids sort in creation order even when minted in the same millisecond', () => {
  const ids = Array.from({ length: 1000 }, () => newId('event', 1_800_000_000_000));
  assert.equal(new Set(ids).size, 1000, 'ids must be unique');
  assert.deepEqual(ids, [...ids].sort(), 'lexicographic order must match creation order');
});

test('ids carry a kind prefix', () => {
  assert.match(newId('session'), /^ses_/);
  assert.match(newId('speaker'), /^spk_/);
  assert.match(newId('event'), /^evt_/);
});
