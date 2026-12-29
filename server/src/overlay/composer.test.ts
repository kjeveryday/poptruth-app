// ── Overlay composer tests ──────────────────────────────────────────────────
//
// Most tests drive a real SessionBus + real PolicyEngine (createPolicyEngine) —
// the actual seams this module is built against — so "only what the policy
// engine cleared reaches the overlay" is proven against the real gate, not a
// stand-in that might drift from it. A handful of targeted tests use a minimal
// fake ComposerPolicySource/ComposerRecordSource where the point is composer's
// own defensive behavior at its seam boundary (forward-compat, dangling
// references) rather than integration with the real engine.
//
// No real waiting anywhere — the scheduler is always the injected FakeScheduler
// below, matching record/ingest.test.ts's convention for the same `Scheduler`
// shape.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { POPUP_CAPACITY, bandWorstCase } from './types.ts';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, EventType, PayloadFor, VerdictPayload } from '../core/envelope.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import { createManualHoldTimer } from '../producer/pre-air.ts';
import type { AirInstruction, RetractInstruction } from '../producer/types.ts';
import { RecordIngest } from '../record/ingest.ts';
import { SqliteEventLogStore } from '../record/log-store.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import {
  createOverlayComposer,
  type ComposerBusSource,
  type ComposerPolicySource,
  type ComposerRecordSource,
} from './composer.ts';
import { CARD_MAX_LIFETIME_S, CARD_UNPIN_LINGER_S, REGION_CAPACITY, type ServerMessage } from './types.ts';

// ── Test doubles ─────────────────────────────────────────────────────────────

/** Manually-advanced scheduler — same shape/convention as
 *  record/ingest.test.ts's FakeScheduler for the identical `Scheduler` type. */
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

  get pendingCount(): number {
    return this.#pending.length;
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

function makeBus(sessionId = 'ses_TEST'): { bus: SessionBus; clock: ManualMediaClock } {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId, clock, onSubscriberError: () => {} });
  return { bus, clock };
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

function collect(bus: unknown, policy: unknown, opts: Parameters<typeof createOverlayComposer>[2] = {}) {
  const messages: ServerMessage[] = [];
  const composer = createOverlayComposer(bus as ComposerBusSource, policy as ComposerPolicySource, opts);
  composer.onMessage((m) => messages.push(m));
  return { composer, messages };
}

/** Full real-engine rig: bus + policy engine, both wired the same way
 *  production would. Used by most tests below. */
function makeRig(scheduler: Scheduler = new FakeScheduler()) {
  const { bus, clock } = makeBus();
  // These tests are about COMPOSITION — which cards reach the overlay, in which
  // region, at what capacity — not about the pre-air hold window. Holding is opted
  // out here so a qualifying item (any rhetoric finding, or a FALSE verdict naming a
  // speaker) airs synchronously, which is what every assertion below assumes.
  //
  // The hold's own behaviour is covered in producer/pre-air.test.ts, and the fact
  // that a held item still reaches the overlay is covered by the dedicated test at
  // the bottom of this file — opting out here must not mean it goes unproven.
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const messages: ServerMessage[] = [];
  const composer = createOverlayComposer(bus, policy, { scheduler });
  composer.onMessage((m) => messages.push(m));
  return { bus, clock, policy, composer, messages };
}

function cardMessages(messages: ServerMessage[]): Extract<ServerMessage, { type: 'card' }>[] {
  return messages.filter((m): m is Extract<ServerMessage, { type: 'card' }> => m.type === 'card');
}

// ── §6 rule 3: render only what the policy engine cleared ───────────────────

test('a suppressed item produces no message; an aired item produces exactly one card', () => {
  const { bus, messages } = makeRig();

  // Below the suppress threshold (0.45 default) — suppressed outright.
  bus.emit('verdict', verdictPayload({ confidence: 0.1, claim: 'suppressed claim' }));
  assert.equal(messages.length, 0, 'a suppressed decision must produce nothing');

  bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'aired claim' }));
  const cards = cardMessages(messages);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.card.kind, 'verdict');
  assert.equal((cards[0]?.card as { payload: VerdictPayload }).payload.claim, 'aired claim');
});

test('an aired_marked item still produces a card, flagged marked', () => {
  const { bus, messages } = makeRig();
  // Between suppress (0.45) and air (0.75) — the uncertainty band.
  bus.emit('verdict', verdictPayload({ confidence: 0.6, claim: 'uncertain claim' }));
  const cards = cardMessages(messages);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.card.kind, 'verdict');
  assert.equal((cards[0]?.card as { marked: boolean }).marked, true);
});

// ── §5.3 rule 13: verdict capacity ───────────────────────────────────────────

