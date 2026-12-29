// ── Pre-air gate tests ───────────────────────────────────────────────────────
//
// Unit tests for pre-air.ts in isolation — no SessionBus, no PolicyEngine, no
// console. The integration of this module into the live path (and the proof that
// airing never depends on a console) lives in policy-engine.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { Envelope, EventType, Thresholds, Track } from '../core/envelope.ts';
import {
  createManualHoldTimer,
  createPreAirGate,
  createRealHoldTimer,
  defaultShouldHold,
  DEFAULT_HOLD_MS,
  type PreAirGateInput,
} from './pre-air.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

function envelope<T extends EventType>(type: T, payload: unknown, id = 'evt_1'): Envelope<EventType> {
  return {
    v: 1,
    id,
    session_id: 'ses_TEST',
    type,
    seq: 1,
    emitted_at: new Date(0).toISOString(),
    media_ts: 0,
    payload: payload as Envelope<T>['payload'],
  } as Envelope<EventType>;
}

const THRESHOLDS: Thresholds = { air: 0.75, suppress: 0.45 };

function input(overrides: Partial<PreAirGateInput> = {}): PreAirGateInput {
  return {
    targetId: 'evt_1',
    track: 'rhetoric',
    event: envelope('rhetoric.finding', { technique: 'straw_man' }),
    confidence: 0.9,
    thresholds: THRESHOLDS,
    marked: false,
    heldAtMediaTs: 10,
    ...overrides,
  };
}

// ── defaultShouldHold (§A default risk profile) ──────────────────────────────

test('defaultShouldHold: every rhetoric finding qualifies, regardless of technique', () => {
  for (const technique of ['straw_man', 'whataboutism', 'gish_gallop']) {
    assert.equal(
      defaultShouldHold('rhetoric', envelope('rhetoric.finding', { technique })),
      true,
      technique,
    );
  }
});

test('defaultShouldHold: verdict qualifies only for FALSE with a bound speaker', () => {
  const withSpeaker = (verdict: string, speaker_roster_id: string | null) =>
    envelope('verdict', { verdict, speaker_roster_id });

  assert.equal(defaultShouldHold('verdict', withSpeaker('FALSE', 'spk_1')), true, 'FALSE + named speaker');
  assert.equal(defaultShouldHold('verdict', withSpeaker('FALSE', null)), false, 'FALSE + no speaker');
  assert.equal(defaultShouldHold('verdict', withSpeaker('TRUE', 'spk_1')), false, 'TRUE + named speaker');
  assert.equal(
    defaultShouldHold('verdict', withSpeaker('SUBSTANTIALLY TRUE', 'spk_1')),
    false,
    'SUBSTANTIALLY TRUE',
  );
  assert.equal(defaultShouldHold('verdict', withSpeaker('MISLEADING', 'spk_1')), false, 'MISLEADING');
});

test('defaultShouldHold: context never qualifies', () => {
  assert.equal(defaultShouldHold('context', envelope('context.bubble', {})), false);
});

// ── HoldTimer implementations ─────────────────────────────────────────────────

test('createRealHoldTimer: schedules with the real setTimeout/clearTimeout and cancel is idempotent', async () => {
  const timer = createRealHoldTimer();
  let fired = 0;
  const handle = timer.schedule(() => fired++, 5);
  timer.cancel(handle);
  assert.doesNotThrow(() => timer.cancel(handle)); // idempotent — already canceled

  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fired, 0, 'canceled before it could fire');
});

test('createManualHoldTimer: fireAll runs pending callbacks synchronously, in schedule order', () => {
  const timer = createManualHoldTimer();
  const order: number[] = [];
  timer.schedule(() => order.push(1), 1000);
  timer.schedule(() => order.push(2), 1);
  assert.equal(timer.pendingCount(), 2);

  timer.fireAll();
  assert.deepEqual(order, [1, 2], 'schedule order, not delay order — the manual timer has no notion of delay');
  assert.equal(timer.pendingCount(), 0);
});

test('createManualHoldTimer: a callback scheduled during fireAll waits for the next fireAll', () => {
  const timer = createManualHoldTimer();
  const order: string[] = [];
  timer.schedule(() => {
    order.push('first');
    timer.schedule(() => order.push('scheduled-during-fireAll'), 0);
  }, 0);

  timer.fireAll();
  assert.deepEqual(order, ['first']);
  assert.equal(timer.pendingCount(), 1);

  timer.fireAll();
  assert.deepEqual(order, ['first', 'scheduled-during-fireAll']);
});

test('createManualHoldTimer: cancel removes a pending callback so fireAll skips it', () => {
  const timer = createManualHoldTimer();
  let fired = false;
  const handle = timer.schedule(() => (fired = true), 0);
  timer.cancel(handle);
  timer.fireAll();
  assert.equal(fired, false);
  assert.doesNotThrow(() => timer.cancel(handle)); // idempotent
});

// ── PreAirGate ────────────────────────────────────────────────────────────────

