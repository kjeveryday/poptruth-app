// ── Rolling window assembly ───────────────────────────────────────────────────
//
// PRD verdict-track.md §3.1 rule 3, §4.2 rule 4, §5.2 rules 4-5, §6. Ported
// from service-worker-ex.js's onNewSentence()/resetWindow() — same trigger
// conditions (every WINDOW_SIZE-th utterance, or a speaker change with at
// least two buffered), same rolling WINDOW_KEEP buffer that is never cleared
// on flush, same "dominant speaker = most frequent in the last WINDOW_SIZE
// utterances, ties won by first-seen" computation.
//
// What's different from the extension, and why:
//   - Each window says which of its lines are NEW since the previous window
//     (ClaimWindow.new_from). The rolling buffer still carries WINDOW_KEEP lines of
//     context, but a line is presented as something to extract from exactly once;
//     the extension (and this port until now) presented each line four times.
//   - Suppressed utterances (§3.1 rule 2) are dropped before they ever touch
//     the buffer or the flush counters — "evaluating a claim built on
//     mis-transcribed numbers is the worst failure this system has."
//   - Speaker identity comes from the roster (WindowedUtterance.speaker_roster_id,
//     bound upstream by the speaker binder), never from title-parsing or
//     model inference. There is no parseSpeakersFromTitle() equivalent here.
//   - opponent_label is derived from every distinct roster id this assembler
//     has seen speak (a small session-scoped map), rather than the
//     extension's speakerIdToName / title-parsed fallback chain — the roster
//     already gives us confirmed names, so there is no "unconfirmed" tier to
//     fall back through.
//
// Non-goals: no dedup (moved to the session record, PRD §3.7 — this module
// never held a duplicate index), no per-window delivery-style accumulator of
// any kind (deleted outright, PRD §4.1 — this module carries nothing but
// text, speaker attribution, and timing per utterance),
// no bus wiring (the caller feeds utterances in; whether they come from a
// SessionBus subscription or a test fixture is not this module's concern).

import type { Envelope, MediaTs } from '../core/envelope.ts';
import type { ClaimWindow, WindowedUtterance } from './types.ts';
import { WINDOW_KEEP, WINDOW_SIZE } from './types.ts';
import { isModeratorSpeaker } from './attribution.ts';

export { WINDOW_KEEP, WINDOW_SIZE } from './types.ts';
export { isModeratorLabel, isModeratorSpeaker } from './attribution.ts';

// ── Input shape ───────────────────────────────────────────────────────────────

/**
 * What the assembler consumes per finalized utterance. Mirrors
 * UtterancePayload's relevant fields plus the event id, rather than taking a
 * full Envelope<'utterance'> directly — keeps this module testable without
 * constructing bus envelopes. Use fromUtteranceEvent() to bridge from the bus.
 */
export interface IncomingUtterance {
  event_id: string;
  text: string;
  speaker_roster_id: string | null;
  speaker_label: string;
  media_ts_start: MediaTs;
  media_ts_end: MediaTs;
  /** §3.1 rule 2 — utterances with suppressed: true are skipped entirely. */
  suppressed: boolean;
}

/** Bridge from a live `utterance` bus event to what push() wants. */
export function fromUtteranceEvent(event: Envelope<'utterance'>): IncomingUtterance {
  return {
    event_id: event.id,
    text: event.payload.text,
    speaker_roster_id: event.payload.speaker.roster_id,
    speaker_label: event.payload.speaker.label,
    media_ts_start: event.payload.media_ts_start,
    media_ts_end: event.payload.media_ts_end,
    suppressed: event.payload.suppressed,
  };
}

