// ── Publisher marks — fetch, cache, serve ─────────────────────────────────────
//
// Every source on a card shows its publisher's own mark: the favicon of the source site.
// The overlay page must not make network requests except to its own server, so the pages
// ask THIS server for `/marks/<host>` and this module fetches `https://<host>/favicon.ico`
// once, keeps it on disk, and serves it from then on.
//
// Never on a card's critical path. A card carries a host name and nothing waits for the
// image: the page shows a two-letter monogram until the image loads, and keeps the
// monogram when it never does. `warm()` starts a fetch in the background when a card
// clears the policy engine, which is normally ~45s (the broadcast delay) before the card
// airs, so a mark is usually cached by the time anyone looks.
//
// Never fetched for a blocked host: a source on the public blocklist is not shown on a
// card, and this server does not contact it either.
//
// What it accepts, deliberately narrow:
//   - a public-looking DNS name (not an IP literal, not localhost / .local / .internal);
//   - https only, including redirects, which are followed by hand (at most MAX_REDIRECTS)
//     and checked against the same rules at every hop;
//   - an image/* content-type whose first bytes are PNG, ICO, GIF, JPEG or WebP;
//   - at most MAX_BYTES. SVG is refused: it can carry script, and it is served from the
//     page's origin.
//
// Known limit: the name is checked, not the address it resolves to, so a name that
// resolves to a private address is not caught here. The server should run where it cannot
// reach anything private it should not (see docs/OBS-SETUP.md).
//
// Non-goals: no HTML parsing for <link rel="icon">, no resizing, no re-validation of a
// cached mark, no eviction (a session's sources are a few dozen hosts).

import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface MarkServiceOptions {
  /** Where marks are cached. Created on first use. */
  dir: string;
  /** Injected so tests never touch the network. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** True for a host on the source blocklist: never contacted, never served. */
  isBlocked?: (host: string) => boolean;
  /** Per request. Default 2500. */
  timeoutMs?: number;
  /** Largest image kept. Default 128 KiB. */
  maxBytes?: number;
  /** How long a failed host is left alone. Default 6 hours. */
  missTtlMs?: number;
  now?: () => number;
  onDefect?: (detail: string) => void;
}

export interface Mark {
  body: Buffer;
  type: string;
}

export interface MarkService {
  /** The host a URL or host string names, or null when no mark can exist for it (not a
   *  public DNS name, or blocked). This is the key every other method takes. */
  hostOf(urlOrHost: string): string | null;
  /** Starts a fetch in the background when nothing is cached. Never throws, never waits. */
  warm(urlOrHost: string): void;
  /** The cached mark, fetching it first if there is none. Null when there is none to be had. */
  get(urlOrHost: string): Promise<Mark | null>;
  /** The cached mark as a data: URI, without fetching. For the single-file export. */
  cachedDataUri(urlOrHost: string): string | null;
  /**
   * Serves `<prefix><host>` and returns true if the request was this service's. Anything
   * else is left alone (false), so it can sit first in a server's router.
   */
  handle(req: IncomingMessage, res: ServerResponse, pathname: string, prefix: string): Promise<boolean>;
}

