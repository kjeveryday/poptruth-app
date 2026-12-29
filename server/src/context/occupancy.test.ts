// ── Screen occupancy / bubble throttle tests — §4.3, §4.2 rule 6 ──────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { DecisionOutcome, Envelope, Track } from '../core/envelope.ts';
import {
  attachBubbleThrottle,
  attachOccupancyMonitor,
  BubbleThrottle,
  DecisionOccupancyMonitor,
} from './occupancy.ts';
import { MIN_BUBBLE_INTERVAL_S, QUIET_WINDOW_S, type OccupancyMonitor } from './types.ts';

function makeBus(): SessionBus {
  const clock = new ManualMediaClock();
  clock.start();
  return new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
}

function decision(track: Track, outcome: DecisionOutcome, targetId = 'target_1'): Envelope<'decision'>['payload'] {
  return {
    target_id: targetId,
    track,
    outcome,
    confidence: 0.9,
    thresholds: { air: 0.6, suppress: 0.35 },
    auto: true,
    decided_at_media_ts: 0,
  };
}

// ── DecisionOccupancyMonitor — §4.3 rule 9 ────────────────────────────────────

describe('DecisionOccupancyMonitor — §4.3', () => {
  test('is quiet when nothing has ever aired', () => {
    const monitor = new DecisionOccupancyMonitor();
    assert.equal(monitor.isQuiet(0), true);
    assert.equal(monitor.isQuiet(1000), true);
  });

  test('is NOT quiet while within QUIET_WINDOW_S (20s) of a verdict airing', () => {
    const monitor = new DecisionOccupancyMonitor();
    monitor.noteAired('verdict', 10);

    assert.equal(monitor.isQuiet(10), false, 'the instant it airs, the screen is busy');
    assert.equal(monitor.isQuiet(10 + QUIET_WINDOW_S - 0.01), false, 'just under the window — still busy');
  });

  test('becomes quiet again exactly QUIET_WINDOW_S (20s) after the last verdict aired', () => {
    const monitor = new DecisionOccupancyMonitor();
    monitor.noteAired('verdict', 10);

    assert.equal(monitor.isQuiet(10 + QUIET_WINDOW_S), true);
  });

  test('a rhetoric finding airing also marks the screen busy', () => {
    const monitor = new DecisionOccupancyMonitor();
    monitor.noteAired('rhetoric', 5);

    assert.equal(monitor.isQuiet(6), false);
    assert.equal(monitor.isQuiet(5 + QUIET_WINDOW_S), true);
  });

  test('the more recent of verdict/rhetoric determines quiet, not the first', () => {
    const monitor = new DecisionOccupancyMonitor();
    monitor.noteAired('verdict', 0);
    monitor.noteAired('rhetoric', 15);

    // 20s after the verdict (ts=20) but only 5s after the later rhetoric finding.
    assert.equal(monitor.isQuiet(20), false, 'the rhetoric finding at 15 is what should still be holding the screen');
    assert.equal(monitor.isQuiet(15 + QUIET_WINDOW_S), true);
  });

  test('a context bubble airing does not mark the screen busy (rule 10: a bubble does not compete with itself)', () => {
    const monitor = new DecisionOccupancyMonitor();
    monitor.noteAired('context', 0);

    assert.equal(monitor.isQuiet(0.001), true);
    assert.equal(monitor.lastContextAiredAt, 0, 'still recorded, just not counted toward quiet/busy');
  });
});

// ── attachOccupancyMonitor — bus wiring (§4.3 rule 8) ─────────────────────────

