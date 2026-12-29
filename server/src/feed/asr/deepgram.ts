// ── Deepgram provider ────────────────────────────────────────────────────────
//
// Live AsrProvider over Deepgram Nova-3 streaming (wss://api.deepgram.com/v1/listen).
// Reconnect state machine deliberately mirrors ../ingest/rtmp-source.ts's
// RtmpAudioSource: same shape (arm → disconnect → backoff loop → degraded/
// restored/exhausted), same `Backoff`/`TimerFn` seam from ../ingest/backoff.ts.
// That file's own comment explains why the RTMP and fixture-double versions of
// that state machine aren't factored into a shared base despite the same
// shape — the same reasoning applies here: what "reconnect" means (a
// WebSocket vs. a child process) differs enough that sharing more than the
// backoff math would obscure both.
//
// Timeline across reconnects: Deepgram stamps words relative to the START OF THE
// SOCKET, so a reconnect would restart media_ts near zero. The provider therefore
// counts every PCM byte it is handed — including bytes dropped while disconnected —
// and adds the audio position at which each socket opened to that socket's word
// times. This is exact only if the PCM it is fed has no gaps, which the live sources
// guarantee by padding downtime with silence (ingest/ffmpeg-source.ts).
//
// Diarization does NOT survive a reconnect: the new socket numbers speakers from zero
// in order of first appearance, so a roster binding made on the old socket can now
// point at a different person. The provider cannot repair that (no voice
// re-identification) so it raises `diarizationReset` and the caller makes it visible.
//
// Non-goals: no audio buffering across a disconnect (PRD 4.8 rule 32 — a gap
// is lost, never backfilled), no reconnection once close() has been called,
// no handling for `background` (PRD 4.3's "faster than real time" re-run
// applies to FixtureAsrProvider replaying a retained transcript, not to a
// live Deepgram stream — there is no such thing as ASR faster than the audio
// arrives).

import type { AsrEvents, AsrOpenOptions, AsrProvider, AsrUtterance, AsrWord } from '../types.ts';
import type { MediaTs } from '../../core/envelope.ts';
import { Backoff, realTimer, type TimerFn } from '../ingest/backoff.ts';
import { type AsrLogger, consoleLogger, meanConfidence, wordsSpan } from './provider-base.ts';
import { segmentBySpeaker } from './speaker-segments.ts';

// ── Wire format ──────────────────────────────────────────────────────────────
//
// The subset of Deepgram's streaming "Results" message this provider reads.
// Exported so deepgram.test.ts can build a captured sample payload inline
// without depending on a real connection.

export interface DeepgramWord {
  word: string;
  punctuated_word?: string;
  start: number;
  end: number;
  confidence: number;
  speaker: number;
}

export interface DeepgramAlternative {
  transcript: string;
  confidence: number;
  words: DeepgramWord[];
}

export interface DeepgramResultsMessage {
  type: 'Results';
  is_final: boolean;
  channel: { alternatives: DeepgramAlternative[] };
}

function isResultsMessage(msg: unknown): msg is DeepgramResultsMessage {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as Record<string, unknown>;
  if (m['type'] !== 'Results' || typeof m['is_final'] !== 'boolean') return false;
  const channel = m['channel'];
  if (typeof channel !== 'object' || channel === null) return false;
  return Array.isArray((channel as Record<string, unknown>)['alternatives']);
}

// ── Socket seam ──────────────────────────────────────────────────────────────
//
// Node 22+ exposes a spec-compliant global `WebSocket` (undici-backed), but
// @types/node 22.20.1 doesn't declare it, and this project's tsconfig
// deliberately excludes the DOM lib (Node builtins only — no `ws` dependency).
// `declare const WebSocket` types the runtime global for this file without
// pulling in DOM types. The `{ headers }` second-constructor-argument is a
// Node/undici extension past the WHATWG spec (verified against this runtime:
// a raw HTTP upgrade handshake shows the header arriving server-side) — it's
// how `Authorization: Token <key>` gets sent without a `ws` dependency, since
// spec-compliant browser WebSocket has no header support at all.
declare const WebSocket: {
  new (url: string, init?: { headers?: Record<string, string> }): WebSocketLike;
};

