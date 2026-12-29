// ── Event envelope ────────────────────────────────────────────────────────────
//
// The contract every component shares. Settled by prds/live-event-feed.md §3.1 and
// documented for the research export in docs/event-vocabulary.md.
//
// If you change anything in this file, change docs/event-vocabulary.md in the same
// commit. That document is the export's only documentation.

export const ENVELOPE_VERSION = 1 as const;

/** Wall clock at emission. For latency measurement only — never for display or ordering. */
export type IsoTimestamp = string;

/** Seconds since session media start. Every user-visible timestamp uses this. */
export type MediaTs = number;

export interface Envelope<T extends EventType = EventType> {
  readonly v: typeof ENVELOPE_VERSION;
  readonly id: string;
  readonly session_id: string;
  readonly type: T;
  /** Monotonic per session from 1. Gapless — a gap is a defect. */
  readonly seq: number;
  readonly emitted_at: IsoTimestamp;
  readonly media_ts: MediaTs;
  readonly payload: PayloadFor<T>;
}

// ── Shared vocabulary ─────────────────────────────────────────────────────────

/** CLAUDE.md: the only permitted verdict values. */
export const VERDICTS = [
  'TRUE',
  'SUBSTANTIALLY TRUE',
  'FALSE',
  'MISLEADING',
  'UNVERIFIABLE',
] as const;
export type Verdict = (typeof VERDICTS)[number];

/** UNVERIFIABLE is filtered before display and must never reach the overlay. */
export const DISPLAYABLE_VERDICTS = [
  'TRUE',
  'SUBSTANTIALLY TRUE',
  'FALSE',
  'MISLEADING',
] as const satisfies readonly Verdict[];
export type DisplayableVerdict = (typeof DISPLAYABLE_VERDICTS)[number];

export function isDisplayable(v: Verdict): v is DisplayableVerdict {
  return v !== 'UNVERIFIABLE';
}

export const PANEL_OUTCOMES = ['unanimous', 'split', 'overturned'] as const;
export type PanelOutcome = (typeof PANEL_OUTCOMES)[number];

export const CONFIDENCE_LABELS = ['HIGH', 'MEDIUM', 'LOW'] as const;
export type ConfidenceLabel = (typeof CONFIDENCE_LABELS)[number];

export const RHETORIC_TECHNIQUES = ['straw_man', 'whataboutism', 'gish_gallop'] as const;
export type RhetoricTechnique = (typeof RHETORIC_TECHNIQUES)[number];

export const TRACKS = ['verdict', 'rhetoric', 'context'] as const;
export type Track = (typeof TRACKS)[number];

// ── Roster ────────────────────────────────────────────────────────────────────

export type SpeakerRole = 'participant' | 'moderator';
export type BindingProvenance = 'auto' | 'operator' | 'unbound';

/**
 * What a voice's name rested on when a line was attributed, strongest first. `order` is the
 * fallback (first voice heard takes the next free roster entry, or a swap left it there) and
 * is a guess until something in the transcript agrees with it; `none` is a voice with no
 * roster entry. The three in between are name cues (feed/speakers/cues.ts).
 */
export type BindingBasis =
  | 'operator'
  | 'self_introduction'
  | 'roster_introduction'
  | 'moderator_address'
  | 'order'
  | 'none';

export interface RosterEntry {
  id: string;
  name: string;
  full_name?: string;
  role: SpeakerRole;
  /** null until a diarization id binds to this entry. */
  bound_diarization_id: number | null;
}

export interface SpeakerAttribution {
  diarization_id: number;
  /** null when the voice is not bound to a roster entry. */
  roster_id: string | null;
  /** Display name. "Moderator" or "Unknown" for off-roster voices. */
  label: string;
  binding: BindingProvenance;
  /** What the name rested on at that moment. Absent in records from before it existed. */
  basis?: BindingBasis;
}

// ── Sources ───────────────────────────────────────────────────────────────────