const MAX_REDIRECTS = 3;
const TYPES: ReadonlyArray<{ ext: string; type: string; match: (b: Buffer) => boolean }> = [
  { ext: 'png', type: 'image/png', match: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: 'ico', type: 'image/x-icon', match: (b) => b.length > 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 },
  { ext: 'gif', type: 'image/gif', match: (b) => b.length > 6 && b.subarray(0, 4).toString('latin1') === 'GIF8' },
  { ext: 'jpg', type: 'image/jpeg', match: (b) => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'webp', type: 'image/webp', match: (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.corp', '.intranet'];
const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** A public-looking DNS name, lowercased, or null. IP literals fail the final-label rule. */
export function normalizeMarkHost(input: string): string | null {
  let host = input.trim().toLowerCase();
  if (host === '') return null;
  if (host.includes('/') || host.includes(':') || host.includes('@')) {
    try {
      host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(host) ? host : `https://${host}`).hostname;
    } catch {
      return null;
    }
  }
  host = host.replace(/\.$/, '');
  if (!HOST_RE.test(host)) return null;
  if (host === 'localhost' || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return null;
  return host;
}

function sniff(body: Buffer): { ext: string; type: string } | null {
  for (const t of TYPES) if (t.match(body)) return { ext: t.ext, type: t.type };
  return null;
}

export function createMarkService(options: MarkServiceOptions): MarkService {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 2500;
  const maxBytes = options.maxBytes ?? 128 * 1024;
  const missTtlMs = options.missTtlMs ?? 6 * 60 * 60 * 1000;
  const now = options.now ?? Date.now;
  const onDefect = options.onDefect ?? (() => {});

  /** host → file extension, for marks already on disk. */
  const cached = new Map<string, string>();
  const misses = new Map<string, number>();
  const inflight = new Map<string, Promise<Mark | null>>();
  let loaded = false;

  function load(): void {
    if (loaded) return;
    loaded = true;
    try {
      for (const file of readdirSync(options.dir)) {
        const dot = file.lastIndexOf('.');
        if (dot > 0 && TYPES.some((t) => t.ext === file.slice(dot + 1))) cached.set(file.slice(0, dot), file.slice(dot + 1));
      }
    } catch {
      // No cache directory yet.
    }
  }

  function hostOf(urlOrHost: string): string | null {
    const host = normalizeMarkHost(urlOrHost);
    if (host === null) return null;
    return options.isBlocked?.(host) ? null : host;
  }

  function readCached(host: string): Mark | null {
    load();
    const ext = cached.get(host);
    if (ext === undefined) return null;
    try {
      return { body: readFileSync(join(options.dir, `${host}.${ext}`)), type: TYPES.find((t) => t.ext === ext)!.type };
    } catch {
      cached.delete(host);
      return null;
    }
  }

  async function readBounded(res: Response): Promise<Buffer | null> {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) return null;
    if (res.body === null) return null;
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }

  async function download(host: string): Promise<Mark | null> {
    let url = `https://${host}/favicon.ico`;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await doFetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'image/*', 'user-agent': 'PopTruth-marks/1' },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (location === null) return null;
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return null;
        }
        const nextHost = next.protocol === 'https:' ? hostOf(next.hostname) : null;
        if (nextHost === null) return null;
        url = next.href;
        continue;
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const declaredType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (!declaredType.startsWith('image/') || declaredType.includes('svg')) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const body = await readBounded(res);
      if (body === null) return null;
      const kind = sniff(body);
      if (kind === null) return null;
      mkdirSync(options.dir, { recursive: true });
      const tmp = join(options.dir, `.${host}.${process.pid}.tmp`);
      writeFileSync(tmp, body);
      renameSync(tmp, join(options.dir, `${host}.${kind.ext}`));
      cached.set(host, kind.ext);
      return { body, type: kind.type };
    }
    return null;
  }

  function get(urlOrHost: string): Promise<Mark | null> {
    const host = hostOf(urlOrHost);
    if (host === null) return Promise.resolve(null);
    const hit = readCached(host);
    if (hit !== null) return Promise.resolve(hit);
    const missUntil = misses.get(host);
    if (missUntil !== undefined && missUntil > now()) return Promise.resolve(null);
    let pending = inflight.get(host);
    if (pending === undefined) {
      pending = download(host)
        .catch((error: unknown) => {
          onDefect(`[marks] ${host}: ${String(error)}`);
          return null;
        })
        .then((mark) => {
          if (mark === null) misses.set(host, now() + missTtlMs);
          return mark;
        })
        .finally(() => inflight.delete(host));
      inflight.set(host, pending);
    }
    return pending;
  }

  return {
    hostOf,
    warm(urlOrHost) {
      void get(urlOrHost);
    },
    get,
    cachedDataUri(urlOrHost) {
      const host = hostOf(urlOrHost);
      if (host === null) return null;
      const hit = readCached(host);
      return hit === null ? null : `data:${hit.type};base64,${hit.body.toString('base64')}`;
    },
    async handle(req, res, pathname, prefix) {
      if (!pathname.startsWith(prefix)) return false;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return true;
      }
      const mark = await get(pathname.slice(prefix.length));
      if (mark === null) {
        // Short-lived, so a mark that appears later (a fetch still running) is picked up.
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=60' }).end('no mark');
        return true;
      }
      res.writeHead(200, {
        'Content-Type': mark.type,
        'Content-Length': mark.body.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : mark.body);
      return true;
    },
  };
}
