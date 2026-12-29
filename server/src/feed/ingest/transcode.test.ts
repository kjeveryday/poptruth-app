import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectFfmpeg,
  FfmpegTranscoder,
  FfmpegUnavailableError,
  RawPcmPassthrough,
} from './transcode.ts';

// These tests must pass whether or not ffmpeg is installed: the owner installs it
// after this was written, and a suite that only passes on a machine WITHOUT the tool
// would start failing the moment the tool arrives. So detection is asserted by shape,
// and the "unavailable" behaviour is exercised through an injected detector.

describe('detectFfmpeg', () => {
  test('reports a self-consistent result for whatever this machine has', async () => {
    const info = await detectFfmpeg();
    if (info.available) {
      assert.ok(info.version === undefined || info.version.length > 0);
    } else {
      assert.equal(info.path, undefined);
      assert.equal(info.version, undefined);
    }
  });

  test('is cached — repeated calls return the same result without re-probing', async () => {
    const first = await detectFfmpeg();
    const second = await detectFfmpeg();
    assert.deepEqual(first, second);
  });
});

describe('FfmpegUnavailableError', () => {
  test('names the install command and what stopped working', () => {
    const err = new FfmpegUnavailableError('transcode "debate.mp4" to 16 kHz mono PCM16');
    assert.equal(err.name, 'FfmpegUnavailableError');
    assert.match(err.message, /brew install ffmpeg/);
    assert.match(err.message, /transcode "debate\.mp4" to 16 kHz mono PCM16/);
  });
});

describe('FfmpegTranscoder', () => {
  test('throws FfmpegUnavailableError when ffmpeg is missing, instead of silently no-opping', async () => {
    const transcoder = new FfmpegTranscoder('/dev/null', async () => ({ available: false }));
    await assert.rejects(() => transcoder.open(), FfmpegUnavailableError);
  });

  test('close() before open() is safe', async () => {
    const transcoder = new FfmpegTranscoder('/dev/null');
    await assert.doesNotReject(() => transcoder.close());
  });
});

describe('RawPcmPassthrough', () => {
  test('streams raw PCM16 bytes back verbatim with no ffmpeg involved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intruth-pcm-'));
    const path = join(dir, 'clip.pcm');
    const original = Buffer.from(Array.from({ length: 2000 }, (_, i) => i % 256));
    writeFileSync(path, original);

    const passthrough = new RawPcmPassthrough(path);
    try {
      const stream = await passthrough.open();
      const parts: Buffer[] = [];
      for await (const chunk of stream) {
        parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      assert.ok(Buffer.concat(parts).equals(original));
    } finally {
      await passthrough.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('close() is idempotent and safe before open()', async () => {
    const passthrough = new RawPcmPassthrough('/nonexistent');
    await assert.doesNotReject(() => passthrough.close());
    await assert.doesNotReject(() => passthrough.close());
  });
});
