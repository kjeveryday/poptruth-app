// ── Operator control server ───────────────────────────────────────────────────
//
// The one page a solo streamer uses while live: what is on screen and in the pre-air
// hold, one-keystroke pulling, speaker fixes, pin, corrections, and the kill switches.
// State is pushed over Server-Sent Events; actions are small JSON POSTs.
//
// This is deliberately NOT part of producer/console.ts. That module states in its
// header that it has no HTTP transport, and it is right to: nothing on the live
// path may depend on a console being reachable (CLAUDE.md non-negotiable 2). This
// server is the composition root's own operator affordance — the pipeline runs
// correctly with it closed, unreachable, or never started. Nothing the live path
// imports imports this file (control-server.test.ts enforces that statically), and
// everything it subscribes to is a read-only listener that cannot throw back into
// the caller (control-state.ts).
//
// It is served on a DIFFERENT PORT from the overlay on purpose. The overlay port
// is what OBS points at, and a control page that could be captured into a
// broadcast is a hazard. Keep this one off the scene.
//
// Bound to 127.0.0.1, and it also refuses requests whose Host header is not a
// loopback name (DNS rebinding) and POSTs that are not same-origin JSON (a web page in
// the streamer's own browser could otherwise fire "kill all" at localhost).
//
// Restart is a process restart, not an in-process one. A session owns its bus,
// and the composer and overlay server are each bound to one bus for the life of
// that session (SessionBus's header: a re-run gets its own bus and there is no
// code path from it to the live one — structural, not a toggle). Rebuilding that
// graph in place would mean tearing down and re-establishing every subscription
// while the old ones are still delivering. Exiting with a known code and letting
// a supervisor relaunch is smaller, and the overlay already reconnects on its own
// backoff loop, so the visible result is the same.

import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { SessionBus } from '../core/bus.ts';
import type { OperatorConsole } from './console.ts';
import {
  createControlActions,
  type ActionResult,
  type ControlActions,
  type SourcePolicy,
} from './control-actions.ts';
import {
  createControlState,
  type ControlBus,
  type ControlState,
  type OverlayView,
  type SpeakerView,
  type TokenMeter,
} from './control-state.ts';
import type { SceneControl } from './scene.ts';
import type { SourcesRoutes } from '../sources/routes.ts';
import type { PolicyEngine } from './types.ts';

/** Exit code meaning "restart me". `scripts/live.sh` watches for it. */
export const RESTART_EXIT_CODE = 75;

/** Coalesces a burst of bus events into one push. */
const PUSH_DEBOUNCE_MS = 40;
/** A client that stops reading is dropped rather than buffered without bound. */
const MAX_CLIENT_BACKLOG_BYTES = 1_000_000;
const MAX_BODY_BYTES = 32_768;

export interface ControlServerOptions {
  bus: ControlBus & Pick<SessionBus, 'emit'>;
  policy: PolicyEngine;
  console: OperatorConsole;
  overlay: OverlayView;
  speakers: SpeakerView;
  /** The verdict track's blocklist, applied to sources typed into a correction. */
  sourcePolicy?: SourcePolicy;
  /** Token spend against `--max-tokens`, for the health strip. Omit when there is no meter. */
  tokens?: () => TokenMeter | null;
  /**
   * Clears the stale-speaker-labels alert without changing a binding (main.ts's
   * acknowledgeDiarization). Returns false when no alert was open.
   */
  confirmSpeakerLabels?: () => boolean;
  /** Scene control (producer/scene.ts); without it the scene buttons are refused. */
  scene?: SceneControl;
  /**
   * The Sources page (sources/routes.ts), served at /sources/ with its API under /api/sources/.
   * Includes the live "block this domain now" (POST /api/sources/block). Absent: not served.
   */
  sources?: SourcesRoutes;
  /** Domains blocked live this session, for the operator page's list. */
  liveBlocks?: () => readonly { domain: string; note: string | null; media_ts: number }[];
  /** Called when the operator asks for a restart. Should shut down, then exit. */
  onRestart: () => void;
  port?: number;
  hostname?: string;
  overlayUrl: string;
  /**
   * How often a connected page is re-sent the state, which is what keeps hold
   * countdowns and card expiry honest between events. 0 turns the timer off (tests).
   */
  tickMs?: number;
  now?: () => number;
}

export interface ControlServer {
  readonly port: number;
  readonly hostname: string;
  readonly state: ControlState;
  readonly actions: ControlActions;
  close(): Promise<void>;
}

// ── Page assets ───────────────────────────────────────────────────────────────
//
// Plain files, read once. A missing one fails construction loudly: serving a blank
// operator page mid-broadcast would be worse than refusing to start.

const PAGE_DIR = new URL('./control-page/', import.meta.url);
const ASSETS: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/control.css': { file: 'control.css', type: 'text/css; charset=utf-8' },
  '/control.js': { file: 'control.js', type: 'text/javascript; charset=utf-8' },
};

function loadAssets(): Map<string, { body: string; type: string }> {
  const out = new Map<string, { body: string; type: string }>();
  for (const [path, { file, type }] of Object.entries(ASSETS)) {
    out.set(path, { body: readFileSync(new URL(file, PAGE_DIR), 'utf8'), type });
  }
  return out;
}