describe('region capacity', () => {
  const gish = (cpm: number) => ({
    technique: 'gish_gallop' as const,
    speaker_roster_id: 'spk_A',
    claims_per_minute: cpm,
    unsupported_ratio: 0.8,
    window_s: 60,
    confidence: 0.9,
    confidence_label: 'HIGH' as const,
  });

  test('the band shows two pop-ups: a third pushes the oldest out, silently (no retract)', () => {
    const { bus, composer, messages } = makeRig();
    for (let i = 1; i <= 3; i++) {
      bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: `claim ${i}` }));
    }
    const state = composer.getReconcileState();
    const verdictClaims = state.cards
      .filter((c) => c.kind === 'verdict')
      .map((c) => (c as { payload: VerdictPayload }).payload.claim);
    assert.deepEqual(verdictClaims, ['claim 2', 'claim 3'], 'oldest (claim 1) evicted');
    assert.equal(cardMessages(messages).length, 3, 'all three still produced a card message');
    // §6 rule 3 reading: capacity eviction is not a policy decision, so it
    // must never be reported as a `retract` — see composer.ts's header note
    // on insertCard().
    assert.equal(
      messages.filter((m) => m.type === 'retract').length,
      0,
      'capacity eviction must not be reported as a retract',
    );
  });

  test('the cap is across regions: a rhetoric card takes a slot, so it can push the oldest verdict out', () => {
    const { bus, composer } = makeRig();
    for (let i = 1; i <= 2; i++) bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: `claim ${i}` }));
    bus.emit('rhetoric.finding', gish(12));
    let state = composer.getReconcileState();
    assert.deepEqual(
      state.cards.map((c) => c.kind),
      ['verdict', 'rhetoric'],
      'oldest verdict gave up its slot; order is oldest first across regions',
    );
    assert.equal(composer.activeCardCount(), 2);

    // A second rhetoric finding replaces the first (region ceiling 1), verdict untouched.
    bus.emit('rhetoric.finding', gish(20));
    state = composer.getReconcileState();
    assert.equal(state.cards.filter((c) => c.kind === 'verdict').length, 1);
    assert.equal(state.cards.filter((c) => c.kind === 'rhetoric').length, 1);
  });

  test('the band never holds more than POPUP_CAPACITY cards, whatever mix arrives', () => {
    const { bus, composer } = makeRig();
    for (let i = 0; i < 12; i++) {
      bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: `c ${i}` }));
      if (i % 3 === 0) bus.emit('rhetoric.finding', gish(10 + i));
      assert.ok(composer.activeCardCount() <= POPUP_CAPACITY, `after ${i}: ${composer.activeCardCount()}`);
    }
  });
});

// ── §5.3 rules 11-12: lifetime ───────────────────────────────────────────────

test('card lifetime scales with text length and is capped at CARD_MAX_LIFETIME_S', () => {
  const scheduler = new FakeScheduler();
  const scheduledMs: number[] = [];
  const wrapped: Scheduler = {
    after(ms, fn) {
      scheduledMs.push(ms);
      return scheduler.after(ms, fn);
    },
  };
  const { bus } = makeBus();
  const policy = createPolicyEngine(bus);
  createOverlayComposer(bus, policy, { scheduler: wrapped });

  // Reading time is the face's: the label and the receipt's quote (the explanation is not on the face).
  const src = (quote: string) => [{ url: 'https://a-site.example/x', publisher: 'A Site', quote }];
  bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'short', explanation: 'brief', sources: src('five words of a quote') }));
  const longQuote = 'word '.repeat(200).trim();
  bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'long', explanation: longQuote, sources: src(longQuote) }));

  assert.equal(scheduledMs.length, 2);
  const [shortMs, longMs] = scheduledMs as [number, number];
  assert.ok(shortMs < longMs, 'longer text gets a longer lifetime');
  assert.ok(longMs <= CARD_MAX_LIFETIME_S * 1000, 'never past CARD_MAX_LIFETIME_S');
  // The receipt is cut to a short excerpt, so even a very long quote does not hold a card for long.
  assert.ok(longMs < 16_000, `a long quote is cut to a short excerpt (${longMs} ms)`);
});

// ── §8: bounded memory ────────────────────────────────────────────────────────

test('bounded memory: thousands of cards never grow state past the summed region capacity', () => {
  const scheduler = new FakeScheduler();
  const { bus, composer } = makeRig(scheduler);
  const totalCapacity = (REGION_CAPACITY.verdict ?? 0) + (REGION_CAPACITY.rhetoric ?? 0) + (REGION_CAPACITY.context ?? 0);

  for (let i = 0; i < 3000; i++) {
    const kind = i % 3;
    if (kind === 0) {
      bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: `claim ${i}` }));
    } else if (kind === 1) {
      bus.emit('rhetoric.finding', {
        technique: 'gish_gallop',
        speaker_roster_id: 'spk_A',
        claims_per_minute: 10,
        unsupported_ratio: 0.5,
        window_s: 60,
        confidence: 0.9,
        confidence_label: 'HIGH',
      });
    } else {
      bus.emit('context.bubble', {
        kind: 'topic_context',
        subject_roster_id: 'spk_A',
        topic: 'topic',
        headline: `headline ${i}`,
        detail: 'detail',
        source: { url: 'https://example.com', publisher: 'Example' },
        confidence: 0.9,
        relevance: 0.9,
      });
    }
    assert.ok(composer.activeCardCount() <= totalCapacity, `bound holds at iteration ${i}`);
  }
  assert.ok(composer.activeCardCount() <= totalCapacity);
  // Every card also scheduled exactly one lifetime timer; none of those leak
  // past eviction/expiry either.
  assert.ok(scheduler.pendingCount <= totalCapacity);
});