export interface SourceRef {
  url: string;
  title?: string;
  publisher: string;
  published?: string;
  /** Retained for stored records and the context track. No longer set by the verdict track (no real rating data source). */
  bias_rating?: string;
  /**
   * The excerpt of the source that was shown to the panel lenses: the evidence text
   * itself, so a stored verdict can be re-audited. A search-result snippet, never a
   * fetched page. Capped by the retriever. The context track also writes bubble copy
   * from this, and refuses copy it does not support.
   */
  snippet?: string;
  /**
   * Verified receipt: a verbatim quote from `snippet` that a panel lens cited in
   * support of the aired verdict. Present only when the quote passed the mechanical
   * substring gate; absent on sources no lens leaned on.
   */
  quote?: string;
  /**
   * `quote` is the source's TITLE (a headline that itself carries the finding, such as a
   * fact-check's), not body text. Present only when true, and only with `quote`. A card can
   * then show it as a headline rather than as a passage.
   */
  quote_is_title?: true;
  /**
   * The source's TITLE reports the claimant asserting the claim ("<Name> says ..."), so the
   * title may not be quoted as a receipt even though the excerpt might be. Set by the verdict
   * track's source screen; absent otherwise.
   */
  title_self_reported?: true;
  /**
   * The source's TITLE reports the claimant's assertion AS false, misleading, exaggerated or
   * disputed ("<Name> falsely claims ..."): the publisher's finding about the claim, not the
   * claimant's word, so it stays quotable. Never set with `title_self_reported`. Set by the
   * verdict track's source screen; absent otherwise.
   */
  title_disputes_claimant?: true;
  /**
   * The excerpt only reports the claimant asserting the claim, or was published by the
   * claimant: it shows WHAT was claimed and cannot verify it, so no receipt may rest on
   * it (verdict/independence.ts). Set by the verdict track's source screen; absent
   * otherwise. The source is kept, not deleted, so the card and the log can still show it.
   */
  self_reported?: boolean;
  /**
   * The publisher has a stake in the race being covered (a campaign, party committee, PAC
   * or advocacy organisation that endorses or fundraises in electoral politics, or a
   * participant's own site), by the class rule in docs/source-blocklist.md or because the
   * session declared it. Never the sole basis of a receipt. Absent otherwise.
   */
  interested?: boolean;
  /**
   * Allowlist mode only: which tier approved this source. 1 primary or official record,
   * 2 wire service or IFCN-signatory fact-checker, 3 news organisation, 4 declared by the
   * operator for this event. Absent in blocklist mode.
   */
  tier?: 1 | 2 | 3 | 4;
}

// ── Payloads ──────────────────────────────────────────────────────────────────

export type SourceType = 'file' | 'rtmp' | 'url' | 'stdin';
export type SessionEndReason = 'operator_stop' | 'media_ended' | 'source_lost';

export interface SessionCreatedPayload {
  title: string;
  source_type: SourceType;
  language: 'en';
  roster: RosterEntry[];
  /**
   * The source-blocklist version in force for this session.
   *
   * docs/source-blocklist.md's amendment process states that a past verdict must be
   * judgeable against the policy that produced it — which is only possible if the
   * version is in the log. Optional because a session may be created before a
   * blocklist is loaded; absent means the policy in force is unknown, which is
   * itself worth being able to see in the record.
   */
  blocklist_version?: string;
  /**
   * The source policy the session ran under, beyond the blocklist version above. Absent on
   * a session recorded before it existed (then: blocklist mode, nothing declared).
   */
  source_policy?: SessionSourcePolicy;
}

export interface SessionSourcePolicy {
  mode: 'blocklist' | 'allowlist';
  /** Allowlist mode: the version and status ("DRAFT" or "APPROVED") of docs/source-allowlist.json. */
  allowlist_version?: string;
  allowlist_status?: string;
  /** Tier-4 domains the operator declared for this event (allowlist mode). */
  allowed_domains?: string[];
  /** Domains the operator declared as having a stake in this event (either mode). */
  interested_domains?: string[];
}

export interface SessionStartedPayload {
  started_at: IsoTimestamp;
  source_type: SourceType;
}

/** Why a shutdown stage was given up on: it passed its deadline, an operator forced the exit, or it threw. */
export type ShutdownAbandonCause = 'deadline' | 'forced' | 'error';

/** A shutdown stage that did not finish, named as main.ts's shutdown() names it (`rhetoric.settle`). */
export interface AbandonedPhase {
  phase: string;
  cause: ShutdownAbandonCause;
}

