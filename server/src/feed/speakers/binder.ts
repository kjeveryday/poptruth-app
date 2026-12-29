// ── Speaker binder ────────────────────────────────────────────────────────────
//
// Maps diarization ids (opaque, provider-assigned voice clusters) onto roster
// entries, per prds/live-event-feed.md §4.4 (binding), §4.5 (turn boundaries),
// and the §5 edge-case table.
//
// Non-goals, deliberately: no I/O, no event emission (the caller emits
// speaker.bound / speaker.reassigned / turn.changed using the values this class
// returns), no timers (turn changes are speaker-change-only, rule 20), and no
// suppression (off-roster labeling is a display decision, never a filter —
// every utterance flows downstream regardless of binding state).
//
// This is pure logic. It is the most thoroughly tested file in the feed.

import type {
  BindingBasis,
  BindingEvidence,
  BindingProvenance,
  MediaTs,
  RosterEntry,
  SpeakerAttribution,
} from '../../core/envelope.ts';
import type { BindResult, ReassignResult, SpeakerBinder } from '../types.ts';

export type { BindingBasis };

/** How much each kind of evidence weighs. A cue may only change what carries less than it. */
const EVIDENCE_RANK: Record<BindingEvidence, number> = {
  self_introduction: 3,
  roster_introduction: 2,
  moderator_address: 1,
};

function strongestRank(evidence: ReadonlySet<BindingEvidence>): number {
  let best = 0;
  for (const e of evidence) best = Math.max(best, EVIDENCE_RANK[e]);
  return best;
}

/** Internal record of how a diarization id currently maps onto the roster. */
interface Binding {
  rosterId: string | null;
  provenance: BindingProvenance;
  /** What the transcript has said in favour of this binding. Cleared whenever the binding moves. */
  evidence: Set<BindingEvidence>;
  /**
   * The media time this binding took effect from, when it does not cover the whole voice.
   * Null for a binding made on first appearance (it covers everything the voice said). A
   * cue sets it: one id can cover two people, and evidence about the second is not evidence
   * about the first. Every later correction of this binding applies from the same point.
   */
  since: MediaTs | null;
}

/** Why a cue was not acted on. The evidence already there stands. */
export type EvidenceRefusal =
  | 'operator'
  | 'occupant_operator'
  /** The voice already has evidence at least as strong, for a different entry. */
  | 'voice_stronger'
  /** The voice holding the target entry has evidence at least as strong. */
  | 'occupant_stronger'
  | 'unknown_roster';

export type EvidenceBindResult =
  | { status: 'applied'; reassignments: ReassignResult['reassignments'] }
  /** The voice already held that entry; the introduction only confirmed it. */
  | { status: 'corroborated' }
  | { status: 'refused'; reason: EvidenceRefusal };

function basisOf(b: Binding): BindingBasis {
  if (b.provenance === 'operator') return 'operator';
  if (b.rosterId === null) return 'none';
  if (b.evidence.has('self_introduction')) return 'self_introduction';
  if (b.evidence.has('roster_introduction')) return 'roster_introduction';
  if (b.evidence.has('moderator_address')) return 'moderator_address';
  return 'order';
}

export class RosterSpeakerBinder implements SpeakerBinder {
  #roster: RosterEntry[] = [];
  #running = false;

  readonly #bindings = new Map<number, Binding>();
  /** diarization id → utterances emitted while attributed to it. For rule 17's retroactivity. */
  readonly #recorded = new Map<number, Array<{ event_id: string; media_ts: MediaTs }>>();

  #lastRosterId: string | null = null;

  get roster(): readonly RosterEntry[] {
    return this.#roster;
  }

  get lastRosterId(): string | null {
    return this.#lastRosterId;
  }

  /**
   * Marks the session as running. After this, setRoster rejects (PRD 3.5:
   * updateRoster is pre-event only). A boolean flag flipped once by the session
   * lifecycle owner, rather than threading a "running" argument through every
   * call, since nothing else in this class needs to know why the roster is
   * frozen — only that it is.
   */
  freeze(): void {
    this.#running = true;
  }

  // ── Roster management ─────────────────────────────────────────────────────

  setRoster(roster: RosterEntry[]): void {
    if (this.#running) {
      throw new Error(
        '[speaker-binder] setRoster rejected: session is running (PRD 3.5, updateRoster is pre-event only)',
      );
    }
    // Own copies so external mutation of the caller's array/objects can't
    // silently desync #bindings from #roster.
    this.#roster = roster.map((entry) => ({ ...entry }));
  }

