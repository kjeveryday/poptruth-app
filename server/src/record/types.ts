// ── Session record — internal seams ───────────────────────────────────────────
//
// Durable memory for a session. The record stores what happened; it never decides
// anything and it makes no model calls, ever.
//
// The raw event log IS the research export — there is no separate export format and
// no transformation step. That makes the event vocabulary a published interface
// rather than an internal detail (prds/session-record.md §3.1).

import type {
  ClaimUnratedReason,
  ConfidenceLabel,
  CorrectionAuthor,
  DecisionOutcome,
  Envelope,
  EventType,
  MediaTs,
  RosterEntry,
  SourceRef,
  Track,
  Verdict,
} from '../core/envelope.ts';

// ── Log store ─────────────────────────────────────────────────────────────────

export interface EventQuery {
  from_seq?: number;
  to_seq?: number;
  type?: EventType;
  from_media_ts?: MediaTs;
  to_media_ts?: MediaTs;
  limit?: number;
}

export interface SessionSummary {
  session_id: string;
  title: string;
  first_seq: number;
  last_seq: number;
  event_count: number;
  started_at: string | null;
  ended_at: string | null;
  /** True when events arrived for a session id the record never saw created. */
  orphaned: boolean;
  /** True when at least one record.gap_detected was emitted for this session. */
  has_gaps: boolean;
}

export interface SessionListQuery {
  from?: string;
  to?: string;
}

/**
 * Append-only. Nothing in the log is ever mutated or deleted — corrections are
 * appended as new events (4.3 rule 9), and retention is indefinite.
 */
export interface EventLogStore {
  /** Store verbatim. Do not normalize, reshape, or drop fields on write (4.1 rule 2). */
  append(event: Envelope): void;
  getEvents(sessionId: string, query?: EventQuery): Envelope[];
  listSessions(query?: SessionListQuery): SessionSummary[];
  /** Highest contiguous seq written for a session. Used to resume after a restart. */
  lastContiguousSeq(sessionId: string): number;
  close(): void;
}

// ── Views ─────────────────────────────────────────────────────────────────────
//
// Three derived views, each rebuildable from the log at any time.
// A view is a cache, never a source of truth (§3.3).

export interface ScoreboardTally {
  roster_id: string | null;
  /** Display name. Off-roster speakers accumulate under their label. */
  label: string;
  /** True for Unknown/Unattributed — voices not on the roster, shown separately
   *  from participants. A roster moderator never has a tally at all. */
  off_roster: boolean;
  /** Counts by verdict over EVERY aired, rated claim — settled and provisional
   *  alike. UNVERIFIABLE never appears — it never airs. For "did it hold up"
   *  use `held_up` / `did_not_hold_up`, which leave the provisional ones out. */
  counts: Record<Exclude<Verdict, 'UNVERIFIABLE'>, number>;
  /** Equal to `checked`. Kept under its original name for existing readers. */
  total: number;
  /** Claims that aired with a rating — the denominator a viewer needs to read
   *  anything else here. Compare it across speakers: one speaker checked far
   *  more often than another is a fact about the checking, not the speakers. */
  checked: number;
  /** Settled claims rated TRUE or SUBSTANTIALLY TRUE. */
  held_up: number;
  /** Settled claims rated FALSE or MISLEADING. */
  did_not_hold_up: number;
  /** Claims that aired but are not settled: aired in the uncertainty band
   *  (`aired_marked`) or with a split panel. Counted in `checked`, but in
   *  neither bucket above, whatever their verdict. A producer or system
   *  correction settles an item, so a corrected claim is never provisional.
   *  Settled claims are `held_up + did_not_hold_up`. */
  provisional: number;
  /** Check-worthy claims by this speaker that ended without a rating (no
   *  evidence, unverifiable, panel dropped), from `claim.unrated` events.
   *  Duplicates are not counted — a repeat is not a gap. Zero for logs that
   *  predate the event. */
  unrated: number;
  /** One entry per aired, rated claim still standing, in the order each first aired (the
   *  overlay draws a pip for each). Retracted claims are not here; a corrected claim is,
   *  with its corrected verdict. `event_id` is the `verdict` event, so a reader can
   *  look up the card number. */
  marks: ScoreboardMark[];
  /** Standing claims of this speaker's that a `verdict.corrected` restated. */
  corrections: number;
  /** Claims of this speaker's that aired (the audience saw them) and were then pulled by
   *  the producer: a `producer.vetoed` with `aired_duration_s` above zero. */
  retractions: number;
}

