// ── Rhetoric track — internal seams ───────────────────────────────────────────
//
// Answers "is that an honest argument?", independently of whether the underlying
// claim is true.
//
// This is the highest-risk output in the system. A wrong FALSE verdict is an
// embarrassing factual error; a wrong STRAW MAN is a broadcast accusation about how
// someone is arguing. Hence: three techniques only, hard evidence requirements,
// adversarial verification, and the highest air threshold of any track (0.85).
//
// IT DETECTS PATTERNS, NOT INTENT. A finding says "this characterisation does not
// match what was actually said" — checkable. It never says "this person is arguing
// dishonestly" — mind-reading. That is a display constraint as well as a
// philosophical one; see §4.7 and DISPLAY_LANGUAGE_RULE below.

import type { ConfidenceLabel, LowConfidenceSpan, MediaTs, RhetoricTechnique } from '../core/envelope.ts';

// ── Transcript memory ─────────────────────────────────────────────────────────

export interface TranscriptEntry {
  event_id: string;
  media_ts: MediaTs;
  speaker_roster_id: string | null;
  speaker_label: string;
  text: string;
  /**
   * The diarization id the utterance arrived under. `speaker.reassigned` is keyed by
   * it, and a swap (A→B then B→A) is only unambiguous that way: matching on roster id
   * would send the second half of a swap back over the first half's work. Optional so
   * a hand-built entry still works; one without it falls back to roster-id matching.
   */
  diarization_id?: number;
  /**
   * The spans of `text` the ASR was unsure of, as the utterance carried them. Only read by the
   * span gate (spans.ts), never rendered into a prompt. Absent when there were none.
   */
  low_confidence_spans?: readonly LowConfidenceSpan[];
}

/**
 * §4.1: the full session transcript, never windowed, summarised, or truncated. It is
 * an append-only prefix, which is exactly the shape prompt caching wants.
 */
export interface TranscriptMemory {
  readonly entries: readonly TranscriptEntry[];
  /** Suppressed utterances are excluded — a finding built on a mis-transcribed span
   *  is a finding about words nobody said (§3.1). */
  append(entry: TranscriptEntry): void;
  /** The span-verification gate reads through this. */
  textOf(eventId: string): string | null;
  reattribute(fromRosterId: string | null, toRosterId: string | null): void;
}

// ── Trigger ───────────────────────────────────────────────────────────────────

/** §4.2. All initial values. */
export const TURN_MAX_SECONDS = 120;
export const TURN_MIN_WORDS = 10;

// ── Evaluation scheduling ─────────────────────────────────────────────────────
//
// Not in the PRD, which let every qualifying turn launch its own full-transcript Sonnet
// call with no bound — and diarization flicker (A, B, A, B on a noisy channel) turns one
// stretch of speech into many qualifying "turns". Initial values; the first real
// session should be used to tune all three.

/** At most this many detector evaluations run at once. Not configurable above 1 by design:
 *  two evaluations over the same transcript double the spend for no extra information. */
export const EVAL_MAX_IN_FLIGHT = 1;
/** Minimum media seconds between the STARTS of two evaluations (outside shutdown). A
 *  turn that arrives sooner waits in the queue and is evaluated — never dropped. */
export const EVAL_MIN_INTERVAL_S = 20;
/** Queued turns are evaluated together, up to this many words (always at least one
 *  turn, however long); the rest wait for the next slot. */
export const EVAL_MAX_BATCH_WORDS = 600;
/** Informational defect once this many turns are waiting — evaluations are not keeping up. */
export const EVAL_BACKLOG_WARN_TURNS = 8;

/** Label of a TriggeredTurn that merges turns by more than one speaker. */
export const MULTIPLE_SPEAKERS_LABEL = 'multiple speakers';

export interface TriggeredTurn {
  entries: TranscriptEntry[];
  speaker_roster_id: string | null;
  speaker_label: string;
  word_count: number;
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
  /** `session_end`: the turn still open when the track was stopped. */
  reason: 'turn_changed' | 'max_duration' | 'session_end';
}

// ── Lenses ────────────────────────────────────────────────────────────────────

export const RHETORIC_LENSES = ['detector', 'steelman', 'receipts'] as const;
export type RhetoricLens = (typeof RHETORIC_LENSES)[number];

