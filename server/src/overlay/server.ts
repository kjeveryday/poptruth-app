// ── Overlay transport — a minimal RFC 6455 WebSocket server over node:http ────
//
// prds/broadcast-overlay.md §6, §8. Pushes `ServerMessage`s (overlay/composer.ts)
// to every connected browser source and serves the static page from
// `public/overlay/` (owned by a different agent).
//
// ── Transport choice: hand-rolled WebSocket, not SSE ──────────────────────────
//
// Node has no built-in WebSocket *server* — only a client `WebSocket` global
// (confirmed: there is no `node:http` upgrade helper and no `WebSocketServer`
// anywhere in `node:*`). The brief allows either a minimal RFC 6455 frame
// implementation or Server-Sent Events, "if you judge that simpler and
// sufficient." SSE genuinely would have been simpler and protocol-wise
// sufficient (the overlay only needs server→client push) — but
// `public/overlay/overlay.js`, built concurrently by another agent against the
// same wire protocol (`types.ts`), already hard-codes `new WebSocket(wsUrl())`
// against `wss?://<host>/overlay/ws`, with its own reconnect/backoff loop
// (`connect()`/`scheduleReconnect()`) and a `message` handler that calls
// `JSON.parse(ev.data)` directly — not an SSE `EventSource`. Shipping an SSE
// server would produce two components that individually satisfy their own
// spec reading but cannot talk to each other. This file matches what the page
// actually connects to instead.
//
// The handshake and framing below implement only what this protocol needs:
// - Handshake: verify the `Upgrade: websocket` request, compute
//   `Sec-WebSocket-Accept` (SHA-1 of the key + the RFC 6455 GUID, base64),
//   write the 101 response by hand.
// - Outgoing frames: text only, unmasked (server→client frames are never
//   masked — RFC 6455 §5.1), FIN bit always set (no fragmentation — every
//   `ServerMessage` is one JSON object, always small).
// - Incoming frames: enough to stay a well-behaved peer — unmask and buffer
//   possibly-fragmented reads, answer `ping` with `pong`, answer `close` with
//   `close` and end the socket. The page never sends application data (§8:
//   "no pointer, no keyboard" — there is nothing for it to send), so incoming
//   text/binary frames are read and discarded, not routed anywhere.
//
// No third-party dependency — `node:crypto`'s SHA-1 and the fixed GUID are
// all the handshake needs; everything past that is Buffer arithmetic.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { ServerMessage } from './types.ts';
import type { OverlayReconcileState } from './composer.ts';
import type { AirTimingStats } from './air-timing.ts';
import type { MarkService } from '../marks/mark-service.ts';

// ── Composer seam ─────────────────────────────────────────────────────────────
//
// Structural, not the concrete `OverlayComposer` return type — same convention
// used throughout this codebase (record/ingest.ts's `BusLike`, this module's own
// `composer.ts`). A test double needs only these two methods.

export interface ServerComposerSource {
  onMessage(fn: (msg: ServerMessage) => void): () => void;
  getReconcileState(): OverlayReconcileState;
  /** Air-timing counters, served at `/air-timing` so the operator can see whether the
   *  delay is long enough (`cards_late` climbing = it is not). Optional: a double that
   *  never delays omits it. */
  airTimingStats?(): AirTimingStats;
}

export interface OverlayServerOptions {
  /** Directory to serve the overlay page from (`public/overlay/`). Serving
   *  proceeds even if this does not exist yet or is empty — every request
   *  simply 404s until the page lands. */
  publicDir: string;
  /** 0 lets the OS assign a free port — the default, and what tests use. */
  port?: number;
  hostname?: string;
  /** Matches `public/overlay/overlay.js`'s `wsUrl()` default
   *  (`${proto}//${host}/overlay/ws`), overridable per deployment. */
  wsPath?: string;
  onDefect?: (detail: string) => void;
  /** Publisher marks (source favicons), served at `/marks/<host>`. Omitted, that path 404s
   *  and every page keeps its monogram. */
  marks?: MarkService;
}

