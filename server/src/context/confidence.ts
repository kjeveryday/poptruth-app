// ── Confidence scoring ────────────────────────────────────────────────────────
//
// prds/context-track.md §4.8. Combines source credibility, model relevance, and
// source specificity into the single confidence number that travels with a
// bubble to the policy engine (§3.2 bubble shape, §3.3 routing).
//
// Rule 28 is the load-bearing distinction this file exists to get right: a
// bubble with no resolvable source scores zero and is DISCARDED, not
// suppressed. "Suppressed" is a policy-engine decision recorded against a real
// candidate that was considered and rejected; "discarded" means the candidate
// never had what it takes to be considered at all — no source, no provenance,
// no bubble. scoreConfidence() returns `discarded: true` for exactly these
// cases and a caller MUST check that field before doing anything with
// `confidence` or `confidence_label` — see ConfidenceScore in types.ts.
//
// Non-goals: this file does not decide whether a bubble airs (that is the
// policy engine, §3.3, outside this track entirely) and it does not retrieve
// or validate sources (selection.ts does that, at the point candidates are
// built and again in its own mechanical eligibility check for record
// context — see isCenterAdjacentBand below, which selection.ts imports so the
// two files share one definition of "credibility band" rather than two).

import type { ConfidenceLabel, ContextKind, SourceRef } from '../core/envelope.ts';
import type { BiasRating } from '../verdict/retrieval.ts';
import { CONFIDENCE_WEIGHTS, type CandidateFact, type ConfidenceInput, type ConfidenceScore } from './types.ts';

// ── Source credibility bands ──────────────────────────────────────────────────
//
// Reuses the verdict track's BiasRating vocabulary (server/src/verdict/retrieval.ts)
// rather than inventing a second rating scale — a source's bias_rating means the
// same thing everywhere in this codebase. "Centre-adjacent" (§4.4 rule 14, §4.6's
// balance rationale) is `center` plus the two bands immediately either side of it;
// `left`/`right` are meaningfully partisan, and `conspiracy`/`satire` are not
// credible sources for a documented fact at all.

export const CENTER_ADJACENT_BANDS: ReadonlySet<BiasRating> = new Set([
  'center',
  'left-center',
  'right-center',
]);

/** Rule 14: "at or above the centre-adjacent bands." An unrated source (no
 *  bias_rating at all — most of the open web) fails this check by design: we
 *  have no basis to call it centre-adjacent, and rule 14 requires a rating AT
 *  OR ABOVE that band, not merely the absence of evidence against it. */
export function isCenterAdjacentBand(rating: BiasRating | string | undefined): boolean {
  return rating !== undefined && CENTER_ADJACENT_BANDS.has(rating as BiasRating);
}

/**
 * Continuous credibility score feeding the 0.5-weighted term below. Initial
 * values (rule 29) — three tiers: centre-adjacent (verified, non-partisan)
 * scores highest; explicitly partisan left/right scores lower but non-zero
 * (still a real news organization, just with a documented lean); conspiracy
 * and satire score zero (never a credible basis for a documented fact,
 * consistent with §4.4 rule 14 excluding them from record context outright).
 * An UNRATED source — no bias_rating, which is most of the open web — sits at
 * a deliberate middle value: neither rewarded like a verified centre source
 * nor punished like a known-partisan or known-bad one, because the absence of
 * a rating is an absence of evidence, not evidence of low quality.
 */
const CENTER_ADJACENT_CREDIBILITY = 1;
const PARTISAN_CREDIBILITY = 0.4;
const DISCREDITED_CREDIBILITY = 0;
export const UNRATED_CREDIBILITY = 0.5;

const DISCREDITED_BANDS: ReadonlySet<BiasRating> = new Set(['conspiracy', 'satire']);

function sourceCredibility(source: SourceRef): number {
  const rating = source.bias_rating as BiasRating | undefined;
  if (rating === undefined) return UNRATED_CREDIBILITY;
  if (isCenterAdjacentBand(rating)) return CENTER_ADJACENT_CREDIBILITY;
  if (DISCREDITED_BANDS.has(rating)) return DISCREDITED_CREDIBILITY;
  return PARTISAN_CREDIBILITY; // left / right
}

