// ── Unconfirmed attribution ───────────────────────────────────────────────────
//
// Names are a guess until a cue fires. First-voice-heard order binds every voice the moment
// it is heard, so a claim can name a person before anything in the transcript (or the
// operator) has said that voice is them. On one real run the moderator and a candidate were
// swapped for the first 84.6 s, and another candidate carried the wrong name until he
// introduced himself at 118.9 s; a claim in that window would have aired under the wrong
// name with nothing in the record to say so.
//
// This marks such claims. It does not change what airs — holding or suppressing claims from
// unconfirmed voices is a product decision, not this file's. It answers one question per
// `verdict` / `claim.unrated`: did the person the claim names get that name, for the lines
// the claim was drawn from, from speaking order alone?
//
// The answer is taken when the claim is emitted, from the binding as it stands for each
// source line: if the voice's current binding covers the line (binder.currentFor), what it
// rests on now — so an introduction that confirmed the voice after the line was spoken but
// before the claim was attributed counts — and otherwise what the line itself recorded.
//
// Non-goals: no events emitted here (the caller emits `claim.speaker_unconfirmed`), no
// timers, and no opinion on claims that name nobody.

import type { ClaimSpeakerUnconfirmedPayload, Envelope, MediaTs } from '../../core/envelope.ts';
import type { RosterSpeakerBinder } from './binder.ts';

/** Utterances remembered for tracing a claim's sources. A claim draws on recent lines. */
const LINE_INDEX_MAX = 4000;

interface Line {
  diarization_id: number;
  roster_id: string | null;
  media_ts: MediaTs;
  /** Absent only on a hand-built utterance; treated as a guess. */
  basis: string | undefined;
}

export class UnconfirmedAttributionWatch {
  readonly #binder: RosterSpeakerBinder;
  readonly #lines = new Map<string, Line>();

  constructor(binder: RosterSpeakerBinder) {
    this.#binder = binder;
  }

  noteUtterance(evt: Envelope<'utterance'>): void {
    const s = evt.payload.speaker;
    this.#lines.set(evt.id, {
      diarization_id: s.diarization_id,
      roster_id: s.roster_id,
      media_ts: evt.payload.media_ts_start,
      basis: s.basis,
    });
    if (this.#lines.size > LINE_INDEX_MAX) {
      const oldest = this.#lines.keys().next().value;
      if (oldest !== undefined) this.#lines.delete(oldest);
    }
  }

  /** The mark for a claim, or null when its named speaker rests on more than order (or it names nobody). */
  check(
    targetId: string,
    targetType: ClaimSpeakerUnconfirmedPayload['target_type'],
    claim: { speaker_roster_id: string | null; source_utterance_ids: readonly string[] },
  ): ClaimSpeakerUnconfirmedPayload | null {
    const named = claim.speaker_roster_id;
    if (named === null) return null;
    const voices = new Set<number>();
    for (const id of claim.source_utterance_ids ?? []) {
      const line = this.#lines.get(id);
      if (!line) continue;
      const now = this.#binder.currentFor(line.diarization_id, line.media_ts);
      const rosterId = now ? now.roster_id : line.roster_id;
      const basis = now ? now.basis : (line.basis ?? 'order');
      if (rosterId === named && basis === 'order') voices.add(line.diarization_id);
    }
    if (voices.size === 0) return null;
    return {
      target_id: targetId,
      target_type: targetType,
      speaker_roster_id: named,
      diarization_ids: [...voices].sort((a, b) => a - b),
    };
  }
}
