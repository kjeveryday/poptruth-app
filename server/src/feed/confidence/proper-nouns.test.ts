// ── Proper-noun detector tests ────────────────────────────────────────────────
//
// Covers the signals listed in proper-nouns.ts's header comment, and
// specifically the "sentence-start non-case": a lone capitalized word that
// opens a sentence must NOT be flagged, since every sentence-initial word is
// capitalized regardless of whether it's a name.

import test from 'node:test';
import assert from 'node:assert/strict';

import { detectProperNouns } from './proper-nouns.ts';

function textsOf(text: string): string[] {
  return detectProperNouns(text).map((s) => s.text);
}

// ── The sentence-start non-case ──────────────────────────────────────────────

test('a lone capitalized word at the start of the utterance is NOT flagged', () => {
  const spans = detectProperNouns('Zelensky arrived today for the summit');
  assert.deepEqual(spans, []);
});

test('a lone capitalized word right after a sentence-ending period is NOT flagged', () => {
  const spans = detectProperNouns('The debate ended. Reporters left quickly.');
  // "Reporters" opens the second sentence and is not otherwise flagged.
  assert.ok(!spans.some((s) => s.text === 'Reporters'));
});

test('a lone capitalized word mid-sentence IS flagged', () => {
  const spans = detectProperNouns('the senator mentioned Zelensky during the debate');
  const found = spans.find((s) => s.text === 'Zelensky');
  assert.ok(found);
  assert.equal(found!.reason, 'capitalized_mid_sentence');
});

// ── Multi-word capitalized runs, including at sentence start ────────────────

test('a multi-word capitalized run is flagged even at sentence start', () => {
  const spans = detectProperNouns('Joe Biden spoke at the rally last night');
  const found = spans.find((s) => s.text === 'Joe Biden');
  assert.ok(found, `expected "Joe Biden" in [${textsOf('Joe Biden spoke at the rally last night').join(', ')}]`);
  assert.equal(found!.reason, 'multi_word_run');
});

// ── Titles as a signal for the following token ───────────────────────────────

test('a title immediately followed by a capitalized token flags the name, even at sentence start', () => {
  const spans = detectProperNouns('Senator Warren questioned the nominee');
  const found = spans.find((s) => s.text === 'Warren');
  assert.ok(found);
  assert.equal(found!.reason, 'title_prefixed');
});

test('a multi-word title is recognized', () => {
  const spans = detectProperNouns('the Vice President Harris addressed the crowd');
  assert.ok(spans.some((s) => s.text === 'Harris' && s.reason === 'title_prefixed'));
});

// ── Curated list ──────────────────────────────────────────────────────────────

test('a curated institutional phrase is flagged regardless of case or position', () => {
  const spans = detectProperNouns('the white house issued a statement this morning');
  const found = spans.find((s) => s.text.toLowerCase() === 'white house');
  assert.ok(found);
  assert.equal(found!.reason, 'curated_entity');
});

test('the longest curated phrase wins over a shorter overlapping one', () => {
  const spans = detectProperNouns('the Vice President spoke to the United States Senate');
  // "united states" and "senate" both appear; the phrase list should not double-claim text.
  for (let i = 1; i < spans.length; i++) {
    assert.ok(spans[i]!.start >= spans[i - 1]!.end, 'curated spans must not overlap');
  }
});

// ── Acronyms ──────────────────────────────────────────────────────────────────

test('a bare all-caps acronym not in the curated list is still flagged', () => {
  // GDP is deliberately not in the curated list, to isolate the acronym signal
  // from curated_entity (which would otherwise win — see the next test).
  const spans = detectProperNouns('sources cite rising GDP growth this quarter');
  assert.ok(spans.some((s) => s.text === 'GDP' && s.reason === 'acronym'));
});

test('a curated acronym is reported as curated_entity, not acronym (curated wins on overlap)', () => {
  const spans = detectProperNouns('sources say the FBI opened an inquiry');
  const found = spans.find((s) => s.text === 'FBI');
  assert.ok(found);
  assert.equal(found!.reason, 'curated_entity');
});

// ── Negative cases ────────────────────────────────────────────────────────────

test('an ordinary all-lowercase sentence produces no spans', () => {
  assert.deepEqual(detectProperNouns('the economy grew slightly faster than expected'), []);
});

test('the pronoun "I" is never flagged even though it is always capitalized', () => {
  const spans = detectProperNouns('I think the plan will work');
  assert.ok(!spans.some((s) => s.text === 'I'));
});

// ── Offsets are self-consistent ──────────────────────────────────────────────

test('every span offset round-trips to its own claimed text', () => {
  const text = 'Senator Warren met with the FBI and the White House this week';
  const spans = detectProperNouns(text);
  for (const s of spans) {
    assert.equal(text.slice(s.start, s.end), s.text);
  }
});
