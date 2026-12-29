// ── Evaluation trigger — §4.2 ─────────────────────────────────────────────────
//
// Decides WHEN a turn gets evaluated. Wires transcript ingestion
// (transcript.ts) and turn-boundary bookkeeping to a session's bus, mirroring
// how server/src/producer/policy-engine.ts wires the policy engine — a
// complete, self-contained component, not a helper another file has to drive
// by hand.
//
// Three rules from §4.2:
//   4. Fires on turn.changed — a completed turn is evaluated against the full
//      preceding transcript. Straw man and whataboutism are things one
//      speaker does to another, so the turn transition is the semantically
//      correct unit.
//   5. A turn exceeding 120s without a speaker change fires anyway, so a long
//      monologue is not invisible. It keeps firing every further 120s of
//      continued monologue — one silent 10-minute speech is exactly the
//      failure mode this rule exists to prevent.
//   6. Turns under 10 words are skipped — not enough there to distort
//      anything.
//
// Plus one the PRD did not state: the turn still OPEN when the session ends has no
// following turn.changed to close it, so without an explicit flush the last thing said
// is never evaluated. stop() flushes before it detaches.
//
// Non-goals: no lens calls, no span verification, no confidence scoring —
// this file only decides when to call `onTurn`; lenses.ts (via whatever
// wires it to `onTurn`) decides what happens next.

import type { SessionBus } from '../core/bus.ts';
import type { Envelope } from '../core/envelope.ts';
import { ingestUtterance, type RhetoricTranscriptMemory } from './transcript.ts';
import { TURN_MAX_SECONDS, TURN_MIN_WORDS, type TranscriptEntry, type TriggeredTurn } from './types.ts';

function countWords(entries: readonly TranscriptEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    const trimmed = entry.text.trim();
    if (trimmed.length === 0) continue;
    total += trimmed.split(/\s+/).length;
  }
  return total;
}

export interface RhetoricTriggerOptions {
  onDefect?: (detail: string) => void;
  /** A turn closed under TURN_MIN_WORDS (rule 6): never evaluated, reported so it leaves a trace. */
  onShortTurn?: (turn: TriggeredTurn) => void;
}

export interface RhetoricTrigger {
  /**
   * Fires the turn that is still open, if it qualifies, and starts the next one empty.
   * Idempotent: a second call with nothing new open fires nothing.
   */
  flush(): void;
  /** Flushes the open turn, then detaches both bus subscriptions. Idempotent. */
  stop(): void;
}

/**
 * Wires turn-firing to a session bus. Every non-suppressed `utterance` is
 * appended to `memory` (via transcript.ts's ingestUtterance) as it arrives;
 * `onTurn` fires once per qualifying turn boundary, per rules 4-6 above.
 */
export function attachRhetoricTrigger(
  bus: SessionBus,
  memory: RhetoricTranscriptMemory,
  onTurn: (turn: TriggeredTurn) => void,
  options: RhetoricTriggerOptions = {},
): RhetoricTrigger {
  const onDefect = options.onDefect ?? (() => {});
  const onShortTurn = options.onShortTurn ?? (() => {});

  let haveSpeaker = false;
  let currentSpeakerRosterId: string | null = null;
  // Empty string is the "label not yet known for this turn" sentinel — the
  // roster id for a new turn arrives on turn.changed, but the label only
  // arrives with that turn's first utterance.
  let currentSpeakerLabel = '';
  let turnEntries: TranscriptEntry[] = [];
  let turnStartMediaTs: number | null = null;

  function resetTurn(rosterId: string | null, label: string, startTs: number): void {
    currentSpeakerRosterId = rosterId;
    currentSpeakerLabel = label;
    turnEntries = [];
    turnStartMediaTs = startTs;
    haveSpeaker = true;
  }

  function fireIfQualifying(reason: TriggeredTurn['reason'], endTs: number): void {
    if (turnEntries.length === 0) return;
    const wordCount = countWords(turnEntries);

    const turn: TriggeredTurn = {
      entries: [...turnEntries],
      speaker_roster_id: currentSpeakerRosterId,
      speaker_label: currentSpeakerLabel,
      word_count: wordCount,
      media_ts_start: turnStartMediaTs ?? endTs,
      media_ts_end: endTs,
      reason,
    };

    const short = wordCount < TURN_MIN_WORDS; // rule 6
    try {
      if (short) onShortTurn(turn);
      else onTurn(turn);
    } catch (error) {
      onDefect(`[rhetoric/trigger] ${short ? 'onShortTurn' : 'onTurn'} threw: ${String(error)}`);
    }
  }

  const offUtterance = bus.on('utterance', (event: Envelope<'utterance'>) => {
    const entry = ingestUtterance(memory, event);
    if (!entry) return; // suppressed (§3.1) — excluded from evaluation too

    if (!haveSpeaker) {
      // First utterance of the session, before any turn.changed has told us
      // who is speaking.
      resetTurn(entry.speaker_roster_id, entry.speaker_label, entry.media_ts);
    } else if (currentSpeakerLabel === '') {
      // First utterance since the last turn.changed — now we know the label.
      currentSpeakerLabel = entry.speaker_label;
    }

    turnEntries.push(entry);

    // Rule 5: fire on a monologue crossing TURN_MAX_SECONDS even without a
    // speaker change, then re-window so a monologue that keeps going keeps
    // getting evaluated rather than firing once and going dark.
    const start = turnStartMediaTs ?? entry.media_ts;
    if (entry.media_ts - start > TURN_MAX_SECONDS) {
      fireIfQualifying('max_duration', entry.media_ts);
      resetTurn(currentSpeakerRosterId, currentSpeakerLabel, entry.media_ts);
    }
  });

  const offTurnChanged = bus.on('turn.changed', (event: Envelope<'turn.changed'>) => {
    if (haveSpeaker && event.payload.from_roster_id !== currentSpeakerRosterId) {
      onDefect(
        `[rhetoric/trigger] turn.changed.from_roster_id (${String(event.payload.from_roster_id)}) ` +
          `does not match the speaker this trigger was tracking (${String(currentSpeakerRosterId)}) — ` +
          `finalizing the tracked turn anyway.`,
      );
    }
    fireIfQualifying('turn_changed', event.media_ts);
    resetTurn(event.payload.to_roster_id, '', event.media_ts);
  });

  function flush(): void {
    const last = turnEntries.at(-1);
    if (last === undefined) return;
    fireIfQualifying('session_end', last.media_ts);
    // Whether or not it qualified, it has been dealt with — a second flush must not
    // fire it again.
    turnEntries = [];
  }

  let stopped = false;
  return {
    flush,
    stop(): void {
      if (stopped) return;
      stopped = true;
      flush();
      offUtterance();
      offTurnChanged();
    },
  };
}
