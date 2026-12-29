// ── Context track — internal seams ────────────────────────────────────────────
//
// Answers "what should the audience know about this topic or person right now?"
//
// It runs on its own slow loop with NO dependency on any claim being detected or any
// verdict landing. Most of a debate is stretches where nothing check-worthy is said,
// and this is what fills them.
//
// Non-goals: it fact-checks nothing (that is the verdict track), it makes no
// rhetorical judgment, it never surfaces parametric model knowledge — every bubble
// carries provenance — and it produces no record context about people not on the
// roster.

import type { ConfidenceLabel, ContextKind, MediaTs, SourceRef } from '../core/envelope.ts';

// ── Topic detection ───────────────────────────────────────────────────────────

/** §4.1 rule 1 and §4.2 rule 6. Media time throughout. Initial values. */
export const TOPIC_DETECT_INTERVAL_S = 30;
export const TOPIC_LOOKBACK_S = 90;
export const MIN_BUBBLE_INTERVAL_S = 90;

export interface TopicReading {
  topic: string;
  /** Rule 2: a material difference, not a minor rewording of the same subject. */
  topic_changed: boolean;
  /** Roster ids only. An unresolvable pronoun yields no entity, never a guess. */
  entities: string[];
  /** Set only on a fallback reading: the detection call failed (why), and `topic` is the
   *  previous one held over. */
  failed?: string;
}

export interface TopicDetector {
  detect(transcript: string, currentTopic: string | null): Promise<TopicReading>;
}

// ── Screen occupancy ──────────────────────────────────────────────────────────

/** §4.3 rule 9. Quiet means no verdict or rhetoric finding aired in this window. */
export const QUIET_WINDOW_S = 20;

/**
 * §4.3 rule 8: derived from decision events on the bus. No new dependency on the
 * overlay.
 *
 * Rule 10: bubbles never compete with verdicts for attention. During a fast exchange
 * where the verdict track is producing steadily, this track stays silent — that is
 * correct behavior, not a fault.
 */
export interface OccupancyMonitor {
  noteAired(track: 'verdict' | 'rhetoric' | 'context', atMediaTs: MediaTs): void;
  isQuiet(atMediaTs: MediaTs): boolean;
}

// ── Candidate facts ───────────────────────────────────────────────────────────

export interface CandidateFact {
  headline: string;
  detail: string;
  source: SourceRef;
  /** The owner vetted this fact against its source before the event (a dossier fact,
   *  prep/). Everything else a candidate must pass still applies to it. */
  prevetted?: boolean;
}

/**
 * A vetted fact about one participant, as the dossier hands it over (prep/dossier.ts
 * PrevettedCandidate satisfies this structurally; the context track does not import prep).
 * `quote` is verbatim from `source` — it becomes the candidate's snippet, so the same
 * support check that guards live results guards these.
 */
export interface PrevettedFact {
  headline: string;
  detail: string;
  source: SourceRef;
  quote: string;
}

export interface PrevettedFactSource {
  factsFor(rosterId: string, topic: string): readonly PrevettedFact[];
}

export interface SelectionInput {
  topic: string;
  entities: string[];
  candidates: CandidateFact[];
  /** Facts already aired this session, so the model does not repeat one. */
  already_aired: string[];
}

export interface SelectionResult {
  /** Rule 18 / §7.2: `emit: false` is a common and correct answer. Silence is valid. */
  emit: boolean;
  kind?: ContextKind;
  subject_roster_id?: string | null;
  headline?: string;
  detail?: string;
  source_index?: number;
  /**
   * An exact excerpt of the chosen candidate's snippet that supports the copy. Required
   * of the model whenever the candidate HAS a snippet, and checked against it
   * (selection.ts, checkBubbleSupport) — the same verbatim-or-drop rule the rhetoric
   * track's span gate applies to its quotes.
   */
  evidence_quote?: string;
  relevance: number;
}

export interface BubbleSelector {
  select(input: SelectionInput): Promise<SelectionResult>;
}

// ── Confidence ────────────────────────────────────────────────────────────────

/** §4.8 rule 27. Initial weights; tuning against a fixture set is acceptance 9. */
export const CONFIDENCE_WEIGHTS = {
  source_credibility: 0.5,
  model_relevance: 0.3,
  /** Dated document or primary record. */
  source_specificity: 0.2,
} as const;

export interface ConfidenceInput {
  source: SourceRef | null;
  relevance: number;
  /** True when the source is a dated document or primary record. */
  specific: boolean;
}

export interface ConfidenceScore {
  confidence: number;
  confidence_label: ConfidenceLabel;
  /** Rule 28: no resolvable source scores zero and is DISCARDED, not suppressed. */
  discarded: boolean;
}

// ── Balance — record context only (§4.6) ──────────────────────────────────────

