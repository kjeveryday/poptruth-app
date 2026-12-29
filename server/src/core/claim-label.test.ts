import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { claimLabelFor, CLAIM_LABEL_MAX_CHARS, fallbackClaimLabel, truncateAtWord } from './claim-label.ts';

describe('claim label', () => {
  test('a usable model label is kept, tidied', () => {
    assert.equal(claimLabelFor('The state added 200,000 jobs.', '  Manufacturing   jobs since 2022. '), 'Manufacturing jobs since 2022');
  });

  test('a missing, empty or blank label falls back to the claim', () => {
    const claim = 'Inflation peaked at 9.1 percent in 2022.';
    assert.equal(claimLabelFor(claim, undefined), claim);
    assert.equal(claimLabelFor(claim, ''), claim);
    assert.equal(claimLabelFor(claim, '   '), claim);
    assert.equal(claimLabelFor(claim, null), claim);
  });

  test('the fallback cuts a long claim at a word boundary, never mid-word', () => {
    const claim = 'The county executive balanced the budget for eight consecutive years without raising property taxes once';
    const label = fallbackClaimLabel(claim);
    assert.ok(label.length <= CLAIM_LABEL_MAX_CHARS, label);
    assert.ok(label.endsWith('…'));
    const body = label.slice(0, -1);
    assert.ok(claim.startsWith(body), 'a prefix of the claim');
    assert.equal(claim[body.length], ' ', 'the cut is at a space');
  });

  test('a short claim is its own fallback, unchanged', () => {
    assert.equal(fallbackClaimLabel('Tuition doubled since 2015'), 'Tuition doubled since 2015');
  });

  test('a model label that runs long is truncated the same way', () => {
    const long = 'A very long label that goes on well past the room a card header actually has available';
    const label = claimLabelFor('x', long);
    assert.ok(label.length <= CLAIM_LABEL_MAX_CHARS);
    assert.ok(label.endsWith('…'));
  });

  test('one word longer than the budget is hard-cut rather than dropped', () => {
    const label = truncateAtWord('Pneumonoultramicroscopicsilicovolcanoconiosis_and_then_some_more_letters', 20);
    assert.equal(label.length, 20);
    assert.ok(label.endsWith('…'));
  });
});
