// ── Public log — HTTP server ──────────────────────────────────────────────────
//
// Serves the log page (public/log/), a JSON API over the projection, and a
// Server-Sent Events stream for live updates.
//
// ── SSE, not WebSocket ────────────────────────────────────────────────────────
//
// The overlay needed a hand-rolled RFC 6455 server because overlay.js was already
// written against a WebSocket. This page is new, only ever needs server-to-client
// push (grading goes over plain PUTs), and EventSource reconnects by itself and
// passes through any HTTP proxy or tunnel unchanged. Nothing is gained by framing
// bytes by hand.
//
// ── Two audiences, one rule ───────────────────────────────────────────────────
//
//   /log/                  operator view: everything, immediately, plus grading.
//   /log/public/           public view: only what the delayed video has reached.
//
// The split is enforced HERE, on the data, not in the page. A viewer who edits the
// page's JavaScript still only ever receives public-view data, because the operator
// endpoints refuse anything that is not a plain local request (`isLocalRequest`),
// and the public endpoints only ever serve the delay-cut projection.
//
// "Local" means: the TCP peer is loopback AND the request carries no proxy headers
// AND the Host header is a loopback name. A tunnel (ngrok, cloudflared) connects
// from loopback but adds forwarding headers and presents its own Host, so exposing
// this port through one exposes the public view only. Binding to 127.0.0.1 (the
// default) is the first line; this is the second.
//
// Non-goals: no TLS, no accounts, no rate limiting — it is a local tool with a
// read-only public face, deployed behind whatever the owner chooses.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { LogHub, StreamMessage } from './hub.ts';
import type { LogEventSource, LogSessionInfo } from './reader.ts';
import { computeLog } from './projection.ts';
import { computeAccuracy, parseMarks, type GradeStore } from './grades.ts';
import { buildMethodology, loadAllowlistInfo, loadBlocklistInfo, type AllowlistInfo, type BlocklistInfo } from './methodology.ts';
import type { Audience, LogProjection, LogVerdictItem } from './types.ts';
import type { MarkService } from '../marks/mark-service.ts';

export interface LogServerOptions {
  hub: LogHub;
  /** Used to open sessions other than the live one, for review. */
  source: LogEventSource;
  /** Null disables grading (the endpoints answer 404). */
  grades: GradeStore | null;
  /** `public/log/`. */
  publicDir: string;
  /** `docs/`, for the source blocklist and allowlist artifacts. */
  docsDir: string;
  listSessions?: () => LogSessionInfo[];
  /** 0 lets the OS pick a free port. */
  port?: number;
  /** Default 127.0.0.1. */
  hostname?: string;
  onDefect?: (detail: string) => void;
  /** Publisher marks (source favicons), served at `/log/marks/<host>`. Omitted, that path
   *  404s and every source chip keeps its monogram. */
  marks?: MarkService;
}

export interface LogServer {
  readonly server: Server;
  readonly port: number;
  readonly hostname: string;
  close(): Promise<void>;
}

// ── Local-request test ────────────────────────────────────────────────────────

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'cf-connecting-ip', 'via'];

function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']')); // [::1]:7783
  return h.split(':')[0] ?? '';
}

function isLoopbackName(name: string): boolean {
  return name === 'localhost' || name === '127.0.0.1' || name === '::1' || name.endsWith('.localhost');
}

/** True only for a request made directly by someone on this machine. */
export function isLocalRequest(req: Pick<IncomingMessage, 'socket' | 'headers'>): boolean {
  const addr = req.socket.remoteAddress;
  if (addr === undefined || !LOOPBACK_ADDRS.has(addr)) return false;
  for (const h of PROXY_HEADERS) if (req.headers[h] !== undefined) return false;
  const host = req.headers.host;
  if (typeof host !== 'string' || !isLoopbackName(hostnameOf(host))) return false;
  // A cross-site page driving the operator's browser sends an Origin that is not us.
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    try {
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// ── Static files ──────────────────────────────────────────────────────────────

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/**
 * The page loads its own scripts and styles from this origin and talks only to this
 * origin. Source titles, claims and notes are rendered with textContent, so this is
 * the second layer, not the first.
 */
const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function resolveInside(dir: string, relative: string): string | null {
  const base = resolve(dir);
  const target = resolve(base, relative);
  return target === base || target.startsWith(base + sep) ? target : null;
}

async function sendFile(res: ServerResponse, file: string): Promise<void> {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': PAGE_CSP,
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function readBody(req: IncomingMessage, limit = 16_384): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        rejectBody(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectBody(new Error('invalid JSON'));
      }
    });
    req.on('error', rejectBody);
  });
}