// ── verdict.corrected ─────────────────────────────────────────────────────────

class FakeRecordStore implements ComposerRecordSource {
  #events: Envelope[] = [];

  seed(event: Envelope): void {
    this.#events.push(event);
  }

  getEvents(sessionId: string, query?: { type?: EventType }): Envelope[] {
    return this.#events.filter((e) => e.session_id === sessionId && (!query?.type || e.type === query.type));
  }
}

function verdictEnvelope(sessionId: string, id: string, payload: VerdictPayload, mediaTs = 10): Envelope<'verdict'> {
  return {
    v: 1,
    id,
    session_id: sessionId,
    type: 'verdict',
    seq: 1,
    emitted_at: '2026-07-30T20:00:00.000Z',
    media_ts: mediaTs,
    payload,
  };
}

describe('verdict.corrected → CorrectionCard', () => {
  test('carries corrected_by, sources, and the looked-up claim text', () => {
    const { bus } = makeBus();
    const policy = createPolicyEngine(bus);
    const store = new FakeRecordStore();
    store.seed(verdictEnvelope(bus.sessionId, 'evt_ORIG', verdictPayload({ claim: 'the original claim' })));
    const { messages } = collect(bus, policy, { record: store });

    bus.emit('verdict.corrected', {
      target_id: 'evt_ORIG',
      from_verdict: 'FALSE',
      to_verdict: 'TRUE',
      explanation: 'new evidence surfaced',
      sources: [{ url: 'https://example.com/a', publisher: 'Example Wire' }],
      corrected_by: 'producer',
      operator_id: 'op_1',
      corrected_at_media_ts: 200,
      original_media_ts: 10,
    });

    const cards = cardMessages(messages);
    assert.equal(cards.length, 1);
    const card = cards[0]!.card;
    assert.equal(card.kind, 'correction');
    if (card.kind !== 'correction') throw new Error('unreachable');
    assert.equal(card.claim, 'the original claim');
    assert.equal(card.corrected_by, 'producer');
    assert.deepEqual(card.sources, [{ url: 'https://example.com/a', publisher: 'Example Wire' }]);
    assert.equal(card.from_verdict, 'FALSE');
    assert.equal(card.to_verdict, 'TRUE');
    assert.equal(card.target_id, 'evt_ORIG');
    assert.equal(card.original_media_ts, 10);
  });

  test('is distinct from a verdict card — not a verdict card with a swapped value', () => {
    const { bus } = makeBus();
    const policy = createPolicyEngine(bus);
    const store = new FakeRecordStore();
    store.seed(verdictEnvelope(bus.sessionId, 'evt_ORIG', verdictPayload({ claim: 'claim text' })));
    const { messages } = collect(bus, policy, { record: store });

    bus.emit('verdict.corrected', {
      target_id: 'evt_ORIG',
      from_verdict: 'FALSE',
      to_verdict: 'TRUE',
      explanation: 'new evidence',
      sources: [{ url: 'https://example.com', publisher: 'Example' }],
      corrected_by: 'system',
      corrected_at_media_ts: 200,
      original_media_ts: 10,
    });

    const card = cardMessages(messages)[0]!.card;
    assert.equal(card.kind, 'correction');
    // A VerdictCard has `payload`/`panel_outcome`/`short_id`; a CorrectionCard
    // has none of those — it has its own dedicated shape (types.ts).
    assert.equal('payload' in card, false);
    assert.equal('panel_outcome' in card, false);
    assert.equal('short_id' in card, false);
    assert.equal('from_verdict' in card, true);
    assert.equal('to_verdict' in card, true);
  });

  test('a dangling correction (verdict not found in the record) does not throw and falls back cleanly', () => {
    const { bus } = makeBus();
    const policy = createPolicyEngine(bus);
    const store = new FakeRecordStore(); // empty — nothing seeded
    const defects: string[] = [];
    const { messages } = collect(bus, policy, { record: store, onDefect: (d) => defects.push(d) });

    assert.doesNotThrow(() => {
      bus.emit('verdict.corrected', {
        target_id: 'evt_MISSING',
        from_verdict: 'FALSE',
        to_verdict: 'TRUE',
        explanation: 'x',
        sources: [],
        corrected_by: 'system',
        corrected_at_media_ts: 200,
        original_media_ts: 10,
      });
    });

    const card = cardMessages(messages)[0]!.card;
    assert.equal(card.kind, 'correction');
    if (card.kind === 'correction') assert.equal(card.claim, '');
    assert.ok(defects.length > 0, 'the dangling reference is at least logged as a defect');
  });
});

// ── §5.10: retract vs expiry ──────────────────────────────────────────────────

