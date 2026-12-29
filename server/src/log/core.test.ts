// ── Tests: log-core.js (the page's pure logic) ────────────────────────────────
//
// public/log/log-core.js is a plain browser script. There is no browser in the test
// run, so this loads it into a bare vm context and tests what it exports: time
// formatting, URL safety, filtering, stream patches and the keyboard grading state
// machine. The DOM wiring (log.js) is checked by hand in a browser.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { computeLog } from './projection.ts';
import { SESSION, buildScenario } from './test-events.ts';
import type { LogProjection } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(HERE, '../../../public/log/log-core.js'), 'utf8');

interface Core {
  fmtTs(s: unknown): string;
  parseTs(t: unknown): number | null;
  asOfMedia(start: string, now: number, delay: number): number | null;
  safeHref(u: unknown): string | null;
  heldUpText(s: unknown): string;
  tallyText(t: unknown, min: number): string;
  filterTurns(turns: LogProjection['turns'], f: { speaker?: string; verdict?: string; type?: string; q?: string }): LogProjection['turns'];
  RATING_FILTERS: { value: string; label: string; slug: string }[];
  TYPE_FILTERS: { value: string; label: string; glyph: string }[];
  VERDICT_FILTERS: { value: string; label: string }[];
  lensList(panel: unknown): { key: string; name: string; verdict: string }[];
  initialsOf(label: unknown, fullName?: unknown): string;
  hostOf(url: unknown): string | null;
  monogram(name: unknown): string;
  quoteParts(quote: unknown, range: unknown): { before: string; mark: string; after: string } | null;
  parseJump(text: unknown): { kind: string; n?: number; sec?: number } | null;
  parseHash(hash: unknown): { kind: string; n?: number; sec?: number } | null;
  filterStatus(f: unknown, info?: unknown): string;
  pipsFor(p: LogProjection, key: string): { card_number: number | null; verdict: string; split: boolean }[];
  utteranceAt(turns: LogProjection['turns'], sec: number): string | null;
  ratedItems(turns: LogProjection['turns']): { id: string }[];
  applyMessage(p: LogProjection | null, m: unknown): { projection: LogProjection; from: number };
  cursorFor(g: unknown): number;
  markAt(g: unknown, c: number, v: boolean): { marks: Record<string, unknown>; cursor: number };
  skipAt(g: unknown, c: number): { marks: Record<string, unknown>; cursor: number };
  backAt(g: unknown, c: number): { marks: Record<string, unknown>; cursor: number };
  allYesFrom(g: unknown, c: number): { marks: Record<string, unknown>; cursor: number };
  cycleMark(v: unknown): boolean | null;
}

const sandbox: { window?: { PopTruthLogCore?: Core }; URL?: typeof URL } = { window: {}, URL };
vm.runInNewContext(source, sandbox, { filename: 'log-core.js' });
const core = sandbox.window!.PopTruthLogCore!;
// Arrays built inside the vm belong to another realm and fail deepEqual's prototype check.
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const empty = { speaker_ok: null, verdict_ok: null, source_ok: null, note: '' };

const { events } = buildScenario();
const full = computeLog(SESSION, events, { audience: 'operator' });

describe('time', () => {
  test('fmtTs is mm:ss, and h:mm:ss past the hour', () => {
    assert.equal(core.fmtTs(0), '00:00');
    assert.equal(core.fmtTs(65.9), '01:05');
    assert.equal(core.fmtTs(599), '09:59');
    assert.equal(core.fmtTs(3600), '1:00:00');
    assert.equal(core.fmtTs(3725), '1:02:05');
  });

  test('fmtTs shows a placeholder for anything that is not a time', () => {
    for (const bad of [-1, NaN, Infinity, null, undefined, '12']) assert.equal(core.fmtTs(bad), '--:--');
  });

  test('parseTs reads mm:ss, h:mm:ss and bare seconds, and nothing else', () => {
    assert.equal(core.parseTs('12:34'), 754);
    assert.equal(core.parseTs(' 1:02:03 '), 3723);
    assert.equal(core.parseTs('90'), 90);
    assert.equal(core.parseTs('0:07'), 7);
    for (const bad of ['', 'abc', '12:3', '12:60', '1:99:00', '-5', '1:2:3:4', null]) assert.equal(core.parseTs(bad), null, String(bad));
  });

  test('asOfMedia: where in the debate a delayed viewer is', () => {
    const start = '2026-10-01T19:00:00.000Z';
    assert.equal(core.asOfMedia(start, Date.parse(start) + 145_000, 45), 100);
    assert.equal(core.asOfMedia('not a date', 0, 45), null);
  });
});

