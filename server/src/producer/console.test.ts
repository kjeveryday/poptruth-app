// ── Operator console tests ───────────────────────────────────────────────────
//
// The defining constraint (PRD §6, acceptance 4 and 13): console availability
// is NOT required for airing. Two tests below are direct proofs of that:
//   - "a full session airs correctly with no console constructed at all"
//     (acceptance 4) never imports/calls createOperatorConsole.
//   - "console destroyed mid-session and reconstructed" (acceptance 13) tears
//     one down, keeps the bus running with zero console instances alive, then
//     builds a new one and checks missed_since_seq — and, per defect 2, that the
//     feed segment log survived the teardown too.
//
// Everything else here proves the console is a thin proxy: delegation to a
// fake PolicyEngine (spied), identity-forwarding to a fake SessionControl, the
// feed segment log carrying both timebases, and operator attribution.
//
// Defect 2 (§4.7 rule 29): the feed segment log used to live only in a console
// instance's memory and evaporate on reconstruction, even though the underlying
// `producer.feed_toggled` events are durable on the bus. `FakeEventLogStore`
// below stands in for the session record — it captures every event via
// `bus.onAll`, exactly as the real record does — so tests can hand a
// `FeedSegmentReader` to a reconstructed console and check the rebuild.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import { TRACKS, type Envelope, type RosterEntry, type SourceType, type Track } from '../core/envelope.ts';
import { DEFAULT_TRACK_POLICIES, type AirInstruction, type PolicyEngine, type TrackPolicy } from './types.ts';
import { createPolicyEngine } from './policy-engine.ts';
import {
  createOperatorConsole,
  type FeedSegmentReader,
  type ObsController,
  type OperatorConsoleOptions,
} from './console.ts';
import type { EventQuery } from '../record/types.ts';
import type {
  CreateSessionInput,
  CreateSessionResult,
  SessionControl,
} from '../feed/session/control.ts';

// ── Fake durable log — stands in for the session record ─────────────────────

class FakeEventLogStore implements FeedSegmentReader {
  events: Envelope[] = [];

  /** Wire with `bus.onAll(store.append)` to capture everything, like the real
   *  session record does. */
  append = (event: Envelope): void => {
    this.events.push(event);
  };

  getEvents(sessionId: string, query: EventQuery = {}): Envelope[] {
    return this.events.filter(
      (e) => e.session_id === sessionId && (query.type === undefined || e.type === query.type),
    );
  }
}

class ThrowingReader implements FeedSegmentReader {
  getEvents(): Envelope[] {
    throw new Error('record unavailable');
  }
}

// ── Fakes ─────────────────────────────────────────────────────────────────────

class FakePolicyEngine implements PolicyEngine {
  policies: Record<Track, TrackPolicy> = structuredCloneLike(DEFAULT_TRACK_POLICIES);
  screen: AirInstruction[] = [];
  calls: Array<{ op: string; args: unknown[] }> = [];

  policyFor(track: Track): TrackPolicy {
    return this.policies[track];
  }
  onAir(): () => void {
    return () => {};
  }
  onRetract(): () => void {
    return () => {};
  }
  veto(targetId: string, reason?: string | null, note?: string | null): boolean {
    this.calls.push({ op: 'veto', args: [targetId, reason ?? null, note ?? null] });
    return true;
  }
  killTrack(track: Track): void {
    this.calls.push({ op: 'killTrack', args: [track] });
    this.policies[track] = { ...this.policies[track], enabled: false };
  }
  reviveTrack(track: Track): void {
    this.calls.push({ op: 'reviveTrack', args: [track] });
    this.policies[track] = { ...this.policies[track], enabled: true };
  }
  killAll(): void {
    this.calls.push({ op: 'killAll', args: [] });
    for (const t of TRACKS) this.policies[t] = { ...this.policies[t], enabled: false };
  }
  setThreshold(track: Track, air: number, suppress: number): boolean {
    this.calls.push({ op: 'setThreshold', args: [track, air, suppress] });
    if (air <= suppress) return false;
    this.policies[track] = { ...this.policies[track], air_threshold: air, suppress_threshold: suppress };
    return true;
  }
  onScreen(): readonly AirInstruction[] {
    return this.screen;
  }
}

