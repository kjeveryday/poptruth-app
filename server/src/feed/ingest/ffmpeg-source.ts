// ── ffmpeg-supervised audio source ────────────────────────────────────────────
//
// The one state machine behind every live source that is "an ffmpeg child process
// producing 16 kHz mono PCM16 on stdout": the RTMP listener (rtmp-source.ts) and
// the pull-a-URL source (url-source.ts). It owns spawn, the degraded / restored /
// exhausted transitions, and the backoff — nothing about *what* ffmpeg reads.
//
// Two properties are load-bearing for the live broadcast:
//
//  1. ONE PROCESS, ONE CLOCK. When a `video` tap is supplied the same ffmpeg process
//     also writes the full audio+video as MPEG-TS on fd 3. The PCM the pipeline
//     analyses and the video OBS plays therefore come from one demuxer reading one
//     source, which is what stops the two drifting apart (MVP.md "Expect drift").
//     See delay-relay.ts for the other half.
//
//  2. THE PCM TIMELINE HAS NO GAPS. When the process dies and comes back, the
//     downtime is padded with silence before the first new audio. The Deepgram
//     provider derives media_ts from the bytes it has been handed (deepgram.ts), so
//     a gap in the byte stream would shift every later timestamp earlier than the
//     wall clock the video delay is anchored to. Silence costs a few cents of ASR;
//     a skewed timeline mis-aligns every card for the rest of the session.
//
// "Restored" means audio flowed again, not that a process was spawned. A listening
// RTMP server or a URL that 404s starts fine and produces nothing; reporting
// restoration at spawn (as the first RtmpAudioSource did) cleared the operator
// alert while the stream was still dead.
//
// Non-goals: no seeking, no multi-track selection, no video decoding (video is only
// ever stream-copied to the tap, never decoded or written to disk — PRD §6).

import { spawn as nodeSpawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { AudioSource, AudioSourceEvents } from '../types.ts';
import type { SourceType } from '../../core/envelope.ts';
import { detectFfmpeg, FfmpegUnavailableError, type FfmpegInfo } from './transcode.ts';
import { Backoff, realTimer, type TimerFn } from './backoff.ts';

/** 16 kHz * 2 bytes, mono. */
export const PCM_BYTES_PER_SECOND = 32_000;

// ── Seams ─────────────────────────────────────────────────────────────────────

/** The slice of ChildProcess this file touches — a fake implements exactly this. */
export interface SourceChild {
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly stdio: ReadonlyArray<Readable | Writable | null | undefined>;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ReadonlyArray<'ignore' | 'pipe'> },
) => SourceChild;

export const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, [...args], { stdio: [...options.stdio] }) as unknown as SourceChild;

/**
 * Where the stream-copied MPEG-TS goes. `chunk` receives raw bytes as they come off
 * fd 3; `reset` is called when a new ffmpeg process starts, because its output is a
 * fresh TS stream and any half-received packet from the old one is garbage.
 */
export interface VideoTap {
  chunk(data: Buffer): void;
  reset?(): void;
}

/** Thrown from `prepare` / `buildArgs` to say "retrying cannot help" — the loop stops. */
export class FatalSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalSourceError';
  }
}

export interface FfmpegBuildContext {
  /**
   * Seconds since the first process started. Passed to ffmpeg as
   * `-output_ts_offset` for the video output so a respawned process continues the
   * TS timeline instead of restarting at zero, which players treat as a seek.
   */
  tsOffsetS: number;
  /** True when the caller wants the second (video) output on fd 3. */
  relay: boolean;
}

export interface FfmpegPcmSourceOptions {
  type: SourceType;
  /** Short name used in degraded details: "rtmp", "url". */
  label: string;
  /** What ffmpeg is needed for, for FfmpegUnavailableError: "pull https://…". */
  action: string;
  /** Full ffmpeg argument list for one attempt. May reject — that is a failed attempt. */
  buildArgs(ctx: FfmpegBuildContext): string[] | Promise<string[]>;
  /** Runs before every spawn. Throw FatalSourceError to stop retrying. */
  prepare?(): void | Promise<void>;
  video?: VideoTap;
  /**
   * A clean ffmpeg exit (code 0) means the media ran out. True for files, false for
   * live streams — where it means the stream dropped and we should reconnect.
   */
  finite?: boolean;
  backoff?: Backoff;
  sleep?: TimerFn;
  now?: () => number;
  spawn?: SpawnFn;
  detect?: () => Promise<FfmpegInfo>;
}

// ── Output arguments (shared by every ffmpeg-backed source) ───────────────────

/** Output 1: 16 kHz mono PCM16 on stdout, video discarded (never decoded — PRD §6). */
export function pcmOutputArgs(): string[] {
  return ['-map', '0:a:0', '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'];
}

/**
 * Output 2, only when relaying: the SAME input, stream-copied (no decode, no
 * re-encode, no disk) as MPEG-TS on fd 3. `?` on the maps keeps an audio-only or
 * video-only source from failing the whole process. Flags that stop the muxer
 * holding packets back (`-muxdelay 0 -muxpreload 0 -flush_packets 1`) matter: any
 * latency here is skew between the analysed audio and the shown video.
 */
export function relayOutputArgs(tsOffsetS: number): string[] {
  return [
    '-map', '0:v:0?', '-map', '0:a:0?',
    '-c', 'copy',
    '-output_ts_offset', tsOffsetS.toFixed(3),
    '-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1',
    '-f', 'mpegts', 'pipe:3',
  ];
}

const STDERR_TAIL_LINES = 4;

export class FfmpegPcmSource implements AudioSource {
  readonly type: SourceType;

