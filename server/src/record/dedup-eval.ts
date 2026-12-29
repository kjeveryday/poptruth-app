// ── Dedup eval harness ────────────────────────────────────────────────────────
//
// Measures legacyIsDuplicate() (the faithful port of service-worker-ex.js's
// isDuplicate()) against newIsDuplicate() (the 2026 broadcast-context revisit,
// dedup.ts) on fixtures/record/claim-pairs.json, and reports false-positive rate,
// false-negative rate, precision, and recall for both — side by side, against the
// SAME ground-truth labels.
//
// The fixture's `duplicate` field is a human judgment call ("would a careful human
// call these the same claim"), not a record of what either algorithm currently
// outputs (CLAUDE.md: "the fixture is ground truth; the algorithm is what gets
// measured against it"). That means neither algorithm is expected to hit 100% here
// — a purely lexical matcher cannot fully separate meaning from wording — but the
// comparison is the whole point: does the revisit measurably reduce false
// positives, and at what cost in false negatives? See DEDUP-TUNING.md for the
// numbers this file produces and what they mean.
//
// Run directly for a printed report:
//   node --experimental-strip-types src/record/dedup-eval.ts

import { readFileSync } from 'node:fs';
import { legacyIsDuplicate, newIsDuplicate, type LegacyCandidate } from './dedup.ts';
import type { DuplicateMatch } from './types.ts';

// ── Fixture ──────────────────────────────────────────────────────────────────

export interface ClaimPairFixture {
  a: string;
  b: string;
  duplicate: boolean;
  reason?: string;
  note?: string;
}

export function loadFixture(): ClaimPairFixture[] {
  const path = new URL('../../fixtures/record/claim-pairs.json', import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8')) as ClaimPairFixture[];
}

// ── Confusion matrix ─────────────────────────────────────────────────────────

export interface EvalResult {
  algorithm: string;
  total: number;
  truePositive: number;
  trueNegative: number;
  falsePositive: number;
  falseNegative: number;
  /** Of pairs a careful human would call distinct, the fraction wrongly flagged
   *  duplicate. This is the costly direction — CLAUDE.md / the task brief: a false
   *  positive silently drops a genuine claim from fact-checking. */
  falsePositiveRate: number;
  /** Of pairs a careful human would call duplicate, the fraction missed — merely
   *  costs one redundant model call. */
  falseNegativeRate: number;
  precision: number;
  recall: number;
  accuracy: number;
  /** Fixture indices the algorithm got wrong, for drill-down. */
  falsePositiveIndices: number[];
  falseNegativeIndices: number[];
}

export type MatchFn = (pair: ClaimPairFixture) => DuplicateMatch;

export function evaluateAlgorithm(
  algorithm: string,
  pairs: readonly ClaimPairFixture[],
  matchFn: MatchFn,
): EvalResult {
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  const fpIdx: number[] = [];
  const fnIdx: number[] = [];

  pairs.forEach((pair, i) => {
    const predicted = matchFn(pair).duplicate;
    if (predicted && pair.duplicate) tp++;
    else if (!predicted && !pair.duplicate) tn++;
    else if (predicted && !pair.duplicate) {
      fp++;
      fpIdx.push(i);
    } else {
      fn++;
      fnIdx.push(i);
    }
  });

  const actualPositives = tp + fn;
  const actualNegatives = tn + fp;
  const predictedPositives = tp + fp;

  return {
    algorithm,
    total: pairs.length,
    truePositive: tp,
    trueNegative: tn,
    falsePositive: fp,
    falseNegative: fn,
    falsePositiveRate: actualNegatives > 0 ? fp / actualNegatives : 0,
    falseNegativeRate: actualPositives > 0 ? fn / actualPositives : 0,
    precision: predictedPositives > 0 ? tp / predictedPositives : 1,
    recall: actualPositives > 0 ? tp / actualPositives : 1,
    accuracy: (tp + tn) / pairs.length,
    falsePositiveIndices: fpIdx,
    falseNegativeIndices: fnIdx,
  };
}

// ── The two algorithms, wired up as MatchFn ─────────────────────────────────
//
// Convention (matches dedup.test.ts): 'b' is the claim already in the index, 'a'
// is the incoming claim being checked — so a false positive here means "a" gets
// silently suppressed because it collided with the unrelated claim "b".

function asCandidate(claim: string): LegacyCandidate {
  return { claim, eventId: 'evt_b', mediaTs: 100 };
}

export function legacyMatch(pair: ClaimPairFixture): DuplicateMatch {
  return legacyIsDuplicate([asCandidate(pair.b)], pair.a);
}

export function newMatch(pair: ClaimPairFixture): DuplicateMatch {
  return newIsDuplicate([asCandidate(pair.b)], pair.a);
}

// ── Report ───────────────────────────────────────────────────────────────────

function formatPct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

export function printReport(pairs: readonly ClaimPairFixture[]): { legacy: EvalResult; next: EvalResult } {
  const legacy = evaluateAlgorithm('legacy (ported isDuplicate)', pairs, legacyMatch);
  const next = evaluateAlgorithm('new (2026 revisit)', pairs, newMatch);

  const rows: Array<[string, EvalResult]> = [
    ['legacy', legacy],
    ['new', next],
  ];

  console.log(`\nDedup algorithm comparison — ${pairs.length} labelled pairs\n`);
  console.log(
    ['algorithm', 'FP', 'FN', 'FP rate', 'FN rate', 'precision', 'recall', 'accuracy']
      .map((h) => h.padEnd(11))
      .join(''),
  );
  for (const [, r] of rows) {
    console.log(
      [
        r.algorithm.padEnd(28),
        String(r.falsePositive).padEnd(4),
        String(r.falseNegative).padEnd(4),
        formatPct(r.falsePositiveRate).padEnd(9),
        formatPct(r.falseNegativeRate).padEnd(9),
        formatPct(r.precision).padEnd(11),
        formatPct(r.recall).padEnd(9),
        formatPct(r.accuracy),
      ].join(' '),
    );
  }

  console.log(`\nLegacy false positives (pairs the OLD algorithm wrongly suppressed):`);
  for (const i of legacy.falsePositiveIndices) {
    const pair = pairs[i];
    if (!pair) continue;
    console.log(`  #${i}: "${pair.a}" <> "${pair.b}"`);
  }

  // NOT guaranteed to be a strict subset of the legacy list: broadening figure
  // extraction to fix real vanishing-numeral bugs (see dedup.ts's extractFigures
  // doc comment) also broadened the shared_figure fast path beyond currency-only,
  // which trades away legacy's (accidental) rarity of triggering on non-dollar
  // figures. DEDUP-TUNING.md names the specific pairs where this shows up.
  console.log(`\nNew-algorithm false positives (mostly a subset of legacy's, see DEDUP-TUNING.md for exceptions):`);
  for (const i of next.falsePositiveIndices) {
    const pair = pairs[i];
    if (!pair) continue;
    console.log(`  #${i}: "${pair.a}" <> "${pair.b}"`);
  }

  console.log(`\nNew-algorithm false negatives (the cost paid for fewer false positives):`);
  for (const i of next.falseNegativeIndices) {
    const pair = pairs[i];
    if (!pair) continue;
    console.log(`  #${i}: "${pair.a}" <> "${pair.b}"`);
  }

  console.log('');
  return { legacy, next };
}

// ── CLI entry point ──────────────────────────────────────────────────────────

const isMain = process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href;
if (isMain) {
  printReport(loadFixture());
}