export const WS_READY_STATE = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } as const;

/** The subset of the WebSocket surface this provider uses. A fake implementing
 * this exact shape is how deepgram.test.ts drives the provider with no network. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', listener: (ev: unknown) => void): void;
}

export type WebSocketFactory = (url: string, apiKey: string) => WebSocketLike;

const DEEPGRAM_URL = 'wss://api.deepgram.com/v1/listen';

/** The model this provider requests. Everything vocabulary-related below depends on it. */
export const DEEPGRAM_MODEL = 'nova-3';

/**
 * The query parameter that carries a vocabulary list for `model`. Nova-3 and later take
 * `keyterm` (keyterm prompting); Nova-2 and earlier take `keywords`, and Nova-3 rejects
 * `keywords`. Confidence: high that Nova-3 uses `keyterm` (it is the documented Nova-3
 * mechanism), medium on the exact count/size limits (see asr/keyterms.ts). Neither has
 * been checked against the live API: that needs a real call.
 */
export function vocabularyParam(model: string): 'keyterm' | 'keywords' {
  return /^nova-[3-9]/.test(model) ? 'keyterm' : 'keywords';
}

/** 16 kHz * 2 bytes, mono: what `encoding=linear16&sample_rate=16000&channels=1` means. */
const PCM_BYTES_PER_SECOND = 32_000;

/** How long close() waits for Deepgram to return its last finals after CloseStream. */
const DEFAULT_FLUSH_TIMEOUT_MS = 5_000;

const defaultWsFactory: WebSocketFactory = (url, apiKey) =>
  new WebSocket(url, { headers: { Authorization: `Token ${apiKey}` } });

function toError(ev: unknown): Error {
  if (ev instanceof Error) return ev;
  if (typeof ev === 'object' && ev !== null && 'message' in ev) {
    const message = (ev as { message: unknown }).message;
    if (typeof message === 'string') return new Error(message);
  }
  return new Error('deepgram websocket error');
}

// ── Provider ─────────────────────────────────────────────────────────────────

export interface DeepgramProviderOptions {
  /** Defaults to process.env.DEEPGRAM_API_KEY. */
  apiKey?: string;
  /** Override for tests; defaults to the real Deepgram endpoint. */
  url?: string;
  backoff?: Backoff;
  sleep?: TimerFn;
  now?: () => number;
  wsFactory?: WebSocketFactory;
  logger?: AsrLogger;
  /**
   * Fallback media_ts for the edge case where Deepgram returns text with no
   * word timings (PRD §5). The provider has no access to the session's
   * MediaClock — the caller (the ingest orchestrator, which owns that clock)
   * wires this in — so the provider stays pure and constructible in
   * isolation for tests. Defaults to wall-clock seconds, which is wrong for
   * a real session but harmless as a last-resort default since production
   * callers are expected to supply the session's own clock.
   */
  arrivalMediaTs?: () => MediaTs;
  /** How long close() waits for the last finals after CloseStream. Default 5000. */
  flushTimeoutMs?: number;
}

export class DeepgramProvider implements AsrProvider {
  readonly name = 'deepgram';

  readonly #apiKey: string | undefined;
  readonly #url: string;
  readonly #backoff: Backoff;
  readonly #sleep: TimerFn;
  readonly #now: () => number;
  readonly #wsFactory: WebSocketFactory;
  readonly #logger: AsrLogger;
  readonly #arrivalMediaTs: () => MediaTs;
  readonly #flushTimeoutMs: number;
  readonly #customSleep: boolean;

  #events: AsrEvents | null = null;
  /** Names to bias recognition toward, from AsrOpenOptions. Re-sent on every reconnect. */
  #keyterms: readonly string[] = [];
  #socket: WebSocketLike | null = null;
  #manualClose = false;
  #degradedAtMs: number | null = null;
  /** Every PCM byte handed to write(), sent or dropped: the audio timeline's length. */
  #bytesWritten = 0;
  /** Audio position, in seconds, at which the current socket opened. Added to its word times. */
  #socketOffsetS = 0;
  /** Resolves close()'s wait when the server closes the socket after CloseStream. */
  #flushed: (() => void) | null = null;