test('veto sends a retract with reason "vetoed"; expiry sends nothing at all', () => {
  const scheduler = new FakeScheduler();
  const { bus, policy, messages } = makeRig(scheduler);

  const evt = bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'to be vetoed' }));
  policy.veto(evt.id);
  const retracts = messages.filter((m) => m.type === 'retract');
  assert.equal(retracts.length, 1);
  assert.equal(retracts[0]?.type, 'retract');
  if (retracts[0]?.type === 'retract') {
    assert.equal(retracts[0].card_id, evt.id);
    assert.equal(retracts[0].reason, 'vetoed');
  }

  // A second card left to expire naturally must never produce a message of
  // its own — the page's own timer is what removes it, not the wire.
  const before = messages.length;
  const evt2 = bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'left to expire' }));
  const afterCard = messages.length;
  assert.equal(afterCard, before + 1, 'exactly the card message, nothing else yet');
  scheduler.advance(30_000); // well past CARD_MAX_LIFETIME_S
  assert.equal(messages.length, afterCard, 'expiry produced no message at all');
  void evt2;
});

test('veto on an already-expired card is a no-op on screen (no retract sent)', () => {
  const scheduler = new FakeScheduler();
  const { bus, policy, messages } = makeRig(scheduler);
  const evt = bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'expires first' }));
  scheduler.advance(30_000); // expires internally before the veto arrives
  messages.length = 0;
  policy.veto(evt.id);
  assert.equal(
    messages.filter((m) => m.type === 'retract').length,
    0,
    '§7: veto for a card already expired is a no-op on screen',
  );
});

// ── §5.11: kill states ────────────────────────────────────────────────────────

describe('kill states', () => {
  test('killTrack clears one region only, and reports it as `kill`', () => {
    const { bus, policy, composer, messages } = makeRig();
    bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
    bus.emit('rhetoric.finding', {
      technique: 'gish_gallop',
      speaker_roster_id: 'spk_A',
      claims_per_minute: 10,
      unsupported_ratio: 0.5,
      window_s: 60,
      confidence: 0.9,
      confidence_label: 'HIGH',
    });

    policy.killTrack('rhetoric');

    const kills = messages.filter((m) => m.type === 'kill');
    assert.equal(kills.length, 1);
    assert.equal(kills[0]?.type, 'kill');
    if (kills[0]?.type === 'kill') assert.equal(kills[0].region, 'rhetoric');

    const state = composer.getReconcileState();
    assert.equal(state.cards.filter((c) => c.kind === 'rhetoric').length, 0, 'rhetoric cleared');
    assert.equal(state.cards.filter((c) => c.kind === 'verdict').length, 1, 'verdict untouched');
  });

  test('killAll clears every region with a single region:"all" message, well within budget', () => {
    const { bus, policy, composer, messages } = makeRig();
    bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
    bus.emit('context.bubble', {
      kind: 'topic_context',
      subject_roster_id: 'spk_A',
      topic: 't',
      headline: 'h',
      detail: 'd',
      source: { url: 'https://example.com', publisher: 'Example' },
      confidence: 0.9,
      relevance: 0.9,
    });

    const startedAt = Date.now();
    policy.killAll();
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 1000, '§8: kill to cleared ≤1s (synchronous here, so effectively instant)');
    const kills = messages.filter((m) => m.type === 'kill');
    assert.equal(kills.length, 1);
    assert.equal(kills[0]?.type, 'kill');
    if (kills[0]?.type === 'kill') assert.equal(kills[0].region, 'all');
    assert.equal(composer.getReconcileState().cards.length, 0);
  });

  test('kill works when a track has never aired anything — the kill path reads nothing from the track', () => {
    const { policy, messages } = makeRig();
    // Nothing ever emitted for 'context' — onScreen() for it is empty, and no
    // onRetract would ever fire for it. The kill message must still arrive.
    policy.killTrack('context');
    const kills = messages.filter((m) => m.type === 'kill');
    assert.equal(kills.length, 1);
    assert.equal(kills[0]?.type, 'kill');
    if (kills[0]?.type === 'kill') assert.equal(kills[0].region, 'context');
  });

  test('reviving a track sends `revive` for its region', () => {
    const { policy, messages } = makeRig();
    policy.killTrack('verdict');
    policy.reviveTrack('verdict');
    const revives = messages.filter((m) => m.type === 'revive');
    assert.equal(revives.length, 1);
    assert.equal(revives[0]?.type, 'revive');
    if (revives[0]?.type === 'revive') assert.equal(revives[0].region, 'verdict');
  });
});

// ── §8 / acceptance 9-10: forward compatibility ──────────────────────────────

test('an unknown bus event type is never delivered to the composer and never throws', () => {
  const { bus, messages } = makeRig();
  assert.doesNotThrow(() => {
    bus.emit('a.future.event.type' as unknown as EventType, {} as unknown as PayloadFor<EventType>);
  });
  assert.equal(messages.length, 0);
});

