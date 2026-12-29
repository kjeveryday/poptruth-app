// ── Screen occupancy throttle — §4.3, §4.2 rule 6 ─────────────────────────────
//
// Two throttles live here, composed into one gate a bubble-emitting caller
// checks before airing anything:
//
//   1. Occupancy (§4.3): the screen is "quiet" when no VERDICT or RHETORIC
//      finding has aired in the last QUIET_WINDOW_S (20s) of media time.
//      Bubbles never compete with verdicts for attention — during a fast
//      exchange where the verdict track is producing steadily, this track
//      stays silent throughout, and that is correct behavior, not a fault.
//      Do not "fix" this later by giving context a way to interrupt or queue
//      behind verdicts; the silence is the design.
//
//   2. Minimum bubble interval (§4.2 rule 6): regardless of occupancy, no
//      bubble airs within MIN_BUBBLE_INTERVAL_S (90s) of the previous one.
//
// Both are point-in-time checks with no memory of a rejected attempt. §5's
// edge cases are structural consequences of that, not special-cased
// behavior: "a topic change during the 90s minimum interval is skipped, and
// the next detection pass catches it if it persists" and "overlay busy for a
// long stretch → the track stays silent throughout, no backlog, no catch-up
// burst" both fall out of never queuing a skipped attempt. A stale bubble is
// worse than no bubble (§6) — there is nothing here that could produce one.
//
// §4.3 rule 8: occupancy is derived from `decision` events on the bus. No new
// dependency on the overlay.
//
// Non-goals: no retrieval, no bubble selection or copywriting (selection.ts),
// no balance or repetition logic (balance.ts / repetition.ts) — this file
// only answers "is now a legal moment to even consider airing a bubble?".

import type { SessionBus } from '../core/bus.ts';
import type { Envelope, MediaTs, Track } from '../core/envelope.ts';
import { MIN_BUBBLE_INTERVAL_S, QUIET_WINDOW_S, type OccupancyMonitor } from './types.ts';

// ── DecisionOccupancyMonitor ──────────────────────────────────────────────────

/** Only these two tracks compete for screen attention (§4.3 rule 9). A
 *  bubble's own `context` decisions are recorded (the OccupancyMonitor
 *  interface accepts the value) but never counted toward quiet/busy — a
 *  bubble does not compete with itself. */
const COMPETING_TRACKS: ReadonlySet<Track> = new Set(['verdict', 'rhetoric']);

export class DecisionOccupancyMonitor implements OccupancyMonitor {
  #lastVerdictAiredAt: MediaTs | null = null;
  #lastRhetoricAiredAt: MediaTs | null = null;
  #lastContextAiredAt: MediaTs | null = null;

  noteAired(track: 'verdict' | 'rhetoric' | 'context', atMediaTs: MediaTs): void {
    if (track === 'verdict') this.#lastVerdictAiredAt = atMediaTs;
    else if (track === 'rhetoric') this.#lastRhetoricAiredAt = atMediaTs;
    else this.#lastContextAiredAt = atMediaTs;
  }

