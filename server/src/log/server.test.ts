// ── Tests: log HTTP server ────────────────────────────────────────────────────
//
// Real HTTP against a real listening server on an OS-assigned port, the real SQLite
// store and the real grade store. The clock is injected so the public view is
// deterministic. What matters most here is the operator/public split: a request that
// is not plainly local must never get operator data or write a grade.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request, type IncomingHttpHeaders } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normaliseRating } from '../factcheck/ratings.ts';
import { SqliteEventLogStore } from '../record/log-store.ts';
import { GradeStore } from './grades.ts';
import { LogHub } from './hub.ts';
import { CLAIM_UNRATED_TEXT } from './projection.ts';
import { createLogServer, isLocalRequest, type LogServer } from './server.ts';
import { START_MS, SESSION, buildScenario } from './test-events.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, '../../../public/log');
const DOCS_DIR = join(HERE, '../../../docs');

const { events } = buildScenario();

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function call(
  server: LogServer,
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string; stopAfter?: string } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: server.port, method, path, headers: { ...(opts.body ? { 'Content-Length': String(Buffer.byteLength(opts.body)) } : {}), ...opts.headers } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          body += c;
          // For an SSE stream: hang up once the first message has arrived.
          if (opts.stopAfter && body.includes(opts.stopAfter)) {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
          }
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', (e) => {
      if ((e as NodeJS.ErrnoException).code === 'ECONNRESET' && opts.stopAfter) return;
      reject(e);
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

const json = (r: Res) => JSON.parse(r.body) as Record<string, any>;

let store: SqliteEventLogStore;
let grades: GradeStore;
let hub: LogHub;
let server: LogServer;
let now = START_MS + 400_000; // well past the end: the public view shows everything

before(async () => {
  store = new SqliteEventLogStore(':memory:');
  for (const e of events) store.append(e);
  grades = new GradeStore();
  hub = new LogHub({ source: store, sessionId: SESSION, delayS: 45, nowMs: () => now });
  server = await createLogServer({
    hub,
    source: store,
    grades,
    publicDir: PUBLIC_DIR,
    docsDir: DOCS_DIR,
    listSessions: () => [{ session_id: SESSION, title: 'Riverbend mayoral debate', started_at: null, ended: true, event_count: events.length, last_seq: events.length }],
  });
});

after(async () => {
  hub.stop();
  await server.close();
  store.close();
  grades.close();
});

describe('isLocalRequest', () => {
  const req = (addr: string, headers: IncomingHttpHeaders) => ({ socket: { remoteAddress: addr }, headers }) as never;

  test('a plain request from this machine is local', () => {
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'localhost:7783' })), true);
    assert.equal(isLocalRequest(req('::1', { host: '[::1]:7783' })), true);
    assert.equal(isLocalRequest(req('::ffff:127.0.0.1', { host: '127.0.0.1:7783' })), true);
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'poptruth.localhost:7783' })), true);
  });

  test('a request from anywhere else is not', () => {
    assert.equal(isLocalRequest(req('192.168.1.20', { host: 'localhost:7783' })), false);
    assert.equal(isLocalRequest(req('10.0.0.5', { host: '10.0.0.5:7783' })), false);
  });

  test('a tunnel on this machine is not local: forwarding headers or a public Host give it away', () => {
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'localhost:7783', 'x-forwarded-for': '203.0.113.9' })), false);
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'localhost:7783', forwarded: 'for=203.0.113.9' })), false);
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'poptruth.example.com' })), false);
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'localhost:7783', 'cf-connecting-ip': '1.2.3.4' })), false);
  });

  test('a cross-site page driving the operator\'s browser is not local', () => {
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'localhost:7783', origin: 'https://evil.example' })), false);
    assert.equal(isLocalRequest(req('127.0.0.1', { host: 'localhost:7783', origin: 'http://localhost:7783' })), true);
    assert.equal(isLocalRequest(req('127.0.0.1', {})), false, 'no Host header at all');
  });
});