/** The detector may only produce these two. gish_gallop is computed, never detected. */
export type DetectableTechnique = Exclude<RhetoricTechnique, 'gish_gallop'>;

export interface CandidateFinding {
  technique: DetectableTechnique;
  target_roster_id: string | null;
  summary: string;
  quoted_event_id: string;
  quoted_text: string;
  referent_event_id: string;
  referent_text: string;
  self_confidence: ConfidenceLabel;
}

export interface SteelmanResult {
  refuted: boolean;
  charitable_reading: string;
  reasoning: string;
  errored: boolean;
}

export interface ReceiptsResult {
  spans_support_claim: boolean;
  reasoning: string;
  errored: boolean;
}

// ── Span verification — a hard gate, not a vote ───────────────────────────────

export type SpanFailure =
  | 'quoted_not_verbatim'
  | 'referent_not_verbatim'
  | 'quoted_event_missing'
  | 'referent_event_missing'
  | 'referent_suppressed'
  | 'referent_predates_session'
  | 'self_targeted'
  | 'target_not_in_session'
  | 'technique_out_of_scope'
  /** The quoted utterance is not one of the turn under evaluation. The finding is
   *  attributed to whoever said it, so it has to be a line this evaluation was about. */
  | 'quoted_not_in_turn'
  /** The quoted utterance's speaker is a moderator or unbound — nobody to attribute to. */
  | 'quoted_speaker_ineligible'
  /**
   * The quoted or the referent words include a number or a name the ASR was unsure of
   * (feed/confidence/doubt.ts: `numeral`, `proper_noun`). A straw man is a comparison of two
   * pieces of wording; if either may not be what was said, the accusation may be about words
   * nobody spoke. DROPPED, not suppressed: like every gate failure it never reaches the bus,
   * so no threshold the operator sets can let it air.
   */
  | 'rests_on_doubt';

export interface SpanVerification {
  verified: boolean;
  failure?: SpanFailure;
}

/**
 * §4.4 rules 10-12. Both spans must be verbatim substrings of the events they
 * reference. A finding whose spans do not verify is DISCARDED OUTRIGHT, regardless of
 * lens votes — it is not scored low, it is dropped.
 *
 * This is the one part of the pipeline with an objective, cheap, mechanical truth
 * check available. Using it as a gate rather than as one vote among three makes the
 * most catastrophic failure mode — airing an accusation supported by a fabricated
 * quote — structurally impossible.
 */
export interface SpanVerifier {
  verify(finding: CandidateFinding, memory: TranscriptMemory, context?: SpanVerificationContext): SpanVerification;
}

/**
 * What the caller knows about the evaluation that the transcript alone cannot say.
 * Optional so the gate still works on a bare (finding, memory) pair; the lens
 * pipeline always supplies it.
 */
export interface SpanVerificationContext {
  /** Event ids of the utterances in the turn under evaluation. */
  turnEventIds?: ReadonlySet<string>;
  /** False for a speaker a technique must not be attributed to. */
  isEligibleSpeaker?: (rosterId: string | null) => boolean;
}

// ── Confidence ────────────────────────────────────────────────────────────────

/**
 * §4.5 rule 14. Initial values; tuning against the eval set is an acceptance criterion.
 *
 * There is deliberately NO `steelman_errored` row. PRD §4.5 scores that case 0.70, which
 * is above the 0.60 suppress threshold and so would air (marked provisional) with the
 * track's only adversarial check missing. A finding whose steelman could not run fails
 * closed instead: lenses.ts drops it and reports a `lens_error` defect. That is also
 * independent of the operator-tunable thresholds, which a score could never be.
 */
export const RHETORIC_CONFIDENCE = {
  /** Detector yes, steelman fails to refute, receipts pass. */
  survives_steelman: 0.9,
  /** Detector yes, steelman refutes, receipts pass. Below the suppress threshold. */
  refuted_by_steelman: 0.55,
} as const;

export function labelForConfidence(score: number): ConfidenceLabel {
  if (score >= 0.8) return 'HIGH';
  if (score >= 0.55) return 'MEDIUM';
  return 'LOW';
}

// ── Gish gallop meter ─────────────────────────────────────────────────────────
//
// §4.6: computed continuously from verdict track output. NO MODEL CALL.