test('an unmapped airable event type reaching onAir is logged as a defect, not thrown, and produces no card', () => {
  let airFn: ((instr: AirInstruction) => void) | null = null;
  const fakePolicy: ComposerPolicySource = {
    onAir(fn) {
      airFn = fn;
      return () => {};
    },
    onRetract() {
      return () => {};
    },
  };
  const fakeBus: ComposerBusSource = {
    sessionId: 'ses_FAKE',
    on: () => () => {},
    onInterim: () => () => {},
  };
  const defects: string[] = [];
  const { messages } = collect(fakeBus, fakePolicy, { onDefect: (d) => defects.push(d) });

  assert.ok(airFn, 'composer registered an onAir listener');
  const bogusInstruction = {
    event: {
      v: 1,
      id: 'evt_BOGUS',
      session_id: 'ses_FAKE',
      type: 'future.finding',
      seq: 1,
      emitted_at: '2026-07-30T20:00:00.000Z',
      media_ts: 0,
      payload: {},
    },
    track: 'verdict',
    marked: false,
    thresholds: { air: 0.75, suppress: 0.45 },
    confidence: 0.9,
  } as unknown as AirInstruction;

  assert.doesNotThrow(() => airFn?.(bogusInstruction));
  assert.equal(messages.length, 0);
  assert.ok(defects.length > 0);
});

// Relabelling on speaker.reassigned is tested by voice in composer-relabel.test.ts.

// ── §5.5: scoreboard reflects veto and correction (rule 18) ─────────────────

describe('scoreboard', () => {
  test('pushes on a change, decrements on veto, and follows a correction', async () => {
    const scheduler = new FakeScheduler();
    const { bus } = makeBus();
    // Same reasoning as makeRig(): this test is about the scoreboard following a
    // veto and a correction, not about the pre-air hold. The FALSE verdict below
    // would otherwise qualify for a hold and never reach the tally synchronously.
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const store = new SqliteEventLogStore(); // ':memory:' by default
    const ingest = new RecordIngest(bus, store);
    ingest.start();
    const { messages } = collect(bus, policy, { record: store, scheduler, scoreboardSettleMs: 10 });

    const settle = async (): Promise<void> => {
      await ingest.flush();
      scheduler.advance(10);
    };

    const first = bus.emit('verdict', verdictPayload({ confidence: 0.9, verdict: 'FALSE' }));
    await settle();

    let scoreboards = messages.filter((m) => m.type === 'scoreboard');
    assert.equal(scoreboards.length, 1);
    assert.equal(scoreboards[0]?.type, 'scoreboard');
    if (scoreboards[0]?.type === 'scoreboard') {
      const tally = scoreboards[0].tallies.find((t) => t.roster_id === 'spk_A');
      assert.equal(tally?.total, 1);
      assert.equal(tally?.counts['FALSE'], 1);
    }

    // Rule 18: a veto decrements the tally visibly.
    policy.veto(first.id);
    await settle();
    scoreboards = messages.filter((m) => m.type === 'scoreboard');
    assert.equal(scoreboards.length, 2, 'a second scoreboard push after the veto');
    const afterVeto = scoreboards[1];
    assert.equal(afterVeto?.type, 'scoreboard');
    if (afterVeto?.type === 'scoreboard') {
      const tally = afterVeto.tallies.find((t) => t.roster_id === 'spk_A');
      assert.equal(tally?.total ?? 0, 0, 'vetoed verdict no longer counted');
    }

    // A fresh, un-vetoed verdict, then corrected — the tally follows the
    // corrected value (session-record/views.ts's computeScoreboard rule).
    const second = bus.emit('verdict', verdictPayload({ confidence: 0.9, verdict: 'FALSE', claim: 'second claim' }));
    await settle();
    bus.emit('verdict.corrected', {
      target_id: second.id,
      from_verdict: 'FALSE',
      to_verdict: 'TRUE',
      explanation: 'corrected',
      sources: [{ url: 'https://example.com', publisher: 'Example' }],
      corrected_by: 'system',
      corrected_at_media_ts: bus.clock.now(),
      original_media_ts: second.media_ts,
    });
    await settle();

    scoreboards = messages.filter((m) => m.type === 'scoreboard');
    const last = scoreboards[scoreboards.length - 1];
    assert.equal(last?.type, 'scoreboard');
    if (last?.type === 'scoreboard') {
      const tally = last.tallies.find((t) => t.roster_id === 'spk_A');
      assert.equal(tally?.counts['TRUE'], 1, 'moved to TRUE');
      assert.equal(tally?.counts['FALSE'] ?? 0, 0, 'no longer counted under FALSE');
    }

    ingest.stop();
    store.close();
  });

  test('multiple triggers inside the settle window coalesce into one push', async () => {
    const scheduler = new FakeScheduler();
    const { bus } = makeBus();
    const policy = createPolicyEngine(bus);
    const store = new SqliteEventLogStore();
    const ingest = new RecordIngest(bus, store);
    ingest.start();
    const { messages } = collect(bus, policy, { record: store, scheduler, scoreboardSettleMs: 50 });

    bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'a' }));
    bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'b' }));
    bus.emit('verdict', verdictPayload({ confidence: 0.9, claim: 'c' }));
    await ingest.flush();
    scheduler.advance(50);

    assert.equal(messages.filter((m) => m.type === 'scoreboard').length, 1, 'three decisions, one debounced push');

    ingest.stop();
    store.close();
  });

  test('the wire carries the fair-scoreboard fields: settled vs provisional, checked as the denominator', async () => {
    const scheduler = new FakeScheduler();
    const { bus } = makeBus();
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const store = new SqliteEventLogStore();
    const ingest = new RecordIngest(bus, store);
    ingest.start();
    const { messages } = collect(bus, policy, { record: store, scheduler, scoreboardSettleMs: 10 });

    bus.emit('verdict', verdictPayload({ confidence: 0.9, verdict: 'TRUE', claim: 'held' }));
    bus.emit('verdict', verdictPayload({ confidence: 0.9, verdict: 'FALSE', claim: 'did not hold' }));
    bus.emit(
      'verdict',
      verdictPayload({
        confidence: 0.9,
        verdict: 'FALSE',
        claim: 'split',
        panel: { outcome: 'split', lens_verdicts: { refute: 'FALSE', sourcing: 'TRUE', framing: 'FALSE' } },
      }),
    );
    await ingest.flush();
    scheduler.advance(10);

    const board = messages.filter((m) => m.type === 'scoreboard').at(-1);
    assert.equal(board?.type, 'scoreboard');
    if (board?.type === 'scoreboard') {
      const t = board.tallies.find((x) => x.roster_id === 'spk_A');
      assert.equal(t?.checked, 3);
      assert.equal(t?.held_up, 1);
      assert.equal(t?.did_not_hold_up, 1);
      assert.equal(t?.provisional, 1);
      assert.equal(t?.unrated, 0);
    }

    ingest.stop();
    store.close();
  });

  test('a claim.unrated event pushes a scoreboard update (the per-speaker unrated count moved)', async () => {
    const scheduler = new FakeScheduler();
    const { bus } = makeBus();
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const store = new SqliteEventLogStore();
    const ingest = new RecordIngest(bus, store);
    ingest.start();
    const { messages } = collect(bus, policy, { record: store, scheduler, scoreboardSettleMs: 10 });

    bus.emit('session.created', {
      title: 'T',
      source_type: 'file',
      language: 'en',
      roster: [{ id: 'spk_A', name: 'Alice', role: 'participant', bound_diarization_id: 0 }],
    });
    bus.emit('claim.unrated', {
      claim: 'a local claim nobody could source',
      speaker_roster_id: 'spk_A',
      source_utterance_ids: [],
      reason: 'no_evidence',
    });
    await ingest.flush();
    scheduler.advance(10);

    const board = messages.filter((m) => m.type === 'scoreboard').at(-1);
    assert.equal(board?.type, 'scoreboard');
    if (board?.type === 'scoreboard') {
      // No source lines and no utterances to trace: the snapshot on the event stands.
      assert.equal(board.tallies.find((x) => x.roster_id === 'spk_A')?.unrated, 1);
    }

    ingest.stop();
    store.close();
  });
});

