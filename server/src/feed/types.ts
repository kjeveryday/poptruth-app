// ── Live event feed — internal seams ──────────────────────────────────────────
//
// The boundaries between the feed's parts. Everything crossing a boundary is
// declared here so the parts can be built and tested independently.
//
// Nothing in this file makes a judgment. The feed detects no claims, evaluates
// nothing, and decides nothing about what airs.

import type {
  BindingEvidence,
  LowConfidenceSpan,
  MediaTs,
  RosterEntry,
  SourceType,
  SpeakerAttribution,
} from '../core/envelope.ts';

// ── ASR ───────────────────────────────────────────────────────────────────────

export interface AsrWord {
  word: string;
  /** Seconds since media start, from the provider's word timings — never arrival time. */
  start: MediaTs;
  end: MediaTs;
  confidence: number;
  /** Provider-assigned speaker cluster. Stable within a session, meaningless across them. */
  diarization_id: number;
}

/** A finalized utterance as the provider returned it, before binding or gating. */
export interface AsrUtterance {
  text: string;
  words: AsrWord[];
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
  /** Mean word confidence as reported by the provider. */
  confidence: number;
  diarization_id: number;
}

export interface AsrInterim {
  text: string;
  diarization_id: number | null;
}

export interface AsrEvents {
  utterance(u: AsrUtterance): void;
  interim(i: AsrInterim): void;
  /** Connection lost. The provider retries internally; this reports each attempt. */
  degraded(detail: string, retryCount: number): void;
  restored(downtimeS: number): void;
  /**
   * The provider reconnected to a NEW diarization session. Speaker ids start over in
   * it, so ids that were bound to roster entries before the drop may now name other
   * people. Optional: only providers that diarize over a reconnectable connection
   * raise it. The caller must surface it durably; the feed does not try to repair it.
   */
  diarizationReset?(detail: string): void;
  /** Retry ceiling reached. The session ends with reason "source_lost". */
  exhausted(detail: string): void;
  error(err: Error): void;
}

/**
 * A streaming ASR provider with diarization. Implementations: Deepgram (live) and a
 * deterministic fixture replay (development, tests, and re-run verification).
 */
export interface AsrProvider {
  readonly name: string;
  /** Opens the connection. Resolves once the provider is ready for audio. */
  open(opts: AsrOpenOptions, events: AsrEvents): Promise<void>;
  /** 16 kHz mono PCM16, the format every supported provider expects. */
  write(pcm16: Buffer): void;
  /** Flushes any in-flight utterance, then closes. */
  close(): Promise<void>;
}

export interface AsrOpenOptions {
  language: 'en';
  sessionId: string;
  /** True for a re-run: process faster than real time, at background priority. */
  background: boolean;
  /**
   * Names and terms to bias recognition toward (roster, dossier, `--keyterms`), already
   * trimmed to the provider's limits by asr/keyterms.ts. Providers that cannot use them
   * ignore them.
   */
  keyterms?: readonly string[];
}

// ── Audio source ──────────────────────────────────────────────────────────────

export interface AudioSourceEvents {
  /** 16 kHz mono PCM16. */
  audio(pcm16: Buffer): void;
  /** Ingest connection lost. Distinct from an ASR disconnect. */
  degraded(detail: string, retryCount: number): void;
  restored(downtimeS: number): void;
  /** Media ran out. File sources only. */
  ended(): void;
  exhausted(detail: string): void;
  error(err: Error): void;
}

export interface AudioSource {
  readonly type: SourceType;
  start(events: AudioSourceEvents): Promise<void>;
  stop(): Promise<void>;
}

// ── Speaker binding ───────────────────────────────────────────────────────────

export interface BindResult {
  attribution: SpeakerAttribution;
  /** Set when this call created a new binding, so the caller emits speaker.bound. */
  bound?: { diarization_id: number; roster_id: string; method: 'auto' | 'operator' };
}

export interface ReassignResult {
  /** One entry per speaker.reassigned event the caller must emit, in order. */
  reassignments: Array<{
    diarization_id: number;
    from_roster_id: string | null;
    to_roster_id: string | null;
    /** The change covers the voice's utterances from here on. Absent: the whole voice. */
    from_media_ts?: MediaTs;
    /** The second half of a system swap: where it lands is a guess (envelope.ts). */
    displaced?: true;
  }>;
  /** Event ids of past utterances whose attribution changed. Applies retroactively, from `from_media_ts`. */
  affected_event_ids: string[];
}

