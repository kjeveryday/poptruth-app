// ── Policy engine tests ──────────────────────────────────────────────────────
//
// Nothing in this file imports console.ts or alerts.ts, and nothing in
// policy-engine.ts does either — that is the point of acceptance 4 ("a full
// session runs and airs correctly with the console closed"). Every test below
// drives the engine the same way an operator console would: through the
// PolicyEngine facade (types.ts), never by reaching into internals.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type {
  ContextBubblePayload,
  DecisionPayload,
  Envelope,
  PayloadFor,
  ProducerThresholdChangedPayload,
  ProducerTrackKilledPayload,
  ProducerTrackRevivedPayload,
  ProducerVetoedPayload,
  RhetoricFindingPayload,
  Track,
  VerdictPayload,
} from '../core/envelope.ts';
import { createPolicyEngine } from './policy-engine.ts';
import {
  DEFAULT_TRACK_POLICIES,
  type AirableEventType,
  type AirInstruction,
  type PolicyEngine,
  type PolicyEngineOptions,
  type RetractInstruction,
} from './types.ts';
import { createManualHoldTimer, DEFAULT_HOLD_MS } from './pre-air.ts';

// ── Fixture ───────────────────────────────────────────────────────────────────

interface FixtureExpectation {
  outcome: 'aired' | 'aired_marked' | 'suppressed';
  marked: boolean | null;
  defect: boolean;
  effective_confidence?: number;
}

interface FixtureItem {
  id: string;
  type: AirableEventType;
  track: Track;
  expected: FixtureExpectation;
  payload: Record<string, unknown>;
}

interface Fixture {
  policies: Record<Track, { air_threshold: number; suppress_threshold: number }>;
  items: FixtureItem[];
}

const FIXTURE_URL = new URL('../../fixtures/producer/scored-items.json', import.meta.url);
const fixture: Fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8'));

function emitFixtureItem(bus: SessionBus, item: FixtureItem): Envelope<AirableEventType> {
  return bus.emit(item.type, item.payload as unknown as PayloadFor<AirableEventType>);
}

// ── Payload builders for tests that don't need the fixture ──────────────────

function verdictPayloadRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    claim: 'test claim',
    verdict: 'TRUE',
    explanation: 'test explanation',
    speaker_roster_id: 'spk_TEST',
    source_utterance_ids: ['evt_SRC'],
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'TRUE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
    ...overrides,
  };
}

function verdictPayload(overrides: Record<string, unknown> = {}): VerdictPayload {
  return verdictPayloadRaw(overrides) as unknown as VerdictPayload;
}

function rhetoricPayload(overrides: Record<string, unknown> = {}): RhetoricFindingPayload {
  return {
    technique: 'straw_man',
    speaker_roster_id: 'spk_A',
    target_roster_id: 'spk_B',
    summary: 'test summary',
    quoted_span: { event_id: 'evt_Q', text: 'quoted', media_ts: 10 },
    referent_span: { event_id: 'evt_R', text: 'referent', media_ts: 5 },
    confidence: 0.9,
    confidence_label: 'HIGH',
    lens_votes: { detector: true },
    ...overrides,
  } as unknown as RhetoricFindingPayload;
}

function contextPayload(overrides: Record<string, unknown> = {}): ContextBubblePayload {
  return {
    kind: 'topic_context',
    subject_roster_id: null,
    topic: 'test topic',
    headline: 'test headline',
    detail: 'test detail',
    source: { url: 'https://example.com', publisher: 'Example' },
    confidence: 0.9,
    relevance: 0.9,
    ...overrides,
  } as unknown as ContextBubblePayload;
}

// ── Harness ───────────────────────────────────────────────────────────────────
//
// Wires an engine to a manual-clock bus and records everything it emits, the
// same set of things a real overlay (onAir/onRetract) and a real session
// record (bus subscriptions) would see. No console anywhere in this file.

interface Harness {
  bus: SessionBus;
  clock: ManualMediaClock;
  engine: PolicyEngine;
  defects: string[];
  aired: AirInstruction[];
  retracted: RetractInstruction[];
  decisions: DecisionPayload[];
  vetoed: ProducerVetoedPayload[];
  thresholdChanged: ProducerThresholdChangedPayload[];
  trackKilled: ProducerTrackKilledPayload[];
  trackRevived: ProducerTrackRevivedPayload[];
  killedAll: unknown[];
}