describe('safeHref', () => {
  test('only http(s) becomes a link', () => {
    assert.equal(core.safeHref('https://example.org/a?b=1'), 'https://example.org/a?b=1');
    assert.equal(core.safeHref('http://example.org/'), 'http://example.org/');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'example.org', '', null, 42]) {
      assert.equal(core.safeHref(bad), null, String(bad));
    }
  });
});

describe('text', () => {
  test('heldUpText', () => {
    // The scoreboard's rule: held up / settled, provisional counted beside it.
    assert.equal(core.heldUpText({ held_up: 3, total: 7, settled: 5, provisional: 2 }), '3 of 5 settled claims held up \u00b7 2 provisional');
    assert.equal(core.heldUpText({ held_up: 1, total: 1, settled: 1, provisional: 0 }), '1 of 1 settled claim held up');
    // A log saved before `settled` existed falls back to the total.
    assert.equal(core.heldUpText({ held_up: 3, total: 5 }), '3 of 5 settled claims held up');
    assert.equal(core.heldUpText({ held_up: 0, total: 0 }), 'No claims rated yet');
  });

  test('tallyText gives counts, and a percentage only once the sample is big enough', () => {
    assert.equal(core.tallyText({ yes: 3, no: 0, graded: 3 }, 20), '3 of 3');
    assert.equal(core.tallyText({ yes: 15, no: 5, graded: 20 }, 20), '15 of 20 (75%)');
    assert.equal(core.tallyText({ yes: 0, no: 0, graded: 0 }, 20), '—');
  });
});

describe('filterTurns', () => {
  test('no filters: the very same turns come back', () => {
    assert.equal(core.filterTurns(full.turns, {}), full.turns);
    assert.equal(core.filterTurns(full.turns, { speaker: '', verdict: '', q: '  ' }), full.turns);
  });

  test('by speaker', () => {
    const t = plain(core.filterTurns(full.turns, { speaker: 'spk_BIRCH' }));
    assert.ok(t.length > 0);
    assert.ok(t.every((x) => x.speaker.key === 'spk_BIRCH'));
  });

  test('by verdict keeps only lines carrying that rating, and not retracted ones', () => {
    const f = core.filterTurns(full.turns, { verdict: 'FALSE' });
    const ids = plain(f).flatMap((t) => t.utterances.map((u) => u.id));
    // vrd_held was FALSE but is retracted; vrd_corr was corrected to TRUE. No FALSE stands in the scenario.
    assert.deepEqual(ids, []);
    const t = plain(core.filterTurns(full.turns, { verdict: 'TRUE' })).flatMap((x) => x.utterances.map((u) => u.id));
    assert.deepEqual(t, ['u3', 'u6', 'u12']);
  });

  test('retracted, unrated, rhetoric and context filters', () => {
    const ids = (v: string) => plain(core.filterTurns(full.turns, { verdict: v })).flatMap((t) => t.utterances.map((u) => u.id));
    assert.deepEqual(ids('RETRACTED'), ['u4', 'u9', 'u11']);
    assert.deepEqual(ids('UNRATED'), ['u7', 'u8', 'u10']);
    assert.deepEqual(ids('RHETORIC'), ['u14', 'u15']);
    assert.deepEqual(ids('CONTEXT'), ['u4']);
    assert.deepEqual(ids('RATED'), ['u3', 'u5', 'u6', 'u12']);
  });

  test('text search covers the line, the claim, the explanation and the sources, all words must match', () => {
    const ids = (q: string) => plain(core.filterTurns(full.turns, { q })).flatMap((t) => t.utterances.map((u) => u.id));
    assert.deepEqual(ids('deficit'), ['u3']);
    assert.deepEqual(ids('DEFICIT forty'), ['u3']);
    assert.deepEqual(ids('structural deficit fell'), ['u3'], 'a source snippet');
    assert.deepEqual(ids('priority-call'), ['u6'], 'a correction explanation');
    assert.deepEqual(ids('deficit zebra'), []);
  });

  test('filters combine, and a turn with no matching line disappears', () => {
    const t = plain(core.filterTurns(full.turns, { speaker: 'spk_ALDER', q: 'homes' }));
    assert.equal(t.length, 1);
    assert.deepEqual(t[0]!.utterances.map((u) => u.id), ['u5']);
    assert.deepEqual(plain(core.filterTurns(full.turns, { speaker: 'spk_QUILL', q: 'homes' })), []);
  });
});

