// ── Gish gallop meter tests ──────────────────────────────────────────────────
//
// prds/rhetoric-track.md §4.6, §5, §8, acceptance 4, 6, 7. Covers:
//   1. RollingGishGallopMeter — the computed (no model call) meter in gish-gallop.ts.
//   2. gishGallopSummary — §4.7 rule 23 display language.
//   3. A small reference precision-per-technique / label-source-honesty harness,
//      exercised against fixtures/rhetoric/eval-set.json and negative-examples.json.
//      There is no detector in this file's scope (trigger.ts/spans.ts/lenses.ts are
//      owned elsewhere) — the "predictions" below are hand-constructed stand-ins so
//      the aggregation math itself is proven correct before a real detector exists.
//      See EVAL.md §4 for what this does and does not establish.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import type { GishReading, GishSample } from './types.ts';
import { DEFAULT_TRACK_POLICIES } from '../producer/types.ts';
import {
  GISH_CONFIDENCE_FLOOR,
  GISH_MAX_CONFIDENCE,
  GISH_MIN_EMIT_CONFIDENCE,
  GISH_SUPPRESS_S,
  GISH_WINDOW_S,
} from './types.ts';
import { RollingGishGallopMeter, gishGallopSummary, toGishGallopFinding } from './gish-gallop.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

interface FastAccurateFixture {
  window_s: number;
  speaker_roster_id: string;
  evaluate_at_media_ts: number;
  expected: { fires: boolean; reason: string };
  samples: GishSample[];
}

interface EvalTurn {
  id: string;
  technique: 'straw_man' | 'whataboutism';
  resolution: { final_technique: string | null };
  label_source: string;
}

interface EvalSetFixture {
  turns: EvalTurn[];
}

interface NegativeTurn {
  id: string;
  resembles_technique: 'straw_man' | 'whataboutism';
  resolution: { final_technique: string | null };
  label_source: string;
}

interface NegativeExamplesFixture {
  negatives: NegativeTurn[];
}

const FAST_ACCURATE_URL = new URL('../../fixtures/rhetoric/fast-accurate-speaker.json', import.meta.url);
const EVAL_SET_URL = new URL('../../fixtures/rhetoric/eval-set.json', import.meta.url);
const NEGATIVES_URL = new URL('../../fixtures/rhetoric/negative-examples.json', import.meta.url);

function loadFastAccurate(): FastAccurateFixture {
  return JSON.parse(readFileSync(FAST_ACCURATE_URL, 'utf8')) as FastAccurateFixture;
}

function loadEvalSet(): EvalSetFixture {
  return JSON.parse(readFileSync(EVAL_SET_URL, 'utf8')) as EvalSetFixture;
}

function loadNegatives(): NegativeExamplesFixture {
  return JSON.parse(readFileSync(NEGATIVES_URL, 'utf8')) as NegativeExamplesFixture;
}

// ── Threshold combinations (rule 19/20, acceptance 6) ────────────────────────

test('acceptance 6: fast rate + low unsupported ratio does not fire (fast-accurate-speaker fixture)', () => {
  const fixture = loadFastAccurate();
  const meter = new RollingGishGallopMeter();
  for (const sample of fixture.samples) meter.record(sample);

  const reading = meter.evaluate(fixture.speaker_roster_id, fixture.evaluate_at_media_ts);

  assert.notEqual(reading, null);
  assert.ok(reading!.claims_per_minute >= 3.0, 'fixture should clear the rate threshold on its own');
  assert.ok(reading!.unsupported_ratio < 0.5, 'fixture should stay well under the ratio threshold');
  assert.equal(reading!.fires, fixture.expected.fires);
  assert.equal(reading!.fires, false);
});

test('high unsupported ratio + low claim rate does not fire', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_slow_but_wrong';
  // 4 claims in the window, all unsupported: ratio = 1.0, but rate = 4/3 = 1.33 < 3.0.
  const times = [1000, 1040, 1080, 1120];
  for (const t of times) meter.record({ speaker_roster_id: spk, media_ts: t, unsupported: true });

  const reading = meter.evaluate(spk, 1120);

  assert.notEqual(reading, null);
  assert.equal(reading!.unsupported_ratio, 1.0);
  assert.ok(reading!.claims_per_minute < 3.0);
  assert.equal(reading!.fires, false);
});

