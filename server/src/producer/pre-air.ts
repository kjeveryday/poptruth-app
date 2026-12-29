// ── Pre-air hold window ───────────────────────────────────────────────────────
//
// CLAUDE.md non-negotiable 2, as amended by the project owner: the system ships a
// ~45s broadcast delay and used to spend all of it on Twitch poll timing. That is
// enough slack to give the highest-risk output a short, OPTIONAL veto window before
// it reaches the audience — without putting a human in the live path.
//
// This module is the seam that makes that provably true, not merely intended:
//
//   - `createPreAirGate` owns exactly two things: (1) a qualification rule —
//     "should this item be held at all" — and (2) timer bookkeeping for items
//     currently held. It has no idea what "airing" means; that is policy-engine.ts's
//     job (see its header for the wiring).
//   - `hold()` arms a plain timer via the injected `HoldTimer` and returns
//     immediately. The `onRelease` callback passed in fires exactly once, on the
//     timer's own schedule, UNCONDITIONALLY. Nothing about whether or when it fires
//     depends on `cancel`/`clear` ever being called, on any console existing, on any
//     listener being subscribed, or on anything outside this gate and the timer.
//     The only thing that stops it is an explicit `cancel`/`clear` call made before
//     it fires — a deliberate act, never a passive absence of one.
//   - No `await`, no `Promise` gating release on anything. `hold()` and `cancel()`
//     are synchronous. The timer callback is the only asynchronous boundary, and it
//     is driven by `HoldTimer`, not by a person.
//
// This module has ZERO imports from and ZERO knowledge of console.ts, alerts.ts, or
// anything console-shaped — not even by name. It only knows `Track` and `Envelope`
// (../core/envelope.ts). See policy-engine.test.ts's static check that enforces this
// at the module-graph level, not just by convention.

import type { Envelope, EventType, MediaTs, Thresholds, Track } from '../core/envelope.ts';

// ── Default hold duration ────────────────────────────────────────────────────
//
// Initial value — like every other tuned constant carried over in CLAUDE.md, this is
// a starting point for a replay/tuning pass, not a settled requirement.
//
// Headroom arithmetic, from the pipeline numbers already stated elsewhere in this
// codebase (not invented here):
//
//   Verdict track,  utterance -> verdict emitted:   ~21s  (prds/verdict-track.md §7:
//                                                     "Plus the feed's 3.5s, that's
//                                                     ~21s from utterance to verdict")
//   Rhetoric track, turn end -> finding emitted:     ~13s  (prds/rhetoric-track.md §6)
//   Broadcast delay:                                  45s  (CLAUDE.md, twitch-channel.md)
//
// With a 5s hold, applied only to items that qualify (§ defaultShouldHold below):
//
//   Verdict  (FALSE + named speaker only): 21s + 5s = 26s total, 19s of the 45s left
//   Rhetoric (every finding):              13s + 5s = 18s total, 27s of the 45s left
//
// 5s is ~11% of the 45s budget — small relative to it, per the task — and leaves
// real headroom in both cases for what verdict-track.md §7 says the remainder of the
// window is already spoken for by: "room for the Twitch scheduler to place a poll."
// It is also long enough to be a genuine window: an operator glancing at the console
// has a few seconds to catch an obviously wrong item, not a fraction of one.
export const DEFAULT_HOLD_MS = 5_000;

// ── Default risk profile ─────────────────────────────────────────────────────