export interface OverlayServer {
  readonly server: Server;
  readonly port: number;
  readonly hostname: string;
  clientCount(): number;
  close(): Promise<void>;
}

// ── Static file serving ────────────────────────────────────────────────────

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function mimeFor(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/** Resolves a URL path against `publicDir`, refusing anything that would
 *  escape it (`..`, absolute overrides, etc). Returns null rather than
 *  throwing — the caller turns that into a 403/404, never a crash. */
function safeResolve(publicDir: string, urlPath: string): string | null {
  const decoded = decodeURIComponent(urlPath.split('?')[0] ?? '/');
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const target = resolve(publicDir, relative);
  const base = resolve(publicDir);
  if (target !== base && !target.startsWith(base + sep)) return null;
  return target;
}

async function serveStatic(publicDir: string, urlPath: string, res: ServerResponse): Promise<void> {
  const target = safeResolve(publicDir, urlPath);
  if (target === null) {
    res.writeHead(403).end();
    return;
  }
  try {
    const info = await stat(target);
    const filePath = info.isDirectory() ? join(target, 'index.html') : target;
    const body = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': mimeFor(filePath), 'Content-Length': body.length });
    res.end(body);
  } catch {
    // Missing publicDir, missing file, or a plain read error — all the same
    // to a caller: nothing there yet. Never surfaces as a 500.
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
  }
}

// ── RFC 6455 handshake ───────────────────────────────────────────────────────

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKeyFor(clientKey: string): string {
  return createHash('sha1').update(clientKey + WEBSOCKET_GUID, 'utf8').digest('base64');
}

function isWebSocketUpgrade(req: IncomingMessage): boolean {
  const upgrade = req.headers.upgrade;
  const connection = req.headers.connection;
  return (
    typeof upgrade === 'string' &&
    upgrade.toLowerCase() === 'websocket' &&
    typeof connection === 'string' &&
    connection.toLowerCase().split(',').some((tok) => tok.trim() === 'upgrade')
  );
}

// ── RFC 6455 framing ──────────────────────────────────────────────────────────
//
// Opcodes this file cares about. Reserved/continuation/binary frames from the
// client are accepted at the parser level (so a malformed peer can't wedge the
// buffer) but otherwise ignored — see the header note on why that's enough.

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

/** Server→client frame: text, unmasked, unfragmented (RFC 6455 §5.1-5.2). Every
 *  `ServerMessage` is one small JSON object, so a single frame always suffices. */
function encodeTextFrame(payload: string): Buffer {
  const body = Buffer.from(payload, 'utf8');
  const len = body.length;

  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | OPCODE_TEXT, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | OPCODE_TEXT;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | OPCODE_TEXT;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}

function encodeCloseFrame(code = 1000): Buffer {
  const body = Buffer.alloc(2);
  body.writeUInt16BE(code, 0);
  return Buffer.concat([Buffer.from([0x80 | OPCODE_CLOSE, body.length]), body]);
}

function encodeControlFrame(opcode: number, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
}

interface ParsedFrame {
  fin: boolean;
  opcode: number;
  payload: Uint8Array;
}

/**
 * Incremental client→server frame reader. Client frames are always masked
 * (RFC 6455 §5.3) — a peer that sends an unmasked frame is a protocol
 * violation this parser simply ignores rather than tearing down the
 * connection over, since the only consequence on this push-only protocol is
 * a discarded frame, not a corrupted one.
 */
class FrameReader {
  #buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): ParsedFrame[] {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const frames: ParsedFrame[] = [];
    for (;;) {
      const frame = this.#tryParseOne();
      if (frame === null) break;
      frames.push(frame);
    }
    return frames;
  }

  #tryParseOne(): ParsedFrame | null {
    const buf = this.#buffer;
    if (buf.length < 2) return null;

    const byte0 = buf[0]!;
    const byte1 = buf[1]!;
    const fin = (byte0 & 0x80) !== 0;
    const opcode = byte0 & 0x0f;
    const masked = (byte1 & 0x80) !== 0;
    let payloadLen = byte1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (buf.length < offset + 2) return null;
      payloadLen = buf.readUInt16BE(offset);
      offset += 2;
    } else if (payloadLen === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      payloadLen = Number(big);
      offset += 8;
    }

    let maskKey: Buffer | null = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }

    if (buf.length < offset + payloadLen) return null; // incomplete — wait for more

    let payload = buf.subarray(offset, offset + payloadLen);
    if (maskKey) {
      const unmasked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) {
        unmasked[i] = payload[i]! ^ maskKey[i % 4]!;
      }
      payload = unmasked;
    }

    this.#buffer = buf.subarray(offset + payloadLen);
    return { fin, opcode, payload };
  }
}