test('both rate and ratio above threshold fires', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_gallop';
  // 12 claims in the window, 8 unsupported: rate = 12/3 = 4.0 >= 3.0, ratio = 0.667 >= 0.5 —
  // a real margin over both lines (a bare 3.33/min at 60% scores under the suppress
  // threshold now; see the floor tests below).
  for (let i = 0; i < 12; i++) {
    meter.record({ speaker_roster_id: spk, media_ts: 2000 + i * 15, unsupported: i < 8 });
  }

  const reading = meter.evaluate(spk, 2000 + 11 * 15);

  assert.notEqual(reading, null);
  assert.ok(reading!.claims_per_minute >= 3.0);
  assert.ok(reading!.unsupported_ratio >= 0.5);
  assert.equal(reading!.fires, true);
  assert.equal(reading!.window_s, GISH_WINDOW_S);
});

// ── §5: fewer than 3 claims ────────────────────────────────────────────────────

test('fewer than 3 claims in the window never fires — the rate is not meaningful', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_too_few';
  // 2 claims, both unsupported — would trivially "exceed" both thresholds by naive
  // arithmetic (rate would compute as 2/3 = 0.67, so this particular case doesn't
  // even clear the rate bar, but the point of this test is the count gate itself:
  // it must return null before threshold math is even meaningful).
  meter.record({ speaker_roster_id: spk, media_ts: 100, unsupported: true });
  meter.record({ speaker_roster_id: spk, media_ts: 110, unsupported: true });

  assert.equal(meter.evaluate(spk, 110), null);
});

test('exactly 3 claims is enough to be evaluated (the minimum, not fewer than it)', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_exactly_three';
  // 3 claims spread so rate is high enough and all unsupported.
  meter.record({ speaker_roster_id: spk, media_ts: 100, unsupported: true });
  meter.record({ speaker_roster_id: spk, media_ts: 120, unsupported: true });
  meter.record({ speaker_roster_id: spk, media_ts: 140, unsupported: true });

  const reading = meter.evaluate(spk, 140);
  assert.notEqual(reading, null);
});

// ── Rolling window in media time ──────────────────────────────────────────────

test('180s window rolls forward in media time, dropping samples that have aged out', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_window_roll';
  // 10 samples 30s apart: 0, 30, 60, ..., 270. All unsupported so ratio never gates.
  for (let i = 0; i < 10; i++) {
    meter.record({ speaker_roster_id: spk, media_ts: i * 30, unsupported: true });
  }

  // At t=270, window is (90, 270]: samples at 120,150,180,210,240,270 -> 6 samples.
  const atEnd = meter.evaluate(spk, 270);
  assert.notEqual(atEnd, null);
  const countAtEnd = Math.round(atEnd!.claims_per_minute * (GISH_WINDOW_S / 60));
  assert.equal(countAtEnd, 6);

  // Far later — no recorded sample (max media_ts recorded is 270) falls inside a
  // window opening after 420 (600 - 180). Confirms old samples really age out
  // rather than being retained forever.
  const muchLater = meter.evaluate(spk, 600);
  assert.equal(muchLater, null);
});

test('media time only — evaluating at an earlier media_ts than later calls does not use wall clock ordering', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_reorder';
  for (let i = 0; i < 12; i++) {
    meter.record({ speaker_roster_id: spk, media_ts: 1000 + i * 15, unsupported: true });
  }
  // Query an earlier point in the same recorded range first...
  const early = meter.evaluate(spk, 1000 + 5 * 15);
  // ...then a later point. Both must reflect their own window, independent of call order.
  const late = meter.evaluate(spk, 1000 + 11 * 15);

  assert.notEqual(early, null);
  assert.notEqual(late, null);
  assert.ok(late!.claims_per_minute >= early!.claims_per_minute);
});

// ── Suppression (rule 21, acceptance 7) ───────────────────────────────────────