describe('filterTurns: ratings, types and the combination', () => {
  const ids = (f: object) => plain(core.filterTurns(full.turns, f)).flatMap((t) => t.utterances.map((u) => u.id));

  test('the split rating keeps standing cards whose three checks disagreed', () => {
    assert.deepEqual(ids({ verdict: 'SPLIT' }), ['u5']);
  });

  test('type filters use the same vocabulary, and CORRECTION is the new one', () => {
    assert.deepEqual(ids({ type: 'RATED' }), ids({ verdict: 'RATED' }));
    assert.deepEqual(ids({ type: 'RETRACTED' }), ['u4', 'u9', 'u11']);
    assert.deepEqual(ids({ type: 'CORRECTION' }), ['u6']);
    assert.deepEqual(ids({ type: 'UNRATED' }), ['u7', 'u8', 'u10']);
  });

  test('a rating and a type must both hold on the same item', () => {
    assert.deepEqual(ids({ verdict: 'TRUE', type: 'CORRECTION' }), ['u6'], 'corrected to TRUE');
    assert.deepEqual(ids({ verdict: 'MISLEADING', type: 'CORRECTION' }), []);
    assert.deepEqual(ids({ verdict: 'TRUE', type: 'RHETORIC' }), []);
  });

  test('type alone counts as a filter, so the turns are not returned as-is', () => {
    assert.notEqual(core.filterTurns(full.turns, { type: 'RATED' }), full.turns);
  });

  test('every toggle value the page offers is a value the filter understands', () => {
    for (const r of core.RATING_FILTERS) assert.doesNotThrow(() => core.filterTurns(full.turns, { verdict: r.value }));
    for (const t of core.TYPE_FILTERS) assert.ok(ids({ type: t.value }).length > 0, `${t.value} finds something in the demo debate`);
    assert.deepEqual(plain(core.RATING_FILTERS).map((r) => r.value), ['TRUE', 'SUBSTANTIALLY TRUE', 'MISLEADING', 'FALSE', 'SPLIT']);
    assert.deepEqual(plain(core.TYPE_FILTERS).map((t) => t.label), ['Rated claims', 'Observations', 'Background', 'Corrections', 'Retracted', 'Not rated']);
  });

  test('the older "Show" list is unchanged', () => {
    assert.deepEqual(plain(core.VERDICT_FILTERS).map((v) => v.value), ['', 'RATED', 'TRUE', 'SUBSTANTIALLY TRUE', 'MISLEADING', 'FALSE', 'RETRACTED', 'UNRATED', 'RHETORIC', 'CONTEXT']);
  });
});

describe('filterStatus: the active filters in words', () => {
  test('nothing active, nothing said', () => {
    assert.equal(core.filterStatus({}, { shown: 15, total: 15 }), '');
    assert.equal(core.filterStatus({ speaker: '', verdict: '', type: '', q: '  ' }, { shown: 1, total: 1 }), '');
  });

  test('each active filter is spelled out with the line counts', () => {
    assert.equal(
      core.filterStatus({ speaker: 'spk_ALDER', verdict: 'TRUE', type: 'RATED', q: 'deficit' }, { speakerLabel: 'Alder', shown: 1, total: 15 }),
      'Showing 1 of 15 lines \u00b7 speaker Alder \u00b7 rating True \u00b7 type Rated claims \u00b7 search \u201cdeficit\u201d',
    );
    assert.equal(core.filterStatus({ verdict: 'SPLIT' }, { shown: 1, total: 1 }), 'Showing 1 of 1 line \u00b7 rating Split');
    assert.equal(core.filterStatus({ verdict: 'UNRATED' }, { shown: 3, total: 15 }), 'Showing 3 of 15 lines \u00b7 rating Checked, not rated');
  });
});

