import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import { SqliteEventLogStore } from '../record/log-store.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { LiveBlocks } from './live-blocks.ts';
import { isRecordName } from './records.ts';
import { createSourcesRoutes, type SourcesRoutes } from './routes.ts';
import { createSourcesServer } from './server.ts';
import { runEvents, writeTestLists, type TestLists } from './test-lists.ts';

function writeRecord(lists: TestLists, name: string): void {
  const store = new SqliteEventLogStore(join(lists.records, name));
  for (const e of runEvents({ withRetrievalLog: true })) store.append(e);
  store.close();
}

function routesFor(lists: TestLists, extra: Partial<Parameters<typeof createSourcesRoutes>[0]> = {}): SourcesRoutes {
  return createSourcesRoutes({ files: lists.files, repoRoot: lists.root, recordsDir: lists.records, today: () => '2026-10-20', ...extra });
}

const body = (r: { body: string } | null): any => JSON.parse(r!.body);

describe('sources routes', () => {
  test('serves the page and its assets', () => {
    const lists = writeTestLists();
    try {
      const routes = routesFor(lists);
      assert.match(routes.get('/sources/', new URLSearchParams())!.body, /Change a list/);
      assert.equal(routes.get('/sources/sources.js', new URLSearchParams())!.type, 'text/javascript; charset=utf-8');
      assert.equal(routes.get('/elsewhere', new URLSearchParams()), null);
    } finally {
      lists.cleanup();
    }
  });

  test('state: lists, records and the live blocks recorded in them, between sessions', () => {
    const lists = writeTestLists();
    try {
      writeRecord(lists, 'run-a.db');
      const s = body(routesFor(lists).get('/api/sources/state', new URLSearchParams()));
      assert.equal(s.in_force, null);
      assert.equal(s.live, null);
      assert.equal(s.lists.blocklist.version, '2.0.0');
      assert.deepEqual(s.files.blocklist, ['docs/source-blocklist.json', 'docs/source-blocklist.md']);
      assert.deepEqual(s.records.map((r: any) => [r.file, r.sessions[0].session_id]), [['run-a.db', 'ses_REVIEW']]);
      assert.deepEqual(s.proposals.map((p: any) => [p.domain, p.status, p.record, p.media_ts]), [['e.test', 'pending', 'run-a.db', 300]]);
    } finally {
      lists.cleanup();
    }
  });

  test('confirming a proposal writes the files, cites the live block, and the proposal is then in the file', () => {
    const lists = writeTestLists();
    try {
      writeRecord(lists, 'run-a.db');
      const routes = routesFor(lists);
      const p = body(routes.get('/api/sources/state', new URLSearchParams())).proposals[0];
      const r = routes.post('/api/sources/change', {
        list: 'blocklist',
        op: 'add',
        domain: p.domain,
        category: 'advocacy',
        reason: 'Campaigns on the measure being debated',
        base_version: '2.0.0',
        proposal_id: p.id,
      })!;
      assert.equal(r.status, 200, r.body);
      const result = JSON.parse(r.body);
      assert.equal(result.to_version, '2.1.0');
      assert.match(result.summary, /Prompted by an operator's live block during session `ses_REVIEW` at media time 5:00\.$/);
      assert.match(result.commit_command, /^git add 'docs\/source-blocklist\.json' 'docs\/source-blocklist\.md' && git commit -m 'Blocklist 2\.1\.0: add e\.test \(advocacy\)'$/);
      assert.equal(loadSourceBlocklist(lists.files.blocklist).categoryOf('https://e.test/'), 'advocacy');

      const after = body(routes.get('/api/sources/state', new URLSearchParams()));
      assert.deepEqual(after.proposals.map((x: any) => [x.domain, x.status, x.category]), [['e.test', 'in_file', 'advocacy']]);
    } finally {
      lists.cleanup();
    }
  });

  test('a refused change is a 409 with the reason, and writes nothing', () => {
    const lists = writeTestLists();
    try {
      const before = readFileSync(lists.files.blocklist, 'utf8');
      const r = routesFor(lists).post('/api/sources/change', { list: 'blocklist', op: 'add', domain: 'forum.test', category: 'advocacy', reason: 'Already listed, should refuse' })!;
      assert.equal(r.status, 409);
      assert.match(body(r).message, /already on the blocklist/);
      assert.equal(routesFor(lists).post('/api/sources/change', { list: 'blocklist', op: 'add', domain: 'x.test', reason: 'No category was chosen' })!.status, 400);
      assert.equal(routesFor(lists).post('/api/sources/change', { list: 'allowlist', op: 'add', domain: 'x.test', tier: 4, reason: 'Tier four is per event' })!.status, 400);
      assert.equal(readFileSync(lists.files.blocklist, 'utf8'), before);
    } finally {
      lists.cleanup();
    }
  });

  test('discarding a proposal goes to a sidecar beside the record, never into it', () => {
    const lists = writeTestLists();
    try {
      writeRecord(lists, 'run-a.db');
      const routes = routesFor(lists);
      const p = body(routes.get('/api/sources/state', new URLSearchParams())).proposals[0];
      const recordBytes = readFileSync(join(lists.records, 'run-a.db'));
      const r = routes.post('/api/sources/dismiss', { id: p.id, record: 'run-a.db', reason: 'blocked by mistake' })!;
      assert.equal(r.status, 200);
      assert.ok(existsSync(join(lists.records, 'run-a-source-proposals.json')));
      assert.deepEqual(readFileSync(join(lists.records, 'run-a.db')), recordBytes);
      const after = body(routes.get('/api/sources/state', new URLSearchParams())).proposals[0];
      assert.equal(after.status, 'dismissed');
      assert.equal(after.dismissed.reason, 'blocked by mistake');
      assert.equal(routes.post('/api/sources/dismiss', { id: 'evt_nope', record: 'run-a.db' })!.status, 404);
      assert.equal(routes.post('/api/sources/dismiss', { id: p.id, record: '../run-a.db' })!.status, 404);
    } finally {
      lists.cleanup();
    }
  });

  test('review for a record and session; bad record names are refused', () => {
    const lists = writeTestLists();
    try {
      writeRecord(lists, 'run-a.db');
      const routes = routesFor(lists);
      const q = body(routes.get('/api/sources/review', new URLSearchParams({ record: 'run-a.db' })));
      assert.equal(q.has_retrieval_log, true);
      assert.equal(q.rows[1].domain, 'cable-news.test');
      assert.equal(routes.get('/api/sources/review', new URLSearchParams({ record: '../../etc/passwd' }))!.status, 400);
      assert.equal(routes.get('/api/sources/review', new URLSearchParams({ record: 'run-a.db', session: 'ses_OTHER' }))!.status, 400);
      assert.equal(isRecordName('run-a-grades.db'), false);
      assert.equal(isRecordName('run-a-dedup.db'), false);
    } finally {
      lists.cleanup();
    }
  });

  test('the live block needs a running session; with one it blocks and shows as a proposal at once', () => {
    const lists = writeTestLists();
    try {
      assert.equal(routesFor(lists).post('/api/sources/block', { domain: 'spin.test' })!.status, 409);

      const clock = new ManualMediaClock();
      clock.start();
      clock.advanceTo(61);
      const bus = new SessionBus({ sessionId: 'ses_NOW', clock });
      const file = loadSourceBlocklist(lists.files.blocklist);
      const blocks = new LiveBlocks(file, (p) => bus.emit('producer.source_blocked', p));
      const routes = routesFor(lists, {
        recordsDir: null,
        inForce: { blocklist_version: '2.0.0', mode: 'blocklist', allowlist_version: null, allowlist_status: null },
        live: { session_id: 'ses_NOW', title: () => 'Tonight', record: null, blocks },
      });
      const r = routes.post('/api/sources/block', { domain: 'spin.test', note: 'on card 2' })!;
      assert.equal(r.status, 200, r.body);
      const s = body(routes.get('/api/sources/state', new URLSearchParams()));
      assert.deepEqual(s.in_force.blocklist_version, '2.0.0');
      assert.deepEqual(s.live.blocks.map((b: any) => b.domain), ['spin.test']);
      assert.deepEqual(s.proposals.map((p: any) => [p.domain, p.status, p.session_title, p.media_ts, p.record]), [['spin.test', 'pending', 'Tonight', 61, null]]);
      assert.equal(routes.post('/api/sources/dismiss', { id: s.proposals[0].id, record: null })!.status, 409, 'no record file to keep a discard in');
    } finally {
      lists.cleanup();
    }
  });
});

describe('standalone server', () => {
  test('serves the page, refuses foreign hosts and cross-origin writes', async () => {
    const lists = writeTestLists();
    const server = await createSourcesServer(routesFor(lists), { port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const page = await fetch(`${base}/`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /PopTruth/);

      const cross = await fetch(`${base}/api/sources/change`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
        body: '{}',
      });
      assert.equal(cross.status, 403);
      const form = await fetch(`${base}/api/sources/change`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
      assert.equal(form.status, 415);

      const ok = await fetch(`${base}/api/sources/change`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ list: 'blocklist', op: 'remove', domain: 'forum.test', reason: 'Testing the standalone server path' }),
      });
      assert.equal(ok.status, 200);
      assert.equal(loadSourceBlocklist(lists.files.blocklist).version, '2.1.0');
    } finally {
      await server.close();
      lists.cleanup();
    }
  });
});
