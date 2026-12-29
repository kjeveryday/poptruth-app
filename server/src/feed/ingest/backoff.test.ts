import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Backoff, DEFAULT_BACKOFF_OPTIONS } from './backoff.ts';

describe('Backoff', () => {
  test('is deterministic given a fixed random source, and matches base/factor/cap', () => {
    // random() = 0.5 => jitter = 1 + (0.5*2-1)*0.2 = 1 (no perturbation), isolating
    // the exponential/cap math from the jitter math.
    const backoff = new Backoff({ random: () => 0.5 });
    assert.equal(backoff.next(), 250); // 250 * 2^0
    assert.equal(backoff.next(), 500); // 250 * 2^1
    assert.equal(backoff.next(), 1000); // 250 * 2^2
    assert.equal(backoff.next(), 2000); // 250 * 2^3
    assert.equal(backoff.next(), 4000); // 250 * 2^4
    assert.equal(backoff.next(), 8000); // 250 * 2^5
    assert.equal(backoff.next(), 10_000); // 250 * 2^6 = 16000, capped to 10000
    assert.equal(backoff.next(), 10_000); // 250 * 2^7 = 32000, capped to 10000
  });

  test('stops at the retry ceiling, returning null forever after', () => {
    const backoff = new Backoff({ random: () => 0.5, ceiling: 8 });
    for (let i = 0; i < 8; i++) {
      assert.notEqual(backoff.next(), null, `attempt ${i} should still produce a delay`);
    }
    assert.equal(backoff.next(), null);
    assert.equal(backoff.next(), null); // stays exhausted, doesn't advance further
    assert.equal(backoff.attempt, 8);
    assert.equal(backoff.exhausted, true);
  });

  test('applies configured jitter symmetrically around the raw delay', () => {
    // base=1000, factor=1 => raw delay is always 1000 before jitter.
    const low = new Backoff({ baseMs: 1000, factor: 1, jitterRatio: 0.2, random: () => 0 });
    const high = new Backoff({ baseMs: 1000, factor: 1, jitterRatio: 0.2, random: () => 1 });
    assert.equal(low.next(), 800); // 1000 * (1 + (0*2-1)*0.2) = 1000 * 0.8
    assert.equal(high.next(), 1200); // 1000 * (1 + (1*2-1)*0.2) = 1000 * 1.2
  });

  test('reset() returns to attempt zero, replaying the same sequence', () => {
    const backoff = new Backoff({ random: () => 0.5 });
    assert.equal(backoff.next(), 250);
    assert.equal(backoff.next(), 500);
    backoff.reset();
    assert.equal(backoff.attempt, 0);
    assert.equal(backoff.exhausted, false);
    assert.equal(backoff.next(), 250);
  });

  test('honors custom ceiling and cap', () => {
    const backoff = new Backoff({ random: () => 0.5, ceiling: 2, capMs: 300 });
    assert.equal(backoff.next(), 250);
    assert.equal(backoff.next(), 300); // 250*2=500, capped to 300
    assert.equal(backoff.next(), null);
  });

  test('default options match the PRD-carried tuned values', () => {
    assert.deepEqual(DEFAULT_BACKOFF_OPTIONS, {
      baseMs: 250,
      factor: 2,
      jitterRatio: 0.2,
      capMs: 10_000,
      ceiling: 8,
    });
  });
});