function structuredCloneLike<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

class FakeSessionControl implements SessionControl {
  calls: string[] = [];
  createResult: CreateSessionResult = { id: 'ses_FAKE', stream_key: null, roster: [] };

  async createSession(_input: CreateSessionInput): Promise<CreateSessionResult> {
    this.calls.push('createSession');
    return this.createResult;
  }
  async startSession(id: string): Promise<void> {
    this.calls.push(`startSession:${id}`);
  }
  async stopSession(id: string): Promise<void> {
    this.calls.push(`stopSession:${id}`);
  }
  updateRoster(id: string, _roster: RosterEntry[]): void {
    this.calls.push(`updateRoster:${id}`);
  }
  reassignSpeaker(id: string, diarizationId: number, rosterId: string | null): void {
    this.calls.push(`reassignSpeaker:${id}:${diarizationId}:${rosterId ?? 'null'}`);
  }
  async rerunSession(id: string): Promise<{ session_id: string }> {
    this.calls.push(`rerunSession:${id}`);
    return { session_id: `${id}.r1` };
  }
}

class FakeObs implements ObsController {
  calls: boolean[] = [];
  shouldThrow = false;
  setSceneVisible(visible: boolean): void {
    if (this.shouldThrow) throw new Error('obs unreachable');
    this.calls.push(visible);
  }
}

function harness(overrides: Partial<OperatorConsoleOptions> = {}) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
  const engine = new FakePolicyEngine();
  const sessionControl = new FakeSessionControl();

  const consoleInstance = createOperatorConsole({
    policyEngine: engine,
    sessionControl,
    bus,
    now: () => Date.parse('2026-07-30T20:30:00.000Z'),
    ...overrides,
  });

  return { bus, clock, engine, sessionControl, console: consoleInstance };
}

// ── Delegation, no duplicate logic ──────────────────────────────────────────

test('veto/killTrack/reviveTrack/killAll/setThreshold delegate to the engine exactly once each, with no console-side policy logic', () => {
  const { console: c, engine } = harness();

  assert.equal(c.veto('op_1', 'evt_1', 'verdict_wrong', 'bad call'), true);
  c.killTrack('op_1', 'rhetoric');
  c.reviveTrack('op_1', 'rhetoric');
  c.killAll('op_1');
  assert.equal(c.setThreshold('op_1', 'verdict', 0.8, 0.5), true);

  assert.deepEqual(
    engine.calls.map((x) => x.op),
    ['veto', 'killTrack', 'reviveTrack', 'killAll', 'setThreshold'],
  );
  assert.deepEqual(engine.calls[0]?.args, ['evt_1', 'verdict_wrong', 'bad call']);
  assert.deepEqual(engine.calls[4]?.args, ['verdict', 0.8, 0.5]);

  // Proof of "no duplicate logic": mutate the engine directly (bypassing the
  // console entirely) and confirm the console's snapshot reflects it without
  // any further console call — there is no cached copy to go stale.
  engine.policies.context = { ...engine.policies.context, enabled: false };
  assert.ok(c.snapshot().killed_tracks.includes('context'));
});

test('an invalid threshold pair is rejected by the engine and the console just relays the false', () => {
  const { console: c, engine } = harness();
  const result = c.setThreshold('op_1', 'verdict', 0.4, 0.5); // air < suppress
  assert.equal(result, false);
  assert.equal(engine.policies.verdict.air_threshold, DEFAULT_TRACK_POLICIES.verdict.air_threshold);
});

// ── Session ops proxy verbatim ──────────────────────────────────────────────

test('session lifecycle operations are the injected SessionControl, not a reimplementation', async () => {
  const { console: c, sessionControl } = harness();

  assert.equal(c.session, sessionControl, 'console.session must be the exact injected instance, not a wrapper');

  await c.session.createSession({ title: 'Debate', source: { type: 'file' }, language: 'en' });
  await c.session.startSession('ses_FAKE');
  c.session.updateRoster('ses_FAKE', []);
  c.session.reassignSpeaker('ses_FAKE', 0, 'spk_1');
  await c.session.stopSession('ses_FAKE');

  assert.deepEqual(sessionControl.calls, [
    'createSession',
    'startSession:ses_FAKE',
    'updateRoster:ses_FAKE',
    'reassignSpeaker:ses_FAKE:0:spk_1',
    'stopSession:ses_FAKE',
  ]);
});

