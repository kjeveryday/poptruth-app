// ── Cross-component integration ───────────────────────────────────────────────
//
// The parts built separately, wired together the way a live session wires them:
//
//   track output → policy engine → decision → record → scoreboard / recap
//
// The single most important property proved here is the one docs/event-vocabulary.md
// warns about in "Notes for analysis" item 1: the presence of a `verdict` event does
// NOT mean it aired. Only the join with `decision` says what the audience saw. If
// that join is wrong the scoreboard shows a tally including things the producer
// killed, which is the failure the whole producer-controls PRD exists to prevent.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from './core/bus.ts';
import { ManualMediaClock } from './core/clock.ts';
import type { Envelope, VerdictPayload } from './core/envelope.ts';
import { createPolicyEngine } from './producer/index.ts';
import type { AirInstruction } from './producer/index.ts';
import { SqliteEventLogStore, RecordIngest, getScoreboard, getRecap } from './record/index.ts';

// ── Harness ─────────────────────────────────────────────────────────────────

const HARRIS = 'spk_HARRIS';
const VANCE = 'spk_VANCE';

interface Rig {
  bus: SessionBus;
  clock: ManualMediaClock;
  store: SqliteEventLogStore;
  engine: ReturnType<typeof createPolicyEngine>;
  aired: AirInstruction[];
  retracted: string[];
  emitVerdict(opts: {
    claim: string;
    verdict: VerdictPayload['verdict'];
    speaker: string | null;
    confidence: number;
    at: number;
  }): Envelope<'verdict'>;
  settle(): Promise<void>;
  teardown(): void;
}

function rig(): Rig {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({
    sessionId: 'ses_INTEGRATION',
    clock,
    onSubscriberError: () => {},
  });

  const store = new SqliteEventLogStore(':memory:');
  const ingest = new RecordIngest(bus, store);
  ingest.start();

  // This file tests the aired-only join between the policy engine and the record
  // (docs/event-vocabulary.md's "presence of a verdict event does NOT mean it
  // aired" warning), not the pre-air hold window — so, like
  // producer/policy-engine.test.ts's own harness, it opts out of holding here.
  // Without this, a FALSE verdict naming a speaker (the default hold's
  // qualifying case) would sit in a real, unresolved setTimeout for the
  // duration of the test instead of airing synchronously, which is what every
  // assertion below assumes.
  const engine = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const aired: AirInstruction[] = [];
  const retracted: string[] = [];
  engine.onAir((i) => aired.push(i));
  engine.onRetract((r) => retracted.push(r.target_id));

  // A session the record can attribute events to, with a roster for the scoreboard.
  bus.emit('session.created', {
    title: 'Integration debate',
    source_type: 'file',
    language: 'en',
    roster: [
      { id: HARRIS, name: 'Harris', role: 'participant', bound_diarization_id: 0 },
      { id: VANCE, name: 'Vance', role: 'participant', bound_diarization_id: 1 },
    ],
  });

  return {
    bus,
    clock,
    store,
    engine,
    aired,
    retracted,
    emitVerdict({ claim, verdict, speaker, confidence, at }) {
      clock.advanceTo(at);
      return bus.emit(
        'verdict',
        {
          claim,
          verdict,
          explanation: `explanation for ${claim}`,
          speaker_roster_id: speaker,
          source_utterance_ids: [],
          sources: [{ url: 'https://example.gov/x', publisher: 'example.gov' }],
          panel: {
            outcome: 'unanimous',
            lens_verdicts: { refute: verdict, sourcing: verdict, framing: verdict },
          },
          confidence,
          confidence_label: confidence >= 0.75 ? 'HIGH' : confidence >= 0.45 ? 'MEDIUM' : 'LOW',
        },
        at,
      );
    },
    async settle() {
      await ingest.flush();
    },
    teardown() {
      ingest.stop?.();
      store.close();
    },
  };
}

// ── The aired-only join ─────────────────────────────────────────────────────

