// ── Composer: holding output for the delayed audience ─────────────────────────
//
// The broadcast video is `delay` seconds behind the analysis. These tests drive a real
// SessionBus and a real PolicyEngine against a fake scheduler and a manual media
// clock that advance together, and assert WHEN things reach the wire — in media time.
// Behaviour with no delay is covered by composer.test.ts, which this does not touch.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { VerdictPayload } from '../core/envelope.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import { RecordIngest } from '../record/ingest.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { SqliteEventLogStore } from '../record/log-store.ts';
import { createOverlayComposer } from './composer.ts';
import type { ServerMessage } from './types.ts';

const DELAY = 45;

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

function verdictPayload(overrides: Partial<VerdictPayload> = {}): VerdictPayload {
  return {
    claim: 'test claim',
    verdict: 'TRUE',
    explanation: 'test explanation',
    speaker_roster_id: 'spk_A',
    source_utterance_ids: [],
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'TRUE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
    ...overrides,
  };
}

function rig(opts: { record?: SqliteEventLogStore; leadInS?: number } = {}) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_AIR', clock, onSubscriberError: (r) => { throw r.error; } });
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const scheduler = new FakeScheduler();
  const messages: ServerMessage[] = [];
  const late: string[] = [];
  const composer = createOverlayComposer(bus, policy, {
    scheduler,
    scoreboardSettleMs: 10,
    ...(opts.record ? { record: opts.record } : {}),
    airTiming: {
      delayS: DELAY,
      ...(opts.leadInS !== undefined ? { leadInS: opts.leadInS } : {}),
      onLate: (i) => late.push(i.key),
    },
  });
  composer.onMessage((m) => messages.push(m));

  /** Media time and the scheduler move together, like a live session. */
  const advance = (seconds: number): void => {
    clock.advanceTo(clock.now() + seconds);
    scheduler.advance(seconds * 1000);
  };
  const jumpTo = (seconds: number): void => clock.advanceTo(seconds);
  const cards = () => messages.filter((m) => m.type === 'card');
  return { bus, clock, policy, composer, messages, late, advance, jumpTo, cards, scheduler };
}

describe('cards wait for the delayed audience', () => {
  test('a verdict cleared 8 s after its claim appears only when the audience reaches the claim (anchor + 45 s)', () => {
    const r = rig();
    r.jumpTo(108); // analysis finished at media 108 for a claim spoken at 100
    r.bus.emit('verdict', verdictPayload({ claim: 'the claim' }), 100);

    assert.equal(r.cards().length, 0, 'not at once');
    assert.equal(r.composer.airTimingStats().pending_cards, 1);
    r.advance(36.9); // 144.9
    assert.equal(r.cards().length, 0);
    r.advance(0.2); // 145.1
    assert.equal(r.cards().length, 1);
    const card = r.cards()[0]!;
    assert.equal(card.type === 'card' && card.card.kind === 'verdict' && card.card.payload.claim, 'the claim');
    assert.equal(r.late.length, 0);
    assert.equal(r.composer.airTimingStats().cards_on_time, 1);
  });

  test('uses the envelope media_ts: two cards released in anchor order regardless of arrival order', () => {
    const r = rig();
    r.jumpTo(120);
    r.bus.emit('verdict', verdictPayload({ claim: 'later claim' }), 110);
    r.bus.emit('verdict', verdictPayload({ claim: 'earlier claim' }), 100);
    r.advance(25.1); // 145.1: only the claim spoken at 100 is due
    assert.deepEqual(
      r.cards().map((m) => (m.type === 'card' && m.card.kind === 'verdict' ? m.card.payload.claim : '')),
      ['earlier claim'],
    );
    r.advance(10);
    assert.equal(r.cards().length, 2);
  });

  test('a card that clears after its moment still airs immediately, and is counted late', () => {
    const r = rig();
    r.jumpTo(200);
    r.bus.emit('verdict', verdictPayload(), 100); // moment was 145 s
    assert.equal(r.cards().length, 1, 'sent at once');
    assert.equal(r.late.length, 1);
    const s = r.composer.airTimingStats();
    assert.deepEqual([s.cards_late, s.cards_held], [1, 0]);
    assert.ok(Math.abs(s.max_late_s - 55) < 1e-9);
  });

  test('lead-in shifts when the card appears', () => {
    const r = rig({ leadInS: 2 });
    r.jumpTo(100);
    r.bus.emit('verdict', verdictPayload(), 100);
    r.advance(46.9);
    assert.equal(r.cards().length, 0);
    r.advance(0.2);
    assert.equal(r.cards().length, 1);
  });

  test('without a media clock, a delay is a configuration error, not silent no-op', () => {
    const bus = { sessionId: 'x', on: () => () => {}, onInterim: () => () => {} };
    const policy = { onAir: () => () => {}, onRetract: () => () => {} };
    assert.throws(() => createOverlayComposer(bus, policy, { airTiming: { delayS: 45 } }), /media clock/);
    assert.doesNotThrow(() => createOverlayComposer(bus, policy, { airTiming: { delayS: 0 } }));
  });
});