function makeHarness(options: PolicyEngineOptions = {}, sessionId = 'ses_TEST'): Harness {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId, clock, onSubscriberError: () => {} });

  const defects: string[] = [];
  const engine = createPolicyEngine(bus, {
    // Every test in this file predates the pre-air hold feature and asserts
    // immediate airing/decision emission right after `bus.emit(...)`. Rather than
    // touch every one of them, the harness disables holding by default; tests
    // that exercise the hold feature itself opt back in explicitly by passing
    // their own `hold` (see the "── §A/§B: pre-air hold ──" block below), which
    // overrides this via the spread order.
    hold: { shouldHold: () => false },
    ...options,
    onDefect: (detail) => {
      defects.push(detail);
      options.onDefect?.(detail);
    },
  });

  const aired: AirInstruction[] = [];
  const retracted: RetractInstruction[] = [];
  const decisions: DecisionPayload[] = [];
  const vetoed: ProducerVetoedPayload[] = [];
  const thresholdChanged: ProducerThresholdChangedPayload[] = [];
  const trackKilled: ProducerTrackKilledPayload[] = [];
  const trackRevived: ProducerTrackRevivedPayload[] = [];
  const killedAll: unknown[] = [];

  engine.onAir((i) => aired.push(i));
  engine.onRetract((i) => retracted.push(i));
  bus.on('decision', (e) => decisions.push(e.payload));
  bus.on('producer.vetoed', (e) => vetoed.push(e.payload));
  bus.on('producer.threshold_changed', (e) => thresholdChanged.push(e.payload));
  bus.on('producer.track_killed', (e) => trackKilled.push(e.payload));
  bus.on('producer.track_revived', (e) => trackRevived.push(e.payload));
  bus.on('producer.killed_all', () => killedAll.push({}));

  return {
    bus,
    clock,
    engine,
    defects,
    aired,
    retracted,
    decisions,
    vetoed,
    thresholdChanged,
    trackKilled,
    trackRevived,
    killedAll,
  };
}

// ── §4.1 / §8: fixture-driven routing, all bands, all tracks ────────────────

test('fixture: routes every band on every track per §3.2, against declared ground truth', () => {
  const h = makeHarness();

  // The fixture's policies must match the engine's defaults, or this test
  // would silently stop testing what it claims to.
  for (const track of ['verdict', 'rhetoric', 'context'] as const) {
    assert.equal(fixture.policies[track].air_threshold, DEFAULT_TRACK_POLICIES[track].air_threshold);
    assert.equal(fixture.policies[track].suppress_threshold, DEFAULT_TRACK_POLICIES[track].suppress_threshold);
  }

  for (const item of fixture.items) {
    h.decisions.length = 0;
    h.aired.length = 0;
    h.defects.length = 0;

    emitFixtureItem(h.bus, item);

    assert.equal(h.decisions.length, 1, `${item.id}: exactly one decision event`);
    const decision = h.decisions[0]!;
    assert.equal(decision.outcome, item.expected.outcome, `${item.id}: outcome`);
    assert.equal(decision.track, item.track, `${item.id}: track`);

    if (item.expected.effective_confidence !== undefined) {
      assert.equal(decision.confidence, item.expected.effective_confidence, `${item.id}: effective confidence`);
    }

    if (item.expected.marked === null) {
      assert.equal(h.aired.length, 0, `${item.id}: must never reach the overlay`);
    } else {
      assert.equal(h.aired.length, 1, `${item.id}: must reach the overlay exactly once`);
      assert.equal(h.aired[0]!.marked, item.expected.marked, `${item.id}: marked flag`);
    }

    assert.equal(h.defects.length, item.expected.defect ? 1 : 0, `${item.id}: defect logging`);
  }
});

// ── Rule 5: disabled / killed tracks ─────────────────────────────────────────

test('a disabled track suppresses everything and emits `killed`, not `suppressed` (rule 5)', () => {
  const h = makeHarness({ policies: { verdict: { ...DEFAULT_TRACK_POLICIES.verdict, enabled: false } } });
  h.bus.emit('verdict', verdictPayload({ confidence: 0.99 }));
  assert.equal(h.decisions.length, 1);
  assert.equal(h.decisions[0]!.outcome, 'killed');
  assert.equal(h.aired.length, 0);
});

// ── §5: defect handling, standalone (independent of the fixture) ───────────

test('missing confidence is treated as 0, suppressed, and logged as a defect (§5)', () => {
  const h = makeHarness();
  const raw = verdictPayloadRaw();
  delete raw.confidence;
  h.bus.emit('verdict', raw as unknown as VerdictPayload);

  assert.equal(h.decisions[0]!.outcome, 'suppressed');
  assert.equal(h.decisions[0]!.confidence, 0);
  assert.equal(h.aired.length, 0);
  assert.equal(h.defects.length, 1);
});

