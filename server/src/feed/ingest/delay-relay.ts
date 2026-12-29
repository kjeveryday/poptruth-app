// ── Delayed video relay ───────────────────────────────────────────────────────
//
// The problem: the analysis runs on live audio, but the audience watches the video
// N seconds late (default 45) so verdicts can land on the moment they are about. OBS's
// own video-delay filters top out well under that, so the delay has to happen
// upstream of OBS — and on the SAME clock as the analysis, or the cards drift off the
// speech they refer to (MVP.md "Expect drift").
//
// The design, in one picture:
//
//   source ──► ONE ffmpeg ──► pipe:1  PCM16 ──► Deepgram, immediately   (analysis)
//                         └─► pipe:3  MPEG-TS (stream copy)
//                                        │  stamped with arrival wall time
//                                        ▼
//                                  DelayLine (in memory)
//                                        │  released at arrival + N
//                                        ▼
//                             http://127.0.0.1:<port>/delayed.ts ──► OBS Media Source
//
// Why this and not HLS segments on disk behind a time-shifted playlist (the obvious
// alternative):
//   - Video never touches disk. transcode.ts and PRD §6 hold that line for the
//     analysis path; a temp dir of segments would quietly cross it.
//   - The delay is exact and player-independent. An HLS player starts a few segments
//     behind the live edge and cannot be told otherwise, so the real delay becomes
//     N + (2–3 segments) with a value that varies by player and playlist length.
//     Here the player sees one continuous byte stream whose position is, by
//     construction, exactly N seconds behind arrival, at ~50 ms granularity.
//   - No segment boundary rounding, no playlist rewriting, no cleanup.
// The cost: memory (N seconds of stream-copied video — tens of MB at 1080p) and that
// a client joining mid-stream waits for the next keyframe, which is fine for an OBS
// source that connects once.
//
// "Same clock": the chunk's arrival time is the only time this file knows. It does
// not parse PTS. The PCM and the TS are written by one demuxer within the same
// moment, so arrival time is the shared clock; the residual skew (decode and mux
// buffering, well under a second) is what the operator trims with `--lead-in` using
// the clap test in docs/OBS-SETUP.md.
//
// Non-goals: no transcoding, no seeking, no multiple delays, no auth (loopback only
// by default), no attempt to keep a client alive across a restart of the source — a
// restart is just more bytes, and the player's own discontinuity handling covers it.
//
// UNTESTED against real ffmpeg output or a real OBS Media Source: the DelayLine,
// alignment, fan-out and HTTP behaviour are tested with synthetic bytes.

import { createServer, type Server } from 'node:http';
import type { VideoTap } from './ffmpeg-source.ts';

export const TS_PACKET_BYTES = 188;
/** Hard ceiling so a runaway bitrate cannot eat the machine. ~45 s at 45 Mbit/s. */
export const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

// ── DelayLine ─────────────────────────────────────────────────────────────────

interface Stamped {
  at: number;
  data: Buffer;
}

/**
 * A FIFO that releases each item `delayMs` after it arrived. Pure: callers supply the
 * clock (`atMs` on push, `nowMs` on release), so tests need no timers.
 */
export class DelayLine {
  readonly delayMs: number;
  readonly #maxBytes: number;
  #items: Stamped[] = [];
  #head = 0;
  #bytes = 0;
  #dropped = 0;

  constructor(delayMs: number, maxBytes = DEFAULT_MAX_BUFFER_BYTES) {
    if (!Number.isFinite(delayMs) || delayMs < 0) throw new Error('DelayLine: delayMs must be >= 0');
    this.delayMs = delayMs;
    this.#maxBytes = maxBytes;
  }

  get length(): number {
    return this.#items.length - this.#head;
  }

  get bytes(): number {
    return this.#bytes;
  }

  /** Bytes discarded because the ceiling was hit. Non-zero means video was lost. */
  get droppedBytes(): number {
    return this.#dropped;
  }

  /** Arrival time of the oldest / newest buffered item, or null when empty. */
  get oldestAt(): number | null {
    return this.length === 0 ? null : this.#items[this.#head]!.at;
  }

  get newestAt(): number | null {
    return this.length === 0 ? null : this.#items[this.#items.length - 1]!.at;
  }

  push(data: Buffer, atMs: number): void {
    this.#items.push({ at: atMs, data });
    this.#bytes += data.length;
    while (this.#bytes > this.#maxBytes && this.length > 1) {
      const dropped = this.#items[this.#head++]!;
      this.#bytes -= dropped.data.length;
      this.#dropped += dropped.data.length;
    }
  }

  /** Removes and returns, in order, every item whose release time has come. */
  release(nowMs: number): Buffer[] {
    const out: Buffer[] = [];
    while (this.length > 0) {
      const next = this.#items[this.#head]!;
      if (next.at + this.delayMs > nowMs) break;
      out.push(next.data);
      this.#bytes -= next.data.length;
      this.#head++;
    }
    if (this.#head > 1024 && this.#head * 2 > this.#items.length) {
      this.#items = this.#items.slice(this.#head); // compact occasionally
      this.#head = 0;
    }
    return out;
  }
}

// ── Relay ─────────────────────────────────────────────────────────────────────

export interface VideoSubscriber {
  write(chunk: Buffer): void;
  end(): void;
}

export interface RelayStats {
  delay_s: number;
  buffered_s: number;
  buffered_bytes: number;
  clients: number;
  bytes_in: number;
  bytes_out: number;
  dropped_bytes: number;
  /** Seconds since the source last produced video; null before the first byte. */
  last_chunk_age_s: number | null;
  source_restarts: number;
}

