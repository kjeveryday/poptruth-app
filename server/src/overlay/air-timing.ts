// ── Air timing — hold everything until the audience reaches its moment ────────
//
// The broadcast video is shown `delayS` seconds late (default 45) so analysis can
// land on the speech it is about. The audience therefore hears media position m at
//
//     session_media_start + m + delayS          (wall clock)
//
// and anything the overlay sends must wait until then. This file is that wait, and
// nothing else: it decides WHEN, never WHETHER (that is the policy engine) and never
// WHAT (that is the composer).
//
// Everything here is in MEDIA time. The clock handed in is the session's media clock
// (the same one that stamps every envelope), the anchors are envelope `media_ts`, and
// `emitted_at` is never consulted — it is wall clock at emission and says nothing
// about when the audience hears anything (CLAUDE.md "media_ts vs emitted_at").
//
// Late items. An item that clears AFTER its moment has passed — analysis took longer
// than the delay — is released immediately and counted. A rising late count is the
// signal that the delay is too short for the pipeline's real latency; nothing is
// dropped, because a late card is still true and still sourced.
//
// Cancellation. A veto, a kill, or a retraction that arrives while an item waits
// removes it, and it never reaches a viewer. That is the point of holding: the hold
// window is where the pre-air veto actually protects people (producer/pre-air.ts
// holds 5 s; this holds the rest).
//
// Lanes. Items in the same lane are released in the order they were scheduled, never
// earlier than the item before them (an interim ticker line must not overtake the
// final that replaces it). Cards use no lane: each is anchored on its own claim.
//
// Non-goals: no persistence (a restart drops what was waiting — the record has it all),
// no re-ordering across lanes, and no judgement about what is worth showing.

import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import type { OverlayRegion } from './types.ts';

/** Ordinary jitter between audio position and the wall-based media clock is tolerated silently. */
const FUTURE_ANCHOR_TOLERANCE_S = 5;

export type AirKind = 'card' | 'ticker' | 'research' | 'end';

export interface AirTimingOptions {
  /** Seconds the audience is behind the analysis. 0 disables holding entirely. */
  delayS: number;
  /**
   * Seconds added to every release time. Positive shows items later than the exact
   * moment, negative earlier. The trim for the residual skew between the analysed
   * audio and the delayed video — measured with the clap test in docs/OBS-SETUP.md.
   */
  leadInS?: number;
  /** The session media clock. */
  mediaNow: () => number;
  scheduler: Scheduler;
  /** Called when a CARD clears after its moment. Ticker/research lateness is counted, not logged. */
  onLate?: (info: LateInfo) => void;
  /** An anchor later than the media clock — a timestamp bug upstream. */
  onDefect?: (detail: string) => void;
}

export interface LateInfo {
  key: string;
  late_by_s: number;
  delay_s: number;
}

export interface AirTimingStats {
  delay_s: number;
  lead_in_s: number;
  /** Cards currently waiting. */
  pending_cards: number;
  /** Everything currently waiting, all kinds. */
  pending_total: number;
  cards_held: number;
  cards_on_time: number;
  /** Cards that cleared after their moment. High relative to held = delay too short. */
  cards_late: number;
  /** Largest lateness seen, seconds. */
  max_late_s: number;
  /** Waiting items removed before release (veto / kill). */
  cancelled: number;
  /** Ticker / research items released late — informational. */
  other_late: number;
  /** Items whose anchor was in the future (clamped to now). Should be 0; non-zero is a timestamp bug. */
  future_anchors: number;
}

export interface AirEntry {
  /** Stable id, so a veto can find the thing it is cancelling. */
  key: string;
  kind: AirKind;
  /** The envelope `media_ts` this item is about. */
  anchorMediaTs: number;
  /** Items in one lane never overtake each other. */
  lane?: string;
  /** For region kills. */
  region?: OverlayRegion | null;
  /** The envelope event id this item is about — lets a view leave out what is still waiting. */
  tag?: string;
  run: () => void;
}

/** A read-only view of one waiting item. `releaseAtMediaTs` is when the audience reaches it. */
export interface PendingView {
  key: string;
  kind: AirKind;
  region: OverlayRegion | null;
  tag: string | undefined;
  anchorMediaTs: number;
  releaseAtMediaTs: number;
}

export interface AirTiming {
  readonly enabled: boolean;
  schedule(entry: AirEntry): void;
  cancel(key: string): boolean;
  /** Cancels every waiting item for which `predicate` is true; returns how many. */
  cancelWhere(predicate: (entry: AirEntry) => boolean): number;
  isPending(key: string): boolean;
  forEachPending(fn: (entry: AirEntry) => void): void;
  /** What is waiting, soonest release first. A copy: nothing here can alter the wait. */
  pending(): PendingView[];
  /** Resolves when nothing is waiting. */
  drain(): Promise<void>;
  stats(): AirTimingStats;
  dispose(): void;
}