export interface SessionEndedPayload {
  reason: SessionEndReason;
  duration_s: number;
  utterance_count: number;
  /**
   * Shutdown stages that were given up on rather than finished. Absent (not empty) when
   * every stage finished. Present means the TAIL OF THE RECORD MAY BE INCOMPLETE: a
   * track that was still working (a verdict mid-retrieval, a rhetoric turn mid-evaluation)
   * when its stage was abandoned never got to emit, and an event it emits late can follow
   * `session.ended` in the log.
   */
  abandoned_phases?: AbandonedPhase[];
}

/**
 * What a doubtful span is, when it is something a claim could rest on. Absent for an
 * ordinary word. `numeral` and `proper_noun` are the two a verdict can be wrong about;
 * `expected_name` is a roster member or supplied keyterm in a doubtful spelling — the ASR
 * struggling with a name it was told to expect, not a stranger.
 */
export type LowConfidenceKind = 'numeral' | 'proper_noun' | 'expected_name';

/** Character offsets into the utterance text. */
export interface LowConfidenceSpan {
  start: number;
  end: number;
  confidence: number;
  kind?: LowConfidenceKind;
}

export interface UtterancePayload {
  text: string;
  speaker: SpeakerAttribution;
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
  asr_confidence: number;
  low_confidence_spans: LowConfidenceSpan[];
  /** True when the utterance failed the confidence gate. Analysis tracks skip these. */
  suppressed: boolean;
}

export interface TurnChangedPayload {
  from_roster_id: string | null;
  to_roster_id: string | null;
}

export interface SpeakerBoundPayload {
  diarization_id: number;
  roster_id: string;
  method: 'auto' | 'operator';
}

/**
 * Transcript evidence that named a speaker (feed/speakers/cues.ts). A self-introduction
 * ("my name is X") and a roster introduction (a voice presenting the participants by name,
 * itself bound to one of them: it is the moderator) change a binding on their own; a
 * moderator naming the next speaker corroborates a binding, or raises a suggestion for the
 * operator, and moves nothing.
 */
export type BindingEvidence = 'self_introduction' | 'roster_introduction' | 'moderator_address';

export interface SpeakerReassignedPayload {
  diarization_id: number;
  from_roster_id: string | null;
  to_roster_id: string | null;
  /**
   * The correction covers this voice's utterances with `media_ts_start` at or after this, and
   * leaves earlier ones as they were: one diarization id can cover two people (a voice-over,
   * then a candidate). Absent: every utterance of the voice, as before this field existed.
   */
  from_media_ts?: MediaTs;
  /**
   * Present when the system, not the operator, made this correction: what it heard. Absent
   * on an operator reassignment. A swap by evidence is two events and both carry it.
   */
  basis?: BindingEvidence;
  /** The words that justified it, verbatim from the transcript, for the record. */
  evidence_text?: string;
  /**
   * The second half of a system swap: this voice was pushed off the entry the first half
   * took, and the entry it lands on is only where the swap left it — a guess, as unconfirmed
   * as first-voice-heard order. Absent on every other correction (an operator swap vouches
   * for both voices).
   */
  displaced?: true;
}

/** What confirmed a voice's existing binding without moving it. */
export type ConfirmationBasis = BindingEvidence | 'operator';

/**
 * A voice's existing binding was confirmed: nothing moved, but its lines (from
 * `from_media_ts`, or all of them) no longer rest on speaking order alone. Emitted when a
 * name cue agrees with a binding order made, and when the producer assigns a voice to the
 * person it is already bound to.
 */
export interface SpeakerConfirmedPayload {
  diarization_id: number;
  roster_id: string;
  basis: ConfirmationBasis;
  from_media_ts?: MediaTs;
  /** The words that confirmed it, verbatim, when a cue did. */
  evidence_text?: string;
}

export interface SourceDegradedPayload {
  component: string;
  detail: string;
  retry_count: number;
}

export interface SourceRestoredPayload {
  component: string;
  downtime_s: number;
}

/**
 * A professional fact-check that already rated the same assertion (Google Fact Check
 * Tools; see factcheck/). Shown on the card as "Previously fact-checked by X". It is
 * context beside our own verdict, never a substitute for it.
 */
export interface PriorCheck {
  publisher: string;
  /** The publisher's own wording ("Mostly False"), verbatim. */
  rating: string;
  url: string;
  /** ISO date of the review, when the publisher gave one. */
  review_date?: string;
  /** The review is old enough that the facts may have changed. Marked, never hidden. */
  stale: boolean;
}

