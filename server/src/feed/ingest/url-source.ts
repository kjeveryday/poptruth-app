// ── URL source ────────────────────────────────────────────────────────────────
//
// An AudioSource that has ffmpeg PULL a media URL (HLS, RTMP, HTTP, a local file)
// and emit 16 kHz mono PCM16. The degraded / restored / exhausted state machine and
// backoff are the ones the RTMP listener uses (ffmpeg-source.ts); what differs is
// only the input: each (re)connect asks the MediaInputPlan for the URL again, so a
// signed YouTube/Twitch URL that has expired is re-resolved rather than retried.
//
// With a `video` tap the same process also stream-copies the video to the delayed
// relay (delay-relay.ts) — see ffmpeg-source.ts for why that must be one process.
//
// KNOWN ENVIRONMENT FACT: ffmpeg is not installed on the build machine, so the
// argument list and state machine are tested with a fake spawn; nothing here has run
// against a real stream.

import type { AudioSource, AudioSourceEvents } from '../types.ts';
import {
  FfmpegPcmSource,
  pcmOutputArgs,
  relayOutputArgs,
  type FfmpegBuildContext,
  type FfmpegPcmSourceOptions,
  type VideoTap,
} from './ffmpeg-source.ts';
import type { MediaInputPlan } from './media-url.ts';

export interface UrlArgsOptions {
  /** What ffmpeg should open — already resolved from a watch page if it was one. */
  input: string;
  /** Pace reading at 1x. Needed for files / VOD; harmless for live HLS. Default true. */
  realtime: boolean;
  httpReconnect: boolean;
  relay: boolean;
  tsOffsetS: number;
}

/** Pure, so the exact command line is unit-tested without ffmpeg. */
export function buildUrlFfmpegArgs(o: UrlArgsOptions): string[] {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'warning',
    ...(o.httpReconnect ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5'] : []),
    ...(o.realtime ? ['-re'] : []),
    '-i', o.input,
    ...pcmOutputArgs(),
    ...(o.relay ? relayOutputArgs(o.tsOffsetS) : []),
  ];
}

export interface UrlSourceOptions
  extends Pick<FfmpegPcmSourceOptions, 'backoff' | 'sleep' | 'now' | 'spawn' | 'detect'> {
  plan: MediaInputPlan;
  /** Default true. */
  realtime?: boolean;
  /** Force "ffmpeg exiting cleanly means the media ended" (a VOD playlist). */
  finite?: boolean;
  video?: VideoTap;
}

export class UrlAudioSource implements AudioSource {
  readonly type = 'url' as const;
  readonly #inner: FfmpegPcmSource;

  constructor(opts: UrlSourceOptions) {
    const { plan, video, backoff, sleep, now, spawn, detect } = opts;
    const realtime = opts.realtime ?? true;
    this.#inner = new FfmpegPcmSource({
      type: 'url',
      label: 'url',
      action: `pull ${plan.input}`,
      finite: opts.finite ?? plan.finite,
      ...(video ? { video } : {}),
      ...(backoff ? { backoff } : {}),
      ...(sleep ? { sleep } : {}),
      ...(now ? { now } : {}),
      ...(spawn ? { spawn } : {}),
      ...(detect ? { detect } : {}),
      buildArgs: async (ctx: FfmpegBuildContext) =>
        buildUrlFfmpegArgs({
          input: await plan.resolve(),
          realtime,
          httpReconnect: plan.httpReconnect,
          relay: ctx.relay,
          tsOffsetS: ctx.tsOffsetS,
        }),
    });
  }

  start(events: AudioSourceEvents): Promise<void> {
    return this.#inner.start(events);
  }

  stop(): Promise<void> {
    return this.#inner.stop();
  }
}
