// ── Public log — projection types ─────────────────────────────────────────────
//
// The shapes the log page, the single-file export and the JSON export all share.
// The projection is a pure function of the event log (projection.ts) — the same
// contract as record/views.ts: a view is a cache, never a source of truth.
//
// Everything a browser renders is in these types. Nothing here is HTML: every
// string is data, and the pages render it with textContent only.

import type {
  ConfidenceLabel,
  DisplayableVerdict,
  PanelOutcome,
  PriorCheck,
  RhetoricTechnique,
  SpeakerRole,
  Verdict,
} from '../core/envelope.ts';

/** Who a projection is built for. `public` never carries operator-only detail. */
export type Audience = 'operator' | 'public';

export const LOG_SCHEMA_VERSION = 1 as const;

// ── Speakers ──────────────────────────────────────────────────────────────────

export interface LogSpeakerRef {
  /** Same grouping key as record/views.ts: roster id, else `label:<label>`; `unnamed[:<voice>]` when unnamed. */
  key: string;
  roster_id: string | null;
  label: string;
  off_roster: boolean;
  /**
   * The voice was known only by speaking order — no name cue, no producer — so no name is
   * shown (on air it had none either). `label` is "Unnamed" and `roster_id` null.
   */
  unnamed?: true;
  /** On an item: it aired with no name and was named afterwards, at this media time, by this (a cue, or `operator`). */
  named_later?: { at: number; by: string };
}

// ── Sources ───────────────────────────────────────────────────────────────────

export interface LogSource {
  url: string;
  title: string | null;
  publisher: string;
  published: string | null;
  bias_rating: string | null;
  /** Optional passage from the source. Added upstream as optional on SourceRef. */
  snippet: string | null;
  quote: string | null;
  /**
   * The figure to mark in `quote` (UTF-16 indices into the quote string), or null. Mechanical:
   * a number that appears in both the claim and the quote, from core/quote-highlight.ts. Null
   * when there is no quote, no claim to compare it with (context notes), or no shared number.
   */
  quote_highlight: { start: number; end: number } | null;
  /**
   * `quote` is the source's headline, not a passage of its text (a lens cited the title). Present
   * only when true. A provider-cut quote is shown trimmed to a word with an ellipsis; the record
   * keeps the verified quote exactly.
   */
  quote_is_title?: true;
}

// ── Items attached to utterances ──────────────────────────────────────────────

/**
 * `standing`   — aired and still stands.
 * `corrected`  — aired, then a `verdict.corrected` restated it; `verdict` is the
 *                corrected value and `original_verdict` what aired first.
 * `retracted`  — vetoed, cleared by a kill switch, or corrected to UNVERIFIABLE.
 *                Shown struck through, never silently removed.
 */
export type ItemStatus = 'standing' | 'corrected' | 'retracted';

export interface LogRetraction {
  how: 'veto' | 'kill' | 'correction';
  /** False when it was caught inside the pre-air hold: the audience never saw it. */
  aired: boolean;
  media_ts: number;
  /** Operator view only. */
  reason_code: string | null;
  /** Operator view only. */
  note: string | null;
  aired_duration_s: number | null;
}

export interface LogCorrection {
  from_verdict: Verdict;
  to_verdict: Verdict;
  explanation: string;
  sources: LogSource[];
  corrected_by: 'system' | 'producer';
  media_ts: number;
}

/**
 * The same assertion, extracted again from an overlapping window and not checked a second
 * time (`claim.unrated` with reason `duplicate`). Counted on the entry it repeats instead of
 * listed as an entry of its own. Absent when nothing repeated it.
 */
export interface LogSaidAgain {
  count: number;
  /** Media time of each repeat, ascending. */
  at: number[];
}

export interface LogVerdictItem {
  kind: 'verdict';
  /** The `verdict` event id. This is also the grading key. */
  id: string;
  /** The card number viewers saw ("#14") and can type in chat. Null when the verdict never
   *  aired. The same numbering as the overlay card (core/card-number.ts). */
  card_number: number | null;
  /** Media time at which it aired (decision time plus any pre-air hold). */
  aired_at: number;
  claim: string;
  /** 3-6 word name for the claim: the recorded one, else cut from the claim. */
  claim_label: string;
  /** The verdict as it stands. Null when withheld (never aired, public view). */
  verdict: DisplayableVerdict | null;
  /** What aired first, set only when `status` is `corrected`/`retracted` by correction. */
  original_verdict: Verdict | null;
  status: ItemStatus;
  /** Aired in the uncertainty band, with the provisional treatment. */
  provisional: boolean;
  explanation: string | null;
  confidence_label: ConfidenceLabel | null;
  /** Operator view only. */
  confidence: number | null;
  panel: { outcome: PanelOutcome; lens_verdicts: Record<string, Verdict> } | null;
  sources: LogSource[];
  speaker: LogSpeakerRef;
  source_utterance_ids: string[];
  correction: LogCorrection | null;
  retraction: LogRetraction | null;
  /** A professional fact-check of the same claim, shown as "Previously fact-checked by X". */
  prior_check: PriorCheck | null;
  /** The claim was extracted again later and not re-checked. Absent when it was not. */
  said_again?: LogSaidAgain;
}

export interface LogSpan {
  event_id: string;
  text: string;
  media_ts: number;
}

export interface LogRhetoricItem {
  kind: 'rhetoric';
  id: string;
  aired_at: number;
  technique: RhetoricTechnique;
  speaker: LogSpeakerRef;
  target: LogSpeakerRef | null;
  summary: string;
  status: Exclude<ItemStatus, 'corrected'>;
  provisional: boolean;
  confidence_label: ConfidenceLabel | null;
  /** The two verbatim spans of a span finding. Null for gish_gallop. */
  quoted_span: LogSpan | null;
  referent_span: LogSpan | null;
  retraction: LogRetraction | null;
}