test('suppresses for 300 media-seconds after firing, then fires again once suppression lapses', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_suppress';

  // Dense, always-unsupported samples every 15s from t=0 through t=800, so any
  // fully-populated 180s window in that range has 12 samples: rate = 12/3 = 4.0
  // (>= 3.0) and ratio = 1.0 (>= 0.5) — both thresholds cleared throughout.
  for (let t = 0; t <= 800; t += 15) {
    meter.record({ speaker_roster_id: spk, media_ts: t, unsupported: true });
  }

  const first = meter.evaluate(spk, 270);
  assert.notEqual(first, null);
  assert.equal(first!.fires, true, 'first evaluation with both thresholds cleared should fire');

  // 30 media-seconds later — well inside the 300s suppression window.
  const suppressed = meter.evaluate(spk, 300);
  assert.notEqual(suppressed, null);
  assert.ok(suppressed!.claims_per_minute >= 3.0 && suppressed!.unsupported_ratio >= 0.5);
  assert.equal(suppressed!.fires, false, 'still within 300s of the first firing');

  // 299s after the first firing — still (just barely) suppressed.
  const stillSuppressed = meter.evaluate(spk, 270 + GISH_SUPPRESS_S - 1);
  assert.equal(stillSuppressed!.fires, false);

  // Exactly 300s after the first firing — suppression has lapsed.
  const refires = meter.evaluate(spk, 270 + GISH_SUPPRESS_S);
  assert.notEqual(refires, null);
  assert.equal(refires!.fires, true, 'suppression window has fully elapsed, pattern still holds');
});

test('suppression is per-speaker — one speaker firing does not suppress another', () => {
  const meter = new RollingGishGallopMeter();
  const spkA = 'spk_a';
  const spkB = 'spk_b';
  for (const spk of [spkA, spkB]) {
    for (let i = 0; i < 12; i++) {
      meter.record({ speaker_roster_id: spk, media_ts: 500 + i * 15, unsupported: i < 8 });
    }
  }

  const a = meter.evaluate(spkA, 500 + 11 * 15);
  assert.equal(a!.fires, true);

  // Same media_ts, different speaker: must not be suppressed by A's firing.
  const b = meter.evaluate(spkB, 500 + 11 * 15);
  assert.equal(b!.fires, true);
});

// ── Confidence (rule 22) ──────────────────────────────────────────────────────

test('confidence scales with margin above both thresholds and caps at 0.95', () => {
  const meter = new RollingGishGallopMeter();

  // Just-at-threshold: rate exactly 3.0 (9 claims), ratio just over 0.5 (5/9).
  const atThreshold = 'spk_at_threshold';
  for (let i = 0; i < 9; i++) {
    meter.record({ speaker_roster_id: atThreshold, media_ts: 1000 + i * 20, unsupported: i < 5 });
  }
  const atThresholdReading = meter.evaluate(atThreshold, 1000 + 8 * 20);
  assert.notEqual(atThresholdReading, null);
  assert.ok(atThresholdReading!.claims_per_minute >= 3.0);
  assert.ok(atThresholdReading!.unsupported_ratio >= 0.5);

  // Moderate margin: rate 4.0 (12 claims), ratio 0.667 (8/12).
  const moderate = 'spk_moderate';
  for (let i = 0; i < 12; i++) {
    meter.record({ speaker_roster_id: moderate, media_ts: 1000 + i * 15, unsupported: i < 8 });
  }
  const moderateReading = meter.evaluate(moderate, 1000 + 11 * 15);

  // Extreme margin: rate 6.0 (18 claims), ratio 1.0 (all unsupported) — should hit the cap.
  const extreme = 'spk_extreme';
  for (let i = 0; i < 18; i++) {
    meter.record({ speaker_roster_id: extreme, media_ts: 1000 + i * 10, unsupported: true });
  }
  const extremeReading = meter.evaluate(extreme, 1000 + 17 * 10);

  assert.notEqual(moderateReading, null);
  assert.notEqual(extremeReading, null);

  // Monotonic: further above both thresholds -> strictly higher confidence, up to the cap.
  assert.ok(atThresholdReading!.confidence < moderateReading!.confidence);
  assert.ok(moderateReading!.confidence < extremeReading!.confidence);

  // Cap.
  assert.ok(extremeReading!.confidence <= GISH_MAX_CONFIDENCE);
  assert.equal(extremeReading!.confidence, GISH_MAX_CONFIDENCE);

  // Even further past extreme cannot exceed the cap.
  const beyondExtreme = 'spk_beyond';
  for (let i = 0; i < 30; i++) {
    meter.record({ speaker_roster_id: beyondExtreme, media_ts: 1000 + i * 6, unsupported: true });
  }
  const beyondReading = meter.evaluate(beyondExtreme, 1000 + 29 * 6);
  assert.ok(beyondReading!.confidence <= GISH_MAX_CONFIDENCE);
});

