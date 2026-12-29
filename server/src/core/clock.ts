// ── Media clock ───────────────────────────────────────────────────────────────
//
// media_ts is seconds since session media start. It is the only timebase used for
// display, card anchoring, and alignment — the broadcast runs on a ~45s delay, so
// wall clock and what the audience is hearing are different things.
//
// Two implementations. The wall clock drives live RTMP. The manual clock drives
// file replay and tests, where media time must advance deterministically rather
// than with real elapsed time.

import type { MediaTs } from './envelope.ts';

export interface MediaClock {
  /** Seconds since media start. Zero before start(). */
  now(): MediaTs;
  /** Sets the zero point. Idempotent — a second call is ignored. */
  start(): void;
  readonly started: boolean;
}

export class WallMediaClock implements MediaClock {
  #startedAtMs: number | null = null;
  readonly #nowMs: () => number;

  constructor(nowMs: () => number = Date.now) {
    this.#nowMs = nowMs;
  }

  get started(): boolean {
    return this.#startedAtMs !== null;
  }

  start(): void {
    this.#startedAtMs ??= this.#nowMs();
  }

  now(): MediaTs {
    if (this.#startedAtMs === null) return 0;
    return (this.#nowMs() - this.#startedAtMs) / 1000;
  }
}

/**
 * Media time is set explicitly by the caller. File replay advances it from ASR word
 * timings; tests advance it by hand. A re-run may run faster than real time, so its
 * media_ts must never derive from elapsed wall clock.
 */
export class ManualMediaClock implements MediaClock {
  #ts: MediaTs = 0;
  #started = false;

  get started(): boolean {
    return this.#started;
  }

  start(): void {
    this.#started = true;
  }

  now(): MediaTs {
    return this.#ts;
  }

  /** Move media time forward. Never moves backward — a late arrival keeps the last position. */
  advanceTo(ts: MediaTs): void {
    if (ts > this.#ts) this.#ts = ts;
  }
}