  constructor(opts: DeepgramProviderOptions = {}) {
    this.#apiKey = opts.apiKey ?? process.env['DEEPGRAM_API_KEY'];
    this.#url = opts.url ?? DEEPGRAM_URL;
    this.#backoff = opts.backoff ?? new Backoff();
    this.#sleep = opts.sleep ?? realTimer;
    this.#now = opts.now ?? Date.now;
    this.#wsFactory = opts.wsFactory ?? defaultWsFactory;
    this.#logger = opts.logger ?? consoleLogger;
    this.#arrivalMediaTs = opts.arrivalMediaTs ?? (() => Date.now() / 1000);
    this.#flushTimeoutMs = opts.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS;
    this.#customSleep = opts.sleep !== undefined;
  }

  async open(opts: AsrOpenOptions, events: AsrEvents): Promise<void> {
    if (!this.#apiKey) {
      throw new Error('DeepgramProvider: DEEPGRAM_API_KEY is not set');
    }
    this.#events = events;
    this.#keyterms = opts.keyterms ?? [];
    this.#manualClose = false;
    await this.#connect();
  }

  /** Rule 32: audio written while disconnected is dropped, not buffered. */
  write(pcm16: Buffer): void {
    this.#bytesWritten += pcm16.length; // counted even when dropped: time passed either way
    if (!this.#socket || this.#socket.readyState !== WS_READY_STATE.OPEN) return;
    this.#socket.send(pcm16);
  }

  /**
   * Sends CloseStream, then WAITS for Deepgram to return the audio it still holds as
   * final results and close the socket (bounded by `flushTimeoutMs`). The old version
   * closed the socket at once, which threw away the last seconds of every session.
   * The message listener stays attached while waiting, so those finals reach `events`
   * before this resolves — the caller must not stop its pipeline until it has.
   */
  async close(): Promise<void> {
    this.#manualClose = true;
    const socket = this.#socket;
    this.#socket = null;
    if (socket && socket.readyState === WS_READY_STATE.OPEN) {
      const flushed = new Promise<void>((resolve) => {
        this.#flushed = resolve;
      });
      socket.send(JSON.stringify({ type: 'CloseStream' }));
      await Promise.race([flushed, this.#wait(this.#flushTimeoutMs)]);
      this.#flushed = null;
    }
    socket?.close();
  }

  /** Real waits must not keep the process alive after the flush; injected ones are the test's. */
  #wait(ms: number): Promise<void> {
    if (this.#customSleep) return this.#sleep(ms);
    return new Promise((resolve) => setTimeout(resolve, ms).unref());
  }

  #buildUrl(): string {
    const params = new URLSearchParams({
      model: DEEPGRAM_MODEL,
      language: 'en',
      diarize: 'true',
      punctuate: 'true',
      smart_format: 'true',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
    });
    // One parameter per term, percent-encoded (a space is %20, not the form-encoding "+").
    const vocabulary = this.#keyterms
      .map((term) => `&${vocabularyParam(DEEPGRAM_MODEL)}=${encodeURIComponent(term)}`)
      .join('');
    return `${this.#url}?${params.toString()}${vocabulary}`;
  }

  /**
   * Opens one connection attempt. Resolves once Deepgram accepts (`open`);
   * rejects if it closes or errors first. Also used for reconnect attempts —
   * a success here, when `#degradedAtMs` is set, is what emits `restored`.
   */
  #connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.#wsFactory(this.#buildUrl(), this.#apiKey!);
      this.#socket = socket;
      let settled = false;

      socket.addEventListener('open', () => {
        settled = true;
        // Everything handed to write() before this instant never reached this socket.
        this.#socketOffsetS = this.#bytesWritten / PCM_BYTES_PER_SECOND;
        if (this.#degradedAtMs !== null) {
          const downtimeS = (this.#now() - this.#degradedAtMs) / 1000;
          this.#degradedAtMs = null;
          this.#backoff.reset();
          this.#events?.restored(downtimeS);
          this.#logger.warn(
            `reconnected; word times continue from ${this.#socketOffsetS.toFixed(1)}s of audio`,
          );
          this.#events?.diarizationReset?.(
            'ASR reconnected: speaker ids restart on a new connection, so earlier roster bindings may now be wrong',
          );
        }
        resolve();
      });

      socket.addEventListener('message', (ev) => this.#handleMessage(ev.data));

      socket.addEventListener('close', (ev) => {
        if (!settled) {
          settled = true;
          reject(new Error(`deepgram closed before ready (code ${ev.code}): ${ev.reason}`));
          return;
        }
        if (this.#manualClose) {
          this.#flushed?.();
          return;
        }
        this.#socket = null;
        this.#degradedAtMs = this.#now();
        void this.#reconnectLoop(`deepgram connection closed (code ${ev.code}): ${ev.reason}`);
      });

      socket.addEventListener('error', (ev) => {
        const err = toError(ev);
        if (!settled) {
          settled = true;
          reject(err);
          return;
        }
        this.#events?.error(err);
      });
    });
  }

  async #reconnectLoop(detail: string): Promise<void> {
    for (;;) {
      // close() may reject an in-flight #connect() attempt (it closes whatever
      // socket is current, including one still CONNECTING) — recheck here, not
      // just after the sleep below, or that rejection would drive one more
      // spurious degraded()/exhausted() after the caller already gave up.
      if (this.#manualClose) return;
      const delay = this.#backoff.next();
      if (delay === null) {
        this.#events?.exhausted(detail);
        return;
      }
      this.#events?.degraded(detail, this.#backoff.attempt);
      await this.#sleep(delay);
      if (this.#manualClose) return;
      try {
        await this.#connect();
        return; // #connect() emits restored + resets backoff on success
      } catch (err) {
        detail = err instanceof Error ? err.message : String(err);
      }
    }
  }

  #handleMessage(raw: unknown): void {
    if (typeof raw !== 'string') return; // Deepgram sends JSON text frames only
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // not a parseable frame — nothing to salvage
    }
    if (!isResultsMessage(msg)) return; // Metadata/UtteranceEnd etc. carry nothing to emit

    const alt = msg.channel.alternatives[0];
    if (!alt) return;
    const text = alt.transcript.trim();
    if (!text) return; // PRD §5: empty transcript → emit nothing

    if (msg.is_final) {
      for (const u of this.#toUtterances(alt, text)) this.#events?.utterance(u);
    } else {
      const diarizationId = alt.words[0]?.speaker ?? null;
      this.#events?.interim({ text, diarization_id: diarizationId });
    }
  }

  /**
   * One final result becomes one utterance — or several, when it contains a clean
   * speaker change (speaker-segments.ts). Word times are shifted by the audio position
   * at which this socket opened, so media_ts is continuous across reconnects.
   */
  #toUtterances(alt: DeepgramAlternative, text: string): AsrUtterance[] {
    const offset = this.#socketOffsetS;
    const words: AsrWord[] = alt.words.map((w) => ({
      word: w.punctuated_word ?? w.word,
      start: w.start + offset,
      end: w.end + offset,
      confidence: w.confidence,
      diarization_id: w.speaker ?? 0,
    }));

    if (words.length === 0) {
      // PRD §5 edge case: text with no word timings. media_ts_start = arrival
      // time (never derived, since there's nothing to derive from), logged.
      this.#logger.warn('deepgram utterance has no word timings — falling back to arrival time');
      const ts = this.#arrivalMediaTs();
      return [
        {
          text,
          words,
          media_ts_start: ts,
          media_ts_end: ts,
          confidence: alt.confidence,
          diarization_id: 0,
        },
      ];
    }

    // PRD 4.2 rule 8: media_ts comes from word timings, never arrival time.
    const segments = segmentBySpeaker(words);
    if (segments.length === 1) {
      const span = wordsSpan(words);
      return [
        {
          text,
          words,
          media_ts_start: span.start,
          media_ts_end: span.end,
          confidence: alt.confidence,
          // Majority of the words, not the first word's label.
          diarization_id: segments[0]!.diarization_id,
        },
      ];
    }

    return segments.map((seg) => {
      const span = wordsSpan(seg.words);
      return {
        text: seg.words.map((w) => w.word).join(' '),
        words: seg.words,
        media_ts_start: span.start,
        media_ts_end: span.end,
        confidence: meanConfidence(seg.words),
        diarization_id: seg.diarization_id,
      };
    });
  }
}
