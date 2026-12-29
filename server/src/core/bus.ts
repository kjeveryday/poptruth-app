// ── Event bus ─────────────────────────────────────────────────────────────────
//
// In-process, typed, session-scoped. One SessionBus per session; it owns that
// session's seq counter and media clock.
//
// Rule 12 of prds/live-event-feed.md is why buses are per session rather than one
// global bus with a filter: "a background re-run must be incapable of reaching the
// overlay during a broadcast." A re-run gets its own SessionBus and there is no code
// path from it to the live one. Structural, not a policy toggle.

import {
  ENVELOPE_VERSION,
  type Envelope,
  type EventType,
  type InterimTranscript,
  type PayloadFor,
} from './envelope.ts';
import { newId, isRerunSessionId } from './ids.ts';
import { scrubError } from './redact.ts';
import type { MediaClock } from './clock.ts';

export type Subscriber<T extends EventType = EventType> = (event: Envelope<T>) => void;
export type Unsubscribe = () => void;

/**
 * A subscriber threw. Delivery to other subscribers continues and seq is unaffected —
 * a consumer bug must not put a gap in the log.
 */
export interface BusErrorReport {
  session_id: string;
  event_id: string;
  event_type: EventType;
  error: unknown;
}

export type BusErrorHandler = (report: BusErrorReport) => void;

export interface SessionBusOptions {
  sessionId: string;
  clock: MediaClock;
  onSubscriberError?: BusErrorHandler;
  nowMs?: () => number;
}

export class SessionBus {
  readonly sessionId: string;
  readonly isRerun: boolean;
  readonly clock: MediaClock;

  #seq = 0;
  #closed = false;
  readonly #byType = new Map<EventType, Set<Subscriber<never>>>();
  readonly #wildcard = new Set<Subscriber>();
  readonly #interim = new Set<(t: InterimTranscript) => void>();
  readonly #onSubscriberError: BusErrorHandler;
  readonly #nowMs: () => number;

  constructor(opts: SessionBusOptions) {
    this.sessionId = opts.sessionId;
    this.isRerun = isRerunSessionId(opts.sessionId);
    this.clock = opts.clock;
    this.#nowMs = opts.nowMs ?? Date.now;
    this.#onSubscriberError =
      opts.onSubscriberError ??
      ((r) => {
        // scrubError, not the raw error: a subscriber that failed mid-provider-call
        // can be holding an SDK error with request headers attached, and this is
        // exactly the unattended path where nobody is reading carefully.
        console.error(
          `[bus] subscriber threw on ${r.event_type} (${r.event_id})`,
          scrubError(r.error),
        );
      });
  }

  get seq(): number {
    return this.#seq;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Assign the next seq and deliver. Synchronous so seq assignment and ordering are
   * the same operation — there is no window in which two emits can interleave.
   *
   * `mediaTs` overrides the clock. Utterances pass their own media_ts_start, taken from
   * ASR word timings rather than arrival time, which drifts under load.
   */
  emit<T extends EventType>(type: T, payload: PayloadFor<T>, mediaTs?: number): Envelope<T> {
    if (this.#closed) {
      throw new Error(`[bus] emit after close on session ${this.sessionId} (${type})`);
    }

    const event: Envelope<T> = Object.freeze({
      v: ENVELOPE_VERSION,
      id: newId('event', this.#nowMs()),
      session_id: this.sessionId,
      type,
      seq: ++this.#seq,
      emitted_at: new Date(this.#nowMs()).toISOString(),
      media_ts: mediaTs ?? this.clock.now(),
      payload,
    });

    this.#deliver(event);
    return event;
  }

  #deliver<T extends EventType>(event: Envelope<T>): void {
    const typed = this.#byType.get(event.type);
    if (typed) {
      for (const fn of [...typed]) this.#safely(fn as Subscriber<T>, event);
    }
    for (const fn of [...this.#wildcard]) this.#safely(fn as Subscriber<T>, event);
  }

  #safely<T extends EventType>(fn: Subscriber<T>, event: Envelope<T>): void {
    try {
      fn(event);
    } catch (error) {
      this.#onSubscriberError({
        session_id: this.sessionId,
        event_id: event.id,
        event_type: event.type,
        error,
      });
    }
  }

  on<T extends EventType>(type: T, fn: Subscriber<T>): Unsubscribe {
    let set = this.#byType.get(type);
    if (!set) {
      set = new Set();
      this.#byType.set(type, set);
    }
    set.add(fn as Subscriber<never>);
    return () => {
      set.delete(fn as Subscriber<never>);
    };
  }

  /** Subscribe to several types with one handler. */
  onAny<T extends EventType>(types: readonly T[], fn: Subscriber<T>): Unsubscribe {
    const offs = types.map((t) => this.on(t, fn));
    return () => {
      for (const off of offs) off();
    };
  }

  /** Every event on this session's bus, in seq order. The session record uses this. */
  onAll(fn: Subscriber): Unsubscribe {
    this.#wildcard.add(fn);
    return () => {
      this.#wildcard.delete(fn);
    };
  }

  // ── Interim channel ─────────────────────────────────────────────────────────
  //
  // Separate, non-durable, no seq, never persisted. It exists so the overlay can
  // render a live transcript ticker. Analysis tracks must not subscribe.

  publishInterim(text: string, speakerLabel: string): void {
    if (this.#closed) return;
    const msg: InterimTranscript = {
      session_id: this.sessionId,
      text,
      speaker_label: speakerLabel,
    };
    for (const fn of [...this.#interim]) {
      try {
        fn(msg);
      } catch {
        // The ticker is cosmetic. A failure here must never disturb the durable bus.
      }
    }
  }

  onInterim(fn: (t: InterimTranscript) => void): Unsubscribe {
    this.#interim.add(fn);
    return () => {
      this.#interim.delete(fn);
    };
  }

  /** After close, emit throws. Subscribers are dropped. */
  close(): void {
    this.#closed = true;
    this.#byType.clear();
    this.#wildcard.clear();
    this.#interim.clear();
  }
}

// ── Registry ──────────────────────────────────────────────────────────────────

/**
 * Holds at most one live bus, plus any number of re-run buses. `live` is the only
 * thing the overlay and Twitch channel are ever handed.
 */
export class BusRegistry {
  #live: SessionBus | null = null;
  readonly #reruns = new Map<string, SessionBus>();

  get live(): SessionBus | null {
    return this.#live;
  }

  openLive(bus: SessionBus): SessionBus {
    if (bus.isRerun) {
      throw new Error(`[bus] refusing to open re-run session ${bus.sessionId} as live`);
    }
    if (this.#live && !this.#live.closed) {
      throw new Error(
        `[bus] session ${this.#live.sessionId} is already live; stop it before starting another`,
      );
    }
    this.#live = bus;
    return bus;
  }

  closeLive(): void {
    this.#live?.close();
    this.#live = null;
  }

  openRerun(bus: SessionBus): SessionBus {
    if (!bus.isRerun) {
      throw new Error(`[bus] ${bus.sessionId} is not a re-run session id`);
    }
    this.#reruns.set(bus.sessionId, bus);
    return bus;
  }

  rerun(sessionId: string): SessionBus | undefined {
    return this.#reruns.get(sessionId);
  }

  closeRerun(sessionId: string): void {
    this.#reruns.get(sessionId)?.close();
    this.#reruns.delete(sessionId);
  }

  get rerunCount(): number {
    return this.#reruns.size;
  }
}
