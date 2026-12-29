// ── A recording, made ready ───────────────────────────────────────────────────
//
// Turns whatever file the person picked into the 16 kHz mono PCM16 the pipeline reads, and
// finds out up front what would otherwise be learned an hour later: that the file has no sound,
// or is silent, or cannot be read. On a Mac the system's own `afconvert` does it and nothing
// needs installing; ffmpeg is used when afconvert is absent or cannot read the format.

import { spawn } from 'node:child_process';
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';

export const BYTES_PER_SECOND = 32_000;
const MIN_SECONDS = 10;
/** Loudest sample below this (of 32767) is a silent track, not a quiet speaker. */
const SILENCE_PEAK = 200;

export class RecordingError extends Error {}

export interface PreparedAudio {
  path: string;
  duration_s: number;
}

/** Runs a tool to the end. Null when it is not installed. */
function run(cmd: string, args: string[], signal?: AbortSignal): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'ignore', ...(signal ? { signal } : {}) });
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') resolve(null);
      else reject(err);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** Where the samples start and how many bytes there are, from a WAV header. */
export function findWavData(header: Buffer, fileSize: number): { offset: number; length: number } {
  if (header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8, 12) !== 'WAVE') {
    throw new RecordingError('The sound could not be read from this file.');
  }
  let at = 12;
  while (at + 8 <= header.length) {
    const id = header.toString('latin1', at, at + 4);
    const size = header.readUInt32LE(at + 4);
    if (id === 'data') return { offset: at + 8, length: Math.min(size, fileSize - at - 8) };
    at += 8 + size + (size % 2);
  }
  throw new RecordingError('The sound could not be read from this file.');
}

/** The loudest sample, looking at a second in every ten so an hour takes no time. */
export function peakLevel(pcmPath: string): number {
  const size = statSync(pcmPath).size;
  const fd = openSync(pcmPath, 'r');
  try {
    const buf = Buffer.alloc(BYTES_PER_SECOND);
    let peak = 0;
    for (let at = 0; at < size; at += BYTES_PER_SECOND * 10) {
      const n = readSync(fd, buf, 0, buf.length, at);
      for (let i = 0; i + 1 < n; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
    }
    return peak;
  } finally {
    closeSync(fd);
  }
}

export async function prepareRecording(
  input: string,
  outPcm: string,
  opts: { signal?: AbortSignal; platform?: NodeJS.Platform } = {},
): Promise<PreparedAudio> {
  const wav = `${outPcm}.wav`;
  const mac = (opts.platform ?? process.platform) === 'darwin';
  try {
    let done = false;
    let ffmpegMissing = false;
    if (mac) done = (await run('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', input, wav], opts.signal)) === 0;
    if (!done) {
      rmSync(wav, { force: true });
      const code = await run('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], opts.signal);
      ffmpegMissing = code === null;
      done = code === 0;
    }
    if (!done || !existsSync(wav)) {
      throw new RecordingError(
        !ffmpegMissing
          ? 'No sound could be read from this file. Check that it plays with sound, or try an MP4, MOV, MP3 or WAV.'
          : mac
            ? 'This Mac cannot read the sound in this file. MP4, MOV, M4A, MP3 and WAV work; for other formats, install ffmpeg.'
            : 'Reading recordings on this computer needs ffmpeg. Install it, then try again. Sharing a browser tab works without it.',
      );
    }
    const size = statSync(wav).size;
    const fd = openSync(wav, 'r');
    const header = Buffer.alloc(Math.min(size, 65_536));
    readSync(fd, header, 0, header.length, 0);
    closeSync(fd);
    const { offset, length } = findWavData(header, size);
    if (length < MIN_SECONDS * BYTES_PER_SECOND) throw new RecordingError(`This recording is shorter than ${MIN_SECONDS} seconds.`);
    await pipeline(createReadStream(wav, { start: offset, end: offset + length - 1 }), createWriteStream(outPcm));
    if (peakLevel(outPcm) < SILENCE_PEAK) throw new RecordingError('This recording is silent.');
    return { path: outPcm, duration_s: length / BYTES_PER_SECOND };
  } catch (err) {
    rmSync(outPcm, { force: true });
    throw err;
  } finally {
    rmSync(wav, { force: true });
  }
}
