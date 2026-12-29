// ── Public log — live hub ─────────────────────────────────────────────────────
//
// Keeps the live session's events in memory, rebuilds the projection when they
// change, and tells connected pages what changed. Two views of the same log:
//
//   operator — everything, immediately. Local use only (server.ts enforces that).
//   public   — only what a viewer on the delayed video could have seen by now
//              (reveal.ts), so following along never gets ahead of the video.
//
// ── Why it polls the store instead of subscribing to the bus ──────────────────
//
// The record writes the log asynchronously (record/ingest.ts reorders and retries),
// so a bus subscriber can run before the row exists. Reading the store is reading
// what is durable — which is what the page claims to show — and it means the same
// hub serves a running pipeline, or a finished DB from a separate process, with no
// code path that exists only for one of them. An indexed `seq > last` query every
// half second is nothing.
//
// ── Why patches are "from index N" ────────────────────────────────────────────
//
// A page needs the full history on load, then cheap updates. New speech appends
// turns; a late verdict or a veto changes an older turn. The hub remembers each
// turn as last sent and a patch is "replace turns from the first one that differs".
// Appends and mid-transcript edits are the same message, and the page needs no
// merge logic beyond one splice.
//
// Non-goals: no per-viewer state, no auth (server.ts), no history beyond the log.

import type { Envelope } from '../core/envelope.ts';
import { computeLog } from './projection.ts';
import { delayedCutoff, filterRevealed, revealMediaTs, sessionStartWallMs, utteranceEnds } from './reveal.ts';
import type { LogEventSource } from './reader.ts';
import type { Audience, LogProjection, LogTurn } from './types.ts';

export interface StreamServerInfo {
  /** The hub's clock, so a page can show "as of" without trusting its own. */
  now_ms: number;
  delay_s: number;
  audience: Audience;
}

export type StreamMessage =
  | { type: 'snapshot'; projection: LogProjection; server: StreamServerInfo }
  | { type: 'patch'; from: number; turns: LogTurn[]; rest: Omit<LogProjection, 'turns'>; server: StreamServerInfo };

export interface LogHubOptions {
  source: LogEventSource;
  sessionId: string;
  /** Broadcast delay in seconds. Applied to the public view only. */
  delayS: number;
  nowMs?: () => number;
  /** How often to look for new events. Default 500ms. */
  pollMs?: number;
  /** Re-read the whole log every this many polls, to heal a gap that filled late. */
  resyncEvery?: number;
  onDefect?: (detail: string) => void;
}

type ResolvedOptions = Required<Omit<LogHubOptions, 'onDefect'>> & Pick<LogHubOptions, 'onDefect'>;

interface View {
  audience: Audience;
  subscribers: Set<(msg: StreamMessage) => void>;
  /** JSON of each turn as last sent. */
  sentTurns: string[];
  sentRest: string;
  revealedCount: number;
  dirty: boolean;
}

function restOf(p: LogProjection): Omit<LogProjection, 'turns'> {
  const { turns: _turns, ...rest } = p;
  return rest;
}

/** Change detection ignores `revealed_to`: it ticks every second and means nothing alone. */
function restKey(p: LogProjection): string {
  return JSON.stringify({ ...restOf(p), revealed_to: null });
}