// ── Request hygiene ───────────────────────────────────────────────────────────

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function readJson(req: IncomingMessage): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve({ ok: false });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({ ok: true, value: {} });
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return resolve({ ok: false });
        }
        resolve({ ok: true, value: parsed as Record<string, unknown> });
      } catch {
        resolve({ ok: false });
      }
    });
    req.on('error', () => resolve({ ok: false }));
  });
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function int(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

// ── Server ────────────────────────────────────────────────────────────────────

export function createControlServer(opts: ControlServerOptions): Promise<ControlServer> {
  const hostname = opts.hostname ?? '127.0.0.1';
  const port = opts.port ?? 7782;
  const tickMs = opts.tickMs ?? 500;
  const assets = loadAssets();

  const state = createControlState({
    bus: opts.bus,
    policy: opts.policy,
    overlay: opts.overlay,
    speakers: opts.speakers,
    killedTracks: () => opts.console.snapshot().killed_tracks,
    ...(opts.tokens ? { tokens: opts.tokens } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const actions = createControlActions({
    console: opts.console,
    overlay: opts.overlay,
    speakers: opts.speakers,
    state,
    bus: opts.bus,
    ...(opts.sourcePolicy ? { sourcePolicy: opts.sourcePolicy } : {}),
    ...(opts.confirmSpeakerLabels ? { confirmSpeakerLabels: opts.confirmSpeakerLabels } : {}),
    ...(opts.scene ? { scene: opts.scene } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  // ── Push channel ──────────────────────────────────────────────────────────

  const clients = new Set<ServerResponse>();
  let pushTimer: NodeJS.Timeout | null = null;
  let tickTimer: NodeJS.Timeout | null = null;

  function view(): string {
    return JSON.stringify({
      ...state.snapshot(),
      overlay_url: opts.overlayUrl,
      undo: actions.undoInfo(),
      sources_page: opts.sources !== undefined,
      live_blocks: opts.liveBlocks?.() ?? [],
    });
  }

  function send(res: ServerResponse, payload: string): void {
    if (res.writableLength > MAX_CLIENT_BACKLOG_BYTES) {
      res.destroy();
      return;
    }
    res.write(`event: state\ndata: ${payload}\n\n`);
  }

  function pushNow(): void {
    pushTimer = null;
    if (clients.size === 0) return;
    let payload: string;
    try {
      payload = view();
    } catch (error) {
      console.warn(`[control] could not build state: ${String(error)}`);
      return;
    }
    for (const res of [...clients]) send(res, payload);
  }

  function schedulePush(): void {
    if (clients.size === 0 || pushTimer !== null) return;
    pushTimer = setTimeout(pushNow, PUSH_DEBOUNCE_MS);
    pushTimer.unref();
  }

  const offChange = state.onChange(schedulePush);

  function startTick(): void {
    if (tickMs <= 0 || tickTimer !== null) return;
    tickTimer = setInterval(pushNow, tickMs);
    tickTimer.unref();
  }

  function stopTickIfIdle(): void {
    if (clients.size > 0 || tickTimer === null) return;
    clearInterval(tickTimer);
    tickTimer = null;
  }

  function openStream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');
    clients.add(res);
    startTick();
    send(res, view());
    const drop = (): void => {
      clients.delete(res);
      stopTickIfIdle();
    };
    req.on('close', drop);
    res.on('close', drop);
    res.on('error', drop);
  }

  // ── Routing ───────────────────────────────────────────────────────────────

  function json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function reply(res: ServerResponse, result: ActionResult): void {
    json(res, result.status, { ok: result.ok, message: result.message });
    schedulePush();
  }

  function bad(res: ServerResponse, message: string): void {
    json(res, 400, { ok: false, message });
  }

  async function handlePost(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const type = req.headers['content-type'] ?? '';
    if (!type.toLowerCase().startsWith('application/json')) {
      return json(res, 415, { ok: false, message: 'POST bodies must be application/json.' });
    }
    // A page in another origin cannot read this server, but it can still fire a POST at
    // it. Same-origin only.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host; // "null" (sandboxed frames) throws, and is refused
      } catch {
        // falls through to the refusal below
      }
      if (originHost === null || originHost !== req.headers.host) {
        return json(res, 403, { ok: false, message: 'Cross-origin request refused.' });
      }
    }

    const body = await readJson(req);
    if (!body.ok) return bad(res, 'Body must be a JSON object.');
    const b = body.value;

    if (opts.sources && path.startsWith('/api/sources/')) {
      const r = opts.sources.post(path, b);
      if (r !== null) {
        res.writeHead(r.status, { 'content-type': r.type, 'cache-control': 'no-store' });
        res.end(r.body);
        schedulePush();
        return;
      }
    }

    switch (path) {
      case '/api/reset':
        json(res, 200, { ok: true, message: 'Restarting…' });
        // After the response has flushed, so the page sees the reply.
        setTimeout(() => opts.onRestart(), 50);
        return;

      case '/api/veto': {
        const id = str(b.id);
        if (id === null) return bad(res, 'id is required.');
        return reply(res, actions.veto(id, str(b.reason)));
      }
      case '/api/reason': {
        const id = str(b.id);
        const reason = str(b.reason);
        if (id === null || reason === null) return bad(res, 'id and reason are required.');
        return reply(res, actions.setReason(id, reason));
      }
      case '/api/pull-newest':
        return reply(res, actions.pullNewest());
      case '/api/pull-all':
        return reply(res, actions.pullAll());

      case '/api/pin': {
        const id = str(b.id);
        if (id === null) return bad(res, 'id is required.');
        return reply(res, actions.pin(id));
      }
      case '/api/unpin': {
        const id = str(b.id);
        if (id === null) return bad(res, 'id is required.');
        return reply(res, actions.unpin(id));
      }
      case '/api/pin-newest':
        return reply(res, actions.pinNewest());

      case '/api/correct': {
        const target = str(b.target_id);
        const to = str(b.to_verdict);
        const explanation = str(b.explanation);
        const sources = Array.isArray(b.sources) ? b.sources.filter((s): s is string => typeof s === 'string') : null;
        if (target === null || to === null || explanation === null || sources === null) {
          return bad(res, 'target_id, to_verdict, explanation and sources are required.');
        }
        return reply(res, actions.correct({ target_id: target, to_verdict: to, explanation, sources }));
      }

      case '/api/kill': {
        const track = str(b.track);
        if (track === null) return bad(res, 'track is required.');
        return reply(res, actions.killTrack(track));
      }
      case '/api/revive': {
        const track = str(b.track);
        if (track === null) return bad(res, 'track is required.');
        return reply(res, actions.reviveTrack(track));
      }
      case '/api/kill-all':
        return reply(res, actions.killAll());
      case '/api/revive-all':
        return reply(res, actions.reviveAll());
      case '/api/undo':
        return reply(res, actions.undo());

      case '/api/speaker/reassign': {
        const voice = int(b.diarization_id);
        const roster = b.roster_id === null ? null : str(b.roster_id);
        if (voice === null || (roster === null && b.roster_id !== null)) {
          return bad(res, 'diarization_id (integer) and roster_id (string or null) are required.');
        }
        if (b.scope !== undefined && b.scope !== 'stretch' && b.scope !== 'now') {
          return bad(res, 'scope, when given, is "stretch" or "now".');
        }
        return reply(res, actions.reassignSpeaker(voice, roster, b.scope));
      }
      case '/api/scene': {
        const scene = str(b.scene);
        if (scene === null) return bad(res, 'scene is required.');
        return reply(res, actions.setScene(scene));
      }
      case '/api/speaker/suggestion/accept':
      case '/api/speaker/suggestion/dismiss': {
        const id = str(b.id);
        if (id === null) return bad(res, 'id is required.');
        return reply(
          res,
          path === '/api/speaker/suggestion/accept'
            ? actions.acceptSpeakerSuggestion(id)
            : actions.dismissSpeakerSuggestion(id),
        );
      }
      case '/api/speaker/confirm':
        return reply(res, actions.confirmSpeakerLabels());
      case '/api/speaker/swap': {
        const a = int(b.a);
        const c = int(b.b);
        if (a === null || c === null) return bad(res, 'a and b (integers) are required.');
        return reply(res, actions.swapSpeakers(a, c));
      }

      default:
        return json(res, 404, { ok: false, message: 'not found' });
    }
  }

  const server: Server = createServer((req, res) => {
    // DNS-rebinding guard: the Host header must name a loopback address.
    const host = hostnameOf(req.headers.host);
    if (host === null || !(LOOPBACK_NAMES.has(host) || host === hostname.toLowerCase())) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden');
      return;
    }

    const url = new URL(req.url ?? '/', `http://${hostname}`);
    const path = url.pathname;

    if (req.method === 'GET') {
      const asset = assets.get(path);
      if (asset) {
        res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
        res.end(asset.body);
        return;
      }
      if (path === '/api/state') return json(res, 200, JSON.parse(view()));
      if (path === '/api/events') return openStream(req, res);
      const page = opts.sources?.get(path, url.searchParams) ?? null;
      if (page !== null) {
        res.writeHead(page.status, { 'content-type': page.type, 'cache-control': 'no-store' });
        res.end(page.body);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }

    if (req.method === 'POST') {
      handlePost(path, req, res).catch((error: unknown) => {
        console.warn(`[control] ${path} failed: ${String(error)}`);
        if (!res.headersSent) json(res, 500, { ok: false, message: 'Internal error.' });
      });
      return;
    }

    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('method not allowed');
  });

  return new Promise<ControlServer>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => {
      server.removeListener('error', reject);
      const address = server.address();
      const boundPort = typeof address === 'object' && address !== null ? address.port : port;
      resolve({
        port: boundPort,
        hostname,
        state,
        actions,
        close: () =>
          new Promise<void>((done) => {
            offChange();
            state.dispose();
            if (pushTimer) clearTimeout(pushTimer);
            if (tickTimer) clearInterval(tickTimer);
            for (const res of clients) res.end();
            clients.clear();
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
