// ── Recordings the app holds ──────────────────────────────────────────────────
//
// Each picked file is copied into `sessions/media/<id>/` with its converted sound beside it, so
// the page can play the picture and a second run needs no second upload. The folder is
// gitignored and stays on this computer until the person removes it.

import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { prepareRecording, RecordingError } from './recording.ts';

const ID = /^[0-9a-f-]{36}$/;
const SPARE_BYTES = 500 * 1024 * 1024;

const TYPES: Record<string, string> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
};

export interface MediaItem {
  id: string;
  name: string;
  file: string;
  bytes: number;
  duration_s: number;
  added_at: string;
}

export class MediaShelf {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  list(): MediaItem[] {
    return readdirSync(this.#dir)
      .filter((id) => ID.test(id))
      .map((id) => this.get(id))
      .filter((m): m is MediaItem => m !== null)
      .sort((a, b) => b.added_at.localeCompare(a.added_at));
  }

  get(id: string): MediaItem | null {
    if (!ID.test(id)) return null;
    try {
      return JSON.parse(readFileSync(join(this.#dir, id, 'item.json'), 'utf8')) as MediaItem;
    } catch {
      return null; // an upload that never finished
    }
  }

  pcmPath(id: string): string {
    return join(this.#dir, id, 'sound.pcm');
  }

  async add(req: IncomingMessage, name: string): Promise<MediaItem> {
    const bytes = Number(req.headers['content-length'] ?? 0);
    const disk = statfsSync(this.#dir);
    if (bytes + SPARE_BYTES > disk.bavail * disk.bsize) throw new RecordingError('There is not enough free space on this computer for that file.');
    const id = randomUUID();
    const dir = join(this.#dir, id);
    mkdirSync(dir);
    try {
      const ext = extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
      const file = `original${ext}`;
      await pipeline(req, createWriteStream(join(dir, file)));
      const size = statSync(join(dir, file)).size;
      if (size === 0) throw new RecordingError('That file is empty.');
      const { duration_s } = await prepareRecording(join(dir, file), this.pcmPath(id));
      const item: MediaItem = { id, name: name.slice(0, 200), file, bytes: size, duration_s, added_at: new Date().toISOString() };
      writeFileSync(join(dir, 'item.json'), JSON.stringify(item));
      return item;
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** Removes a copy this app made. The person's own file is elsewhere and untouched. */
  remove(id: string): boolean {
    if (!ID.test(id) || !existsSync(join(this.#dir, id))) return false;
    rmSync(join(this.#dir, id), { recursive: true, force: true });
    return true;
  }

  /** Plays the original, with ranges: a video cannot seek without them. */
  serve(id: string, req: IncomingMessage, res: ServerResponse): void {
    const item = this.get(id);
    if (!item) return void res.writeHead(404).end();
    const path = join(this.#dir, id, item.file);
    const type = TYPES[extname(item.file)] ?? 'application/octet-stream';
    const range = parseRange(req.headers.range, item.bytes);
    if (range === 'unsatisfiable') return void res.writeHead(416, { 'content-range': `bytes */${item.bytes}` }).end();
    const { start, end } = range ?? { start: 0, end: item.bytes - 1 };
    res.writeHead(range ? 206 : 200, {
      'content-type': type,
      'content-length': end - start + 1,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      ...(range ? { 'content-range': `bytes ${start}-${end}/${item.bytes}` } : {}),
    });
    if (req.method === 'HEAD') return void res.end();
    // The browser drops connections constantly while seeking. Not an error.
    pipeline(createReadStream(path, { start, end }), res).catch(() => {});
  }
}

export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'unsatisfiable' {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start > end || start >= size ? 'unsatisfiable' : { start, end };
}