test('the scoreboard counts what aired, not what was produced', async () => {
  const r = rig();

  // Verdict defaults: air 0.75, suppress 0.45.
  r.emitVerdict({ claim: 'aired one', verdict: 'FALSE', speaker: HARRIS, confidence: 0.92, at: 10 });
  r.emitVerdict({ claim: 'marked one', verdict: 'TRUE', speaker: HARRIS, confidence: 0.6, at: 20 });
  r.emitVerdict({
    claim: 'suppressed one',
    verdict: 'FALSE',
    speaker: HARRIS,
    confidence: 0.2,
    at: 30,
  });
  r.emitVerdict({ claim: 'aired two', verdict: 'TRUE', speaker: VANCE, confidence: 0.88, at: 40 });

  await r.settle();

  // Four verdicts were produced; three cleared the engine.
  assert.equal(r.aired.length, 3);
  assert.equal(r.aired.filter((a) => a.marked).length, 1, 'the mid-band item airs marked');

  const board = getScoreboard(r.store, 'ses_INTEGRATION');
  const harris = board.tallies.find((t) => t.roster_id === HARRIS)!;
  const vance = board.tallies.find((t) => t.roster_id === VANCE)!;

  assert.equal(harris.total, 2, 'the suppressed verdict must not reach the tally');
  assert.equal(harris.counts.FALSE, 1);
  assert.equal(harris.counts.TRUE, 1, 'a marked item still counts — the audience saw it');
  assert.equal(vance.total, 1);

  r.teardown();
});

test('every evaluation is recorded, including the suppression', async () => {
  const r = rig();
  r.emitVerdict({ claim: 'low', verdict: 'FALSE', speaker: HARRIS, confidence: 0.1, at: 10 });
  await r.settle();

  const decisions = r.store
    .getEvents('ses_INTEGRATION', { type: 'decision' })
    .map((e) => (e.payload as { outcome: string; confidence: number }));

  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]?.outcome, 'suppressed');
  assert.equal(
    decisions[0]?.confidence,
    0.1,
    'the confidence that fell short is the raw material for tuning thresholds',
  );

  const board = getScoreboard(r.store, 'ses_INTEGRATION');
  assert.equal(board.tallies.find((t) => t.roster_id === HARRIS)?.total, 0);

  r.teardown();
});

// ── Veto ────────────────────────────────────────────────────────────────────

test('a veto retracts the item and removes it from the tally', async () => {
  const r = rig();
  const aired = r.emitVerdict({
    claim: 'wrong about the senator',
    verdict: 'FALSE',
    speaker: HARRIS,
    confidence: 0.95,
    at: 100,
  });
  await r.settle();

  assert.equal(getScoreboard(r.store, 'ses_INTEGRATION').tallies.find((t) => t.roster_id === HARRIS)?.total, 1);

  r.clock.advanceTo(104.2);
  const vetoed = r.engine.veto(aired.id, 'verdict_wrong');
  await r.settle();

  assert.equal(vetoed, true);
  assert.deepEqual(r.retracted, [aired.id]);

  const board = getScoreboard(r.store, 'ses_INTEGRATION');
  assert.equal(
    board.tallies.find((t) => t.roster_id === HARRIS)?.total,
    0,
    'the tally must reflect what stands, not what briefly appeared on screen',
  );

  // The log keeps both — it aired, then it didn't.
  const outcomes = r.store
    .getEvents('ses_INTEGRATION', { type: 'decision' })
    .map((e) => (e.payload as { outcome: string }).outcome);
  assert.deepEqual(outcomes, ['aired', 'vetoed']);
  assert.equal(r.store.getEvents('ses_INTEGRATION', { type: 'producer.vetoed' }).length, 1);

  r.teardown();
});

test('a veto with no reason supplied records with a null reason', async () => {
  const r = rig();
  const aired = r.emitVerdict({
    claim: 'contested',
    verdict: 'MISLEADING',
    speaker: VANCE,
    confidence: 0.9,
    at: 50,
  });
  await r.settle();

  r.engine.veto(aired.id);
  await r.settle();

  const veto = r.store.getEvents('ses_INTEGRATION', { type: 'producer.vetoed' })[0];
  assert.equal((veto?.payload as { reason_code: unknown }).reason_code, null);

  r.teardown();
});

// ── Kill switches ───────────────────────────────────────────────────────────

