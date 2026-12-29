// ── Confidence gate tests ─────────────────────────────────────────────────────
//
// Covers prds/live-event-feed.md §4.6 rules 21-25 and PRD acceptance criteria 7
// and 8. See gate.ts's header comment for why the aligner is built the way it
// is — several tests below exist specifically to pin down its failure mode.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createConfidenceGate,
  sweepGateThresholds,
  type AlignmentFallbackDetail,
  type LabeledGateFixture,
} from './gate.ts';
import type { AsrUtterance, AsrWord } from '../types.ts';

// ── Fixture builders ──────────────────────────────────────────────────────────

let nextWordId = 0;

function w(word: string, confidence: number, diarization_id = 0): AsrWord {
  const start = nextWordId;
  nextWordId += 1;
  return { word, start, end: start + 1, confidence, diarization_id };
}

function utterance(text: string, words: AsrWord[], overrides: Partial<AsrUtterance> = {}): AsrUtterance {
  nextWordId = 0;
  const meanOfWords = words.length > 0 ? words.reduce((s, x) => s + x.confidence, 0) / words.length : 1;
  return {
    text,
    words,
    media_ts_start: 0,
    media_ts_end: words.length,
    confidence: meanOfWords,
    diarization_id: 0,
    ...overrides,
  };
}

function silentGate(thresholds: { word: number; utterance: number }) {
  return createConfidenceGate({ thresholds, onAlignmentFallback: () => {} });
}

// ── Character offsets against punctuated / smart-formatted text ─────────────

test('offsets select the exact word in punctuated text on a direct match', () => {
  const text = 'Inflation peaked at 9.1 percent in 2022.';
  const words = [
    w('Inflation', 0.98),
    w('peaked', 0.97),
    w('at', 0.99),
    w('9.1', 0.41),
    w('percent', 0.96),
    w('in', 0.98),
    w('2022', 0.95),
  ];
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.equal(result.low_confidence_spans.length, 1);
  const span = result.low_confidence_spans[0]!;
  assert.equal(text.slice(span.start, span.end), '9.1');
  assert.equal(span.confidence, 0.41);
});

test('smart-formatted mismatch ("nine point one" spoken, "9.1" in text) widens instead of mis-pointing', () => {
  const text = 'unemployment fell to 9.1 percent last quarter';
  // The ASR's own words[] reflects what was spoken, not the formatter's output.
  const words = [
    w('unemployment', 0.97),
    w('fell', 0.98),
    w('to', 0.99),
    w('nine', 0.3),
    w('point', 0.9),
    w('one', 0.92),
    w('percent', 0.95),
    w('last', 0.96),
    w('quarter', 0.97),
  ];
  const fallbacks: AlignmentFallbackDetail[] = [];
  const gate = createConfidenceGate({
    thresholds: { word: 0.6, utterance: 0.7 },
    onAlignmentFallback: (d) => fallbacks.push(d),
  });
  const result = gate.evaluate(utterance(text, words));

  assert.ok(fallbacks.some((f) => f.reason === 'widened'), 'expected a widened fallback to be reported');
  assert.equal(result.low_confidence_spans.length, 1);
  const span = result.low_confidence_spans[0]!;
  const selected = text.slice(span.start, span.end);
  // The critical property: whatever we selected, it must be (a subset of) the
  // numeral region "9.1 percent", never some unrelated word like "unemployment"
  // or "quarter".
  assert.ok('9.1 percent'.includes(selected) || selected.includes('9.1'));
  assert.equal(span.confidence, 0.3);
});

// ── Adjacent-word merging ─────────────────────────────────────────────────────

test('adjacent low-confidence words merge into a single span carrying the minimum confidence', () => {
  const text = 'we grew nine hundred jobs last month';
  const words = [
    w('we', 0.95),
    w('grew', 0.95),
    w('nine', 0.3),
    w('hundred', 0.5),
    w('jobs', 0.95),
    w('last', 0.95),
    w('month', 0.95),
  ];
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.equal(result.low_confidence_spans.length, 1);
  const span = result.low_confidence_spans[0]!;
  assert.equal(text.slice(span.start, span.end), 'nine hundred');
  assert.equal(span.confidence, 0.3);
});

