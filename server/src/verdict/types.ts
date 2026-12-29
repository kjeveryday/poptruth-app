// ── Verdict track — internal seams ────────────────────────────────────────────
//
// Answers "is that true?". Two passes, one airing: a fast Haiku pass extracts
// candidate claims, then a three-lens Sonnet panel verifies each one. Only the
// panel result airs — the fast pass is an internal filter, not an output.
//
// The 45s broadcast delay is what makes that possible. The extension aired a
// pending card immediately and swapped it when the grounded verdict landed,
// because it had no delay to work with. We do. No pending cards, no verdicts
// changing on screen.

import type {
  ConfidenceLabel,
  MediaTs,
  PanelOutcome,
  SourceRef,
  Verdict,
} from '../core/envelope.ts';

// ── Rolling window ────────────────────────────────────────────────────────────
//
// Tuned values ported from service-worker-ex.js. Windowing stays in this track —
// the feed emits atomic utterances by design and each track windows on its own terms.

export const WINDOW_SIZE = 4;
export const WINDOW_KEEP = 15;

export interface WindowedUtterance {
  event_id: string;
  text: string;
  speaker_roster_id: string | null;
  speaker_label: string;
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
}

export interface ClaimWindow {
  /** Up to WINDOW_KEEP utterances: earlier CONTEXT first, then the NEW lines. */
  utterances: WindowedUtterance[];
  /**
   * Index in `utterances` of the first line that is NEW since the previous window; every
   * line before it was already evaluated in an earlier window and is context only (for
   * resolving references). Claims are extracted from new lines only, and a claim's source
   * lines must be among them. Before this existed each window re-presented the previous
   * ones' lines, so one assertion was extracted up to four times; dedup absorbed some of
   * it and the log recorded the rest as `duplicate`. Omitted: every line is new.
   */
  new_from?: number;
  /** The speaker holding the floor across most of the last WINDOW_SIZE lines. Context
   *  for the prompt and pronoun resolution only — NOT who said a claim. A claim's
   *  speaker is the speaker of its source utterances (attribution.ts). */
  dominant_roster_id: string | null;
  dominant_label: string;
  opponent_label: string | null;
  /** Roster ids whose role is moderator, when the roster is known (the track passes it).
   *  Absent: only the "Moderator" label heuristic is available. */
  moderator_roster_ids?: readonly string[];
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
}

// ── Fast pass ─────────────────────────────────────────────────────────────────

export interface CandidateClaim {
  claim: string;
  /** 3-6 word name for the claim, from the fast pass. Optional: a fake or an older
   *  caller may omit it, and the track falls back to cutting the claim itself
   *  (core/claim-label.ts). */
  claim_label?: string;
  /** Provisional. Never aired on its own — the panel decides what airs. */
  provisional_verdict: Verdict;
  /** Event ids the claim was drawn from. Empty when the fast pass could not trace
   *  the claim to any line — then `speaker_roster_id` is null. */
  source_utterance_ids: string[];
  /** The speaker of `source_utterance_ids` per attribution.ts's single rule; null
   *  when unattributed (untraceable, or the sources split evenly between voices). */
  speaker_roster_id: string | null;
  media_ts: MediaTs;
  /**
   * Set by the track (never the fast pass) when the claim is about something its speaker
   * said or promised before. Their own recorded words are then valid, primary evidence, and
   * the lenses are told so (independence.ts).
   */
  about_own_statement?: boolean;
}

export interface FastPass {
  /**
   * §6: returning no claims is normal and frequent. Returning malformed output is a
   * logged defect that emits nothing — never a silent empty array. This distinction
   * is exactly what parseArray() destroyed and why it is deleted.
   */
  extract(window: ClaimWindow): Promise<CandidateClaim[]>;
}

// ── Retrieval ─────────────────────────────────────────────────────────────────
//
// §3.8 rule 22: there is ONE retrieval implementation. The context track reuses it
// rather than building a second.

export interface RetrievalQuery {
  claim: string;
  /** Sources published more than a year after this are dropped. */
  event_date?: string;
}

export interface RetrievalResult {
  /** Top 4 organic after the blocklist, plus answerBox and knowledgeGraph. */
  sources: SourceRef[];
  /** True when retrieval found nothing. Panel still runs; confidence caps at 0.60. */
  empty: boolean;
  /**
   * Results the provider returned that were thrown away only because they are not on the
   * allowlist (allowlist mode only; absent otherwise). What the list is costing, per claim.
   */
  off_list_discarded?: number;
}