test('confidence is zero when thresholds are not both exceeded', () => {
  const fixture = loadFastAccurate();
  const meter = new RollingGishGallopMeter();
  for (const sample of fixture.samples) meter.record(sample);
  const reading = meter.evaluate(fixture.speaker_roster_id, fixture.evaluate_at_media_ts);
  assert.equal(reading!.confidence, 0);
});

// ── No Date.now() anywhere ────────────────────────────────────────────────────

test('gish-gallop.ts source never calls Date.now()', () => {
  const source = readFileSync(new URL('./gish-gallop.ts', import.meta.url), 'utf8');
  assert.ok(!source.includes('Date.now'), 'gish-gallop.ts must derive all time from media_ts, never wall clock');
});

test('meter is unaffected by wall clock and works with media_ts values far from the real epoch', () => {
  const originalNow = Date.now;
  Date.now = () => {
    throw new Error('gish-gallop meter must never call Date.now()');
  };
  try {
    const meter = new RollingGishGallopMeter();
    const spk = 'spk_no_wall_clock';
    // media_ts values that are nowhere near a real wall-clock epoch (a session's
    // media time starts at 0, and a re-run can process an event's timeline in a
    // fraction of the real elapsed time) — small numbers, far below Date.now()'s
    // ~1.7e12 range.
    for (let i = 0; i < 12; i++) {
      meter.record({ speaker_roster_id: spk, media_ts: 5 + i * 15, unsupported: i < 8 });
    }
    const reading = meter.evaluate(spk, 5 + 11 * 15);
    assert.notEqual(reading, null);
    assert.equal(reading!.fires, true);
  } finally {
    Date.now = originalNow;
  }
});

// ── No verdict input ───────────────────────────────────────────────────────────

test('§5: verdict track dead — a speaker with no recorded samples evaluates to null, not an error', () => {
  const meter = new RollingGishGallopMeter();
  assert.equal(meter.evaluate('spk_never_seen', 12345), null);
});

test('an empty meter with no record() calls at all is graceful for any speaker, including null', () => {
  const meter = new RollingGishGallopMeter();
  assert.equal(meter.evaluate(null, 0), null);
  assert.equal(meter.evaluate('spk_anyone', 999999), null);
});

test('null speaker_roster_id is tracked as its own bucket, distinct from a real roster id', () => {
  const meter = new RollingGishGallopMeter();
  for (let i = 0; i < 12; i++) {
    meter.record({ speaker_roster_id: null, media_ts: 100 + i * 15, unsupported: i < 8 });
  }
  const nullSpeaker = meter.evaluate(null, 100 + 11 * 15);
  const otherSpeaker = meter.evaluate('spk_someone_else', 100 + 11 * 15);

  assert.notEqual(nullSpeaker, null);
  assert.equal(nullSpeaker!.fires, true);
  assert.equal(otherSpeaker, null);
});

// ── Finding conversion ────────────────────────────────────────────────────────

test('toGishGallopFinding returns null for a non-firing or null reading', () => {
  assert.equal(toGishGallopFinding(null), null);
  const notFiring: GishReading = {
    speaker_roster_id: 'spk_x',
    claims_per_minute: 1.0,
    unsupported_ratio: 0.9,
    window_s: 180,
    confidence: 0,
    fires: false,
  };
  assert.equal(toGishGallopFinding(notFiring), null);
});

