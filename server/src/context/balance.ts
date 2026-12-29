// ── Record-context balance (§4.6) ───────────────────────────────────────────
//
// "Every record fact can be true, sourced and fair, and the aggregate can still
// be slanted. Nobody reviewing bubbles one at a time would catch it — the bias
// lives in the distribution, not in any single item." (context-track.md §4.6,
// quoted in CLAUDE.md). This file is the enforcement of that rationale: a
// rolling 15-minute cap on how far any one roster participant's aired
// `record_context` count can pull ahead of the least-represented participant —
// PLUS, as of this revision, a whole-session cumulative cap alongside it. Both
// must hold for a bubble to air. See BALANCE.md's "Whole-session cap" section
// for why the rolling window alone leaves a gap (proven by
// fixtures/context/balance-stress.json's window-only column) and for the
// fixture evidence behind the session cap's value.
//
// Two things live here:
//   1. `MediaTimeBalanceLedger` (`createBalanceLedger`) — the live, in-memory
//      ledger implementing `BalanceLedger` from ./types.ts exactly. This is
//      what the context track's wiring consults before airing a record-context
//      bubble.
//   2. `computeBalanceRatio` / `getBalanceRatio` — a pure function over the
//      durable event log, for rule 23 ("logged every session and surfaced in
//      the recap"). The live ledger's `ratio()` only knows what happened in
//      the process that held it; the recap is built after the fact from the
//      log, the same way record/views.ts builds the scoreboard and recap.
//
// Non-goals:
//   - `topic_context` is exempt entirely (§4.6, final line) — nothing in this
//     file inspects or gates it. The caller must not route topic_context
//     bubbles through `check`/`noteAired` at all.
//   - This file does not decide WHAT to say when balance blocks a bubble
//     (that is selection.ts's job) or emit anything on the bus (that is the
//     track wiring's job). It exposes `fallbackFor` and
//     `balanceSuppressedDefect` as ready-made building blocks for those
//     callers, not as behavior it performs itself.
//   - No persistence. The live ledger is pure in-memory state, exactly like
//     the interface's shape implies (no session id on any method) — durability
//     for the recap comes from replaying the event log instead (see
//     `computeBalanceRatio`), not from this ledger surviving a restart.
//   - No bubble-identity tracking. `reattribute` retracts the most recently
//     aired entry for the "from" participant — see its doc comment for why
//     that is the correct, and the only available, interpretation of rule 31
//     given the ledger only ever sees counts, never bubble ids.
//
// THE ORDERING REQUIREMENT (read this before wiring this file into the track):
// `noteAired` must be called ONLY when a `record_context` bubble's decision
// outcome is `aired` or `aired_marked` on the bus — i.e. after the policy
// engine has ruled on it, never at selection/emission time. `check()` gates
// whether the track ATTEMPTS to produce a record-context bubble in the first
// place; the policy engine can still suppress or the operator can still veto
// it afterward. If `noteAired` were called when the bubble is first written
// (or when `context.bubble` is emitted to the bus), a bubble that never
// reached the screen would still consume the subject's budget — punishing a
// participant for something the audience never saw, which is exactly what
// rule 20's "only aired bubbles count" forbids. Call `check()` before
// selection; call `noteAired()` from the `decision` handler, keyed off the
// same target id record/views.ts already uses to fold decisions.

import type { Envelope, MediaTs } from '../core/envelope.ts';
import type { EventLogStore } from '../record/types.ts';
import {
  BALANCE_MAX_DIFFERENCE,
  BALANCE_SESSION_MAX_DIFFERENCE,
  BALANCE_WINDOW_S,
  type BalanceFallback,
  type BalanceLedger,
  type BalanceOutcome,
} from './types.ts';
import type { ContextDefect } from './types.ts';

// ── The live ledger ──────────────────────────────────────────────────────────