export interface VerdictPayload {
  claim: string;
  /** 3-6 words naming the claim, for a card header. Produced by the fast pass; absent on
   *  events recorded before it existed (readers fall back to core/claim-label.ts). */
  claim_label?: string;
  verdict: Verdict;
  explanation: string;
  speaker_roster_id: string | null;
  source_utterance_ids: string[];
  sources: SourceRef[];
  panel: {
    outcome: PanelOutcome;
    lens_verdicts: Record<string, Verdict>;
  };
  confidence: number;
  confidence_label: ConfidenceLabel;
  /**
   * A part of the claim that a lens voting for this verdict said no source establishes; when set,
   * `confidence` was capped (at 0.70) so the verdict does not air at full confidence. The claim's
   * own words when the lens copied them exactly, otherwise the lens's wording. Absent otherwise.
   */
  unsupported_part?: string;
  /** Set from the best `same` known-claim match, when there was one. */
  prior_check?: PriorCheck;
}

/**
 * Why a check-worthy claim ended without a rating. `unverifiable` is the panel
 * converging on UNVERIFIABLE with evidence in hand; `no_evidence` is the same
 * outcome when retrieval came back empty — kept apart so "nobody could find a
 * source" is distinguishable from "sources existed and did not settle it".
 */
export const CLAIM_UNRATED_REASONS = [
  'duplicate',
  'no_evidence',
  'unverifiable',
  'no_convergence',
  'lens_errors',
  /** Every source with an excerpt only reports the claimant's own words (or is the claimant's own site). */
  'only_self_reported',
  /** Every source with an excerpt has a stake in the race (docs/source-blocklist.md, class rule). */
  'only_interested',
  /** Allowlist mode: sources were found, and every one was off the allowlist. */
  'off_allowlist',
  /** The claim's key words (a number or a name) sit in a span the ASR was unsure of. */
  'doubtful_transcript',
  /**
   * The panel rated it FALSE or MISLEADING, but the only figures its receipts can be compared with
   * the claim's differ by rounding or by an understatement of something the speaker credits
   * themselves with. That does not make the claim false, and the check will not call it true
   * (verdict/figures.ts).
   */
  'number_not_contradicted',
  /**
   * The panel rated it, but the receipts did not clear the evidence bar (verdict/evidence-bar.ts):
   * fewer than two independent sources carrying a supporting quote, and no strong one (an official
   * record, a wire service or a certified fact-checker, as docs/source-allowlist.json classifies).
   */
  'thin_evidence',
] as const;

export type ClaimUnratedReason = (typeof CLAIM_UNRATED_REASONS)[number];

/**
 * A claim named a person whose voice was known only by speaking order: no name cue and no
 * operator had confirmed who that voice was when the claim was attributed. Emitted right
 * after the `verdict` or `claim.unrated` it marks. Nothing about what airs changes.
 */
export interface ClaimSpeakerUnconfirmedPayload {
  target_id: string;
  target_type: 'verdict' | 'claim.unrated';
  /** Who the claim names (its own `speaker_roster_id`). */
  speaker_roster_id: string;
  /** The voices behind that person's source lines whose name rested on order alone. */
  diarization_ids: number[];
}

/**
 * A claim the fast pass extracted as check-worthy that never produced a
 * `verdict`. Without this the log cannot tell "nothing checkable was said" from
 * "something was said and we could not rate it" — and a scoreboard built only
 * from rated claims quietly favours whoever makes claims the pipeline can settle.
 */
export interface ClaimUnratedPayload {
  claim: string;
  speaker_roster_id: string | null;
  source_utterance_ids: string[];
  reason: ClaimUnratedReason;
}

/**
 * Who caught the error. Shown on screen — the audience is told whether the pipeline
 * corrected itself or a person intervened, because those are different claims about
 * how much to trust what follows.
 */
export type CorrectionAuthor = 'system' | 'producer';

/**
 * A verdict that already aired was wrong, and this is the corrected value.
 *
 * Distinct from `producer.vetoed`, which retracts something currently on screen and
 * says nothing about what is true. A correction is an affirmative restatement: it
 * airs its own card reading "Correction", carries the new verdict, and shows the
 * sources that changed the answer.
 *
 * Nothing else in the vocabulary could express this. `speaker.reassigned` corrects
 * attribution, veto removes, expiry times out — none of them can say "we said FALSE
 * and it was TRUE." A fact-checking channel without that is the specific thing its
 * critics point at.
 */