describe('a veto, kill or retraction while a card waits', () => {
  test('a veto cancels it: it never appears and no retract is sent for something nobody saw', () => {
    const r = rig();
    r.jumpTo(108);
    const event = r.bus.emit('verdict', verdictPayload(), 100);
    assert.equal(r.policy.veto(event.id, 'wrong_speaker'), true);

    r.advance(60);
    assert.equal(r.cards().length, 0);
    assert.equal(r.messages.filter((m) => m.type === 'retract').length, 0);
    assert.equal(r.composer.airTimingStats().cancelled, 1);
    assert.equal(r.composer.activeCardCount(), 0);
  });

  test('a veto AFTER the card appeared still retracts it (unchanged behaviour)', () => {
    const r = rig();
    r.jumpTo(108);
    const event = r.bus.emit('verdict', verdictPayload(), 100);
    r.advance(40);
    assert.equal(r.cards().length, 1);
    r.policy.veto(event.id);
    assert.equal(r.messages.filter((m) => m.type === 'retract').length, 1);
  });

  test('killing the track cancels its waiting cards but not other tracks\'', () => {
    const r = rig();
    r.jumpTo(108);
    r.bus.emit('verdict', verdictPayload({ claim: 'v' }), 100);
    r.bus.emit(
      'context.bubble',
      {
        topic: 't',
        headline: 'ctx headline',
        detail: 'ctx detail',
        sources: [],
        confidence: 0.9,
        confidence_label: 'HIGH',
        speaker_roster_id: null,
      } as never,
      100,
    );
    r.policy.killTrack('verdict');
    r.advance(60);
    const kinds = r.cards().map((m) => (m.type === 'card' ? m.card.kind : ''));
    assert.deepEqual(kinds, ['context']);
    assert.ok(r.messages.some((m) => m.type === 'kill' && m.region === 'verdict'));
  });

  test('kill-all cancels everything waiting', () => {
    const r = rig();
    r.jumpTo(108);
    r.bus.emit('verdict', verdictPayload(), 100);
    r.policy.killAll();
    r.advance(60);
    assert.equal(r.cards().length, 0);
  });
});

