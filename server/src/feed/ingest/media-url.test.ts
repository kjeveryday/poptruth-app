// ── Media input resolution + URL source tests ─────────────────────────────────
//
// yt-dlp and streamlink are not installed here either; both are driven through an
// injected `run`, so what is verified is the command line we would execute and how we
// read its output — not that the real tools print what we expect.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { MediaInputError, planMediaInput, type MediaInputDeps, type ResolverTool, type RunResult } from './media-url.ts';
import { UrlAudioSource, buildUrlFfmpegArgs } from './url-source.ts';
import type { SourceChild } from './ffmpeg-source.ts';

function deps(
  opts: { files?: string[]; tools?: ResolverTool[]; run?: (cmd: string, args: string[]) => RunResult } = {},
): MediaInputDeps & { calls: Array<{ cmd: string; args: string[] }> } {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  return {
    calls,
    exists: (p) => (opts.files ?? []).includes(p),
    hasTool: async (t) => (opts.tools ?? []).includes(t),
    run: async (cmd, args) => {
      calls.push({ cmd, args });
      return opts.run ? opts.run(cmd, args) : { code: 0, stdout: 'https://cdn.example/live.m3u8\n', stderr: '' };
    },
  };
}

describe('planMediaInput — classification', () => {
  test('an existing local file is passed through and is finite', async () => {
    const plan = await planMediaInput('./debate.mp4', deps({ files: ['./debate.mp4'] }));
    assert.equal(plan.kind, 'file');
    assert.equal(plan.finite, true);
    assert.equal(await plan.resolve(), './debate.mp4');
  });

  test('a live HLS URL is direct, not finite, and gets http reconnect options', async () => {
    const plan = await planMediaInput('https://example.com/live/index.m3u8', deps());
    assert.equal(plan.kind, 'direct');
    assert.equal(plan.finite, false);
    assert.equal(plan.httpReconnect, true);
    assert.equal(await plan.resolve(), 'https://example.com/live/index.m3u8');
  });

  test('an http media file is finite (a clean ffmpeg exit means it ended, not that it dropped)', async () => {
    const plan = await planMediaInput('https://example.com/debate.mp4?sig=abc', deps());
    assert.equal(plan.finite, true);
    assert.equal(plan.httpReconnect, false);
  });

  test('rtmp:// is direct and live', async () => {
    const plan = await planMediaInput('rtmp://live.example.com/app/key', deps());
    assert.equal(plan.kind, 'direct');
    assert.equal(plan.finite, false);
    assert.equal(plan.httpReconnect, false);
  });

  test('rejects a value that would be read as a flag, an empty value, junk, and unsupported schemes', async () => {
    await assert.rejects(() => planMediaInput('-i evil', deps()), MediaInputError);
    await assert.rejects(() => planMediaInput('   ', deps()), MediaInputError);
    await assert.rejects(() => planMediaInput('not a url or file', deps()), /neither an existing file nor a URL/);
    await assert.rejects(() => planMediaInput('ftp://example.com/x', deps()), /not supported/);
  });
});

describe('planMediaInput — watch pages', () => {
  test('YouTube prefers yt-dlp and runs `yt-dlp -g` with a single-format selector', async () => {
    const d = deps({ tools: ['yt-dlp', 'streamlink'] });
    const plan = await planMediaInput('https://www.youtube.com/watch?v=abc123', d);
    assert.equal(plan.kind, 'watch-page');
    assert.equal(plan.resolver, 'yt-dlp');
    assert.equal(d.calls.length, 0, 'planning alone touches no network');

    assert.equal(await plan.resolve(), 'https://cdn.example/live.m3u8');
    assert.equal(d.calls[0]?.cmd, 'yt-dlp');
    assert.ok(d.calls[0]!.args.includes('-g'));
    assert.ok(d.calls[0]!.args.includes('--no-playlist'));
    assert.equal(d.calls[0]!.args.at(-1), 'https://www.youtube.com/watch?v=abc123');
  });

  test('Twitch prefers streamlink and runs `streamlink --stream-url <page> best`', async () => {
    const d = deps({ tools: ['yt-dlp', 'streamlink'] });
    const plan = await planMediaInput('https://www.twitch.tv/somechannel', d);
    assert.equal(plan.resolver, 'streamlink');
    await plan.resolve();
    assert.deepEqual(d.calls[0], { cmd: 'streamlink', args: ['--stream-url', 'https://www.twitch.tv/somechannel', 'best'] });
  });

  test('falls back to the other tool when the preferred one is missing', async () => {
    const plan = await planMediaInput('https://www.twitch.tv/somechannel', deps({ tools: ['yt-dlp'] }));
    assert.equal(plan.resolver, 'yt-dlp');
  });

  test('with neither installed, fails naming exactly what to install', async () => {
    await assert.rejects(
      () => planMediaInput('https://youtu.be/abc', deps({ tools: [] })),
      (err: Error) =>
        err instanceof MediaInputError && /brew install yt-dlp/.test(err.message) && /brew install streamlink/.test(err.message),
    );
  });

  test('re-resolves on every call — resolved URLs expire, so nothing is cached', async () => {
    let n = 0;
    const d = deps({
      tools: ['yt-dlp'],
      run: () => ({ code: 0, stdout: `https://cdn.example/v${++n}.m3u8\n`, stderr: '' }),
    });
    const plan = await planMediaInput('https://www.youtube.com/watch?v=abc', d);
    assert.equal(await plan.resolve(), 'https://cdn.example/v1.m3u8');
    assert.equal(await plan.resolve(), 'https://cdn.example/v2.m3u8');
  });

  test('a resolver failure, an empty result, and a two-URL result are all clear errors', async () => {
    const failing = await planMediaInput(
      'https://www.youtube.com/watch?v=abc',
      deps({ tools: ['yt-dlp'], run: () => ({ code: 1, stdout: '', stderr: 'ERROR: This live event will begin in 2 hours\n' }) }),
    );
    await assert.rejects(() => failing.resolve(), /could not resolve.*live event will begin/);

    const empty = await planMediaInput(
      'https://www.youtube.com/watch?v=abc',
      deps({ tools: ['yt-dlp'], run: () => ({ code: 0, stdout: '\n', stderr: '' }) }),
    );
    await assert.rejects(() => empty.resolve(), MediaInputError);

    const two = await planMediaInput(
      'https://www.youtube.com/watch?v=abc',
      deps({ tools: ['yt-dlp'], run: () => ({ code: 0, stdout: 'https://a/v\nhttps://a/a\n', stderr: '' }) }),
    );
    await assert.rejects(() => two.resolve(), /separate audio and video/);
  });
});