// ── Connected socket ──────────────────────────────────────────────────────────

class WsConnection {
  readonly #socket: Socket;
  readonly #reader = new FrameReader();
  #closed = false;

  constructor(socket: Socket, onClose: () => void, onDefect: (detail: string) => void) {
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => {
      let frames: ParsedFrame[];
      try {
        frames = this.#reader.push(chunk);
      } catch (error) {
        onDefect(`[overlay/server] frame parse error: ${String(error)}`);
        this.terminate();
        return;
      }
      for (const frame of frames) this.#handleFrame(frame);
    });
    const cleanup = (): void => {
      if (this.#closed) return;
      this.#closed = true;
      onClose();
    };
    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', (error) => {
      onDefect(`[overlay/server] client socket error: ${String(error)}`);
      cleanup();
    });
  }

  #handleFrame(frame: ParsedFrame): void {
    switch (frame.opcode) {
      case OPCODE_CLOSE:
        this.#write(encodeCloseFrame());
        this.#socket.end();
        break;
      case OPCODE_PING:
        this.#write(encodeControlFrame(OPCODE_PONG, frame.payload));
        break;
      case OPCODE_PONG:
      case OPCODE_TEXT:
      case OPCODE_BINARY:
      case OPCODE_CONTINUATION:
        // §8: the page has no input surface — nothing it could legitimately
        // send is ever acted on. Read and discard rather than route anywhere.
        break;
      default:
        // Unknown/reserved opcode — ignored, never a reason to drop the
        // connection (this protocol is push-only; a mystery frame from the
        // peer changes nothing about what we push next).
        break;
    }
  }

  #write(buf: Buffer): void {
    if (this.#closed) return;
    try {
      this.#socket.write(buf);
    } catch {
      // §5 edge case: a write to an already-dead socket must never surface
      // as a visible error — this is the server-side no-op half of that.
      this.#closed = true;
    }
  }

  send(msg: ServerMessage): void {
    this.#write(encodeTextFrame(JSON.stringify(msg)));
  }

  terminate(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#socket.destroy();
    } catch {
      // Already gone.
    }
  }
}

// ── Server ────────────────────────────────────────────────────────────────────

