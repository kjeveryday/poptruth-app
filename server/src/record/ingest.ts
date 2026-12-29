// ── Ingest — bus subscription, reordering, gap detection ──────────────────────
//
// Wires an EventLogStore up to a SessionBus (prds/session-record.md §4.1-4.2). This
// file owns arrival ordering, gap detection, and write retry. It does not decide
// anything and it stores nothing itself — SqliteEventLogStore (log-store.ts) is the
// only thing that touches SQLite.
//
// Non-goals of this file:
//   - No derived views, no dedup index — views.ts / dedup.ts, another agent.
//   - No judgment, no model calls.
//   - No corrections handling (4.3) — that's a views.ts concern; the log itself just
//     appends whatever arrives, corrections included, without special-casing them.

import type { Envelope, EventType, PayloadFor } from '../core/envelope.ts';
import type { Subscriber, Unsubscribe } from '../core/bus.ts';
import type { EventLogStore, RecordAlertSink } from './types.ts';
import { Backoff, type BackoffOptions, type TimerFn, realTimer } from '../feed/ingest/backoff.ts';

// ── Bus dependency ────────────────────────────────────────────────────────────
//
// Depends on the minimal structural surface it actually uses, rather than the
// concrete `SessionBus` class. A real SessionBus satisfies this without any change.
//
// Why not depend on SessionBus directly: SessionBus.emit() assigns the next seq and
// delivers to subscribers synchronously and atomically (core/bus.ts), so a real bus
// can never actually hand `onAll` an out-of-order sequence — arrival order and seq
// order are the same thing by construction. §4.2 rule 7 still requires this module
// to buffer and reorder defensively (a future transport, or a second writer, might
// not offer that guarantee), so the tests need a way to *produce* out-of-order
// delivery to prove the buffering actually works. A `BusLike` test double can do
// that; a concrete `SessionBus` cannot, and its private fields make it un-fakeable
// structurally. Deliberately not in types.ts, which this file must not edit.
export interface BusLike {
  readonly sessionId: string;
  /** Highest seq assigned so far. Used as `detected_at_seq` when a gap is declared. */
  readonly seq: number;
  onAll(fn: Subscriber): Unsubscribe;
  emit<T extends EventType>(type: T, payload: PayloadFor<T>, mediaTs?: number): Envelope<T>;
}

// ── Reorder window ───────────────────────────────────────────────────────────
//
// §4.2 rule 7: out-of-order arrival is buffered briefly and reordered before write.
// 300ms is an initial value, not a tuned one (CLAUDE.md: constants ported without
// production data are starting points). It's sized to comfortably absorb ordinary
// jitter between independently-scheduled track pipelines publishing to the same
// bus — verdict/rhetoric/context calls that resolve microseconds apart — while
// staying short enough that a genuine drop is reported to the operator well inside
// the ~45s broadcast delay, and small enough that it barely touches the ≤5s crash
// loss window in §6 (see `flush()` below for the actual accounting).
export const DEFAULT_REORDER_WINDOW_MS = 300;

// ── Injectable scheduler ─────────────────────────────────────────────────────
//
// A separate seam from Backoff's TimerFn: the gap timer must be cancellable (a late
// arrival clears it), where backoff's wait is a plain await-and-retry. Tests inject
// a fake scheduler so gap detection needs no real waiting.

export interface SchedulerHandle {
  cancel(): void;
}

export interface Scheduler {
  after(ms: number, fn: () => void): SchedulerHandle;
}

export const realScheduler: Scheduler = {
  after(ms, fn) {
    const handle = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(handle) };
  },
};

// ── Ingest ────────────────────────────────────────────────────────────────────

export interface IngestOptions {
  /** §4.2 rule 7. Default DEFAULT_REORDER_WINDOW_MS; see the note above. */
  reorderWindowMs?: number;
  /** Passed straight through to `Backoff` on each retried write (4.1 rule 4). */
  backoffOptions?: BackoffOptions;
  /** Real wait by default; tests inject an instant-resolving fake (feed/ingest/backoff.ts). */
  timer?: TimerFn;
  /** Real setTimeout by default; tests inject a fake, manually-advanced scheduler. */
  scheduler?: Scheduler;
  /** Operator-facing alerts. Defaults to a no-op — callers wire this to producer controls. */
  alertSink?: RecordAlertSink;
}

/**
 * Subscribes to one SessionBus as the record's single consumer (4.1 rule 1) and
 * writes every event to an EventLogStore in seq order, buffering brief reordering
 * and detecting gaps that persist past the reorder window (4.2).
 *
 * One instance per bus. A re-run's bus and the live bus are different SessionBus
 * instances with different session ids (core/ids.ts `rerunSessionId`), so wiring a
 * second RecordIngest to a re-run bus writes under the re-run's own session id and
 * never touches the original's rows — see ingest.test.ts for the proof (§4.7).
 */