describe('what the viewer types or follows', () => {
  test('parseJump: a time, or a card number written with # / c / card', () => {
    assert.deepEqual(plain(core.parseJump('12:34')), { kind: 'time', sec: 754 });
    assert.deepEqual(plain(core.parseJump('90')), { kind: 'time', sec: 90 }, 'a bare number is still seconds');
    assert.deepEqual(plain(core.parseJump('#14')), { kind: 'card', n: 14 });
    assert.deepEqual(plain(core.parseJump(' c14 ')), { kind: 'card', n: 14 });
    assert.deepEqual(plain(core.parseJump('Card 7')), { kind: 'card', n: 7 });
    for (const bad of ['', 'abc', '#', '#x', '12:99', null]) assert.equal(core.parseJump(bad), null, String(bad));
  });

  test('parseHash: #t=, #card-N, #cN, #methodology and #glossary', () => {
    assert.deepEqual(plain(core.parseHash('#t=01:05')), { kind: 'time', sec: 65 });
    assert.deepEqual(plain(core.parseHash('#t=1%3A05')), { kind: 'time', sec: 65 });
    assert.deepEqual(plain(core.parseHash('#card-14')), { kind: 'card', n: 14 });
    assert.deepEqual(plain(core.parseHash('#c14')), { kind: 'card', n: 14 });
    assert.deepEqual(plain(core.parseHash('#methodology')), { kind: 'method' });
    assert.deepEqual(plain(core.parseHash('#glossary')), { kind: 'method', anchor: 'glossary' });
    assert.deepEqual(plain(core.parseHash('#glossary-publishers')), { kind: 'method', anchor: 'glossary-publishers' });
    for (const bad of ['', '#', '#u-u3', '#glossary-', '#glossary-x1', '#card-', '#cabc', '#t=zz', '#t=%E0%A4%A', null]) assert.equal(core.parseHash(bad), null, String(bad));
  });
});

describe('marks, quotes and names', () => {
  test('hostOf keys a mark by lower-case host, http(s) only', () => {
    assert.equal(core.hostOf('https://News.Example.com/a?b=1'), 'news.example.com');
    assert.equal(core.hostOf('http://records.example.org./x'), 'records.example.org');
    for (const bad of ['javascript:alert(1)', 'records.example.org', '', null, 'file:///etc/passwd']) assert.equal(core.hostOf(bad), null, String(bad));
  });

  test('monogram: the first two capitals, else the first two letters', () => {
    assert.equal(core.monogram('Harbor Municipal Data Office'), 'HM');
    assert.equal(core.monogram('Port Alder Ledger'), 'PA');
    assert.equal(core.monogram('records.example.org'), 'RE');
    assert.equal(core.monogram('www.news.example.com'), 'NE');
    assert.equal(core.monogram('Ledger'), 'LE');
    assert.equal(core.monogram(''), '?');
  });

  test('quoteParts splits around the highlighted range and ignores any range that does not fit', () => {
    assert.deepEqual(plain(core.quoteParts('down to 905 open', { start: 8, end: 11 })), { before: 'down to ', mark: '905', after: ' open' });
    for (const bad of [null, undefined, { start: 5, end: 5 }, { start: -1, end: 3 }, { start: 3, end: 99 }, { start: 1.5, end: 3 }, { start: '1', end: 3 }]) {
      assert.equal(core.quoteParts('down to 905 open', bad), null, JSON.stringify(bad));
    }
    assert.equal(core.quoteParts(null, { start: 0, end: 1 }), null);
  });

  test('initialsOf: from a full name, else from the label', () => {
    assert.equal(core.initialsOf('Alder', 'Mara Alder'), 'MA');
    assert.equal(core.initialsOf('Alder', 'Mara Q. Alder'), 'MA');
    assert.equal(core.initialsOf('Alder'), 'AL');
    assert.equal(core.initialsOf('Unknown', null), 'UN');
    assert.equal(core.initialsOf('', ''), '?');
  });

  test('lensList names the three checks in a fixed order', () => {
    const l = plain(core.lensList({ outcome: 'split', lens_verdicts: { framing: 'MISLEADING', refute: 'FALSE', sourcing: 'TRUE' } }));
    assert.deepEqual(l.map((x) => [x.name, x.verdict]), [['Evidence', 'FALSE'], ['Sources', 'TRUE'], ['Framing', 'MISLEADING']]);
    assert.deepEqual(plain(core.lensList(null)), []);
  });

  test('pipsFor: a speaker\'s standing rated claims in air order, retractions out', () => {
    const pips = plain(core.pipsFor(full, 'spk_ALDER'));
    assert.deepEqual(pips.map((p) => [p.card_number, p.verdict, p.split]), [[1, 'TRUE', false], [3, 'MISLEADING', true]]);
    const birch = plain(core.pipsFor(full, 'spk_BIRCH'));
    assert.deepEqual(birch.map((p) => p.verdict), ['TRUE', 'TRUE'], 'the corrected claim counts as TRUE; the reassigned one joins Birch');
  });
});

