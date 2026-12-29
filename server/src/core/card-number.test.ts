import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CardNumbering } from './card-number.ts';

describe('CardNumbering', () => {
  test('numbers from 1 in the order verdicts are first assigned', () => {
    const n = new CardNumbering();
    assert.equal(n.assign('evt_a'), 1);
    assert.equal(n.assign('evt_b'), 2);
    assert.equal(n.assign('evt_c'), 3);
  });

  test('assign is idempotent: a verdict keeps its number', () => {
    const n = new CardNumbering();
    n.assign('evt_a');
    n.assign('evt_b');
    assert.equal(n.assign('evt_a'), 1);
    assert.equal(n.assign('evt_c'), 3, 'a repeat does not burn a number');
  });

  test('numberOf never assigns: an unaired verdict has no number', () => {
    const n = new CardNumbering();
    n.assign('evt_a');
    assert.equal(n.numberOf('evt_never_aired'), undefined);
    assert.equal(n.assign('evt_b'), 2, 'asking did not consume a number');
  });
});
