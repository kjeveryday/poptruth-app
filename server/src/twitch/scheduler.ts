// ── Poll scheduler — timing against the broadcast delay ────────────────────────
//
// prds/twitch-channel.md §4.1. Purely about WHEN, never about WHETHER. This file
// answers two questions and nothing else:
//
//   1. Given a claim's media_ts and the session's wall-clock start, at what wall-clock
//      instant will the audience actually hear it? (`audienceHearsAtMs`)
//   2. Is there still enough runway before that instant to run a poll at all?
//      (`isPollableByTiming`, §4.1 rules 2-3)
//
// Everything about WHETHER a candidate should become a poll — verdict type,
// confidence, one-poll-at-a-time, preference among competing candidates, title
// truncation — lives in polls.ts (§4.2-4.4), which is the actual `PollScheduler`
// (types.ts) implementation and the thing with state to decide those questions.
// This file is stateless: every export is a pure function plus one small
// injectable-timer primitive (`fireAt`) that polls.ts uses three times over (to
// fire at audience_hears_at, to close a poll after poll_duration_s, and to reveal
// after reveal_gap_s) rather than reimplementing "wait, then call back" three times.
//
// Non-goals: no candidate selection, no poll construction, no Twitch calls, no bus
// access, no model calls. Nothing here knows what a "poll" is beyond a deadline.
//
// §6: the scheduler fires within 1s of target. `fireAt` computes the delay as an
// exact subtraction (`deadlineMs - nowMs()`) and hands it to an injected TimerFn —
// accuracy is then a property of the timer implementation, not of this file's
// arithmetic. Production uses `realTimer` (setTimeout, sub-millisecond drift under
// normal load); tests inject an instant or manually-flushed fake so nothing here
// waits on the wall clock.

import type { MediaTs } from '../core/envelope.ts';
import { realTimer, type TimerFn } from '../feed/ingest/backoff.ts';

const MS_PER_S = 1000;

// ── §4.1 rule 1: the moment the audience hears the claim ───────────────────────

/**
 * `audience_hears_at = session_start_wall + claim_media_ts + broadcast_delay_s`,
 * expressed in wall-clock milliseconds since epoch. This is the load-bearing
 * arithmetic CLAUDE.md flags: media_ts and wall clock are different timebases, and
 * this is the one place they are deliberately combined — to find the wall-clock
 * moment that corresponds to a media-time instant, given the delay OBS is applying.
 */
export function audienceHearsAtMs(
  sessionStartWallMs: number,
  claimMediaTs: MediaTs,
  broadcastDelayS: number,
): number {
  return sessionStartWallMs + claimMediaTs * MS_PER_S + broadcastDelayS * MS_PER_S;
}

// ── §4.1 rules 2-3: is there still tension left? ────────────────────────────────

/**
 * True when `audienceHearsAt` is still in the future by MORE than a poll
 * duration — rule 2's exact phrasing. Equal-to-duration is treated as NOT
 * pollable (strict `>`): a poll that would only just fit before the moment
 * passes leaves no room for it to actually run and close before the reveal
 * would feel stale.
 *
 * False means the pipeline was slower than the configured delay for this claim —
 * §5: "log it, because a high rate here means the pipeline is too slow for the
 * configured delay." This function only reports the fact; the caller (polls.ts)
 * is the one with a logger, so it does the logging.
 */
export function isPollableByTiming(
  audienceHearsAt: number,
  nowMs: number,
  pollDurationS: number,
): boolean {
  return audienceHearsAt - nowMs > pollDurationS * MS_PER_S;
}

// ── Injectable-timer firing primitive ───────────────────────────────────────────

export interface ScheduledFire {
  /** Prevents `onFire` from running if the timer has not resolved yet. A no-op
   *  once it has already fired. */
  cancel(): void;
}

export interface FireOptions {
  /** Defaults to `realTimer` (server/src/feed/ingest/backoff.ts) — the same
   *  injectable-wait seam every reconnect loop in ingest already uses, reused
   *  here rather than re-derived. */
  timer?: TimerFn;
  nowMs?: () => number;
}

/**
 * Calls `onFire` once, after waiting until `deadlineMs` (wall-clock ms since
 * epoch). The delay handed to the timer is `max(0, deadlineMs - nowMs())` —
 * exact by construction, so "fires within 1s of target" reduces to "the injected
 * timer is accurate," which is true of `realTimer` in production and trivially
 * true (instant or manually-flushed) in tests.
 *
 * A deadline already in the past fires as soon as the timer's zero-delay case
 * resolves, rather than throwing or silently doing nothing — callers that only
 * want future deadlines are expected to have already checked `isPollableByTiming`.
 */
export function fireAt(deadlineMs: number, onFire: () => void, opts: FireOptions = {}): ScheduledFire {
  const timer = opts.timer ?? realTimer;
  const nowMs = opts.nowMs ?? Date.now;
  const delayMs = Math.max(0, deadlineMs - nowMs());

  let cancelled = false;
  void timer(delayMs).then(() => {
    if (!cancelled) onFire();
  });

  return {
    cancel(): void {
      cancelled = true;
    },
  };
}