/**
 * §A default: hold every rhetoric finding and every verdict FALSE naming a specific
 * person. Everything else airs immediately, unchanged from before this feature
 * existed.
 *
 * - Rhetoric: prds/rhetoric-track.md §1 calls the track "the highest-risk output in
 *   the system" for exactly this reason — "a wrong FALSE verdict is an embarrassing
 *   factual error, but a wrong STRAW MAN is a broadcast accusation about how someone
 *   is arguing." Every finding qualifies, not just straw man/whataboutism — gish
 *   gallop is also an accusation about a person's argumentation, just computed
 *   differently.
 * - Verdict: only `FALSE` with a bound `speaker_roster_id`. prds/verdict-track.md's
 *   framing of a wrong FALSE about a named person is the track's worst failure
 *   mode — the other displayable verdicts (TRUE, SUBSTANTIALLY TRUE, MISLEADING)
 *   and any verdict with no bound speaker do not carry that specific risk and air
 *   immediately.
 * - Context: never qualifies. prds/producer-controls.md §3.2 already rates it
 *   lowest-risk ("background facts about a topic carry far less risk").
 *
 * Pure function of (track, event) — no engine state, no closures — so overriding it
 * per track or per risk profile via `PreAirGateOptions.shouldHold` is a plain
 * function swap, per the task's "configurable per track and per risk profile."
 */
export function defaultShouldHold(track: Track, event: Envelope<EventType>): boolean {
  if (track === 'rhetoric') return true;
  if (track === 'verdict') {
    const payload = event.payload as { verdict?: unknown; speaker_roster_id?: unknown };
    return payload.verdict === 'FALSE' && payload.speaker_roster_id != null;
  }
  return false; // context, and anything else, never qualifies
}

// ── Timer abstraction ────────────────────────────────────────────────────────
//
// "Injectable timer so tests are instant and deterministic" (task §A). The real
// implementation is real wall-clock time — deliberately NOT tied to the session's
// MediaClock, because the 45s broadcast delay this hold spends slack out of runs in
// wall time regardless of which MediaClock implementation (wall or manual/replay)
// the session happens to use.

export type HoldTimerHandle = unknown;

export interface HoldTimer {
  /** Schedule `fn` to run once, after `ms`. */
  schedule(fn: () => void, ms: number): HoldTimerHandle;
  /** Idempotent: canceling an already-fired or already-canceled handle is a no-op. */
  cancel(handle: HoldTimerHandle): void;
}

export function createRealHoldTimer(): HoldTimer {
  return {
    schedule(fn, ms) {
      return setTimeout(fn, ms);
    },
    cancel(handle) {
      clearTimeout(handle as NodeJS.Timeout);
    },
  };
}

/**
 * Deterministic stand-in for "hold_ms elapsed," for tests. `fireAll()` runs every
 * currently pending callback synchronously, in schedule order, then returns — no
 * real time passes and no event loop tick is needed.
 *
 * A callback that itself schedules a new hold during a `fireAll()` pass is NOT fired
 * by that same pass (matches real timer semantics: a `setTimeout` armed from inside a
 * firing `setTimeout` doesn't run until a later tick).
 */
export interface ManualHoldTimer extends HoldTimer {
  fireAll(): void;
  pendingCount(): number;
}

export function createManualHoldTimer(): ManualHoldTimer {
  let nextHandle = 1;
  const pending = new Map<number, () => void>();

  return {
    schedule(fn) {
      const handle = nextHandle++;
      pending.set(handle, fn);
      return handle;
    },
    cancel(handle) {
      pending.delete(handle as number);
    },
    fireAll() {
      // Snapshot before running anything, so callbacks armed during this pass
      // (see doc comment) wait for a later fireAll(), exactly like real timers.
      const due = [...pending.entries()];
      for (const [handle, fn] of due) {
        if (!pending.delete(handle)) continue; // canceled by an earlier callback in this batch
        fn();
      }
    },
    pendingCount() {
      return pending.size;
    },
  };
}

// ── Held items ────────────────────────────────────────────────────────────────

/** A read-only snapshot of one item currently inside its hold window. */
export interface HeldItem {
  target_id: string;
  track: Track;
  event: Envelope<EventType>;
  confidence: number;
  thresholds: Thresholds;
  marked: boolean;
  /** media_ts when the item entered the hold — NOT when it will release. Release
   *  happens after `hold_ms` of real (wall-clock) time; see the timer abstraction's
   *  header for why the two timebases don't mix here. */
  held_at_media_ts: MediaTs;
  hold_ms: number;
}