// ── Feed toggle (§4.7, acceptance 12) ───────────────────────────────────────

test('toggling the feed emits producer.feed_toggled and writes a segment with both media and wall-clock time', () => {
  const { bus, clock, console: c } = harness();
  clock.advanceTo(100);

  const events: Array<{ type: string; payload: unknown }> = [];
  bus.on('producer.feed_toggled', (e) => events.push({ type: e.type, payload: e.payload }));

  c.setFeedVisible('op_1', false);

  assert.equal(events.length, 1);
  assert.deepEqual(events[0]?.payload, { visible: false, wall_clock: '2026-07-30T20:30:00.000Z' });

  const segments = c.feedSegments();
  assert.equal(segments.length, 2);
  assert.equal(segments[0]?.visible, true);
  assert.equal(segments[0]?.to_media_ts, 100);
  assert.equal(segments[0]?.to_wall_clock, '2026-07-30T20:30:00.000Z');
  assert.equal(segments[1]?.visible, false);
  assert.equal(segments[1]?.from_media_ts, 100);
  assert.equal(segments[1]?.from_wall_clock, '2026-07-30T20:30:00.000Z');
  assert.equal(segments[1]?.to_media_ts, null);
});

test('toggling to the same visibility is a no-op: no event, no new segment', () => {
  const { bus, console: c } = harness();
  let fired = 0;
  bus.on('producer.feed_toggled', () => fired++);

  c.setFeedVisible('op_1', true); // already visible by default
  assert.equal(fired, 0);
  assert.equal(c.feedSegments().length, 1);
});

test('feed toggled with no overlay connected is still recorded and is readable via snapshot when the overlay connects later', () => {
  const { console: c } = harness();
  // No subscriber to producer.feed_toggled at all — simulates §5's "no overlay
  // connected" row.
  c.setFeedVisible('op_1', false);
  assert.equal(c.feedVisible(), false);
  assert.equal(c.snapshot().feed_visible, false);

  // "Overlay connects" later: it just reads current state off the snapshot.
  // Nothing about the toggle needed to have been observed live.
  assert.equal(c.snapshot().feed_visible, false);
});

test('OBS controller absent: setFeedVisible still records state correctly', () => {
  const { console: c } = harness(); // no obs option
  assert.doesNotThrow(() => c.setFeedVisible('op_1', false));
  assert.equal(c.feedVisible(), false);
});

test('OBS controller present is driven with the new visibility', () => {
  const obs = new FakeObs();
  const { console: c } = harness({ obs });
  c.setFeedVisible('op_1', false);
  c.setFeedVisible('op_1', true);
  assert.deepEqual(obs.calls, [false, true]);
});

test('a throwing OBS controller does not prevent the state change from being recorded', () => {
  const obs = new FakeObs();
  obs.shouldThrow = true;
  const { console: c } = harness({ obs });
  assert.doesNotThrow(() => c.setFeedVisible('op_1', false));
  assert.equal(c.feedVisible(), false);
  assert.equal(c.feedSegments().at(-1)?.visible, false);
});

// ── Feed segment log rebuild from the durable record (defect 2, rule 29) ────

test('console constructed with no reader works fine and starts with an empty (single-open-segment) log', () => {
  const { console: c } = harness(); // no `record` option at all
  assert.equal(c.feedSegments().length, 1);
  assert.equal(c.feedSegments()[0]?.to_media_ts, null);
  assert.equal(c.feedVisible(), true);
});

test('a reader with no history for this session is equivalent to no reader at all', () => {
  const store = new FakeEventLogStore(); // never wired to the bus — stays empty
  const { console: c } = harness({ record: store });
  assert.equal(c.feedSegments().length, 1);
  assert.equal(c.feedSegments()[0]?.to_media_ts, null);
  assert.equal(c.feedVisible(), true);
});

