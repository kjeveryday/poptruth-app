import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AudioSourceEvents } from '../types.ts';
import { PcmAudioSource } from './pcm-source.ts';

function recordingEvents() {
  const audio: Buffer[] = [];
  let ended = false;
  const handlers: AudioSourceEvents = {
    audio: (pcm16) => audio.push(pcm16),
    degraded: () => {},
    restored: () => {},
    ended: () => {
      ended = true;
    },
    exhausted: () => {},
    error: (err) => {
      throw err;
    },
  };
  return { handlers, audio, isEnded: () => ended };
}

describe('PcmAudioSource', () => {
  test('emits a single supplied Buffer, then ends', async () => {
    const { handlers, audio, isEnded } = recordingEvents();
    const buf = Buffer.from([1, 2, 3, 4]);
    const source = new PcmAudioSource({ chunks: buf });
    await source.start(handlers);
    assert.equal(audio.length, 1);
    assert.ok(audio[0]?.equals(buf));
    assert.equal(isEnded(), true);
  });

  test('drains a sync iterable of chunks in order, then ends', async () => {
    const { handlers, audio, isEnded } = recordingEvents();
    const chunks = [Buffer.from([1]), Buffer.from([2]), Buffer.from([3])];
    const source = new PcmAudioSource({ chunks });
    await source.start(handlers);
    assert.deepEqual(
      audio.map((b) => b[0]),
      [1, 2, 3],
    );
    assert.equal(isEnded(), true);
  });

  test('drains an async iterable of chunks in order, then ends', async () => {
    const { handlers, audio, isEnded } = recordingEvents();
    async function* gen() {
      yield Buffer.from([9]);
      yield Buffer.from([8]);
    }
    const source = new PcmAudioSource({ chunks: gen() });
    await source.start(handlers);
    assert.deepEqual(
      audio.map((b) => b[0]),
      [9, 8],
    );
    assert.equal(isEnded(), true);
  });

  test('defaults type to "file"; accepts an explicit override', () => {
    assert.equal(new PcmAudioSource({ chunks: Buffer.alloc(0) }).type, 'file');
    assert.equal(new PcmAudioSource({ chunks: Buffer.alloc(0), type: 'rtmp' }).type, 'rtmp');
  });

  test('stop() before start() suppresses the buffer emission and ended()', async () => {
    const { handlers, audio, isEnded } = recordingEvents();
    const source = new PcmAudioSource({ chunks: Buffer.from([1]) });
    await source.stop();
    await source.start(handlers);
    assert.equal(audio.length, 0);
    assert.equal(isEnded(), false);
  });
});
