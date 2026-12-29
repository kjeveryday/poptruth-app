// ── Known-claim matching — seams ──────────────────────────────────────────────
//
// Politicians repeat claims and professional fact-checkers have already rated many
// of them. A match gives the verdict track a fast, citable piece of evidence that is
// more trustworthy than a fresh model judgment.
//
// WHAT THIS MODULE DOES NOT DO: it never decides an on-air verdict. A `same` match is
// STRONG EVIDENCE for the three-lens panel and a "previously fact-checked by X" line
// on the card. It does not bypass the panel, and nothing here returns a Verdict that
// the policy engine could air on its own.
//
// Match quality is the whole risk. A fact-check of a similar-but-different claim, or
// of a different speaker's version, is worse than no match, so every disagreement
// between this module and the evidence resolves to "no match". Two gates, in order:
//   1. screen.ts — cheap lexical screening. Numbers, negation, direction words, named
//      entities and the claimant must agree.
//   2. judge.ts  — one structured Haiku call: same / related_not_same / different.
//      Only `same` counts.
//
// Non-goals: no caching of lookups (the verdict track's dedup index already stops the
// same claim being checked twice), no languages other than English, no ranking of
// publishers, no persistence (the session record owns durability).

import type { Verdict } from '../core/envelope.ts';

// ── Query ─────────────────────────────────────────────────────────────────────

export interface KnownClaimQuery {
  /** The claim as the verdict track extracted it. */
  claim: string;
  /** Display or full name of the speaker. Absent → the speaker cannot be confirmed. */
  speaker_name?: string | null;
  /** ISO date of the event. Drives the recency cutoff and the staleness flag. */
  event_date?: string;
}

// ── Classification ────────────────────────────────────────────────────────────

/**
 * The judge's fixed question: is the fact-checked claim the SAME ASSERTION as the
 * debate claim? Only `same` ever leaves this module.
 */
export const MATCH_CLASSES = ['same', 'related_not_same', 'different'] as const;
export type MatchClass = (typeof MATCH_CLASSES)[number];

/**
 * `confirmed` — the review's claimant names this speaker.
 * `unknown`   — the review lists no claimant (or no speaker was supplied), so the
 *               speaker could not be checked. NOT a mismatch: a mismatch is dropped.
 */
export type SpeakerMatch = 'confirmed' | 'unknown';

// ── Match ─────────────────────────────────────────────────────────────────────

export interface KnownClaimMatch {
  /** Always `same` — anything else is dropped before it gets here. Typed anyway so the
   *  shape says what it guarantees. */
  classification: 'same';
  /** The judge's one-sentence reason, kept so a human can audit why it matched. */
  evidence: string;

  // The review, as the publisher wrote it.
  publisher: string;
  publisher_site: string | null;
  url: string;
  title: string | null;
  /** ISO date as the API gave it; null when the API gave none. */
  review_date: string | null;
  /** Verbatim `textualRating`, for display: "PolitiFact rated this: Mostly False". */
  rating_text: string;
  /** Our mapping of the rating onto the five verdicts; null when not mappable confidently. */
  rating_verdict: Verdict | null;

  // The claim that was fact-checked.
  checked_claim_text: string;
  claimant: string | null;
  claim_date: string | null;

  speaker_match: SpeakerMatch;
  /** True when the review is older than the staleness age — a stale rating of a
   *  since-changed fact must be marked, not hidden. */
  stale: boolean;
  /** Days between review and event (or now). Null when the review has no usable date. */
  review_age_days: number | null;
  /** Dice overlap from the lexical screen, kept for tuning. */
  content_overlap: number;
}

// ── Matcher seam ──────────────────────────────────────────────────────────────

export interface KnownClaimMatcher {
  readonly name: string;
  /**
   * Zero or more matches, best first. NEVER throws and never exceeds the latency
   * ceiling: a failed or abandoned lookup is an empty array, reported through the
   * matcher's event sink. The verdict track must be able to `await` this in front of
   * retrieval without a try/catch and without slowing it.
   */
  match(query: KnownClaimQuery): Promise<KnownClaimMatch[]>;
}

// ── Lookup events (defects + audit) ───────────────────────────────────────────
//
// A sink rather than console output so the composition root decides where they go.
// `candidate` events record WHY each review was kept or dropped — that is the data
// the screening thresholds get tuned from.

export type CandidateDisposition =
  | 'blocked_source'
  | 'after_cutoff'
  | 'claimant_mismatch'
  | 'screened_out'
  | 'not_judged'
  | 'different'
  | 'related_not_same'
  | 'same';

export type FactCheckLookupEvent =
  | { kind: 'ceiling_exceeded'; ceiling_ms: number; claim: string }
  | { kind: 'search_error'; detail: string; claim: string }
  | { kind: 'judge_error'; detail: string; claim: string }
  | { kind: 'malformed_response'; detail: string; claim: string }
  | { kind: 'internal_error'; detail: string; claim: string }
  | {
      kind: 'candidate';
      claim: string;
      checked_claim_text: string;
      url: string;
      disposition: CandidateDisposition;
      /** Which screen check fired, when disposition is screened_out / claimant_mismatch. */
      reason?: string;
    };

export type FactCheckEventSink = (event: FactCheckLookupEvent) => void;

// ── Initial values ────────────────────────────────────────────────────────────
//
// All chosen without data. Tuning them against real lookups is an acceptance
// criterion for whoever wires this in, not a follow-up.

/** Hard latency ceiling for the WHOLE lookup (search + screen + judge). Abandoned after. */
export const LOOKUP_CEILING_MS = 1500;
/** Per-HTTP-attempt timeout inside the ceiling. A retry only starts if time remains. */
export const SEARCH_ATTEMPT_TIMEOUT_MS = 900;
/** Reviews older than this (relative to the event date, else now) are flagged stale. */
export const STALE_AFTER_DAYS = 730;
/** Minimum Dice overlap of content words for a pair to reach the judge. */
export const MIN_CONTENT_OVERLAP = 0.3;
/** Distinct fact-checked claims sent to the judge in one call. */
export const MAX_JUDGED_CLAIMS = 3;
/** Matches returned. */
export const MAX_MATCHES = 3;
/** A claim with fewer content words + numbers than this is too thin to match safely. */
export const MIN_CLAIM_SUBSTANCE = 3;