// ── Layout ────────────────────────────────────────────────────────────────────

test('setLayoutMode pushes a layout message and getReconcileState reflects it', () => {
  const { composer, messages } = makeRig();
  assert.equal(composer.getReconcileState().layout, 'solo');
  composer.setLayoutMode('companion');
  const layouts = messages.filter((m) => m.type === 'layout');
  assert.equal(layouts.length, 1);
  assert.equal(composer.getReconcileState().layout, 'companion');
  composer.setLayoutMode('companion'); // no-op, unchanged
  assert.equal(messages.filter((m) => m.type === 'layout').length, 1);
});

// ── dispose ───────────────────────────────────────────────────────────────────

test('dispose() cancels pending timers and stops producing messages', () => {
  const scheduler = new FakeScheduler();
  const { bus, composer, messages } = makeRig(scheduler);
  bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  assert.ok(scheduler.pendingCount > 0);
  composer.dispose();
  assert.equal(scheduler.pendingCount, 0);
  const before = messages.length;
  bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  assert.equal(messages.length, before, 'no messages after dispose');
});

// ── Pre-air hold reaches the overlay ────────────────────────────────────────
//
// makeRig() opts out of the hold so the composition tests above can assert
// synchronously. That opt-out is only defensible if the held path is proven
// somewhere, and this is that somewhere: the overlay is the one surface where a
// held item becomes visible, so "it holds correctly" is not the same claim as
// "it eventually renders."

test('a held item reaches the overlay when the hold fires, not before', () => {
  const { bus } = makeBus();
  const timer = createManualHoldTimer();
  const policy = createPolicyEngine(bus, { hold: { timer } });
  const messages: ServerMessage[] = [];
  const composer = createOverlayComposer(bus, policy, { scheduler: new FakeScheduler() });
  composer.onMessage((m) => messages.push(m));

  // A FALSE verdict naming a speaker — a qualifying item under defaultShouldHold.
  bus.emit('verdict', verdictPayload({ confidence: 0.95, verdict: 'FALSE' }));

  assert.equal(cardMessages(messages).length, 0, 'nothing reaches the overlay during the hold');
  assert.equal(timer.pendingCount(), 1, 'the item is actually held, not dropped');

  timer.fireAll();

  const cards = cardMessages(messages);
  assert.equal(cards.length, 1, 'the hold fires and the card reaches the overlay');
  assert.equal(cards[0]?.card.kind, 'verdict');

  composer.dispose();
});