export class RecordIngest {
  readonly #bus: BusLike;
  readonly #store: EventLogStore;
  readonly #reorderWindowMs: number;
  readonly #backoffOptions: BackoffOptions | undefined;
  readonly #timer: TimerFn;
  readonly #scheduler: Scheduler;
  readonly #alertSink: RecordAlertSink;

  #nextExpectedSeq: number;
  readonly #buffer = new Map<number, Envelope>();
  #gapTimer: SchedulerHandle | null = null;

  readonly #incoming: Envelope[] = [];
  #draining = false;

  readonly #inFlight = new Set<Promise<void>>();
  #unsubscribe: Unsubscribe | null = null;

  constructor(bus: BusLike, store: EventLogStore, opts: IngestOptions = {}) {
    this.#bus = bus;
    this.#store = store;
    this.#reorderWindowMs = opts.reorderWindowMs ?? DEFAULT_REORDER_WINDOW_MS;
    this.#backoffOptions = opts.backoffOptions;
    this.#timer = opts.timer ?? realTimer;
    this.#scheduler = opts.scheduler ?? realScheduler;
    this.#alertSink = opts.alertSink ?? (() => {});

    // Acceptance 3: resume from where the store left off, not from zero. A fresh
    // ingest constructed against a store that already has 1..N contiguous rows picks
    // up at N+1 — this is what makes "kill and restart the record mid-session" safe.
    this.#nextExpectedSeq = this.#store.lastContiguousSeq(this.#bus.sessionId) + 1;
  }

  /** Begin receiving events. 4.1 rule 1: the record subscribes via onAll — components
   *  never write to it directly and don't know it exists. */
  start(): void {
    if (this.#unsubscribe) return;
    this.#unsubscribe = this.#bus.onAll((event) => this.#onEvent(event));
  }

  /** Stop receiving events. Does not flush — call flush() first for a clean shutdown. */
  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#gapTimer?.cancel();
    this.#gapTimer = null;
  }

  get nextExpectedSeq(): number {
    return this.#nextExpectedSeq;
  }

  // ── Arrival ──────────────────────────────────────────────────────────────

  /**
   * 4.1 rule 3 / §6: writes are asynchronous and never block publication. This
   * handler only enqueues and returns — no SQLite I/O happens on this call stack.
   * `queueMicrotask` defers the actual routing/writing to after `bus.emit()` (and
   * everything it synchronously delivered to) has already returned to its caller.
   */
  #onEvent(event: Envelope): void {
    this.#incoming.push(event);
    queueMicrotask(() => this.#drain());
  }

