// ── Speaker replay ────────────────────────────────────────────────────────────
//
// `speaker.reassigned` corrections are appended to the record, never applied in place.
// This is the one rule for replaying them over a line's original attribution, shared by the
// record's views, the log page and the overlay so that none of them can name a different
// person for the same line.
//
// A correction applies to one voice, from `from_media_ts` onward when it carries one, and to
// the whole voice when it does not (an operator correction on a voice never split, and every
// record from before the field existed). One diarization id can cover two people — a
// voice-over, then a candidate — and a correction about the candidate must not rename the
// voice-over's lines. Corrections are replayed in seq order; the last one covering a line
// wins.
//
// It also answers whether a line is NAMED: whether its name rests on more than speaking order.
// A line starts as its own `speaker.basis` says (order is a guess; a record from before `basis`
// existed is taken as named, as it was shown). A cue or operator correction names it, the
// displaced half of a system swap does not (where a swap leaves a voice is a guess too), and a
// `speaker.confirmed` names it without moving it. What airs follows this: a guessed name is
// never shown or tallied (owner, 2026-10-14).

import type { MediaTs, SpeakerConfirmedPayload, SpeakerReassignedPayload } from './envelope.ts';

/** Where a correction sits in the record. Optional for a caller that only replays to the end. */
export interface CorrectionAt {
  seq: number;
  media_ts: MediaTs;
}

interface Correction {
  at: CorrectionAt | null;
  from: MediaTs | null;
  /** `undefined` for a confirmation, which names the line and moves nothing. */
  to: string | null | undefined;
  named: boolean;
  /** What made the change: a cue, or `operator`. */
  basis: string;
}

/** A line's speaker after replay. */
export interface LineSpeaker {
  roster_id: string | null;
  /** The name rests on more than speaking order. False for a line bound to nobody. */
  named: boolean;
}

/** Whether a line's own recorded basis names it. Absent (an older record) counts as named. */
export function basisNames(basis: string | undefined): boolean {
  return basis === undefined || (basis !== 'order' && basis !== 'none');
}

/**
 * Whether a claim credited to `picked` (verdict/attribution.ts `claimSpeaker` over its lines)
 * may show that name: every source line credited to that person is named. A claim crediting
 * nobody has no name to show.
 */
export function claimNamed(picked: string | null, lines: readonly LineSpeaker[]): boolean {
  if (picked === null) return false;
  const theirs = lines.filter((l) => l.roster_id === picked);
  return theirs.length > 0 && theirs.every((l) => l.named);
}

export class SpeakerCorrections {
  readonly #byVoice = new Map<number, Correction[]>();

  /** Feed every `speaker.reassigned` payload, in seq order. */
  apply(p: SpeakerReassignedPayload, at?: CorrectionAt): void {
    this.#push(p.diarization_id, {
      at: at ?? null,
      from: p.from_media_ts ?? null,
      to: p.to_roster_id,
      named: p.to_roster_id !== null && p.displaced !== true,
      basis: p.basis ?? 'operator',
    });
  }

  /** Feed every `speaker.confirmed` payload, in seq order, interleaved with `apply`. */
  confirm(p: SpeakerConfirmedPayload, at?: CorrectionAt): void {
    this.#push(p.diarization_id, { at: at ?? null, from: p.from_media_ts ?? null, to: undefined, named: true, basis: p.basis });
  }

  #push(diarizationId: number, c: Correction): void {
    const list = this.#byVoice.get(diarizationId) ?? [];
    list.push(c);
    this.#byVoice.set(diarizationId, list);
  }

  /**
   * The roster id a line resolves to after every correction covering it, or `undefined`
   * when none moves it (the line's own attribution stands).
   */
  resolve(diarizationId: number, mediaTsStart: MediaTs): string | null | undefined {
    let out: string | null | undefined;
    for (const c of this.#covering(diarizationId, mediaTsStart)) if (c.to !== undefined) out = c.to;
    return out;
  }

  /** `resolve`, falling back to the line's original roster id. */
  rosterOf(diarizationId: number, mediaTsStart: MediaTs, original: string | null): string | null {
    const r = this.resolve(diarizationId, mediaTsStart);
    return r === undefined ? original : r;
  }

  /**
   * A line's speaker and whether it is named, from its original attribution, replaying the
   * corrections up to and including seq `uptoSeq` (all of them when omitted; a correction fed
   * without a position counts as before any seq).
   */
  line(
    diarizationId: number,
    mediaTsStart: MediaTs,
    original: { roster_id: string | null; basis?: string | undefined },
    uptoSeq?: number,
  ): LineSpeaker {
    let roster = original.roster_id;
    let named = roster !== null && basisNames(original.basis);
    for (const c of this.#covering(diarizationId, mediaTsStart)) {
      if (uptoSeq !== undefined && c.at !== null && c.at.seq > uptoSeq) break;
      if (c.to !== undefined) roster = c.to;
      named = roster !== null && c.named;
    }
    return { roster_id: roster, named };
  }

  /** Whether any correction or confirmation covers this line. */
  covers(diarizationId: number, mediaTsStart: MediaTs): boolean {
    return !this.#covering(diarizationId, mediaTsStart).next().done;
  }

  /** The first correction after seq `afterSeq` covering this line, with what made it. */
  firstAfter(diarizationId: number, mediaTsStart: MediaTs, afterSeq: number): (CorrectionAt & { basis: string }) | undefined {
    for (const c of this.#covering(diarizationId, mediaTsStart)) {
      if (c.at !== null && c.at.seq > afterSeq) return { ...c.at, basis: c.basis };
    }
    return undefined;
  }

  *#covering(diarizationId: number, mediaTsStart: MediaTs): Generator<Correction> {
    for (const c of this.#byVoice.get(diarizationId) ?? []) {
      if (c.from === null || mediaTsStart >= c.from) yield c;
    }
  }
}