export interface SpeakerBinder {
  readonly roster: readonly RosterEntry[];
  /** Pre-event only. Rejects once the session is running. */
  setRoster(roster: RosterEntry[]): void;
  /** Binds on first appearance in roster order. Never overwrites an existing binding. */
  attribute(diarizationId: number): BindResult;
  /** `fromFor` overrides where the change starts for each voice it moves (default: the span its binding covers). */
  reassign(diarizationId: number, rosterId: string | null, fromFor?: (diarizationId: number) => MediaTs | null): ReassignResult;
  /** Records an emitted utterance so a later reassignment can rewrite its attribution. */
  recordUtterance(eventId: string, diarizationId: number, mediaTsStart: MediaTs): void;
  /** Roster id of the previous utterance's speaker, for turn.changed. */
  readonly lastRosterId: string | null;
  noteTurn(rosterId: string | null): void;
}

/** What the cue engine reads of a finalized utterance: the raw ASR text, before any gate. */
export interface CueObservation {
  diarization_id: number;
  text: string;
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
}

/** A binding change the transcript justified. The pipeline emits it as speaker.reassigned. */
export interface CueReassignment {
  diarization_id: number;
  from_roster_id: string | null;
  to_roster_id: string | null;
  /** The change covers this voice's utterances from here on (cues.ts: when it began speaking as this person). */
  from_media_ts: MediaTs;
  basis: BindingEvidence;
  evidence_text: string;
  /** The second half of a swap: where it lands is a guess. */
  displaced?: true;
}

/** A binding order made that the transcript has now confirmed. The pipeline emits it as speaker.confirmed. */
export interface CueConfirmation {
  diarization_id: number;
  roster_id: string;
  from_media_ts: MediaTs;
  basis: BindingEvidence;
  evidence_text: string;
}

/**
 * Name-cue binding (speakers/cues.ts): evidence from what people say that overrules or
 * confirms first-voice-heard order. Optional on the pipeline; without it nothing changes.
 */
export interface SpeakerCues {
  /** Looks at one utterance, may change or confirm bindings, and says what it did. */
  observe(o: CueObservation): { reassignments: CueReassignment[]; confirmations: CueConfirmation[] };
  /** When a voice began its current stretch (first line, or back after a long silence); null if never heard. */
  stretchStart(diarizationId: number): MediaTs | null;
  /** Forgets everything heard: the ASR renumbered its voices. */
  reset(): void;
}

// ── Confidence gate ───────────────────────────────────────────────────────────

export interface GateThresholds {
  /** Words below this land in low_confidence_spans. Initial value, must be tuned. */
  word: number;
  /** Utterances whose mean falls below this are suppressed. Initial value, must be tuned. */
  utterance: number;
  /**
   * An utterance is suppressed when at least this share of its words sit in low-confidence
   * spans (and at least MIN_LOW_WORDS_FOR_SHARE of them do): the whole is unreliable even
   * though a few confident words keep the mean up. Defaults to INITIAL_LOW_SHARE. Initial
   * value, must be tuned.
   */
  lowShare?: number;
}

export const INITIAL_GATE_THRESHOLDS: GateThresholds = { word: 0.6, utterance: 0.7 };

/** Initial value, chosen from one 5-minute real log in which no utterance exceeded 0.16. See TUNING.md. */
export const INITIAL_LOW_SHARE = 0.35;

/** Below this many low words a share is noise: one doubtful word in a four-word line is 25%. */
export const MIN_LOW_WORDS_FOR_SHARE = 3;

export interface GateResult {
  low_confidence_spans: LowConfidenceSpan[];
  suppressed: boolean;
  /** Why it was suppressed. Empty when it passed. Every suppression is logged. */
  reasons: GateReason[];
  mean_confidence: number;
}

/**
 * Why an utterance as a whole was judged unreliable. A low-confidence proper noun is
 * deliberately not a reason: it is carried on the span (`kind`) for consumers instead, so
 * one doubtful name no longer discards a whole utterance.
 */
export type GateReason =
  | { kind: 'mean_below_threshold'; mean: number; threshold: number }
  | { kind: 'low_share'; low_words: number; total_words: number; share: number; threshold: number }
  | { kind: 'numeral_in_low_span'; text: string; confidence: number };

export interface ConfidenceGate {
  readonly thresholds: GateThresholds;
  evaluate(utterance: AsrUtterance): GateResult;
}

// ── Roster pre-fill ───────────────────────────────────────────────────────────

export interface PrefillInput {
  title: string;
  url?: string;
  metaDescription?: string;
}

export interface PrefillResult {
  roster: RosterEntry[];
  /** How the roster was produced. "empty" means both paths declined. */
  method: 'regex' | 'model' | 'empty';
  event_date?: string;
}

export interface RosterPrefiller {
  prefill(input: PrefillInput): Promise<PrefillResult>;
}