/**
 * Media-time-windowed implementation of `BalanceLedger`. Constructed with the
 * roster ids it should track — §5: a roster of one makes balance inert, since
 * there is no second participant to be unfair to. Any subject id encountered
 * later that was not in the initial roster is tracked defensively (record
 * context is only ever supposed to be about roster participants — §2 "Facts
 * about people not in the session" is out of scope — but the ledger does not
 * assume its caller enforces that upstream).
 *
 * `Date.now()` does not appear anywhere in this class. Every method takes
 * `atMediaTs` explicitly and the window is computed against it — never
 * against wall clock. See CLAUDE.md's event-envelope section and
 * record/dedup.ts's header for why: the broadcast runs on a delay, and a
 * re-run must produce identical decisions to the live run, which a
 * wall-clock-windowed cap cannot guarantee.
 *
 * `check()` enforces TWO independent bounds, both of which must allow a
 * bubble before it airs (see BALANCE.md "Whole-session cap"):
 *   1. the original trailing `BALANCE_WINDOW_S` window bound (rule 20 as
 *      written), which self-heals as old entries age out; and
 *   2. a whole-session cumulative bound (`BALANCE_SESSION_MAX_DIFFERENCE`),
 *      which does NOT self-heal — cumulative counts only ever grow (or drop
 *      via `reattribute()`), so once a participant's session budget is spent
 *      it stays spent for the rest of the event.
 * A consequence worth stating up front, because it is the known cost of
 * this decision: unlike the window bound alone, it is no longer provable
 * that in a two-participant roster at most one side can ever be blocked at
 * once. It is possible — late in a long, sustained-imbalance event — for
 * BOTH participants to be simultaneously blocked (one by the window, one by
 * the session cap). `balance.test.ts`'s "late-event silence" tests exercise
 * this directly, and `fallbackFor` already handles it correctly: it falls
 * through to `'topic_context'` rather than reporting a false
 * `'other_participant'`, because it re-checks each candidate independently.
 */
export class MediaTimeBalanceLedger implements BalanceLedger {
  readonly #tracked = new Set<string>();
  readonly #entries = new Map<string, MediaTs[]>();
  readonly #windowMaxDifference: number;
  readonly #sessionMaxDifference: number;

  /**
   * `options` overrides the two caps and exists ONLY so a single source of
   * truth for the check algorithm can reproduce the pre-session-cap behavior
   * for historical comparison (see `fixtures/context/balance-stress.json`'s
   * "window_only" column and `balance.test.ts`'s use of
   * `sessionMaxDifference: Infinity`) without a second, drift-prone copy of
   * `#checkWindow`/`#checkSession` living somewhere else. Production callers
   * — `createBalanceLedger` included — should not pass this; the defaults
   * are `BALANCE_MAX_DIFFERENCE` and `BALANCE_SESSION_MAX_DIFFERENCE`.
   */
  constructor(
    rosterIds: readonly string[],
    options?: { windowMaxDifference?: number; sessionMaxDifference?: number },
  ) {
    for (const id of rosterIds) {
      this.#tracked.add(id);
      this.#entries.set(id, []);
    }
    this.#windowMaxDifference = options?.windowMaxDifference ?? BALANCE_MAX_DIFFERENCE;
    this.#sessionMaxDifference = options?.sessionMaxDifference ?? BALANCE_SESSION_MAX_DIFFERENCE;
  }

