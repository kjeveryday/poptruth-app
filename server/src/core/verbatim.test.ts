import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isVerbatimSubstring, normalizeForVerbatimCompare } from './verbatim.ts';

describe('isVerbatimSubstring', () => {
  const text = 'The unemployment rate held at 3.6 percent, matching a 50-year low.';

  test('accepts an exact substring', () => {
    assert.equal(isVerbatimSubstring('held at 3.6 percent', text), true);
  });

  test('ignores case, whitespace runs, smart quotes and dash variants', () => {
    assert.equal(isVerbatimSubstring('HELD  at\n3.6 percent', text), true);
    assert.equal(isVerbatimSubstring('a 50–year low', text), true);
    assert.equal(isVerbatimSubstring('it’s', "It's here"), true);
  });

  test('rejects a paraphrase, a changed number and reordered words', () => {
    assert.equal(isVerbatimSubstring('held at 3.7 percent', text), false);
    assert.equal(isVerbatimSubstring('unemployment stayed at 3.6 percent', text), false);
    assert.equal(isVerbatimSubstring('percent 3.6 at held', text), false);
  });

  test('an empty or whitespace-only quote never verifies', () => {
    assert.equal(isVerbatimSubstring('', text), false);
    assert.equal(isVerbatimSubstring('   ', text), false);
  });

  test('normalizeForVerbatimCompare is idempotent', () => {
    const once = normalizeForVerbatimCompare('  Foo — Bar  ');
    assert.equal(normalizeForVerbatimCompare(once), once);
  });
});