export class LogHub {
  readonly #opts: ResolvedOptions;
  #events: Envelope[] = [];
  #bySeq = new Map<number, Envelope>();
  #maxSeq = 0;
  #polls = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  readonly #views: Record<Audience, View> = {
    operator: { audience: 'operator', subscribers: new Set(), sentTurns: [], sentRest: '', revealedCount: -1, dirty: true },
    public: { audience: 'public', subscribers: new Set(), sentTurns: [], sentRest: '', revealedCount: -1, dirty: true },
  };

  constructor(options: LogHubOptions) {
    this.#opts = { nowMs: Date.now, pollMs: 500, resyncEvery: 20, ...options };
    this.#poll(true);
  }

  get sessionId(): string {
    return this.#opts.sessionId;
  }

  get delayS(): number {
    return this.#opts.delayS;
  }

  /** Start polling. Idempotent; the timer never keeps the process alive. */
  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.tick(), this.#opts.pollMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    for (const v of Object.values(this.#views)) v.subscribers.clear();
  }

  /** One poll-and-broadcast cycle. Public so tests can drive it without timers. */
  tick(): void {
    try {
      this.#poll(false);
      for (const view of Object.values(this.#views)) {
        if (view.subscribers.size > 0) this.#broadcast(view);
      }
    } catch (error) {
      this.#opts.onDefect?.(`[log/hub] refresh failed: ${String(error)}`);
    }
  }

  events(): readonly Envelope[] {
    return this.#events;
  }

  /** The projection the given audience may see right now. */
  projection(audience: Audience): LogProjection {
    return this.#compute(this.#views[audience]).projection;
  }

  /**
   * Subscribe a page. It is sent a full snapshot immediately and patches after.
   * Returns the unsubscribe.
   */
  subscribe(audience: Audience, send: (msg: StreamMessage) => void): () => void {
    const view = this.#views[audience];
    const { projection, revealedCount } = this.#compute(view);
    view.revealedCount = revealedCount;
    view.sentTurns = projection.turns.map((t) => JSON.stringify(t));
    view.sentRest = restKey(projection);
    send({ type: 'snapshot', projection, server: this.#serverInfo(audience) });
    view.subscribers.add(send);
    return () => view.subscribers.delete(send);
  }

  clientCount(): number {
    return this.#views.operator.subscribers.size + this.#views.public.subscribers.size;
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  #serverInfo(audience: Audience): StreamServerInfo {
    return { now_ms: this.#opts.nowMs(), delay_s: this.#opts.delayS, audience };
  }

  #poll(full: boolean): void {
    this.#polls++;
    const resync = full || this.#polls % this.#opts.resyncEvery === 0;
    const incoming = this.#opts.source.getEvents(
      this.#opts.sessionId,
      resync ? {} : { from_seq: this.#maxSeq + 1 },
    );
    let changed = false;
    for (const e of incoming) {
      if (!this.#bySeq.has(e.seq)) {
        this.#bySeq.set(e.seq, e);
        changed = true;
        if (e.seq > this.#maxSeq) this.#maxSeq = e.seq;
      }
    }
    if (changed) {
      this.#events = [...this.#bySeq.values()].sort((a, b) => a.seq - b.seq);
      for (const v of Object.values(this.#views)) v.dirty = true;
    }
  }

  #compute(view: View): { projection: LogProjection; revealedCount: number } {
    if (view.audience === 'operator') {
      return {
        projection: computeLog(this.#opts.sessionId, this.#events, { audience: 'operator' }),
        revealedCount: this.#events.length,
      };
    }
    const cutoff = delayedCutoff(sessionStartWallMs(this.#events), this.#opts.nowMs(), this.#opts.delayS);
    const ends = utteranceEnds(this.#events);
    const revealed = this.#events.filter((e) => revealMediaTs(e, ends) <= cutoff);
    return {
      projection: computeLog(this.#opts.sessionId, revealed, {
        audience: 'public',
        revealedTo: Number.isFinite(cutoff) ? cutoff : null,
      }),
      revealedCount: revealed.length,
    };
  }

  #broadcast(view: View): void {
    // Public view: the clock moving can reveal events with no new events at all.
    if (view.audience === 'public' && !view.dirty) {
      const cutoff = delayedCutoff(sessionStartWallMs(this.#events), this.#opts.nowMs(), this.#opts.delayS);
      if (filterRevealed(this.#events, cutoff).length === view.revealedCount) return;
    } else if (!view.dirty) {
      return;
    }

    const { projection, revealedCount } = this.#compute(view);
    view.dirty = false;
    view.revealedCount = revealedCount;

    const turns = projection.turns.map((t) => JSON.stringify(t));
    const rest = restKey(projection);
    let from = 0;
    while (from < turns.length && from < view.sentTurns.length && turns[from] === view.sentTurns[from]) from++;
    const turnsSame = from === turns.length && turns.length === view.sentTurns.length;
    if (turnsSame && rest === view.sentRest) return;

    view.sentTurns = turns;
    view.sentRest = rest;
    const msg: StreamMessage = {
      type: 'patch',
      from,
      turns: projection.turns.slice(from),
      rest: restOf(projection),
      server: this.#serverInfo(view.audience),
    };
    for (const send of [...view.subscribers]) {
      try {
        send(msg);
      } catch {
        view.subscribers.delete(send);
      }
    }
  }
}