interface Waiting {
  entry: AirEntry;
  timer: SchedulerHandle;
  /** Media time the audience reaches the item (after the lane floor and lead-in). */
  releaseAt: number;
}

export function createAirTiming(options: AirTimingOptions): AirTiming {
  const delayS = options.delayS;
  if (!Number.isFinite(delayS) || delayS < 0) {
    throw new Error(`air delay must be a non-negative number of seconds, got ${delayS}`);
  }
  const leadInS = options.leadInS ?? 0;
  const enabled = delayS > 0;

  const waiting = new Map<string, Waiting>();
  const laneFloor = new Map<string, number>();
  let drainWaiters: Array<() => void> = [];

  const stats = {
    cardsHeld: 0,
    cardsOnTime: 0,
    cardsLate: 0,
    maxLateS: 0,
    cancelled: 0,
    otherLate: 0,
    futureAnchors: 0,
  };

  function settleDrain(): void {
    if (waiting.size > 0) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function release(entry: AirEntry, lateByS: number): void {
    if (lateByS > 0.001) {
      if (entry.kind === 'card') {
        stats.cardsLate++;
        stats.maxLateS = Math.max(stats.maxLateS, lateByS);
        options.onLate?.({ key: entry.key, late_by_s: lateByS, delay_s: delayS });
      } else {
        stats.otherLate++;
      }
    } else if (entry.kind === 'card') {
      stats.cardsOnTime++;
    }
    entry.run();
  }

  return {
    enabled,

    schedule(entry) {
      if (!enabled) {
        entry.run();
        return;
      }

      // An item cannot be about a moment that has not happened yet. If its anchor is
      // ahead of the media clock, something upstream stamped it wrongly (an ASR result
      // with no word timings once fell back to epoch seconds, ~1.7 billion). Believing
      // it would hold the item for decades; treat the moment as now instead.
      let anchor = entry.anchorMediaTs;
      const now = options.mediaNow();
      if (anchor > now) {
        if (anchor > now + FUTURE_ANCHOR_TOLERANCE_S) {
          stats.futureAnchors++;
          options.onDefect?.(
            `[overlay/air-timing] ${entry.key} is anchored ${anchor.toFixed(1)}s but the media clock reads ${now.toFixed(1)}s; airing as if it were now`,
          );
        }
        anchor = now;
      }

      let releaseAt = anchor + delayS + leadInS;
      if (entry.lane !== undefined) {
        releaseAt = Math.max(releaseAt, laneFloor.get(entry.lane) ?? -Infinity);
        laneFloor.set(entry.lane, releaseAt);
      }

      const lateByS = now - releaseAt;
      if (lateByS >= 0) {
        // Its moment has already arrived (or passed): no waiting.
        release(entry, lateByS);
        return;
      }

      if (entry.kind === 'card') stats.cardsHeld++;
      const timer = options.scheduler.after(Math.ceil(-lateByS * 1000), () => {
        waiting.delete(entry.key);
        // Timer fired on schedule: it is on time by construction.
        release(entry, 0);
        settleDrain();
      });
      waiting.set(entry.key, { entry, timer, releaseAt });
    },

    cancel(key) {
      const w = waiting.get(key);
      if (!w) return false;
      w.timer.cancel();
      waiting.delete(key);
      stats.cancelled++;
      settleDrain();
      return true;
    },

    cancelWhere(predicate) {
      let n = 0;
      for (const [key, w] of [...waiting]) {
        if (!predicate(w.entry)) continue;
        w.timer.cancel();
        waiting.delete(key);
        stats.cancelled++;
        n++;
      }
      if (n > 0) settleDrain();
      return n;
    },

    isPending(key) {
      return waiting.has(key);
    },

    forEachPending(fn) {
      for (const w of waiting.values()) fn(w.entry);
    },

    pending() {
      return [...waiting.values()]
        .map((w) => ({
          key: w.entry.key,
          kind: w.entry.kind,
          region: w.entry.region ?? null,
          tag: w.entry.tag,
          anchorMediaTs: w.entry.anchorMediaTs,
          releaseAtMediaTs: w.releaseAt,
        }))
        .sort((a, b) => a.releaseAtMediaTs - b.releaseAtMediaTs);
    },

    drain() {
      if (waiting.size === 0) return Promise.resolve();
      return new Promise((resolve) => drainWaiters.push(resolve));
    },

    stats() {
      let pendingCards = 0;
      for (const w of waiting.values()) if (w.entry.kind === 'card') pendingCards++;
      return {
        delay_s: delayS,
        lead_in_s: leadInS,
        pending_cards: pendingCards,
        pending_total: waiting.size,
        cards_held: stats.cardsHeld,
        cards_on_time: stats.cardsOnTime,
        cards_late: stats.cardsLate,
        max_late_s: stats.maxLateS,
        cancelled: stats.cancelled,
        other_late: stats.otherLate,
        future_anchors: stats.futureAnchors,
      };
    },

    dispose() {
      for (const w of waiting.values()) w.timer.cancel();
      waiting.clear();
      settleDrain();
    },
  };
}
