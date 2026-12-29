// ── Transcription pipeline ────────────────────────────────────────────────────
//
// The join between the ASR provider, the speaker binder, and the confidence gate.
// Everything upstream of here is audio; everything downstream is the event bus.
//
// It makes no judgments. It detects no claims, evaluates nothing, and decides
// nothing about what airs. It does not window or batch — the feed emits atomic
// utterances and each track windows on its own terms (prds/live-event-feed.md §2).

import type { SessionBus } from '../core/bus.ts';
import type { Envelope, SpeakerAttribution } from '../core/envelope.ts';
import { basisNames } from '../core/speaker-replay.ts';
import { turnIdentity } from './speakers/index.ts';
import type {
  AsrInterim,
  AsrUtterance,
  ConfidenceGate,
  GateReason,
  SpeakerBinder,
  SpeakerCues,
} from './types.ts';

/** Where a producer's speaker assignment starts (`reassignSpeaker`). */
export type AssignScope = 'stretch' | 'now';

/** Rule 25: every suppression is logged with its reason and the triggering values. */
export interface SuppressionLog {
  session_id: string;
  event_id: string;
  text: string;
  mean_confidence: number;
  reasons: GateReason[];
}

export interface TranscriptionPipelineDeps {
  bus: SessionBus;
  binder: SpeakerBinder;
  gate: ConfidenceGate;
  /** Name-cue binding. Absent: first-voice-heard order is the only binding evidence. */
  cues?: SpeakerCues;
  onSuppression?: (log: SuppressionLog) => void;
  onWarning?: (message: string) => void;
}

export class TranscriptionPipeline {
  readonly #bus: SessionBus;
  readonly #binder: SpeakerBinder;
  readonly #gate: ConfidenceGate;
  readonly #cues: SpeakerCues | null;
  readonly #onSuppression: (log: SuppressionLog) => void;
  readonly #onWarning: (message: string) => void;

  /** Last label seen per diarization id, so the interim ticker can name a speaker
   *  without binding one. Binding on unstable text would attribute words nobody said. */
  readonly #lastLabel = new Map<number, string>();
  /** Whether that label rests on more than speaking order. A guessed name never reaches the ticker. */
  readonly #named = new Map<number, boolean>();

  #stopped = false;
  #utteranceCount = 0;

  constructor(deps: TranscriptionPipelineDeps) {
    this.#bus = deps.bus;
    this.#binder = deps.binder;
    this.#gate = deps.gate;
    this.#cues = deps.cues ?? null;
    this.#onSuppression =
      deps.onSuppression ??
      ((log) => {
        console.warn(
          `[gate] suppressed ${log.event_id} (mean ${log.mean_confidence.toFixed(3)}): ` +
            log.reasons.map((r) => r.kind).join(', '),
        );
      });
    this.#onWarning = deps.onWarning ?? ((m) => console.warn(`[pipeline] ${m}`));
  }

  get utteranceCount(): number {
    return this.#utteranceCount;
  }