export interface ScoreboardMark {
  event_id: string;
  verdict: Exclude<Verdict, 'UNVERIFIABLE'>;
  /** `provisional` = the uncertainty band or a split panel; in neither held-up bucket. */
  state: 'held' | 'miss' | 'provisional';
  split: boolean;
}

export interface ScoreboardState {
  session_id: string;
  tallies: ScoreboardTally[];
  /** Rebuilt on every correction affecting attribution (4.4 rule 16). */
  rebuilt_at_seq: number;
}

/**
 * Makes a `verdict.corrected` event visible on a recap verdict rather than
 * letting it silently swap the value (docs/event-vocabulary.md
 * `verdict.corrected`: "the audience is told which [system/producer],
 * because they are different claims about how much to trust what follows").
 * `verdict` / `explanation` / `sources` on the enclosing `RecapVerdict` are
 * already the corrected values by the time this is attached — this carries
 * only what those fields overwrote, so a reader can see the reversal
 * happened at all.
 */
export interface RecapCorrection {
  /** What aired originally, before the correction. */
  from_verdict: Verdict;
  corrected_by: CorrectionAuthor;
  /** Set when `corrected_by` is `producer`. */
  operator_id: string | null;
  corrected_at_media_ts: MediaTs;
}

export interface RecapVerdict {
  event_id: string;
  claim: string;
  /** The verdict as it stands. Follows `verdict.corrected` when present —
   *  same principle as the scoreboard (4.4 rule 15): the record reflects
   *  what stands, not what briefly aired. */
  verdict: Verdict;
  explanation: string;
  sources: SourceRef[];
  media_ts: MediaTs;
  confidence: number;
  confidence_label: ConfidenceLabel;
  /** True when it aired in the uncertainty band. */
  marked: boolean;
  /** Non-null when a `verdict.corrected` event applies to this verdict (the
   *  last one, if there were several). Null for the common case. */
  correction: RecapCorrection | null;
}

export interface RecapSpeakerSection {
  roster_id: string | null;
  label: string;
  verdicts: RecapVerdict[];
  counts: Record<Exclude<Verdict, 'UNVERIFIABLE'>, number>;
}

export interface RecapRhetoricFinding {
  event_id: string;
  technique: string;
  speaker_roster_id: string | null;
  summary: string;
  media_ts: MediaTs;
}

/**
 * A check-worthy claim that was extracted and never rated, from a
 * `claim.unrated` event (docs/event-vocabulary.md). "Claim X by speaker Y was not
 * rated because Z." Empty for a log from before that event existed — which means
 * "not recorded", not "none happened".
 */
export interface RecapUnrated {
  event_id: string;
  claim: string;
  /** Final attribution, with `speaker.reassigned` replayed — same rule as the
   *  scoreboard. Null when the claim is unattributed. */
  speaker_roster_id: string | null;
  speaker_label: string;
  source_utterance_ids: string[];
  reason: ClaimUnratedReason;
  media_ts: MediaTs;
}

export interface RecapProjection {
  session_id: string;
  title: string;
  started_at: string | null;
  ended_at: string | null;
  duration_s: number | null;
  participants: RosterEntry[];
  /** Aired verdicts grouped by speaker. Suppressed/vetoed/killed are excluded.
   *  A verdict that was corrected after airing still appears — with the
   *  corrected value — since a correction is itself an affirmative,
   *  on-air restatement, not a retraction (docs/event-vocabulary.md
   *  `verdict.corrected`). */
  by_speaker: RecapSpeakerSection[];
  /** Aired rhetoric findings. Context bubbles are excluded — they are background
   *  facts, not claims about anyone (4.6 rule 25). */
  rhetoric: RecapRhetoricFinding[];
  /** Extracted, check-worthy claims that ended without a rating, in media-time
   *  order. Shown beside the rated ones so a recap cannot imply that everything
   *  said was checked, or that only claims the pipeline could settle were said. */
  unrated: RecapUnrated[];
  totals: {
    aired: number;
    aired_marked: number;
    suppressed: number;
    vetoed: number;
    killed: number;
  };
}