  #ensureTracked(id: string): MediaTs[] {
    let list = this.#entries.get(id);
    if (!list) {
      list = [];
      this.#entries.set(id, list);
      this.#tracked.add(id);
    }
    return list;
  }

  /** Count of entries for `id` inside the trailing `BALANCE_WINDOW_S` window
   *  ending at `atMediaTs`, excluding anything after `atMediaTs` (defensive —
   *  callers are expected to advance media time monotonically, but a query at
   *  an earlier point than some recorded entry should not see the future). */
  #windowedCount(id: string, atMediaTs: MediaTs): number {
    const list = this.#entries.get(id);
    if (!list) return 0;
    const floor = atMediaTs - BALANCE_WINDOW_S;
    let count = 0;
    for (const ts of list) {
      if (ts > floor && ts <= atMediaTs) count++;
    }
    return count;
  }

  /** Count of entries for `id` with `mediaTs <= atMediaTs` — the whole-session
   *  cumulative count, i.e. exactly what `ratio()` reports per participant.
   *  Unlike `#windowedCount`, this never decays as `atMediaTs` advances; the
   *  only way a participant's cumulative count drops is `reattribute()`. */
  #cumulativeCount(id: string, atMediaTs: MediaTs): number {
    const list = this.#entries.get(id);
    if (!list) return 0;
    let count = 0;
    for (const ts of list) {
      if (ts <= atMediaTs) count++;
    }
    return count;
  }

  /** §5: inert with zero or one tracked participant — nothing to balance
   *  against, so record context flows unconstrained. */
  #inert(): boolean {
    return this.#tracked.size <= 1;
  }

  /** Rule 20: would airing a record-context bubble about `subjectRosterId`
   *  push its trailing-window count more than `BALANCE_MAX_DIFFERENCE` ahead
   *  of the least-represented OTHER tracked participant? Only the subject
   *  being incremented is ever checked against the current minimum — which is
   *  sufficient to keep every pairwise difference within bound (see
   *  BALANCE.md for the proof sketch), and, as a consequence, means the
   *  currently LEAST-WINDOWED-represented participant can never itself be
   *  blocked by this bound alone. */
  #checkWindow(subjectRosterId: string, atMediaTs: MediaTs): BalanceOutcome {
    const projected = this.#windowedCount(subjectRosterId, atMediaTs) + 1;
    let minOther = Infinity;
    for (const id of this.#tracked) {
      if (id === subjectRosterId) continue;
      const count = this.#windowedCount(id, atMediaTs);
      if (count < minOther) minOther = count;
    }

    const spread = projected - minOther;
    if (spread > this.#windowMaxDifference) {
      return { allowed: false, reason: 'window_at_cap', subject_roster_id: subjectRosterId, spread };
    }
    return { allowed: true };
  }

  /** Whole-session-cap counterpart to `#checkWindow`, added to close the gap
   *  documented in BALANCE.md and proven by
   *  `fixtures/context/balance-stress.json`: the trailing window alone lets a
   *  session end meaningfully skewed even though it never exceeded the cap at
   *  any instant, because early entries roll out of the window before later
   *  ones arrive. Same shape of check, over `#cumulativeCount` instead of
   *  `#windowedCount` and gated by `BALANCE_SESSION_MAX_DIFFERENCE` instead of
   *  `BALANCE_MAX_DIFFERENCE`. By the same construction as `#checkWindow`, the
   *  currently LEAST-CUMULATIVE-represented participant can never itself be
   *  blocked by this bound alone — but that participant is not necessarily the
   *  same one as the least-WINDOWED-represented participant, so, unlike the
   *  window-only design, it is possible for two different participants to each
   *  be blocked by a different one of the two bounds at the same instant. See
   *  this class's doc comment and BALANCE.md for why that is a known,
   *  accepted cost rather than an oversight. */
  #checkSession(subjectRosterId: string, atMediaTs: MediaTs): BalanceOutcome {
    const projected = this.#cumulativeCount(subjectRosterId, atMediaTs) + 1;
    let minOther = Infinity;
    for (const id of this.#tracked) {
      if (id === subjectRosterId) continue;
      const count = this.#cumulativeCount(id, atMediaTs);
      if (count < minOther) minOther = count;
    }

    const spread = projected - minOther;
    if (spread > this.#sessionMaxDifference) {
      return { allowed: false, reason: 'session_at_cap', subject_roster_id: subjectRosterId, spread };
    }
    return { allowed: true };
  }

  /** Rule 20 AND the whole-session cap: both must allow a bubble before it
   *  airs. The rolling window is checked first — it is the bound rule 20
   *  states explicitly, and in practice it is the one most likely to be hit
   *  first as a session progresses (see BALANCE.md). Whichever bound fails is
   *  the one reported; a caller that needs to know whether BOTH would fail
   *  can call `#checkWindow`/`#checkSession` indirectly via `windowedRatio()`
   *  and `ratio()`, but for the purpose of gating a single airing decision,
   *  one blocking reason is sufficient. */
  check(subjectRosterId: string, atMediaTs: MediaTs): BalanceOutcome {
    this.#ensureTracked(subjectRosterId);
    if (this.#inert()) return { allowed: true };

    const windowOutcome = this.#checkWindow(subjectRosterId, atMediaTs);
    if (!windowOutcome.allowed) return windowOutcome;

    return this.#checkSession(subjectRosterId, atMediaTs);
  }

  /** Only call this once the bubble's `decision` outcome is `aired` or
   *  `aired_marked` — see this file's header "ORDERING REQUIREMENT". A
   *  suppressed or vetoed bubble must never reach here. */
  noteAired(subjectRosterId: string, atMediaTs: MediaTs): void {
    this.#ensureTracked(subjectRosterId).push(atMediaTs);
  }

  /**
   * Rule 23. Deliberately CUMULATIVE (every entry with `mediaTs <= atMediaTs`),
   * not windowed — this is the whole-session tally for measuring the event's
   * overall balance, and (as of this revision) also the figure
   * `#checkSession` bounds live via `BALANCE_SESSION_MAX_DIFFERENCE`. Two
   * consequences worth stating explicitly (see BALANCE.md):
   *   - It is monotonic and stable: once no more entries are added past a
   *     given `atMediaTs`, calling `ratio()` again with a later `atMediaTs`
   *     never changes the result. "Logged for every session" implies a
   *     number that does not keep drifting after the event ends.
   *   - Before this revision, this cumulative number could show a difference
   *     greater than `BALANCE_MAX_DIFFERENCE` even though the (window-only)
   *     constraint held at every instant, because the trailing window rolls
   *     old entries back out of consideration. `BALANCE_SESSION_MAX_DIFFERENCE`
   *     now bounds this number directly at airing time, so a difference above
   *     that constant should not occur going forward for any session that ran
   *     entirely under the current `check()` — see
   *     `fixtures/context/balance-stress.json`'s "window-only" column for the
   *     historical evidence of the gap this closed, kept deliberately rather
   *     than deleted. `windowedRatio` remains the figure the trailing-window
   *     bound alone bounds.
   */
  ratio(atMediaTs: MediaTs): Record<string, number> {
    const out: Record<string, number> = {};
    for (const id of this.#tracked) {
      out[id] = (this.#entries.get(id) ?? []).filter((ts) => ts <= atMediaTs).length;
    }
    return out;
  }

  /** Diagnostic companion to `ratio()`, not part of `BalanceLedger` — the
   *  trailing-window count per tracked participant, i.e. exactly the figure
   *  `check()` bounds. Exported for logging and for tests that want to assert
   *  the live invariant directly rather than inferring it from `check()`'s
   *  return value. */
  windowedRatio(atMediaTs: MediaTs): Record<string, number> {
    const out: Record<string, number> = {};
    for (const id of this.#tracked) out[id] = this.#windowedCount(id, atMediaTs);
    return out;
  }

  /**
   * §4.9 rules 30-31. A `speaker.reassigned` correction that changes the
   * subject of an already-aired record-context bubble RETRACTS it — it does
   * not move the credit to `toRosterId`. "A record fact attributed to the
   * wrong person is worse than no fact": the bubble's headline/detail were
   * written and sourced specifically about `fromRosterId`; there is no basis
   * for asserting the same fact is true of `toRosterId`; recrediting it there
   * would launder an unverified claim onto a different person. So this method
   * only ever removes.
   *
   * The ledger tracks counts, not bubble identity, so it retracts the most
   * RECENTLY aired entry for `fromRosterId` — the natural interpretation when
   * `noteAired` is called in non-decreasing media-time order, as the live
   * track does. If a caller needs to retract a bubble other than the most
   * recent one for that participant, this ledger cannot distinguish it from
   * any other — see BALANCE.md's limitations section.
   *
   * `toRosterId` is still registered as tracked (so it appears in `ratio()`
   * and participates in future spread calculations) even though its count is
   * untouched — it is very likely a real roster participant who should be
   * visible in the ledger regardless of this specific correction.
   *
   * Because `#entries` backs BOTH `#windowedCount` and `#cumulativeCount`,
   * removing an entry here recomputes both bounds at once — a retraction can
   * un-cap `fromRosterId` under the window bound, the session bound, or both,
   * whichever was actually binding (acceptance 10).
   */
  reattribute(fromRosterId: string, toRosterId: string): void {
    this.#ensureTracked(toRosterId);
    const list = this.#entries.get(fromRosterId);
    if (list && list.length > 0) list.pop();
  }
}

/** Rule 19-20 factory. `rosterIds` is the set of roster participants this
 *  session's balance constraint applies to. */
export function createBalanceLedger(rosterIds: readonly string[]): BalanceLedger {
  return new MediaTimeBalanceLedger(rosterIds);
}

// ── Fallback order (rule 21 / acceptance 7) ─────────────────────────────────

/**
 * Rule 21: when balance blocks a record-context bubble about
 * `blockedSubjectRosterId`, the preferred order is (1) record context about an
 * underrepresented participant, (2) topic context, (3) nothing.
 *
 * This function answers only the first fork: is there another roster
 * participant, among `otherCandidateRosterIds`, who is currently allowed to
 * receive record context? If so, 'other_participant'. If not,
 * 'topic_context' — the caller falls through to nothing itself if a topic-
 * context candidate also fails to clear the relevance bar (§4.5 rule 18);
 * that final fork is a selection-layer decision, not a balance one, so this
 * function never returns 'nothing'.
 *
 * `otherCandidateRosterIds` is deliberately a caller-supplied list, not "every
 * other roster id": it should be the roster participants for whom the
 * selection/retrieval layer actually found a usable record-context candidate
 * on the current topic. Passing the full roster when no such candidate exists
 * for anyone else would wrongly report 'other_participant' when there is
 * nothing to say about them.
 *
 * On the window bound alone, a ledger-only "both participants at the cap"
 * state could not occur (the least-windowed-represented participant is never
 * blocked), so in the original design the practical version of §5's edge case
 * was always "no candidate was found for the non-capped participant." That
 * guarantee no longer holds unconditionally now that `check()` also enforces
 * the whole-session cap (`BALANCE_SESSION_MAX_DIFFERENCE`): the
 * least-WINDOWED-represented participant and the least-CUMULATIVE-represented
 * participant need not be the same person, so late in a long, sustained
 * imbalance it is possible for a genuine ledger state to have every candidate
 * in `otherCandidateRosterIds` blocked too (see `MediaTimeBalanceLedger`'s
 * class doc comment, and BALANCE.md). This function requires no change for
 * that case: it already re-checks every candidate independently via
 * `ledger.check`, so if none pass — whether because no candidate exists or
 * because every candidate is itself blocked — it correctly falls through to
 * `'topic_context'` rather than ever fabricating `'other_participant'`.
 */
export function fallbackFor(
  ledger: BalanceLedger,
  blockedSubjectRosterId: string,
  otherCandidateRosterIds: readonly string[],
  atMediaTs: MediaTs,
): BalanceFallback {
  const hasUnderrepresented = otherCandidateRosterIds.some(
    (id) => id !== blockedSubjectRosterId && ledger.check(id, atMediaTs).allowed,
  );
  return hasUnderrepresented ? 'other_participant' : 'topic_context';
}

// ── Measurability (rule 22) ─────────────────────────────────────────────────

/**
 * Rule 22: "balance suppressions are recorded with their own reason so the
 * constraint's effect is measurable rather than invisible." Builds the
 * `ContextDefect` a caller should hand to its `ContextDefectSink` when
 * `check()` returns `{ allowed: false }` — a ready-made, legible reason string
 * rather than every call site inventing its own.
 *
 * The wording branches on `outcome.reason` (part B of this revision) because
 * an operator or analyst reading defect logs needs to know which bound fired:
 * `window_at_cap` is transient and will rebalance on its own; `session_at_cap`
 * is permanent for the rest of this event. Collapsing both into one generic
 * message, as the pre-session-cap version of this function did, would hide
 * exactly the distinction this revision exists to surface.
 */
export function balanceSuppressedDefect(
  outcome: Extract<BalanceOutcome, { allowed: false }>,
  topic: string,
): ContextDefect {
  const detail =
    outcome.reason === 'session_at_cap'
      ? `record context about ${outcome.subject_roster_id} suppressed: airing would put its whole-session ` +
        `total ${outcome.spread} ahead of the least-represented participant (max ${BALANCE_SESSION_MAX_DIFFERENCE}) ` +
        `— this is the whole-session cap, not the rolling window, so it will not rebalance before the event ends`
      : `record context about ${outcome.subject_roster_id} suppressed: airing would put it ` +
        `${outcome.spread} ahead of the least-represented participant (max ${BALANCE_MAX_DIFFERENCE}) ` +
        `over the trailing ${BALANCE_WINDOW_S / 60}-minute window — expect this to rebalance as older ` +
        `entries age out`;

  return { kind: 'balance_suppressed', detail, topic };
}

// ── Session ratio for the recap (rule 23) ───────────────────────────────────
//
// `MediaTimeBalanceLedger.ratio()` only knows what happened in the process
// that held it in memory during the live broadcast. The recap is built after
// the event, from the durable log — same as record/views.ts's
// `computeScoreboard`/`computeRecap`. This is that function for balance: a
// pure fold over `Envelope[]`, joining `context.bubble` against `decision`
// exactly the way `computeScoreboard` joins `verdict` against `decision` (last
// decision per target id wins, only `aired`/`aired_marked` counts).
//
// record/views.ts §4.6 rule 25 excludes `context.bubble` from the recap's
// CONTENT — bubbles are background facts, not claims about anyone, so they
// are not listed the way verdicts and rhetoric findings are. That exclusion
// is about listing bubble text; it does not conflict with rule 23 here, which
// asks only for a per-participant COUNT. See this file's report / BALANCE.md
// for exactly what the recap builder (owns record/views.ts and
// record/types.ts) should call and where the result should be surfaced.

function isDecisionEvent(evt: Envelope): evt is Envelope<'decision'> {
  return evt.type === 'decision';
}

function isContextBubbleEvent(evt: Envelope): evt is Envelope<'context.bubble'> {
  return evt.type === 'context.bubble';
}

function isSessionCreatedEvent(evt: Envelope): evt is Envelope<'session.created'> {
  return evt.type === 'session.created';
}

/**
 * Cumulative, whole-session count of AIRED `record_context` bubbles per
 * roster participant, computed straight from the event log. Every roster
 * participant from `session.created` is seeded at zero (mirrors
 * `computeScoreboard`'s §5 zero-seeding) so a participant who received no
 * record context at all is still visible in the ratio — that absence is
 * itself part of what rule 23 wants measurable.
 *
 * A reassignment that retracted a bubble (§4.9) is reflected automatically:
 * if the correction is expressed in the log as a later `decision` for that
 * bubble's event id whose outcome is not `aired`/`aired_marked`, the
 * last-decision-wins fold below drops it, exactly as record/views.ts already
 * does for vetoed verdicts. This file does not itself append that correcting
 * `decision` — the live ledger's `reattribute` is the in-memory-side effect;
 * whatever wiring calls `reattribute` is also responsible for making the
 * retraction visible in the durable log the same way an operator veto is.
 */
export function computeBalanceRatio(events: readonly Envelope[]): Record<string, number> {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);

  const created = sorted.find(isSessionCreatedEvent);
  const roster = created?.payload.roster ?? [];

  const counts: Record<string, number> = {};
  for (const entry of roster) counts[entry.id] = 0;

  const finalDecisions = new Map<string, Envelope<'decision'>>();
  for (const evt of sorted) {
    if (isDecisionEvent(evt)) finalDecisions.set(evt.payload.target_id, evt);
  }

  for (const evt of sorted) {
    if (!isContextBubbleEvent(evt)) continue;
    const payload = evt.payload;
    if (payload.kind !== 'record_context') continue; // §4.6 final line: topic_context is exempt
    if (payload.subject_roster_id === null) continue; // defensive; record_context always has a subject

    const decision = finalDecisions.get(evt.id);
    if (!decision) continue; // no decision recorded => never aired
    const outcome = decision.payload.outcome;
    if (outcome !== 'aired' && outcome !== 'aired_marked') continue;

    counts[payload.subject_roster_id] = (counts[payload.subject_roster_id] ?? 0) + 1;
  }

  return counts;
}

/** Convenience wrapper reading straight off an `EventLogStore`, matching
 *  record/views.ts's `getScoreboard`/`getRecap`. THIS is what the recap
 *  builder should call: `getBalanceRatio(store, sessionId)` (or
 *  `computeBalanceRatio(events)` if it already has the event list in hand),
 *  and surface the result under a new field on `RecapProjection` — see this
 *  file's report for the suggested field name, since record/types.ts and
 *  record/views.ts are owned by another agent. */
export function getBalanceRatio(store: EventLogStore, sessionId: string): Record<string, number> {
  return computeBalanceRatio(store.getEvents(sessionId));
}

/** Max minus min across a ratio's values. 0 for an empty or single-entry
 *  ratio. Small helper used by tests and available for logging/monitoring —
 *  "the final ratio is logged" (rule 23) most often means logging this number
 *  alongside the full breakdown. */
export function balanceSpread(ratio: Record<string, number>): number {
  const values = Object.values(ratio);
  if (values.length === 0) return 0;
  return Math.max(...values) - Math.min(...values);
}
