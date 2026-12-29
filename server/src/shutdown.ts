// ── Bounded shutdown ──────────────────────────────────────────────────────────
//
// main.ts's shutdown() used to await each stage of teardown with no limit. A stage that
// never finished (the first real run: a model call parked in the SDK's retry sleep, with
// no connection open and nothing to cancel it) meant `session.ended` was never written,
// the stores were never closed, the recap never went up, and the process had to be
// killed with SIGKILL — which also loses the token report.
//
// A ShutdownGuard gives every awaited stage a deadline. A stage that exceeds it is named
// on the console, remembered (`abandoned`, which goes into `session.ended` so a later
// reader of the record knows the tail may be incomplete), and left running in the
// background while shutdown moves on. A second signal calls force(), which collapses
// every remaining wait to FORCED_WAIT_MS.
//
// Non-goals: this cancels nothing. An abandoned stage keeps running until the process
// exits; it has no way to stop an in-flight model call, and does not need one, because
// the process is on its way out.

import type { AbandonedPhase, ShutdownAbandonCause } from './core/envelope.ts';

// ── Deadlines (all INITIAL VALUES, chosen without data) ───────────────────────
//
// The tracks' stages run concurrently, so these are not additive in practice: by the time
// shutdown is waiting on rhetoric, verdict and context have had their time.
//
//   feed        Deepgram's own flush wait is 5 s; the rest of stopFeed is local.
//   verdict     The longest honest chain: fast pass, then a web-search retrieval, then the
//               three-lens panel. Cutting it short means a claim that was paid for never airs.
//   context     Detection, a web-search retrieval, a selection call.
//   rhetoric    Detector, then steelman and receipts in parallel.
//   flush       Local SQLite writes. Seconds would already be a fault.
//   close       One server or store. They close local sockets.

export const SHUTDOWN_DEADLINES_MS = {
  feed: 10_000,
  verdict: 30_000,
  context: 20_000,
  rhetoric: 20_000,
  flush: 5_000,
  close: 5_000,
} as const;

/** Slack added to the pre-air hold drain's own bound (hold length + 2 s) for the outer limit. */
export const PRE_AIR_DRAIN_SLACK_MS = 3_000;

/** After a second signal, the most any single remaining wait is allowed. */
export const FORCED_WAIT_MS = 250;

/** After a second signal, how long before the process exits regardless. */
export const FORCED_HARD_DEADLINE_MS = 10_000;

/**
 * The whole of shutdown, outside the air-delay drain (which has its own, longer bound and
 * is added to this): the sum of every stage's deadline plus margin. Past it the process
 * writes what it can and exits.
 */
export const HARD_DEADLINE_MS =
  SHUTDOWN_DEADLINES_MS.feed +
  SHUTDOWN_DEADLINES_MS.verdict +
  SHUTDOWN_DEADLINES_MS.context +
  SHUTDOWN_DEADLINES_MS.rhetoric +
  SHUTDOWN_DEADLINES_MS.flush +
  5 * SHUTDOWN_DEADLINES_MS.close +
  30_000;

/** A second signal this soon after the first is one keypress delivered twice (npm forwards it). */
export const SIGNAL_DEBOUNCE_MS = 1_000;

// ── Guard ─────────────────────────────────────────────────────────────────────

export type PhaseOutcome = 'finished' | ShutdownAbandonCause;

export interface ShutdownGuardOptions {
  /** Where the "did not finish" lines go. Defaults to console.warn. */
  log?: (line: string) => void;
  /** Overrides FORCED_WAIT_MS. */
  forcedWaitMs?: number;
}

function seconds(ms: number): string {
  const s = ms / 1000;
  return Number.isInteger(s) ? `${s}s` : `${s.toFixed(1)}s`;
}

export class ShutdownGuard {
  readonly #log: (line: string) => void;
  readonly #forcedWaitMs: number;
  readonly #abandoned: AbandonedPhase[] = [];
  #forced = false;
  #resolveForced!: () => void;
  readonly #forceListeners = new Set<() => void>();