test('killTrack blocks only its own track and records killed decisions', async () => {
  const r = rig();
  r.engine.killTrack('verdict');

  r.emitVerdict({ claim: 'blocked', verdict: 'TRUE', speaker: HARRIS, confidence: 0.99, at: 10 });
  r.clock.advanceTo(20);
  r.bus.emit(
    'context.bubble',
    {
      kind: 'topic_context',
      subject_roster_id: VANCE,
      topic: 'minimum wage',
      headline: 'Voted against the 2021 increase',
      detail: 'One of 42 senators opposing the Raise the Wage Act.',
      source: { url: 'https://senate.gov/x', publisher: 'senate.gov' },
      confidence: 0.9,
      relevance: 0.9,
    },
    20,
  );
  await r.settle();

  assert.equal(r.aired.length, 1, 'context still airs while verdict is killed');
  assert.equal(r.aired[0]?.track, 'context');

  const board = getScoreboard(r.store, 'ses_INTEGRATION');
  assert.equal(board.tallies.find((t) => t.roster_id === HARRIS)?.total, 0);

  const killed = r.store
    .getEvents('ses_INTEGRATION', { type: 'decision' })
    .filter((e) => (e.payload as { outcome: string }).outcome === 'killed');
  assert.equal(killed.length, 1);

  r.teardown();
});

// ── The record is off the critical path ─────────────────────────────────────

test('airing never waits on the record — the emit path returns before the write lands', async () => {
  const r = rig();
  r.emitVerdict({ claim: 'fast', verdict: 'TRUE', speaker: HARRIS, confidence: 0.9, at: 10 });

  // The engine has already aired it, synchronously, on the emit call.
  assert.equal(r.aired.length, 1);
  // The record has not necessarily written it yet — writes are async by design.
  await r.settle();
  assert.equal(r.store.getEvents('ses_INTEGRATION', { type: 'verdict' }).length, 1);

  r.teardown();
});

// ── Recap ───────────────────────────────────────────────────────────────────

test('the recap excludes suppressed and vetoed items but the log retains them', async () => {
  const r = rig();
  r.emitVerdict({ claim: 'kept', verdict: 'TRUE', speaker: HARRIS, confidence: 0.9, at: 10 });
  r.emitVerdict({ claim: 'dropped', verdict: 'FALSE', speaker: HARRIS, confidence: 0.1, at: 20 });
  const doomed = r.emitVerdict({
    claim: 'pulled',
    verdict: 'FALSE',
    speaker: VANCE,
    confidence: 0.9,
    at: 30,
  });
  await r.settle();
  r.clock.advanceTo(35);
  r.engine.veto(doomed.id, 'evidence_weak');
  await r.settle();

  const recap = getRecap(r.store, 'ses_INTEGRATION');
  const claims = recap.by_speaker.flatMap((s) => s.verdicts.map((v) => v.claim));

  assert.deepEqual(claims, ['kept']);
  assert.equal(
    r.store.getEvents('ses_INTEGRATION', { type: 'verdict' }).length,
    3,
    'all three remain in the log — exclusion is a view decision, not a deletion',
  );

  r.teardown();
});

test('a recap for a session with zero aired verdicts is valid, not an error', async () => {
  const r = rig();
  await r.settle();

  const recap = getRecap(r.store, 'ses_INTEGRATION');
  assert.equal(recap.session_id, 'ses_INTEGRATION');
  assert.deepEqual(
    recap.by_speaker.flatMap((s) => s.verdicts),
    [],
  );

  r.teardown();
});

// ── UNVERIFIABLE never airs ─────────────────────────────────────────────────

test('an UNVERIFIABLE verdict never reaches a tally even at high confidence', async () => {
  const r = rig();
  r.emitVerdict({
    claim: 'unknowable',
    verdict: 'UNVERIFIABLE',
    speaker: HARRIS,
    confidence: 0.99,
    at: 10,
  });
  await r.settle();

  const board = getScoreboard(r.store, 'ses_INTEGRATION');
  const harris = board.tallies.find((t) => t.roster_id === HARRIS)!;
  assert.equal(harris.total, 0, 'UNVERIFIABLE is filtered before display and never airs');
  assert.ok(!Object.keys(harris.counts).includes('UNVERIFIABLE'));

  r.teardown();
});
