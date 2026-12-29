// ── Backoff ───────────────────────────────────────────────────────────────────
//
// Exponential backoff with jitter and a retry ceiling, shared by every reconnect
// loop in ingest (RTMP publisher drops, ASR disconnects elsewhere). Pure: `next()`
// only computes a delay and advances internal state, it never sleeps. Callers that
// need to actually wait use the separate `TimerFn` seam below, which they inject —
// that split is what keeps both halves deterministic under test.
//
// Non-goal: this module does not retry anything itself. It hands out delays; the
// caller decides what "retry" means for its own connection.

// ── Delay computation ────────────────────────────────────────────────────────

export interface BackoffOptions {
  /** Delay before the first retry, in ms. */
  baseMs?: number;
  /** Multiplier applied per attempt. */
  factor?: number;
  /** Fractional jitter applied symmetrically, e.g. 0.2 = ±20%. */
  jitterRatio?: number;
  /** Upper bound on any single delay, in ms, applied before jitter. */
  capMs?: number;
  /** Number of retries allowed before `next()` starts returning null. */
  ceiling?: number;
  /** Source of randomness in [0, 1). Inject a fixed value for deterministic tests. */
  random?: () => number;
}

export interface ResolvedBackoffOptions {
  readonly baseMs: number;
  readonly factor: number;
  readonly jitterRatio: number;
  readonly capMs: number;
  readonly ceiling: number;
}

/** CLAUDE.md-adjacent tuned defaults, carried into the server as initial values. */
export const DEFAULT_BACKOFF_OPTIONS: ResolvedBackoffOptions = {
  baseMs: 250,
  factor: 2,
  jitterRatio: 0.2,
  capMs: 10_000,
  ceiling: 8,
};

/**
 * Exponential backoff with jitter and a hard retry ceiling. Stateful but otherwise
 * pure — `next()` never touches the clock or a timer, so tests need no fake timers,
 * only a fixed `random`.
 */
export class Backoff {
  readonly #opts: ResolvedBackoffOptions;
  readonly #random: () => number;
  #attempt = 0;

  constructor(opts: BackoffOptions = {}) {
    this.#opts = {
      baseMs: opts.baseMs ?? DEFAULT_BACKOFF_OPTIONS.baseMs,
      factor: opts.factor ?? DEFAULT_BACKOFF_OPTIONS.factor,
      jitterRatio: opts.jitterRatio ?? DEFAULT_BACKOFF_OPTIONS.jitterRatio,
      capMs: opts.capMs ?? DEFAULT_BACKOFF_OPTIONS.capMs,
      ceiling: opts.ceiling ?? DEFAULT_BACKOFF_OPTIONS.ceiling,
    };
    this.#random = opts.random ?? Math.random;
  }

  /** Number of delays handed out since construction or the last `reset()`. */
  get attempt(): number {
    return this.#attempt;
  }

  /** True once `ceiling` delays have been handed out. */
  get exhausted(): boolean {
    return this.#attempt >= this.#opts.ceiling;
  }

  /**
   * Delay in ms for the next retry, or `null` once the ceiling is reached. Advances
   * the attempt counter on every non-null call — including the null-returning call
   * that discovers the ceiling, so `attempt` never exceeds `ceiling`.
   */
  next(): number | null {
    if (this.#attempt >= this.#opts.ceiling) return null;
    const raw = Math.min(this.#opts.baseMs * this.#opts.factor ** this.#attempt, this.#opts.capMs);
    this.#attempt++;
    const jitter = 1 + (this.#random() * 2 - 1) * this.#opts.jitterRatio;
    return Math.round(raw * jitter);
  }

  /** Back to attempt zero. Called on a successful reconnect. */
  reset(): void {
    this.#attempt = 0;
  }
}

// ── Timer seam ───────────────────────────────────────────────────────────────

/** Resolves after `ms` milliseconds. Consumers inject this so waits are fake under test. */
export type TimerFn = (ms: number) => Promise<void>;

/** Real wall-clock wait. Production default; tests supply an instant-resolving fake. */
export const realTimer: TimerFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
