// ── Sources page, standalone ──────────────────────────────────────────────────
//
// The same page and API the control server mounts at /sources/, served on its own for use
// between shows (scripts/serve-sources.ts): no session, so no live block and no "in force"
// line, but the lists, the proposals recorded by past sessions and the review queue all work.
//
// Same hygiene as producer/control-server.ts, for the same reasons: bound to loopback, a Host
// header that is not a loopback name is refused (DNS rebinding), and a POST must be
// same-origin JSON (any page in the owner's browser could otherwise write the lists).

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { SourcesRoutes } from './routes.ts';

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_BODY_BYTES = 32_768;

export interface SourcesServer {
  readonly port: number;
  readonly hostname: string;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({});
      try {
        const parsed: unknown = JSON.parse(text);
        resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

export function createSourcesServer(routes: SourcesRoutes, opts: { port?: number; hostname?: string } = {}): Promise<SourcesServer> {
  const hostname = opts.hostname ?? '127.0.0.1';

  const server: Server = createServer((req, res) => {
    const send = (status: number, type: string, body: string): void => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(body);
    };
    let host: string | null = null;
    try {
      host = req.headers.host ? new URL(`http://${req.headers.host}`).hostname.toLowerCase() : null;
    } catch {
      host = null;
    }
    if (host === null || !(LOOPBACK_NAMES.has(host) || host === hostname.toLowerCase())) return send(403, 'text/plain', 'forbidden');

    const url = new URL(req.url ?? '/', `http://${hostname}`);
    const path = url.pathname === '/' ? '/sources/' : url.pathname;

    if (req.method === 'GET') {
      const r = routes.get(path, url.searchParams);
      return r ? send(r.status, r.type, r.body) : send(404, 'text/plain', 'not found');
    }
    if (req.method !== 'POST') return send(405, 'text/plain', 'method not allowed');

    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      return send(415, 'application/json', JSON.stringify({ ok: false, message: 'POST bodies must be application/json.' }));
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = null;
      }
      if (originHost === null || originHost !== req.headers.host) {
        return send(403, 'application/json', JSON.stringify({ ok: false, message: 'Cross-origin request refused.' }));
      }
    }
    void readBody(req).then((body) => {
      if (body === null) return send(400, 'application/json', JSON.stringify({ ok: false, message: 'Body must be a JSON object.' }));
      try {
        const r = routes.post(path, body);
        return r ? send(r.status, r.type, r.body) : send(404, 'application/json', JSON.stringify({ ok: false, message: 'not found' }));
      } catch (err) {
        return send(500, 'application/json', JSON.stringify({ ok: false, message: `Internal error: ${(err as Error).message}` }));
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 7786, hostname, () => {
      server.removeListener('error', reject);
      const address = server.address();
      resolve({
        port: typeof address === 'object' && address !== null ? address.port : (opts.port ?? 7786),
        hostname,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
