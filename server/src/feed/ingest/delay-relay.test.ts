// ── Delayed video relay tests ─────────────────────────────────────────────────
//
// Synthetic bytes only: no ffmpeg output, no OBS. The DelayLine and relay take their
// clock as an argument, so the delay arithmetic is exact and instant; the HTTP test
// uses real sockets but a 150 ms delay.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';

import { DelayLine, DelayedVideoRelay, TS_PACKET_BYTES, serveDelayedVideo, type VideoSubscriber } from './delay-relay.ts';

/** A buffer of `packets` whole TS packets, every byte set to `fill`. */
const packets = (n: number, fill: number): Buffer => Buffer.alloc(n * TS_PACKET_BYTES, fill);

function collector(): VideoSubscriber & { chunks: Buffer[]; ended: boolean } {
  const c = {
    chunks: [] as Buffer[],
    ended: false,
    write(b: Buffer) {
      c.chunks.push(b);
    },
    end() {
      c.ended = true;
    },
  };
  return c;
}

describe('DelayLine', () => {
  test('releases an item exactly delayMs after it arrived, in order, and not before', () => {
    const line = new DelayLine(45_000);
    line.push(Buffer.from('a'), 1_000);
    line.push(Buffer.from('b'), 2_000);

    assert.deepEqual(line.release(45_999), [], 'a is due at 46 000');
    assert.deepEqual(line.release(46_000).map(String), ['a']);
    assert.deepEqual(line.release(46_500), []);
    assert.deepEqual(line.release(90_000).map(String), ['b']);
    assert.equal(line.length, 0);
    assert.equal(line.bytes, 0);
  });

  test('a zero delay releases immediately', () => {
    const line = new DelayLine(0);
    line.push(Buffer.from('x'), 5);
    assert.deepEqual(line.release(5).map(String), ['x']);
  });

  test('is bounded: past the byte ceiling the oldest data is dropped and counted, never the newest', () => {
    const line = new DelayLine(60_000, 10);
    line.push(Buffer.alloc(6, 1), 0);
    line.push(Buffer.alloc(6, 2), 1);
    line.push(Buffer.alloc(6, 3), 2);
    assert.ok(line.bytes <= 10 + 6);
    assert.equal(line.droppedBytes, 12);
    const rest = line.release(1_000_000);
    assert.deepEqual(rest.map((b) => b[0]), [3], 'only the newest survives');
  });

  test('reports the span it is holding', () => {
    const line = new DelayLine(1000);
    assert.equal(line.oldestAt, null);
    line.push(Buffer.from('a'), 10);
    line.push(Buffer.from('b'), 40);
    assert.equal(line.oldestAt, 10);
    assert.equal(line.newestAt, 40);
  });

  test('rejects a negative delay', () => {
    assert.throws(() => new DelayLine(-1));
  });
});