  /** Resolves when force() is first called. Long waits outside phase() race it. */
  readonly forcedSignal: Promise<void>;

  constructor(opts: ShutdownGuardOptions = {}) {
    this.#log = opts.log ?? ((line) => console.warn(line));
    this.#forcedWaitMs = opts.forcedWaitMs ?? FORCED_WAIT_MS;
    this.forcedSignal = new Promise<void>((resolve) => {
      this.#resolveForced = resolve;
    });
  }

  get abandoned(): readonly AbandonedPhase[] {
    return this.#abandoned;
  }

  get forced(): boolean {
    return this.#forced;
  }

  /** Notes a stage given up on by something other than phase() (the hard deadline). */
  record(phase: string, cause: ShutdownAbandonCause): void {
    this.#abandoned.push({ phase, cause });
  }

  /** Idempotent. Every wait that has not finished yet gives up within `forcedWaitMs`. */
  force(): void {
    if (this.#forced) return;
    this.#forced = true;
    this.#resolveForced();
    for (const listener of [...this.#forceListeners]) listener();
  }

  /**
   * Runs one stage and waits at most `deadlineMs` for it. Never throws and never waits
   * longer than the deadline, however `run` misbehaves (throws synchronously, rejects,
   * returns a promise that never settles). A stage that does not finish is recorded
   * in `abandoned` and logged by name; the caller carries on.
   */
  async phase(name: string, deadlineMs: number, run: () => unknown): Promise<PhaseOutcome> {
    let work: Promise<unknown>;
    try {
      work = Promise.resolve(run());
    } catch (err) {
      return this.#abandon(name, 'error', err);
    }
    // An abandoned stage may still reject later; nobody is listening by then.
    work.catch(() => {});

    // The deadline timer is deliberately NOT unref'd: if everything else in the process
    // has gone quiet, an unref'd timer would let the process exit silently with the
    // stage still pending, which is the failure this class exists to prevent.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onForce: (() => void) | undefined;
    try {
      const timeout = new Promise<{ outcome: 'deadline' | 'forced' }>((resolve) => {
        const arm = (ms: number, outcome: 'deadline' | 'forced'): void => {
          clearTimeout(timer);
          timer = setTimeout(() => resolve({ outcome }), ms);
        };
        if (this.#forced) {
          arm(this.#forcedWaitMs, 'forced');
          return;
        }
        arm(deadlineMs, 'deadline');
        // A force() after this stage began cuts its remaining wait short.
        onForce = () => arm(this.#forcedWaitMs, 'forced');
        this.#forceListeners.add(onForce);
      });

      const settled = await Promise.race([
        work.then(
          () => ({ outcome: 'finished' as const }),
          (err: unknown) => ({ outcome: 'error' as const, err }),
        ),
        timeout,
      ]);

      if (settled.outcome === 'finished') return 'finished';
      if (settled.outcome === 'error') return this.#abandon(name, 'error', settled.err);
      return this.#abandon(name, settled.outcome, undefined, deadlineMs);
    } finally {
      clearTimeout(timer);
      if (onForce !== undefined) this.#forceListeners.delete(onForce);
    }
  }

  #abandon(name: string, cause: ShutdownAbandonCause, err?: unknown, deadlineMs?: number): PhaseOutcome {
    this.#abandoned.push({ phase: name, cause });
    const message = err instanceof Error ? err.message : String(err);
    if (cause === 'error') this.#log(`[main] shutdown: ${name} failed: ${message} — continuing`);
    else if (cause === 'forced') this.#log(`[main] shutdown: ${name} abandoned (second signal) — continuing`);
    else this.#log(`[main] shutdown: ${name} did not finish in ${seconds(deadlineMs ?? 0)} — continuing`);
    return cause;
  }
}