// ── Dominant speaker ─────────────────────────────────────────────────────────
//
// CONTEXT ONLY — not attribution. The dominant speaker is "who holds the
// floor right now": it feeds the "Current speaker" line and pronoun resolution.
// It is NOT who said any given claim. §6 originally had a claim attributed to
// the window's dominant speaker "as the extension does today"; that credited a
// claim lifted from an older line to whoever spoke most of the last four. A
// claim's speaker is the speaker of the lines it came from (attribution.ts).
//
// Ported logic: count roster ids
// over the *last WINDOW_SIZE* utterances of the buffer (not the whole
// WINDOW_KEEP rolling context), highest count wins, ties go to whichever
// speaker was seen first — a Map preserves insertion order, so a strict `>`
// comparison while iterating gives us that for free. (The original used a
// plain JS object keyed by small integer speaker ids, which V8 silently
// reorders to ascending numeric order on iteration — a real difference from
// insertion order, but one that only bites with integer-like keys. Our roster
// ids are opaque strings like "spk_01J8X2B1", so that reordering doesn't
// apply and a Map is the faithful equivalent, not a behavior change.)

export interface DominantSpeaker {
  id: string | null;
  /** "Unknown" when no utterance in the slice carries a bound roster id — matches
   *  SpeakerAttribution's own convention for off-roster voices (core/envelope.ts). */
  label: string;
}

export function computeDominantSpeaker(slice: readonly WindowedUtterance[]): DominantSpeaker {
  const counts = new Map<string, number>();
  const labelOf = new Map<string, string>();

  for (const u of slice) {
    if (u.speaker_roster_id === null) continue;
    counts.set(u.speaker_roster_id, (counts.get(u.speaker_roster_id) ?? 0) + 1);
    labelOf.set(u.speaker_roster_id, u.speaker_label);
  }

  let bestId: string | null = null;
  let bestCount = -1;
  for (const [id, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestId = id;
    }
  }

  return { id: bestId, label: bestId !== null ? (labelOf.get(bestId) ?? 'Unknown') : 'Unknown' };
}

/**
 * The other participant known to this session, distinct from the dominant
 * speaker — feeds ClaimWindow.opponent_label, which pronouns.ts uses to
 * resolve dismissive third-person framing ("coming from someone who...").
 * `knownSpeakers` accumulates across the whole session (see #speakerLabels
 * below), not just the current window, so pronoun resolution still works
 * when the opponent hasn't spoken in the last few utterances.
 *
 * A moderator is never the opponent: the moderator speaks first in a debate,
 * so without this the first voice that is not the dominant speaker was the
 * moderator, and "you were convicted" from a candidate was rewritten to name
 * the moderator. A moderator has no opponent either.
 *
 * Who is a moderator comes from the roster's roles (`moderatorIds`) so a moderator
 * listed under a personal name is recognised; the "Moderator" label is the fallback
 * when no roster was supplied.
 */
export function computeOpponentLabel(
  dominantId: string | null,
  knownSpeakers: ReadonlyMap<string, string>,
  moderatorIds?: ReadonlySet<string>,
): string | null {
  if (dominantId === null) return null;
  const dominantLabel = knownSpeakers.get(dominantId);
  if (dominantLabel !== undefined && isModeratorSpeaker(dominantId, dominantLabel, moderatorIds)) return null;
  for (const [id, label] of knownSpeakers) {
    if (id !== dominantId && !isModeratorSpeaker(id, label, moderatorIds)) return label;
  }
  return null;
}

// ── Assembler ─────────────────────────────────────────────────────────────────

/**
 * How long a finalized line may wait for three more before it is evaluated anyway (ms).
 *
 * MEASURED 2026-10-13: the slowest verdict of the first real debate took 41 s from the claim
 * being spoken, and 17.3 s of that was the assembler waiting for a fourth utterance: the
 * claim's line was emitted at 22:38:00.8, two short lines followed within six seconds, and
 * the fourth was an eleven-second sentence that only finished at 22:38:18.1. Nothing was
 * wrong with the claim or the models; the window was simply not full. A debate has long
 * answers, and a count of sentences is not a measure of time.
 *
 * Seven seconds is longer than a normal gap between utterances (about 1-5 s in that run), so
 * mid-answer lines still tend to arrive in a full window, and short enough that a line never
 * waits much longer than the fast pass itself takes. Initial value, unmeasured on the
 * outcome: a flush that fires early evaluates fewer new lines per call (more Haiku calls),
 * and a claim whose words straddle the flush point is split across two windows, so its
 * second half is judged without the first as "new" (the first stays visible as context).
 * 0 disables the timer: windows close on count or speaker change only, as before.
 */