test('toGishGallopFinding builds the envelope payload for a firing reading', () => {
  const firing: GishReading = {
    speaker_roster_id: 'spk_x',
    claims_per_minute: 4.2,
    unsupported_ratio: 0.61,
    window_s: 180,
    confidence: 0.91,
    fires: true,
  };
  const finding = toGishGallopFinding(firing);
  assert.notEqual(finding, null);
  assert.equal(finding!.technique, 'gish_gallop');
  assert.equal(finding!.speaker_roster_id, 'spk_x');
  assert.equal(finding!.claims_per_minute, 4.2);
  assert.equal(finding!.unsupported_ratio, 0.61);
  assert.equal(finding!.window_s, 180);
  assert.equal(finding!.confidence, 0.91);
  assert.equal(finding!.confidence_label, 'HIGH');
});

// ── Display language (rule 23) ────────────────────────────────────────────────

const FORBIDDEN_PHRASES = ['gish', 'gallop', 'galloping', 'flooding', 'dodging', 'lying', 'dishonest'];

test('display summary matches the PRD example format exactly', () => {
  const reading: GishReading = {
    speaker_roster_id: 'spk_x',
    claims_per_minute: 4.0,
    unsupported_ratio: 7 / 12,
    window_s: 180,
    confidence: 0.8,
    fires: true,
  };
  assert.equal(gishGallopSummary(reading), '12 claims in 3 minutes, 7 not supported');
});

test('display summary never names the technique or accuses the speaker (rule 23)', () => {
  const readings: GishReading[] = [
    { speaker_roster_id: 'a', claims_per_minute: 3.0, unsupported_ratio: 0.5, window_s: 180, confidence: 0.6, fires: true },
    { speaker_roster_id: 'b', claims_per_minute: 8.0, unsupported_ratio: 1.0, window_s: 180, confidence: 0.95, fires: true },
    { speaker_roster_id: 'c', claims_per_minute: 1.0, unsupported_ratio: 0.9, window_s: 180, confidence: 0, fires: false },
  ];
  for (const reading of readings) {
    const summary = gishGallopSummary(reading).toLowerCase();
    for (const phrase of FORBIDDEN_PHRASES) {
      assert.ok(!summary.includes(phrase), `summary "${summary}" must not contain "${phrase}"`);
    }
    // Rule 23's positive requirement: describes counts, not a verb applied to the speaker.
    assert.match(summary, /^\d+ claims in \d+ minutes?, \d+ not supported$/);
  }
});

// ── Eval-set harness: label-source honesty and per-technique precision ───────
//
// EVAL.md §4 documents why this exists and what it does and doesn't prove. No
// detector runs here — these are hand-constructed "predictions" standing in for
// one, purely to prove the aggregation math is correct and that aggregate
// precision really does mask a per-technique gap on this project's own data
// shape, before any real detector or real human labels exist.

interface LabelSourceBreakdown {
  total: number;
  synthetic: number;
  human: number;
  synthetic_fraction: number;
  human_fraction: number;
}

function labelSourceBreakdown(items: { label_source: string }[]): LabelSourceBreakdown {
  const total = items.length;
  const synthetic = items.filter((i) => i.label_source === 'synthetic').length;
  const human = items.filter((i) => i.label_source === 'human').length;
  return {
    total,
    synthetic,
    human,
    synthetic_fraction: total > 0 ? synthetic / total : 0,
    human_fraction: total > 0 ? human / total : 0,
  };
}

interface PrecisionStats {
  tp: number;
  fp: number;
  precision: number | null;
}

/**
 * Ground truth: 'straw_man' | 'whataboutism' | null (not the technique / a negative).
 *
 * REFUSES to report a precision figure when any label in the set is synthetic. A
 * number computed against labels this project authored measures self-consistency, not
 * precision, and once it exists as a number someone will quote it. EVAL.md's own
 * argument against aggregate precision — that a 95%/40% split launders into a
 * comfortable 68% — applies with more force to a figure whose ground truth we wrote
 * ourselves. `precision` stays null until the corpus carries real human labels.
 */