describe('attachOccupancyMonitor — §4.3 rule 8', () => {
  test('an "aired" verdict decision marks the screen busy', () => {
    const bus = makeBus();
    const monitor = new DecisionOccupancyMonitor();
    attachOccupancyMonitor(bus, monitor);

    bus.emit('decision', decision('verdict', 'aired'), 42);

    assert.equal(monitor.isQuiet(42), false);
  });

  test('an "aired_marked" rhetoric decision also marks the screen busy', () => {
    const bus = makeBus();
    const monitor = new DecisionOccupancyMonitor();
    attachOccupancyMonitor(bus, monitor);

    bus.emit('decision', decision('rhetoric', 'aired_marked'), 10);

    assert.equal(monitor.isQuiet(10), false);
  });

  test('a "suppressed" decision must NOT mark the screen busy (acceptance 3)', () => {
    const bus = makeBus();
    const monitor = new DecisionOccupancyMonitor();
    attachOccupancyMonitor(bus, monitor);

    bus.emit('decision', decision('verdict', 'suppressed'), 10);

    assert.equal(monitor.isQuiet(10), true, 'a suppressed verdict never held the screen');
  });

  test('"vetoed" and "killed" decisions must not mark the screen busy either', () => {
    const bus = makeBus();
    const monitor = new DecisionOccupancyMonitor();
    attachOccupancyMonitor(bus, monitor);

    bus.emit('decision', decision('verdict', 'vetoed'), 10);
    bus.emit('decision', decision('rhetoric', 'killed'), 11);

    assert.equal(monitor.isQuiet(11), true);
  });

  test('a decision on the context track itself does not feed the occupancy monitor as busy', () => {
    const bus = makeBus();
    const monitor = new DecisionOccupancyMonitor();
    attachOccupancyMonitor(bus, monitor);

    bus.emit('decision', decision('context', 'aired'), 10);

    assert.equal(monitor.isQuiet(10), true);
  });

  test('stop() detaches the subscription', () => {
    const bus = makeBus();
    const monitor = new DecisionOccupancyMonitor();
    const handle = attachOccupancyMonitor(bus, monitor);

    handle.stop();
    bus.emit('decision', decision('verdict', 'aired'), 10);

    assert.equal(monitor.isQuiet(10), true, 'after stop(), decisions no longer reach the monitor');
  });
});

// ── BubbleThrottle — §4.2 rule 6, the 90s minimum interval ────────────────────

/** Always-quiet stub, so these tests isolate the interval throttle from occupancy. */
class AlwaysQuiet implements OccupancyMonitor {
  noteAired(): void {}
  isQuiet(): boolean {
    return true;
  }
}

/** Never-quiet stub, so these tests isolate occupancy from the interval throttle. */
class NeverQuiet implements OccupancyMonitor {
  noteAired(): void {}
  isQuiet(): boolean {
    return false;
  }
}