export const WINDOW_MAX_WAIT_MS = 7_000;

/** Timer functions, injectable so a test can drive time. */
export interface WindowTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: WindowTimers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    // A pending flush must never be the thing that keeps the process alive.
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface ClaimWindowAssemblerDeps {
  /** Called synchronously whenever a window is ready to evaluate. */
  onWindow: (window: ClaimWindow) => void;
  /** See WINDOW_MAX_WAIT_MS. Default: no timer (the count/speaker triggers only). */
  maxWaitMs?: number;
  timers?: WindowTimers;
  /** Roster ids whose role is moderator. Omit when the roster is unknown; the "Moderator"
   *  label is then the only signal (isModeratorSpeaker). */
  moderatorIds?: readonly string[];
}

export class ClaimWindowAssembler {
  readonly #onWindow: (window: ClaimWindow) => void;
  readonly #moderatorIds: ReadonlySet<string> | undefined;
  readonly #maxWaitMs: number;
  readonly #timers: WindowTimers;
  /** Armed while there are lines not yet delivered; fires a flush when the oldest has waited long enough. */
  #waitTimer: unknown = null;

  /** Rolling context buffer, capped at WINDOW_KEEP. Never cleared on flush —
   *  it is genuinely a sliding window, matching the extension's sentenceWindow. */
  #buffer: WindowedUtterance[] = [];

  /** Total non-suppressed utterances ever pushed. Drives the every-4th trigger;
   *  unlike the buffer, this never shrinks, matching the extension's sentenceCount. */
  #pushedCount = 0;

  /** `#pushedCount` at the last window handed out. Lines pushed after that are NEW to
   *  the next window; lines before it are context the model has already been shown. */
  #deliveredCount = 0;

  #lastSpeakerId: string | null = null;

  /** roster id → label, accumulated for the life of the session. Powers
   *  opponent_label (see computeOpponentLabel above). */
  readonly #speakerLabels = new Map<string, string>();

  constructor(deps: ClaimWindowAssemblerDeps) {
    this.#onWindow = deps.onWindow;
    this.#moderatorIds = deps.moderatorIds === undefined ? undefined : new Set(deps.moderatorIds);
    this.#maxWaitMs = deps.maxWaitMs ?? 0;
    this.#timers = deps.timers ?? REAL_TIMERS;
  }

  /** Cancels the pending time-based flush. Safe to call at any time. */
  stopTimer(): void {
    if (this.#waitTimer !== null) {
      this.#timers.clearTimeout(this.#waitTimer);
      this.#waitTimer = null;
    }
  }

  /**
   * Starts the clock on the oldest undelivered line, once. A later line does not restart it:
   * the point is that no line waits longer than maxWaitMs, however many arrive behind it.
   */
  #armTimer(): void {
    if (this.#maxWaitMs <= 0 || this.#waitTimer !== null) return;
    if (this.#pushedCount <= this.#deliveredCount) return;
    this.#waitTimer = this.#timers.setTimeout(() => {
      this.#waitTimer = null;
      this.#tryFlush();
      // A flush that declined (one line of context only) leaves lines undelivered: keep the
      // clock running for them rather than waiting for the next push to notice.
      this.#armTimer();
    }, this.#maxWaitMs);
  }

