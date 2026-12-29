// ── Aired claim index ────────────────────────────────────────────────────────
// prds/twitch-channel.md §4.5 rule 19.
//
// Non-goals: no polls, no scoring, no rendering, no model calls, no chat I/O —
// this module is a pure lookup table with exactly one write path.
//
// LEAK-PREVENTION INVARIANT (acceptance 9): a claim's sources are retrievable
// through `lookup()` if and only if `register()` was called for it. `register()`
// must be called ONLY when a claim actually airs — that decision belongs to the
// verdict/overlay integration point, not here. A claim that is suppressed,
// vetoed, or never aired is simply never passed to `register()`, so there is no
// code path — not even a special "hidden" or "pending" state — that can ever
// surface it. The guarantee is an absence of a path, not a filter this module
// applies after the fact. See claims-index.test.ts for a test that constructs a
// claim that was never registered and shows no id, guessed or otherwise, ever
// returns its sources.

import { CardNumbering } from '../core/card-number.ts';
import type { SourceRef, Verdict } from '../core/envelope.ts';
import type { AiredClaimIndex } from './types.ts';

export class AiredClaimIndexImpl implements AiredClaimIndex {
  readonly #entries = new Map<number, { sources: readonly SourceRef[]; corrected_to: Verdict | null }>();
  readonly #numbering: CardNumbering;

  /**
   * ONE numbering for the whole process: pass the SAME `CardNumbering` the overlay
   * composer uses and the number in chat is the number on the card (core/card-number.ts).
   * Omitted, the index numbers on its own — only correct when nothing else shows numbers.
   */
  constructor(numbering: CardNumbering = new CardNumbering()) {
    this.#numbering = numbering;
  }

  /**
   * §4.5 rule 19: assigns a short sequential id, shown on the overlay card, so
   * viewers can reference the claim. Idempotent per `claimEventId` — re-airing
   * (e.g. a correction re-displaying the same claim) reuses the original id
   * rather than minting a second one for the same claim.
   */
  register(claimEventId: string, sources: SourceRef[]): number {
    const shortId = this.#numbering.assign(claimEventId);
    if (!this.#entries.has(shortId)) this.#entries.set(shortId, { sources, corrected_to: null });
    return shortId;
  }

  /**
   * The card was vetoed, killed or withdrawn: it stops being retrievable. Its number stays
   * spent (viewers saw "#14"; renumbering would make every later card wrong).
   */
  remove(claimEventId: string): void {
    const shortId = this.#numbering.numberOf(claimEventId);
    if (shortId !== undefined) this.#entries.delete(shortId);
  }

  /**
   * A correction aired for this claim. Only an entry that is registered is updated: a
   * correction for something chat cannot see (never aired, or since pulled) does not
   * resurrect it.
   */
  update(claimEventId: string, sources: SourceRef[], correctedTo: Verdict): void {
    const shortId = this.#numbering.numberOf(claimEventId);
    if (shortId === undefined || !this.#entries.has(shortId)) return;
    this.#entries.set(shortId, { sources, corrected_to: correctedTo });
  }

  describe(shortId: number): { sources: SourceRef[]; corrected_to: Verdict | null } | null {
    const entry = this.#entries.get(shortId);
    return entry ? { sources: [...entry.sources], corrected_to: entry.corrected_to } : null;
  }

  /** §5 / acceptance 9: unknown or unaired ids — including any id belonging to
   *  a claim that was never registered because it was suppressed or vetoed —
   *  return null. Never throws, never partially reveals. */
  lookup(shortId: number): SourceRef[] | null {
    const entry = this.#entries.get(shortId);
    // Defensive copy: a caller mutating the returned array must not be able to
    // corrupt the index's own record of what aired.
    return entry ? [...entry.sources] : null;
  }
}
