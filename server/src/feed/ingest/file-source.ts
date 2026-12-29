// ── File source ───────────────────────────────────────────────────────────────
//
// An AudioSource over a local media file (PRD §4.1 rules 1–2). Processes in real
// time by default so downstream timing (ASR finalization, gate, everything built
// on media_ts) sees the same cadence it would from a live feed. `rate: 'fast'`
// skips pacing entirely for re-runs, which are allowed to run faster than real
// time (PRD §4.3 rule 11).
//
// This module does NOT decide what happens at end of media beyond emitting
// `ended()`. Flushing a partial utterance and emitting `session.ended` belongs to
// the caller (the session/pipeline layer) — the PRD is explicit that this is not
// the source's job.
//
// `.pcm` / `.raw` inputs go through RawPcmPassthrough (no ffmpeg). Anything else
// goes through FfmpegTranscoder, which throws FfmpegUnavailableError if ffmpeg
// isn't on PATH — this module does not swallow that error.

import { extname } from 'node:path';
import type { Readable } from 'node:stream';
import type { AudioSource, AudioSourceEvents } from '../types.ts';
import type { SourceType } from '../../core/envelope.ts';
import { FfmpegTranscoder, RawPcmPassthrough, type PcmStreamer } from './transcode.ts';
import { realTimer, type TimerFn } from './backoff.ts';

/** 20ms of audio at 16 kHz mono PCM16 = 320 samples * 2 bytes = 640 bytes. */
export const REALTIME_CHUNK_BYTES = 640;
export const REALTIME_CHUNK_MS = 20;

export type FileSourceRate = 'realtime' | 'fast';

export interface FileSourceOptions {
  path: string;
  /** Default 'realtime'. 'fast' is for re-runs — no pacing at all. */
  rate?: FileSourceRate;
  /** Injectable so tests can make real-time pacing resolve instantly. */
  sleep?: TimerFn;
  /**
   * Clock behind real-time pacing. Injectable alongside `sleep` so a test can
   * drive a virtual clock — pacing is measured against a deadline now, so a
   * fake sleep without a matching fake clock would look permanently behind.
   */
  now?: () => number;
}

const RAW_EXTENSIONS = new Set(['.pcm', '.raw']);

function pickStreamer(path: string): PcmStreamer {
  return RAW_EXTENSIONS.has(extname(path).toLowerCase())
    ? new RawPcmPassthrough(path)
    : new FfmpegTranscoder(path);
}

/** Re-chunks an arbitrary-boundary byte stream into fixed-size frames, plus a final partial. */
async function* fixedChunks(stream: Readable, size: number): AsyncGenerator<Buffer> {
  let leftover = Buffer.alloc(0);
  for await (const part of stream) {
    const incoming = Buffer.from(part as Uint8Array);
    const buf = leftover.length > 0 ? Buffer.concat([leftover, incoming]) : incoming;
    let offset = 0;
    while (buf.length - offset >= size) {
      yield Buffer.from(buf.subarray(offset, offset + size));
      offset += size;
    }
    leftover = Buffer.from(buf.subarray(offset));
  }
  if (leftover.length > 0) yield leftover;
}

export class FileAudioSource implements AudioSource {
  readonly type: SourceType = 'file';

  readonly #path: string;
  readonly #rate: FileSourceRate;
  readonly #sleep: TimerFn;
  readonly #now: () => number;
  #stopped = false;
  #streamer: PcmStreamer | null = null;

  constructor(opts: FileSourceOptions) {
    this.#path = opts.path;
    this.#rate = opts.rate ?? 'realtime';
    this.#sleep = opts.sleep ?? realTimer;
    this.#now = opts.now ?? Date.now;
  }

  async start(events: AudioSourceEvents): Promise<void> {
    const streamer = pickStreamer(this.#path);
    this.#streamer = streamer;
    let stream: Readable;
    try {
      stream = await streamer.open();
    } catch (err) {
      events.error(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    // Fire-and-forget: start() resolves once the stream is open, matching the
    // AudioSource contract. Audio, then ended()/error(), arrive via events.
    this.#pump(stream, streamer, events).catch((err: unknown) => {
      events.error(err instanceof Error ? err : new Error(String(err)));
    });
  }

  async #pump(stream: Readable, streamer: PcmStreamer, events: AudioSourceEvents): Promise<void> {
    // Pacing is against a DEADLINE, not a fixed per-chunk sleep.
    //
    // `await sleep(20)` per chunk looks like real time and is not. A 20ms timer
    // resolves at 20-something ms, the consumer's own work lands on top, and
    // nothing ever gives that back — the error compounds once per chunk, fifty
    // times a second. Measured on the 57-minute debate PCM: 2.9s behind after
    // 60s (4.9%), extrapolating to ~167s behind by the end. That is not an
    // offset a fixed broadcast delay can absorb, because it keeps growing: a
    // card anchored to media_ts drifts further from what the audience is
    // hearing the longer the event runs.
    //
    // Chunk N is instead due at start + N * 20ms, and we sleep only the
    // remainder. A chunk that is already late takes no sleep at all and the
    // next deadline is unchanged, so lateness is absorbed rather than
    // accumulated.
    const startedAt = this.#now();
    let chunksSent = 0;
    try {
      for await (const chunk of fixedChunks(stream, REALTIME_CHUNK_BYTES)) {
        if (this.#stopped) return;
        events.audio(chunk);
        chunksSent++;
        if (this.#rate === 'realtime') {
          const dueAt = startedAt + chunksSent * REALTIME_CHUNK_MS;
          const remaining = dueAt - this.#now();
          if (remaining > 0) await this.#sleep(remaining);
        }
      }
    } finally {
      await streamer.close();
    }
    if (!this.#stopped) events.ended();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#streamer) await this.#streamer.close();
  }
}
