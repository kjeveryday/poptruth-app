// ── ASR provider shared helpers ─────────────────────────────────────────────
//
// Small pure pieces shared by DeepgramProvider (live) and FixtureAsrProvider
// (replay), factored out so neither duplicates word-timing derivation or
// timer plumbing. Reconnect backoff itself is NOT here — DeepgramProvider
// reuses the `Backoff` class already built for RTMP reconnects
// (../ingest/backoff.ts), since PRD 4.8's tuned values (base 250ms, factor 2,
// jitter, cap 10s, ceiling 8) are the same backoff every reconnect loop in
// ingest uses, and duplicating that math here would just be two places to
// keep in sync.

import type { AsrWord } from '../types.ts';
import type { MediaTs } from '../../core/envelope.ts';

// ── Word-timing derivation ──────────────────────────────────────────────────
//
// media_ts and confidence always derive from ASR word timings, never arrival
// time (PRD 4.2 rule 8). Both providers need this: Deepgram to map its wire
// format, and the fixture provider to fill in fields a fixture author omitted.

/** Mean word confidence. 0 for an empty word list — callers must not call this
 * on the "no word timings" edge case; that path has its own fallback. */
export function meanConfidence(words: readonly AsrWord[]): number {
  if (words.length === 0) return 0;
  let sum = 0;
  for (const w of words) sum += w.confidence;
  return sum / words.length;
}

/** Earliest word start and latest word end. Words need not be pre-sorted. */
export function wordsSpan(words: readonly AsrWord[]): { start: MediaTs; end: MediaTs } {
  let start = Infinity;
  let end = -Infinity;
  for (const w of words) {
    if (w.start < start) start = w.start;
    if (w.end > end) end = w.end;
  }
  return { start: Number.isFinite(start) ? start : 0, end: Number.isFinite(end) ? end : 0 };
}

// ── Logging ──────────────────────────────────────────────────────────────────
//
// Just enough to satisfy "log a warning" (PRD §5, text with no word timings)
// without hard-wiring console access into a class other agents will construct
// inside tests.

export interface AsrLogger {
  warn(message: string): void;
}

export const consoleLogger: AsrLogger = {
  warn(message: string) {
    console.warn(`[asr] ${message}`);
  },
};

// ── Scheduler ────────────────────────────────────────────────────────────────
//
// FixtureAsrProvider schedules many independent, cancellable callbacks (one
// per utterance, plus optional interim previews and scripted degradations) —
// a shape `TimerFn` (../ingest/backoff.ts's single sequential await) doesn't
// fit. This is the fixture provider's timer seam; ManualScheduler is also
// used directly by asr tests that need deterministic control over it.

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Deterministic scheduler for tests: `setTimeout` registers a callback against
 * a virtual clock that only moves when `advance()` is called. Timers due at
 * the same virtual instant run in registration order. No real waiting.
 */
export class ManualScheduler implements Scheduler {
  #now = 0;
  #nextId = 1;
  readonly #timers: Array<{ id: number; at: number; fn: () => void; cancelled: boolean }> = [];

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.#nextId++;
    this.#timers.push({ id, at: this.#now + Math.max(0, ms), fn, cancelled: false });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const timer = this.#timers.find((t) => t.id === handle);
    if (timer) timer.cancelled = true;
  }

  /** Move virtual time forward by `ms`, running every timer now due, in order. */
  advance(ms: number): void {
    const target = this.#now + ms;
    for (;;) {
      const due = this.#timers
        .filter((t) => !t.cancelled && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      due.cancelled = true; // consumed — a timer fires once
      this.#now = due.at;
      due.fn();
    }
    this.#now = target;
  }

  now(): number {
    return this.#now;
  }
}
