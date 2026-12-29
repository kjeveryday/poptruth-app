// ── Card number ───────────────────────────────────────────────────────────────
//
// The short sequential number a viewer sees on an aired verdict card ("#14") and can
// type in chat (`!sources 14`). There is exactly ONE numbering, and this file is it. The
// overlay card, the log page and the chat bot's claim index all call the same
// `assign()`, so they cannot disagree.
//
// THE RULE: a verdict's number is its position among verdicts in the order they FIRST
// aired (the first `aired` / `aired_marked` decision for that verdict, by seq), counting
// from 1. Consequences, deliberately:
//   - A verdict that never aired (suppressed, or vetoed inside the pre-air hold) has no
//     number, so a number can never be used to look up something the audience did not see.
//   - A verdict vetoed AFTER it aired keeps its number: viewers saw "#14", and renumbering
//     the ones after it would make every later card in the chat history wrong.
//   - It is a pure function of the order of decisions, so the log projection can
//     recompute the live numbers from the event log alone (log/projection.ts).
//
// Non-goals: no storage, no sources (twitch/claims-index.ts keeps those), no numbering of
// rhetoric or context items (they carry no number on screen).

export class CardNumbering {
  #next = 1;
  readonly #byId = new Map<string, number>();

  /** Idempotent: a verdict already numbered keeps its number. */
  assign(verdictEventId: string): number {
    const existing = this.#byId.get(verdictEventId);
    if (existing !== undefined) return existing;
    const n = this.#next++;
    this.#byId.set(verdictEventId, n);
    return n;
  }

  numberOf(verdictEventId: string): number | undefined {
    return this.#byId.get(verdictEventId);
  }
}
