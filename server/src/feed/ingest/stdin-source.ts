// ── Standard-input source ─────────────────────────────────────────────────────
//
// An AudioSource fed 16 kHz mono PCM16 on a pipe, already at the speed it was spoken. The app
// (src/app/) uses it for a shared browser tab: the browser captures the sound, so nothing has
// to be installed. The end of the pipe is the end of the event.
//
// Non-goals: no pacing (a live capture paces itself), no format detection, no reconnect.

import type { Readable } from 'node:stream';
import type { SourceType } from '../../core/envelope.ts';
import type { AudioSource, AudioSourceEvents } from '../types.ts';

export class StdinPcmSource implements AudioSource {
  readonly type: SourceType = 'stdin';
  readonly #input: Readable;
  #stopped = false;
  /** Half a sample left over from a chunk that ended mid-sample. */
  #odd: Buffer = Buffer.alloc(0);

  constructor(input: Readable = process.stdin) {
    this.#input = input;
  }

  async start(events: AudioSourceEvents): Promise<void> {
    this.#input.on('data', (chunk: Buffer) => {
      if (this.#stopped) return;
      const joined = this.#odd.length === 0 ? chunk : Buffer.concat([this.#odd, chunk]);
      const whole = joined.length - (joined.length % 2);
      this.#odd = joined.subarray(whole);
      if (whole > 0) events.audio(joined.subarray(0, whole));
    });
    this.#input.once('end', () => {
      if (!this.#stopped) events.ended();
    });
    this.#input.once('error', (err) => {
      if (!this.#stopped) events.error(err);
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#input.destroy();
  }
}