function precisionPerTechnique(
  groundTruth: Map<string, string | null>,
  predictions: Map<string, string>,
  techniques: readonly string[],
  labelSources: readonly string[] = [],
): Record<string, PrecisionStats> {
  const syntheticFraction =
    labelSources.length === 0
      ? 1
      : labelSources.filter((l) => l !== 'human').length / labelSources.length;

  const stats: Record<string, PrecisionStats> = {};
  for (const t of techniques) stats[t] = { tp: 0, fp: 0, precision: null };

  for (const [id, predicted] of predictions) {
    if (!techniques.includes(predicted)) continue;
    const truth = groundTruth.get(id) ?? null;
    if (truth === predicted) {
      stats[predicted]!.tp++;
    } else {
      stats[predicted]!.fp++;
    }
  }

  for (const t of techniques) {
    const st = stats[t]!;
    // The gate. tp/fp counts are still reported — they are useful for debugging the
    // harness itself — but precision stays null while any label is synthetic.
    st.precision =
      syntheticFraction > 0 ? null : st.tp + st.fp > 0 ? st.tp / (st.tp + st.fp) : null;
  }
  return stats;
}

function aggregatePrecision(stats: Record<string, PrecisionStats>): number | null {
  let tp = 0;
  let fp = 0;
  for (const s of Object.values(stats)) {
    tp += s.tp;
    fp += s.fp;
  }
  return tp + fp > 0 ? tp / (tp + fp) : null;
}

test('eval-set.json meets the §8 floor of at least 40 turns per technique', () => {
  const evalSet = loadEvalSet();
  const strawMan = evalSet.turns.filter((t) => t.technique === 'straw_man');
  const whataboutism = evalSet.turns.filter((t) => t.technique === 'whataboutism');
  assert.ok(strawMan.length >= 40, `expected >= 40 straw_man turns, got ${strawMan.length}`);
  assert.ok(whataboutism.length >= 40, `expected >= 40 whataboutism turns, got ${whataboutism.length}`);
});

test('label source accounting reports honestly: the current corpus is 100% synthetic, 0% human', () => {
  const evalSet = loadEvalSet();
  const negatives = loadNegatives();
  const breakdown = labelSourceBreakdown([...evalSet.turns, ...negatives.negatives]);

  assert.equal(breakdown.human, 0);
  assert.equal(breakdown.synthetic, breakdown.total);
  assert.equal(breakdown.synthetic_fraction, 1);
  assert.equal(breakdown.human_fraction, 0);
});

test('label source accounting is not hardcoded — it reflects a mixed corpus honestly', () => {
  const evalSet = loadEvalSet();
  const sample = evalSet.turns.slice(0, 10);
  // Simulate what the corpus looks like partway through real labelling: some
  // turns flipped to "human", most still "synthetic". The function must reflect
  // exactly that split, not silently report 100% either direction.
  const mixed = sample.map((t, i) => ({ ...t, label_source: i < 4 ? 'human' : 'synthetic' }));

  const breakdown = labelSourceBreakdown(mixed);
  assert.equal(breakdown.total, 10);
  assert.equal(breakdown.human, 4);
  assert.equal(breakdown.synthetic, 6);
  assert.equal(breakdown.human_fraction, 0.4);
  assert.equal(breakdown.synthetic_fraction, 0.6);
});

test('label source accounting does not force unrecognized sources into the synthetic/human split', () => {
  const breakdown = labelSourceBreakdown([
    { label_source: 'synthetic' },
    { label_source: 'human' },
    { label_source: 'pending_review' },
  ]);
  assert.equal(breakdown.total, 3);
  assert.equal(breakdown.synthetic, 1);
  assert.equal(breakdown.human, 1);
  // The unrecognized third entry must not be silently absorbed into either bucket.
  assert.ok(breakdown.synthetic_fraction + breakdown.human_fraction < 1);
});