  /**
   * Rule 7: only finalized utterances become `utterance` events.
   *
   * Emission order for a previously unseen speaker is speaker.bound → turn.changed →
   * utterance. Rule 19 fixes the second and third: turn.changed is emitted immediately
   * before the new speaker's first utterance. The binding has to precede both, because
   * turn.changed carries the roster id the binding just produced.
   */
  handleUtterance(u: AsrUtterance): Envelope<'utterance'> | null {
    // §5: an utterance arriving after stopSession is dropped — session.ended has
    // already been emitted and the log is closed.
    if (this.#stopped) {
      this.#onWarning(`dropped utterance arriving after stop: "${u.text.slice(0, 40)}"`);
      return null;
    }

    // §5: ASR returned an empty transcript. Drop it, emit nothing.
    if (u.text.trim() === '') return null;

    if (u.words.length === 0) {
      // §5: text with no word timings. The provider has already substituted arrival
      // time for media_ts; say so, because those spans are not comparable to the rest.
      this.#onWarning(`utterance has no word timings; media_ts is arrival time: "${u.text}"`);
    }

    let { attribution, bound } = this.#binder.attribute(u.diarization_id);
    if (bound) {
      this.#bus.emit('speaker.bound', bound, u.media_ts_start);
    }

    // What this voice just said about who is speaking, before anything is attributed. It
    // reads the raw text (not the gated result) and runs first, so a self-introduction
    // corrects the very utterance that contains it, and every earlier one retroactively.
    if (this.#cues) {
      const { reassignments: changes, confirmations } = this.#cues.observe({
        diarization_id: u.diarization_id,
        text: u.text,
        media_ts_start: u.media_ts_start,
        media_ts_end: u.media_ts_end,
      });
      for (const c of changes) {
        this.#bus.emit(
          'speaker.reassigned',
          {
            diarization_id: c.diarization_id,
            from_roster_id: c.from_roster_id,
            to_roster_id: c.to_roster_id,
            from_media_ts: c.from_media_ts,
            basis: c.basis,
            evidence_text: c.evidence_text,
            ...(c.displaced ? { displaced: true as const } : {}),
          },
          u.media_ts_start,
        );
      }
      for (const c of confirmations) this.#bus.emit('speaker.confirmed', c, u.media_ts_start);
      if (changes.length > 0) this.#refreshLabels();
      // Re-read even when nothing moved: an introduction that only confirmed the binding
      // still changes what this line's name rests on (`speaker.basis`).
      attribution = this.#binder.attribute(u.diarization_id).attribution;
    }

    const identity = turnIdentity(attribution);
    if (this.#binder.lastRosterId !== null && this.#binder.lastRosterId !== identity) {
      this.#bus.emit(
        'turn.changed',
        { from_roster_id: this.#previousRosterId(), to_roster_id: attribution.roster_id },
        u.media_ts_start,
      );
    }
    this.#binder.noteTurn(identity);
    this.#lastLabel.set(u.diarization_id, attribution.label);
    this.#named.set(u.diarization_id, basisNames(attribution.basis) && attribution.roster_id !== null);

    const gated = this.#gate.evaluate(u);

    // Rule 8: the span comes from ASR word timings, never arrival time, which drifts
    // under load. media_ts on the envelope anchors to the start of the utterance.
    const event = this.#bus.emit(
      'utterance',
      {
        text: u.text,
        speaker: attribution,
        media_ts_start: u.media_ts_start,
        media_ts_end: u.media_ts_end,
        asr_confidence: gated.mean_confidence,
        low_confidence_spans: gated.low_confidence_spans,
        suppressed: gated.suppressed,
      },
      u.media_ts_start,
    );

    // Rule 17: recorded so a later operator reassignment can rewrite this attribution
    // retroactively in the session record.
    this.#binder.recordUtterance(event.id, u.diarization_id, u.media_ts_start);
    this.#utteranceCount++;

    // Rule 24: a suppressed utterance is still emitted — the session record needs it
    // and the ticker marks it visually. Only the analysis tracks skip it.
    if (gated.suppressed) {
      this.#onSuppression({
        session_id: this.#bus.sessionId,
        event_id: event.id,
        text: u.text,
        mean_confidence: gated.mean_confidence,
        reasons: gated.reasons,
      });
    }

    return event;
  }

  /** The roster id behind the binder's current turn identity, for turn.changed. */
  #previousRosterId(): string | null {
    const last = this.#binder.lastRosterId;
    if (last === null || last.startsWith('unbound:')) return null;
    return last;
  }

  /**
   * §3.3: partial results go to the non-durable interim channel, never the bus. No
   * seq, never persisted, never exported. Analysis tracks must not subscribe.
   */
  handleInterim(i: AsrInterim): void {
    if (this.#stopped) return;
    // No name for a voice whose name is a guess, or that has none: the page shows its unnamed chip.
    const label =
      i.diarization_id !== null && this.#named.get(i.diarization_id) ? (this.#lastLabel.get(i.diarization_id) ?? '') : '';
    this.#bus.publishInterim(i.text, label);
  }

  /**
   * Rule 17: a reassignment applies retroactively. This emits the speaker.reassigned
   * events and hands back the affected event ids; rewriting them in the session record
   * is the record's job, not ours.
   *
   * The producer's assignment. `scope` says where it starts: `stretch`, the voice's current
   * stretch (first line, or back after a long silence; needs the cue engine); `now`, the
   * present media time, leaving everything said before as it was. Absent: the span the
   * voice's binding already covers. Assigning a voice to the person it is already bound to
   * moves nothing and is emitted as `speaker.confirmed` (basis `operator`): the name stops
   * being a guess, and nobody's target appears to change.
   */
  reassignSpeaker(diarizationId: number, rosterId: string | null, scope?: AssignScope): string[] {
    const now = this.#bus.clock.now();
    const fromFor =
      scope === 'now'
        ? () => now
        : scope === 'stretch'
          ? (id: number) => this.#cues?.stretchStart(id) ?? null
          : undefined;
    const result = this.#binder.reassign(diarizationId, rosterId, fromFor);
    for (const r of result.reassignments) {
      if (r.to_roster_id !== null && r.from_roster_id === r.to_roster_id) {
        this.#bus.emit('speaker.confirmed', {
          diarization_id: r.diarization_id,
          roster_id: r.to_roster_id,
          basis: 'operator',
          ...(r.from_media_ts === undefined ? {} : { from_media_ts: r.from_media_ts }),
        });
      } else {
        this.#bus.emit('speaker.reassigned', r);
      }
    }
    this.#refreshLabels();
    // The named voice may never have been heard (the operator pre-assigning). It has a
    // binding now, so this is a read too, and it keeps the label for when it is heard.
    this.#lastLabel.set(diarizationId, this.#binder.attribute(diarizationId).attribution.label);
    return result.affected_event_ids;
  }

  /**
   * The ticker names a voice by the last label it was given. A swap moves BOTH voices
   * (the one named and the one displaced), and freeing a roster entry can also change the
   * label of a voice that is off the roster (the moderator rule), so refresh every voice
   * heard so far, not just the one named. `attribute` only reads for a voice that already
   * has a binding, and every id in `#lastLabel` got one when it was first heard.
   */
  #refreshLabels(): void {
    for (const diarizationIdHeard of this.#lastLabel.keys()) {
      const a = this.#binder.attribute(diarizationIdHeard).attribution;
      this.#lastLabel.set(diarizationIdHeard, a.label);
      this.#named.set(diarizationIdHeard, basisNames(a.basis) && a.roster_id !== null);
    }
  }

  /** After stop, late utterances and interims are dropped rather than emitted. */
  stop(): void {
    this.#stopped = true;
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  /** Current attribution without binding anything new. For operator display only. */
  peekLabel(diarizationId: number): string {
    return this.#lastLabel.get(diarizationId) ?? 'Unknown';
  }
}

export type { SpeakerAttribution };