test('non-adjacent low-confidence words produce separate spans', () => {
  const text = 'nine cats and five dogs played outside';
  const words = [
    w('nine', 0.3),
    w('cats', 0.95),
    w('and', 0.95),
    w('five', 0.4),
    w('dogs', 0.95),
    w('played', 0.95),
    w('outside', 0.95),
  ];
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.equal(result.low_confidence_spans.length, 2);
  assert.equal(text.slice(result.low_confidence_spans[0]!.start, result.low_confidence_spans[0]!.end), 'nine');
  assert.equal(text.slice(result.low_confidence_spans[1]!.start, result.low_confidence_spans[1]!.end), 'five');
});

// ── Suppression rules (21-23) ────────────────────────────────────────────────

test('clean utterance: empty low_confidence_spans, suppressed false, no reasons', () => {
  const text = 'the debate covered the economy and health care';
  const words = text.split(' ').map((word) => w(word, 0.95));
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.deepEqual(result.low_confidence_spans, []);
  assert.equal(result.suppressed, false);
  assert.deepEqual(result.reasons, []);
});

test('mean confidence below threshold suppresses even with no individual low word', () => {
  const text = 'the debate covered the economy and health care';
  // Every word is above the 0.6 word threshold, but the mean is below 0.7.
  const words = text.split(' ').map((word) => w(word, 0.65));
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.deepEqual(result.low_confidence_spans, []);
  assert.equal(result.suppressed, true);
  assert.ok(result.reasons.some((r) => r.kind === 'mean_below_threshold'));
});

test('a numeral in a low-confidence span suppresses even when the mean passes', () => {
  const text = 'inflation peaked at 9.1 percent in 2022';
  const words = [
    w('inflation', 0.95),
    w('peaked', 0.95),
    w('at', 0.95),
    w('9.1', 0.3),
    w('percent', 0.95),
    w('in', 0.95),
    w('2022', 0.95),
  ];
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.ok(result.mean_confidence >= 0.7, `expected mean >= 0.7, got ${result.mean_confidence}`);
  assert.equal(result.suppressed, true);
  assert.ok(result.reasons.some((r) => r.kind === 'numeral_in_low_span'));
});

test('a proper noun in a low-confidence span no longer suppresses; it is carried on the span', () => {
  const text = 'the senator mentioned Zelensky during the debate';
  const words = [
    w('the', 0.95),
    w('senator', 0.95),
    w('mentioned', 0.95),
    w('Zelensky', 0.3),
    w('during', 0.95),
    w('the', 0.95),
    w('debate', 0.95),
  ];
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.ok(result.mean_confidence >= 0.7, `expected mean >= 0.7, got ${result.mean_confidence}`);
  assert.equal(result.suppressed, false);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.low_confidence_spans.length, 1);
  const span = result.low_confidence_spans[0]!;
  assert.equal(text.slice(span.start, span.end), 'Zelensky');
  assert.equal(span.kind, 'proper_noun', 'a consumer can see a claim would rest on a doubtful name');
});

// ── Rule 25: every firing reason is present, not just the first ─────────────

test('all firing reasons are reported together, not just the first one found', () => {
  const text = 'Senator Warren said turnout was 9.1 percent statewide';
  // Mean is dragged below 0.7 AND both a proper noun and a numeral sit in low spans.
  const words = [
    w('Senator', 0.68),
    w('Warren', 0.3),
    w('said', 0.68),
    w('turnout', 0.68),
    w('was', 0.68),
    w('9.1', 0.3),
    w('percent', 0.68),
    w('statewide', 0.68),
  ];
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.equal(result.suppressed, true);
  const kinds = result.reasons.map((r) => r.kind);
  assert.ok(kinds.includes('mean_below_threshold'), `reasons: ${kinds.join(', ')}`);
  assert.ok(kinds.includes('numeral_in_low_span'), `reasons: ${kinds.join(', ')}`);
  assert.ok(!kinds.includes('low_share'), 'two doubtful words of eight is under the share threshold');
  assert.equal(
    result.low_confidence_spans.find((s) => text.slice(s.start, s.end) === 'Warren')?.kind,
    'proper_noun',
    'the name is still labelled, it just no longer adds a reason',
  );
});