test('out-of-range confidence is clamped, not rejected, and logged as a defect (§5)', () => {
  const high = makeHarness();
  high.bus.emit('verdict', verdictPayload({ confidence: 1.9 }));
  assert.equal(high.decisions[0]!.confidence, 1);
  assert.equal(high.decisions[0]!.outcome, 'aired');
  assert.equal(high.defects.length, 1);

  const low = makeHarness();
  low.bus.emit('verdict', verdictPayload({ confidence: -1.2 }));
  assert.equal(low.decisions[0]!.confidence, 0);
  assert.equal(low.decisions[0]!.outcome, 'suppressed');
  assert.equal(low.defects.length, 1);
});

// ── §6: latency ───────────────────────────────────────────────────────────────

// The 10 ms budget is for arithmetic, and that claim has two halves, tested separately so a
// busy machine cannot fail one of them by accident:
//   - structural: evaluation never leaves the call. By the time `emit` returns the decision
//     is on the bus and the instruction has been handed to the overlay — no await, no timer,
//     nothing that could ever wait on I/O. This is the part that cannot flake.
//   - timing: the MEDIAN over many evaluations. One scheduling hiccup (a GC pause, another
//     process taking the core: seen at 15 ms and 49 ms) moves the maximum, never the median.
test('policy evaluation is synchronous: decision and air instruction exist before emit returns', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => false } });

  for (let i = 1; i <= 20; i++) {
    h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
    assert.equal(h.decisions.length, i, 'the decision is emitted inside the call');
    assert.equal(h.aired.length, i, 'the overlay has been told inside the call');
  }
  assert.equal(timer.pendingCount(), 0, 'no timer was armed: nothing crosses an async boundary');
});

test('policy evaluation adds ≤10ms (median of many) — rule 3 / §6, it is arithmetic', () => {
  const h = makeHarness();
  for (let i = 0; i < 200; i++) h.bus.emit('verdict', verdictPayload({ confidence: 0.9 })); // warm up the JIT
  const samples: number[] = [];
  for (let i = 0; i < 1000; i++) {
    const start = performance.now();
    h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const median = samples[samples.length >> 1]!;
  assert.ok(median <= 10, `median evaluation took ${median}ms, over the 10ms budget`);
});

// ── Acceptance 4 (engine half): no console anywhere ─────────────────────────

test('a full run airs, marks, suppresses, and accepts operator calls with no console in existence at all', () => {
  const h = makeHarness();

  const verdictE = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 })); // aired
  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.3 })); // suppressed
  h.bus.emit('context.bubble', contextPayload({ confidence: 0.5 })); // aired_marked

  assert.deepEqual(
    h.decisions.map((d) => d.outcome),
    ['aired', 'suppressed', 'aired_marked'],
  );
  assert.equal(h.aired.length, 2);

  // Operator actions, called directly through the PolicyEngine facade —
  // exactly what a console would do, with no console object anywhere.
  assert.equal(h.engine.veto(verdictE.id, 'verdict_wrong'), true);
  h.engine.killTrack('context');
  assert.equal(h.engine.onScreen().length, 0);
  assert.equal(h.engine.setThreshold('rhetoric', 0.5, 0.2), true);
});

// ── §4.3: veto ────────────────────────────────────────────────────────────────

test('veto retracts, removes from onScreen, and records aired_duration_s in media time (rule 10-12, acceptance 5)', () => {
  const h = makeHarness();
  h.clock.advanceTo(100);
  const envelope = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  assert.equal(h.engine.onScreen().length, 1);

  h.clock.advanceTo(104.2);
  assert.equal(h.engine.veto(envelope.id, 'verdict_wrong', 'wrong claim'), true);

  assert.equal(h.engine.onScreen().length, 0, 'removed from onScreen, which backs the scoreboard');
  assert.equal(h.retracted.length, 1);
  assert.deepEqual(h.retracted[0], { target_id: envelope.id, track: 'verdict', reason: 'vetoed' });

  assert.equal(h.vetoed.length, 1);
  assert.equal(h.vetoed[0]!.target_id, envelope.id);
  assert.equal(h.vetoed[0]!.reason_code, 'verdict_wrong');
  assert.equal(h.vetoed[0]!.note, 'wrong claim');
  assert.ok(Math.abs(h.vetoed[0]!.aired_duration_s - 4.2) < 1e-9, 'aired_duration_s in media time');
  assert.equal(h.vetoed[0]!.vetoed_at_media_ts, 104.2);

  const vetoDecision = h.decisions.find((d) => d.outcome === 'vetoed');
  assert.ok(vetoDecision);
  assert.equal(vetoDecision!.target_id, envelope.id);
});