  /**
   * Every diarization id heard so far and what it is currently bound to, in
   * ascending diarization-id order. Read-only: this is what the operator page shows
   * so a wrong first-voice-heard binding can be seen (and then corrected through
   * `reassign`). Unbound voices (roster exhausted, or deliberately unbound by the
   * operator) are included with `roster_id: null` — they are exactly the ones an
   * operator may need to assign.
   */
  bindings(): Array<{
    diarization_id: number;
    roster_id: string | null;
    provenance: BindingProvenance;
    basis: BindingBasis;
  }> {
    return [...this.#bindings.entries()]
      .sort(([a], [b]) => a - b)
      .map(([diarizationId, b]) => ({
        diarization_id: diarizationId,
        roster_id: b.rosterId,
        provenance: b.provenance,
        basis: basisOf(b),
      }));
  }

  // ── Binding (PRD 4.4) ──────────────────────────────────────────────────────

  attribute(diarizationId: number): BindResult {
    const existing = this.#bindings.get(diarizationId);
    if (existing) {
      // Repeat appearance. Rule 15's binding only fires "the first time" a
      // diarization id appears — never rebind, never recompute provenance.
      // (An operator-touched binding must never be downgraded back to "auto":
      // since we never re-derive provenance here, it can't be.)
      return { attribution: this.#deriveAttribution(diarizationId, existing) };
    }

    // First appearance. Rule 15: bind to the next unbound roster entry, in
    // roster array order.
    const nextEntry = this.#roster.find((e) => e.bound_diarization_id === null);

    if (nextEntry) {
      nextEntry.bound_diarization_id = diarizationId;
      const binding: Binding = { rosterId: nextEntry.id, provenance: 'auto', evidence: new Set(), since: null };
      this.#bindings.set(diarizationId, binding);
      return {
        attribution: this.#deriveAttribution(diarizationId, binding),
        bound: { diarization_id: diarizationId, roster_id: nextEntry.id, method: 'auto' },
      };
    }

    // Rule 16: roster exhausted (or empty, §5). Off-roster — never overwrites
    // an existing binding, because we only reach here when none was free.
    const binding: Binding = { rosterId: null, provenance: 'unbound', evidence: new Set(), since: null };
    this.#bindings.set(diarizationId, binding);
    // No `bound` — BindResult.bound.roster_id is a real roster entry id
    // (SpeakerBoundPayload requires one), and Unknown/Moderator isn't one.
    // speaker.bound is only for actual roster bindings.
    return { attribution: this.#deriveAttribution(diarizationId, binding) };
  }

  /**
   * Rule 18 ambiguity — read carefully, this is a label decision, not a binding
   * decision:
   *
   *   "Off-roster voices are labeled Moderator when the roster has an unbound
   *   moderator entry, otherwise Unknown."
   *
   * Taken literally alongside rule 15 ("the first time each diarization id
   * appears it binds to the next unbound roster entry IN ORDER", no role
   * matching) this looks unreachable: exhaustion (rule 16, the only way to
   * reach "off-roster") requires *every* roster entry — including any
   * moderator entry — to already be bound. So at the instant an id first goes
   * off-roster, an unbound moderator entry cannot simultaneously exist.
   *
   * Resolution: the off-roster label is not decided once at bind time and
   * cached — it is derived live, from current roster state, on every
   * attribute() call. This makes rule 18 reachable through rule 17
   * (reassignment): if the operator later reassigns the moderator's roster
   * entry away (to null, or via a swap), that entry becomes unbound again,
   * and any diarization id that is *currently* off-roster — one that was
   * already labeled Unknown, or a brand-new one that never finds a free slot
   * — is now labeled Moderator on its next utterance. Per the task's explicit
   * instruction, this label swap never sets roster_id and never creates a
   * binding: an off-roster id stays off-roster (roster_id: null) unless it
   * *actually* binds via rule 15 (first appearance) or rule 17 (explicit
   * operator reassignment). Label and binding are independent facts.
   */
  #deriveAttribution(diarizationId: number, binding: Binding): SpeakerAttribution {
    if (binding.rosterId !== null) {
      const entry = this.#roster.find((e) => e.id === binding.rosterId);
      if (!entry) {
        throw new Error(
          `[speaker-binder] invariant violated: diarization ${diarizationId} points at missing roster entry ${binding.rosterId}`,
        );
      }
      return {
        diarization_id: diarizationId,
        roster_id: entry.id,
        label: entry.name,
        binding: binding.provenance,
        basis: basisOf(binding),
      };
    }

    return {
      diarization_id: diarizationId,
      roster_id: null,
      label: this.#hasUnboundModerator() ? 'Moderator' : 'Unknown',
      binding: binding.provenance,
      basis: basisOf(binding),
    };
  }

  #hasUnboundModerator(): boolean {
    return this.#roster.some((e) => e.role === 'moderator' && e.bound_diarization_id === null);
  }

  // ── Reassignment (PRD 4.4 rule 17, §5 swap edge case) ─────────────────────

  /**
   * An operator correction replaces each voice's CURRENT binding, over the span that binding
   * covers: the whole voice, unless a cue split it by time (`since`), in which case the
   * earlier person's lines are left alone.
   */
  reassign(
    diarizationId: number,
    rosterId: string | null,
    fromFor?: (diarizationId: number) => MediaTs | null,
  ): ReassignResult {
    const startFor = (id: number, since: MediaTs | null): MediaTs | null => fromFor?.(id) ?? since;
    const current = this.#bindings.get(diarizationId) ?? {
      rosterId: null,
      provenance: 'unbound' as const,
      evidence: new Set<BindingEvidence>(),
      since: null,
    };
    const fromRosterId = current.rosterId;
    const since = startFor(diarizationId, current.since);

    if (rosterId === null) {
      return this.#applyUnbind(diarizationId, fromRosterId, since);
    }

    const targetEntry = this.#roster.find((e) => e.id === rosterId);
    if (!targetEntry) {
      throw new Error(`[speaker-binder] reassign: unknown roster entry ${rosterId}`);
    }

    const occupant = targetEntry.bound_diarization_id;

    if (occupant === null) {
      return this.#applyMove(diarizationId, fromRosterId, targetEntry, since);
    }

    if (occupant === diarizationId) {
      // Reassigning to the entry it's already bound to. Still an operator
      // touch (provenance must latch to "operator"), but nothing else moves —
      // including the span the binding covers. The caller emits it as a confirmation.
      this.#bindings.set(diarizationId, { rosterId, provenance: 'operator', evidence: new Set(), since: current.since });
      return {
        reassignments: [change(diarizationId, fromRosterId, rosterId, since)],
        affected_event_ids: [],
      };
    }

    // §5: reassigning to an already-bound entry swaps the two bindings and
    // emits two speaker.reassigned events.
    const occupantSince = startFor(occupant, this.#bindings.get(occupant)?.since ?? null);
    return this.#applySwap(diarizationId, fromRosterId, targetEntry, occupant, since, occupantSince);
  }

  #applyUnbind(diarizationId: number, fromRosterId: string | null, since: MediaTs | null): ReassignResult {
    if (fromRosterId !== null) {
      const fromEntry = this.#roster.find((e) => e.id === fromRosterId);
      if (fromEntry) fromEntry.bound_diarization_id = null;
    }
    this.#bindings.set(diarizationId, { rosterId: null, provenance: 'operator', evidence: new Set(), since });
    return {
      reassignments: [change(diarizationId, fromRosterId, null, since)],
      affected_event_ids: fromRosterId === null ? [] : this.#eventsFor(diarizationId, since),
    };
  }