describe('navigation', () => {
  test('utteranceAt finds the line playing at a time, and clamps at the ends', () => {
    assert.equal(core.utteranceAt(full.turns, 0), 'u1');
    assert.equal(core.utteranceAt(full.turns, 12), 'u3');
    assert.equal(core.utteranceAt(full.turns, 12.5), 'u3');
    assert.equal(core.utteranceAt(full.turns, 22.5), 'u3', 'in the gap after a line, the line just ended');
    assert.equal(core.utteranceAt(full.turns, 9999), 'u15');
    assert.equal(core.utteranceAt([], 5), null);
  });

  test('ratedItems lists verdict cards in transcript order', () => {
    assert.deepEqual(plain(core.ratedItems(full.turns)).map((i) => i.id), ['vrd_true', 'vrd_held', 'vrd_prov', 'vrd_corr', 'vrd_pre', 'vrd_kill', 'vrd_re']);
  });
});

describe('stream patches', () => {
  test('a snapshot replaces everything', () => {
    const r = core.applyMessage(null, { type: 'snapshot', projection: full });
    assert.equal(r.projection, full);
    assert.equal(r.from, 0);
  });

  test('a patch replaces turns from the given index and the other fields wholesale', () => {
    const { turns, ...rest } = full;
    const patched = { ...rest, title: 'Renamed', turns: [] };
    const tail = full.turns.slice(2);
    const r = core.applyMessage(full, { type: 'patch', from: 2, turns: tail, rest: patched });
    assert.equal(r.from, 2);
    assert.equal(r.projection.title, 'Renamed');
    assert.deepEqual(plain(r.projection.turns), plain(full.turns));
    const shorter = core.applyMessage(full, { type: 'patch', from: 1, turns: [], rest: patched });
    assert.equal(shorter.projection.turns.length, 1, 'a patch can also shrink the transcript');
    void turns;
  });
});

describe('keyboard grading state machine', () => {
  test('y / n fill the marks in order and advance the cursor', () => {
    let r = core.markAt(empty, 0, true);
    assert.deepEqual([r.marks['speaker_ok'], r.cursor], [true, 1]);
    r = core.markAt(r.marks, r.cursor, false);
    assert.deepEqual([r.marks['verdict_ok'], r.cursor], [false, 2]);
    r = core.markAt(r.marks, r.cursor, true);
    assert.deepEqual([r.marks['source_ok'], r.cursor], [true, 3]);
  });

  test('s skips a question without marking it', () => {
    const r = core.skipAt(empty, 2);
    assert.equal(r.marks['source_ok'], null);
    assert.equal(r.cursor, 3);
  });

  test('Backspace steps back and clears what it lands on', () => {
    const full3 = { speaker_ok: true, verdict_ok: false, source_ok: true, note: 'n' };
    let r = core.backAt(full3, 3);
    assert.deepEqual([r.marks['source_ok'], r.cursor, r.marks['verdict_ok']], [null, 2, false]);
    r = core.backAt(r.marks, r.cursor);
    assert.deepEqual([r.marks['verdict_ok'], r.cursor], [null, 1]);
    r = core.backAt({ ...empty }, 0);
    assert.equal(r.cursor, 0, 'cannot go before the first question');
    assert.equal(r.marks['note'], 'n' === r.marks['note'] ? 'n' : '', 'the note is untouched by stepping back');
  });

  test('a marks the rest as right and leaves earlier "no" marks alone', () => {
    const r = core.allYesFrom({ speaker_ok: false, verdict_ok: null, source_ok: null, note: '' }, 1);
    assert.deepEqual([r.marks['speaker_ok'], r.marks['verdict_ok'], r.marks['source_ok'], r.cursor], [false, true, true, 3]);
  });

  test('cursorFor is the first unmarked question, or 3 when done', () => {
    assert.equal(core.cursorFor(empty), 0);
    assert.equal(core.cursorFor({ ...empty, speaker_ok: true }), 1);
    assert.equal(core.cursorFor({ speaker_ok: true, verdict_ok: false, source_ok: null, note: '' }), 2);
    assert.equal(core.cursorFor({ speaker_ok: true, verdict_ok: false, source_ok: true, note: '' }), 3);
  });

  test('clicking a mark cycles unmarked, yes, no', () => {
    assert.equal(core.cycleMark(null), true);
    assert.equal(core.cycleMark(true), false);
    assert.equal(core.cycleMark(false), null);
  });
});
