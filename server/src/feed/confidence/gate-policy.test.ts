// ── Gate policy after the first real debate ───────────────────────────────────
//
// A low-confidence proper noun used to suppress the whole utterance. On a real five-minute
// debate that removed 8 of 76 utterances at mean confidence 0.88-0.95: a checkable claim
// whose only doubtful word was "Democratic", a candidate's self-introduction, and the
// moderator's introductions of both candidates. These tests pin the replacement policy.
// Names are fictional; the shapes are the real ones.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { RosterEntry } from '../../core/envelope.ts';
import { ExpectedTerms, RosterNameMatcher } from '../names.ts';
import { INITIAL_LOW_SHARE } from '../types.ts';
import type { AsrUtterance, AsrWord } from '../types.ts';
import { claimRestsOnDoubt, doubtfulSpans } from './doubt.ts';
import { createConfidenceGate, sweepGateThresholds, type LabeledGateFixture } from './gate.ts';

const roster: RosterEntry[] = [
  { id: 'spk_MOD', name: 'Moderator', role: 'moderator', bound_diarization_id: null },
  { id: 'spk_KING', name: 'King', full_name: 'Rowan King', role: 'participant', bound_diarization_id: null },
  { id: 'spk_NOOR', name: 'Al-Noor', full_name: 'Tariq Al-Noor', role: 'participant', bound_diarization_id: null },
];
const expected = new ExpectedTerms(new RosterNameMatcher(roster), ['Harbor County']);