test('veto with no reason records successfully with reason_code null (rule 14, acceptance 6)', () => {
  const h = makeHarness();
  const envelope = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  assert.equal(h.engine.veto(envelope.id), true);
  assert.equal(h.vetoed.length, 1);
  assert.equal(h.vetoed[0]!.reason_code, null);
  assert.equal(h.vetoed[0]!.note, null);
});

test('a reason supplied on a later veto call within the correction window is recorded (§3.4)', () => {
  const h = makeHarness();
  const envelope = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));

  assert.equal(h.engine.veto(envelope.id), true); // immediate, no reason — never blocks
  assert.equal(h.vetoed.length, 1);
  assert.equal(h.vetoed[0]!.reason_code, null);

  assert.equal(h.engine.veto(envelope.id, 'verdict_wrong', 'confirmed wrong'), true);
  assert.equal(h.vetoed.length, 2, 'a correction event, not a duplicate retraction');
  assert.equal(h.vetoed[1]!.reason_code, 'verdict_wrong');
  assert.equal(h.vetoed[1]!.aired_duration_s, h.vetoed[0]!.aired_duration_s, 'original timing stands');

  // Rule 13: still cannot be undone — the item never returns to screen.
  assert.equal(h.engine.onScreen().length, 0);
});

test('veto on an item that already expired from screen still records and removes it (§5)', () => {
  const h = makeHarness();
  const envelope = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  // The engine has no notion of visual/overlay-side expiry — advancing media
  // time far past any plausible on-screen duration models "the overlay took
  // this down long ago." The veto must still succeed.
  h.clock.advanceTo(9999);
  assert.equal(h.engine.veto(envelope.id, 'evidence_weak'), true);
  assert.equal(h.vetoed.length, 1);
  assert.equal(h.vetoed[0]!.aired_duration_s, 9999);
});

test('veto during a global kill is accepted — kills and vetoes are independent (§5)', () => {
  const h = makeHarness();
  const envelope = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  h.engine.killAll();
  assert.equal(h.engine.onScreen().length, 0, 'killAll already cleared it');

  assert.equal(h.engine.veto(envelope.id, 'other'), true, 'veto still succeeds independently of the kill');
  assert.equal(h.vetoed.length, 1);
});

test('veto on an unknown target_id fails cleanly rather than fabricating a record', () => {
  const h = makeHarness();
  assert.equal(h.engine.veto('evt_UNKNOWN'), false);
  assert.equal(h.vetoed.length, 0);
});

// ── §4.4: kill switches ──────────────────────────────────────────────────────

test('killTrack clears only that track; other tracks keep airing (rule 15, acceptance 7)', () => {
  const h = makeHarness();
  const verdictE = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  const rhetoricE = h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  assert.equal(h.engine.onScreen().length, 2);

  h.engine.killTrack('rhetoric');

  assert.equal(h.engine.onScreen().length, 1);
  assert.equal(h.engine.onScreen()[0]!.event.id, verdictE.id, 'the verdict item is unaffected');
  assert.equal(h.retracted.length, 1);
  assert.deepEqual(h.retracted[0], { target_id: rhetoricE.id, track: 'rhetoric', reason: 'killed' });
  assert.equal(h.trackKilled.length, 1);
  assert.deepEqual(h.trackKilled[0], { track: 'rhetoric' });

  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.99 })); // blocked going forward
  assert.equal(h.decisions.at(-1)!.outcome, 'killed');

  h.bus.emit('verdict', verdictPayload({ confidence: 0.99 })); // unaffected track keeps working
  assert.equal(h.decisions.at(-1)!.outcome, 'aired');
});

test('killAll clears everything, blocks every track, and is idempotent (rule 16, acceptance 8, §5)', () => {
  const h = makeHarness();
  h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  h.bus.emit('context.bubble', contextPayload({ confidence: 0.9 }));
  assert.equal(h.engine.onScreen().length, 3);

  h.engine.killAll();
  assert.equal(h.engine.onScreen().length, 0);
  assert.equal(h.retracted.length, 3);
  assert.equal(h.killedAll.length, 1);

  h.bus.emit('verdict', verdictPayload({ confidence: 0.99 }));
  assert.equal(h.decisions.at(-1)!.outcome, 'killed');
  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.99 }));
  assert.equal(h.decisions.at(-1)!.outcome, 'killed');
  h.bus.emit('context.bubble', contextPayload({ confidence: 0.99 }));
  assert.equal(h.decisions.at(-1)!.outcome, 'killed');

  // §5: killAll while already killed is a no-op, not an error.
  assert.doesNotThrow(() => h.engine.killAll());
  assert.equal(h.killedAll.length, 1, 'no duplicate producer.killed_all event');
  assert.equal(h.trackKilled.length, 0, 'killAll never emits per-track kill events');
});