export interface VerdictCorrectedPayload {
  /** The `verdict` event being corrected. */
  target_id: string;
  from_verdict: Verdict;
  to_verdict: Verdict;
  /** Why it changed. Rendered as the body of the correction card. */
  explanation: string;
  /** Required. A correction without visible sourcing is worse than the original
   *  error — it asks the audience to trust a reversal on nothing. */
  sources: SourceRef[];
  corrected_by: CorrectionAuthor;
  /** Set when `corrected_by` is `producer`. */
  operator_id?: string | null;
  corrected_at_media_ts: MediaTs;
  /** When the original aired, so the card can anchor the correction in the event. */
  original_media_ts: MediaTs;
}

export interface SpanRef {
  event_id: string;
  text: string;
  media_ts: MediaTs;
}

/** straw_man and whataboutism carry spans and lens votes. */
export interface RhetoricSpanFinding {
  technique: Exclude<RhetoricTechnique, 'gish_gallop'>;
  speaker_roster_id: string | null;
  target_roster_id: string | null;
  /**
   * The utterances this finding was drawn from, so a `speaker.reassigned` correction
   * can re-attribute it the same way verdicts are re-attributed.
   *
   * Added because the record's reassignment replay traced verdicts through
   * `source_utterance_ids` and had no equivalent path for rhetoric — so after a
   * mid-event speaker correction the recap kept stale attribution on findings while
   * fixing it on verdicts. The spans already reference event ids; this makes the
   * relationship explicit rather than requiring consumers to infer it.
   */
  source_utterance_ids: string[];
  summary: string;
  quoted_span: SpanRef;
  referent_span: SpanRef;
  confidence: number;
  confidence_label: ConfidenceLabel;
  lens_votes: Record<string, boolean>;
}

/** gish_gallop is computed from claim rate, so it carries no spans and no lens votes. */
export interface GishGallopFinding {
  technique: 'gish_gallop';
  speaker_roster_id: string | null;
  claims_per_minute: number;
  unsupported_ratio: number;
  window_s: number;
  confidence: number;
  confidence_label: ConfidenceLabel;
  /**
   * The other participants' counts for the same window, counted the same way (aired verdicts
   * only, FALSE or MISLEADING = not supported), so the card can show everyone side by side
   * and never one speaker alone. Absent on findings recorded before this existed. The flagged
   * speaker's own counts are `claims_per_minute` and `unsupported_ratio` over `window_s`.
   */
  others?: GishWindowCount[];
}

export interface GishWindowCount {
  speaker_roster_id: string | null;
  claims: number;
  unsupported: number;
}

export type RhetoricFindingPayload = RhetoricSpanFinding | GishGallopFinding;

export type ContextKind = 'topic_context' | 'record_context';

export interface ContextBubblePayload {
  kind: ContextKind;
  subject_roster_id: string | null;
  topic: string;
  headline: string;
  detail: string;
  source: SourceRef;
  confidence: number;
  relevance: number;
  /** The bubble rests on a dossier fact the owner vetted before the event, rather than a
   *  live search result (prep/). Absent on live-retrieved bubbles. */
  prevetted?: boolean;
}

/**
 * The gate that held a context-track pass, in the order the track checks them
 * (context/attach.ts). Silence is this track's commonest output; this says which kind.
 */
export type ContextHoldGate =
  | 'doubtful_topic'
  | 'no_topic'
  | 'event_topic'
  | 'min_interval'
  | 'busy'
  | 'balance'
  | 'no_candidates'
  | 'declined'
  | 'selection'
  | 'repeat'
  | 'confidence'
  | 'error';

/** One per detection pass the context track acted on: what it read, and what it decided. */
export interface ContextConsideredPayload {
  topic: string;
  topic_changed: boolean;
  /** Roster ids, after the doubt filter. */
  entities: string[];
  outcome: 'selected' | 'held';
  /** Null when selected. */
  gate: ContextHoldGate | null;
  /** Why it was held, in words. Empty when selected. */
  detail: string;
  /** Candidate facts offered to the selector; null when the pass stopped before retrieval. */
  candidates: number | null;
  /** The `context.bubble` this pass emitted; null when held. */
  bubble_ref: string | null;
  /** The detection call failed and `topic` is the previous one held over. Absent otherwise. */
  detection_failed?: string;
}