test('acceptance 4: precision is reported per technique, and per-technique differs from aggregate — aggregate would hide the weaker technique', () => {
  const evalSet = loadEvalSet();
  const negatives = loadNegatives();
  const techniques = ['straw_man', 'whataboutism'] as const;

  const groundTruth = new Map<string, string | null>();
  for (const t of evalSet.turns) groundTruth.set(t.id, t.resolution.final_technique);
  for (const n of negatives.negatives) groundTruth.set(n.id, n.resolution.final_technique);

  const strawManTurns = evalSet.turns.filter((t) => t.technique === 'straw_man');
  const whataboutismTurns = evalSet.turns.filter((t) => t.technique === 'whataboutism');
  const strawManNeg = negatives.negatives.filter((n) => n.resembles_technique === 'straw_man');
  const whataboutismNeg = negatives.negatives.filter((n) => n.resembles_technique === 'whataboutism');

  assert.ok(strawManTurns.length >= 40 && whataboutismTurns.length >= 40);
  assert.ok(strawManNeg.length >= 2 && whataboutismNeg.length >= 4);

  // A hand-built "detector run" standing in for the real thing (none exists in
  // this file's scope). Deliberately strong on straw_man, deliberately weaker on
  // whataboutism, including some cross-technique confusion, to give the
  // aggregate-vs-per-technique contrast something real to show.
  const predictions = new Map<string, string>();

  // straw_man: 36 correct predictions (tp), 2 false positives from hard negatives.
  for (const t of strawManTurns.slice(0, 36)) predictions.set(t.id, 'straw_man');
  for (const n of strawManNeg.slice(0, 2)) predictions.set(n.id, 'straw_man');

  // whataboutism: only 14 correct predictions (tp); false positives from the
  // remaining (unused) straw_man turns being confused for whataboutism, plus all
  // whataboutism-resembling negatives.
  for (const t of whataboutismTurns.slice(0, 14)) predictions.set(t.id, 'whataboutism');
  for (const t of strawManTurns.slice(36, 40)) predictions.set(t.id, 'whataboutism');
  for (const n of whataboutismNeg) predictions.set(n.id, 'whataboutism');

  // The gate first: with the corpus as it actually is — every label synthetic —
  // precision must refuse to produce a number at all. tp/fp counts still report,
  // because those describe the harness rather than claiming a measured result.
  const gated = precisionPerTechnique(
    groundTruth,
    predictions,
    techniques,
    evalSet.turns.map((t) => t.label_source),
  );
  assert.equal(gated.straw_man!.precision, null, 'synthetic labels must not yield a precision figure');
  assert.equal(gated.whataboutism!.precision, null);
  assert.equal(gated.straw_man!.tp, 36, 'counts still report — they describe the harness, not a result');

  // Now the masking demonstration, run as it WOULD be once real human labels exist.
  // This is the argument acceptance 4 rests on, and it has to stay executable so the
  // reasoning does not rot while the corpus is being labelled.
  const humanLabels = [...groundTruth.keys()].map(() => 'human');
  const perTechnique = precisionPerTechnique(groundTruth, predictions, techniques, humanLabels);
  const aggregate = aggregatePrecision(perTechnique);

  assert.notEqual(perTechnique.straw_man!.precision, null);
  assert.notEqual(perTechnique.whataboutism!.precision, null);
  assert.notEqual(aggregate, null);

  // Per-technique numbers must differ from each other — that's the whole point of
  // reporting per technique rather than blending.
  assert.notEqual(perTechnique.straw_man!.precision, perTechnique.whataboutism!.precision);

  assert.equal(perTechnique.straw_man!.tp, 36);
  assert.equal(perTechnique.straw_man!.fp, 2);
  assert.equal(perTechnique.whataboutism!.tp, 14);
  assert.equal(perTechnique.whataboutism!.fp, 8);

  assert.ok(perTechnique.straw_man!.precision! > 0.9, 'straw_man precision should read as strong');
  assert.ok(perTechnique.whataboutism!.precision! < 0.7, 'whataboutism precision should read as weak');

  // The masking effect acceptance 4 exists to prevent: aggregate reads meaningfully
  // better than the weaker technique alone, which is exactly what would let a bad
  // whataboutism precision hide behind a good straw_man precision if only the
  // aggregate number were reported.
  assert.ok(
    aggregate! > perTechnique.whataboutism!.precision! + 0.15,
    'aggregate precision should read substantially better than the weaker technique alone — this is the masking effect acceptance 4 guards against',
  );
});