export interface PreAirGateInput {
  targetId: string;
  track: Track;
  event: Envelope<EventType>;
  confidence: number;
  thresholds: Thresholds;
  marked: boolean;
  heldAtMediaTs: MediaTs;
  /**
   * This item's own hold, ms. Absent means the gate's default. The policy engine passes a
   * shortened one when the broadcast delay leaves less than the default before the item's
   * moment (policy-engine.ts `holdWindowMs`); the timer is armed with exactly this value.
   */
  holdMs?: number;
}

export interface PreAirGateOptions {
  /** ms an item is held before it releases automatically. Default: DEFAULT_HOLD_MS. */
  hold_ms?: number;
  /** Per-track / per-risk-profile qualification rule. Default: defaultShouldHold. */
  shouldHold?: (track: Track, event: Envelope<EventType>) => boolean;
  /** Default: createRealHoldTimer(). Tests inject createManualHoldTimer(). */
  timer?: HoldTimer;
}

export interface PreAirGate {
  /** The DEFAULT hold. An individual item may be held for less (`PreAirGateInput.holdMs`);
   *  its own length is `HeldItem.hold_ms`. */
  readonly hold_ms: number;
  shouldHold(track: Track, event: Envelope<EventType>): boolean;
  /**
   * Arm the hold for one item. `onRelease` is invoked with no arguments, exactly
   * once, when the timer elapses — see this file's header for why that firing is
   * unconditional and cannot be made to depend on a console.
   */
  hold(input: PreAirGateInput, onRelease: () => void): HeldItem;
  isHeld(targetId: string): boolean;
  /** Cancel one pending hold without releasing it. Returns the item if one was
   *  held, `undefined` otherwise. Never invokes `onRelease`. */
  cancel(targetId: string): HeldItem | undefined;
  /** Cancel every held item matching `predicate` (default: all of them), without
   *  releasing any of them. Returns what was cleared, so the caller can log/emit
   *  for each — this is what backs killTrack/killAll clearing the held queue. */
  clear(predicate?: (item: HeldItem) => boolean): HeldItem[];
  /** Read-only snapshot for the console. Task §A: "expose the held queue so the
   *  console can display it — read-only." Nothing here can mutate gate state. */
  list(): readonly HeldItem[];
}

export function createPreAirGate(options: PreAirGateOptions = {}): PreAirGate {
  const holdMs = options.hold_ms ?? DEFAULT_HOLD_MS;
  const qualifies = options.shouldHold ?? defaultShouldHold;
  const timer = options.timer ?? createRealHoldTimer();

  interface Entry {
    item: HeldItem;
    handle: HoldTimerHandle;
  }
  const entries = new Map<string, Entry>();

  return {
    hold_ms: holdMs,

    shouldHold: qualifies,

    hold(input, onRelease) {
      const item: HeldItem = {
        target_id: input.targetId,
        track: input.track,
        event: input.event,
        confidence: input.confidence,
        thresholds: input.thresholds,
        marked: input.marked,
        held_at_media_ts: input.heldAtMediaTs,
        hold_ms: input.holdMs ?? holdMs,
      };
      const handle = timer.schedule(() => {
        // The timer firing on its own schedule. No branch here — or anywhere in
        // this module — checks for a console, a listener count, or anything else.
        entries.delete(input.targetId);
        onRelease();
      }, item.hold_ms);
      entries.set(input.targetId, { item, handle });
      return item;
    },

    isHeld(targetId) {
      return entries.has(targetId);
    },

    cancel(targetId) {
      const entry = entries.get(targetId);
      if (!entry) return undefined;
      entries.delete(targetId);
      timer.cancel(entry.handle);
      return entry.item;
    },

    clear(predicate) {
      const pred = predicate ?? (() => true);
      const removed: HeldItem[] = [];
      for (const [targetId, entry] of [...entries]) {
        if (!pred(entry.item)) continue;
        entries.delete(targetId);
        timer.cancel(entry.handle);
        removed.push(entry.item);
      }
      return removed;
    },

    list() {
      return [...entries.values()].map((e) => e.item);
    },
  };
}