// ── URL source arguments ──────────────────────────────────────────────────────

describe('buildUrlFfmpegArgs', () => {
  test('input options come before -i; pcm output follows; relay output is last', () => {
    const args = buildUrlFfmpegArgs({
      input: 'https://cdn.example/live.m3u8',
      realtime: true,
      httpReconnect: true,
      relay: true,
      tsOffsetS: 0,
    });
    const iAt = args.indexOf('-i');
    assert.equal(args[iAt + 1], 'https://cdn.example/live.m3u8');
    for (const flag of ['-re', '-reconnect', '-nostdin']) {
      assert.ok(args.indexOf(flag) !== -1 && args.indexOf(flag) < iAt, `${flag} is an input option`);
    }
    assert.ok(args.indexOf('pipe:1') > iAt && args.indexOf('pipe:3') > args.indexOf('pipe:1'));
  });

  test('no -re when pacing is off, no reconnect options for non-http, no pipe:3 without a relay', () => {
    const args = buildUrlFfmpegArgs({ input: 'rtmp://x/y', realtime: false, httpReconnect: false, relay: false, tsOffsetS: 0 });
    assert.ok(!args.includes('-re') && !args.includes('-reconnect') && !args.includes('pipe:3'));
  });
});

describe('UrlAudioSource', () => {
  function fakeChild(): SourceChild & EventEmitter {
    const child = new EventEmitter() as SourceChild & EventEmitter;
    const stdout = new PassThrough();
    Object.assign(child, { stdout, stderr: new PassThrough(), stdio: [null, stdout, null], kill: () => true });
    return child;
  }

  test('reports type url, resolves the watch page at spawn time, and hands ffmpeg the resolved URL', async () => {
    const d = deps({ tools: ['yt-dlp'] });
    const plan = await planMediaInput('https://www.youtube.com/watch?v=abc', d);
    const spawned: Array<readonly string[]> = [];
    const source = new UrlAudioSource({
      plan,
      spawn: (_c, args) => {
        spawned.push(args);
        return fakeChild();
      },
      detect: async () => ({ available: true, path: 'ffmpeg' }),
    });
    assert.equal(source.type, 'url');
    assert.equal(d.calls.length, 0);

    await source.start({ audio() {}, degraded() {}, restored() {}, ended() {}, exhausted() {}, error() {} });
    assert.equal(d.calls.length, 1);
    const args = spawned[0]!;
    assert.equal(args[args.indexOf('-i') + 1], 'https://cdn.example/live.m3u8');
    await source.stop();
  });

  test('a local file input ends the session when ffmpeg finishes cleanly', async () => {
    const plan = await planMediaInput('./clip.mp4', deps({ files: ['./clip.mp4'] }));
    let child!: SourceChild & EventEmitter;
    let ended = 0;
    const source = new UrlAudioSource({
      plan,
      spawn: () => (child = fakeChild()),
      detect: async () => ({ available: true, path: 'ffmpeg' }),
    });
    await source.start({
      audio() {},
      degraded() {},
      restored() {},
      ended: () => ended++,
      exhausted() {},
      error() {},
    });
    child.emit('exit', 0, null);
    assert.equal(ended, 1);
  });
});