// ── The floor is honest relative to the policy thresholds ─────────────────────

test('the confidence floor is BELOW the rhetoric suppress threshold, and the emit minimum equals it', () => {
  const policy = DEFAULT_TRACK_POLICIES.rhetoric;
  assert.ok(
    GISH_CONFIDENCE_FLOOR < policy.suppress_threshold,
    'a reading that has only just crossed both lines must score under the suppress threshold',
  );
  assert.equal(
    GISH_MIN_EMIT_CONFIDENCE,
    policy.suppress_threshold,
    'types.ts mirrors producer/types.ts on purpose; if the policy default moves, move this with it',
  );
});

test('a reading barely over both thresholds does not fire, and does not burn the suppression window', () => {
  const meter = new RollingGishGallopMeter();
  const spk = 'spk_barely';
  // 10 claims in 135s -> in the 180s window: 3.33/min (margin 11%), ratio 0.6 (margin 20%).
  for (let i = 0; i < 10; i++) {
    meter.record({ speaker_roster_id: spk, media_ts: 3000 + i * 15, unsupported: i < 6 });
  }
  const barely = meter.evaluate(spk, 3000 + 9 * 15);
  assert.notEqual(barely, null);
  assert.ok(barely!.claims_per_minute >= 3.0 && barely!.unsupported_ratio >= 0.5, 'both lines are crossed');
  assert.ok(barely!.confidence < GISH_MIN_EMIT_CONFIDENCE);
  assert.equal(barely!.fires, false, 'old floor of 0.60 fired this and aired it');
  assert.equal(toGishGallopFinding(barely), null);

  // Two more unsupported claims push it over properly, a moment later — and it fires,
  // which it could not have if the barely-over reading had started the 300s lockout.
  meter.record({ speaker_roster_id: spk, media_ts: 3000 + 10 * 15, unsupported: true });
  meter.record({ speaker_roster_id: spk, media_ts: 3000 + 11 * 15, unsupported: true });
  const later = meter.evaluate(spk, 3000 + 11 * 15);
  assert.equal(later!.fires, true);
});

// ── Samples can be forgotten, amended and relabelled ──────────────────────────

test('forget() takes a vetoed verdict back out of the count', () => {
  const spk = 'spk_forget';
  const build = () => {
    const meter = new RollingGishGallopMeter();
    for (let i = 0; i < 12; i++) {
      meter.record({ id: `v${i}`, speaker_roster_id: spk, media_ts: 100 + i * 15, unsupported: i < 8 });
    }
    return meter;
  };
  assert.equal(build().evaluate(spk, 100 + 11 * 15)!.fires, true);

  const withVetoes = build();
  for (let i = 0; i < 4; i++) withVetoes.forget(`v${i}`);
  const reading = withVetoes.evaluate(spk, 100 + 11 * 15);
  assert.equal(reading!.fires, false, '8 claims left: 2.67/min, under the rate threshold');
});

test('amend() flips a sample across the unsupported line; relabel() moves it to another speaker', () => {
  const meter = new RollingGishGallopMeter();
  for (let i = 0; i < 4; i++) {
    meter.record({ id: `v${i}`, speaker_roster_id: 'spk_a', media_ts: 10 + i * 10, unsupported: true });
  }
  assert.equal(meter.evaluate('spk_a', 50)!.unsupported_ratio, 1);
  meter.amend('v0', false);
  meter.amend('v1', false);
  assert.equal(meter.evaluate('spk_a', 50)!.unsupported_ratio, 0.5);

  meter.relabel('v2', 'spk_b');
  assert.equal(meter.evaluate('spk_a', 50)!.claims_per_minute, 1, 'spk_a is down to three claims in the 3-minute window');
  assert.equal(meter.evaluate('spk_b', 50), null, 'one claim is below the minimum');
});

test('record() keeps its own copy: mutating the caller\'s object later changes nothing', () => {
  const meter = new RollingGishGallopMeter();
  const sample = { id: 'v0', speaker_roster_id: 'spk_a', media_ts: 10, unsupported: true };
  meter.record(sample);
  meter.amend('v0', false);
  assert.equal(sample.unsupported, true);
});
