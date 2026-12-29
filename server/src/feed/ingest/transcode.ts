// ── Transcode ─────────────────────────────────────────────────────────────────
//
// Converts arbitrary source audio to 16 kHz mono PCM16 — the one format every
// downstream consumer (ASR, file-source pacing) is allowed to assume (PRD §4.1
// rule 5). Two paths:
//
//   FfmpegTranscoder    — anything ffmpeg can demux. Needs ffmpeg on PATH.
//   RawPcmPassthrough   — input that is already 16k mono PCM16 (.pcm/.raw). No
//                         ffmpeg, no subprocess, just a file read.
//
// `-vn` on the ffmpeg command line discards the video stream entirely — it is
// never demuxed, decoded, or written anywhere, satisfying the PRD §6 constraint
// that video never touches disk. We only ever pipe audio to stdout.
//
// Non-goal: no audio effects, resampling quality knobs, or multi-track selection.
// One input, one mono PCM16 output, nothing else.
//
// KNOWN ENVIRONMENT FACT: ffmpeg is not installed on this machine. Every code path
// here must be safe to import, typecheck, and exercise (via RawPcmPassthrough or a
// mocked detection result) with no ffmpeg present.

import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';

// ── ffmpeg detection ─────────────────────────────────────────────────────────

export interface FfmpegInfo {
  available: boolean;
  path?: string;
  version?: string;
}

export class FfmpegUnavailableError extends Error {
  constructor(action: string) {
    super(
      `ffmpeg is required to ${action}, but it is not installed or not on PATH. ` +
        `Install it with: brew install ffmpeg`,
    );
    this.name = 'FfmpegUnavailableError';
  }
}

/** Runs a command, capturing stdout/stderr as text. Rejects on spawn failure (e.g. ENOENT). */
function execCapture(cmd: string, args: string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', () => {
      // ffmpeg writes its version banner to stderr in some builds; we only need
      // stdout for the happy path and don't otherwise care about the contents.
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

async function probeFfmpeg(): Promise<FfmpegInfo> {
  try {
    const { code, stdout } = await execCapture('ffmpeg', ['-version']);
    if (code !== 0) return { available: false };
    const version = /ffmpeg version (\S+)/.exec(stdout)?.[1];
    let path: string | undefined;
    try {
      const which = await execCapture('which', ['ffmpeg']);
      path = which.stdout.trim() || undefined;
    } catch {
      // `which` missing or failing doesn't change availability, just loses the path.
    }
    return {
      available: true,
      ...(path !== undefined ? { path } : {}),
      ...(version !== undefined ? { version } : {}),
    };
  } catch {
    // ENOENT (ffmpeg not on PATH) or any other spawn failure means unavailable.
    return { available: false };
  }
}

let detectionCache: Promise<FfmpegInfo> | undefined;

/** Detects ffmpeg on PATH. Cached for the process lifetime — this is not re-checked per call. */
export function detectFfmpeg(): Promise<FfmpegInfo> {
  detectionCache ??= probeFfmpeg();
  return detectionCache;
}

/** Test-only: clears the cached detection result so a test can force a re-probe. */
export function __resetFfmpegDetectionCacheForTests(): void {
  detectionCache = undefined;
}

// ── Transcoders ──────────────────────────────────────────────────────────────

/** Streams 16 kHz mono PCM16 bytes from some input. Implementations own their own resources. */
export interface PcmStreamer {
  /** Opens the input and returns a readable stream of raw PCM16 bytes. */
  open(): Promise<Readable>;
  /** Releases any process or file handle. Safe to call even if `open()` was never called. */
  close(): Promise<void>;
}

const FFMPEG_ARGS = (inputPath: string): string[] => [
  '-i',
  inputPath,
  '-vn', // discard video — never demuxed, decoded, or written to disk (PRD §6)
  '-acodec',
  'pcm_s16le',
  '-ar',
  '16000',
  '-ac',
  '1',
  '-f',
  's16le',
  'pipe:1',
];

/** Extracts and converts audio from any ffmpeg-readable input to 16 kHz mono PCM16. */
export class FfmpegTranscoder implements PcmStreamer {
  readonly #inputPath: string;
  readonly #detect: () => Promise<FfmpegInfo>;
  #child: ReturnType<typeof spawn> | null = null;

  /** `detect` is injectable so tests do not depend on whether ffmpeg is installed. */
  constructor(inputPath: string, detect: () => Promise<FfmpegInfo> = detectFfmpeg) {
    this.#inputPath = inputPath;
    this.#detect = detect;
  }

  async open(): Promise<Readable> {
    const info = await this.#detect();
    if (!info.available) {
      throw new FfmpegUnavailableError(`transcode "${this.#inputPath}" to 16 kHz mono PCM16`);
    }
    const child = spawn(info.path ?? 'ffmpeg', FFMPEG_ARGS(this.#inputPath), {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    this.#child = child;
    return child.stdout;
  }

  async close(): Promise<void> {
    if (this.#child) {
      this.#child.kill();
      this.#child = null;
    }
  }
}

/**
 * Input that is already 16 kHz mono PCM16 (`.pcm` / `.raw`). No ffmpeg, no subprocess —
 * a plain file read. This is what lets the offline pipeline and tests run with zero
 * ffmpeg dependency.
 */
export class RawPcmPassthrough implements PcmStreamer {
  readonly #inputPath: string;
  #stream: Readable | null = null;

  constructor(inputPath: string) {
    this.#inputPath = inputPath;
  }

  async open(): Promise<Readable> {
    const stream = createReadStream(this.#inputPath);
    this.#stream = stream;
    return stream;
  }

  async close(): Promise<void> {
    if (this.#stream) {
      this.#stream.destroy();
      this.#stream = null;
    }
  }
}