/** Why a rhetoric evaluation never reached the detector. */
export type RhetoricSkipReason = 'too_short' | 'no_eligible_speaker';

/** The gate that dropped one detector candidate, in the order the rhetoric track applies them. */
export type RhetoricDropGate =
  | 'shape'
  | 'technique_out_of_scope'
  | 'display_language'
  | 'span'
  | 'receipts_error'
  | 'steelman_error'
  | 'receipts_rejected'
  | 'stale_attribution';

export interface RhetoricDroppedCandidate {
  gate: RhetoricDropGate;
  /** For `span`, the span gate's failure code (`quoted_not_verbatim`, ...); otherwise a short reason. */
  reason: string;
  /** Null when the candidate did not parse far enough to have one. */
  technique: string | null;
  summary: string;
}

/** One per turn (or batch of turns) the rhetoric track acted on: what set it off, and what came of it. */
export interface RhetoricConsideredPayload {
  /** The trigger rules that closed the turns, in order, without repeats. */
  triggers: ('turn_changed' | 'max_duration' | 'session_end')[];
  /** Turns in this evaluation: more than one when they queued behind the evaluation interval. */
  turns: number;
  speaker_roster_id: string | null;
  speaker_label: string;
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
  /** Words evaluated (participants' only); for a skip, the words that were set aside. */
  words: number;
  outcome: 'skipped' | 'none' | 'held' | 'found' | 'failed';
  /** Null unless `skipped`. */
  skip_reason: RhetoricSkipReason | null;
  /** The detector call was made (it may have failed). False only when `skipped`. */
  detector_called: boolean;
  /** Candidates the detector returned; null when it was not called or its answer was unusable. */
  candidates: number | null;
  /** Every candidate that did not become a finding, and the gate that dropped it. */
  dropped: RhetoricDroppedCandidate[];
  /** The `rhetoric.finding` events this evaluation emitted. */
  finding_refs: string[];
  /** Why it was skipped or failed, in words. Empty otherwise. */
  detail: string;
}

export type PipelineStage = 'detecting' | 'searching' | 'judging' | 'done';

export interface PipelineStagePayload {
  track: Track;
  stage: PipelineStage;
  detail: string;
  claim_ref: string | null;
}

/**
 * A track's pipeline failed on one item. Distinct from `pipeline.stage`, which is
 * informational — this one means work was lost.
 *
 * Added because the operator console could raise a track-error alert but had no way
 * to record it. The log IS the research export, so a condition the console can see
 * and the log cannot is invisible to anyone analysing a session afterward.
 */
export interface TrackErrorPayload {
  track: Track;
  /** Where it failed, when known. */
  stage: PipelineStage | null;
  detail: string;
  /** The utterance or claim being processed, when the failure is item-scoped. */
  claim_ref: string | null;
  /** Consecutive failures for this track, so escalation is visible in the log. */
  consecutive: number;
}

/**
 * The model API is failing or rate-limiting. Deliberately mirrors
 * `source.degraded` / `source.restored` — same degraded/restored pair, same shape of
 * payload — because that pattern is already established in the vocabulary and a
 * published interface should not invent a second idiom for the same idea.
 */
export type ModelDegradeKind = 'rate_limit' | 'error' | 'timeout' | 'overloaded';

export interface ModelDegradedPayload {
  /** The pinned model id, e.g. claude-sonnet-5. */
  model: string;
  kind: ModelDegradeKind;
  detail: string;
  retry_count: number;
}

export interface ModelRestoredPayload {
  model: string;
  downtime_s: number;
}

export const DECISION_OUTCOMES = [
  'aired',
  'aired_marked',
  'suppressed',
  'vetoed',
  'killed',
] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export interface Thresholds {
  air: number;
  suppress: number;
}