/** Rule 19-20. Rolling media-time window and the maximum permitted spread. */
export const BALANCE_WINDOW_S = 15 * 60;
export const BALANCE_MAX_DIFFERENCE = 2;

/**
 * Decision (see BALANCE.md "Whole-session cap"): §4.6 rule 20 satisfies its own
 * text — "the difference between any two participants must not exceed 2" — only
 * at the instant a bubble airs, over a trailing 15-minute window. Because early
 * entries roll out of that window before later ones arrive, a session can end
 * meaningfully skewed (proven by `fixtures/context/balance-stress.json`: cumulative
 * spread of 3 while the trailing-window spread never exceeds 2) while satisfying
 * rule 20 throughout. This constant closes that gap by applying rule 20's own
 * number to the whole-session cumulative count too, not just the trailing window.
 * It is an INITIAL VALUE, like every other tuned number in this project — see
 * BALANCE.md for the fixture evidence behind picking 2 specifically (the smallest
 * defensible choice, directly grounded in rule 20's own text) rather than a looser
 * number chosen without data.
 */
export const BALANCE_SESSION_MAX_DIFFERENCE = 2;

export type BalanceOutcome =
  | { allowed: true }
  | {
      allowed: false;
      /**
       * Distinguishes WHICH bound blocked the bubble — an operator or analyst
       * needs to know this, because the two have different meanings and
       * different fixes:
       *   - `window_at_cap`: the TRAILING 15-MINUTE window is skewed. Transient
       *     — it will rebalance on its own as older entries about the subject
       *     roll out of the window, with no action needed.
       *   - `session_at_cap`: the WHOLE-SESSION cumulative count is skewed.
       *     Permanent for this event — cumulative counts never decay (only
       *     `reattribute()` can reduce one), so this will not resolve itself
       *     before the session ends. The only ways out are a genuine surge of
       *     underrepresented-participant record context, or the operator
       *     accepting the imbalance.
       */
      reason: 'window_at_cap' | 'session_at_cap';
      subject_roster_id: string;
      spread: number;
    };

/**
 * Every record fact can be true, sourced and fair, and the aggregate can still be
 * slanted. Nobody reviewing bubbles one at a time would catch it — the bias lives in
 * the distribution, not in any single item.
 *
 * On a channel whose entire premise is impartiality that is the failure mode most
 * likely to do real damage, and it is cheap to prevent and cheap to measure. Hence a
 * first-class interface rather than a check buried in the selector.
 *
 * `topic_context` is exempt: it is about subjects, not people, and has nothing to
 * balance.
 *
 * A bubble airs only when BOTH the rolling window (rule 20 as written) AND the
 * whole-session cumulative cap (`BALANCE_SESSION_MAX_DIFFERENCE`, added to close the
 * gap the rolling window leaves — see BALANCE.md) allow it.
 */
export interface BalanceLedger {
  /** Rule 20 + the session cap: may this record bubble air right now? */
  check(subjectRosterId: string, atMediaTs: MediaTs): BalanceOutcome;
  /** Only aired bubbles count. Suppressed ones do not consume a participant's budget. */
  noteAired(subjectRosterId: string, atMediaTs: MediaTs): void;
  /** Rule 23: logged every session and surfaced in the recap. */
  ratio(atMediaTs: MediaTs): Record<string, number>;
  /** §4.9 rule 30: a reassignment recomputes counts. */
  reattribute(fromRosterId: string, toRosterId: string): void;
}

/**
 * Rule 21: when balance blocks a record bubble, prefer in order — record context about
 * an underrepresented participant, then topic context, then nothing.
 */
export type BalanceFallback = 'other_participant' | 'topic_context' | 'nothing';

// ── Repetition ────────────────────────────────────────────────────────────────

/**
 * §4.7 rule 26: near-duplicate detection reuses the session record's normalisation
 * from checkDuplicate rather than implementing a second scheme.
 */
export interface RepetitionIndex {
  seen(sessionId: string, factText: string): boolean;
  note(sessionId: string, factText: string, atMediaTs: MediaTs): void;
}

// ── Defects ───────────────────────────────────────────────────────────────────

export type ContextDefectKind =
  | 'schema_violation'
  | 'detection_error'
  | 'retrieval_error'
  | 'selection_error'
  | 'unsourced_bubble'
  /** The copy states something the source's snippet does not support. */
  | 'unsupported_bubble'
  | 'balance_suppressed'
  /** A topic or entity rested on a number or name the transcript was unsure of, and was not acted on. */
  | 'doubtful_input'
  /** The copy states a fact about the event itself (its moderators, format, "the second debate") from a search. */
  | 'event_fact_refused'
  /** The source is dated before the event it is described as, is undated, or does not name its subject. */
  | 'wrong_event_source';

export interface ContextDefect {
  kind: ContextDefectKind;
  detail: string;
  topic?: string;
}

export type ContextDefectSink = (defect: ContextDefect) => void;
