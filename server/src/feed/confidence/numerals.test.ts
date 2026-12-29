// ── Numeral detector tests ────────────────────────────────────────────────────
//
// Table-driven across the categories numerals.ts must catch (task spec, and
// prds/live-event-feed.md §4.6 rule 23): digits, spelled-out numbers, ordinals,
// percentages, currency, and years — including both the digit and spelled-out
// renderings of the same spoken number ("9.1 percent" vs "nine point one
// percent").

import test from 'node:test';
import assert from 'node:assert/strict';

import { detectNumerals } from './numerals.ts';

function spanTexts(text: string): string[] {
  return detectNumerals(text).map((s) => s.text);
}

// ── Table-driven: one representative numeral, expect it to be caught ────────

const CASES: Array<{ label: string; text: string; expect: string; kind?: string }> = [
  { label: 'plain digit', text: 'we spent 42 dollars today', expect: '42 dollars', kind: 'currency' },
  { label: 'decimal digit', text: 'inflation peaked at 9.1 percent', expect: '9.1 percent', kind: 'percent' },
  { label: 'digit year', text: 'this happened in 2022 during the debate', expect: '2022', kind: 'year' },
  { label: 'comma-grouped digit', text: 'the fund holds 1,200 accounts', expect: '1,200', kind: 'digit' },
  { label: 'numeric ordinal', text: 'she finished 21st in the poll', expect: '21st', kind: 'ordinal' },
  { label: 'spelled cardinal', text: 'we added nine new jobs', expect: 'nine', kind: 'spelled' },
  { label: 'spelled compound', text: 'turnout was ninety-one percent', expect: 'ninety-one percent', kind: 'percent' },
  { label: 'spelled scale phrase', text: 'the crowd was twelve hundred strong', expect: 'twelve hundred', kind: 'spelled' },
  { label: 'spelled ordinal word', text: 'he came in third place', expect: 'third', kind: 'ordinal' },
  { label: 'spelled decimal via point', text: 'unemployment fell to nine point one percent', expect: 'nine point one percent', kind: 'percent' },
  { label: 'currency symbol', text: 'it cost $9.1 million to build', expect: '$9.1', kind: 'currency' },
  { label: 'percent sign', text: 'support was at 40%', expect: '40%', kind: 'percent' },
  { label: 'spelled currency', text: 'tickets were twenty dollars', expect: 'twenty dollars', kind: 'currency' },
];

for (const c of CASES) {
  test(`detectNumerals catches: ${c.label}`, () => {
    const spans = detectNumerals(c.text);
    const found = spans.find((s) => s.text.toLowerCase() === c.expect.toLowerCase());
    assert.ok(found, `expected a span matching "${c.expect}" in [${spanTexts(c.text).join(', ')}]`);
    if (c.kind) {
      assert.equal(found!.kind, c.kind);
    }
    // Offsets must actually select the claimed substring.
    assert.equal(c.text.slice(found!.start, found!.end).toLowerCase(), c.expect.toLowerCase());
  });
}

// ── Both renderings of the same spoken number are caught ────────────────────

test('catches both "9.1 percent" and "nine point one percent" renderings', () => {
  const digitSpans = detectNumerals('inflation peaked at 9.1 percent in 2022');
  const spelledSpans = detectNumerals('inflation peaked at nine point one percent in twenty twenty two');

  assert.ok(digitSpans.some((s) => s.kind === 'percent'));
  assert.ok(spelledSpans.some((s) => s.kind === 'percent'));
});

// ── Negative cases ────────────────────────────────────────────────────────────

test('plain non-numeral text produces no spans', () => {
  assert.deepEqual(detectNumerals('the senator spoke about the economy today'), []);
});

test('does not swallow unrelated words after a connector', () => {
  const spans = detectNumerals('nine and cheese are unrelated');
  const found = spans.find((s) => s.text.toLowerCase().includes('nine'));
  assert.ok(found);
  assert.ok(!found!.text.toLowerCase().includes('cheese'));
});

// ── Spans are in reading order and offsets are self-consistent ──────────────

test('spans are sorted by start offset and every offset round-trips to its own text', () => {
  const text = 'in 2022 turnout was ninety-one percent and cost $9.1 million';
  const spans = detectNumerals(text);
  for (let i = 1; i < spans.length; i++) {
    assert.ok(spans[i]!.start >= spans[i - 1]!.end, 'spans must not overlap and must be ordered');
  }
  for (const s of spans) {
    assert.equal(text.slice(s.start, s.end), s.text);
  }
});
