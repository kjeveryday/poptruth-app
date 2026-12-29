// ── Speaker cues ──────────────────────────────────────────────────────────────
//
// First-voice-heard order is the binder's guess at who is who. This is the evidence that
// can overrule or confirm it, taken from what people say. It exists because the guess
// failed on the first real debate: the moderator spoke first (right), then the candidate
// introduced as "Doctor X" spoke and was bound to the other roster entry, and nothing
// noticed — although the moderator had just said his name and he then said it himself.
// It failed differently on the second run of the same audio: a voice-over took id 0 and
// the first slot, the real moderator became id 1 and was bound to a candidate, and the
// first candidate came back under id 0 — one id covering two people.
//
// Three cues, deliberately unequal:
//
//   self-introduction  "my name is X", "I'm X", "I am X" from a voice, matched to the
//                      roster. Strong: the voice named itself. It binds — or corrects,
//                      which may be a swap — through the same speaker.reassigned path an
//                      operator correction uses, so every track re-attributes as it
//                      already does. Acted on only within a voice's first
//                      SELF_INTRO_MAX_UTTERANCES utterances (counted afresh after the id
//                      has been silent for VOICE_REUSE_GAP_S, since it may then be a
//                      different person): introductions come first, and a later "I'm X"
//                      is as likely a quotation or a diarization slip as news.
//
//   roster             a voice names two or more participants within INTRO_WINDOW_S
//   introduction       ("...doctor X, and congresswoman Y") while itself bound to one of
//                      them. Nobody introduces themselves in the third person next to
//                      their opponent: this voice is the one presenting them, the
//                      moderator. Acts like a self-introduction (a move or a swap onto the
//                      sole moderator entry) but ranks below it. This is what catches a
//                      moderator bound to a candidate before the candidates have spoken.
//
//   moderator address  a moderator-bound voice names a participant, and a different voice
//                      begins a turn within ADDRESS_WINDOW_S. Weak: moderators also thank
//                      the previous speaker, and the ASR mis-attributes the seconds around
//                      a turn change. So one address never moves a binding. If the new voice
//                      already holds that name it corroborates the binding; if it contradicts
//                      a binding nothing else supports, it raises a SUGGESTION for the
//                      operator ("Voice 1 may be X — swap?") and waits to be accepted.
//
//   repeated address   the one case where addresses bind without the operator: a voice with NO
//                      name (its roster slot went by order to someone else, typically a
//                      one-line voice-over) that the moderator hands the floor to by the same
//                      name ADDRESSES_TO_BIND times. On run seven a candidate spoke for half
//                      the debate unnamed because of exactly that. See #countAddress for what
//                      keeps a co-moderator, who also speaks after names are said, out of it.
//
// When a cue changes a binding, the change covers the voice from when it began speaking as
// the person it is now: its first utterance, or its return after VOICE_REUSE_GAP_S of
// silence. Lines before that keep their attribution, so a voice-over and the candidate who
// later came back under the same id are told apart in the record. A voice displaced by a
// swap moves from the same kind of point — the start of its current stretch, or from now if
// it has gone quiet that long — with one exception: a voice pushed off the MODERATOR entry
// moves from now. It held that entry because it spoke before the real moderator, which is a
// voice-over or a cold open far more often than a candidate, and the swap's leftover entry is
// a candidate's: nothing heard says its earlier lines were that candidate's.
//
// Precedence: operator > self-introduction > roster introduction > moderator address >
// order. An operator's binding is never touched; a cue never changes a voice, or displaces
// one, that carries evidence at least as strong; no cue can put two voices on one roster
// entry (the binder guarantees it).
//
// The detector reads the raw ASR text, before the confidence gate, so a suppressed or
// low-confidence utterance still counts: names are exactly what the gate distrusts, and
// exactly what this needs.
//
// Purely mechanical, no model call. The matching (names.ts) is the hard part and is
// deterministic; the one thing a model would add — judging whether "I'm X" is an
// introduction or a quotation — is covered by the first-five-utterances limit, which is
// cheaper, faster, and cannot be wrong at an unlucky moment.
//
// Non-goals: no timers, no I/O, no events (the pipeline emits what this returns), and no
// re-identification of a voice from anything but its words.