  #applyMove(
    diarizationId: number,
    fromRosterId: string | null,
    targetEntry: RosterEntry,
    since: MediaTs | null,
  ): ReassignResult {
    if (fromRosterId !== null) {
      const fromEntry = this.#roster.find((e) => e.id === fromRosterId);
      if (fromEntry) fromEntry.bound_diarization_id = null;
    }
    targetEntry.bound_diarization_id = diarizationId;
    this.#bindings.set(diarizationId, { rosterId: targetEntry.id, provenance: 'operator', evidence: new Set(), since });
    return {
      reassignments: [change(diarizationId, fromRosterId, targetEntry.id, since)],
      affected_event_ids: this.#eventsFor(diarizationId, since),
    };
  }

  #applySwap(
    diarizationId: number,
    fromRosterId: string | null,
    targetEntry: RosterEntry,
    occupantDiarizationId: number,
    since: MediaTs | null,
    occupantSince: MediaTs | null,
  ): ReassignResult {
    // The displaced occupant takes diarizationId's old slot (which may itself
    // be null — swapping an unbound voice into an occupied entry still
    // displaces the occupant, it just displaces them to "unbound").
    if (fromRosterId !== null) {
      const fromEntry = this.#roster.find((e) => e.id === fromRosterId);
      if (fromEntry) fromEntry.bound_diarization_id = occupantDiarizationId;
    }
    targetEntry.bound_diarization_id = diarizationId;

    this.#bindings.set(diarizationId, { rosterId: targetEntry.id, provenance: 'operator', evidence: new Set(), since });
    this.#bindings.set(occupantDiarizationId, {
      rosterId: fromRosterId,
      provenance: 'operator',
      evidence: new Set(),
      since: occupantSince,
    });

    // Deterministic order: the id the operator named in the call comes first,
    // the displaced occupant second.
    return {
      reassignments: [
        change(diarizationId, fromRosterId, targetEntry.id, since),
        change(occupantDiarizationId, targetEntry.id, fromRosterId, occupantSince),
      ],
      affected_event_ids: [
        ...this.#eventsFor(diarizationId, since),
        ...this.#eventsFor(occupantDiarizationId, occupantSince),
      ],
    };
  }

  /** The voice's recorded utterances a change from `from` covers (all of them when null). */
  #eventsFor(diarizationId: number, from: MediaTs | null): string[] {
    return (this.#recorded.get(diarizationId) ?? [])
      .filter((u) => from === null || u.media_ts >= from)
      .map((u) => u.event_id);
  }

  recordUtterance(eventId: string, diarizationId: number, mediaTsStart: MediaTs): void {
    const list = this.#recorded.get(diarizationId);
    const entry = { event_id: eventId, media_ts: mediaTsStart };
    if (list) {
      list.push(entry);
    } else {
      this.#recorded.set(diarizationId, [entry]);
    }
  }

  // ── Evidence from the transcript (feed/speakers/cues.ts) ───────────────────
  //
  // First-voice-heard order is a guess. These are the ways the transcript can overrule or
  // confirm it. They are deliberately narrower than `reassign`: an operator binding is
  // never touched, and a binding the transcript itself established is never overturned by
  // a later cue, so two cues can never fight over one roster entry.

  /**
   * The transcript says voice `diarizationId` is `rosterId` (`evidence`: a self-introduction,
   * a roster introduction, or repeated moderator addresses to an unnamed voice). Moves the voice onto that entry — swapping with whoever
   * holds it — unless that would override the operator, or evidence at least as strong on
   * either voice (self-introduction > roster introduction > moderator address > order).
   * Provenance stays `auto`: the system decided, and the operator can still overrule it.
   * The caller emits one speaker.reassigned per returned reassignment, exactly as for an
   * operator correction. A single moderator address must not come here: cues.ts decides when
   * repeated ones are enough.
   *
   * `changeStart` says, for each voice that moves (this one, and a displaced occupant), the
   * media time its change applies from, given the entry it is leaving. The caller knows when
   * each voice began speaking as the person it is now (cues.ts); lines before that keep the
   * attribution they had.
   */
  bindByEvidence(
    diarizationId: number,
    rosterId: string,
    evidence: BindingEvidence,
    changeStart: (diarizationId: number, leavingRosterId: string | null) => MediaTs,
  ): EvidenceBindResult {
    const target = this.#roster.find((e) => e.id === rosterId);
    if (!target) return { status: 'refused', reason: 'unknown_roster' };
    const rank = EVIDENCE_RANK[evidence];

    const current = this.#bindings.get(diarizationId) ?? {
      rosterId: null,
      provenance: 'unbound' as const,
      evidence: new Set<BindingEvidence>(),
      since: null,
    };
    if (current.provenance === 'operator') return { status: 'refused', reason: 'operator' };

    if (current.rosterId === rosterId) {
      current.evidence.add(evidence);
      this.#bindings.set(diarizationId, current);
      return { status: 'corroborated' };
    }
    if (strongestRank(current.evidence) >= rank) return { status: 'refused', reason: 'voice_stronger' };

    const occupant = target.bound_diarization_id;
    if (occupant !== null) {
      const held = this.#bindings.get(occupant);
      if (held?.provenance === 'operator') return { status: 'refused', reason: 'occupant_operator' };
      if (held !== undefined && strongestRank(held.evidence) >= rank) {
        return { status: 'refused', reason: 'occupant_stronger' };
      }
    }

    const fromRosterId = current.rosterId;
    const fromEntry = fromRosterId === null ? undefined : this.#roster.find((e) => e.id === fromRosterId);
    if (fromEntry) fromEntry.bound_diarization_id = occupant;
    target.bound_diarization_id = diarizationId;
    const since = changeStart(diarizationId, fromRosterId);
    this.#bindings.set(diarizationId, {
      rosterId,
      provenance: 'auto',
      evidence: new Set<BindingEvidence>([evidence]),
      since,
    });

    const reassignments: ReassignResult['reassignments'] = [change(diarizationId, fromRosterId, rosterId, since)];
    if (occupant !== null) {
      // The displaced voice takes this one's old slot (possibly none). Nothing in the
      // transcript says that is right; it is only where the swap leaves it.
      const occupantSince = changeStart(occupant, rosterId);
      this.#bindings.set(occupant, {
        rosterId: fromRosterId,
        provenance: fromRosterId === null ? 'unbound' : 'auto',
        evidence: new Set(),
        since: occupantSince,
      });
      reassignments.push({ ...change(occupant, rosterId, fromRosterId, occupantSince), displaced: true });
    }
    return { status: 'applied', reassignments };
  }

  /** Records that the transcript agrees with a voice's current binding. Moves nothing. */
  corroborate(diarizationId: number, evidence: BindingEvidence): void {
    const b = this.#bindings.get(diarizationId);
    if (b && b.rosterId !== null && b.provenance !== 'operator') b.evidence.add(evidence);
  }

  basisFor(diarizationId: number): BindingBasis {
    const b = this.#bindings.get(diarizationId);
    return b ? basisOf(b) : 'none';
  }

  /**
   * What the voice's current binding says about a line it spoke at `mediaTsStart`: the
   * roster entry and basis, or `undefined` when the line predates the binding's `since` (an
   * earlier person on the same id; the line's own attribution stands).
   */
  currentFor(diarizationId: number, mediaTsStart: MediaTs): { roster_id: string | null; basis: BindingBasis } | undefined {
    const b = this.#bindings.get(diarizationId);
    if (!b || (b.since !== null && mediaTsStart < b.since)) return undefined;
    return { roster_id: b.rosterId, basis: basisOf(b) };
  }

  /** Whether the voice is bound to a moderator entry. Address cues only count from one. */
  isModeratorVoice(diarizationId: number): boolean {
    const rosterId = this.#bindings.get(diarizationId)?.rosterId;
    if (rosterId === null || rosterId === undefined) return false;
    return this.#roster.find((e) => e.id === rosterId)?.role === 'moderator';
  }

  /**
   * Forgets what the transcript said about every voice. After an ASR reconnect the
   * provider numbers voices from zero again, so earlier evidence is about voices that may
   * no longer exist under those ids; every automatic binding is back to a guess. Operator
   * bindings are untouched here (the existing stale-label alert is how they are re-checked).
   */
  resetEvidence(): void {
    for (const b of this.#bindings.values()) b.evidence.clear();
  }

  /** The one moderator entry, when the roster has exactly one; otherwise null. */
  soleModeratorEntryId(): string | null {
    const mods = this.#roster.filter((e) => e.role === 'moderator');
    return mods.length === 1 ? mods[0]!.id : null;
  }

  // ── Turn boundaries (PRD 4.5) ──────────────────────────────────────────────
  //
  // No timer here (rule 20) — this is a pure store the caller reads and writes
  // around each finalized utterance. See turnIdentity() below for how the
  // null-roster_id case is meant to be used with these two members.

  noteTurn(rosterId: string | null): void {
    this.#lastRosterId = rosterId;
  }
}