  /** §4.3 rule 9: quiet means no verdict or rhetoric finding aired in the
   *  last QUIET_WINDOW_S of media time. Nothing having ever aired is quiet. */
  isQuiet(atMediaTs: MediaTs): boolean {
    const last = Math.max(this.#lastVerdictAiredAt ?? -Infinity, this.#lastRhetoricAiredAt ?? -Infinity);
    if (last === -Infinity) return true;
    return atMediaTs - last >= QUIET_WINDOW_S;
  }

  /** Diagnostics only — not part of the OccupancyMonitor contract. */
  get lastContextAiredAt(): MediaTs | null {
    return this.#lastContextAiredAt;
  }

  /** Diagnostics only: the latest verdict or rhetoric airing, the one `isQuiet` measures from. */
  get lastCompetingAiredAt(): MediaTs | null {
    if (this.#lastVerdictAiredAt === null && this.#lastRhetoricAiredAt === null) return null;
    return Math.max(this.#lastVerdictAiredAt ?? -Infinity, this.#lastRhetoricAiredAt ?? -Infinity);
  }
}

// ── Bus wiring — occupancy ────────────────────────────────────────────────────

export interface BusSubscriptionHandle {
  /** Detaches the bus subscription. Idempotent. */
  stop(): void;
}

/**
 * §4.3 rule 8: derived from `decision` events on the bus, nothing else — no
 * subscription to the overlay or to `verdict` / `rhetoric.finding` directly.
 * Rule 10 / acceptance 3: only `aired` and `aired_marked` outcomes count. A
 * `suppressed`, `vetoed`, or `killed` decision never held the screen, so it
 * must never mark it busy — that distinction is the entire reason this reads
 * `decision.outcome` instead of just "a verdict or rhetoric finding existed".
 */
export function attachOccupancyMonitor(bus: SessionBus, monitor: OccupancyMonitor): BusSubscriptionHandle {
  const off = bus.on('decision', (event: Envelope<'decision'>) => {
    if (!COMPETING_TRACKS.has(event.payload.track)) return;
    if (event.payload.outcome !== 'aired' && event.payload.outcome !== 'aired_marked') return;
    monitor.noteAired(event.payload.track, event.media_ts);
  });
  return { stop: () => off() };
}

// ── Bubble throttle — §4.2 rule 6 combined with occupancy (§4.3) ─────────────

export type BubbleSkipReason = 'busy' | 'min_interval';

export type BubbleGateOutcome = { allowed: true } | { allowed: false; reason: BubbleSkipReason };

/**
 * The single gate a bubble-emitting caller (selection.ts) checks before
 * airing anything. Composes the 90s minimum-interval throttle with the
 * occupancy quiet check; see the file header for why neither side of this
 * gate ever queues a rejected attempt.
 */
export class BubbleThrottle {
  readonly #occupancy: OccupancyMonitor;
  #lastBubbleAiredAt: MediaTs | null = null;

  constructor(occupancy: OccupancyMonitor) {
    this.#occupancy = occupancy;
  }

  /**
   * §4.2 rules 5-7: a bubble is considered on topic change, subject to (a)
   * the 90s minimum interval since the last bubble and (b) the screen being
   * quiet. The interval check runs first and short-circuits — §5's "topic
   * changes during the 90s minimum interval" are dropped by this check
   * before occupancy is even consulted, matching the edge-case table's
   * "skip; the next detection pass will catch it if it persists".
   */
  mayEmit(atMediaTs: MediaTs): BubbleGateOutcome {
    if (this.#lastBubbleAiredAt !== null && atMediaTs - this.#lastBubbleAiredAt < MIN_BUBBLE_INTERVAL_S) {
      return { allowed: false, reason: 'min_interval' };
    }
    if (!this.#occupancy.isQuiet(atMediaTs)) {
      return { allowed: false, reason: 'busy' };
    }
    return { allowed: true };
  }

  /** Call only when a bubble actually aired. §4.2 rule 6 windows off the
   *  previous AIRED bubble, not off every attempt considered. */
  noteBubbleAired(atMediaTs: MediaTs): void {
    this.#lastBubbleAiredAt = atMediaTs;
  }

  /** Diagnostics only. */
  get lastBubbleAiredAt(): MediaTs | null {
    return this.#lastBubbleAiredAt;
  }
}

// ── Bus wiring — bubble throttle ──────────────────────────────────────────────

/**
 * Feeds BubbleThrottle.noteBubbleAired from the same `decision` stream
 * attachOccupancyMonitor reads, so both throttles derive from the bus and
 * neither needs a caller to remember to call back in after a bubble airs.
 * Only `context` track decisions count here — verdict/rhetoric airings are
 * what occupancy watches, not what the bubble interval windows off of.
 */
export function attachBubbleThrottle(bus: SessionBus, throttle: BubbleThrottle): BusSubscriptionHandle {
  const off = bus.on('decision', (event: Envelope<'decision'>) => {
    if (event.payload.track !== 'context') return;
    if (event.payload.outcome !== 'aired' && event.payload.outcome !== 'aired_marked') return;
    throttle.noteBubbleAired(event.media_ts);
  });
  return { stop: () => off() };
}