test('the kill switch works while the rest of the system is degraded — the last thing to fail (rule 19, acceptance 9)', () => {
  const h = makeHarness();
  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  assert.equal(h.engine.onScreen().length, 1);

  // Simulate the durable write path (decisions, producer.* logging —
  // everything downstream of this engine) failing. The in-process bus is not
  // an external system and stays reachable; every *write* through it now
  // throws, standing in for "the session record / ASR / whatever else is
  // degraded" per acceptance 9.
  const originalEmit = h.bus.emit.bind(h.bus);
  const blocked = new Set([
    'decision',
    'producer.track_killed',
    'producer.killed_all',
    'producer.track_revived',
  ]);
  (h.bus as unknown as { emit: typeof h.bus.emit }).emit = ((
    type: string,
    payload: unknown,
    ts?: number,
  ) => {
    if (blocked.has(type)) throw new Error(`[degraded] ${type} write failed`);
    return originalEmit(type as never, payload as never, ts);
  }) as typeof h.bus.emit;

  assert.doesNotThrow(() => h.engine.killTrack('rhetoric'));
  assert.equal(h.engine.onScreen().length, 0, 'local state cleared despite the degraded write path');
  assert.ok(
    h.defects.some((d) => d.includes('producer.track_killed')),
    'the failure was reported, not silently lost',
  );

  assert.doesNotThrow(() => h.engine.killAll());
  assert.equal(h.engine.onScreen().length, 0);

  // The block still holds going forward — state, not just the call, survived.
  // `h.aired` already holds 1 entry from the legitimate airing at the top of
  // this test; a new arrival on the killed track must not add a second.
  const airedBefore = h.aired.length;
  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.99 })); // airable events still flow
  assert.equal(h.aired.length, airedBefore, 'still blocked, regardless of the logging failures');
});

test('reviveTrack does not replay items suppressed while the track was killed (rule 17)', () => {
  const h = makeHarness();
  h.clock.advanceTo(10);
  h.engine.killTrack('verdict');
  assert.equal(h.trackKilled.length, 1);

  h.bus.emit('verdict', verdictPayload({ confidence: 0.99 })); // would have aired, but the track is dead
  assert.equal(h.decisions.at(-1)!.outcome, 'killed');
  assert.equal(h.aired.length, 0);

  h.clock.advanceTo(250);
  h.engine.reviveTrack('verdict');
  assert.equal(h.trackRevived.length, 1);
  assert.deepEqual(h.trackRevived[0], { track: 'verdict', duration_s: 240 });

  assert.equal(h.aired.length, 0, 'the item suppressed during the kill is not replayed');
  assert.equal(h.engine.onScreen().length, 0);

  h.bus.emit('verdict', verdictPayload({ confidence: 0.9 })); // works normally again
  assert.equal(h.decisions.at(-1)!.outcome, 'aired');
  assert.equal(h.aired.length, 1);
});

// ── §4.5: threshold adjustment ────────────────────────────────────────────────

test('a threshold change affects only the next item and logs both values (rule 21-22, acceptance 10)', () => {
  const h = makeHarness();
  const before = h.bus.emit('verdict', verdictPayload({ confidence: 0.5 })); // aired_marked under defaults
  assert.equal(h.decisions.at(-1)!.outcome, 'aired_marked');

  assert.equal(h.engine.setThreshold('verdict', 0.8, 0.55), true);
  assert.equal(h.thresholdChanged.length, 1);
  assert.deepEqual(h.thresholdChanged[0], {
    track: 'verdict',
    from: { air: 0.75, suppress: 0.45 },
    to: { air: 0.8, suppress: 0.55 },
  });

  const beforeDecision = h.decisions.find((d) => d.target_id === before.id)!;
  assert.deepEqual(beforeDecision.thresholds, { air: 0.75, suppress: 0.45 }, 'already-decided item is untouched');

  h.bus.emit('verdict', verdictPayload({ confidence: 0.5 })); // same confidence, new policy
  assert.equal(h.decisions.at(-1)!.outcome, 'suppressed');
  assert.deepEqual(h.decisions.at(-1)!.thresholds, { air: 0.8, suppress: 0.55 });
});