export interface DecisionPayload {
  target_id: string;
  track: Track;
  outcome: DecisionOutcome;
  confidence: number;
  thresholds: Thresholds;
  auto: boolean;
  decided_at_media_ts: MediaTs;
  /**
   * Milliseconds this item was held before airing, when a pre-air veto window
   * applied. Absent means it aired immediately.
   *
   * The system ships a ~45s broadcast delay and originally spent all of it on poll
   * timing. A short hold on the highest-risk items spends a few seconds of that slack
   * on a chance to catch something before the audience sees it.
   *
   * This does NOT make a human part of the live path. The hold timer always fires and
   * the item airs whether or not anyone is watching — a closed console changes
   * nothing. `auto` still reports whether a person actually intervened.
   */
  held_ms?: number;
  /**
   * Why, when the system itself withdrew an item (`outcome: vetoed`, `auto: true`) —
   * e.g. a rhetoric finding whose target speaker was reassigned. Absent on every other
   * decision. An operator's veto never carries one: it has `auto: false` and its
   * reasoning lives in `producer.vetoed`.
   */
  reason?: string;
  /**
   * Set to `false` — and only ever to `false` — on a withdrawal (`vetoed` / `killed`) of an
   * item that had cleared policy but never reached the audience: it was still waiting for
   * the delayed video to reach its moment, or the moment came while a slate (BRB, starting
   * soon, recap) covered the frame. The earlier `aired` decision for the same item is then
   * a statement about policy, not about what viewers saw. Absent means the item had been
   * shown, or the decision is not a withdrawal. Items caught inside the pre-air hold never
   * had an `aired` decision and do not need it.
   */
  seen_by_audience?: false;
}

export const VETO_REASON_CODES = [
  'wrong_speaker',
  'bad_transcription',
  'claim_misread',
  'evidence_weak',
  'verdict_wrong',
  'offensive',
  'legal_risk',
  'technical_fault',
  'other',
] as const;
export type VetoReasonCode = (typeof VETO_REASON_CODES)[number];

export interface ProducerVetoedPayload {
  target_id: string;
  /** Optional — the operator is never blocked on supplying one. */
  reason_code: VetoReasonCode | null;
  note: string | null;
  /** Seconds the item was in front of the audience. 0 when it never was: pulled inside the
   *  pre-air hold, or while still queued for the delayed video. */
  aired_duration_s: number;
  vetoed_at_media_ts: MediaTs;
}

export interface ProducerThresholdChangedPayload {
  track: Track;
  from: Thresholds;
  to: Thresholds;
}

export interface ProducerTrackKilledPayload {
  track: Track;
}

export interface ProducerTrackRevivedPayload {
  track: Track;
  duration_s: number;
}

export type ProducerKilledAllPayload = Record<string, never>;

export interface ProducerFeedToggledPayload {
  visible: boolean;
  /** Carries wall clock as well as media_ts so a segment maps back to a specific stream. */
  wall_clock: IsoTimestamp;
}

/**
 * The brand slates the operator can put over the stream. `live` is no slate: the debate
 * with its cards. Analysis runs in every scene; only what reaches the overlay changes.
 */
export const SCENES = ['starting', 'live', 'brb', 'recap'] as const;
export type Scene = (typeof SCENES)[number];

export interface ProducerSceneChangedPayload {
  scene: Scene;
  /** The scene it replaced. */
  previous: Scene;
  /** True when the system, not the operator, changed it (the recap offered at session end). */
  auto: boolean;
}

/**
 * The operator's "block this domain now" (sources/live-blocks.ts). From this event on, the
 * session's retrieval treats the domain (and its subdomains) as blocked. It does not amend
 * docs/source-blocklist.json: `blocklist_version` is the artifact version the block sits on top
 * of, and the Sources page offers the block to the owner as a proposal to confirm or discard.
 */
export interface ProducerSourceBlockedPayload {
  domain: string;
  note: string | null;
  blocklist_version: string;
}

export type RetrievalOutcome = 'kept' | 'not_kept' | 'blocked' | 'off_list';

export interface RetrievalReturnedResult {
  url: string;
  /** Hostname without `www.`. */
  domain: string;
  /**
   * `kept`: among the sources the track went on to use. `not_kept`: admitted by the policy and
   * dropped by the date cutoff or the source cap. `blocked`: the blocklist (or a live block)
   * rejected it. `off_list`: allowlist mode, not on the list.
   */
  outcome: RetrievalOutcome;
  /** `blocked` only: the blocklist category. Absent when only a live block explains it. */
  category?: string;
  /** `blocked` only: the domain was blocked by the operator during this session, not by the artifact. */
  live_block?: true;
}

/**
 * Everything one retrieval call returned, with what the source policy did to each result. The
 * review queue on the Sources page reads these; a `verdict` only carries the survivors.
 */