// ── mean_confidence is computed from words, not trusted from the provider ───

test('mean_confidence is computed from words[], ignoring a wrong provider aggregate', () => {
  const text = 'a clean sentence with no issues at all';
  const words = text.split(' ').map((word) => w(word, 0.5));
  // Provider claims 0.99 — the gate must not trust it.
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words, { confidence: 0.99 }));

  assert.equal(result.mean_confidence, 0.5);
  assert.equal(result.suppressed, true);
});

// ── Acceptance criterion 7: garbled number fixture ───────────────────────────

function loadGarbledNumberFixture(): AsrUtterance | null {
  const path = fileURLToPath(new URL('../../../fixtures/asr/garbled-number.json', import.meta.url));
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw);
    const candidate = (parsed.utterance ?? parsed) as Partial<AsrUtterance>;
    if (!candidate.text || !candidate.words) return null;
    return {
      text: candidate.text,
      words: candidate.words,
      media_ts_start: candidate.media_ts_start ?? 0,
      media_ts_end: candidate.media_ts_end ?? 0,
      confidence: candidate.confidence ?? 0,
      diarization_id: candidate.diarization_id ?? 0,
    };
  } catch {
    return null;
  }
}

function fallbackGarbledNumberFixture(): AsrUtterance {
  // Matches PRD acceptance 7: a numeral at ~0.41 confidence.
  const text = 'the unemployment rate was 9.1 percent last month';
  const words = [
    w('the', 0.97),
    w('unemployment', 0.96),
    w('rate', 0.95),
    w('was', 0.97),
    w('9.1', 0.41),
    w('percent', 0.94),
    w('last', 0.96),
    w('month', 0.95),
  ];
  return utterance(text, words);
}

test('acceptance 7: an utterance with a garbled number is suppressed with the numeral in low_confidence_spans', () => {
  const fixture = loadGarbledNumberFixture() ?? fallbackGarbledNumberFixture();
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(fixture);

  assert.equal(result.suppressed, true);
  assert.ok(result.low_confidence_spans.length >= 1);
  assert.ok(result.reasons.some((r) => r.kind === 'numeral_in_low_span'));

  // Every low_confidence_span must actually select text that is (part of) a
  // detected numeral — this is the same "never point at the wrong span"
  // property, exercised against whatever the fixture actually contains.
  const hasNumeralOverlap = result.low_confidence_spans.some((span) =>
    fixture.text.slice(span.start, span.end).match(/\d/),
  );
  assert.ok(hasNumeralOverlap, `expected a low-confidence span over a digit in "${fixture.text}"`);
});

// ── Alignment fallback never selects the wrong word ──────────────────────────

test('alignment preserves order: two identical words resolve to their own occurrence, not a decoy', () => {
  const text = 'paid nine dollars for nine apples';
  const words = [
    w('paid', 0.95),
    w('nine', 0.3), // first "nine" — low confidence
    w('dollars', 0.95),
    w('for', 0.95),
    w('nine', 0.9), // second "nine" — high confidence
    w('apples', 0.95),
  ];
  const gate = silentGate({ word: 0.6, utterance: 0.7 });
  const result = gate.evaluate(utterance(text, words));

  assert.equal(result.low_confidence_spans.length, 1);
  const span = result.low_confidence_spans[0]!;
  // Must point at the FIRST "nine" (offset 5), not the second (offset 23).
  assert.equal(span.start, text.indexOf('nine'));
  assert.notEqual(span.start, text.lastIndexOf('nine'));
});