  readonly #opts: FfmpegPcmSourceOptions;
  readonly #backoff: Backoff;
  readonly #sleep: TimerFn;
  readonly #now: () => number;
  readonly #spawn: SpawnFn;
  readonly #detect: () => Promise<FfmpegInfo>;

  #events: AudioSourceEvents | null = null;
  #child: SourceChild | null = null;
  #generation = 0;
  #audioSinceSpawn = false;
  #firstSpawnAtMs: number | null = null;
  #degradedAtMs: number | null = null;
  #stderrTail: string[] = [];
  #stopped = false;

  constructor(opts: FfmpegPcmSourceOptions) {
    this.#opts = opts;
    this.type = opts.type;
    this.#backoff = opts.backoff ?? new Backoff();
    this.#sleep = opts.sleep ?? realTimer;
    this.#now = opts.now ?? Date.now;
    this.#spawn = opts.spawn ?? defaultSpawn;
    this.#detect = opts.detect ?? detectFfmpeg;
  }

  /** Rejects if the FIRST attempt cannot even start (no ffmpeg, bad input) — fail loudly at launch. */
  async start(events: AudioSourceEvents): Promise<void> {
    this.#events = events;
    await this.#arm();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#generation++; // any late stdout/exit from the old child is now ignored
    const child = this.#child;
    this.#child = null;
    child?.kill();
  }

  // ── Spawning ────────────────────────────────────────────────────────────────

  async #arm(): Promise<void> {
    if (this.#stopped) return;
    await this.#opts.prepare?.();
    const info = await this.#detect();
    if (!info.available) throw new FfmpegUnavailableError(this.#opts.action);

    const nowMs = this.#now();
    this.#firstSpawnAtMs ??= nowMs;
    const relay = this.#opts.video !== undefined;
    const args = await this.#opts.buildArgs({
      tsOffsetS: (nowMs - this.#firstSpawnAtMs) / 1000,
      relay,
    });
    if (this.#stopped) return; // stop() landed while we were resolving the input

    const generation = ++this.#generation;
    this.#audioSinceSpawn = false;
    this.#stderrTail = [];
    this.#opts.video?.reset?.();

    const child = this.#spawn(info.path ?? 'ffmpeg', args, {
      stdio: relay ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    });
    this.#child = child;

    child.stdout?.on('data', (chunk: Buffer) => this.#onAudio(generation, chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.#onStderr(generation, chunk));
    const videoPipe = relay ? child.stdio[3] : undefined;
    if (videoPipe && 'on' in videoPipe) {
      (videoPipe as Readable).on('data', (chunk: Buffer) => {
        if (generation === this.#generation) this.#opts.video?.chunk(chunk);
      });
    }

    let handled = false;
    const onGone = (code: number | null, signal: string | null): void => {
      if (handled) return;
      handled = true;
      this.#onExit(generation, code, signal);
    };
    child.on('exit', onGone);
    child.on('error', (err) => {
      if (generation === this.#generation) this.#events?.error(err);
      onGone(null, 'error');
    });
  }

  // ── Output ──────────────────────────────────────────────────────────────────

  #onAudio(generation: number, chunk: Buffer): void {
    if (generation !== this.#generation || this.#stopped) return;
    if (!this.#audioSinceSpawn) {
      this.#audioSinceSpawn = true;
      if (this.#degradedAtMs !== null) {
        const downtimeS = (this.#now() - this.#degradedAtMs) / 1000;
        this.#degradedAtMs = null;
        this.#backoff.reset();
        this.#events?.restored(downtimeS);
        this.#padSilence(downtimeS);
      }
    }
    this.#events?.audio(chunk);
  }

  /** Zero-filled PCM for the gap, in one-second chunks so no single buffer is large. */
  #padSilence(seconds: number): void {
    let bytes = Math.floor((seconds * PCM_BYTES_PER_SECOND) / 2) * 2;
    while (bytes > 0) {
      const size = Math.min(bytes, PCM_BYTES_PER_SECOND);
      this.#events?.audio(Buffer.alloc(size));
      bytes -= size;
    }
  }

  #onStderr(generation: number, chunk: Buffer): void {
    if (generation !== this.#generation) return;
    const lines = chunk
      .toString('utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '');
    this.#stderrTail = [...this.#stderrTail, ...lines].slice(-STDERR_TAIL_LINES);
  }

  // ── Disconnect / reconnect ──────────────────────────────────────────────────

  #onExit(generation: number, code: number | null, signal: string | null): void {
    if (generation !== this.#generation || this.#stopped) return;
    this.#child = null;

    if (code === 0 && this.#opts.finite === true) {
      this.#events?.ended();
      return;
    }

    // `??=`: a process that dies before producing audio must not reset the clock on
    // the outage — downtime is measured from the first failure.
    this.#degradedAtMs ??= this.#now();
    const why = code === null ? `signal ${signal ?? 'unknown'}` : `code ${code}`;
    const tail = this.#stderrTail.length > 0 ? `: ${this.#stderrTail.join(' | ')}` : '';
    void this.#reconnectLoop(`${this.#opts.label} ffmpeg exited (${why})${tail}`);
  }

  async #reconnectLoop(detail: string): Promise<void> {
    for (;;) {
      if (this.#stopped) return;
      const delay = this.#backoff.next();
      if (delay === null) {
        this.#events?.exhausted(`${this.#opts.label} retry ceiling reached (${detail})`);
        return;
      }
      this.#events?.degraded(detail, this.#backoff.attempt);
      await this.#sleep(delay);
      if (this.#stopped) return;
      try {
        await this.#arm();
        return; // a later exit re-enters this loop; restoration is signalled by audio
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.#events?.error(error);
        if (err instanceof FatalSourceError) {
          this.#events?.exhausted(error.message);
          return;
        }
        detail = error.message;
      }
    }
  }
}
