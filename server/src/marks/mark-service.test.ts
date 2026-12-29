import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMarkService, normalizeMarkHost } from './mark-service.ts';

// A 1x1 PNG, enough for the magic-number check.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==', 'base64');
const ICO = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0]);

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function fakeFetch(handler: Handler): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    return handler(url, init);
  };
  return { fetch: impl as typeof fetch, calls };
}

const png = (type = 'image/png') => new Response(PNG, { status: 200, headers: { 'content-type': type } });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'marks-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('normalizeMarkHost', () => {
  test('accepts public DNS names and URLs, lowercased', () => {
    assert.equal(normalizeMarkHost('Harbor-Data.example'), 'harbor-data.example');
    assert.equal(normalizeMarkHost('https://www.Example.org/a/b?c=1'), 'www.example.org');
    assert.equal(normalizeMarkHost('news.example.co.uk.'), 'news.example.co.uk');
  });

  test('refuses anything that is not a public-looking name', () => {
    for (const bad of ['', 'localhost', '127.0.0.1', '10.0.0.5', '[::1]', 'http://192.168.1.1/x', 'printer.local', 'wiki.internal', 'a_b.example', 'single', 'x.y']) {
      assert.equal(normalizeMarkHost(bad), null, bad);
    }
  });
});

describe('createMarkService', () => {
  test('fetches https://<host>/favicon.ico once, caches it on disk, and serves it from the cache', async () => {
    const f = fakeFetch(() => png());
    const svc = createMarkService({ dir, fetch: f.fetch });
    const first = await svc.get('https://harbor-data.example/permits');
    assert.deepEqual(first?.body, PNG);
    assert.equal(first?.type, 'image/png');
    assert.deepEqual(f.calls, ['https://harbor-data.example/favicon.ico']);
    assert.deepEqual(readdirSync(dir), ['harbor-data.example.png']);

    await svc.get('harbor-data.example');
    assert.equal(f.calls.length, 1, 'the second request is a cache hit');

    // A fresh service over the same directory still has it: the cache is on disk.
    const again = createMarkService({ dir, fetch: fakeFetch(() => assert.fail('must not fetch')).fetch });
    assert.deepEqual((await again.get('harbor-data.example'))?.body, PNG);
  });

  test('concurrent requests for one host share one fetch', async () => {
    const f = fakeFetch(() => png());
    const svc = createMarkService({ dir, fetch: f.fetch });
    await Promise.all([svc.get('a-site.example'), svc.get('a-site.example'), svc.get('https://a-site.example/x')]);
    assert.equal(f.calls.length, 1);
  });

  test('never fetches for a blocked host, and never for a host that is not a public name', async () => {
    const f = fakeFetch(() => png());
    const svc = createMarkService({ dir, fetch: f.fetch, isBlocked: (h) => h === 'blocked-site.example' });
    assert.equal(await svc.get('https://blocked-site.example/a'), null);
    assert.equal(await svc.get('localhost'), null);
    assert.equal(await svc.get('http://10.0.0.1/'), null);
    svc.warm('blocked-site.example');
    assert.equal(f.calls.length, 0);
    assert.equal(svc.hostOf('blocked-site.example'), null);
    assert.equal(svc.hostOf('fine-site.example'), 'fine-site.example');
  });

  test('a blocked host that is already on disk is not served either', async () => {
    const svc = createMarkService({ dir, fetch: fakeFetch(() => png()).fetch });
    await svc.get('later-blocked.example');
    const after = createMarkService({ dir, isBlocked: () => true, fetch: fakeFetch(() => assert.fail('no')).fetch });
    assert.equal(await after.get('later-blocked.example'), null);
    assert.equal(after.cachedDataUri('later-blocked.example'), null);
  });

  test('refuses non-images, SVG, oversize bodies, bad magic numbers and non-200s', async () => {
    const cases: Array<[string, Response]> = [
      ['html.example', new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })],
      ['svg.example', new Response('<svg onload=alert(1)/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })],
      ['lies.example', new Response('not really a png', { status: 200, headers: { 'content-type': 'image/png' } })],
      ['missing.example', new Response('', { status: 404 })],
      ['big.example', new Response(Buffer.concat([PNG, Buffer.alloc(300_000)]), { status: 200, headers: { 'content-type': 'image/png' } })],
    ];
    for (const [host, response] of cases) {
      const svc = createMarkService({ dir, fetch: fakeFetch(() => response).fetch });
      assert.equal(await svc.get(host), null, host);
    }
    assert.deepEqual(readdirSync(dir), [], 'nothing was written');
  });

  test('trusts the bytes over the declared type', async () => {
    const svc = createMarkService({ dir, fetch: fakeFetch(() => new Response(ICO, { status: 200, headers: { 'content-type': 'image/png' } })).fetch });
    const mark = await svc.get('icon-site.example');
    assert.equal(mark?.type, 'image/x-icon');
    assert.deepEqual(readdirSync(dir), ['icon-site.example.ico']);
  });

  test('follows https redirects by hand, and stops at one to a private or plain-http target', async () => {
    const f = fakeFetch((url) => {
      if (url === 'https://old-site.example/favicon.ico') return new Response(null, { status: 301, headers: { location: 'https://www.old-site.example/icon.png' } });
      if (url === 'https://www.old-site.example/icon.png') return png();
      if (url === 'https://sneaky.example/favicon.ico') return new Response(null, { status: 302, headers: { location: 'https://localhost/admin' } });
      if (url === 'https://plain.example/favicon.ico') return new Response(null, { status: 302, headers: { location: 'http://plain.example/favicon.ico' } });
      return new Response('', { status: 500 });
    });
    const svc = createMarkService({ dir, fetch: f.fetch });
    assert.ok(await svc.get('old-site.example'));
    assert.equal(await svc.get('sneaky.example'), null);
    assert.equal(await svc.get('plain.example'), null);
    assert.ok(!f.calls.includes('https://localhost/admin'));
    assert.ok(!f.calls.includes('http://plain.example/favicon.ico'));
  });

  test('a redirect loop ends', async () => {
    const f = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://loop.example/favicon.ico' } }));
    const svc = createMarkService({ dir, fetch: f.fetch });
    assert.equal(await svc.get('loop.example'), null);
    assert.equal(f.calls.length, 4);
  });

  test('a failed host is left alone until the miss expires, and a thrown fetch is a miss, not a crash', async () => {
    let clock = 1_000;
    let mode: 'fail' | 'ok' = 'fail';
    const defects: string[] = [];
    const f = fakeFetch(() => {
      if (mode === 'fail') throw new Error('network down');
      return png();
    });
    const svc = createMarkService({ dir, fetch: f.fetch, now: () => clock, missTtlMs: 10_000, onDefect: (d) => defects.push(d) });
    assert.equal(await svc.get('flaky.example'), null);
    assert.equal(defects.length, 1);
    mode = 'ok';
    assert.equal(await svc.get('flaky.example'), null, 'still inside the miss window');
    assert.equal(f.calls.length, 1);
    clock += 10_001;
    assert.ok(await svc.get('flaky.example'));
  });

  test('passes an abort signal so a slow host cannot hang the fetch', async () => {
    let signal: AbortSignal | null | undefined;
    const f = fakeFetch((_url, init) => {
      signal = init.signal;
      return png();
    });
    await createMarkService({ dir, fetch: f.fetch, timeoutMs: 1234 }).get('timed.example');
    assert.ok(signal instanceof AbortSignal);
  });

  test('cachedDataUri reads the cache and never fetches', async () => {
    const f = fakeFetch(() => png());
    const svc = createMarkService({ dir, fetch: f.fetch });
    assert.equal(svc.cachedDataUri('cold.example'), null);
    assert.equal(f.calls.length, 0);
    await svc.get('cold.example');
    assert.equal(svc.cachedDataUri('cold.example'), `data:image/png;base64,${PNG.toString('base64')}`);
  });
});