/** Builds an utterance from text, giving words named in `low` those confidences and the rest `rest`. */
function utt(text: string, low: Record<string, number>, rest = 0.97): AsrUtterance {
  const words: AsrWord[] = text.split(/\s+/).map((tok, i) => ({
    word: tok,
    start: i,
    end: i + 1,
    confidence: low[tok.replace(/[^\p{L}\p{N}']/gu, '')] ?? rest,
    diarization_id: 0,
  }));
  const mean = words.reduce((a, x) => a + x.confidence, 0) / words.length;
  return { text, words, media_ts_start: 0, media_ts_end: words.length, confidence: mean, diarization_id: 0 };
}

const gate = createConfidenceGate({ expected, onAlignmentFallback: () => {} });

test('regression: a checkable claim whose only doubtful word is "Democratic" is kept, and unmarked', () => {
  const r = gate.evaluate(utt("and I was named the state's most effective Democratic lawmaker in congress.", { Democratic: 0.51 }));
  assert.equal(r.suppressed, false);
  assert.equal(r.low_confidence_spans.length, 1);
  assert.equal(r.low_confidence_spans[0]!.kind, undefined, 'a party word is not a doubt about who is meant');
});

test('regression: a self-introduction with a doubtful surname is kept; the surname is an expected name', () => {
  const r = gate.evaluate(utt('grateful to be here. My name is Tariq Al Nur.', { Nur: 0.59 }));
  assert.equal(r.suppressed, false);
  assert.equal(r.low_confidence_spans[0]!.kind, 'expected_name');
});

test('regression: a moderator introduction with a doubtful first name is kept', () => {
  const r = gate.evaluate(utt('and congresswoman Rowan King. To both of you, we give you a warm welcome.', { Rowan: 0.56 }));
  assert.equal(r.suppressed, false);
  assert.equal(r.low_confidence_spans[0]!.kind, 'expected_name');
});

test('"El" in "Doctor El Noor" is judged by the whole name, not the doubtful half', () => {
  const r = gate.evaluate(utt('life is more affordable for me? Doctor El Noor, what are you doing', { El: 0.5 }));
  assert.equal(r.suppressed, false);
  assert.equal(r.low_confidence_spans[0]!.kind, 'expected_name');
});

test('a supplied keyterm is expected too', () => {
  const r = gate.evaluate(utt('we cleaned up Harbor County last year', { Harbor: 0.55 }));
  assert.equal(r.low_confidence_spans[0]!.kind, 'expected_name');
});

test('a stranger in a doubtful span is labelled proper_noun, and still does not suppress', () => {
  const r = gate.evaluate(utt('the senator mentioned Zelensky during the debate', { Zelensky: 0.3 }));
  assert.equal(r.suppressed, false);
  assert.equal(r.low_confidence_spans[0]!.kind, 'proper_noun');
});

test('without expected terms the same roster name is a stranger (nothing was told to the gate)', () => {
  const bare = createConfidenceGate({ onAlignmentFallback: () => {} });
  const r = bare.evaluate(utt('My name is Tariq Al Nur.', { Nur: 0.59 }));
  assert.equal(r.low_confidence_spans[0]!.kind, 'proper_noun');
});

test('a numeral in a low span still suppresses, and is labelled', () => {
  const r = gate.evaluate(utt('unemployment fell to 4.7 percent last quarter', { '47': 0.4 })); // keys are the word with punctuation stripped
  assert.equal(r.suppressed, true);
  assert.ok(r.reasons.some((x) => x.kind === 'numeral_in_low_span'));
  assert.equal(r.low_confidence_spans[0]!.kind, 'numeral');
});

test('the whole utterance being unreliable still suppresses: low mean', () => {
  const r = gate.evaluate(utt('the quick brown fox jumps over the lazy dog', {}, 0.55));
  assert.equal(r.suppressed, true);
  assert.ok(r.reasons.some((x) => x.kind === 'mean_below_threshold'));
});

test('the whole utterance being unreliable still suppresses: a large share of words doubtful while the mean passes', () => {
  // 4 of 10 words at 0.58, the rest at 0.97: mean 0.82 passes 0.7, share 0.4 is over 0.35.
  const r = gate.evaluate(utt('we should plan for the winter budget now please', { should: 0.58, plan: 0.58, winter: 0.58, now: 0.58 }));
  assert.ok(r.mean_confidence > 0.7);
  assert.equal(r.suppressed, true);
  const reason = r.reasons.find((x) => x.kind === 'low_share');
  assert.ok(reason && reason.kind === 'low_share');
  assert.equal(reason.low_words, 4);
  assert.equal(reason.total_words, 9);
});

test('a share needs a minimum number of doubtful words: two of four is noise, not unreliability', () => {
  const r = gate.evaluate(utt('thanks for coming tonight', { coming: 0.55, tonight: 0.55 }));
  assert.equal(r.suppressed, false);
});

test('a few doubtful ordinary words in a long line do not suppress it', () => {
  const r = gate.evaluate(
    utt('Costs continue to go up and our health care and voting rights and civil rights are all on the line', { up: 0.55, our: 0.55, and: 0.55 }),
  );
  assert.equal(r.suppressed, false);
});

test('the share threshold is injectable', () => {
  const strict = createConfidenceGate({ thresholds: { word: 0.6, utterance: 0.7, lowShare: 0.2 }, onAlignmentFallback: () => {} });
  const r = strict.evaluate(utt('we should plan for the winter budget now please', { should: 0.58, plan: 0.58, winter: 0.58 }));
  assert.equal(r.suppressed, true);
  assert.equal(INITIAL_LOW_SHARE, 0.35);
});

// ── What a consumer does with the label ───────────────────────────────────────

test('claimRestsOnDoubt: a claim built on a doubtful stranger or figure is flagged; one built on the clear words is not', () => {
  const u = utt('Mara Quill voted against the clean water bill in 2019', { Quill: 0.4 });
  const r = gate.evaluate(u);
  const payload = { text: u.text, low_confidence_spans: r.low_confidence_spans };

  assert.equal(doubtfulSpans(payload).length, 1);
  assert.ok(claimRestsOnDoubt('Mara Quill voted against the clean water bill', payload));
  assert.ok(claimRestsOnDoubt('quill opposed the water bill', payload), 'case-insensitive, whole words');
  assert.equal(claimRestsOnDoubt('a clean water bill passed in 2019', payload), null);
  assert.equal(claimRestsOnDoubt('Quilliam voted against the bill', payload), null, 'a longer word is not the doubtful one');
});

test('claimRestsOnDoubt: expected names and ordinary doubtful words never count', () => {
  const u = utt('My name is Tariq Al Nur and I run a clinic', { Nur: 0.59, clinic: 0.5 });
  const r = gate.evaluate(u);
  const payload = { text: u.text, low_confidence_spans: r.low_confidence_spans };
  assert.equal(claimRestsOnDoubt('Tariq Al Nur runs a clinic', payload), null);
});

// ── The sweep harness takes the third threshold ───────────────────────────────

test('sweepGateThresholds sweeps the share threshold too, and defaults to the initial one', () => {
  const fixtures: LabeledGateFixture[] = [
    { id: 'clean', utterance: utt('we should plan for the winter budget now please', {}), shouldSuppress: false },
    { id: 'patchy', utterance: utt('we should plan for the winter budget now please', { should: 0.58, plan: 0.58, winter: 0.58, now: 0.58 }), shouldSuppress: false },
  ];
  const grid = sweepGateThresholds(fixtures, [0.6], [0.7], [0.2, 0.35, 0.5]);
  assert.deepEqual(grid.map((g) => [g.thresholds.lowShare, g.falseSuppressions]), [[0.2, 1], [0.35, 1], [0.5, 0]]);
  assert.equal(sweepGateThresholds(fixtures, [0.6], [0.7]).length, 1);
  assert.equal(sweepGateThresholds(fixtures, [0.6], [0.7])[0]!.thresholds.lowShare, INITIAL_LOW_SHARE);
});