/** One reassignment as the caller emits it; `from_media_ts` only when the change is time-bounded. */
function change(
  diarizationId: number,
  fromRosterId: string | null,
  toRosterId: string | null,
  since: MediaTs | null,
): ReassignResult['reassignments'][number] {
  return {
    diarization_id: diarizationId,
    from_roster_id: fromRosterId,
    to_roster_id: toRosterId,
    ...(since === null ? {} : { from_media_ts: since }),
  };
}

/**
 * The identity to compare against SpeakerBinder.lastRosterId, and to pass into
 * noteTurn(), when deciding whether to emit turn.changed (rule 19).
 *
 * Rule 19 fires on a "different bound speaker." Off-roster attributions always
 * carry roster_id: null (PRD 3.4), so comparing raw roster_id treats every
 * unbound voice as the same speaker — two different, never-bound diarization
 * ids in a row would look like no turn change at all.
 *
 * Resolution (this is genuinely underspecified by rules 19/20, decided here):
 * when roster_id is null, use the diarization id as the speaker's identity
 * instead, since it's the only thing distinguishing one unbound voice from
 * another. A bound speaker is compared by roster_id as normal — two
 * diarization ids can never share a roster_id (rule 15 binds each roster
 * entry to at most one), so roster_id alone is already a sound identity once
 * bound.
 *
 * This makes `lastRosterId` really "last turn identity" rather than literally
 * the last roster_id, whenever the previous speaker was unbound. The actual
 * `turn.changed` payload's `to_roster_id` still comes from the real
 * attribution (so it is genuinely null for an off-roster speaker) — this
 * function only affects the change-detection comparison, not what's emitted.
 */
export function turnIdentity(attribution: SpeakerAttribution): string {
  return attribution.roster_id ?? `unbound:${attribution.diarization_id}`;
}