test('an invalid threshold pair is rejected and the previous values remain in force (rule 23, acceptance 11)', () => {
  const h = makeHarness();
  assert.equal(h.engine.setThreshold('verdict', 0.4, 0.6), false); // air below suppress
  assert.equal(h.thresholdChanged.length, 0);
  assert.deepEqual(h.engine.policyFor('verdict'), DEFAULT_TRACK_POLICIES.verdict);
  assert.equal(h.defects.length, 1, 'signaled so the console can alert');

  h.bus.emit('verdict', verdictPayload({ confidence: 0.5 })); // still governed by the old policy
  assert.equal(h.decisions.at(-1)!.outcome, 'aired_marked');
});

test('a threshold changed mid-flight, during the very evaluation it should not affect, uses the entry-time value (§5)', () => {
  const h = makeHarness();
  // Worst-case ordering: change the policy from inside the onAir callback
  // fired synchronously by the item's own evaluation.
  const off = h.engine.onAir(() => {
    h.engine.setThreshold('verdict', 0.9, 0.8);
  });

  const first = h.bus.emit('verdict', verdictPayload({ confidence: 0.8 })); // aired under 0.75/0.45
  const firstDecision = h.decisions.find((d) => d.target_id === first.id)!;
  assert.equal(firstDecision.outcome, 'aired');
  assert.deepEqual(firstDecision.thresholds, { air: 0.75, suppress: 0.45 });

  off();
  h.bus.emit('verdict', verdictPayload({ confidence: 0.8 })); // next item sees the new policy
  assert.equal(h.decisions.at(-1)!.outcome, 'aired_marked');
});

// ── §A/§B: pre-air hold window ───────────────────────────────────────────────
//
// CLAUDE.md non-negotiable 2, amended: a short, optional veto window on
// high-risk items only. Every test below that exercises the feature passes its
// own `hold` option — the harness's default (see makeHarness above) disables
// holding so the rest of this file, written before this feature existed,
// keeps testing exactly what it always tested. `createManualHoldTimer()` makes
// "hold_ms elapsed" a synchronous, deterministic `timer.fireAll()` call rather
// than a real wait.

test(
  'policy-engine.ts and pre-air.ts import nothing console-related — statically enforces ' +
    '"no console reference in scope," not just this file’s test setup',
  () => {
    const policyEngineSrc = readFileSync(new URL('./policy-engine.ts', import.meta.url), 'utf8');
    const preAirSrc = readFileSync(new URL('./pre-air.ts', import.meta.url), 'utf8');

    for (const src of [policyEngineSrc, preAirSrc]) {
      assert.ok(!src.includes("from './console.ts'"), 'no import of console.ts');
      assert.ok(!src.includes("from './alerts.ts'"), 'no import of alerts.ts');
    }
    // pre-air.ts has zero knowledge of the concept at all, not just no import of
    // the file — the hold's release callback cannot be made to check "does a
    // console exist" if the word never appears in the module that owns the timer.
    assert.ok(!/OperatorConsole/i.test(preAirSrc), 'pre-air.ts never references the console type by name');
  },
);

test('with no console constructed at all, a held item still airs after the timer (this is the whole point)', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => true } });

  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  assert.equal(h.aired.length, 0, 'held, not yet aired');
  assert.equal(h.decisions.length, 0, 'no decision emitted until release — see releaseHeld()');

  // The only thing that runs below is the timer firing on its own schedule.
  // Nothing console-shaped exists anywhere in this test's scope, imports, or
  // the modules it exercises (see the static-import test above).
  timer.fireAll();

  assert.equal(h.aired.length, 1);
  assert.equal(h.decisions.length, 1);
  assert.equal(h.decisions[0]!.outcome, 'aired');
  assert.equal(h.decisions[0]!.held_ms, DEFAULT_HOLD_MS);
});

test('with the console destroyed mid-hold, the item still airs', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => true } });

  // Stand-in for "a console is watching": subscribe through the same onAir
  // seam a real console/overlay would use, then unsubscribe mid-hold —
  // simulating the console being destroyed before the hold resolves.
  let consoleSawIt = false;
  const destroyConsole = h.engine.onAir(() => {
    consoleSawIt = true;
  });
  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  destroyConsole();

  timer.fireAll();

  assert.equal(consoleSawIt, false, 'the destroyed subscriber correctly never heard about it');
  assert.equal(h.aired.length, 1, 'a second, independent listener (h.aired) proves the item aired regardless');
  assert.equal(h.decisions.at(-1)!.outcome, 'aired');
});