export interface Retriever {
  readonly name: string;
  retrieve(query: RetrievalQuery): Promise<RetrievalResult>;
}

/** Ported constants. Sources kept after filtering, and the publication cutoff. */
export const SOURCES_KEPT = 4;
export const SOURCE_CUTOFF_DAYS_AFTER_EVENT = 365;

// ── Panel ─────────────────────────────────────────────────────────────────────

export const PANEL_LENSES = ['refute', 'sourcing', 'framing'] as const;
export type PanelLens = (typeof PANEL_LENSES)[number];

/**
 * refute   — adversarial. Can the fast verdict be defeated with this evidence?
 * sourcing — checks the evidence, not the conclusion.
 * framing  — the gap between literally accurate and honest. This lens is the only
 *            reason MISLEADING survives as a verdict value.
 */
export interface LensResult {
  lens: PanelLens;
  verdict: Verdict;
  reasoning: string;
  errored: boolean;
  /**
   * The lens's citations that passed the quote gate, its first citation first, at most one per
   * source (panel.ts verifyLensCitations). Absent when none passed.
   */
  receipts?: LensReceipt[];
  /**
   * The part of the claim the lens says no excerpt establishes, although its verdict depends on
   * it (its `unsupported_part` field; see panel.ts, "Parts"). Absent when the lens named none.
   */
  unsupported_part?: string;
}

/**
 * A lens's cited evidence after the mechanical quote gate: `quote` is a verbatim
 * substring of the snippet of `sources[source_index]` (0-based). A quote that failed
 * the gate is discarded and never becomes a receipt.
 */
export interface LensReceipt {
  source_index: number;
  quote: string;
  /** The quote is a verbatim part of the source's TITLE, not its excerpt. Absent otherwise. */
  from_title?: true;
}

/**
 * A dropped claim has no panel outcome. §6 has two drop paths — no convergence, and
 * two lens errors — where none of `unanimous`/`split`/`overturned` is true.
 *
 * Previously this reported `'split'` as the closest fallback and relied on callers
 * checking `dropped` first. That is a trap: a caller reading `outcome` without
 * checking `dropped` sees a split that never happened, and `split` is the one
 * outcome the overlay is specified to render as visible disagreement (§3.4 rule 11).
 * Making the absence representable is cheaper than requiring call-order discipline.
 */
export type PanelOutcomeOrNone = PanelOutcome | 'none';

export interface PanelResult {
  outcome: PanelOutcomeOrNone;
  verdict: Verdict;
  explanation: string;
  lens_verdicts: Partial<Record<PanelLens, Verdict>>;
  confidence: number;
  confidence_label: ConfidenceLabel;
  /** True when the claim should be dropped rather than emitted. */
  dropped: boolean;
  drop_reason?: 'no_convergence' | 'unverifiable' | 'lens_errors';
  /**
   * Verified quotes from lenses that voted for the aired verdict, at most one per
   * source (first in lens priority order). Empty or absent means nothing the lenses
   * said is backed by source text, and the track will not air the verdict.
   */
  receipts?: LensReceipt[];
  /**
   * Set when a lens that voted for the aired verdict named a part of the claim no excerpt
   * establishes; `confidence` is then capped at PARTLY_SUPPORTED_CONFIDENCE_CAP. The claim's own
   * words when a lens copied them exactly (preferred), otherwise that lens's wording.
   */
  unsupported_part?: string;
}

/**
 * §3.4 rule 10. Initial values — tuning against fixtures is an acceptance criterion,
 * not a follow-up.
 *
 * Panel agreement is a far better confidence signal than model self-report, which is
 * weakly calibrated. Three independent judgments produce a number that means something.
 *
 * UNVALIDATED. These three numbers have never been checked against labelled outcomes: no
 * run has measured how often a unanimous verdict is right compared with a split one. What
 * changed on 2026-10-13 is WHICH votes count as agreement (panel.ts, AGREEMENT_CLASS), not
 * these values. Do not read 0.92 as a probability.
 */
export const PANEL_CONFIDENCE = {
  unanimous: 0.92,
  overturned: 0.85,
  split: 0.7,
} as const satisfies Record<PanelOutcome, number>;

/** §6: search returned nothing → run the panel on the fast verdict alone, cap here. */
export const NO_EVIDENCE_CONFIDENCE_CAP = 0.6;