describe('DelayedVideoRelay', () => {
  test('the delay is wall-clock arrival + N, regardless of how the source paces its chunks', () => {
    let now = 0;
    const relay = new DelayedVideoRelay({ delayS: 45, now: () => now });
    const sub = collector();
    relay.subscribe(sub);

    now = 100_000;
    relay.chunk(packets(2, 1));
    now = 100_500;
    relay.chunk(packets(2, 2));

    relay.tick(145_000 - 1);
    assert.equal(sub.chunks.length, 0, 'nothing before arrival + 45 s');
    relay.tick(145_000);
    assert.equal(sub.chunks.length, 1);
    relay.tick(145_500);
    assert.equal(sub.chunks.length, 2);
    assert.equal(sub.chunks[1]![0], 2);
  });

  test('re-aligns to whole 188-byte TS packets, carrying a partial packet into the next chunk', () => {
    let now = 0;
    const relay = new DelayedVideoRelay({ delayS: 0, now: () => now });
    const sub = collector();
    relay.subscribe(sub);

    relay.chunk(Buffer.alloc(TS_PACKET_BYTES + 50, 7));
    relay.tick(0);
    assert.deepEqual(sub.chunks.map((c) => c.length), [TS_PACKET_BYTES], 'the 50 stray bytes are held back');

    relay.chunk(Buffer.alloc(TS_PACKET_BYTES - 50, 8));
    relay.tick(0);
    assert.deepEqual(sub.chunks.map((c) => c.length), [TS_PACKET_BYTES, TS_PACKET_BYTES]);
    assert.ok(sub.chunks.every((c) => c.length % TS_PACKET_BYTES === 0));
  });

  test('reset() drops a half packet from the old process so it cannot corrupt the new stream', () => {
    const relay = new DelayedVideoRelay({ delayS: 0, now: () => 0 });
    const sub = collector();
    relay.subscribe(sub);
    relay.chunk(Buffer.alloc(100, 1)); // < one packet: carried
    relay.reset();
    relay.chunk(packets(1, 2));
    relay.tick(0);
    assert.equal(sub.chunks.length, 1);
    assert.equal(sub.chunks[0]![0], 2);
    assert.equal(sub.chunks[0]!.length, TS_PACKET_BYTES);
  });

  test('a late subscriber receives the stream from where the delayed stream is now, not history', () => {
    let now = 0;
    const relay = new DelayedVideoRelay({ delayS: 10, now: () => now });
    relay.chunk(packets(1, 1));
    now = 5_000;
    relay.chunk(packets(1, 2));

    relay.tick(10_000); // chunk 1 released to nobody
    const late = collector();
    relay.subscribe(late);
    relay.tick(15_000);
    assert.deepEqual(late.chunks.map((c) => c[0]), [2]);
  });

  test('an unsubscribed client stops receiving', () => {
    const relay = new DelayedVideoRelay({ delayS: 0, now: () => 0 });
    const sub = collector();
    const off = relay.subscribe(sub);
    relay.chunk(packets(1, 1));
    relay.tick(0);
    off();
    relay.chunk(packets(1, 2));
    relay.tick(0);
    assert.equal(sub.chunks.length, 1);
  });

  test('drain() resolves only once the last buffered byte has been released', async () => {
    let now = 0;
    const relay = new DelayedVideoRelay({ delayS: 45, now: () => now });
    relay.chunk(packets(1, 1));
    let drained = false;
    void relay.drain().then(() => (drained = true));

    relay.tick(44_000);
    await Promise.resolve();
    assert.equal(drained, false);
    relay.tick(45_000);
    await Promise.resolve();
    assert.equal(drained, true);
    await relay.drain(); // already empty: resolves at once
  });

  test('stats expose buffered span, throughput, restarts and staleness', () => {
    let now = 1_000;
    const relay = new DelayedVideoRelay({ delayS: 45, now: () => now });
    relay.reset(); // first process
    relay.chunk(packets(2, 1));
    now = 3_000;
    relay.chunk(packets(1, 1));
    relay.reset(); // restart
    now = 5_000;
    const s = relay.stats();
    assert.equal(s.delay_s, 45);
    assert.equal(s.buffered_s, 2);
    assert.equal(s.bytes_in, 3 * TS_PACKET_BYTES);
    assert.equal(s.source_restarts, 1);
    assert.equal(s.last_chunk_age_s, 2);
  });

  test('endClients() ends every subscriber', () => {
    const relay = new DelayedVideoRelay({ delayS: 0, now: () => 0 });
    const a = collector();
    const b = collector();
    relay.subscribe(a);
    relay.subscribe(b);
    relay.endClients();
    assert.ok(a.ended && b.ended);
  });
});

describe('serveDelayedVideo (real sockets, 150 ms delay)', () => {
  function get(url: string): Promise<{ status: number; type: string | undefined; body: Promise<Buffer>; abort: () => void }> {
    return new Promise((resolve, reject) => {
      const req = request(url, (res) => {
        const parts: Buffer[] = [];
        const body = new Promise<Buffer>((done) => {
          res.on('data', (d: Buffer) => parts.push(d));
          res.on('end', () => done(Buffer.concat(parts)));
          res.on('close', () => done(Buffer.concat(parts)));
        });
        resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body, abort: () => req.destroy() });
      });
      req.on('error', reject);
      req.end();
    });
  }

  test('streams video/mp2t, delayed, and serves /status and 404s', async () => {
    const relay = new DelayedVideoRelay({ delayS: 0.15 });
    const server = await serveDelayedVideo(relay, { tickMs: 10 });
    try {
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/delayed\.ts$/);

      const client = await get(server.url);
      assert.equal(client.status, 200);
      assert.equal(client.type, 'video/mp2t');

      const sentAt = Date.now();
      relay.chunk(packets(3, 9));
      const received = await new Promise<number>((resolve) => {
        relay.subscribe({
          write: () => resolve(Date.now() - sentAt),
          end() {},
        });
      });
      assert.ok(received >= 140, `released after the delay, got ${received} ms`);
      assert.ok(received < 600, `and not wildly later, got ${received} ms`);

      await server.close(); // ends the response
      const body = await client.body;
      assert.equal(body.length, 3 * TS_PACKET_BYTES);
      assert.ok(body.every((b) => b === 9));
    } finally {
      await server.close().catch(() => {});
    }
  });

  test('/status returns relay stats; other paths are 404', async () => {
    const relay = new DelayedVideoRelay({ delayS: 45 });
    const server = await serveDelayedVideo(relay);
    try {
      const status = await get(`http://127.0.0.1:${server.port}/status`);
      assert.equal(status.status, 200);
      const parsed = JSON.parse((await status.body).toString()) as { delay_s: number };
      assert.equal(parsed.delay_s, 45);

      const missing = await get(`http://127.0.0.1:${server.port}/nope`);
      assert.equal(missing.status, 404);
      await missing.body;
    } finally {
      await server.close();
    }
  });

  test('a disconnecting client is unsubscribed', async () => {
    const relay = new DelayedVideoRelay({ delayS: 0 });
    const server = await serveDelayedVideo(relay, { tickMs: 10 });
    try {
      const client = await get(server.url);
      assert.equal(relay.stats().clients, 1);
      client.abort();
      for (let i = 0; i < 50 && relay.stats().clients > 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(relay.stats().clients, 0);
    } finally {
      await server.close();
    }
  });
});