  #drain(): void {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#incoming.length > 0) {
        const event = this.#incoming.shift();
        if (event) this.#route(event);
      }
    } finally {
      this.#draining = false;
    }
  }

  #route(event: Envelope): void {
    if (event.seq < this.#nextExpectedSeq) {
      // A very late arrival for a seq we already gave up on (or a true resend).
      // §5: losing data is worse than an untidy record — write it anyway. The store's
      // primary key means a genuine resend of an already-written seq is a no-op;
      // a seq that was earlier declared a permanent gap gets filled retroactively.
      this.#enqueueWrite(event);
      return;
    }

    if (event.seq === this.#nextExpectedSeq) {
      this.#enqueueWrite(event);
      this.#nextExpectedSeq++;
      this.#drainBufferedContiguous();
      return;
    }

    // event.seq > nextExpectedSeq: out of order, or arriving ahead of a hole.
    // §4.2 rule 7: buffer briefly and reorder before write.
    this.#buffer.set(event.seq, event);
    this.#ensureGapTimer();
  }

  /** Flush any buffered events that are now contiguous with #nextExpectedSeq. */
  #drainBufferedContiguous(): void {
    this.#gapTimer?.cancel();
    this.#gapTimer = null;

    while (this.#buffer.has(this.#nextExpectedSeq)) {
      const event = this.#buffer.get(this.#nextExpectedSeq);
      if (!event) break;
      this.#buffer.delete(this.#nextExpectedSeq);
      this.#enqueueWrite(event);
      this.#nextExpectedSeq++;
    }

    if (this.#buffer.size > 0) this.#ensureGapTimer();
  }

  #ensureGapTimer(): void {
    if (this.#gapTimer !== null) return;
    const expectedAtStart = this.#nextExpectedSeq;
    this.#gapTimer = this.#scheduler.after(this.#reorderWindowMs, () => {
      this.#gapTimer = null;
      this.#onGapPersisted(expectedAtStart);
    });
  }

  /**
   * 4.2 rule 8 / acceptance 2: a gap that persists past the reorder window is
   * recorded and raised. "A gap is a defect, not a warning — it means something
   * aired that was never recorded" (docs/event-vocabulary.md).
   */
  #onGapPersisted(expectedSeq: number): void {
    // The gap may have already been resolved by a cascading flush between when this
    // timer was armed and when it fired (defensive; shouldn't happen since every
    // resolution path cancels the timer first, but a fake scheduler in tests could
    // still race a stale callback).
    if (expectedSeq !== this.#nextExpectedSeq) return;

    const detectedAtSeq = this.#bus.seq;

    console.error(
      `[record] gap detected in session ${this.#bus.sessionId}: expected seq ` +
        `${expectedSeq}, highest seq seen so far is ${detectedAtSeq} — ` +
        'a gap is a defect, not a warning',
    );

    this.#alertSink({
      kind: 'gap_detected',
      session_id: this.#bus.sessionId,
      detail:
        `expected seq ${expectedSeq} never arrived within the reorder window; ` +
        `highest seq seen is ${detectedAtSeq}. Something aired that was never recorded.`,
    });

    // Recorded as a durable event of its own, on the bus, so it gets a real seq and
    // flows through this same ingest path (buffered/written) like anything else.
    this.#bus.emit('record.gap_detected', {
      expected_seq: expectedSeq,
      detected_at_seq: detectedAtSeq,
    });

    // §5: keep accepting events after a gap — give up on the missing seq and move on.
    this.#nextExpectedSeq = expectedSeq + 1;
    this.#drainBufferedContiguous();
  }

  // ── Writes ───────────────────────────────────────────────────────────────

  #enqueueWrite(event: Envelope): void {
    try {
      this.#store.append(event);
    } catch (err) {
      const promise = this.#retryWrite(event, err);
      this.#inFlight.add(promise);
      void promise.finally(() => this.#inFlight.delete(promise));
    }
  }

  /**
   * 4.1 rule 4: a write failure is logged and retried with backoff; it never
   * propagates to the emitting component (this runs entirely off that call stack
   * already, but this is also where a genuinely unrecoverable failure gets alerted
   * without ever throwing back into the bus).
   */
  async #retryWrite(event: Envelope, firstError: unknown): Promise<void> {
    console.error(
      `[record] write failed for event ${event.id} (seq ${event.seq}); retrying`,
      firstError,
    );
    const backoff = new Backoff(this.#backoffOptions);
    for (;;) {
      const delay = backoff.next();
      if (delay === null) {
        console.error(
          `[record] write permanently failed for event ${event.id} (seq ${event.seq}) ` +
            `after ${backoff.attempt} attempts`,
        );
        // §5: log loudly, alert the operator, do not block the live path.
        this.#alertSink({
          kind: 'write_failed',
          session_id: event.session_id,
          detail: `permanently failed to write event ${event.id} (seq ${event.seq}) after ${backoff.attempt} attempts`,
        });
        return;
      }
      await this.#timer(delay);
      try {
        this.#store.append(event);
        return;
      } catch (err) {
        console.error(
          `[record] retry failed for event ${event.id} (seq ${event.seq}), attempt ${backoff.attempt}`,
          err,
        );
      }
    }
  }

  /**
   * Resolves once every event currently known to ingest has either landed in the
   * store or exhausted its retries. Call this on a clean shutdown so nothing already
   * received is lost.
   *
   * What this does NOT wait for: a gap timer that hasn't fired yet. An event still
   * waiting on a hole to fill hasn't been given up on — flushing must not force a
   * false gap declaration just because the process is exiting.
   *
   * Crash loss window this implies (§6 target: ≤5s): under normal operation an
   * event's write lands within one microtask tick of arrival — `#onEvent` enqueues
   * synchronously and `#drain` runs on the very next microtask, calling
   * `store.append` (a synchronous, durable SQLite write) immediately unless it is
   * out of order. An out-of-order arrival can sit in `#buffer` for up to
   * `reorderWindowMs` (default 300ms) before either flushing or converting into a
   * declared gap. So an unflushed crash loses at most "whatever arrived in the last
   * `reorderWindowMs`" — comfortably inside the ≤5s budget. The one path that can
   * exceed that is a write stuck retrying through `Backoff`'s full ceiling after
   * repeated failures; that is the "permanent write failure" case in §5, a distinct
   * failure mode from ordinary crash-loss accounting, and it alerts on its own.
   */
  async flush(): Promise<void> {
    this.#drain();
    // #drain can enqueue new retry promises into #inFlight; keep settling until the
    // set is actually empty rather than awaiting one static snapshot.
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight]);
    }
  }
}