/**
 * A lens that signed the aired verdict says part of the claim is unsupported (sixth run: a
 * two-part claim, one program plus "took on" an industry, aired SUBSTANTIALLY TRUE at 0.92 while
 * the panel's own explanation said nothing confirmed the second part). The verdict stands, as a
 * split's does, and with a split's confidence: under the verdict track's air threshold (0.75), so
 * it airs marked rather than at full confidence. Initial value, as unvalidated as PANEL_CONFIDENCE.
 */
export const PARTLY_SUPPORTED_CONFIDENCE_CAP = PANEL_CONFIDENCE.split;

export interface VerificationPanel {
  run(claim: CandidateClaim, sources: SourceRef[]): Promise<PanelResult>;
}

// ── Blocklist ─────────────────────────────────────────────────────────────────

export type BlocklistCategory =
  | 'user_generated'
  | 'party_or_campaign'
  | 'advocacy'
  | 'hyperpartisan_commentary'
  | 'state_controlled'
  | 'conspiracy_or_fabrication'
  | 'health_misinformation'
  | 'document_scraper'
  | 'seo_artifact'
  | 'reference_mirror'
  | 'cable_news_channel'
  | 'generated_reference';

export interface BlocklistEntry {
  domain: string;
  category: BlocklistCategory;
}

/**
 * The class rule for sources with a stake (docs/source-blocklist.md, "Class rule: interested
 * sources"), as published in the artifact's `interested_class` section. These are the
 * hostname patterns; the session adds participants' own sites and anything it declares.
 */
export interface InterestedClassRules {
  /** The criterion, in words, as written in the artifact. */
  readonly criterion: string;
  /** Offices a candidate site names: `<name>for<office>` / `<name>4<office>`. */
  readonly candidate_office_words: readonly string[];
  readonly candidate_joiners: readonly string[];
  /** A domain label that IS, or ends in, one of these marks a political action committee. */
  readonly committee_tokens: readonly string[];
  /** Letters/digits a label needs before a joiner or a committee token for the pattern to count. */
  readonly min_prefix_letters: number;
}

/** 1 primary or official record, 2 wire service or IFCN fact-checker, 3 news, 4 declared for this event. */
export type SourceTier = 1 | 2 | 3 | 4;

/**
 * Whether a source may be used at all. The blocklist always wins; `off_list` is only ever
 * produced when an allowlist is in force (verdict/allowlist.ts).
 */
export type Admission =
  | { admitted: true; tier?: SourceTier }
  | { admitted: false; reason: 'blocked' | 'off_list' };

export interface SourceBlocklist {
  /** Version in force, recorded so a past verdict can be judged against its policy. */
  readonly version: string;
  readonly entries: readonly BlocklistEntry[];
  /**
   * Present on a SourcePolicy. The whole admission rule in one call: blocklist first, then the
   * allowlist when there is one. A plain blocklist has no `admit`; callers fall back to
   * `blocks()` (see retrieval.ts admitUrl).
   */
  admit?(url: string): Admission;
  /** Present when an allowlist is in force: the domains to scope a provider's search to. */
  allowedDomains?(): string[];
  /** The allowlist version in force, or null/absent when there is none. */
  readonly allowlistVersion?: string | null;
  /** Absent in an artifact that predates the class rule (or a test double). */
  readonly interestedClass?: InterestedClassRules;
  blocks(url: string): boolean;
  categoryOf(url: string): BlocklistCategory | null;
}

// ── Defects ───────────────────────────────────────────────────────────────────

export type VerdictDefectKind =
  | 'schema_violation'
  | 'fast_pass_error'
  | 'lens_error'
  /** A model call ran past its time limit (llm/client.ts LlmTimeoutError). A stall, not a bad answer. */
  | 'llm_timeout'
  | 'retrieval_error'
  /** A lens cited a quote that is not a verbatim substring of the source it named. */
  | 'quote_unverified'
  /** A claim was dropped because its key number or name sits in a low-confidence transcript span. */
  | 'doubtful_transcript'
  /** The fast pass extracted a conditional future ("if X wins, Y will happen"): the prompt is not holding. */
  | 'conditional_claim';

export interface VerdictDefect {
  kind: VerdictDefectKind;
  detail: string;
  claim?: string;
}

export type VerdictDefectSink = (defect: VerdictDefect) => void;