describe('pages', () => {
  test('/log/ serves the page with a strict content-security-policy', async () => {
    const r = await call(server, 'GET', '/log/', { headers: { Host: 'localhost' } });
    assert.equal(r.status, 200);
    assert.match(r.body, /<title>PopTruth/);
    assert.match(String(r.headers['content-security-policy']), /default-src 'none'/);
    assert.match(String(r.headers['content-security-policy']), /script-src 'self'/);
    assert.ok(!String(r.headers['content-security-policy']).includes('unsafe-inline'));
  });

  test('/log/public/ serves the same page', async () => {
    const r = await call(server, 'GET', '/log/public/', { headers: { Host: 'poptruth.example.com' } });
    assert.equal(r.status, 200);
    assert.match(r.body, /id="log"/);
  });

  test('a remote visitor to /log/ is sent to the public view', async () => {
    const r = await call(server, 'GET', '/log/', { headers: { Host: 'poptruth.example.com' } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/log/public/');
  });

  test('scripts, styles and the methodology page are served', async () => {
    for (const f of ['log.js', 'log-core.js', 'log.css', 'methodology.html', 'methodology.js']) {
      const r = await call(server, 'GET', `/log/${f}`);
      assert.equal(r.status, 200, f);
    }
  });

  test('cannot read outside the page directory', async () => {
    for (const p of ['/log/..%2f..%2f..%2fserver%2fpackage.json', '/log/%2e%2e/%2e%2e/CLAUDE.md', '/log/../../CLAUDE.md']) {
      const r = await call(server, 'GET', p);
      assert.ok(r.status === 403 || r.status === 404, `${p} -> ${r.status}`);
      assert.ok(!r.body.includes('InTruth'), p);
    }
  });

  test('only the source-policy artifacts (blocklist and draft allowlist) are served from docs/', async () => {
    assert.equal((await call(server, 'GET', '/log/docs/source-blocklist.md')).status, 200);
    assert.equal((await call(server, 'GET', '/log/docs/source-blocklist.json')).status, 200);
    const md = await call(server, 'GET', '/log/docs/source-allowlist.md');
    assert.equal(md.status, 200);
    assert.match(md.body, /DRAFT/);
    const allow = await call(server, 'GET', '/log/docs/source-allowlist.json');
    assert.equal(allow.status, 200);
    assert.equal(json(allow).status, 'DRAFT');
    assert.equal((await call(server, 'GET', '/log/docs/event-vocabulary.md')).status, 404);
    assert.equal((await call(server, 'GET', '/log/docs/..%2fCLAUDE.md')).status, 404);
  });
});

describe('public API', () => {
  const remote = { Host: 'poptruth.example.com', 'X-Forwarded-For': '203.0.113.9' };

  test('state is the delay-cut public projection, with no operator-only detail', async () => {
    const r = await call(server, 'GET', '/log/api/public/state', { headers: remote });
    assert.equal(r.status, 200);
    const body = json(r);
    assert.equal(body.projection.audience, 'public');
    assert.equal(body.server.delay_s, 45);
    assert.equal(body.projection.counts.utterances, 15);
    assert.ok(!r.body.includes('reason_code":"legal_risk'));
    assert.ok(!r.body.includes('only one source'), 'operator veto note');
    assert.ok(!r.body.includes('"confidence":0.92'));
  });

  test('the delay really holds the public view back, while the operator view is immediate', async () => {
    now = START_MS + (60 + 45) * 1000; // viewer is 60s into the debate
    try {
      hub.tick();
      const pub = json(await call(server, 'GET', '/log/api/public/state', { headers: remote }));
      const op = json(await call(server, 'GET', '/log/api/state', { headers: { Host: 'localhost' } }));
      assert.ok(pub.projection.counts.utterances <= 7, `public shows ${pub.projection.counts.utterances}`);
      assert.equal(op.projection.counts.utterances, 15);
    } finally {
      now = START_MS + 400_000;
      hub.tick();
    }
  });

  test('the SSE stream opens with a snapshot', async () => {
    const r = await call(server, 'GET', '/log/api/public/stream', { headers: remote, stopAfter: 'event: snapshot' });
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /text\/event-stream/);
    assert.match(r.body, /event: snapshot/);
  });

  test('methodology: corrections, blocklist, and "not measured" while nothing is graded', async () => {
    const r = await call(server, 'GET', '/log/api/public/methodology', { headers: remote });
    const body = json(r);
    assert.equal(body.accuracy, null);
    assert.equal(body.blocklist.version, '1.2.0');
    assert.ok(body.blocklist.domain_count > 10);
    assert.equal(body.session_blocklist_version, '1.0.0');
    assert.ok(body.corrections.some((c: { kind: string }) => c.kind === 'correction'));
    assert.equal(body.delay_s, 45);
  });

  test('methodology: the rating definitions as the checks are given them, and the draft allowlist', async () => {
    const body = json(await call(server, 'GET', '/log/api/public/methodology', { headers: remote }));
    assert.deepEqual(
      body.ratings.definitions.map((d: { verdict: string; never_aired: boolean }) => [d.verdict, d.never_aired]),
      [['TRUE', false], ['SUBSTANTIALLY TRUE', false], ['MISLEADING', false], ['FALSE', false], ['UNVERIFIABLE', true]],
    );
    assert.ok(body.ratings.principles.length >= 5);
    // The page's static prose calls the list a draft that is off by default; approving it must revisit that.
    assert.equal(body.allowlist.status, 'DRAFT', 'methodology.html says "draft, not in use by default": update it when this changes');
    assert.ok(body.allowlist.domain_count > 0);
    assert.equal(body.allowlist.tiers.reduce((n: number, t: { count: number }) => n + t.count, 0), body.allowlist.domain_count);
    assert.equal(body.session_source_policy, null, 'the fixture session records no source policy');
  });

  test('methodology: the glossary is the conversion table the code uses, and the log’s own not-rated wording', async () => {
    const body = json(await call(server, 'GET', '/log/api/public/methodology', { headers: remote }));
    const g = body.glossary as { publishers: { name: string; rows: { phrases: string[]; verdict: string | null; only_for_site: string | null }[] }[]; unrated_reasons: string[] };
    assert.deepEqual(g.publishers.map((p) => p.name), ['Any publisher', 'PolitiFact', 'Snopes', 'The Washington Post']);
    const shown = g.publishers.flatMap((p) => p.rows.flatMap((r) => r.phrases.map((ph) => [p.name, ph, r.verdict, r.only_for_site] as const)));
    for (const [, phrase, verdict, site] of shown) {
      assert.equal(normaliseRating(phrase, site ?? 'factdesk.example'), verdict, phrase);
    }
    assert.ok(shown.some(([p, ph, v]) => p === 'The Washington Post' && ph === 'One Pinocchio' && v === null), 'a deliberate non-conversion is shown');
    assert.ok(g.unrated_reasons.includes(CLAIM_UNRATED_TEXT.duplicate));
    assert.equal(new Set(g.unrated_reasons).size, g.unrated_reasons.length, 'each reason once');
  });
});

describe('operator API is local-only', () => {
  const local = { Host: 'localhost' };
  const viaTunnel = { Host: 'localhost', 'X-Forwarded-For': '203.0.113.9' };
  const publicHost = { Host: 'poptruth.example.com' };

  test('refused through a tunnel or on a public host name', async () => {
    for (const headers of [viaTunnel, publicHost]) {
      for (const [m, p] of [['GET', '/log/api/state'], ['GET', '/log/api/stream'], ['GET', '/log/api/sessions'], ['GET', '/log/api/grades'], ['PUT', '/log/api/grades/vrd_true']] as const) {
        const r = await call(server, m, p, { headers });
        assert.equal(r.status, 403, `${m} ${p}`);
      }
    }
  });

  test('state is the full operator projection, with grades and accuracy', async () => {
    const r = await call(server, 'GET', '/log/api/state', { headers: local });
    const body = json(r);
    assert.equal(body.projection.audience, 'operator');
    assert.equal(body.server.live, true);
    assert.deepEqual(body.grades, []);
    assert.equal(body.accuracy.overall.claims_graded, 0);
  });

  test('unknown session is 404; the session list works', async () => {
    assert.equal((await call(server, 'GET', '/log/api/state?session=ses_nope', { headers: local })).status, 404);
    assert.equal(json(await call(server, 'GET', '/log/api/sessions', { headers: local })).current, SESSION);
  });

  test('another session in the same store can be opened for review', async () => {
    const other = events.map((e) => ({ ...e, session_id: 'ses_OLDER' }));
    for (const e of other) store.append(e as never);
    const r = json(await call(server, 'GET', '/log/api/state?session=ses_OLDER', { headers: local }));
    assert.equal(r.projection.session_id, 'ses_OLDER');
    assert.equal(r.server.live, false);
  });
});

describe('grading', () => {
  const local = { Host: 'localhost', 'Content-Type': 'application/json' };
  const put = (id: string, body: unknown, headers: Record<string, string> = local) =>
    call(server, 'PUT', `/log/api/grades/${id}`, { headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

  test('a grade is saved, returned with the accuracy summary, and listed', async () => {
    const r = await put('vrd_true', { speaker_ok: true, verdict_ok: true, source_ok: false, note: 'snippet is from another year' });
    assert.equal(r.status, 200);
    const body = json(r);
    assert.equal(body.grade.note, 'snippet is from another year');
    assert.equal(body.grade.speaker_label, 'Alder');
    assert.equal(body.accuracy.overall.claims_graded, 1);
    assert.deepEqual(body.accuracy.overall.source, { yes: 0, no: 1, graded: 1, pct: 0 });

    const list = json(await call(server, 'GET', '/log/api/grades', { headers: { Host: 'localhost' } }));
    assert.equal(list.grades.length, 1);
  });

  test('grading never touches the event log', async () => {
    const before = JSON.stringify(store.getEvents(SESSION));
    await put('vrd_prov', { speaker_ok: true, verdict_ok: false, source_ok: null, note: '' });
    assert.equal(JSON.stringify(store.getEvents(SESSION)), before);
  });

  test('bad input is refused', async () => {
    assert.equal((await put('vrd_true', { speaker_ok: 'yes' })).status, 400);
    assert.equal((await put('vrd_true', 'not json')).status, 400);
    assert.equal((await put('vrd_true', {}, { Host: 'localhost' })).status, 415, 'no content-type');
    assert.equal((await put('vrd_nope', { verdict_ok: true })).status, 404, 'not a rated claim');
    assert.equal((await put('u3', { verdict_ok: true })).status, 404, 'an utterance is not a rated claim');
  });

  test('a cross-site request cannot write a grade', async () => {
    const r = await put('vrd_true', { verdict_ok: false }, { ...local, Origin: 'https://evil.example' });
    assert.equal(r.status, 403);
    const tunnel = await put('vrd_true', { verdict_ok: false }, { ...local, 'X-Forwarded-For': '203.0.113.9' });
    assert.equal(tunnel.status, 403);
  });

  test('clearing every mark removes the grade', async () => {
    await put('vrd_corr', { speaker_ok: true, verdict_ok: null, source_ok: null, note: '' });
    assert.ok(grades.get(SESSION, 'vrd_corr'));
    await put('vrd_corr', { speaker_ok: null, verdict_ok: null, source_ok: null, note: '' });
    assert.equal(grades.get(SESSION, 'vrd_corr'), null);
  });

  test('the measured figure appears on the public methodology only for claims the viewer has reached', async () => {
    const remote = { Host: 'poptruth.example.com', 'X-Forwarded-For': '203.0.113.9' };
    // vrd_true and vrd_prov are graded; with everything revealed both count.
    const all = json(await call(server, 'GET', '/log/api/public/methodology', { headers: remote }));
    assert.equal(all.accuracy.overall.claims_graded, 2);
    assert.ok(!JSON.stringify(all).includes('snippet is from another year'), 'review notes never leave the operator view');

    // Put the viewer at 40s: vrd_true (aired 30.2) is revealed, vrd_prov (52.2) is not.
    now = START_MS + (40 + 45) * 1000;
    try {
      hub.tick();
      const early = json(await call(server, 'GET', '/log/api/public/methodology', { headers: remote }));
      assert.equal(early.accuracy.overall.claims_graded, 1);
    } finally {
      now = START_MS + 400_000;
      hub.tick();
    }
  });
});