test('a rhetoric finding vetoed during its hold never reaches the overlay at all', () => {
  const { bus } = makeBus();
  const timer = createManualHoldTimer();
  const policy = createPolicyEngine(bus, { hold: { timer } });
  const messages: ServerMessage[] = [];
  const composer = createOverlayComposer(bus, policy, { scheduler: new FakeScheduler() });
  composer.onMessage((m) => messages.push(m));

  const finding = bus.emit('rhetoric.finding', {
    technique: 'gish_gallop',
    speaker_roster_id: 'spk_A',
    claims_per_minute: 12,
    unsupported_ratio: 0.8,
    window_s: 60,
    confidence: 0.95,
    confidence_label: 'HIGH',
  });

  assert.equal(cardMessages(messages).length, 0);
  policy.veto(finding.id, 'evidence_weak');
  timer.fireAll();

  assert.equal(
    cardMessages(messages).length,
    0,
    'caught before air — the audience never sees it, so no card is ever sent',
  );

  composer.dispose();
});

// ── Operator pin ─────────────────────────────────────────────────────────────

describe('operator pin', () => {
  function airOne(bus: SessionBus, claim = 'pinned claim'): string {
    return bus.emit('verdict', verdictPayload({ confidence: 0.9, claim })).id;
  }

  test('a pinned card survives past its normal lifetime; unpin lets it go after the linger', () => {
    const scheduler = new FakeScheduler();
    const { bus, composer, messages } = makeRig(scheduler);
    const id = airOne(bus);

    assert.equal(composer.pin(id), true);
    assert.deepEqual(messages.filter((m) => m.type === 'pin'), [{ type: 'pin', card_id: id }]);
    assert.deepEqual(composer.pinnedIds(), [id]);

    scheduler.advance(CARD_MAX_LIFETIME_S * 1000 * 10);
    assert.equal(composer.isActive(id), true, 'no expiry timer while pinned');

    assert.equal(composer.unpin(id), true);
    assert.deepEqual(messages.filter((m) => m.type === 'unpin'), [{ type: 'unpin', card_id: id }]);
    scheduler.advance(CARD_UNPIN_LINGER_S * 1000 - 1);
    assert.equal(composer.isActive(id), true, 'still lingering');
    scheduler.advance(2);
    assert.equal(composer.isActive(id), false, 'gone after the linger');
    assert.deepEqual(composer.pinnedIds(), []);
  });

  test('pin is idempotent and refuses unknown, expired and correction cards', () => {
    const scheduler = new FakeScheduler();
    const { bus, composer, messages } = makeRig(scheduler);
    const id = airOne(bus);

    assert.equal(composer.pin('evt_nope'), false);
    assert.equal(composer.pin(id), true);
    assert.equal(composer.pin(id), true);
    assert.equal(messages.filter((m) => m.type === 'pin').length, 1, 'second pin sends nothing');
    assert.equal(composer.unpin('evt_nope'), false);
    assert.equal(composer.unpin(id), true);
    assert.equal(composer.unpin(id), false, 'already unpinned');

    scheduler.advance(CARD_MAX_LIFETIME_S * 1000 + 1);
    assert.equal(composer.pin(id), false, 'expired card cannot be pinned');
  });

  test('a correction card cannot be pinned — it has its own slot on the page', () => {
    const { bus, composer } = makeRig();
    const target = airOne(bus);
    bus.emit('verdict.corrected', {
      target_id: target,
      from_verdict: 'TRUE',
      to_verdict: 'FALSE',
      explanation: 'new evidence',
      sources: [{ url: 'https://example.org/a', publisher: 'example.org' }],
      corrected_by: 'producer',
      corrected_at_media_ts: 1,
      original_media_ts: 0,
    });
    const correction = composer.getReconcileState().cards.find((c) => c.kind === 'correction');
    assert.ok(correction);
    assert.equal(composer.pin(correction.id), false);
  });

  test('a pinned card is never evicted, and the band keeps room for exactly one new card beside it', () => {
    const { bus, composer } = makeRig();
    const first = airOne(bus, 'claim 1');
    composer.pin(first);
    for (let i = 2; i <= 5; i++) airOne(bus, `claim ${i}`);

    const claims = composer
      .getReconcileState()
      .cards.map((c) => (c as { payload: VerdictPayload }).payload.claim);
    // Pinned + max(1, POPUP_CAPACITY - 1) newest unpinned: the band holds its two slots.
    assert.deepEqual(claims, ['claim 1', 'claim 5']);
    assert.equal(REGION_CAPACITY.verdict, 2);
    assert.equal(claims.length, POPUP_CAPACITY);
    assert.equal(composer.activeCardCount(), bandWorstCase());
  });

  test('one pin in the whole band: pinning a second card, in any region, releases the first, which lingers', () => {
    const scheduler = new FakeScheduler();
    const { bus, composer, messages } = makeRig(scheduler);
    const a = airOne(bus, 'a');
    const g = bus.emit('rhetoric.finding', {
      technique: 'gish_gallop',
      speaker_roster_id: 'spk_A',
      claims_per_minute: 12,
      unsupported_ratio: 0.8,
      window_s: 60,
      confidence: 0.95,
      confidence_label: 'HIGH',
    }).id;
    composer.pin(a);
    composer.pin(g);
    assert.deepEqual(composer.pinnedIds(), [g]);
    assert.deepEqual(
      messages.filter((m) => m.type === 'pin' || m.type === 'unpin'),
      [
        { type: 'pin', card_id: a },
        { type: 'unpin', card_id: a },
        { type: 'pin', card_id: g },
      ],
    );
    scheduler.advance(CARD_UNPIN_LINGER_S * 1000 + 1);
    assert.equal(composer.isActive(a), false, 'the released card leaves after its linger');
    assert.equal(composer.isActive(g), true);
  });

  test('limits are sent on every change and replayed on reconnect; with a pin the band keeps room for one new card', () => {
    const { bus, composer, messages } = makeRig();
    const limitsOf = () => messages.filter((m) => m.type === 'limits');
    assert.deepEqual(composer.regionLimits().unpinned_limit, { verdict: 2, rhetoric: 1, context: 1 });
    assert.equal(composer.regionLimits().popup_limit, 2);
    assert.equal(limitsOf().length, 0, 'nothing sent while nothing changed');

    const a = airOne(bus, 'a');
    composer.pin(a);
    assert.deepEqual(limitsOf().at(-1), {
      type: 'limits',
      unpinned_limit: { verdict: 1, rhetoric: 1, context: 1 },
      pinned: { verdict: a, rhetoric: null, context: null },
      popup_limit: 1,
    });
    assert.deepEqual(composer.getReconcileState().limits, composer.regionLimits());

    // A new rhetoric card still appears beside the pin; a second one replaces it.
    const gish = {
      technique: 'gish_gallop',
      speaker_roster_id: 'spk_A',
      claims_per_minute: 12,
      unsupported_ratio: 0.8,
      window_s: 60,
      confidence: 0.95,
      confidence_label: 'HIGH',
    } as const;
    const g1 = bus.emit('rhetoric.finding', gish).id;
    const g2 = bus.emit('rhetoric.finding', gish).id;
    assert.deepEqual(composer.getReconcileState().cards.map((c) => c.id), [a, g2], `${g1} was replaced`);
    assert.equal(composer.activeCardCount(), POPUP_CAPACITY);

    composer.unpin(a);
    assert.equal(composer.regionLimits().pinned.verdict, null);
    const last = limitsOf().at(-1);
    assert.ok(last && last.type === 'limits' && last.pinned.verdict === null && last.popup_limit === 2);
  });

  test('a pinned card leaving (veto) restores the band limit and says so', () => {
    const { bus, composer, policy, messages } = makeRig();
    const a = airOne(bus, 'a');
    composer.pin(a);
    policy.veto(a, 'other');
    assert.equal(composer.regionLimits().unpinned_limit.verdict, 2);
    const last = messages.filter((m) => m.type === 'limits').at(-1);
    assert.ok(last && last.type === 'limits' && last.pinned.verdict === null && last.unpinned_limit.verdict === 2 && last.popup_limit === 2);
  });

  test('veto and kill both remove a pinned card', () => {
    const { bus, composer, policy, messages } = makeRig();
    const a = airOne(bus, 'a');
    const b = bus.emit('rhetoric.finding', {
      technique: 'gish_gallop',
      speaker_roster_id: 'spk_A',
      claims_per_minute: 12,
      unsupported_ratio: 0.8,
      window_s: 60,
      confidence: 0.95,
      confidence_label: 'HIGH',
    }).id;
    composer.pin(a);
    assert.equal(policy.veto(a, 'other'), true);
    assert.equal(composer.isActive(a), false);
    assert.ok(messages.some((m) => m.type === 'retract' && m.card_id === a));

    composer.pin(b);
    policy.killTrack('rhetoric');
    assert.equal(composer.isActive(b), false);
    assert.deepEqual(composer.pinnedIds(), []);
  });

  test('a reconnecting client is told which cards are still pinned', () => {
    const { bus, composer } = makeRig();
    const a = airOne(bus, 'a');
    airOne(bus, 'b');
    composer.pin(a);

    const cards = composer.getReconcileState().cards;
    assert.equal((cards.find((c) => c.id === a) as { pinned?: true }).pinned, true);
    assert.equal(
      (cards.find((c) => c.id !== a) as { pinned?: true }).pinned,
      undefined,
      'unpinned cards carry no flag',
    );
  });
});
