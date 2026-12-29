import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AudioSourceEvents } from '../types.ts';
import { FileAudioSource, REALTIME_CHUNK_BYTES } from './file-source.ts';

function makePcmFile(dir: string, bytes: number): string {
  const path = join(dir, 'clip.pcm');
  writeFileSync(path, Buffer.alloc(bytes, 7));
  return path;
}

/** Collects every event fired on an AudioSourceEvents into arrays for assertion. */
function recordingEvents() {
  const audio: Buffer[] = [];
  const events: Partial<Record<string, unknown[]>> = {};
  let endedResolve: () => void;
  const endedPromise = new Promise<void>((resolve) => {
    endedResolve = resolve;
  });
  let errorReject: (err: Error) => void;
  const errorPromise = new Promise<never>((_, reject) => {
    errorReject = reject;
  });

  const handlers: AudioSourceEvents = {
    audio: (pcm16) => audio.push(pcm16),
    degraded: (...args) => {
      (events.degraded ??= []).push(args);
    },
    restored: (...args) => {
      (events.restored ??= []).push(args);
    },
    ended: () => endedResolve(),
    exhausted: (...args) => {
      (events.exhausted ??= []).push(args);
    },
    error: (err) => errorReject(err),
  };

  return { handlers, audio, events, ended: endedPromise, errored: errorPromise };
}

describe('FileAudioSource', () => {
  test('real-time pacing: emits fixed 640-byte chunks, sleeping 20ms between each', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intruth-file-source-'));
    try {
      const totalBytes = REALTIME_CHUNK_BYTES * 5; // exactly 5 chunks, no partial
      const path = makePcmFile(dir, totalBytes);
      const sleeps: number[] = [];
      // Pacing runs against a deadline, so a fake sleep needs a fake clock to
      // match: without one, no virtual time passes and every chunk looks
      // overdue. Advancing the clock by exactly what was slept models a
      // consumer that costs nothing, which is what this test is about.
      let clock = 0;
      const source = new FileAudioSource({
        path,
        rate: 'realtime',
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      });
      const { handlers, audio, ended } = recordingEvents();
      await source.start(handlers);
      await ended;

      assert.equal(audio.length, 5);
      for (const chunk of audio) assert.equal(chunk.length, REALTIME_CHUNK_BYTES);
      assert.deepEqual(sleeps, [20, 20, 20, 20, 20]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('real-time pacing absorbs a slow consumer instead of accumulating drift', async () => {
    // The regression: pacing used a flat `sleep(20)` per chunk, so every
    // millisecond the timer or the consumer overran was lost permanently. On
    // the real 57-minute debate PCM that measured 4.9% slow — ~167s behind by
    // the end, growing the whole way, which no fixed broadcast delay can
    // absorb.
    //
    // Here each chunk costs 5ms of consumer time on top of the sleep. Under
    // the old behavior the source would end up 5ms further behind per chunk;
    // under deadline pacing the sleeps shorten to compensate and total elapsed
    // time still tracks the audio duration.
    const dir = mkdtempSync(join(tmpdir(), 'intruth-file-source-'));
    try {
      const chunks = 10;
      const path = makePcmFile(dir, REALTIME_CHUNK_BYTES * chunks);
      let clock = 0;
      const source = new FileAudioSource({
        path,
        rate: 'realtime',
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
      const handlers = recordingEvents();
      const events = {
        ...handlers.handlers,
        audio: (b: Buffer) => {
          clock += 5; // the consumer is slow
          handlers.handlers.audio(b);
        },
      };
      await source.start(events);
      await handlers.ended;

      // 10 chunks of 20ms is 200ms of audio. Deadline pacing lands on it
      // regardless of the per-chunk consumer cost; the old code would have
      // finished at 200 + 10*5 = 250ms of virtual time.
      assert.equal(handlers.audio.length, chunks);
      assert.equal(clock, chunks * 20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('emits a trailing partial chunk when the file length is not a multiple of 640', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intruth-file-source-'));
    try {
      const totalBytes = REALTIME_CHUNK_BYTES + 60;
      const path = makePcmFile(dir, totalBytes);
      const source = new FileAudioSource({
        path,
        rate: 'fast', // no pacing, just verify chunking
      });
      const { handlers, audio, ended } = recordingEvents();
      await source.start(handlers);
      await ended;

      assert.equal(audio.length, 2);
      assert.equal(audio[0]?.length, REALTIME_CHUNK_BYTES);
      assert.equal(audio[1]?.length, 60);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('emits ended() exactly once at end of media, with no audio after', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intruth-file-source-'));
    try {
      const path = makePcmFile(dir, REALTIME_CHUNK_BYTES * 2);
      const source = new FileAudioSource({ path, rate: 'fast' });
      let endedCount = 0;
      let resolveEnded: () => void;
      const endedPromise = new Promise<void>((resolve) => {
        resolveEnded = resolve;
      });
      const { handlers, audio } = recordingEvents();
      const wrapped: AudioSourceEvents = {
        ...handlers,
        ended: () => {
          endedCount++;
          resolveEnded();
        },
      };
      await source.start(wrapped);
      await endedPromise;
      // A microtask tick for any straggling (there shouldn't be any) extra ended() calls.
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(endedCount, 1);
      assert.equal(audio.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rate "fast" skips pacing entirely — no sleep calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intruth-file-source-'));
    try {
      const path = makePcmFile(dir, REALTIME_CHUNK_BYTES * 3);
      let sleepCalls = 0;
      const source = new FileAudioSource({
        path,
        rate: 'fast',
        sleep: async () => {
          sleepCalls++;
        },
      });
      const { handlers, ended } = recordingEvents();
      await source.start(handlers);
      await ended;
      assert.equal(sleepCalls, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('stop() suppresses ended() and further audio', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intruth-file-source-'));
    try {
      const path = makePcmFile(dir, REALTIME_CHUNK_BYTES * 10);
      let sawEnded = false;
      let sleepCallCount = 0;
      const source = new FileAudioSource({
        path,
        rate: 'realtime',
        sleep: async () => {
          sleepCallCount++;
          if (sleepCallCount === 2) await source.stop();
        },
      });
      const { handlers, audio } = recordingEvents();
      const wrapped: AudioSourceEvents = {
        ...handlers,
        ended: () => {
          sawEnded = true;
        },
      };
      await source.start(wrapped);
      // Let the pump loop run to completion (it exits promptly once stopped).
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(sawEnded, false);
      assert.ok(audio.length < 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