test('a held item vetoed during the window emits vetoed with aired_duration_s: 0 and reaches no overlay listener', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => true } });

  const envelope = h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  assert.equal(h.aired.length, 0);
  assert.deepEqual(h.engine.heldItems!().map((i) => i.target_id), [envelope.id]);

  assert.equal(h.engine.veto(envelope.id, 'evidence_weak'), true);

  assert.equal(h.vetoed.length, 1);
  assert.equal(h.vetoed[0]!.target_id, envelope.id);
  assert.equal(h.vetoed[0]!.aired_duration_s, 0, 'never aired — the zero distinguishes this from a post-air veto');
  assert.equal(h.decisions.at(-1)!.outcome, 'vetoed');
  assert.equal(h.engine.heldItems!().length, 0, 'removed from the held queue');

  timer.fireAll(); // proves the timer was actually canceled, not merely ignored
  assert.equal(h.aired.length, 0, 'never reached the overlay onAir listener');
  assert.equal(h.retracted.length, 0, 'never reached onRetract either — the overlay was never told it existed');
  assert.equal(h.decisions.length, 1, 'no phantom second decision from the canceled timer');
});

test('a held item not vetoed airs with a held_ms matching the configured duration', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => true, hold_ms: 7_500 } });

  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  timer.fireAll();

  assert.equal(h.aired.length, 1);
  assert.equal(h.decisions.length, 1);
  assert.equal(h.decisions[0]!.outcome, 'aired');
  assert.equal(h.decisions[0]!.held_ms, 7_500);
});

test('the default risk profile holds every rhetoric finding and FALSE verdicts naming a speaker', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer } }); // production default shouldHold, not overridden

  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  h.bus.emit('verdict', verdictPayload({ confidence: 0.9, verdict: 'FALSE', speaker_roster_id: 'spk_1' }));

  assert.equal(h.aired.length, 0, 'both qualify and are held');
  assert.equal(timer.pendingCount(), 2);
  assert.equal(h.engine.heldItems!().length, 2);

  timer.fireAll();
  assert.equal(h.aired.length, 2);
  assert.ok(h.decisions.every((d) => d.held_ms === DEFAULT_HOLD_MS));
});

// ── Hold clamped to the time left before the item's moment ───────────────────
//
// The hold is spent out of the broadcast delay. Its length is
// clamp(anchor + delay + lead_in - now, 0, default): the full hold when there is slack, a
// shorter one when the card is nearly due, none when it is already late. It is still a
// plain timer that fires on its own, whatever length it was armed with.

function heldAt(latencyS: number, airTiming: PolicyEngineOptions['airTiming'], hold: PolicyEngineOptions['hold'] = {}) {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => true, ...hold }, ...(airTiming ? { airTiming } : {}) });
  h.clock.advanceTo(latencyS);
  h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }), 0); // about media 0
  return { h, timer };
}

test('hold clamp: full hold while there is slack, shortened when nearly late, none when late', () => {
  const cases: Array<[latencyS: number, expectedHoldMs: number | null]> = [
    [10, 5_000],
    [40, 5_000], // exactly the default fits
    [42, 3_000], // 3 s left
    [44.5, 500],
    [45, null], // the moment is now: nothing left to spend
    [60, null], // long past it
  ];
  for (const [latencyS, expected] of cases) {
    const { h, timer } = heldAt(latencyS, { delayS: 45 });
    if (expected === null) {
      assert.equal(timer.pendingCount(), 0, `latency ${latencyS}: no timer armed`);
      assert.equal(h.aired.length, 1, `latency ${latencyS}: aired immediately`);
      assert.equal('held_ms' in h.decisions[0]!, false, `latency ${latencyS}: absent held_ms means it aired immediately`);
    } else {
      assert.equal(h.engine.heldItems!()[0]!.hold_ms, expected, `latency ${latencyS}: hold length`);
      assert.equal(h.aired.length, 0);
      timer.fireAll(); // the timer fires on its own, whatever its length
      assert.equal(h.aired.length, 1);
      assert.equal(h.decisions[0]!.held_ms, expected, `latency ${latencyS}: the record carries the length actually held`);
    }
  }
});

test('hold clamp: lead-in moves the moment the hold is measured against', () => {
  assert.equal(heldAt(42, { delayS: 45, leadInS: 2 }).h.engine.heldItems!()[0]!.hold_ms, 5_000, 'later moment, full hold');
  assert.equal(heldAt(42, { delayS: 45, leadInS: -2 }).h.engine.heldItems!()[0]!.hold_ms, 1_000, 'earlier moment, shorter hold');
  assert.equal(heldAt(44, { delayS: 45, leadInS: -2 }).timer.pendingCount(), 0, 'earlier moment already past: no hold');
});

