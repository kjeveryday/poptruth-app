// ── Overlay transport tests ──────────────────────────────────────────────────
//
// Exercises the real hand-rolled WebSocket server against Node's built-in
// `WebSocket` client (global since Node 22, confirmed present) — the same
// client surface a browser's `new WebSocket(...)` presents, so a passing test
// here is real interoperability, not a mock of the protocol.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createOverlayServer, type OverlayServer, type ServerComposerSource } from './server.ts';
import type { OverlayReconcileState } from './composer.ts';
import type { ServerMessage } from './types.ts';

// ── Test doubles ─────────────────────────────────────────────────────────────

/** A composer double whose reconcile state is set directly by the test —
 *  decoupled from its live `emit()` broadcast stream, exactly so a test can
 *  prove reconnection reflects *current* state rather than a replay of
 *  everything ever broadcast (§6 rule 2). */
class FakeComposer implements ServerComposerSource {
  #listeners = new Set<(msg: ServerMessage) => void>();
  state: OverlayReconcileState = {
    session_id: 'ses_TEST',
    layout: 'solo',
    cards: [],
    killed_regions: [],
    scoreboard: null,
    poll: { phase: 'cleared' },
  };

  onMessage(fn: (msg: ServerMessage) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  getReconcileState(): OverlayReconcileState {
    return this.state;
  }

  emit(msg: ServerMessage): void {
    for (const fn of [...this.#listeners]) fn(msg);
  }
}

/** Thin wrapper around the real global `WebSocket` client with an
 *  event-driven (no polling) way to await the Nth message. */
class TestClient {
  readonly socket: WebSocket;
  readonly messages: ServerMessage[] = [];
  #waiters: { count: number; resolve: () => void }[] = [];

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.addEventListener('message', (ev) => {
      this.messages.push(JSON.parse(ev.data as string) as ServerMessage);
      this.#waiters = this.#waiters.filter((w) => {
        if (this.messages.length >= w.count) {
          w.resolve();
          return false;
        }
        return true;
      });
    });
  }

  waitOpen(): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      if (this.socket.readyState === this.socket.OPEN) {
        resolvePromise();
        return;
      }
      this.socket.addEventListener('open', () => resolvePromise(), { once: true });
      this.socket.addEventListener('error', () => reject(new Error('socket error before open')), { once: true });
    });
  }

  waitForCount(count: number, timeoutMs = 2000): Promise<void> {
    if (this.messages.length >= count) return Promise.resolve();
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${count} messages, have ${this.messages.length}`)),
        timeoutMs,
      );
      this.#waiters.push({
        count,
        resolve: () => {
          clearTimeout(timer);
          resolvePromise();
        },
      });
    });
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
  }
}

async function startServer(
  composer: FakeComposer,
  publicDir: string,
  onDefect?: (d: string) => void,
): Promise<OverlayServer> {
  return createOverlayServer(composer, {
    publicDir,
    port: 0,
    hostname: '127.0.0.1',
    ...(onDefect ? { onDefect } : {}),
  });
}

function wsUrl(server: OverlayServer, path = '/overlay/ws'): string {
  return `ws://${server.hostname}:${server.port}${path}`;
}

function httpUrl(server: OverlayServer, path = '/'): string {
  return `http://${server.hostname}:${server.port}${path}`;
}

// ── Static file serving ────────────────────────────────────────────────────