describe('BubbleThrottle — §4.2 rule 6', () => {
  test('the first bubble ever is allowed (no previous bubble to be within interval of)', () => {
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    assert.deepEqual(throttle.mayEmit(0), { allowed: true });
  });

  test('a bubble within MIN_BUBBLE_INTERVAL_S (90s) of the last one is rejected with reason min_interval', () => {
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    throttle.noteBubbleAired(0);

    assert.deepEqual(throttle.mayEmit(MIN_BUBBLE_INTERVAL_S - 1), { allowed: false, reason: 'min_interval' });
  });

  test('a bubble exactly MIN_BUBBLE_INTERVAL_S (90s) after the last one is allowed', () => {
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    throttle.noteBubbleAired(0);

    assert.deepEqual(throttle.mayEmit(MIN_BUBBLE_INTERVAL_S), { allowed: true });
  });

  test('busy overrides an interval that has already elapsed — reason is "busy"', () => {
    const throttle = new BubbleThrottle(new NeverQuiet());
    throttle.noteBubbleAired(0);

    assert.deepEqual(throttle.mayEmit(MIN_BUBBLE_INTERVAL_S + 100), { allowed: false, reason: 'busy' });
  });

  test('a topic change inside the 90s interval is dropped, not queued: rejecting it repeatedly produces no backlog', () => {
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    throttle.noteBubbleAired(0);

    // Several candidate topic changes arrive during the interval.
    for (const ts of [10, 20, 30, 40, 50, 60, 70, 80]) {
      assert.deepEqual(throttle.mayEmit(ts), { allowed: false, reason: 'min_interval' });
    }

    // Once the interval has elapsed, exactly one bubble is allowed — the
    // eight rejected attempts above left no trace to "catch up" on.
    assert.deepEqual(throttle.mayEmit(90), { allowed: true });
    throttle.noteBubbleAired(90);
    assert.deepEqual(throttle.mayEmit(91), { allowed: false, reason: 'min_interval' }, 'the interval resets from the bubble that just aired, not from the dropped attempts');
  });

  test('a long busy stretch produces no catch-up burst: the gate stays closed throughout and opens exactly once after', () => {
    const bus = makeBus();
    const occupancy = new DecisionOccupancyMonitor();
    attachOccupancyMonitor(bus, occupancy);
    const throttle = new BubbleThrottle(occupancy);

    // A dense, continuous stretch of verdicts airing every 5s from t=0 to
    // t=500 — the screen is never quiet for QUIET_WINDOW_S anywhere in this
    // range.
    for (let ts = 0; ts <= 500; ts += 5) {
      bus.emit('decision', decision('verdict', 'aired'), ts);
    }

    // Candidate bubbles considered throughout the busy stretch: every one is
    // rejected for being busy, and none of them are remembered or replayed.
    const outcomes: string[] = [];
    for (const ts of [50, 150, 250, 350, 450]) {
      const outcome = throttle.mayEmit(ts);
      outcomes.push(outcome.allowed ? 'allowed' : outcome.reason);
    }
    assert.deepEqual(outcomes, ['busy', 'busy', 'busy', 'busy', 'busy']);

    // Verdicts stop. QUIET_WINDOW_S after the last one (500), the screen is
    // quiet and the gate opens — exactly once, not in a burst reflecting the
    // five rejected attempts above.
    const quietAt = 500 + QUIET_WINDOW_S;
    assert.deepEqual(throttle.mayEmit(quietAt), { allowed: true });

    // A second check right after airing the one bubble must again respect
    // the 90s interval — there is no backlog of "owed" bubbles to release.
    throttle.noteBubbleAired(quietAt);
    assert.deepEqual(throttle.mayEmit(quietAt + 1), { allowed: false, reason: 'min_interval' });
  });
});

// ── attachBubbleThrottle — bus wiring ─────────────────────────────────────────

describe('attachBubbleThrottle', () => {
  test('an aired context bubble feeds the throttle\'s interval clock', () => {
    const bus = makeBus();
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    attachBubbleThrottle(bus, throttle);

    bus.emit('decision', decision('context', 'aired'), 20);

    assert.deepEqual(throttle.mayEmit(20 + MIN_BUBBLE_INTERVAL_S - 1), { allowed: false, reason: 'min_interval' });
    assert.equal(throttle.lastBubbleAiredAt, 20);
  });

  test('an aired verdict decision does not feed the bubble throttle (only context counts)', () => {
    const bus = makeBus();
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    attachBubbleThrottle(bus, throttle);

    bus.emit('decision', decision('verdict', 'aired'), 20);

    assert.equal(throttle.lastBubbleAiredAt, null);
    assert.deepEqual(throttle.mayEmit(21), { allowed: true });
  });

  test('a suppressed context decision does not feed the bubble throttle', () => {
    const bus = makeBus();
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    attachBubbleThrottle(bus, throttle);

    bus.emit('decision', decision('context', 'suppressed'), 20);

    assert.equal(throttle.lastBubbleAiredAt, null);
  });

  test('stop() detaches the subscription', () => {
    const bus = makeBus();
    const throttle = new BubbleThrottle(new AlwaysQuiet());
    const handle = attachBubbleThrottle(bus, throttle);

    handle.stop();
    bus.emit('decision', decision('context', 'aired'), 20);

    assert.equal(throttle.lastBubbleAiredAt, null);
  });
});
