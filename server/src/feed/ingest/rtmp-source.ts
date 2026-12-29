// ── RTMP source ───────────────────────────────────────────────────────────────
//
// An AudioSource over an RTMP push endpoint (PRD §4.1 rules 3–4). Real
// implementation: RtmpAudioSource runs ffmpeg as a one-shot listening RTMP
// server (`-listen 1 -i rtmp://0.0.0.0:<port>/live/<streamKey>`) piping 16 kHz
// mono PCM16 to stdout. `-listen 1` accepting exactly one connection for the
// process's lifetime is what gives us "one publisher per session, a second
// publisher is REJECTED not swapped" (rule 4) largely for free at the RTMP layer;
// we additionally refuse to (re-)arm the listener at all once the session's
// stream key has been revoked, which is what makes "used after session end" a
// rejection rather than a race (PRD §5).
//
// The spawn / degrade / restore / exhaust machinery is ffmpeg-source.ts, shared with
// the URL source. Two behaviours differ from the first version of this file, both
// fixes: "restored" now fires when audio actually flows (not when the listener is
// merely re-armed — it used to clear the operator's alert while no publisher was
// connected), and a failed re-arm is retried under the same backoff instead of
// silently ending the loop.
//
// KNOWN ENVIRONMENT FACT: ffmpeg is not installed here, so the real listener has
// never accepted a real publisher. The state machine is exercised through an
// injected fake spawn (ffmpeg-source.test.ts); the FakeRtmpSource below remains the
// double for other agents' tests, driven by direct method calls instead of a socket.

import type { AudioSource, AudioSourceEvents } from '../types.ts';
import type { SourceType } from '../../core/envelope.ts';
import { Backoff, realTimer, type TimerFn } from './backoff.ts';
import {
  FatalSourceError,
  FfmpegPcmSource,
  pcmOutputArgs,
  relayOutputArgs,
  type FfmpegBuildContext,
  type FfmpegPcmSourceOptions,
  type VideoTap,
} from './ffmpeg-source.ts';
import type { StreamKeyRegistry } from './stream-key.ts';

/** Pure, so the exact command line is unit-tested without ffmpeg. */
export function buildRtmpFfmpegArgs(o: { url: string; relay: boolean; tsOffsetS: number }): string[] {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'warning',
    '-listen', '1',
    '-i', o.url,
    ...pcmOutputArgs(),
    ...(o.relay ? relayOutputArgs(o.tsOffsetS) : []),
  ];
}

// ── Real source ──────────────────────────────────────────────────────────────

export interface RtmpSourceOptions
  extends Pick<FfmpegPcmSourceOptions, 'spawn' | 'detect'> {
  sessionId: string;
  streamKey: string;
  registry: StreamKeyRegistry;
  port: number;
  backoff?: Backoff;
  sleep?: TimerFn;
  now?: () => number;
  /** Stream-copy the video to the delayed relay from the same process. */
  video?: VideoTap;
}

export class RtmpAudioSource implements AudioSource {
  readonly type: SourceType = 'rtmp';
  readonly #inner: FfmpegPcmSource;

  constructor(opts: RtmpSourceOptions) {
    const url = `rtmp://0.0.0.0:${opts.port}/live/${opts.streamKey}`;
    this.#inner = new FfmpegPcmSource({
      type: 'rtmp',
      label: 'rtmp',
      action: `listen for an RTMP publisher on port ${opts.port}`,
      ...(opts.video ? { video: opts.video } : {}),
      ...(opts.backoff ? { backoff: opts.backoff } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.spawn ? { spawn: opts.spawn } : {}),
      ...(opts.detect ? { detect: opts.detect } : {}),
      prepare: () => {
        if (!opts.registry.validate(opts.streamKey)) {
          // Expired/revoked key (e.g. session already ended): refuse to listen at all.
          throw new FatalSourceError(`stream key for session ${opts.sessionId} is invalid or expired`);
        }
      },
      buildArgs: (ctx: FfmpegBuildContext) =>
        buildRtmpFfmpegArgs({ url, relay: ctx.relay, tsOffsetS: ctx.tsOffsetS }),
    });
  }

  start(events: AudioSourceEvents): Promise<void> {
    return this.#inner.start(events);
  }

  stop(): Promise<void> {
    return this.#inner.stop();
  }
}

// ── Fake, for tests and for other agents ────────────────────────────────────

export interface FakeRtmpSourceOptions {
  backoff?: Backoff;
  sleep?: TimerFn;
  now?: () => number;
}

/**
 * A test double for RtmpAudioSource that reproduces the same publisher-rejection,
 * degrade, restore, and exhaust state machine without a socket or ffmpeg —
 * `connectPublisher()` / `disconnectPublisher()` stand in for "a publisher's TCP
 * connection arrived" / "a publisher's TCP connection dropped".
 */
export class FakeRtmpSource implements AudioSource {
  readonly type: SourceType = 'rtmp';

  readonly #backoff: Backoff;
  readonly #sleep: TimerFn;
  readonly #now: () => number;
  #events: AudioSourceEvents | null = null;
  #hasPublisher = false;
  #degradedAtMs: number | null = null;
  #stopped = false;

  constructor(opts: FakeRtmpSourceOptions = {}) {
    this.#backoff = opts.backoff ?? new Backoff();
    this.#sleep = opts.sleep ?? realTimer;
    this.#now = opts.now ?? Date.now;
  }

  async start(events: AudioSourceEvents): Promise<void> {
    this.#events = events;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#hasPublisher = false;
  }

  /** True while a publisher is live — for assertions in tests. */
  get hasPublisher(): boolean {
    return this.#hasPublisher;
  }

  /**
   * A publisher attempts to connect. Returns false, rejecting the connection, if
   * one is already live (PRD §4.1 rule 4) or the source has stopped. The existing
   * publisher, if any, is left untouched either way.
   */
  connectPublisher(): boolean {
    if (this.#stopped || this.#hasPublisher) return false;
    this.#hasPublisher = true;
    if (this.#degradedAtMs !== null) {
      const downtimeS = (this.#now() - this.#degradedAtMs) / 1000;
      this.#degradedAtMs = null;
      this.#backoff.reset();
      this.#events?.restored(downtimeS);
    }
    return true;
  }

  /**
   * The live publisher drops. Begins the degrade/backoff/reconnect loop. Returns
   * the loop's promise so a test can await it to run to exhaustion; production
   * callers are free to ignore the returned promise (fire-and-forget).
   */
  disconnectPublisher(): Promise<void> {
    if (!this.#hasPublisher) return Promise.resolve();
    this.#hasPublisher = false;
    this.#degradedAtMs = this.#now();
    return this.#reconnectLoop();
  }

  async #reconnectLoop(): Promise<void> {
    while (!this.#hasPublisher && !this.#stopped) {
      const delay = this.#backoff.next();
      if (delay === null) {
        this.#events?.exhausted('rtmp retry ceiling reached');
        return;
      }
      this.#events?.degraded('rtmp publisher disconnected', this.#backoff.attempt);
      await this.#sleep(delay);
    }
  }
}