import type { BindingEvidence } from '../../core/envelope.ts';
import type { CueConfirmation, CueObservation, CueReassignment, SpeakerCues } from '../types.ts';
import { type RosterNameMatch, RosterNameMatcher } from '../names.ts';
import type { RosterSpeakerBinder } from './binder.ts';

/** A self-introduction counts only among a voice's first N utterances. Initial value. */
export const SELF_INTRO_MAX_UTTERANCES = 5;

/** Seconds between a moderator naming someone and a different voice starting. Initial value. */
export const ADDRESS_WINDOW_S = 15;

/** A voice must name its participants within this many seconds to count as presenting them. Initial value. */
export const INTRO_WINDOW_S = 20;

/** An id silent this long may be a different person when it returns. Initial value. */
export const VOICE_REUSE_GAP_S = 60;

/** Times the moderator must hand an unnamed voice the floor by one name before it binds. Initial value. */
export const ADDRESSES_TO_BIND = 2;

/** Seconds the voice must have spoken since the first of those: an answer, not an interjection. Initial value. */
export const ADDRESS_MIN_ANSWER_S = 20;

/** "Thank you, Doctor X" closes X's turn; it does not hand X the floor. */
const THANKS_RE = /\bthank(?:s|\s+you)\b/i;

const QUOTE_MAX_CHARS = 140;

// ── Detection ─────────────────────────────────────────────────────────────────

