// ── The app's own web server ──────────────────────────────────────────────────
//
// Serves one page and a small API to this computer only. It can store keys and start work that
// costs money, so a web page from somewhere else must not be able to reach it:
//
//   - it listens on 127.0.0.1 and answers only when addressed as 127.0.0.1 or localhost, which
//     defeats a hostile name pointed at this machine;
//   - every change needs the `x-poptruth` header and, when the browser names an origin, this
//     one. A page elsewhere cannot send that header without permission it will not get.
//
// Responses never contain a key, only whether one is saved.

import { readFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { rosterSpecFor } from '../feed/roster.ts';
import { listRecords } from '../sources/records.ts';
import { parseDeclaredDomains } from '../verdict/allowlist.ts';
import { cleanKey, plausibleKey, readEnvFile, writeEnvFile, type AppKey } from './env-file.ts';
import { checkAnthropic, checkDeepgram, type KeyResult } from './keys.ts';
import { MediaShelf } from './media.ts';
import { RecordingError } from './recording.ts';
import { DOLLARS_PER_MINUTE, exportLog, SessionRunner } from './runner.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const PAGE_DIR = join(HERE, 'page');
const RUN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const PAGE_FILES: Record<string, [path: string, type: string]> = {
  '/': [join(PAGE_DIR, 'index.html'), 'text/html; charset=utf-8'],
  '/app.css': [join(PAGE_DIR, 'app.css'), 'text/css; charset=utf-8'],
  '/app.js': [join(PAGE_DIR, 'app.js'), 'text/javascript; charset=utf-8'],
  '/capture-worklet.js': [join(PAGE_DIR, 'capture-worklet.js'), 'text/javascript; charset=utf-8'],
  '/icon.svg': [join(REPO_ROOT, 'brand/icon.svg'), 'image/svg+xml'],
  '/logo.svg': [join(REPO_ROOT, 'brand/logo.svg'), 'image/svg+xml'],
};

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self' blob:; connect-src 'self'; frame-src http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** A message meant for the person, with the status that fits. */
class Refusal extends Error {
  readonly status: number;
  readonly extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export interface AppServerOptions {
  port: number;
  envPath?: string;
  sessionsDir?: string;
  runner?: SessionRunner;
  check?: { anthropic: typeof checkAnthropic; deepgram: typeof checkDeepgram };
}

export interface AppServer {
  port: number;
  runner: SessionRunner;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new Refusal(413, 'Too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Refusal) throw err;
  }
  throw new Refusal(400, 'That request could not be read.');
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export async function createAppServer(opts: AppServerOptions): Promise<AppServer> {
  const envPath = opts.envPath ?? join(REPO_ROOT, '.env');
  const sessionsDir = opts.sessionsDir ?? join(REPO_ROOT, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const shelf = new MediaShelf(join(sessionsDir, 'media'));
  const runner = opts.runner ?? new SessionRunner({ sessionsDir });
  const check = opts.check ?? { anthropic: checkAnthropic, deepgram: checkDeepgram };

  const keys = (): Record<string, boolean> => {
    const env = readEnvFile(envPath);
    const has = (n: AppKey): boolean => (env[n] ?? '') !== '';
    return { anthropic: has('ANTHROPIC_API_KEY'), deepgram: has('DEEPGRAM_API_KEY'), serper: has('SERPER_API_KEY'), google: has('GOOGLE_FACTCHECK_API_KEY') };
  };

  // Past sessions: read once per change of the folder, since each look opens every record.
  let past: { stamp: string; runs: Array<{ run: string; title: string; at: string }> } = { stamp: '', runs: [] };
  const pastRuns = (): typeof past.runs => {
    const stamp = `${readdirSync(sessionsDir).filter((n) => n.endsWith('.db')).join()}|${runner.busy}`;
    if (stamp !== past.stamp) {
      const current = runner.busy ? runner.state().run : null;
      past = {
        stamp,
        runs: listRecords(sessionsDir)
          .map((r) => ({ run: r.file.replace(/\.db$/, ''), title: r.sessions.at(-1)?.title ?? '', at: r.sessions.at(-1)?.started_at ?? '' }))
          .filter((r) => r.at !== '' && r.run !== current)
          .slice(0, 50),
      };
    }
    return past.runs;
  };

  async function saveKeys(req: IncomingMessage): Promise<unknown> {
    if (runner.busy) throw new Refusal(409, 'Keys can be changed when the session has finished.');
    const body = await readJson(req);
    const had = readEnvFile(envPath);
    const given = (name: string): string => cleanKey(text(body[name], 500));
    const changes: Partial<Record<AppKey, string>> = {};
    const results: Record<string, KeyResult> = {};
    const fields: Array<[string, AppKey]> = [['deepgram', 'DEEPGRAM_API_KEY'], ['serper', 'SERPER_API_KEY'], ['google', 'GOOGLE_FACTCHECK_API_KEY']];

    const anthropic = given('anthropic') || (given('workspace') !== '' ? (had['ANTHROPIC_API_KEY'] ?? '') : '');
    const jobs: Array<Promise<void>> = [];
    if (anthropic !== '') {
      // A new key belongs to a new workspace unless one is given: the old ID would break it.
      const workspace = given('workspace');
      if (!plausibleKey(anthropic) || (workspace !== '' && !plausibleKey(workspace))) {
        results['anthropic'] = { ok: false, message: 'That does not look like a key.' };
      } else {
        jobs.push(check.anthropic(anthropic, workspace).then((r) => {
          results['anthropic'] = r;
          if (r.ok) Object.assign(changes, { ANTHROPIC_API_KEY: anthropic, ANTHROPIC_WORKSPACE_ID: workspace });
        }));
      }
    }
    for (const [field, name] of fields) {
      const value = given(field);
      if (value === '') continue;
      if (!plausibleKey(value)) results[field] = { ok: false, message: 'That does not look like a key.' };
      else if (field === 'deepgram') {
        jobs.push(check.deepgram(value).then((r) => {
          results[field] = r;
          if (r.ok) changes[name] = value;
        }));
      } else {
        results[field] = { ok: true };
        changes[name] = value;
      }
    }
    await Promise.all(jobs);
    if (Object.keys(changes).length > 0) writeEnvFile(envPath, changes);
    return { results, keys: keys() };
  }

  async function start(req: IncomingMessage): Promise<unknown> {
    if (runner.busy) throw new Refusal(409, 'A session is already running.');
    const body = await readJson(req);
    const env = readEnvFile(envPath);
    if (!keys()['anthropic'] || !keys()['deepgram']) throw new Refusal(400, 'Add both keys first.', { needs_keys: true });
    const media = body['media'] === undefined ? null : shelf.get(text(body['media'], 40));
    if (body['media'] !== undefined && media === null) throw new Refusal(404, 'That recording is no longer here. Choose it again.');
    const limit = Number(body['spend_limit_usd']);
    if (!Number.isFinite(limit) || limit < 0.5 || limit > 500) throw new Refusal(400, 'The spend limit must be between $0.50 and $500.');
    const outlets = parseDeclaredDomains(text(body['local_outlets'], 2000).split(/[\s,]+/));
    // Subdomains match, so a bare "com" would trust the whole web.
    if (!outlets.every((d) => /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(d))) {
      throw new Refusal(400, 'Local news sites should look like example.com, separated by commas.');
    }
    // Claims are judged as of the day they were said, not the day the recording is played.
    const date = text(body['event_date'], 10);
    if (date !== '' && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || Date.parse(date) > Date.now() + 86_400_000)) {
      throw new Refusal(400, 'The date must be today or earlier.');
    }
    // The pipeline checks the Anthropic key itself. It cannot tell a bad Deepgram key from a bad line.
    const deepgram = await check.deepgram(env['DEEPGRAM_API_KEY']!);
    if (!deepgram.ok) throw new Refusal(400, deepgram.message, { needs_keys: true });
    if (runner.busy) throw new Refusal(409, 'A session is already running.');

    const participants = Array.isArray(body['participants']) ? body['participants'].slice(0, 12).map((p) => text(p, 80)) : [];
    await runner.start({
      title: text(body['title'], 120).replace(/^-+/, '') || (media ? media.name.replace(/\.[^.]+$/, '').replace(/^-+/, '') : '') || 'Debate',
      roster: rosterSpecFor({ participants, moderator: text(body['moderator'], 80) }),
      pcm: media ? shelf.pcmPath(media.id) : null,
      duration_s: media?.duration_s ?? null,
      media_url: media ? `/media/${media.id}` : null,
      spend_limit_usd: limit,
      approved_only: body['approved_only'] === true,
      event_date: date,
      local_outlets: outlets,
      env,
    });
    return { session: runner.state() };
  }

  async function serveLog(run: string, res: ServerResponse): Promise<void> {
    if (!RUN.test(run)) throw new Refusal(404, 'Not found.');
    const path = join(sessionsDir, `${run}.html`);
    if (!existsSync(path) && !exportLog(sessionsDir, run)) throw new Refusal(404, 'There is no log for that session.');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(await readFile(path));
  }

  async function handle(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!allowed.includes(req.headers.host ?? '')) throw new Refusal(403, 'This page only works on this computer.');
    const url = new URL(req.url ?? '/', `http://${allowed[0]}`);
    const path = url.pathname;
    const json = (value: unknown, status = 200): void =>
      void res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value));

    if (req.method === 'GET' || req.method === 'HEAD') {
      const page = PAGE_FILES[path];
      if (page) {
        const body = await readFile(page[0]).catch(() => null);
        if (body === null) throw new Refusal(404, 'Not found.');
        return void res
          .writeHead(200, { 'content-type': page[1], 'cache-control': 'no-store', 'content-security-policy': PAGE_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
          .end(req.method === 'HEAD' ? undefined : body);
      }
      if (path === '/api/ping') return json({ app: 'poptruth' });
      if (path === '/api/state') {
        return json({ session: runner.state(), keys: keys(), media: shelf.list(), runs: pastRuns(), dollars_per_minute: DOLLARS_PER_MINUTE });
      }
      if (path.startsWith('/media/')) return shelf.serve(path.slice('/media/'.length), req, res);
      if (path.startsWith('/runs/')) return serveLog(decodeURIComponent(path.slice('/runs/'.length)), res);
      throw new Refusal(404, 'Not found.');
    }

    const origin = req.headers.origin;
    if (req.headers['x-poptruth'] !== '1' || (origin !== undefined && !allowed.includes(origin.replace(/^http:\/\//, '')))) {
      throw new Refusal(403, 'Refused.');
    }
    const route = `${req.method} ${path}`;
    if (route === 'POST /api/audio') {
      const ok = runner.writeAudio(await readBody(req, 4 * 1024 * 1024));
      return void res.writeHead(ok ? 204 : 409).end();
    }
    if (route === 'POST /api/keys') return json(await saveKeys(req));
    if (route === 'POST /api/start') return json(await start(req));
    if (route === 'POST /api/stop') {
      runner.stop();
      return json({ session: runner.state() });
    }
    if (route === 'POST /api/media') return json({ item: await shelf.add(req, url.searchParams.get('name') ?? 'recording') });
    if (req.method === 'DELETE' && path.startsWith('/api/media/')) {
      const id = path.slice('/api/media/'.length);
      if (runner.busy && runner.state().media_url === `/media/${id}`) throw new Refusal(409, 'That recording is in use.');
      if (!shelf.remove(id)) throw new Refusal(404, 'That recording is no longer here.');
      return json({ media: shelf.list() });
    }
    throw new Refusal(404, 'Not found.');
  }

  let bound = opts.port;
  const server: Server = createServer((req, res) => {
    handle(req, res, bound).catch((err: unknown) => {
      if (res.headersSent) return void res.destroy();
      const known = err instanceof Refusal || err instanceof RecordingError;
      if (!known) console.error('[app]', err);
      const status = err instanceof Refusal ? err.status : known ? 422 : 500;
      const extra = err instanceof Refusal ? err.extra : {};
      res
        .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' })
        .end(JSON.stringify({ error: known ? (err as Error).message : 'Something went wrong. The terminal window has the details.', ...extra }));
    });
  });
  // An hour-long recording takes longer than Node's five-minute request limit on a slow disk.
  server.requestTimeout = 0;
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(opts.port, '127.0.0.1', () => done());
  });
  bound = (server.address() as { port: number }).port;

  return {
    port: bound,
    runner,
    close: async () => {
      await runner.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
