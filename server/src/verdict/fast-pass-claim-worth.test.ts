// ── The fast pass leaves out checkable claims that are not worth checking ─────
//
// Run seven aired TRUE cards on a candidate running for the office the debate was about, on
// a candidate having written books, and on the filibuster needing sixty votes. The owner's rule
// is that ratings attach to check-worthy claims, not every sentence. The fix is a section of the
// system prompt, and what Haiku does with it cannot be tested offline. What can be pinned: the
// three exclusions are stated with fictional examples, the limits that keep real claims in are
// stated beside them (figures, records, outcomes, disputes, a rule stated wrongly), the worked
// example covers both sides, and the prompt still caches. Whether the model now leaves those
// three kinds out, and still extracts the rest, is for the next real run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CACHE_MINIMUM_TOKENS, estimateTokens, HAIKU_4_5 } from '../llm/index.ts';
import { SYSTEM_PROMPT } from './fast-pass.ts';

const section = (): string => {
  const start = SYSTEM_PROMPT.indexOf('# Checkable but not worth checking');
  const end = SYSTEM_PROMPT.indexOf('\n# ', start + 1);
  assert.ok(start >= 0 && end > start, 'the section is in the prompt');
  return SYSTEM_PROMPT.slice(start, end);
};

test('the prompt names the three kinds of uncontested background, each with an example', () => {
  const s = section();
  assert.match(s, /FACTS ABOUT THE EVENT ITSELF/);
  assert.match(s, /"Hart is running for the Senate"/);
  assert.match(s, /A BARE MENTION OF A PARTICIPANT'S PUBLIC PROFILE/);
  assert.match(s, /"Hart\s+wrote books"/);
  assert.match(s, /"Hart has\s+written three books" is still a bare mention/);
  assert.match(s, /TEXTBOOK RULES AND DEFINITIONS/);
  assert.match(s, /"Breaking a filibuster takes sixty votes"/);
});

test('...and the limits that keep real claims in sit right beside them', () => {
  const s = section();
  // A figure is never background, however famous.
  assert.match(s, /A figure about the world or about a record is always worth checking/);
  assert.match(s, /Inflation peaked at 9\.1 percent in 2022" is famous\s+and is still extracted/);
  // The profile rule covers the people on stage only: anyone else's career is a claim.
  assert.match(s, /This covers the participants\s+only/);
  assert.match(s, /parks director used to run a landscaping\s+company" is extracted/);
  // A contested biography stays: the margin is the claim.
  assert.match(s, /ran for governor and lost\s+by twenty points" \(the margin is the claim\)/);
  // What someone did in office is a record claim.
  assert.match(s, /what a\s+person did in an office, a job or a campaign/);
  // Background stops being background once someone disputes it.
  assert.match(s, /Background stops being uncontested when someone contests it/);
  // A rule stated wrongly is worth a card, and using or changing a rule is an event.
  assert.match(s, /A textbook rule stated WRONGLY is worth a card/);
  assert.match(s, /provisional FALSE/);
  assert.match(s, /being used or\s+changed/);
});

test('Example 14 works both sides: the background is left out, the claims beside it are kept', () => {
  const start = SYSTEM_PROMPT.indexOf('Example 14');
  assert.ok(start >= 0);
  const example = SYSTEM_PROMPT.slice(start, SYSTEM_PROMPT.indexOf('Returning no claims at all', start));
  assert.match(example, /Extraction: three claims/);
  assert.match(example, /lost by twenty points"\n\(source_indices \[2\]\)/);
  assert.match(example, /voted to keep the\nfilibuster every time it came up" \(source_indices \[3\]\)/);
  assert.match(example, /provisional FALSE: a textbook rule stated\nwrongly/);
  assert.match(example, /a fact about the event\nitself/);
  assert.match(example, /"Hart wrote books" would be extracted/);
  assert.match(SYSTEM_PROMPT, /Examples 1 to 9 and 12 to 14 show windows in which every line is new/);
});

test('the new section stays inside the prompt that caches, with margin', () => {
  const estimated = estimateTokens(SYSTEM_PROMPT);
  const floor = CACHE_MINIMUM_TOKENS[HAIKU_4_5];
  assert.ok(estimated >= floor * 1.5, `~${estimated} estimated tokens against a ${floor}-token floor`);
});
