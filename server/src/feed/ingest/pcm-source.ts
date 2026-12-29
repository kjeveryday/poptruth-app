// ── PCM source ────────────────────────────────────────────────────────────────
//
// The trivial AudioSource: emits a supplied Buffer, or drains a supplied async/sync
// iterable of PCM16 chunks, then ends. No ffmpeg, no file I/O, no pacing — for
// tests and for other agents that already have PCM in hand and just need something
// that satisfies the AudioSource seam.
//
// Non-goal: no real-time pacing (that's FileAudioSource's job) and no chunk-size
// normalization — chunks are emitted exactly as supplied.

import type { AudioSource, AudioSourceEvents } from '../types.ts';
import type { SourceType } from '../../core/envelope.ts';

export type PcmChunks = Buffer | Iterable<Buffer> | AsyncIterable<Buffer>;

export interface PcmAudioSourceOptions {
  chunks: PcmChunks;
  /** Defaults to 'file' — this is a stand-in for whichever source it's replacing in a test. */
  type?: SourceType;
}

function isBuffer(value: PcmChunks): value is Buffer {
  return Buffer.isBuffer(value);
}

export class PcmAudioSource implements AudioSource {
  readonly type: SourceType;
  readonly #chunks: PcmChunks;
  #stopped = false;

  constructor(opts: PcmAudioSourceOptions) {
    this.#chunks = opts.chunks;
    this.type = opts.type ?? 'file';
  }

  async start(events: AudioSourceEvents): Promise<void> {
    if (isBuffer(this.#chunks)) {
      if (!this.#stopped) events.audio(this.#chunks);
    } else {
      for await (const chunk of this.#chunks) {
        if (this.#stopped) return;
        events.audio(chunk);
      }
    }
    if (!this.#stopped) events.ended();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
  }
}