test('a throwing reader does not prevent construction — falls back to an empty segment log', () => {
  let c!: ReturnType<typeof harness>['console'];
  assert.doesNotThrow(() => {
    c = harness({ record: new ThrowingReader() }).console;
  });
  assert.equal(c.feedSegments().length, 1);
  assert.equal(c.feedVisible(), true);
});

test('segment log rebuilt from producer.feed_toggled on construction, with each segment correctly closed', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_REBUILD', clock, onSubscriberError: () => {} });
  const store = new FakeEventLogStore();
  bus.onAll(store.append);

  const engine = new FakePolicyEngine();
  const sessionControl = new FakeSessionControl();
  const consoleA = createOperatorConsole({
    policyEngine: engine,
    sessionControl,
    bus,
    now: () => Date.parse('2026-07-30T20:00:00.000Z'),
  });

  clock.advanceTo(10);
  consoleA.setFeedVisible('op_1', false); // true -> false at t=10
  clock.advanceTo(40);
  consoleA.setFeedVisible('op_1', true); // false -> true at t=40
  consoleA.destroy();

  // A fresh console, same session, no console instance alive in between — rebuilt
  // purely from what the fake record captured off the bus.
  const consoleB = createOperatorConsole({
    policyEngine: engine,
    sessionControl,
    bus,
    record: store,
    now: () => Date.parse('2026-07-30T20:05:00.000Z'),
  });

  const segments = consoleB.feedSegments();
  assert.equal(segments.length, 3, 'pre-first-flip, true->false, and the open false->true segment');

  // Segment 0: state before the first recorded flip, inferred as the negation of
  // that flip's resulting visibility (true), closed at the first flip's own time.
  assert.equal(segments[0]?.visible, true);
  assert.equal(segments[0]?.to_media_ts, 10);

  // Segment 1: opened by the first flip, closed by the second.
  assert.equal(segments[1]?.visible, false);
  assert.equal(segments[1]?.from_media_ts, 10);
  assert.equal(segments[1]?.to_media_ts, 40);

  // Segment 2: opened by the second (most recent) flip, left open — this is "leave
  // the final one open."
  assert.equal(segments[2]?.visible, true);
  assert.equal(segments[2]?.from_media_ts, 40);
  assert.equal(segments[2]?.to_media_ts, null);
  assert.equal(segments[2]?.to_wall_clock, null);
});

test('a console reconstructed after a toggle comes up with the correct current visibility, even disagreeing with the default', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_DISAGREE', clock, onSubscriberError: () => {} });
  const store = new FakeEventLogStore();
  bus.onAll(store.append);

  const engine = new FakePolicyEngine();
  const sessionControl = new FakeSessionControl();
  const consoleA = createOperatorConsole({ policyEngine: engine, sessionControl, bus });

  clock.advanceTo(5);
  consoleA.setFeedVisible('op_1', false); // last recorded state: OFF
  consoleA.destroy();

  // The default (`initialFeedVisible ?? true`) says ON — the rebuilt state must
  // win anyway, per §5's disagreeing-default case.
  const consoleB = createOperatorConsole({
    policyEngine: engine,
    sessionControl,
    bus,
    record: store,
    initialFeedVisible: true,
  });

  assert.equal(consoleB.feedVisible(), false, 'must come up OFF, matching the log, not reset to the default');
  assert.equal(consoleB.snapshot().feed_visible, false);
});

// ── Two operators, last write wins, both attributed ─────────────────────────

test('two operators acting on the same track: last write wins, both actions are attributed', () => {
  const { console: c, engine } = harness();

  c.setThreshold('op_alice', 'verdict', 0.8, 0.5);
  c.setThreshold('op_bob', 'verdict', 0.9, 0.6);

  // Last write wins: the engine's final state is Bob's.
  assert.equal(engine.policies.verdict.air_threshold, 0.9);
  assert.equal(engine.policies.verdict.suppress_threshold, 0.6);

  const log = c.actionLog();
  const thresholdActions = log.filter((a) => a.op === 'setThreshold');
  assert.deepEqual(
    thresholdActions.map((a) => a.operator_id),
    ['op_alice', 'op_bob'],
  );
});