// ── Dedup index ───────────────────────────────────────────────────────────────

/** Ported from service-worker-ex.js. Window is unchanged by the 2026 revisit below. */
export const CLAIM_DEDUP_MS = 200_000;

/**
 * The ORIGINAL ported threshold (service-worker-ex.js's isDuplicate(), 0.35 against
 * an asymmetric max()-denominator ratio). Kept only for `legacyIsDuplicate()` — the
 * faithful port retained in dedup.ts purely so the before/after comparison in
 * dedup-eval.ts is honest and reproducible. Nothing on the live path uses this
 * constant anymore; see DEDUP_JACCARD_THRESHOLD.
 */
export const DEDUP_OVERLAP_RATIO = 0.35;

/**
 * CLAUDE.md lists the 0.35 overlap ratio as a "starting point ... being revisited
 * for the broadcast context." This is that revisit: dedup.ts's current algorithm
 * replaces the asymmetric ratio with a symmetric Dice coefficient over boilerplate-
 * stripped content words + figures, plus a discriminator-conflict veto. 0.5 is the
 * threshold chosen after measuring precision/recall against
 * fixtures/record/claim-pairs.json (60+ pairs) — see server/src/record/DEDUP-TUNING.md
 * for the sweep and the false-positive/false-negative numbers that justify it.
 */
export const DEDUP_JACCARD_THRESHOLD = 0.5;

/**
 * When two claims share no figure but their non-figure content is otherwise nearly
 * identical (Dice >= this threshold), that is treated as "same topic, different
 * number" and vetoes an otherwise-matching pair — see DEDUP-TUNING.md. Distinct from
 * DEDUP_JACCARD_THRESHOLD: this one only gates the figure-conflict veto, not the
 * overall match decision.
 */
export const FIGURE_CONFLICT_CONTENT_THRESHOLD = 0.6;

export type DuplicateReason = 'exact_key' | 'word_overlap' | 'shared_figure';

export interface DuplicateMatch {
  duplicate: boolean;
  reason?: DuplicateReason;
  /** The claim already in the index that this one matched. */
  matched_claim?: string;
  matched_event_id?: string;
  matched_media_ts?: MediaTs;
  overlap_ratio?: number;
}

export interface DedupIndex {
  /**
   * §4.5 rule 19, ported from isDuplicate(): exact normalized key match, word overlap
   * at or above 0.35, or a matching currency figure.
   *
   * Windowed to the last 200 seconds of MEDIA time, not wall clock — the extension
   * used Date.now(), which is wrong for a delayed broadcast and for re-runs.
   */
  check(sessionId: string, claimText: string, atMediaTs: MediaTs): DuplicateMatch;
  /** Suppressed claims are indexed too — they were evaluated, and re-evaluating them
   *  minutes later wastes tokens for the same outcome (4.5 rule 22). */
  record(sessionId: string, eventId: string, claimText: string, atMediaTs: MediaTs): void;
  rebuild(sessionId: string, events: Envelope[]): void;
}

// ── Decisions ─────────────────────────────────────────────────────────────────

export interface DecisionSummary {
  target_id: string;
  track: Track;
  outcome: DecisionOutcome;
  confidence: number;
  decided_at_media_ts: MediaTs;
}

// ── Record facade ─────────────────────────────────────────────────────────────

export interface SessionRecordApi {
  getEvents(sessionId: string, query?: EventQuery): Envelope[];
  getRecap(sessionId: string): RecapProjection;
  getScoreboard(sessionId: string): ScoreboardState;
  checkDuplicate(sessionId: string, claimText: string, atMediaTs: MediaTs): DuplicateMatch;
  rebuildViews(sessionId: string): void;
  listSessions(query?: SessionListQuery): SessionSummary[];
}

// ── Alerts ────────────────────────────────────────────────────────────────────

export type RecordAlertKind =
  | 'gap_detected'
  | 'duplicate_seq'
  | 'write_failed'
  | 'orphaned_session'
  | 'dangling_correction';

export interface RecordAlert {
  kind: RecordAlertKind;
  session_id: string;
  detail: string;
}

export type RecordAlertSink = (alert: RecordAlert) => void;