const INTRO_RE = /\b(?:my name(?:'s|’s| is)|i am|i'm|i’m)\s+/gi;

export interface NameCue {
  match: RosterNameMatch;
  /** The sentence the name was said in, for the record. */
  quote: string;
}

function sentenceAround(text: string, start: number, end: number): string {
  let from = start;
  while (from > 0 && !/[.!?]/.test(text[from - 1]!)) from--;
  let to = end;
  while (to < text.length && !/[.!?]/.test(text[to]!)) to++;
  if (to < text.length) to++;
  const sentence = text.slice(from, to).trim();
  return sentence.length > QUOTE_MAX_CHARS ? `${sentence.slice(0, QUOTE_MAX_CHARS - 1)}…` : sentence;
}

/**
 * "my name is X" / "I'm X" / "I am X", where X is a roster member. The name has to start
 * right after the introducer (past a title), so "I'm so glad Doctor X is here" is not an
 * introduction, and "I'm X's opponent" is not either.
 */
export function findSelfIntroduction(text: string, matcher: RosterNameMatcher): NameCue | null {
  INTRO_RE.lastIndex = 0;
  let intro: RegExpExecArray | null;
  while ((intro = INTRO_RE.exec(text)) !== null) {
    const nameStart = intro.index + intro[0].length;
    const match = matcher.matchAt(text, nameStart);
    if (!match) continue;
    if (/['’]s$/i.test(match.text)) continue;
    // The name must sit in the same sentence as the introducer.
    if (/[.!?]/.test(text.slice(nameStart, match.start))) continue;
    return { match, quote: sentenceAround(text, intro.index, match.end) };
  }
  return null;
}

/** The participant a moderator named last in this text: "Thank you, A. Next up, B" names B. */
export function lastNamedParticipant(
  text: string,
  matcher: RosterNameMatcher,
  isParticipant: (rosterId: string) => boolean,
): NameCue | null {
  const named = matcher.findAll(text).filter((m) => isParticipant(m.roster_id));
  const last = named[named.length - 1];
  return last ? { match: last, quote: sentenceAround(text, last.start, last.end) } : null;
}

// ── Engine ────────────────────────────────────────────────────────────────────

/** An operator-facing proposal; nothing has changed until it is accepted. */
export interface SpeakerSuggestion {
  id: string;
  diarization_id: number;
  /** The entry the moderator's words point at. */
  roster_id: string;
  evidence_text: string;
  media_ts: number;
}

export interface SpeakerCueEngineOptions {
  binder: RosterSpeakerBinder;
  matcher: RosterNameMatcher;
  /** Where a decision worth a log line goes. Defaults to the console. */
  note?: (message: string) => void;
}

/** Where a binding change for a voice begins, given the entry it is leaving. */
type ChangeStart = (diarizationId: number, leavingRosterId: string | null) => number;

interface Pending {
  roster_id: string;
  evidence_text: string;
  ended_at: number;
}

/** What the moderator's addresses say about a voice nobody has named. */
interface AddressTally {
  roster_id: string;
  count: number;
  /** Seconds the voice has spoken since the first address. */
  spoken_s: number;
  /** Handed the floor under two different names: addresses cannot name this voice. */
  conflicted: boolean;
}

export class SpeakerCueEngine implements SpeakerCues {
  readonly #binder: RosterSpeakerBinder;
  readonly #matcher: RosterNameMatcher;
  readonly #note: (message: string) => void;

  /** Utterances heard per voice, for the self-introduction window. */
  readonly #heard = new Map<number, number>();
  /** When each voice last stopped speaking, to notice an id being reused. */
  readonly #lastEnd = new Map<number, number>();
  /** When each voice began its current stretch: first heard, or back after a long silence. */
  readonly #stretchStart = new Map<number, number>();
  /** Participants each voice has recently named, for the roster-introduction cue. */
  readonly #named = new Map<number, Array<{ roster_id: string; at: number }>>();
  readonly #addressed = new Map<number, AddressTally>();
  /** Participants each voice has ever named. Nobody hands themselves the floor by name. */
  readonly #everNamed = new Map<number, Set<string>>();
  #lastVoice: number | null = null;
  #pending: Pending | null = null;
  /** The cue in the utterance being observed that agreed with the voice's binding, if any. */
  #agreed: { basis: BindingEvidence; quote: string } | null = null;
  readonly #suggestions = new Map<string, { s: SpeakerSuggestion; dismissed: boolean }>();

  constructor(opts: SpeakerCueEngineOptions) {
    this.#binder = opts.binder;
    this.#matcher = opts.matcher;
    this.#note = opts.note ?? ((m) => console.warn(`[speaker-cues] ${m}`));
  }

  observe(o: CueObservation): { reassignments: CueReassignment[]; confirmations: CueConfirmation[] } {
    const voice = o.diarization_id;
    const basisBefore = this.#binder.basisFor(voice);
    this.#agreed = null;
    // An id that went quiet for a long time may be someone else when it returns: the same
    // number covered a voice-over and then a candidate on one real run.
    const lastEnd = this.#lastEnd.get(voice);
    if (lastEnd === undefined || o.media_ts_start - lastEnd > VOICE_REUSE_GAP_S) {
      this.#heard.delete(voice);
      this.#named.delete(voice);
      this.#stretchStart.set(voice, o.media_ts_start);
    }
    const changeStart = (id: number, leaving: string | null): number => {
      if (id !== voice && leaving !== null && this.#isModeratorEntry(leaving)) return o.media_ts_start;
      return this.#changeStart(id, o.media_ts_start);
    };
    this.#lastEnd.set(voice, o.media_ts_end);
    const heard = (this.#heard.get(voice) ?? 0) + 1;
    this.#heard.set(voice, heard);
    const turnStart = this.#lastVoice !== null && this.#lastVoice !== voice;
    this.#lastVoice = voice;

    const changes: CueReassignment[] = [];
    this.#noteForAddresses(voice, o);

    const intro = heard <= SELF_INTRO_MAX_UTTERANCES ? findSelfIntroduction(o.text, this.#matcher) : null;
    if (intro) this.#applySelfIntroduction(voice, intro, changeStart, changes);
    else this.#observeRosterIntroduction(voice, o, changeStart, changes);

    if (this.#binder.isModeratorVoice(voice)) {
      const named = lastNamedParticipant(o.text, this.#matcher, (id) => this.#isParticipant(id));
      if (named) {
        this.#pending = { roster_id: named.match.roster_id, evidence_text: named.quote, ended_at: o.media_ts_end };
      }
    } else if (turnStart && this.#pending) {
      const pending = this.#pending;
      this.#pending = null;
      if (o.media_ts_start - pending.ended_at <= ADDRESS_WINDOW_S) {
        this.#applyAddress(voice, pending, o, changeStart, changes);
      }
    }

    // A cue that agreed with a binding only order had made confirms it: nothing moves, but the
    // name is no longer a guess, for this voice's current stretch.
    const confirmations: CueConfirmation[] = [];
    // Read through a method: the checker narrows the field to its reset value above.
    const agreed = this.#agreedCue();
    const rosterId = this.#binder.bindings().find((b) => b.diarization_id === voice)?.roster_id ?? null;
    if (basisBefore === 'order' && agreed !== null && rosterId !== null && this.#binder.basisFor(voice) !== 'order') {
      confirmations.push({
        diarization_id: voice,
        roster_id: rosterId,
        from_media_ts: this.#stretchStart.get(voice)!,
        basis: agreed.basis,
        evidence_text: agreed.quote,
      });
    }
    return { reassignments: changes, confirmations };
  }

  #agreedCue(): { basis: BindingEvidence; quote: string } | null {
    return this.#agreed;
  }

  stretchStart(diarizationId: number): number | null {
    return this.#stretchStart.get(diarizationId) ?? null;
  }

  /** Proposals still worth the operator's attention, oldest first. */
  suggestions(): SpeakerSuggestion[] {
    const out: SpeakerSuggestion[] = [];
    for (const { s, dismissed } of this.#suggestions.values()) {
      if (!dismissed && this.#stillApplies(s)) out.push(s);
    }
    return out.sort((a, b) => a.media_ts - b.media_ts);
  }

  /** The operator said no. It will not be raised again for this voice and name. */
  dismiss(id: string): boolean {
    const entry = this.#suggestions.get(id);
    if (!entry || entry.dismissed) return false;
    entry.dismissed = true;
    return true;
  }

  reset(): void {
    this.#heard.clear();
    this.#lastEnd.clear();
    this.#stretchStart.clear();
    this.#named.clear();
    this.#addressed.clear();
    this.#everNamed.clear();
    this.#lastVoice = null;
    this.#pending = null;
    this.#suggestions.clear();
    this.#binder.resetEvidence();
  }

  // ── Self-introduction ───────────────────────────────────────────────────────

  #applySelfIntroduction(voice: number, cue: NameCue, changeStart: ChangeStart, out: CueReassignment[]): void {
    const target = cue.match.roster_id;
    const result = this.#binder.bindByEvidence(voice, target, 'self_introduction', changeStart);
    if (result.status === 'refused') {
      this.#note(
        `voice ${voice} introduced itself as ${this.#nameOf(target)} ("${cue.quote}") but the binding was left alone: ${result.reason}`,
      );
      return;
    }
    // A spelling heard from a voice that introduced itself is a spelling to expect again.
    if (cue.match.phonetic) this.#matcher.addAlias(cue.match.text, target);
    if (result.status === 'corroborated') {
      this.#agreed = { basis: 'self_introduction', quote: cue.quote };
      return;
    }
    for (const r of result.reassignments) {
      out.push({ ...r, from_media_ts: r.from_media_ts!, basis: 'self_introduction', evidence_text: cue.quote });
    }
    this.#note(
      `voice ${voice} introduced itself as ${this.#nameOf(target)} ("${cue.quote}"): ` +
        result.reassignments.map((r) => this.#describe(r)).join(', '),
    );
  }

  // ── Roster introduction ─────────────────────────────────────────────────────

  /**
   * A voice that names two or more participants in quick succession while bound to one of
   * them is presenting them, not being one of them. It belongs on the moderator entry.
   * Only when the roster has exactly one moderator entry to move it to, and never in an
   * utterance that is itself a self-introduction.
   */
  #observeRosterIntroduction(
    voice: number,
    o: CueObservation,
    changeStart: ChangeStart,
    out: CueReassignment[],
  ): void {
    const moderatorId = this.#binder.soleModeratorEntryId();
    if (moderatorId === null) return;
    const named = this.#matcher.findAll(o.text).filter((m) => this.#isParticipant(m.roster_id));
    const recent = (this.#named.get(voice) ?? []).filter((n) => o.media_ts_end - n.at <= INTRO_WINDOW_S);
    for (const m of named) recent.push({ roster_id: m.roster_id, at: o.media_ts_end });
    this.#named.set(voice, recent);

    const distinct = new Set(recent.map((n) => n.roster_id));
    if (distinct.size < 2) return;
    const current = this.#binder.bindings().find((b) => b.diarization_id === voice)?.roster_id ?? null;
    const quote = named.length > 0 ? sentenceAround(o.text, named[0]!.start, named[named.length - 1]!.end) : o.text.slice(0, QUOTE_MAX_CHARS);
    if (current === moderatorId) {
      this.#binder.corroborate(voice, 'roster_introduction');
      this.#agreed = { basis: 'roster_introduction', quote };
      return;
    }
    if (current === null || !distinct.has(current)) return;

    const result = this.#binder.bindByEvidence(voice, moderatorId, 'roster_introduction', changeStart);
    if (result.status === 'refused') {
      this.#note(
        `voice ${voice} is presenting ${[...distinct].map((id) => this.#nameOf(id)).join(' and ')} but is bound to ${this.#nameOf(current)}; left alone: ${result.reason}`,
      );
      return;
    }
    if (result.status === 'corroborated') {
      this.#agreed = { basis: 'roster_introduction', quote };
      return;
    }
    for (const r of result.reassignments) {
      out.push({ ...r, from_media_ts: r.from_media_ts!, basis: 'roster_introduction', evidence_text: quote });
    }
    this.#note(
      `voice ${voice} named ${[...distinct].map((id) => this.#nameOf(id)).join(' and ')} in the third person while bound to ${this.#nameOf(current)}, so it is the moderator: ` +
        result.reassignments.map((r) => this.#describe(r)).join(', '),
    );
  }

  // ── Moderator address ───────────────────────────────────────────────────────

  #applyAddress(
    voice: number,
    pending: Pending,
    o: CueObservation,
    changeStart: ChangeStart,
    out: CueReassignment[],
  ): void {
    const current = this.#binder.bindings().find((b) => b.diarization_id === voice);
    if (current?.roster_id === pending.roster_id) {
      this.#binder.corroborate(voice, 'moderator_address');
      this.#agreed = { basis: 'moderator_address', quote: pending.evidence_text };
      return;
    }
    if (this.#binder.isModeratorVoice(voice)) return;
    // Anything better than order already speaks for this voice; one address does not outweigh it.
    if (this.#binder.basisFor(voice) !== 'order' && this.#binder.basisFor(voice) !== 'none') return;
    const settled = this.#countAddress(voice, pending, o);
    if (this.#occupantHasEvidence(pending.roster_id, voice)) return;

    const id = `sug_${voice}_${pending.roster_id}`;
    if (settled && !this.#suggestions.get(id)?.dismissed) {
      const result = this.#binder.bindByEvidence(voice, pending.roster_id, 'moderator_address', changeStart);
      if (result.status === 'applied') {
        for (const r of result.reassignments) {
          out.push({ ...r, from_media_ts: r.from_media_ts!, basis: 'moderator_address', evidence_text: pending.evidence_text });
        }
        this.#note(
          `the moderator handed unnamed voice ${voice} the floor as ${this.#nameOf(pending.roster_id)} ${ADDRESSES_TO_BIND} times ("${pending.evidence_text}"): ` +
            result.reassignments.map((r) => this.#describe(r)).join(', '),
        );
        return;
      }
    }
    if (this.#suggestions.has(id)) return;
    this.#suggestions.set(id, {
      s: { id, diarization_id: voice, roster_id: pending.roster_id, evidence_text: pending.evidence_text, media_ts: o.media_ts_start },
      dismissed: false,
    });
    this.#note(
      `the moderator named ${this.#nameOf(pending.roster_id)} ("${pending.evidence_text}") just before voice ${voice} began, ` +
        `but voice ${voice} is ${this.#nameOf(current?.roster_id ?? null)}; suggested to the operator, nothing changed`,
    );
  }

  /** Keeps what #countAddress needs, for every utterance. */
  #noteForAddresses(voice: number, o: CueObservation): void {
    const tally = this.#addressed.get(voice);
    if (tally) tally.spoken_s += Math.max(0, o.media_ts_end - o.media_ts_start);
    const names = this.#everNamed.get(voice) ?? new Set<string>();
    for (const m of this.#matcher.findAll(o.text)) names.add(m.roster_id);
    this.#everNamed.set(voice, names);
  }

  /**
   * Counts one address towards naming a voice that has no name, and says whether there are
   * now enough. Only an unnamed voice: a voice that already has a slot by order keeps the
   * suggestion path, because moderators also name a candidate while questioning the other.
   *
   * The voice most like an unnamed candidate is an unnamed co-moderator, who also starts
   * speaking just after a candidate is named. What tells them apart: a candidate answers at
   * length, is only ever handed the floor under one name, and does not say that name.
   */
  #countAddress(voice: number, pending: Pending, o: CueObservation): boolean {
    if (this.#binder.basisFor(voice) !== 'none' || THANKS_RE.test(pending.evidence_text)) return false;
    const tally = this.#addressed.get(voice);
    if (!tally) {
      this.#addressed.set(voice, {
        roster_id: pending.roster_id,
        count: 1,
        spoken_s: Math.max(0, o.media_ts_end - o.media_ts_start),
        conflicted: false,
      });
      return false;
    }
    if (tally.roster_id !== pending.roster_id) tally.conflicted = true;
    tally.count++;
    return (
      !tally.conflicted &&
      tally.count >= ADDRESSES_TO_BIND &&
      tally.spoken_s >= ADDRESS_MIN_ANSWER_S &&
      !this.#everNamed.get(voice)?.has(pending.roster_id)
    );
  }

  #occupantHasEvidence(rosterId: string, except: number): boolean {
    const occupant = this.#binder.roster.find((e) => e.id === rosterId)?.bound_diarization_id ?? null;
    if (occupant === null || occupant === except) return false;
    const basis = this.#binder.basisFor(occupant);
    return basis !== 'order' && basis !== 'none';
  }

  #stillApplies(s: SpeakerSuggestion): boolean {
    const current = this.#binder.bindings().find((b) => b.diarization_id === s.diarization_id);
    if (!current || current.roster_id === s.roster_id) return false;
    const basis = this.#binder.basisFor(s.diarization_id);
    if (basis !== 'order' && basis !== 'none') return false;
    return !this.#occupantHasEvidence(s.roster_id, s.diarization_id);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /**
   * Where a binding change for `id` begins, decided while observing a line that starts at
   * `now`: the start of the voice's current stretch, or `now` when it has none — never
   * heard, or silent longer than VOICE_REUSE_GAP_S, so its next words may be someone else's.
   */
  #changeStart(id: number, now: number): number {
    const lastEnd = this.#lastEnd.get(id);
    const start = this.#stretchStart.get(id);
    if (lastEnd === undefined || start === undefined || now - lastEnd > VOICE_REUSE_GAP_S) return now;
    return start;
  }

  #describe(r: { diarization_id: number; from_roster_id: string | null; to_roster_id: string | null; from_media_ts?: number }): string {
    const from = r.from_media_ts === undefined ? '' : ` from ${r.from_media_ts.toFixed(1)}s`;
    return `voice ${r.diarization_id} ${this.#nameOf(r.from_roster_id)} -> ${this.#nameOf(r.to_roster_id)}${from}`;
  }

  #isModeratorEntry(rosterId: string): boolean {
    return this.#binder.roster.find((e) => e.id === rosterId)?.role === 'moderator';
  }

  #isParticipant(rosterId: string): boolean {
    return this.#binder.roster.find((e) => e.id === rosterId)?.role === 'participant';
  }

  #nameOf(rosterId: string | null): string {
    if (rosterId === null) return 'nobody';
    return this.#binder.roster.find((e) => e.id === rosterId)?.name ?? rosterId;
  }
}