export interface RetrievalReturnedPayload {
  track: 'verdict' | 'context';
  /** The retriever's name (`serper`, `native-web-search`, `fixture`). */
  retriever: string;
  /** What was searched for: the claim text (verdict track) or the topic (context track). */
  query: string;
  results: RetrievalReturnedResult[];
}

export interface PollOpenedPayload {
  claim_event_id: string;
  twitch_poll_id: string;
  duration_s: number;
}

export interface PollClosedPayload {
  claim_event_id: string;
  votes: Record<string, number>;
  audience_answer: string | null;
  verdict: Verdict;
  audience_correct: boolean | null;
}

export interface AudienceScorePayload {
  correct: number;
  total: number;
  percentage: number;
}

export interface RecordGapDetectedPayload {
  expected_seq: number;
  detected_at_seq: number;
}

// ── Type registry ─────────────────────────────────────────────────────────────

export interface EventPayloads {
  'session.created': SessionCreatedPayload;
  'session.started': SessionStartedPayload;
  'session.ended': SessionEndedPayload;
  utterance: UtterancePayload;
  'turn.changed': TurnChangedPayload;
  'speaker.bound': SpeakerBoundPayload;
  'speaker.reassigned': SpeakerReassignedPayload;
  'speaker.confirmed': SpeakerConfirmedPayload;
  'source.degraded': SourceDegradedPayload;
  'source.restored': SourceRestoredPayload;
  verdict: VerdictPayload;
  'verdict.corrected': VerdictCorrectedPayload;
  'claim.unrated': ClaimUnratedPayload;
  'claim.speaker_unconfirmed': ClaimSpeakerUnconfirmedPayload;
  'rhetoric.finding': RhetoricFindingPayload;
  'context.bubble': ContextBubblePayload;
  'context.considered': ContextConsideredPayload;
  'rhetoric.considered': RhetoricConsideredPayload;
  'pipeline.stage': PipelineStagePayload;
  'track.error': TrackErrorPayload;
  'model.degraded': ModelDegradedPayload;
  'model.restored': ModelRestoredPayload;
  decision: DecisionPayload;
  'producer.vetoed': ProducerVetoedPayload;
  'producer.threshold_changed': ProducerThresholdChangedPayload;
  'producer.track_killed': ProducerTrackKilledPayload;
  'producer.track_revived': ProducerTrackRevivedPayload;
  'producer.killed_all': ProducerKilledAllPayload;
  'producer.feed_toggled': ProducerFeedToggledPayload;
  'producer.scene_changed': ProducerSceneChangedPayload;
  'producer.source_blocked': ProducerSourceBlockedPayload;
  'retrieval.returned': RetrievalReturnedPayload;
  'poll.opened': PollOpenedPayload;
  'poll.closed': PollClosedPayload;
  'audience.score': AudienceScorePayload;
  'record.gap_detected': RecordGapDetectedPayload;
}

export type EventType = keyof EventPayloads;
export type PayloadFor<T extends EventType> = EventPayloads[T];

export const EVENT_TYPES = [
  'session.created',
  'session.started',
  'session.ended',
  'utterance',
  'turn.changed',
  'speaker.bound',
  'speaker.reassigned',
  'speaker.confirmed',
  'source.degraded',
  'source.restored',
  'verdict',
  'verdict.corrected',
  'claim.unrated',
  'claim.speaker_unconfirmed',
  'rhetoric.finding',
  'context.bubble',
  'context.considered',
  'rhetoric.considered',
  'pipeline.stage',
  'track.error',
  'model.degraded',
  'model.restored',
  'decision',
  'producer.vetoed',
  'producer.threshold_changed',
  'producer.track_killed',
  'producer.track_revived',
  'producer.killed_all',
  'producer.feed_toggled',
  'producer.scene_changed',
  'producer.source_blocked',
  'retrieval.returned',
  'poll.opened',
  'poll.closed',
  'audience.score',
  'record.gap_detected',
] as const satisfies readonly EventType[];

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

export function isEventType(t: string): t is EventType {
  return EVENT_TYPE_SET.has(t);
}

// ── Interim channel ───────────────────────────────────────────────────────────
//
// Partial ASR results. Non-durable, no seq, never persisted, never exported.
// Analysis tracks must not subscribe to this. Acting on unstable text produces
// claims about words the speaker never said.

export interface InterimTranscript {
  session_id: string;
  text: string;
  speaker_label: string;
}
