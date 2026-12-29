// ── Tests: single-file export and read-only reader ────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Envelope } from '../core/envelope.ts';
import { SqliteEventLogStore } from '../record/log-store.ts';
import { buildExport, jsonForScript } from './export.ts';
import { GradeStore } from './grades.ts';
import { ReadOnlyEventLog } from './reader.ts';
import { START_MS, SESSION, buildScenario } from './test-events.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, '../../../public/log');
const DOCS_DIR = join(HERE, '../../../docs');

const { events } = buildScenario();
const base = { sessionId: SESSION, publicDir: PUBLIC_DIR, docsDir: DOCS_DIR, nowMs: START_MS + 3_600_000 };

function inlineData(html: string): any {
  const m = /<script id="poptruth-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'data script present');
  return JSON.parse(m[1]!);
}

describe('buildExport', () => {
  const out = buildExport({ ...base, events });

  test('is one HTML file with the data inlined as JSON', () => {
    assert.match(out.html, /^<!doctype html>/i);
    const data = inlineData(out.html);
    assert.equal(data.projection.session_id, SESSION);
    assert.equal(data.projection.audience, 'public');
    assert.equal(data.projection.counts.utterances, 15);
    assert.deepEqual(data, out.json);
  });

  test('makes no network request: nothing external is referenced, and a CSP forbids connecting', () => {
    assert.ok(!/<link\b/i.test(out.html), 'no <link>');
    assert.ok(!/<script[^>]*\ssrc=/i.test(out.html), 'no external script');
    assert.ok(!/<img\b|<iframe\b|<object\b|<embed\b/i.test(out.html), 'no embedded media');
    assert.ok(!/@import|url\(\s*['"]?https?:/i.test(out.html), 'no CSS fetches');
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(out.html);
    assert.ok(csp);
    assert.match(csp[1]!, /default-src 'none'/);
    assert.ok(!/connect-src/.test(csp[1]!), 'connect falls back to default-src none');
    assert.ok(!csp[1]!.includes('unsafe-inline'));
  });

  test('the CSP hashes match the inline script and style, so the page runs and nothing else can', () => {
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(out.html)![1]!;
    const hash = (t: string) => `'sha256-${createHash('sha256').update(t, 'utf8').digest('base64')}'`;
    const style = /<style>([\s\S]*?)<\/style>/.exec(out.html)![1]!;
    assert.ok(csp.includes(hash(style)));
    const scripts = [...out.html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    assert.equal(scripts.length, 3);
    for (const s of scripts) assert.ok(csp.includes(hash(s)), 'script hash listed');
  });

  test('carries the page, the methodology and the scripts that drive them', () => {
    assert.match(out.html, /id="view-log"/);
    assert.match(out.html, /<template id="methodology-template">[\s\S]*How claims are selected[\s\S]*<\/template>/);
    assert.match(out.html, /PopTruthLogCore/);
    assert.match(out.html, /PopTruthMethodology/);
    assert.match(out.html, /<title>Riverbend mayoral debate — PopTruth log<\/title>/);
  });

  test('is the public view: no operator-only detail anywhere in the file', () => {
    assert.ok(!out.html.includes('legal_risk'));
    assert.ok(!out.html.includes('only one source'));
    assert.ok(!out.html.includes('"confidence":0.92'));
    assert.ok(!out.html.includes('Council minutes show three votes'), 'the rating nobody saw is not in the file');
  });

  test('includes the corrections list and the blocklist artifact in full', () => {
    assert.ok(out.json.methodology.corrections.some((c) => c.kind === 'correction'));
    assert.equal(out.json.methodology.blocklist?.version, '1.2.0');
    assert.ok(out.json.methodology.blocklist!.criteria_markdown!.includes('Inclusion criteria'));
  });

  test('accuracy is "not yet measured" (null) without grades', () => {
    assert.equal(out.json.methodology.accuracy, null);
  });

  test('is deterministic for the same input', () => {
    assert.equal(buildExport({ ...base, events }).html, out.html);
  });

  test('a finished session is exported whole; delay is ignored', () => {
    assert.equal(out.cut, false);
    assert.equal(out.json.projection.ended, true);
  });
});

describe('buildExport: grades', () => {
  function graded() {
    const g = new GradeStore();
    const snap = { speaker_key: 'spk_ALDER', speaker_label: 'Alder', verdict: 'TRUE', claim: 'c' };
    g.save(SESSION, 'vrd_true', { speaker_ok: true, verdict_ok: true, source_ok: true, note: 'private note' }, snap);
    g.save(SESSION, 'vrd_pre', { speaker_ok: true, verdict_ok: false, source_ok: null, note: '' }, snap);
    return g.list(SESSION);
  }

  test('a measured figure goes in, as counts; review notes never do', () => {
    const out = buildExport({ ...base, events, grades: graded() });
    const acc = out.json.methodology.accuracy!;
    assert.ok(acc);
    assert.equal(acc.overall.verdict.yes, 1);
    assert.ok(!out.html.includes('private note'));
  });

  test('a grade on a claim the file does not show is not counted (vrd_pre is withheld from the public view)', () => {
    const out = buildExport({ ...base, events, grades: graded() });
    assert.equal(out.json.methodology.accuracy!.overall.claims_graded, 1);
  });

  test('grades that all fall on hidden claims leave the figure "not yet measured"', () => {
    const only = graded().filter((g) => g.claim_id === 'vrd_pre');
    assert.equal(buildExport({ ...base, events, grades: only }).json.methodology.accuracy, null);
  });
});

describe('buildExport: a session still in progress', () => {
  const running = events.filter((e) => e.type !== 'session.ended');

  test('is cut with the broadcast delay, so the file cannot spoil the video', () => {
    const out = buildExport({ ...base, events: running, nowMs: START_MS + (60 + 45) * 1000, delayS: 45 });
    assert.equal(out.cut, true);
    assert.equal(out.json.projection.revealed_to, 60);
    for (const t of out.json.projection.turns) for (const u of t.utterances) assert.ok(u.media_ts_end <= 60);
    assert.ok(out.json.projection.counts.utterances < 15);
    assert.equal(out.json.projection.ended, false);
  });

  test('delay 0 exports everything so far', () => {
    const out = buildExport({ ...base, events: running, nowMs: START_MS + 105_000, delayS: 0 });
    assert.equal(out.cut, false);
    assert.equal(out.json.projection.counts.utterances, 15);
  });

  test('before the session starts, nothing is exported but the page still builds', () => {
    const out = buildExport({ ...base, events: running.filter((e) => e.type !== 'session.started'), delayS: 45 });
    assert.equal(out.json.projection.counts.utterances, 0);
  });
});

describe('buildExport: hostile content', () => {
  test('markup in a claim cannot break out of the inlined JSON, and `$` sequences survive intact', () => {
    const hostile = events.map((e) =>
      e.id === 'vrd_true'
        ? ({ ...e, payload: { ...(e.payload as object), claim: '</script><script>alert(1)</script> <!-- $& $1 $` $\' ' } } as Envelope)
        : e,
    );
    const out = buildExport({ ...base, events: hostile });
    assert.ok(!out.html.includes('</script><script>alert(1)'), 'the literal never appears');
    assert.equal(inlineData(out.html).projection.turns.length, out.json.projection.turns.length);
    const claim = JSON.stringify(inlineData(out.html)).includes('$& $1 $`');
    assert.ok(claim, '$ sequences are not interpreted by String.replace');
    assert.equal(out.html.match(/<script id="poptruth-data"/g)!.length, 1);
  });

  test('a session title with markup is escaped in <title>', () => {
    const titled = events.map((e) => (e.type === 'session.created' ? ({ ...e, payload: { ...(e.payload as object), title: '<b>"x"</b>' } } as Envelope) : e));
    const out = buildExport({ ...base, events: titled });
    assert.match(out.html, /<title>&lt;b&gt;&quot;x&quot;&lt;\/b&gt; — PopTruth log<\/title>/);
  });

  test('jsonForScript escapes < and line separators', () => {
    const text = jsonForScript({ a: '</script>', b: `x${String.fromCharCode(0x2028)}y` });
    assert.ok(!text.includes('<'));
    assert.ok(!text.includes(String.fromCharCode(0x2028)));
    assert.deepEqual(JSON.parse(text), { a: '</script>', b: `x${String.fromCharCode(0x2028)}y` });
  });
});

describe('ReadOnlyEventLog', () => {
  test('reads a session database the way the store wrote it, and lists sessions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ro-'));
    try {
      const path = join(dir, 'session.db');
      const store = new SqliteEventLogStore(path);
      for (const e of events) store.append(e);

      const ro = new ReadOnlyEventLog(path);
      assert.deepEqual(ro.getEvents(SESSION), store.getEvents(SESSION));
      assert.equal(ro.getEvents(SESSION, { from_seq: 10 })[0]!.seq, 10);
      assert.equal(ro.getEvents(SESSION, { type: 'verdict' }).length, 9);
      const [s] = ro.listSessions();
      assert.equal(s!.session_id, SESSION);
      assert.equal(s!.title, 'Riverbend mayoral debate');
      assert.equal(s!.ended, true);
      assert.equal(s!.event_count, events.length);

      // Still sees what a live writer appends afterwards.
      store.append({ ...events[events.length - 1]!, id: 'evt_extra', seq: events.length + 1 } as Envelope);
      assert.equal(ro.getEvents(SESSION).length, events.length + 1);
      ro.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cannot create or write a database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ro-'));
    try {
      assert.throws(() => new ReadOnlyEventLog(join(dir, 'missing.db')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildExport: publisher marks', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';
  /** A mark service that has one host cached and never fetches. */
  const marks = {
    hostOf: (u: string) => {
      try {
        return new URL(u).hostname;
      } catch {
        return null;
      }
    },
    warm: () => assert.fail('an export never warms a mark'),
    get: () => assert.fail('an export never fetches a mark'),
    cachedDataUri: (u: string) => ((marks.hostOf(u) ?? u) === 'records.example.org' ? PNG : null),
    handle: async () => false,
  };

  test('a cached mark travels as a data: URI keyed by host; a host with none is simply absent', () => {
    const out = buildExport({ ...base, events, marks });
    assert.deepEqual(out.json.mark_data, { 'records.example.org': PNG });
    assert.deepEqual(inlineData(out.html).mark_data, { 'records.example.org': PNG });
  });

  test('without a mark service the map is empty, and the static HTML still has no <img> or <link>', () => {
    const none = buildExport({ ...base, events });
    assert.deepEqual(none.json.mark_data, {});
    for (const html of [none.html, buildExport({ ...base, events, marks }).html]) {
      assert.ok(!/<img\b/i.test(html));
      assert.ok(!/<link\b/i.test(html), 'the empty-icon link is dropped too');
      assert.match(html, /img-src data:;/);
    }
  });
});