test('gate.hold arms the timer and returns a HeldItem synchronously; onRelease has not run yet', () => {
  const timer = createManualHoldTimer();
  const gate = createPreAirGate({ timer, hold_ms: 5_000 });
  let released = 0;

  const item = gate.hold(input(), () => released++);

  assert.equal(item.target_id, 'evt_1');
  assert.equal(item.track, 'rhetoric');
  assert.equal(item.hold_ms, 5_000);
  assert.equal(item.held_at_media_ts, 10);
  assert.equal(released, 0, 'hold() itself never invokes onRelease');
  assert.equal(gate.isHeld('evt_1'), true);
  assert.deepEqual(gate.list(), [item]);
});

test('gate: the timer firing releases the item exactly once, unconditionally', () => {
  const timer = createManualHoldTimer();
  const gate = createPreAirGate({ timer, hold_ms: 5_000 });
  let released = 0;
  gate.hold(input(), () => released++);

  timer.fireAll();
  assert.equal(released, 1);
  assert.equal(gate.isHeld('evt_1'), false, 'removed from the held queue on release');
  assert.deepEqual(gate.list(), []);

  timer.fireAll(); // nothing pending — must not fire again
  assert.equal(released, 1);
});

test('gate.cancel stops the pending release and returns the held item; onRelease never runs', () => {
  const timer = createManualHoldTimer();
  const gate = createPreAirGate({ timer, hold_ms: 5_000 });
  let released = 0;
  gate.hold(input(), () => released++);

  const canceled = gate.cancel('evt_1');
  assert.ok(canceled);
  assert.equal(canceled?.target_id, 'evt_1');
  assert.equal(gate.isHeld('evt_1'), false);

  timer.fireAll();
  assert.equal(released, 0, 'canceling before fireAll must prevent onRelease entirely');
});

test('gate.cancel on an unknown or already-resolved target returns undefined', () => {
  const timer = createManualHoldTimer();
  const gate = createPreAirGate({ timer });
  assert.equal(gate.cancel('evt_UNKNOWN'), undefined);

  gate.hold(input(), () => {});
  gate.cancel('evt_1');
  assert.equal(gate.cancel('evt_1'), undefined, 'already canceled once — nothing left to cancel');
});

test('gate.clear(predicate) removes only matching items, cancels their timers, and never calls onRelease', () => {
  const timer = createManualHoldTimer();
  const gate = createPreAirGate({ timer, shouldHold: () => true });
  let rhetoricReleased = 0;
  let verdictReleased = 0;

  gate.hold(input({ targetId: 'evt_r', track: 'rhetoric' }), () => rhetoricReleased++);
  gate.hold(input({ targetId: 'evt_v', track: 'verdict' }), () => verdictReleased++);

  const cleared = gate.clear((item) => item.track === 'rhetoric');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0]?.target_id, 'evt_r');
  assert.equal(gate.isHeld('evt_r'), false);
  assert.equal(gate.isHeld('evt_v'), true, 'the non-matching item is untouched');

  timer.fireAll();
  assert.equal(rhetoricReleased, 0, 'cleared before it could fire');
  assert.equal(verdictReleased, 1, 'the untouched item still releases normally');
});

test('gate.clear() with no predicate clears every held item', () => {
  const timer = createManualHoldTimer();
  const gate = createPreAirGate({ timer, shouldHold: () => true });
  gate.hold(input({ targetId: 'evt_a' }), () => {});
  gate.hold(input({ targetId: 'evt_b' }), () => {});

  const cleared = gate.clear();
  assert.equal(cleared.length, 2);
  assert.deepEqual(gate.list(), []);
});

test('gate.list() is read-only in effect: mutating the returned array does not affect gate state', () => {
  const timer = createManualHoldTimer();
  const gate = createPreAirGate({ timer, shouldHold: () => true });
  gate.hold(input(), () => {});

  const snapshot = gate.list() as unknown[];
  snapshot.length = 0; // mutate the returned array

  assert.equal(gate.isHeld('evt_1'), true, 'gate state unaffected by mutating a prior snapshot');
});

test('gate.hold_ms and shouldHold reflect the configured options, defaulting to DEFAULT_HOLD_MS / defaultShouldHold', () => {
  const defaultGate = createPreAirGate({ timer: createManualHoldTimer() });
  assert.equal(defaultGate.hold_ms, DEFAULT_HOLD_MS);
  assert.equal(defaultGate.shouldHold('rhetoric', envelope('rhetoric.finding', {})), true);
  assert.equal(defaultGate.shouldHold('context', envelope('context.bubble', {})), false);

  const customGate = createPreAirGate({
    timer: createManualHoldTimer(),
    hold_ms: 1_234,
    shouldHold: (track: Track) => track === 'context',
  });
  assert.equal(customGate.hold_ms, 1_234);
  assert.equal(customGate.shouldHold('context', envelope('context.bubble', {})), true);
  assert.equal(customGate.shouldHold('rhetoric', envelope('rhetoric.finding', {})), false);
});
