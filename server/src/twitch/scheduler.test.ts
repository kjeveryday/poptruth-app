// ── Scheduler tests ──────────────────────────────────────────────────────────
//
// Pure-arithmetic and injectable-timer coverage for scheduler.ts. Nothing here
// touches the bus, Twitch, or polls.ts — that integration is polls.test.ts's job.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { audienceHearsAtMs, fireAt, isPollableByTiming } from './scheduler.ts';

// ── Fixture ───────────────────────────────────────────────────────────────────

interface ScriptedClaim {
  id: string;
  claim_media_ts: number;
  verdict_lag_s: number;
  expect: {
    verdict_arrives_at_ms: number;
    audience_hears_at_ms: number;
    headroom_ms: number;
    pollable: boolean;
    reason: 'already_heard' | null;
  };
}

interface ScriptedSession {
  session_start_wall_ms: number;
  config: { broadcast_delay_s: number; poll_duration_s: number };
  claims: ScriptedClaim[];
}

const FIXTURE_URL = new URL('../../fixtures/twitch/scripted-session.json', import.meta.url);
const fixture: ScriptedSession = JSON.parse(readFileSync(FIXTURE_URL, 'utf8'));

// ── §4.1 rule 1: audience_hears_at arithmetic ───────────────────────────────

describe('audienceHearsAtMs', () => {
  test('session_start_wall + claim_media_ts + broadcast_delay_s, in ms', () => {
    assert.equal(audienceHearsAtMs(1_000_000, 30, 45), 1_000_000 + 30_000 + 45_000);
    assert.equal(audienceHearsAtMs(0, 0, 45), 45_000);
    assert.equal(audienceHearsAtMs(1_700_000_000_000, 100, 45), 1_700_000_145_000);
  });

  test('fixture: matches declared audience_hears_at_ms for every scripted claim', () => {
    for (const claim of fixture.claims) {
      const got = audienceHearsAtMs(
        fixture.session_start_wall_ms,
        claim.claim_media_ts,
        fixture.config.broadcast_delay_s,
      );
      assert.equal(got, claim.expect.audience_hears_at_ms, `${claim.id}: audience_hears_at_ms`);
    }
  });
});

// ── §4.1 rules 2-3: timing eligibility ──────────────────────────────────────

describe('isPollableByTiming', () => {
  test('pollable when more than a poll duration remains', () => {
    // 30s of headroom, 25s poll duration.
    assert.equal(isPollableByTiming(30_000, 0, 25), true);
  });

  test('not pollable at exactly a poll duration of headroom — strict greater-than', () => {
    assert.equal(isPollableByTiming(25_000, 0, 25), false);
  });

  test('not pollable once the moment has passed (negative headroom)', () => {
    assert.equal(isPollableByTiming(-5_000, 0, 25), false);
  });

  test('fixture: matches declared pollable/reason for every scripted claim (acceptance: too-late claim logged, not polled)', () => {
    for (const claim of fixture.claims) {
      const pollable = isPollableByTiming(
        claim.expect.audience_hears_at_ms,
        claim.expect.verdict_arrives_at_ms,
        fixture.config.poll_duration_s,
      );
      assert.equal(pollable, claim.expect.pollable, `${claim.id}: pollable`);
      if (!claim.expect.pollable) {
        assert.equal(claim.expect.reason, 'already_heard', `${claim.id}: rejection reason`);
      }
    }
  });

  test('claim_on_time carries roughly the PRD-described ~30s of headroom', () => {
    const claim = fixture.claims.find((c) => c.id === 'claim_on_time')!;
    assert.equal(claim.expect.headroom_ms, 30_000);
    assert.equal(claim.expect.pollable, true);
  });

  test('claim_clearly_passed has already happened by the time its verdict arrives', () => {
    const claim = fixture.claims.find((c) => c.id === 'claim_clearly_passed')!;
    assert.ok(claim.expect.headroom_ms < 0);
    assert.equal(claim.expect.pollable, false);
  });
});

// ── §6 / injectable timer ────────────────────────────────────────────────────

/** Captures every requested delay and lets the test resolve them one at a time,
 *  in call order — the same "instant and deterministic" seam backoff.test.ts's
 *  TimerFn usage implies, extended to be individually controllable rather than
 *  always-instant. */
function makeManualTimer() {
  const queue: { ms: number; resolve: () => void }[] = [];
  const timer = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      queue.push({ ms, resolve });
    });
  return {
    timer,
    get pendingDelays() {
      return queue.map((q) => q.ms);
    },
    flushOne(): void {
      const item = queue.shift();
      item?.resolve();
    },
  };
}

describe('fireAt', () => {
  test('requests a delay exactly equal to deadline minus now — accuracy is then the timer\'s to keep (§6)', () => {
    const manual = makeManualTimer();
    fireAt(10_000, () => {}, { timer: manual.timer, nowMs: () => 3_000 });
    assert.deepEqual(manual.pendingDelays, [7_000]);
  });

  test('a deadline already in the past clamps to a zero delay rather than a negative one', () => {
    const manual = makeManualTimer();
    fireAt(1_000, () => {}, { timer: manual.timer, nowMs: () => 5_000 });
    assert.deepEqual(manual.pendingDelays, [0]);
  });

  test('onFire runs exactly once, only after the injected timer resolves', () => {
    const manual = makeManualTimer();
    let fired = 0;
    fireAt(10_000, () => fired++, { timer: manual.timer, nowMs: () => 0 });
    assert.equal(fired, 0, 'not fired before the timer resolves');
    manual.flushOne();
    // Timer resolution schedules a microtask; give it one tick.
    return Promise.resolve().then(() => {
      assert.equal(fired, 1);
    });
  });

  test('cancel() suppresses onFire even after the timer resolves', () => {
    const manual = makeManualTimer();
    let fired = 0;
    const handle = fireAt(10_000, () => fired++, { timer: manual.timer, nowMs: () => 0 });
    handle.cancel();
    manual.flushOne();
    return Promise.resolve().then(() => {
      assert.equal(fired, 0);
    });
  });

  test('using the real timer, fires within a generous tolerance of the requested delay (§6: ≤1s from target)', async () => {
    const start = Date.now();
    await new Promise<void>((resolve) => {
      fireAt(Date.now() + 30, () => resolve());
    });
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1_000, `fired ${elapsed}ms after being scheduled for +30ms — over the 1s budget`);
  });
});