  /** Feed one finalized utterance. Suppressed utterances are dropped before
   *  anything else runs (§3.1 rule 2) — they never enter the buffer, never
   *  count toward the every-4th trigger, and never break a speaker run. */
  push(utterance: IncomingUtterance): void {
    if (utterance.suppressed) return;

    const speakerId = utterance.speaker_roster_id;

    // §5.2 rule 4 — flush on speaker change with at least two buffered.
    // Skipped when the previous push already landed on a periodic-flush
    // boundary (pushedCount % WINDOW_SIZE === 0): that flush just ran and
    // already covers everything up to this point, so firing again here
    // would be a redundant double-flush. Ported verbatim from
    // onNewSentence()'s `sentenceCount % WINDOW_SIZE !== 0` guard.
    const justFlushedPeriodically = this.#pushedCount % WINDOW_SIZE === 0;
    if (
      this.#lastSpeakerId !== null &&
      speakerId !== null &&
      speakerId !== this.#lastSpeakerId &&
      !justFlushedPeriodically &&
      this.#buffer.length >= 2
    ) {
      this.#tryFlush();
    }
    this.#lastSpeakerId = speakerId;

    if (speakerId !== null) this.#speakerLabels.set(speakerId, utterance.speaker_label);

    const windowed: WindowedUtterance = {
      event_id: utterance.event_id,
      text: utterance.text,
      speaker_roster_id: speakerId,
      speaker_label: utterance.speaker_label,
      media_ts_start: utterance.media_ts_start,
      media_ts_end: utterance.media_ts_end,
    };
    this.#buffer.push(windowed);
    if (this.#buffer.length > WINDOW_KEEP) this.#buffer.shift();
    this.#pushedCount++;

    // §4.2 rule 4 / §5.2 rule 4 — assemble on every fourth finalized utterance.
    if (this.#pushedCount % WINDOW_SIZE === 0) {
      this.#tryFlush();
    }
    this.#armTimer();
  }

  /**
   * Force whatever is currently buffered to flush, subject to the same §6
   * "one utterance is not enough context" guard as every other trigger.
   * Not part of the extension's behavior — added so a session boundary can
   * drain a partial window instead of silently dropping trailing claims.
   */
  flush(): void {
    this.#tryFlush();
  }

  /** Drop all buffered state. For session boundaries and test isolation. */
  reset(): void {
    this.stopTimer();
    this.#buffer = [];
    this.#pushedCount = 0;
    this.#deliveredCount = 0;
    this.#lastSpeakerId = null;
    this.#speakerLabels.clear();
  }

  #tryFlush(): void {
    // §6: "Window flushes with one utterance is SKIPPED — not enough context."
    // Unreachable via the automatic triggers above (the periodic trigger only
    // ever fires with buffer.length >= WINDOW_SIZE, and the speaker-change
    // trigger already requires buffer.length >= 2 as a precondition) but kept
    // as an explicit guard for the manual flush() path.
    if (this.#buffer.length < 2) return;

    // Nothing new since the last window (a manual flush right after a periodic one):
    // every line has already been evaluated, and a window of pure context would only
    // invite the model to extract from lines it has seen.
    const newCount = Math.min(this.#pushedCount - this.#deliveredCount, this.#buffer.length);
    if (newCount <= 0) return;

    const recent = this.#buffer.slice(-WINDOW_SIZE);
    const dominant = computeDominantSpeaker(recent);
    const opponentLabel = computeOpponentLabel(dominant.id, this.#speakerLabels, this.#moderatorIds);

    const first = this.#buffer[0];
    const last = this.#buffer[this.#buffer.length - 1];
    if (!first || !last) return; // unreachable given the length guard above

    const window: ClaimWindow = {
      utterances: [...this.#buffer],
      new_from: this.#buffer.length - newCount,
      dominant_roster_id: dominant.id,
      dominant_label: dominant.label,
      opponent_label: opponentLabel,
      ...(this.#moderatorIds !== undefined ? { moderator_roster_ids: [...this.#moderatorIds] } : {}),
      media_ts_start: first.media_ts_start,
      media_ts_end: last.media_ts_end,
    };
    this.#deliveredCount = this.#pushedCount;
    this.stopTimer();
    this.#onWindow(window);
  }
}
