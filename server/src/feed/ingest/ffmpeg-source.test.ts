// ── ffmpeg-supervised source tests ────────────────────────────────────────────
//
// ffmpeg is not installed on the build machine, so nothing here spawns a process. A
// FakeChild stands in for the child: tests push bytes onto its pipes and make it
// "exit" by hand. What is proven is the state machine and the exact argument lists;
// what is NOT proven is that real ffmpeg accepts those arguments and behaves this way
// (see the header of url-source.ts).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import type { AudioSourceEvents } from '../types.ts';
import { Backoff } from './backoff.ts';
import {
  FatalSourceError,
  FfmpegPcmSource,
  PCM_BYTES_PER_SECOND,
  pcmOutputArgs,
  relayOutputArgs,
  type SourceChild,
  type SpawnFn,
  type VideoTap,
} from './ffmpeg-source.ts';
import { FfmpegUnavailableError } from './transcode.ts';
import { RtmpAudioSource, buildRtmpFfmpegArgs } from './rtmp-source.ts';
import { StreamKeyRegistry } from './stream-key.ts';

// ── Doubles ───────────────────────────────────────────────────────────────────

class FakeChild extends EventEmitter implements SourceChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly video = new PassThrough();
  readonly stdio: SourceChild['stdio'];
  killed = false;

  constructor(withVideo: boolean) {
    super();
    this.stdio = withVideo ? [null, this.stdout, this.stderr, this.video] : [null, this.stdout, this.stderr];
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }

  exit(code: number | null): void {
    this.emit('exit', code, code === null ? 'SIGKILL' : null);
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function rig(
  opts: {
    finite?: boolean;
    video?: VideoTap;
    ceiling?: number;
    buildArgs?: () => string[] | Promise<string[]>;
    prepare?: () => void | Promise<void>;
    available?: boolean;
  } = {},
) {
  const children: FakeChild[] = [];
  const spawned: Array<{ command: string; args: readonly string[]; stdio: readonly string[] }> = [];
  const spawn: SpawnFn = (command, args, o) => {
    const child = new FakeChild(o.stdio.length === 4);
    children.push(child);
    spawned.push({ command, args, stdio: o.stdio });
    return child;
  };

  let nowMs = 1_000_000;
  const sleeps: number[] = [];
  const buildCtx: Array<{ tsOffsetS: number; relay: boolean }> = [];

  const events = {
    audio: [] as Buffer[],
    degraded: [] as Array<[string, number]>,
    restored: [] as number[],
    exhausted: [] as string[],
    errors: [] as Error[],
    ended: 0,
    order: [] as string[],
  };
  const handlers: AudioSourceEvents = {
    audio: (b) => {
      events.audio.push(b);
      events.order.push('audio');
    },
    degraded: (d, n) => {
      events.degraded.push([d, n]);
      events.order.push('degraded');
    },
    restored: (s) => {
      events.restored.push(s);
      events.order.push('restored');
    },
    ended: () => {
      events.ended++;
      events.order.push('ended');
    },
    exhausted: (d) => {
      events.exhausted.push(d);
      events.order.push('exhausted');
    },
    error: (e) => events.errors.push(e),
  };

  const source = new FfmpegPcmSource({
    type: 'url',
    label: 'url',
    action: 'pull the test stream',
    buildArgs: (ctx) => {
      buildCtx.push(ctx);
      return opts.buildArgs ? opts.buildArgs() : ['-i', 'test'];
    },
    ...(opts.prepare ? { prepare: opts.prepare } : {}),
    ...(opts.video ? { video: opts.video } : {}),
    ...(opts.finite !== undefined ? { finite: opts.finite } : {}),
    backoff: new Backoff({ random: () => 0.5, jitterRatio: 0, baseMs: 100, factor: 2, ceiling: opts.ceiling ?? 3 }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => nowMs,
    spawn,
    detect: async () => ({ available: opts.available ?? true, path: '/usr/bin/ffmpeg' }),
  });

  return {
    source,
    handlers,
    events,
    children,
    spawned,
    sleeps,
    buildCtx,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

// ── Argument lists ────────────────────────────────────────────────────────────

describe('ffmpeg argument builders', () => {
  test('pcm output is 16 kHz mono PCM16 on stdout with video dropped', () => {
    assert.deepEqual(pcmOutputArgs(), [
      '-map', '0:a:0', '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1',
    ]);
  });

  test('relay output stream-copies the same input to MPEG-TS on fd 3, with the muxer holding nothing back', () => {
    const args = relayOutputArgs(12.3456);
    assert.equal(args.at(-1), 'pipe:3');
    assert.deepEqual(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2), ['-c', 'copy']);
    assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-f') + 2), ['-f', 'mpegts']);
    assert.equal(args[args.indexOf('-output_ts_offset') + 1], '12.346');
    for (const flag of ['-muxdelay', '-muxpreload', '-flush_packets']) assert.ok(args.includes(flag), flag);
    // Optional maps: an audio-only source must not fail the whole process.
    assert.ok(args.includes('0:v:0?') && args.includes('0:a:0?'));
  });

  test('rtmp args listen for exactly one publisher and add the relay output only when asked', () => {
    const plain = buildRtmpFfmpegArgs({ url: 'rtmp://0.0.0.0:1935/live/KEY', relay: false, tsOffsetS: 0 });
    assert.deepEqual(plain.slice(plain.indexOf('-listen'), plain.indexOf('-listen') + 4), [
      '-listen', '1', '-i', 'rtmp://0.0.0.0:1935/live/KEY',
    ]);
    assert.ok(!plain.includes('pipe:3'));
    const relayed = buildRtmpFfmpegArgs({ url: 'rtmp://0.0.0.0:1935/live/KEY', relay: true, tsOffsetS: 0 });
    assert.ok(relayed.includes('pipe:1') && relayed.includes('pipe:3'));
    assert.ok(relayed.indexOf('pipe:1') < relayed.indexOf('pipe:3'), 'PCM output first, video second');
  });
});

// ── Spawn and output ──────────────────────────────────────────────────────────

describe('FfmpegPcmSource — start', () => {
  test('fails loudly, naming the install, when ffmpeg is missing', async () => {
    const r = rig({ available: false });
    await assert.rejects(() => r.source.start(r.handlers), FfmpegUnavailableError);
    assert.equal(r.spawned.length, 0);
  });

  test('spawns the detected ffmpeg with the built args and forwards stdout as audio', async () => {
    const r = rig();
    await r.source.start(r.handlers);
    assert.equal(r.spawned[0]?.command, '/usr/bin/ffmpeg');
    assert.deepEqual(r.spawned[0]?.args, ['-i', 'test']);
    assert.deepEqual(r.spawned[0]?.stdio, ['ignore', 'pipe', 'pipe']);

    r.children[0]!.stdout.write(Buffer.from([1, 2, 3, 4]));
    await tick();
    assert.deepEqual(r.events.audio, [Buffer.from([1, 2, 3, 4])]);
    assert.equal(r.events.restored.length, 0, 'the first audio is not a restoration');
  });

  test('a failing first resolve rejects start() instead of retrying in the background', async () => {
    const r = rig({
      buildArgs: () => {
        throw new Error('yt-dlp could not resolve the page');
      },
    });
    await assert.rejects(() => r.source.start(r.handlers), /could not resolve/);
    assert.equal(r.spawned.length, 0);
  });
});

describe('FfmpegPcmSource — video tap (one process, two outputs)', () => {
  test('with a tap: fd 3 is piped, its bytes reach the tap, and reset() runs for each new process', async () => {
    const chunks: Buffer[] = [];
    let resets = 0;
    const tap: VideoTap = { chunk: (b) => chunks.push(b), reset: () => resets++ };
    const r = rig({ video: tap });
    await r.source.start(r.handlers);

    assert.deepEqual(r.spawned[0]?.stdio, ['ignore', 'pipe', 'pipe', 'pipe']);
    assert.equal(r.buildCtx[0]?.relay, true);
    assert.equal(resets, 1);

    r.children[0]!.video.write(Buffer.from('ts-bytes'));
    r.children[0]!.stdout.write(Buffer.from([9, 9]));
    await tick();
    assert.equal(Buffer.concat(chunks).toString(), 'ts-bytes');
    assert.deepEqual(r.events.audio, [Buffer.from([9, 9])], 'audio and video travel on separate pipes');

    r.children[0]!.exit(1);
    await tick();
    await tick();
    assert.equal(resets, 2, 'a respawn starts a fresh TS stream');
  });

  test('without a tap: no fd 3, relay flag false', async () => {
    const r = rig();
    await r.source.start(r.handlers);
    assert.equal(r.buildCtx[0]?.relay, false);
    assert.equal(r.spawned[0]?.stdio.length, 3);
  });

  test('tsOffsetS grows with time since the first spawn, so a respawn continues the TS timeline', async () => {
    const r = rig({ video: { chunk: () => {} } });
    await r.source.start(r.handlers);
    assert.equal(r.buildCtx[0]?.tsOffsetS, 0);
    r.advance(30_000);
    r.children[0]!.exit(1);
    await tick();
    await tick();
    assert.equal(r.buildCtx[1]?.tsOffsetS, 30);
  });
});

// ── Degrade / restore / exhaust ───────────────────────────────────────────────

describe('FfmpegPcmSource — reconnect state machine', () => {
  test('exit reports degraded with the stderr tail, backs off, respawns', async () => {
    const r = rig();
    await r.source.start(r.handlers);
    r.children[0]!.stderr.write('Server returned 404 Not Found\n');
    await tick();
    r.children[0]!.exit(1);
    await tick();
    await tick();

    assert.equal(r.events.degraded.length, 1);
    assert.match(r.events.degraded[0]![0], /url ffmpeg exited \(code 1\).*404 Not Found/);
    assert.equal(r.events.degraded[0]![1], 1);
    assert.deepEqual(r.sleeps, [100]);
    assert.equal(r.spawned.length, 2);
  });

  test('restored fires when audio flows again — not when the process is respawned — with measured downtime, and the gap is padded with silence', async () => {
    const r = rig();
    await r.source.start(r.handlers);
    r.children[0]!.stdout.write(Buffer.from([1, 1]));
    await tick();

    r.advance(5_000);
    r.children[0]!.exit(1);
    await tick();
    await tick();
    assert.equal(r.spawned.length, 2);
    assert.deepEqual(r.events.restored, [], 'respawned but silent: still down');

    r.advance(3_000); // 8 s after the failure the new process finally produces audio
    r.children[1]!.stdout.write(Buffer.from([7, 7]));
    await tick();

    assert.deepEqual(r.events.restored, [3], 'downtime runs from the exit (+5 s) to the first audio (+8 s)');
    const afterRestore = r.events.order.slice(r.events.order.indexOf('restored'));
    assert.deepEqual(afterRestore.slice(0, 2), ['restored', 'audio']);

    const silence = r.events.audio.slice(1, -1);
    const silentBytes = silence.reduce((n, b) => n + b.length, 0);
    assert.equal(silentBytes, 3 * PCM_BYTES_PER_SECOND, 'timeline stays gapless: 3 s down = 3 s of silence');
    assert.ok(silence.every((b) => b.every((byte) => byte === 0)));
    assert.deepEqual(r.events.audio.at(-1), Buffer.from([7, 7]), 'the real audio follows the padding');
  });

  test('a process that dies before producing audio does not restart the outage clock', async () => {
    const r = rig({ ceiling: 5 });
    await r.source.start(r.handlers);
    r.children[0]!.stdout.write(Buffer.from([1, 1]));
    await tick();

    r.advance(1_000);
    r.children[0]!.exit(1);
    await tick();
    await tick();
    r.advance(2_000);
    r.children[1]!.exit(1); // second attempt dies at once
    await tick();
    await tick();
    r.advance(1_000);
    r.children[2]!.stdout.write(Buffer.from([2, 2]));
    await tick();

    assert.deepEqual(r.events.restored, [3], 'measured from the FIRST failure (+1 s), not the second (+3 s)');
    assert.deepEqual(
      r.events.degraded.map(([, n]) => n),
      [1, 2],
    );
  });

  test('exhausted fires at the retry ceiling and nothing is spawned beyond it', async () => {
    const r = rig({ ceiling: 2 });
    await r.source.start(r.handlers);
    for (let i = 0; i < 3; i++) {
      r.children[i]!.exit(1);
      await tick();
      await tick();
    }
    assert.equal(r.events.exhausted.length, 1);
    assert.match(r.events.exhausted[0]!, /retry ceiling reached/);
    assert.equal(r.spawned.length, 3, 'initial + exactly 2 retries');
  });

  test('a clean exit ends a finite source but is a drop for a live one', async () => {
    const finite = rig({ finite: true });
    await finite.source.start(finite.handlers);
    finite.children[0]!.exit(0);
    await tick();
    assert.equal(finite.events.ended, 1);
    assert.equal(finite.events.degraded.length, 0);

    const live = rig({ finite: false });
    await live.source.start(live.handlers);
    live.children[0]!.exit(0);
    await tick();
    await tick();
    assert.equal(live.events.ended, 0);
    assert.equal(live.events.degraded.length, 1);
  });

  test('a failed re-resolve during reconnect is retried under the same backoff, not dropped', async () => {
    let calls = 0;
    const r = rig({
      ceiling: 4,
      buildArgs: () => {
        calls++;
        if (calls === 2) throw new Error('resolver timed out');
        return ['-i', 'x'];
      },
    });
    await r.source.start(r.handlers);
    r.children[0]!.exit(1);
    await tick();
    await tick();
    await tick();

    assert.equal(r.events.errors.length, 1);
    assert.equal(r.events.errors[0]!.message, 'resolver timed out');
    assert.equal(r.spawned.length, 2, 'the third build succeeded and spawned');
    assert.deepEqual(
      r.events.degraded.map(([, n]) => n),
      [1, 2],
    );
  });

  test('a FatalSourceError during reconnect stops retrying and reports exhausted', async () => {
    let calls = 0;
    const r = rig({
      prepare: () => {
        if (++calls > 1) throw new FatalSourceError('stream key for session ses_X is invalid or expired');
      },
    });
    await r.source.start(r.handlers);
    r.children[0]!.exit(1);
    await tick();
    await tick();
    assert.equal(r.spawned.length, 1);
    assert.deepEqual(r.events.exhausted, ['stream key for session ses_X is invalid or expired']);
  });

  test('stop() kills the child and silences every later event', async () => {
    const r = rig();
    await r.source.start(r.handlers);
    await r.source.stop();
    assert.equal(r.children[0]!.killed, true);

    r.children[0]!.stdout.write(Buffer.from([1]));
    r.children[0]!.exit(1);
    await tick();
    await tick();
    assert.equal(r.events.audio.length, 0);
    assert.equal(r.events.degraded.length, 0);
    assert.equal(r.spawned.length, 1);
  });
});

// ── RTMP over the shared machinery ────────────────────────────────────────────

describe('RtmpAudioSource', () => {
  test('refuses to listen at all once the stream key is revoked', async () => {
    const registry = new StreamKeyRegistry();
    const key = registry.issue('ses_A');
    registry.revoke('ses_A');
    const spawned: unknown[] = [];
    const source = new RtmpAudioSource({
      sessionId: 'ses_A',
      streamKey: key,
      registry,
      port: 1935,
      spawn: () => {
        spawned.push(1);
        return new FakeChild(false);
      },
      detect: async () => ({ available: true, path: 'ffmpeg' }),
    });
    await assert.rejects(
      () =>
        source.start({
          audio() {},
          degraded() {},
          restored() {},
          ended() {},
          exhausted() {},
          error() {},
        }),
      /invalid or expired/,
    );
    assert.equal(spawned.length, 0);
  });

  test('listens on the keyed URL and relays video when a tap is given', async () => {
    const registry = new StreamKeyRegistry();
    const key = registry.issue('ses_B');
    const calls: Array<{ args: readonly string[]; stdio: readonly string[] }> = [];
    const source = new RtmpAudioSource({
      sessionId: 'ses_B',
      streamKey: key,
      registry,
      port: 1936,
      video: { chunk() {} },
      spawn: (_c, args, o) => {
        calls.push({ args, stdio: o.stdio });
        return new FakeChild(o.stdio.length === 4);
      },
      detect: async () => ({ available: true, path: 'ffmpeg' }),
    });
    await source.start({
      audio() {},
      degraded() {},
      restored() {},
      ended() {},
      exhausted() {},
      error() {},
    });
    assert.ok(calls[0]!.args.includes(`rtmp://0.0.0.0:1936/live/${key}`));
    assert.equal(calls[0]!.stdio.length, 4);
    await source.stop();
  });
});
