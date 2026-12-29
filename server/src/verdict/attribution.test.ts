import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  claimSpeaker,
  recoverSourceIndices,
  resolveClaimSource,
  validateSourceIndices,
} from './attribution.ts';
import type { WindowedUtterance } from './types.ts';

function u(n: number, roster: string | null, label: string, text: string): WindowedUtterance {
  return {
    event_id: `evt_${n}`,
    text,
    speaker_roster_id: roster,
    speaker_label: label,
    media_ts_start: n,
    media_ts_end: n + 1,
  };
}

// ── claimSpeaker: the one rule ───────────────────────────────────────────────

test('claimSpeaker: a single speaker, repeated, is that speaker', () => {
  assert.equal(claimSpeaker(['A']), 'A');
  assert.equal(claimSpeaker(['A', 'A', 'A']), 'A');
});

test('claimSpeaker: two speakers, strict majority wins; a tie is unattributed', () => {
  assert.equal(claimSpeaker(['A', 'A', 'B']), 'A');
  assert.equal(claimSpeaker(['B', 'A', 'B']), 'B', 'order does not matter');
  assert.equal(claimSpeaker(['A', 'B']), null);
  assert.equal(claimSpeaker(['A', 'A', 'B', 'B']), null);
});

test('claimSpeaker: an unbound voice is a bucket of its own, not ignored', () => {
  assert.equal(claimSpeaker(['A', null]), null, 'an unidentified voice is as likely as A');
  assert.equal(claimSpeaker(['A', 'A', null]), 'A');
  assert.equal(claimSpeaker([null, null, 'A']), null, 'unbound wins the vote, and unbound is not a person');
});

test('claimSpeaker: no sources, no speaker', () => {
  assert.equal(claimSpeaker([]), null);
  assert.equal(claimSpeaker([null]), null);
});

test('claimSpeaker: a three-way tie at the top is unattributed, a clear leader above a tie is not', () => {
  assert.equal(claimSpeaker(['A', 'B', 'C']), null);
  assert.equal(claimSpeaker(['A', 'A', 'B', 'B', 'C', 'C', 'C']), 'C');
});

// ── validateSourceIndices ────────────────────────────────────────────────────

test('validateSourceIndices: dedupes and sorts valid indices', () => {
  assert.deepEqual(validateSourceIndices([3, 1, 1], 5), [1, 3]);
});

test('validateSourceIndices: any invalid entry rejects the whole list', () => {
  assert.equal(validateSourceIndices([1, 5], 5), null, 'out of range');
  assert.equal(validateSourceIndices([-1], 5), null);
  assert.equal(validateSourceIndices([1.5], 5), null);
  assert.equal(validateSourceIndices(['1'], 5), null);
  assert.equal(validateSourceIndices([], 5), null);
  assert.equal(validateSourceIndices(undefined, 5), null);
  assert.equal(validateSourceIndices('1', 5), null);
});

// ── recoverSourceIndices ─────────────────────────────────────────────────────

const WINDOW = [
  u(0, 'A', 'Alice', 'Let me tell you about the economy.'),
  u(1, 'A', 'Alice', 'Inflation peaked at 9.1 percent in 2022.'),
  u(2, 'B', 'Bob', 'You said inflation peaked at 9.1 percent, that is not what happened.'),
  u(3, 'A', 'Alice', 'We created twelve million jobs since taking office.'),
  u(4, 'B', 'Bob', 'Those numbers are misleading.'),
];

test('recoverSourceIndices: finds the line a reworded claim came from', () => {
  assert.deepEqual(recoverSourceIndices('Twelve million jobs were created since taking office.', WINDOW), [3]);
});

test('recoverSourceIndices: a rebuttal that repeats the figure does not outvote the line that asserted it', () => {
  // Line 1 covers the claim fully; line 2 covers most of it. Only the best survives.
  assert.deepEqual(recoverSourceIndices('Inflation peaked at 9.1 percent in 2022.', WINDOW), [1]);
});

test('recoverSourceIndices: padded claim text still finds its line', () => {
  assert.deepEqual(
    recoverSourceIndices('The claim that we created twelve million jobs since taking office is disputed as fabricated', WINDOW),
    [3],
  );
});