// ── Acceptance 4: console entirely absent, session airs correctly ──────────

test('acceptance 4 — with no OperatorConsole ever constructed, a full session runs and airs correctly', () => {
  // Deliberately: this test never imports createOperatorConsole's result into
  // scope and never calls it. Only the engine and the bus — the live path —
  // are used, proving the console is not a dependency of airing.
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_NOCONSOLE', clock, onSubscriberError: () => {} });
  const engine = new FakePolicyEngine();

  const aired: string[] = [];
  bus.on('decision', (e) => {
    if (e.payload.outcome === 'aired' || e.payload.outcome === 'aired_marked') {
      aired.push(e.payload.target_id);
    }
  });

  // Simulate three items clearing the engine and airing, exactly as the real
  // policy engine would drive it — no console object exists anywhere in this
  // test's scope.
  for (const id of ['evt_1', 'evt_2', 'evt_3']) {
    clock.advanceTo(clock.now() + 1);
    engine.screen.push({
      event: {
        v: 1,
        id,
        session_id: 'ses_NOCONSOLE',
        type: 'verdict',
        seq: 1,
        emitted_at: new Date(0).toISOString(),
        media_ts: clock.now(),
        payload: {
          claim: 'x',
          verdict: 'TRUE',
          explanation: 'y',
          speaker_roster_id: null,
          source_utterance_ids: [],
          sources: [],
          panel: { outcome: 'unanimous', lens_verdicts: {} },
          confidence: 0.9,
          confidence_label: 'HIGH',
        },
      },
      track: 'verdict',
      marked: false,
      thresholds: { air: 0.75, suppress: 0.45 },
      confidence: 0.9,
    });
    bus.emit('decision', {
      target_id: id,
      track: 'verdict',
      outcome: 'aired',
      confidence: 0.9,
      thresholds: { air: 0.75, suppress: 0.45 },
      auto: true,
      decided_at_media_ts: clock.now(),
    });
  }

  assert.deepEqual(aired, ['evt_1', 'evt_2', 'evt_3']);
  assert.equal(engine.onScreen().length, 3);
  assert.equal(bus.seq, 3, 'seq stayed gapless with zero console involvement');
});

// ── Acceptance 13: console destroyed mid-session and reconstructed ─────────

test('acceptance 13 — console destroyed mid-session, airing continues uninterrupted, reconnect reports what was missed', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_RECONNECT', clock, onSubscriberError: () => {} });
  const engine = new FakePolicyEngine();
  const sessionControl = new FakeSessionControl();

  // Stands in for the session record: captures every bus event, the same way
  // record/ingest.ts's real subscriber does, so the reconnect below can rebuild
  // the feed segment log from durable history (defect 2).
  const store = new FakeEventLogStore();
  bus.onAll(store.append);

  const consoleA = createOperatorConsole({ policyEngine: engine, sessionControl, bus });
  consoleA.killTrack('op_1', 'context'); // some ops happen before disconnect
  consoleA.setFeedVisible('op_1', false); // and the feed gets toggled off
  const { lastSeq } = consoleA.destroy();
  assert.equal(lastSeq, 1, 'one bus event so far — the feed toggle (killTrack never touches the bus)');

  // Console is gone. Airing keeps happening — this is the whole point of the
  // constraint. Emit several decisions with zero console instances alive.
  const airedWhileDisconnected: string[] = [];
  bus.on('decision', (e) => airedWhileDisconnected.push(e.payload.target_id));
  for (let i = 0; i < 4; i++) {
    clock.advanceTo(clock.now() + 1);
    bus.emit('decision', {
      target_id: `evt_${i}`,
      track: 'verdict',
      outcome: 'aired',
      confidence: 0.9,
      thresholds: { air: 0.75, suppress: 0.45 },
      auto: true,
      decided_at_media_ts: clock.now(),
    });
  }
  assert.equal(airedWhileDisconnected.length, 4, 'airing was uninterrupted while no console existed');
  assert.equal(bus.seq, 5, 'the toggle plus the four decisions');

  // Reconnect: a new console instance, told what the old one last saw, and given
  // the durable reader so it can rebuild the feed segment log.
  const consoleB = createOperatorConsole({
    policyEngine: engine,
    sessionControl,
    bus,
    lastSeenSeq: lastSeq,
    record: store,
  });

  assert.equal(consoleB.snapshot().missed_since_seq, 4, 'four events happened while disconnected');
  // The engine state from before the disconnect (killTrack('context')) is
  // still visible — nothing was lost or reset by the console's absence.
  assert.ok(consoleB.snapshot().killed_tracks.includes('context'));

  // Defect 2: the feed segment log survived the teardown too, not just the
  // policy-engine state. The reconstructed console comes up still believing the
  // feed is off — the same state consoleA left it in — rather than resetting to
  // the `initialFeedVisible` default.
  assert.equal(consoleB.feedVisible(), false, 'segment log survived reconstruction');
  assert.equal(consoleB.snapshot().feed_visible, false);
  const segments = consoleB.feedSegments();
  assert.equal(segments.length, 2, 'the pre-toggle ON segment, then the open OFF segment');
  assert.equal(segments[0]?.visible, true);
  assert.equal(segments.at(-1)?.visible, false);
  assert.equal(segments.at(-1)?.to_media_ts, null, 'the current segment is left open');
});