describe('createMarkService.handle', () => {
  async function withServer(svc: ReturnType<typeof createMarkService>, fn: (base: string) => Promise<void>): Promise<void> {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      void svc.handle(req, res, path, '/marks/').then((handled) => {
        if (!handled) res.writeHead(418).end();
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const port = (server.address() as { port: number }).port;
    try {
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }

  test('serves the image with safe headers, 404s a host with no mark, leaves other paths alone', async () => {
    const svc = createMarkService({
      dir,
      fetch: fakeFetch((url) => (url.includes('has-one.example') ? png() : new Response('', { status: 404 }))).fetch,
    });
    await withServer(svc, async (base) => {
      const ok = await fetch(`${base}/marks/has-one.example`);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('content-type'), 'image/png');
      assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG);

      const none = await fetch(`${base}/marks/has-none.example`);
      assert.equal(none.status, 404);
      assert.equal((await fetch(`${base}/marks/127.0.0.1`)).status, 404);
      assert.equal((await fetch(`${base}/marks/..%2F..%2Fetc%2Fpasswd`)).status, 404);
      assert.equal((await fetch(`${base}/elsewhere`)).status, 418);
      assert.equal((await fetch(`${base}/marks/has-one.example`, { method: 'POST' })).status, 405);
    });
  });
});