describe('static file serving', () => {
  test('serves index.html at "/" and a nested asset by content type, 404s cleanly, blocks traversal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
    await writeFile(join(dir, 'index.html'), '<!doctype html><title>overlay</title>');
    await writeFile(join(dir, 'overlay.css'), 'body { color: red }');

    const composer = new FakeComposer();
    const server = await startServer(composer, dir);
    try {
      const root = await fetch(httpUrl(server, '/'));
      assert.equal(root.status, 200);
      assert.match(root.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await root.text(), /overlay/);

      const css = await fetch(httpUrl(server, '/overlay.css'));
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type') ?? '', /text\/css/);

      const missing = await fetch(httpUrl(server, '/does-not-exist.js'));
      assert.equal(missing.status, 404);

      const traversal = await fetch(httpUrl(server, '/../../../../../../etc/passwd'));
      assert.ok(traversal.status === 403 || traversal.status === 404, 'traversal is refused, not served');
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('serves even when publicDir does not exist yet — 404, never a crash', async () => {
    const composer = new FakeComposer();
    const server = await startServer(composer, join(tmpdir(), 'overlay-test-missing-' + Date.now()));
    try {
      const res = await fetch(httpUrl(server, '/'));
      assert.equal(res.status, 404);
    } finally {
      await server.close();
    }
  });
});

// ── WebSocket handshake + reconciliation ─────────────────────────────────────

describe('connect / reconcile', () => {
  test('a new connection gets hello, scoreboard (if present), poll, kill replays, then current cards — nothing else', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
    const composer = new FakeComposer();
    composer.state = {
      session_id: 'ses_RECONCILE',
      layout: 'companion',
      cards: [
        {
          kind: 'context',
          id: 'ctx_1',
          marked: false,
          media_ts: 12,
          payload: {
            kind: 'topic_context',
            subject_roster_id: null,
            topic: 't',
            headline: 'h',
            detail: 'd',
            source: { url: 'https://example.com', publisher: 'Example' },
            confidence: 0.9,
            relevance: 0.9,
          },
        },
      ],
      killed_regions: ['rhetoric'],
      scoreboard: [{ roster_id: 'spk_A', label: 'A', off_roster: false, counts: { TRUE: 1 } as never, total: 1 }],
      poll: { phase: 'cleared' },
    };
    const server = await startServer(composer, dir);
    const client = new TestClient(wsUrl(server));
    try {
      await client.waitOpen();
      await client.waitForCount(4); // hello, scoreboard, poll, kill(rhetoric), card — waited for 4, one more coming
      await client.waitForCount(5);

      assert.equal(client.messages[0]?.type, 'hello');
      if (client.messages[0]?.type === 'hello') {
        assert.equal(client.messages[0].session_id, 'ses_RECONCILE');
        assert.equal(client.messages[0].layout, 'companion');
      }
      assert.equal(client.messages[1]?.type, 'scoreboard');
      assert.equal(client.messages[2]?.type, 'poll');
      assert.equal(client.messages[3]?.type, 'kill');
      if (client.messages[3]?.type === 'kill') assert.equal(client.messages[3].region, 'rhetoric');
      assert.equal(client.messages[4]?.type, 'card');
      if (client.messages[4]?.type === 'card') assert.equal(client.messages[4].card.id, 'ctx_1');
      assert.equal(client.messages.length, 5, 'exactly the reconcile sequence, nothing more yet');
    } finally {
      client.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('reconnect reflects current state, not a replay of everything ever broadcast (§6 rule 2)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
    const composer = new FakeComposer();
    const server = await startServer(composer, dir);

    function contextCard(id: string, headline: string): Extract<import('./types.ts').OverlayCard, { kind: 'context' }> {
      return {
        kind: 'context',
        id,
        marked: false,
        media_ts: 1,
        payload: {
          kind: 'topic_context',
          subject_roster_id: null,
          topic: 't',
          headline,
          detail: 'd',
          source: { url: 'https://example.com', publisher: 'Example' },
          confidence: 0.9,
          relevance: 0.9,
        },
      };
    }

    try {
      // First client connects while nothing is live yet.
      const first = new TestClient(wsUrl(server));
      await first.waitOpen();
      await first.waitForCount(2); // hello, poll (scoreboard is null → skipped, no cards yet)

      // Card A airs and is retracted, all while `first` is connected and
      // watching — live traffic, not reconciliation.
      const cardA = contextCard('card_A', 'A');
      composer.state = { ...composer.state, cards: [cardA] };
      composer.emit({ type: 'card', card: cardA });
      composer.emit({ type: 'retract', card_id: 'card_A', reason: 'vetoed' });
      composer.state = { ...composer.state, cards: [] };

      // Card B airs afterward and is still up when the second client connects.
      const cardB = contextCard('card_B', 'B');
      composer.state = { ...composer.state, cards: [cardB] };
      composer.emit({ type: 'card', card: cardB });

      // A brand-new connection now — it must see card B (still current) as
      // part of its reconcile, and must NEVER see card A at all (retracted
      // before this connection existed — there is no historical replay).
      const second = new TestClient(wsUrl(server));
      await second.waitOpen();
      await second.waitForCount(3); // hello, poll, card B (scoreboard is null → skipped)

      const cardIds = second.messages
        .filter((m) => m.type === 'card')
        .map((m) => (m.type === 'card' ? m.card.id : ''));
      assert.deepEqual(cardIds, ['card_B']);
      assert.equal(cardIds.includes('card_A'), false, 'no historical replay of a retracted card');

      first.close();
      second.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ── Multiple clients ──────────────────────────────────────────────────────────

test('two simultaneous clients (e.g. OBS + a preview browser) both receive live messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
  const composer = new FakeComposer();
  const server = await startServer(composer, dir);
  try {
    const a = new TestClient(wsUrl(server));
    const b = new TestClient(wsUrl(server));
    await Promise.all([a.waitOpen(), b.waitOpen()]);
    await Promise.all([a.waitForCount(2), b.waitForCount(2)]); // hello + poll from reconcile
    assert.equal(server.clientCount(), 2);

    composer.emit({ type: 'ticker', text: 'hello audience', speaker_label: 'Speaker', suppressed: false });
    await Promise.all([a.waitForCount(3), b.waitForCount(3)]);

    assert.equal(a.messages[2]?.type, 'ticker');
    assert.equal(b.messages[2]?.type, 'ticker');
    a.close();
    b.close();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Drop mid-event / forward compatibility ───────────────────────────────────

describe('resilience', () => {
  test('a dropped client produces no server-side throw and does not disturb other clients', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
    const composer = new FakeComposer();
    const defects: string[] = [];
    const server = await startServer(composer, dir, (d) => defects.push(d));
    try {
      const doomed = new TestClient(wsUrl(server));
      const survivor = new TestClient(wsUrl(server));
      await Promise.all([doomed.waitOpen(), survivor.waitOpen()]);
      await Promise.all([doomed.waitForCount(2), survivor.waitForCount(2)]);

      doomed.socket.close();
      await new Promise((r) => setTimeout(r, 50)); // let the close propagate server-side

      assert.doesNotThrow(() => composer.emit({ type: 'ticker', text: 'x', speaker_label: 'S', suppressed: false }));
      await survivor.waitForCount(3);
      assert.equal(survivor.messages[2]?.type, 'ticker');

      survivor.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a ServerMessage of an unrecognized type (a future track shipping first) is forwarded without throwing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
    const composer = new FakeComposer();
    const server = await startServer(composer, dir);
    try {
      const client = new TestClient(wsUrl(server));
      await client.waitOpen();
      await client.waitForCount(2);

      assert.doesNotThrow(() => {
        composer.emit({ type: 'future.track.finding', detail: 'whatever' } as unknown as ServerMessage);
      });
      await client.waitForCount(3);
      const last = client.messages[2] as unknown as { type: string };
      assert.equal(last.type, 'future.track.finding');
      client.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ── §8: event-to-first-pixel budget (server-side portion) ───────────────────

test('measures the server-side broadcast→client-receipt latency, well under the 200ms budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
  const composer = new FakeComposer();
  const server = await startServer(composer, dir);
  try {
    const client = new TestClient(wsUrl(server));
    await client.waitOpen();
    await client.waitForCount(2); // reconcile settled

    const samples: number[] = [];
    for (let i = 0; i < 20; i++) {
      const expectedCount = client.messages.length + 1;
      const start = performance.now();
      composer.emit({ type: 'ticker', text: `sample ${i}`, speaker_label: 'S', suppressed: false });
      await client.waitForCount(expectedCount);
      samples.push(performance.now() - start);
    }

    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    const max = Math.max(...samples);
    // Reported in the task summary. §8's ≤200ms budget covers the whole
    // pipeline (track → policy engine → composer → transport → pixel); this
    // measures only this file's slice: composer.onMessage firing through to
    // the client's `message` event over a real loopback socket.
    console.log(`[overlay/server] broadcast→receipt over loopback: avg=${avg.toFixed(3)}ms max=${max.toFixed(3)}ms (n=${samples.length})`);
    assert.ok(max < 200, `server-side broadcast latency (${max.toFixed(2)}ms) must leave headroom in the 200ms budget`);

    client.close();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