export interface DelayedVideoRelayOptions {
  delayS: number;
  now?: () => number;
  maxBufferBytes?: number;
}

export class DelayedVideoRelay implements VideoTap {
  readonly delayS: number;
  readonly #now: () => number;
  readonly #line: DelayLine;
  readonly #subs = new Set<VideoSubscriber>();
  #carry: Buffer = Buffer.alloc(0);
  #bytesIn = 0;
  #bytesOut = 0;
  #lastChunkAt: number | null = null;
  #resets = 0;
  #seenFirst = false;
  #drainWaiters: Array<() => void> = [];

  constructor(opts: DelayedVideoRelayOptions) {
    this.delayS = opts.delayS;
    this.#now = opts.now ?? Date.now;
    this.#line = new DelayLine(opts.delayS * 1000, opts.maxBufferBytes);
  }

  /**
   * Accepts raw bytes from ffmpeg's pipe. Re-aligned to whole 188-byte TS packets so
   * a client that joins between two chunks always starts on a packet boundary.
   */
  chunk(data: Buffer): void {
    const at = this.#now();
    this.#bytesIn += data.length;
    this.#lastChunkAt = at;
    const all = this.#carry.length > 0 ? Buffer.concat([this.#carry, data]) : data;
    const whole = all.length - (all.length % TS_PACKET_BYTES);
    this.#carry = whole === all.length ? Buffer.alloc(0) : Buffer.from(all.subarray(whole));
    if (whole > 0) this.#line.push(whole === all.length ? all : Buffer.from(all.subarray(0, whole)), at);
  }

  /** A new ffmpeg process starts a fresh TS stream; a half packet from the old one is junk. */
  reset(): void {
    this.#carry = Buffer.alloc(0);
    if (this.#seenFirst) this.#resets++;
    this.#seenFirst = true;
  }

  /** Release everything now due to every subscriber. The HTTP server calls this on a timer. */
  tick(nowMs: number = this.#now()): void {
    const due = this.#line.release(nowMs);
    for (const data of due) {
      this.#bytesOut += data.length;
      for (const sub of [...this.#subs]) sub.write(data);
    }
    if (this.#line.length === 0) {
      const waiters = this.#drainWaiters;
      this.#drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  /**
   * A subscriber receives bytes from the delayed stream's current position onward —
   * not history. Returns the unsubscribe.
   */
  subscribe(sub: VideoSubscriber): () => void {
    this.#subs.add(sub);
    return () => {
      this.#subs.delete(sub);
    };
  }

  /**
   * Resolves once every buffered byte has been released (the source must have stopped
   * feeding it). At session end this is how the last N seconds of the debate still
   * reach the audience instead of being cut off with the process.
   */
  drain(): Promise<void> {
    if (this.#line.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.#drainWaiters.push(resolve));
  }

  /** Ends every subscriber's stream. After this, new subscribers still work. */
  endClients(): void {
    for (const sub of [...this.#subs]) sub.end();
    this.#subs.clear();
  }

  stats(): RelayStats {
    const oldest = this.#line.oldestAt;
    const newest = this.#line.newestAt;
    return {
      delay_s: this.delayS,
      buffered_s: oldest === null || newest === null ? 0 : (newest - oldest) / 1000,
      buffered_bytes: this.#line.bytes,
      clients: this.#subs.size,
      bytes_in: this.#bytesIn,
      bytes_out: this.#bytesOut,
      dropped_bytes: this.#line.droppedBytes,
      last_chunk_age_s: this.#lastChunkAt === null ? null : (this.#now() - this.#lastChunkAt) / 1000,
      source_restarts: this.#resets,
    };
  }
}

// ── HTTP server ───────────────────────────────────────────────────────────────

export interface DelayedVideoServerOptions {
  port?: number;
  hostname?: string;
  /** Path OBS opens. Default `/delayed.ts`. */
  path?: string;
  tickMs?: number;
  /** A client this far behind (its socket buffer) is dropped; it reconnects. */
  maxClientBacklogBytes?: number;
  onDefect?: (detail: string) => void;
}

export interface DelayedVideoServer {
  readonly server: Server;
  readonly port: number;
  readonly hostname: string;
  /** The URL to paste into OBS. */
  readonly url: string;
  close(): Promise<void>;
}

export async function serveDelayedVideo(
  relay: DelayedVideoRelay,
  options: DelayedVideoServerOptions = {},
): Promise<DelayedVideoServer> {
  const path = options.path ?? '/delayed.ts';
  const hostname = options.hostname ?? '127.0.0.1';
  const maxBacklog = options.maxClientBacklogBytes ?? 32 * 1024 * 1024;
  const onDefect = options.onDefect ?? (() => {});

  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];

    if (pathname === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(relay.stats()));
      return;
    }
    if (pathname !== path || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.flushHeaders();
    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const unsubscribe = relay.subscribe({
      write(chunk) {
        if (res.destroyed) return;
        if (res.writableLength > maxBacklog) {
          onDefect(`[relay] dropping a client ${(res.writableLength / 1e6).toFixed(0)} MB behind`);
          res.destroy();
          return;
        }
        res.write(chunk);
      },
      end() {
        res.end();
      },
    });
    res.on('close', unsubscribe);
    res.on('error', unsubscribe);
  });
  server.on('error', (err) => onDefect(`[relay] server error: ${String(err)}`));

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(options.port ?? 0, hostname, () => resolveListen());
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : (options.port ?? 0);

  const timer = setInterval(() => relay.tick(), options.tickMs ?? 50);
  timer.unref();

  return {
    server,
    port,
    hostname,
    url: `http://${hostname}:${port}${path}`,
    async close() {
      clearInterval(timer);
      relay.endClients();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