test('a filler word absent from text is dropped, not pointed at an unrelated word', () => {
  const text = 'the report is accurate';
  const words = [
    w('uh', 0.9), // never appears in text — e.g. stripped by the smart formatter
    w('the', 0.9),
    w('report', 0.9),
    w('is', 0.9),
    w('accurate', 0.2),
  ];
  const fallbacks: AlignmentFallbackDetail[] = [];
  const gate = createConfidenceGate({
    thresholds: { word: 0.6, utterance: 0.7 },
    onAlignmentFallback: (d) => fallbacks.push(d),
  });
  const result = gate.evaluate(utterance(text, words));

  assert.ok(fallbacks.some((f) => f.reason === 'dropped' && f.words.includes('uh')));
  assert.equal(result.low_confidence_spans.length, 1);
  assert.equal(text.slice(result.low_confidence_spans[0]!.start, result.low_confidence_spans[0]!.end), 'accurate');
});

test('default onAlignmentFallback handler does not throw', () => {
  const text = 'no mismatch here';
  const words = [w('no', 0.9), w('mismatch', 0.9), w('here', 0.9)];
  const gate = createConfidenceGate({ thresholds: { word: 0.6, utterance: 0.7 } });
  assert.doesNotThrow(() => gate.evaluate(utterance(text, words)));
});

// ── Sweep harness ──────────────────────────────────────────────────────────────

test('sweepGateThresholds returns one result per threshold pair with rates in [0, 1]', () => {
  const fixtures: LabeledGateFixture[] = [
    { id: 'clean-1', utterance: utterance('the plan passed easily', 'the plan passed easily'.split(' ').map((x) => w(x, 0.95))), shouldSuppress: false },
    { id: 'clean-2', utterance: utterance('turnout was strong today', 'turnout was strong today'.split(' ').map((x) => w(x, 0.9))), shouldSuppress: false },
    {
      id: 'garbled-1',
      utterance: utterance('inflation hit 9.1 percent', [
        w('inflation', 0.9),
        w('hit', 0.9),
        w('9.1', 0.2),
        w('percent', 0.9),
      ]),
      shouldSuppress: true,
    },
  ];

  const results = sweepGateThresholds(fixtures, [0.5, 0.6, 0.7], [0.6, 0.7, 0.8]);
  assert.equal(results.length, 9);
  for (const r of results) {
    assert.ok(r.falseSuppressionRate >= 0 && r.falseSuppressionRate <= 1);
    assert.ok(r.missedSuppressionRate >= 0 && r.missedSuppressionRate <= 1);
    assert.equal(r.total, fixtures.length);
  }
});

test('sweepGateThresholds at extreme thresholds produces sane, predictable rates', () => {
  const fixtures: LabeledGateFixture[] = [
    { id: 'a', utterance: utterance('clean text here', 'clean text here'.split(' ').map((x) => w(x, 0.9))), shouldSuppress: false },
    { id: 'b', utterance: utterance('also clean text', 'also clean text'.split(' ').map((x) => w(x, 0.9))), shouldSuppress: false },
    { id: 'c', utterance: utterance('garbled number nine', [w('garbled', 0.9), w('number', 0.9), w('nine', 0.1)]), shouldSuppress: true },
  ];

  // Thresholds so low nothing can ever fall below them: nothing is ever suppressed.
  const [never] = sweepGateThresholds(fixtures, [-1], [-1]);
  assert.equal(never!.falseSuppressions, 0);
  assert.equal(never!.missedSuppressions, fixtures.filter((f) => f.shouldSuppress).length);

  // Thresholds so high everything falls below them: everything is suppressed.
  const [always] = sweepGateThresholds(fixtures, [2], [2]);
  assert.equal(always!.missedSuppressions, 0);
  assert.equal(always!.falseSuppressions, fixtures.filter((f) => !f.shouldSuppress).length);
});