test('recoverSourceIndices: nothing in common, or only one shared word, recovers nothing', () => {
  assert.deepEqual(recoverSourceIndices('The harbour dredging contract was awarded without a tender.', WINDOW), []);
  assert.deepEqual(recoverSourceIndices('Economy', WINDOW), [], 'one shared content word is never enough');
  assert.deepEqual(recoverSourceIndices('', WINDOW), []);
});

// ── resolveClaimSource ───────────────────────────────────────────────────────

test('resolveClaimSource: valid model indices win and attribute to their speaker', () => {
  const r = resolveClaimSource('whatever', [3], WINDOW);
  assert.equal(r.basis, 'model_indices');
  assert.equal(r.speaker_roster_id, 'A');
  assert.deepEqual(r.utterances.map((x) => x.event_id), ['evt_3']);
});

test('resolveClaimSource: invalid model indices fall back to text, then to nothing', () => {
  const recovered = resolveClaimSource('We created twelve million jobs since taking office.', [99], WINDOW);
  assert.equal(recovered.basis, 'text_match');
  assert.equal(recovered.speaker_roster_id, 'A');

  const none = resolveClaimSource('The harbour dredging contract was awarded without a tender.', undefined, WINDOW);
  assert.equal(none.basis, 'none');
  assert.equal(none.speaker_roster_id, null);
  assert.deepEqual(none.utterances, []);
});

test('resolveClaimSource: a rebuttal-inclusive index list is unattributed rather than credited to the wrong side', () => {
  // Old prompt example: sources [asserting line, rebuttal line]. One each: no basis to choose.
  const r = resolveClaimSource('unemployment is at 3.4 percent', [1, 2], WINDOW);
  assert.equal(r.speaker_roster_id, null);
  assert.deepEqual(r.utterances.map((x) => x.event_id), ['evt_1', 'evt_2']);
});

// ── New lines only (newFrom) ─────────────────────────────────────────────────

const CONTEXTED = [
  u(0, 'A', 'Alice', 'I cut the permit backlog from eleven months to six weeks.'),
  u(1, 'B', 'Bob', 'That is quite a story.'),
  u(2, 'A', 'Alice', 'We also opened four new clinics across the county last year.'),
  u(3, 'B', 'Bob', 'My plan funds twelve new bridges.'),
];

test('resolveClaimSource with newFrom: model indices into context are dropped, new ones kept', () => {
  const r = resolveClaimSource('opened four new clinics', [0, 2], CONTEXTED, 2);
  assert.deepEqual(r.utterances.map((x) => x.event_id), ['evt_2']);
  assert.equal(r.speaker_roster_id, 'A');
  assert.equal(r.context_only, false);
});

test('resolveClaimSource with newFrom: indices that are ALL context mean a re-extraction', () => {
  const r = resolveClaimSource('cut the permit backlog from eleven months to six weeks', [0], CONTEXTED, 2);
  assert.equal(r.context_only, true);
  assert.deepEqual(r.utterances, []);
  assert.equal(r.speaker_roster_id, null);
  assert.equal(r.basis, 'model_indices');
});

test('resolveClaimSource with newFrom: invalid indices fall back to text matching, and a match in context is a re-extraction', () => {
  const r = resolveClaimSource('Alice cut the permit backlog from eleven months to six weeks', [99], CONTEXTED, 2);
  assert.equal(r.basis, 'text_match');
  assert.equal(r.context_only, true);

  const fresh = resolveClaimSource('Bob plan funds twelve new bridges', undefined, CONTEXTED, 2);
  assert.equal(fresh.context_only, false);
  assert.deepEqual(fresh.utterances.map((x) => x.event_id), ['evt_3']);
});

test('resolveClaimSource with newFrom: a claim traceable to nothing is unattributed, not context-only', () => {
  const r = resolveClaimSource('The harbour dredging contract was awarded without a tender.', undefined, CONTEXTED, 2);
  assert.equal(r.basis, 'none');
  assert.equal(r.context_only, false);
});

test('resolveClaimSource without newFrom treats every line as new (unchanged behaviour)', () => {
  const r = resolveClaimSource('cut the permit backlog', [0], CONTEXTED);
  assert.equal(r.context_only, false);
  assert.deepEqual(r.utterances.map((x) => x.event_id), ['evt_0']);
});