describe('the rest of what the audience sees is delayed with it', () => {
  test('transcript: a final line is shown when the audience reaches the END of the utterance', () => {
    const r = rig();
    r.jumpTo(112);
    r.bus.emit(
      'utterance',
      {
        text: 'taxes went down',
        speaker: { diarization_id: 0, roster_id: 'spk_A', label: 'A', binding: 'auto' },
        media_ts_start: 100,
        media_ts_end: 105,
        asr_confidence: 0.9,
        low_confidence_spans: [],
        suppressed: false,
      },
      100,
    );
    const tickers = () => r.messages.filter((m) => m.type === 'ticker');
    assert.equal(tickers().length, 0);
    r.advance(37.9); // 149.9
    assert.equal(tickers().length, 0);
    r.advance(0.2); // 150.1 = 105 + 45
    assert.equal(tickers().length, 1);
  });

  test('interim ticker text is delayed by the full delay from arrival and stays in order', () => {
    const r = rig();
    r.jumpTo(10);
    r.bus.publishInterim('first words', 'A');
    r.advance(1);
    r.bus.publishInterim('first words and more', 'A');
    r.advance(43.9); // 54.9: the first interim (arrived at 10) is due at 55
    assert.equal(r.messages.filter((m) => m.type === 'ticker').length, 0);
    r.advance(0.2);
    const texts = r.messages.filter((m) => m.type === 'ticker').map((m) => (m.type === 'ticker' ? m.text : ''));
    assert.deepEqual(texts, ['first words']);
    r.advance(1);
    assert.equal(r.messages.filter((m) => m.type === 'ticker').length, 2);
  });

  test('the research feed does not announce a claim before the audience has heard it', () => {
    const r = rig();
    r.jumpTo(103);
    r.bus.emit('pipeline.stage', { track: 'verdict', stage: 'searching', detail: 'checking the claim', claim_ref: 'clm_1' }, 100);
    assert.equal(r.messages.filter((m) => m.type === 'research').length, 0);
    r.advance(42.1);
    assert.equal(r.messages.filter((m) => m.type === 'research').length, 1);
  });

  test('session_end follows the last held line instead of overtaking it', () => {
    const r = rig();
    r.jumpTo(100);
    r.bus.emit(
      'utterance',
      {
        text: 'closing words',
        speaker: { diarization_id: 0, roster_id: null, label: 'A', binding: 'auto' },
        media_ts_start: 98,
        media_ts_end: 100,
        asr_confidence: 0.9,
        low_confidence_spans: [],
        suppressed: false,
      },
      98,
    );
    r.bus.emit('session.ended', { reason: 'media_ended', duration_s: 100, utterance_count: 1 }, 100);
    r.advance(44.9);
    assert.equal(r.messages.filter((m) => m.type === 'session_end').length, 0);
    r.advance(0.2);
    const order = r.messages.filter((m) => m.type === 'ticker' || m.type === 'session_end').map((m) => m.type);
    assert.deepEqual(order, ['ticker', 'session_end']);
  });

  test('drainHeld() resolves only after the last waiting item has been shown', async () => {
    const r = rig();
    r.jumpTo(108);
    r.bus.emit('verdict', verdictPayload(), 100);
    let drained = false;
    void r.composer.drainHeld().then(() => (drained = true));
    r.advance(30);
    await Promise.resolve();
    assert.equal(drained, false);
    r.advance(10);
    await Promise.resolve();
    assert.equal(drained, true);
  });
});

// A card that waits through a speaker reassignment is tested in composer-relabel.test.ts.

describe('the scoreboard never runs ahead of the video', () => {
  test('a waiting verdict is not tallied until its card appears', async () => {
    const store = new SqliteEventLogStore();
    const r = rig({ record: store });
    const ingest = new RecordIngest(r.bus, store);
    ingest.start();
    const settle = async (): Promise<void> => {
      await ingest.flush();
      r.scheduler.advance(10);
    };
    const total = (): number => {
      const boards = r.messages.filter((m) => m.type === 'scoreboard');
      const last = boards[boards.length - 1];
      if (!last || last.type !== 'scoreboard') return 0;
      return last.tallies.find((t) => t.roster_id === 'spk_A')?.total ?? 0;
    };

    r.jumpTo(108);
    r.bus.emit('verdict', verdictPayload({ verdict: 'FALSE' }), 100);
    await settle();
    assert.equal(total(), 0, 'decision recorded, card not yet shown: tally unchanged');

    r.advance(40);
    await settle();
    assert.equal(r.cards().length, 1);
    assert.equal(total(), 1, 'once the card is visible the tally moves');

    ingest.stop();
    r.composer.dispose();
    store.close();
  });

  test('a vetoed waiting verdict never enters the tally', async () => {
    const store = new SqliteEventLogStore();
    const r = rig({ record: store });
    const ingest = new RecordIngest(r.bus, store);
    ingest.start();

    r.jumpTo(108);
    const event = r.bus.emit('verdict', verdictPayload({ verdict: 'FALSE' }), 100);
    r.policy.veto(event.id);
    r.advance(60);
    await ingest.flush();
    r.scheduler.advance(10);

    const boards = r.messages.filter((m) => m.type === 'scoreboard');
    const last = boards[boards.length - 1];
    const total = last && last.type === 'scoreboard' ? (last.tallies.find((t) => t.roster_id === 'spk_A')?.total ?? 0) : 0;
    assert.equal(total, 0);

    ingest.stop();
    r.composer.dispose();
    store.close();
  });
});