export const GISH_WINDOW_S = 180;
export const GISH_CLAIMS_PER_MINUTE = 3.0;
export const GISH_UNSUPPORTED_RATIO = 0.5;
export const GISH_SUPPRESS_S = 300;
export const GISH_MIN_CLAIMS = 3;
export const GISH_MAX_CONFIDENCE = 0.95;
/**
 * Confidence at exactly the firing thresholds (zero margin). Deliberately BELOW the
 * rhetoric suppress threshold (producer/types.ts, 0.60): a speaker who has only just
 * crossed both lines is the weakest possible reading of "a pattern", and it should not
 * air. Before this it was 0.60 — equal to the suppress threshold — so every reading
 * that fired aired, marked provisional, however thin the margin. Initial value; a test
 * keeps it under the policy default.
 */
export const GISH_CONFIDENCE_FLOOR = 0.55;
/**
 * The lowest confidence at which the meter reports a reading as firing. Mirrors the
 * rhetoric suppress threshold (0.60) so the meter never spends its 300s suppression
 * window (rule 21) on a reading the policy engine would only suppress. A copy rather
 * than an import because this track does not depend on producer/; a test fails if the
 * two drift.
 */
export const GISH_MIN_EMIT_CONFIDENCE = 0.6;

export interface GishSample {
  /** The `verdict` event this sample came from. Lets a later veto or correction find it. */
  id?: string;
  speaker_roster_id: string | null;
  media_ts: MediaTs;
  /** True when the verdict was FALSE or MISLEADING. */
  unsupported: boolean;
}

export interface GishReading {
  speaker_roster_id: string | null;
  claims_per_minute: number;
  unsupported_ratio: number;
  window_s: number;
  confidence: number;
  /** True only when BOTH thresholds are exceeded (rule 20). Rate alone is an
   *  energetic speaker, not a gish gallop. */
  fires: boolean;
}

export interface GishGallopMeter {
  record(sample: GishSample): void;
  /** Removes a sample (the verdict was vetoed or killed after it counted). */
  forget(id: string): void;
  /** Re-labels a sample (the verdict was corrected after it counted). */
  amend(id: string, unsupported: boolean): void;
  evaluate(rosterId: string | null, atMediaTs: MediaTs): GishReading | null;
  /** Claims and unsupported claims counted for a speaker in the window ending at `atMediaTs`.
   *  Pure: reads, never fires or suppresses. */
  windowCounts(rosterId: string | null, atMediaTs: MediaTs): { claims: number; unsupported: number };
}

// ── Display language ──────────────────────────────────────────────────────────

/**
 * §4.7 rules 23-25. Findings are phrased as observations about the mismatch, never as
 * conclusions about the speaker. The technique name may appear as a label; the body
 * text must describe what happened, with both quotes shown, so the audience judges.
 *
 *   Do    "Characterised as a total ban — what was said was restrictions above a threshold"
 *   Don't "Straw-manned their opponent"
 *
 * A rhetoric finding without visible receipts must never air.
 */
export const DISPLAY_LANGUAGE_RULE =
  'Describe the mismatch, never the speaker. Show both spans or do not air.' as const;

// ── Defects ───────────────────────────────────────────────────────────────────

export type RhetoricDefectKind =
  | 'span_verification_failed'
  | 'technique_out_of_scope'
  | 'schema_violation'
  | 'lens_error'
  | 'cache_miss'
  /** Reported by trigger.ts: a turn boundary that disagrees with its bookkeeping,
   *  or a turn handler that threw. */
  | 'trigger_mismatch'
  /** §4.8 rule 27: the technique's target was reassigned after emission. */
  | 'finding_retracted'
  /** A reassignment landed while a turn was being evaluated and touched what its
   *  finding rests on — the finding was dropped rather than aired on stale attribution. */
  | 'stale_attribution'
  /** Evaluations are queueing faster than they run. Informational. */
  | 'evaluation_backlog';

export interface RhetoricDefect {
  kind: RhetoricDefectKind;
  detail: string;
  /** Span failures are logged as defects — a model hallucinating quotes is a signal
   *  the prompt needs work, not routine noise to absorb (§4.4 rule 12). */
  finding_summary?: string;
}

export type RhetoricDefectSink = (defect: RhetoricDefect) => void;