test('a console with no prior seq (first connect) reports missed_since_seq as null', () => {
  const { console: c } = harness();
  assert.equal(c.snapshot().missed_since_seq, null);
});

// ── reviveAll, note, and kill state against the REAL engine ─────────────────

test('reviveAll revives every track through the engine and is attributed', () => {
  const { console: c, engine } = harness();
  c.killAll('op_1');
  engine.calls.length = 0;

  c.reviveAll('op_1');

  assert.deepEqual(
    engine.calls.map((x) => `${x.op}:${x.args[0]}`),
    TRACKS.map((t) => `reviveTrack:${t}`),
  );
  assert.deepEqual(c.snapshot().killed_tracks, []);
  assert.deepEqual(c.actionLog().at(-1)?.op, 'reviveAll');
  assert.equal(c.actionLog().at(-1)?.operator_id, 'op_1');
});

test('note appends an attributed entry without calling the engine', () => {
  const { console: c, engine } = harness();
  c.note('op_1', 'pin', 'evt_1');
  assert.equal(engine.calls.length, 0);
  assert.deepEqual(
    c.actionLog().map((r) => [r.operator_id, r.op, r.detail]),
    [['op_1', 'pin', 'evt_1']],
  );
});

test('against the real engine, snapshot().killed_tracks follows kills and revives (the engine never flips `enabled`)', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_REAL', clock, onSubscriberError: () => {} });
  const engine = createPolicyEngine(bus);
  const c = createOperatorConsole({ policyEngine: engine, sessionControl: new FakeSessionControl(), bus });

  assert.deepEqual(c.snapshot().killed_tracks, []);
  c.killTrack('op_1', 'rhetoric');
  assert.deepEqual(c.snapshot().killed_tracks, ['rhetoric']);
  assert.equal(c.snapshot().all_killed, false);
  c.killAll('op_1');
  assert.equal(c.snapshot().all_killed, true);
  c.reviveAll('op_1');
  assert.deepEqual(c.snapshot().killed_tracks, []);

  c.destroy();
  engine.killTrack('verdict'); // after destroy the console no longer follows the bus
  assert.deepEqual(c.snapshot().killed_tracks, []);
});

test('a console built after a kill replays it from the durable record', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_REPLAY', clock, onSubscriberError: () => {} });
  const store = new FakeEventLogStore();
  bus.onAll(store.append);
  const engine = createPolicyEngine(bus);

  engine.killTrack('context');
  engine.killTrack('verdict');
  engine.reviveTrack('verdict');

  const late = createOperatorConsole({
    policyEngine: engine,
    sessionControl: new FakeSessionControl(),
    bus,
    record: store,
  });
  assert.deepEqual(late.snapshot().killed_tracks, ['context']);
});