/** The only files served from docs/: the two public source-policy artifacts (non-negotiable 3). */
const PUBLISHED_DOCS = new Set(['source-blocklist.md', 'source-blocklist.json', 'source-allowlist.md', 'source-allowlist.json']);

// ── Server ────────────────────────────────────────────────────────────────────

export async function createLogServer(options: LogServerOptions): Promise<LogServer> {
  const { hub, source, grades } = options;
  const onDefect = options.onDefect ?? (() => {});
  const blocklist: BlocklistInfo | null = loadBlocklistInfo(options.docsDir);
  const allowlist: AllowlistInfo | null = loadAllowlistInfo(options.docsDir);

  /** The operator projection of any session in the store (live or not). */
  const operatorProjection = (sessionId: string): LogProjection | null => {
    if (sessionId === hub.sessionId) return hub.projection('operator');
    const events = source.getEvents(sessionId);
    return events.length === 0 ? null : computeLog(sessionId, events, { audience: 'operator' });
  };

  const accuracyFor = (projection: LogProjection) =>
    grades ? computeAccuracy(projection.session_id, grades.list(projection.session_id), projection.counts.rated) : null;

  function openStream(req: IncomingMessage, res: ServerResponse, audience: Audience): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const send = (msg: StreamMessage): void => {
      res.write(`event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`);
    };
    const unsubscribe = hub.subscribe(audience, send);
    const heartbeat = setInterval(() => res.write(': hb\n\n'), 15_000);
    heartbeat.unref();
    const cleanup = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://log.invalid');
    const path = decodeURIComponent(url.pathname);
    const local = isLocalRequest(req);
    const method = req.method ?? 'GET';

    // ── Publisher marks: a read-only image cache, safe on the public face ─────
    if (options.marks && (await options.marks.handle(req, res, path, '/log/marks/'))) return;

    // ── Pages and static files ────────────────────────────────────────────────
    if (path === '/' || path === '/log') {
      res.writeHead(302, { Location: local ? '/log/' : '/log/public/' }).end();
      return;
    }
    if (path === '/log/public') {
      res.writeHead(302, { Location: '/log/public/' }).end();
      return;
    }
    if (method === 'GET' && (path === '/log/' || path === '/log/public/')) {
      // The operator page is for this machine. A remote visitor to /log/ is sent to
      // the public view rather than shown a page that cannot load its data.
      if (path === '/log/' && !local) {
        res.writeHead(302, { Location: '/log/public/' }).end();
        return;
      }
      await sendFile(res, join(options.publicDir, 'index.html'));
      return;
    }
    if (method === 'GET' && path.startsWith('/log/docs/')) {
      const name = path.slice('/log/docs/'.length);
      if (!PUBLISHED_DOCS.has(name)) {
        res.writeHead(404).end();
        return;
      }
      const file = resolveInside(options.docsDir, name);
      if (file === null) res.writeHead(403).end();
      else await sendFile(res, file);
      return;
    }
    if (method === 'GET' && path.startsWith('/log/') && !path.startsWith('/log/api/')) {
      const file = resolveInside(options.publicDir, path.slice('/log/'.length));
      if (file === null) res.writeHead(403).end();
      else await sendFile(res, file);
      return;
    }

    // ── Public API: delay-cut, read-only, safe to expose ──────────────────────
    if (method === 'GET' && path === '/log/api/public/state') {
      sendJson(res, 200, {
        projection: hub.projection('public'),
        server: { now_ms: Date.now(), delay_s: hub.delayS, audience: 'public' },
      });
      return;
    }
    if (method === 'GET' && path === '/log/api/public/stream') {
      openStream(req, res, 'public');
      return;
    }
    if (method === 'GET' && path === '/log/api/public/methodology') {
      const projection = hub.projection('public');
      // Grades on claims the delayed viewer has not reached yet are not counted: the
      // operator grades ahead of the video, and a published figure must not leak that.
      const visible = new Set(verdictIds(projection));
      const accuracy = grades
        ? computeAccuracy(
            projection.session_id,
            grades.list(projection.session_id).filter((g) => visible.has(g.claim_id)),
            projection.counts.rated,
          )
        : null;
      sendJson(res, 200, buildMethodology(projection, { delayS: hub.delayS, blocklist, allowlist, accuracy }));
      return;
    }

    // ── Operator API: local requests only ─────────────────────────────────────
    if (path.startsWith('/log/api/')) {
      if (!local) {
        sendJson(res, 403, { error: 'operator endpoints are local-only; use /log/public/' });
        return;
      }
      const sessionId = url.searchParams.get('session') ?? hub.sessionId;

      if (method === 'GET' && path === '/log/api/stream') {
        openStream(req, res, 'operator');
        return;
      }
      if (method === 'GET' && path === '/log/api/sessions') {
        sendJson(res, 200, { current: hub.sessionId, sessions: options.listSessions?.() ?? [] });
        return;
      }
      if (method === 'GET' && path === '/log/api/state') {
        const projection = operatorProjection(sessionId);
        if (projection === null) {
          sendJson(res, 404, { error: 'unknown session' });
          return;
        }
        sendJson(res, 200, {
          projection,
          grades: grades ? grades.list(sessionId) : [],
          accuracy: accuracyFor(projection),
          server: { now_ms: Date.now(), delay_s: hub.delayS, audience: 'operator', live: sessionId === hub.sessionId },
        });
        return;
      }
      if (method === 'GET' && path === '/log/api/grades') {
        const projection = operatorProjection(sessionId);
        if (grades === null || projection === null) {
          res.writeHead(404).end();
          return;
        }
        sendJson(res, 200, { grades: grades.list(sessionId), accuracy: accuracyFor(projection) });
        return;
      }
      if (method === 'PUT' && path.startsWith('/log/api/grades/')) {
        const claimId = path.slice('/log/api/grades/'.length);
        const projection = operatorProjection(sessionId);
        if (grades === null || projection === null) {
          res.writeHead(404).end();
          return;
        }
        if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
          sendJson(res, 415, { error: 'send application/json' });
          return;
        }
        let marks;
        try {
          marks = parseMarks(await readBody(req));
        } catch (error) {
          sendJson(res, 400, { error: String(error instanceof Error ? error.message : error) });
          return;
        }
        if (marks === null) {
          sendJson(res, 400, { error: 'speaker_ok, verdict_ok and source_ok must each be true, false or null' });
          return;
        }
        const claim = findVerdict(projection, claimId);
        if (claim === null) {
          sendJson(res, 404, { error: 'not a rated claim in this session' });
          return;
        }
        const grade = grades.save(sessionId, claimId, marks, {
          speaker_key: claim.speaker.key,
          speaker_label: claim.speaker.label,
          verdict: claim.verdict ?? 'WITHDRAWN',
          claim: claim.claim,
        });
        sendJson(res, 200, { grade, accuracy: accuracyFor(projection) });
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      onDefect(`[log/server] request failed: ${String(error)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.on('error', (error) => onDefect(`[log/server] ${String(error)}`));

  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(options.port ?? 0, options.hostname ?? '127.0.0.1', () => ok());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : (options.port ?? 0);
  const hostname = options.hostname ?? '127.0.0.1';

  return {
    server,
    port,
    hostname,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function verdictIds(projection: LogProjection): string[] {
  const ids: string[] = [];
  for (const turn of projection.turns) {
    for (const u of turn.utterances) for (const item of u.items) if (item.kind === 'verdict') ids.push(item.id);
  }
  return ids;
}

/** The rated claim with this verdict-event id, wherever it sits in the transcript. */
export function findVerdict(projection: LogProjection, id: string): LogVerdictItem | null {
  for (const turn of projection.turns) {
    for (const u of turn.utterances) {
      for (const item of u.items) if (item.kind === 'verdict' && item.id === id) return item;
    }
  }
  return null;
}