test('hold clamp: never longer than the configured default, and a custom default is the ceiling', () => {
  assert.equal(heldAt(0, { delayS: 45 }, { hold_ms: 7_500 }).h.engine.heldItems!()[0]!.hold_ms, 7_500);
  assert.equal(heldAt(40, { delayS: 45 }, { hold_ms: 7_500 }).h.engine.heldItems!()[0]!.hold_ms, 5_000);
});

test('hold clamp: with no delay the hold is the flat default, however late the item is', () => {
  for (const airTiming of [undefined, { delayS: 0 }, { delayS: 0, leadInS: 3 }]) {
    const { h, timer } = heldAt(500, airTiming);
    assert.equal(h.engine.heldItems!()[0]!.hold_ms, DEFAULT_HOLD_MS);
    timer.fireAll();
    assert.equal(h.decisions[0]!.held_ms, DEFAULT_HOLD_MS);
  }
});

test('hold clamp: a shortened hold can still be vetoed, and still fires with no one watching', () => {
  const { h, timer } = heldAt(43, { delayS: 45 });
  const id = h.engine.heldItems!()[0]!.target_id;
  assert.equal(h.engine.veto(id, null), true);
  assert.equal(h.vetoed[0]!.aired_duration_s, 0);
  timer.fireAll();
  assert.equal(h.aired.length, 0, 'the cancelled timer did not release it');

  const second = heldAt(43, { delayS: 45 });
  second.timer.fireAll();
  assert.equal(second.h.aired.length, 1, 'unvetoed, it airs on its own');
});

test('non-qualifying items are unaffected by the hold feature and carry no held_ms', () => {
  const timer = createManualHoldTimer();
  // The real default risk profile — proves TRUE verdicts, FALSE verdicts with no
  // bound speaker, and context items are correctly excluded end-to-end, not just
  // that some override happens to skip them.
  const h = makeHarness({ hold: { timer } });

  h.bus.emit('verdict', verdictPayload({ confidence: 0.9, verdict: 'TRUE', speaker_roster_id: 'spk_1' }));
  h.bus.emit('verdict', verdictPayload({ confidence: 0.9, verdict: 'FALSE', speaker_roster_id: null }));
  h.bus.emit('context.bubble', contextPayload({ confidence: 0.9 }));

  assert.equal(h.aired.length, 3, 'all three aired immediately — no hold applied');
  assert.equal(timer.pendingCount(), 0, 'nothing was ever armed for these items');
  for (const d of h.decisions) {
    assert.equal('held_ms' in d, false, `${d.track} decision must not carry held_ms`);
  }
});

test('killTrack clears that track’s held queue too — a held item does not go on to air', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => true } });

  const rhetoricE = h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  const verdictE = h.bus.emit('verdict', verdictPayload({ confidence: 0.9 }));
  assert.equal(h.engine.heldItems!().length, 2);

  h.engine.killTrack('rhetoric');

  assert.equal(h.engine.heldItems!().length, 1);
  assert.equal(h.engine.heldItems!()[0]!.target_id, verdictE.id, 'the other track’s held item is untouched');
  assert.ok(h.decisions.some((d) => d.target_id === rhetoricE.id && d.outcome === 'killed'));

  timer.fireAll();
  const airedIds = h.aired.map((a) => a.event.id);
  assert.ok(!airedIds.includes(rhetoricE.id), 'the killed item never aired');
  assert.ok(airedIds.includes(verdictE.id), 'the unaffected item aired normally');
});

test('killAll during a hold clears it and the item never airs', () => {
  const timer = createManualHoldTimer();
  const h = makeHarness({ hold: { timer, shouldHold: () => true } });

  const envelope = h.bus.emit('rhetoric.finding', rhetoricPayload({ confidence: 0.9 }));
  assert.equal(h.engine.heldItems!().length, 1);

  h.engine.killAll();

  assert.equal(h.engine.heldItems!().length, 0);
  assert.ok(h.decisions.some((d) => d.target_id === envelope.id && d.outcome === 'killed'));

  timer.fireAll(); // proves the timer was actually canceled, not merely ignored
  assert.equal(h.aired.length, 0, 'never airs');
  assert.equal(
    h.decisions.filter((d) => d.target_id === envelope.id).length,
    1,
    'no second, phantom decision from a release that should never have fired',
  );
});