export async function createOverlayServer(
  composer: ServerComposerSource,
  options: OverlayServerOptions,
): Promise<OverlayServer> {
  const wsPath = options.wsPath ?? '/overlay/ws';
  const onDefect = options.onDefect ?? (() => {});
  const publicDir = options.publicDir;

  const clients = new Set<WsConnection>();

  function broadcast(msg: ServerMessage): void {
    for (const client of clients) client.send(msg);
  }

  const unsubscribe = composer.onMessage(broadcast);

  /**
   * §6 rule 2 / acceptance 9: every new connection — first load or a
   * reconnect after a drop — gets exactly this sequence and nothing else. No
   * historical cards ("a card from 90 seconds ago has no place on screen
   * now"): only what `getReconcileState()` says is still legitimately
   * active. `hello` first (session identity + layout), then the per-region `limits`,
   * the `scene` when a slate is up, then scoreboard and poll snapshots, then a `kill` replay for any region still blocked, then
   * the currently active cards themselves.
   */
  function sendReconcile(client: WsConnection): void {
    const state = composer.getReconcileState();
    client.send({ type: 'hello', layout: state.layout, session_id: state.session_id });
    if (state.limits) client.send({ type: 'limits', ...state.limits });
    if (state.scene !== undefined && state.scene !== 'live') {
      client.send({
        type: 'scene',
        scene: state.scene,
        previous: null,
        ...(state.scene === 'recap' && state.recap ? { recap: state.recap } : {}),
      });
    }
    if (state.scoreboard !== null) {
      client.send({ type: 'scoreboard', tallies: state.scoreboard });
    }
    client.send({ type: 'poll', state: state.poll });
    for (const region of state.killed_regions) {
      client.send({ type: 'kill', region });
    }
    for (const card of state.cards) {
      client.send({ type: 'card', card });
    }
  }

  function handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    if (!isWebSocketUpgrade(req) || (req.url ?? '').split('?')[0] !== wsPath) {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }

    socket.on('error', (error) => onDefect(`[overlay/server] pre-handshake socket error: ${String(error)}`));

    const accept = acceptKeyFor(key);
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');
    socket.write(responseHeaders);

    const client = new WsConnection(
      socket,
      () => clients.delete(client),
      onDefect,
    );
    clients.add(client);
    sendReconcile(client);

    if (head.length > 0) {
      // Bytes that arrived attached to the upgrade request itself (rare, but
      // the HTTP parser hands them over rather than dropping them) — feed
      // them through the same path as anything read after the switch.
      socket.emit('data', head);
    }
  }

  const server = createServer((req, res) => {
    try {
      const pathname = (req.url ?? '/').split('?')[0] ?? '/';
      if (pathname === '/air-timing' && composer.airTimingStats) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(composer.airTimingStats()));
        return;
      }
      if (options.marks && pathname.startsWith('/marks/')) {
        void options.marks.handle(req, res, pathname, '/marks/').catch((error: unknown) => {
          onDefect(`[overlay/server] marks handler threw: ${String(error)}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        return;
      }
      void serveStatic(publicDir, pathname, res);
    } catch (error) {
      onDefect(`[overlay/server] request handler threw: ${String(error)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      handleUpgrade(req, socket as Socket, head);
    } catch (error) {
      onDefect(`[overlay/server] upgrade handler threw: ${String(error)}`);
      try {
        (socket as Socket).destroy();
      } catch {
        // Already gone.
      }
    }
  });

  server.on('error', (error) => onDefect(`[overlay/server] server error: ${String(error)}`));

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(options.port ?? 0, options.hostname ?? '127.0.0.1', () => resolveListen());
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : (options.port ?? 0);
  const hostname = options.hostname ?? '127.0.0.1';

  return {
    server,
    port,
    hostname,
    clientCount() {
      return clients.size;
    },
    async close() {
      unsubscribe();
      for (const client of clients) client.terminate();
      clients.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

// ── Non-goals ─────────────────────────────────────────────────────────────────
//
// No message decoding from the client beyond keeping the socket well-behaved
// (ping/pong/close) — the protocol is one-directional, and nothing in
// `ServerMessage` needs an acknowledgement. No auth, no TLS termination (an
// OBS Browser Source and a local preview browser are the only clients; a
// reverse proxy in front of this is a deployment concern, not this file's). No
// permessage-deflate or other WebSocket extensions — every payload here is
// small JSON, not worth the negotiation complexity. No server-side
// reconnect/retry loop: this module never dials *out* to anything, it only
// accepts inbound connections, so there is no outbound retry for which
// `feed/ingest/backoff.ts`'s `Backoff` would apply. The client-side reconnect
// backoff is `public/overlay/overlay.js`'s own `connect()`/`scheduleReconnect()`.