// ── Confidence label thresholds ───────────────────────────────────────────────
//
// prds/context-track.md §3.3: bubbles route on "the most permissive [thresholds]
// in the system at air_threshold: 0.60, suppress_threshold: 0.35." Reused here
// for HIGH/MEDIUM/LOW exactly the way server/src/verdict/panel.ts reuses the
// verdict track's own air/suppress thresholds for its confidence label — the
// same number that separates "airs" from "airs marked" from "never airs"
// downstream, not a second, uncoordinated scale invented for display only.

export const CONTEXT_CONFIDENCE_LABEL_THRESHOLDS = { high: 0.6, medium: 0.35 } as const;

function labelFor(confidence: number): ConfidenceLabel {
  if (confidence >= CONTEXT_CONFIDENCE_LABEL_THRESHOLDS.high) return 'HIGH';
  if (confidence >= CONTEXT_CONFIDENCE_LABEL_THRESHOLDS.medium) return 'MEDIUM';
  return 'LOW';
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

// ── Undated topic-context penalty ─────────────────────────────────────────────
//
// §5 edge case: "Source has no publication date → Rejected for record context,
// allowed for topic context at reduced confidence." The record-context half is
// a hard rejection (discarded, same as no source at all — see scoreConfidence
// below); the topic-context half is a soft penalty. 0.75 is an initial value
// (rule 29): a quarter reduction is enough to visibly separate an undated
// topic fact from an otherwise-identical dated one in the confidence number,
// without being severe enough to push a source with strong credibility and
// relevance below the MEDIUM band on the date gap alone. Move this on
// evidence from the tuning harness below, same as CONFIDENCE_WEIGHTS.
export const UNDATED_TOPIC_CONFIDENCE_MULTIPLIER = 0.75;

// ── Scoring ────────────────────────────────────────────────────────────────────

/**
 * `kind` is not part of ConfidenceInput (types.ts) because it is not a
 * property of the confidence *inputs* — it is the context the score is being
 * computed FOR, and it changes how the same inputs are scored (§5's
 * record-vs-topic date rule above). Every other component of ConfidenceInput
 * is used exactly as named: `source` (rule 28's discard gate), `relevance`
 * (the model's own rating, weighted 0.3), and `specific` (whether the source
 * is a dated document or primary record, weighted 0.2).
 */
export function scoreConfidence(input: ConfidenceInput, kind: ContextKind): ConfidenceScore {
  // Rule 28: no resolvable source scores zero and is DISCARDED, not
  // suppressed. §2: "unsourced facts never reach the screen" — this is the
  // numeric expression of that rule, checked first and unconditionally.
  if (input.source === null) {
    return { confidence: 0, confidence_label: 'LOW', discarded: true };
  }

  // §5: an undated source is a hard rejection for record context — a record
  // fact about a named person with no date attached is exactly the
  // "unavoidably pointed" case §1 says carries an obligation the neutral kind
  // does not, and rule 14 already requires a specific date or document
  // reference for record context. Discarded, not merely low-scored, so it
  // cannot slip past a downstream confidence-threshold check by accident.
  const undated = !input.source.published || input.source.published.trim().length === 0;
  if (kind === 'record_context' && undated) {
    return { confidence: 0, confidence_label: 'LOW', discarded: true };
  }

  const credibility = sourceCredibility(input.source);
  const relevance = clamp01(input.relevance);
  const specificity = input.specific ? 1 : 0;

  let confidence =
    CONFIDENCE_WEIGHTS.source_credibility * credibility +
    CONFIDENCE_WEIGHTS.model_relevance * relevance +
    CONFIDENCE_WEIGHTS.source_specificity * specificity;

  // §5: "allowed for topic context at reduced confidence" — applied after the
  // weighted sum, not folded into `specific`, because an undated source can
  // still be highly credible and highly relevant; only the specificity
  // component and this multiplier reflect the missing date.
  if (kind === 'topic_context' && undated) {
    confidence *= UNDATED_TOPIC_CONFIDENCE_MULTIPLIER;
  }

  confidence = clamp01(confidence);
  return { confidence, confidence_label: labelFor(confidence), discarded: false };
}

// ── Tuning harness ────────────────────────────────────────────────────────────
//
// Rule 29 / acceptance 9: "Weights are initial values; tuning them against a
// fixture set is an acceptance criterion." Unlike the verdict panel's tuning
// harness (server/src/verdict/panel.ts), there is no single ground-truth
// confidence number a fact "should" score — credibility banding is a
// judgment call, not a checkable fact. So this harness does not grade
// correctness; it runs the real scoreConfidence() against a labelled fixture
// set (fixtures/context/source-quality.json) and reports the DISTRIBUTION —
// per category and overall — so a human tuning CONFIDENCE_WEIGHTS or the
// credibility/multiplier constants above can see, at a glance, whether
// primary documents cluster HIGH, vague attribution clusters LOW, and quality
// reporting lands in between, the way the PRD's fixture categories intend.

export interface ConfidenceFixtureEntry {
  id: string;
  /** Free-text grouping for the distribution report — e.g. "primary_document",
   *  "quality_reporting", "vague_attribution". Not read by scoreConfidence(). */
  category: string;
  kind: ContextKind;
  candidate: CandidateFact;
  relevance: number;
  specific: boolean;
}

export interface ConfidenceDistributionBucket {
  count: number;
  mean: number;
  min: number;
  max: number;
}

export interface ConfidenceTuningResultRow {
  id: string;
  category: string;
  kind: ContextKind;
  confidence: number;
  confidence_label: ConfidenceLabel;
  discarded: boolean;
}

export interface ConfidenceTuningReport {
  total: number;
  discarded: number;
  /** Distribution over every non-discarded entry. */
  overall: ConfidenceDistributionBucket;
  /** Distribution per fixture `category`, non-discarded entries only. */
  byCategory: Record<string, ConfidenceDistributionBucket>;
  /** Count of non-discarded entries per confidence label. */
  byLabel: Record<ConfidenceLabel, number>;
  results: ConfidenceTuningResultRow[];
}

function distributionOf(values: readonly number[]): ConfidenceDistributionBucket {
  if (values.length === 0) return { count: 0, mean: 0, min: 0, max: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    mean: sum / values.length,
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

export function runConfidenceTuningHarness(
  fixture: readonly ConfidenceFixtureEntry[],
): ConfidenceTuningReport {
  const results: ConfidenceTuningResultRow[] = [];
  const scoresByCategory = new Map<string, number[]>();
  const allScores: number[] = [];
  const byLabel: Record<ConfidenceLabel, number> = { HIGH: 0, MEDIUM: 0, LOW: 0 };
  let discarded = 0;

  for (const entry of fixture) {
    const input: ConfidenceInput = {
      source: entry.candidate.source,
      relevance: entry.relevance,
      specific: entry.specific,
    };
    const score = scoreConfidence(input, entry.kind);

    results.push({
      id: entry.id,
      category: entry.category,
      kind: entry.kind,
      confidence: score.confidence,
      confidence_label: score.confidence_label,
      discarded: score.discarded,
    });

    if (score.discarded) {
      discarded++;
      continue;
    }

    allScores.push(score.confidence);
    byLabel[score.confidence_label]++;
    const bucket = scoresByCategory.get(entry.category) ?? [];
    bucket.push(score.confidence);
    scoresByCategory.set(entry.category, bucket);
  }

  const byCategory: Record<string, ConfidenceDistributionBucket> = {};
  for (const [category, scores] of scoresByCategory) {
    byCategory[category] = distributionOf(scores);
  }

  return {
    total: fixture.length,
    discarded,
    overall: distributionOf(allScores),
    byCategory,
    byLabel,
    results,
  };
}