export interface LogContextItem {
  kind: 'context';
  id: string;
  aired_at: number;
  context_kind: 'topic_context' | 'record_context';
  topic: string;
  headline: string;
  detail: string;
  source: LogSource;
  subject: LogSpeakerRef | null;
  status: Exclude<ItemStatus, 'corrected'>;
  provisional: boolean;
  retraction: LogRetraction | null;
}

/** Why a claim that was extracted did not receive a rating. */
export type UnratedReason = 'unverifiable' | 'low_confidence' | 'rating_off' | 'other';

export interface LogUnratedItem {
  kind: 'unrated';
  id: string;
  media_ts: number;
  claim: string;
  reason_code: UnratedReason;
  /** Reader-facing explanation. */
  reason: string;
  speaker: LogSpeakerRef | null;
  /** The claim was extracted again later and not re-checked. Absent when it was not. */
  said_again?: LogSaidAgain;
}

export type LogItem = LogVerdictItem | LogRhetoricItem | LogContextItem | LogUnratedItem;

// ── Transcript ────────────────────────────────────────────────────────────────

export interface LogUtterance {
  id: string;
  seq: number;
  text: string;
  media_ts_start: number;
  media_ts_end: number;
  /** The transcription failed the confidence gate: what was said may differ. */
  unreliable: boolean;
  low_confidence_spans: { start: number; end: number }[];
  /** Verdict ids that cite this utterance (a claim can span several sentences). */
  claim_ids: string[];
  items: LogItem[];
}

export interface LogTurn {
  /** Id of the turn's first utterance. */
  id: string;
  speaker: LogSpeakerRef;
  media_ts_start: number;
  media_ts_end: number;
  utterances: LogUtterance[];
}

// ── Summary ───────────────────────────────────────────────────────────────────

export interface LogSpeakerSummary {
  key: string;
  roster_id: string | null;
  label: string;
  off_roster: boolean;
  role: SpeakerRole | null;
  /**
   * Settled claims rated TRUE or SUBSTANTIALLY TRUE: exactly the overlay scoreboard's
   * `held_up` (record/views.ts tallyHeadline). A claim that aired provisional (marked, or a
   * split panel) is not in it, whatever its verdict.
   */
  held_up: number;
  /** Settled claims rated FALSE or MISLEADING. */
  did_not_hold_up: number;
  /** Aired but not settled: marked or split. In neither bucket above. */
  provisional: number;
  /** `held_up + did_not_hold_up`: the denominator of "N of M held up", as on the scoreboard. */
  settled: number;
  /** Standing rated claims: `settled + provisional`. NOT the denominator of "held up". */
  total: number;
  /** By verdict over every standing rated claim, settled and provisional alike. */
  counts: Record<DisplayableVerdict, number>;
}

/** A correction or retraction, for the corrections list. */
export interface LogCorrectionEntry {
  kind: 'correction' | 'retraction';
  media_ts: number;
  item_kind: 'verdict' | 'rhetoric' | 'context';
  target_id: string;
  claim: string;
  speaker_label: string | null;
  from_verdict: Verdict | null;
  to_verdict: Verdict | null;
  by: 'system' | 'producer';
  /** Verdict text is withheld when the audience never saw the original. */
  aired: boolean;
  explanation: string | null;
  sources: LogSource[];
}

export interface LogProjection {
  schema: typeof LOG_SCHEMA_VERSION;
  audience: Audience;
  session_id: string;
  title: string;
  /** Wall clock of media zero. Needed only to work out the delay. */
  started_at: string | null;
  duration_s: number | null;
  ended: boolean;
  roster: { id: string; name: string; full_name: string | null; role: SpeakerRole }[];
  blocklist_version: string | null;
  /** The source policy from `session.created`, without its domain lists. Null when not recorded. */
  source_policy: { mode: 'blocklist' | 'allowlist'; allowlist_version: string | null; allowlist_status: string | null } | null;
  /** Highest seq folded in. */
  through_seq: number;
  /** Media time up to which this projection reveals the event log, if cut. */
  revealed_to: number | null;
  turns: LogTurn[];
  summary: LogSpeakerSummary[];
  corrections: LogCorrectionEntry[];
  counts: {
    utterances: number;
    rated: number;
    retracted: number;
    unrated: number;
    rhetoric: number;
    context: number;
  };
}

// ── Grading (operator only, never part of the event log) ──────────────────────

/** null = not marked. */
export type Mark = boolean | null;

export interface GradeMarks {
  speaker_ok: Mark;
  verdict_ok: Mark;
  source_ok: Mark;
  note: string;
}

export interface GradeRow extends GradeMarks {
  session_id: string;
  claim_id: string;
  /** What the grader was looking at, so a later reassignment cannot rewrite it. */
  speaker_key: string;
  speaker_label: string;
  verdict: string;
  claim: string;
  graded_at: string;
  updated_at: string;
}

export interface MarkTally {
  yes: number;
  no: number;
  /** yes + no. */
  graded: number;
  /** yes / graded, or null when nothing is graded. */
  pct: number | null;
}

export interface AccuracyBlock {
  /** Rated claims graded on at least one mark. */
  claims_graded: number;
  speaker: MarkTally;
  verdict: MarkTally;
  source: MarkTally;
}

export interface AccuracySummary {
  session_id: string;
  /** Rated claims in the log, graded or not, for context on coverage. */
  claims_total: number;
  overall: AccuracyBlock;
  by_speaker: ({ key: string; label: string } & AccuracyBlock)[];
  /** Below this many graded verdicts a percentage is shown as a count only. */
  min_graded_for_percentage: number;
}
