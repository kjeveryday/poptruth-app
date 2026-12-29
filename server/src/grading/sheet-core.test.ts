// ── Tests: sheet-core.js (the grading sheet's pure logic) ─────────────────────
//
// public/grade-sheet/sheet-core.js is a plain browser script, loaded here into a bare
// vm context as core.test.ts does for the log page.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { SHEET_ASSETS_DIR } from './sheet.ts';
import { buildSheetData, type SheetData } from './sheet-data.ts';
import { FLAGS_ID, INTERESTED_ID, SESSION, buildSheetScenario } from './test-events.ts';

type State = {
  format: string;
  v: number;
  session_id: string;
  verdicts: Record<string, Record<string, string>>;
  unrated: Record<string, Record<string, string>>;
  missed: Record<string, { comment?: string }>;
  overall: string;
};
interface Tally { yes: number; no: number; unsure: number; decided: number }
interface Core {
  emptyState(id: string): State;
  readGrades(raw: unknown, sheet: SheetData): { state: State; dropped: number };
  setField(s: State, group: 'verdicts' | 'unrated', id: string, key: string, value: string | null): State;
  setMissed(s: State, line: string, flagged: boolean, comment: string): State;
  hasAnything(s: State): boolean;
  exportFile(s: State, sheet: SheetData, now: Date): Record<string, unknown>;
  summarize(s: State, sheet: SheetData): {
    verdicts: { total: number; started: number; complete: number };
    unrated: { total: number; started: number; complete: number };
    questions: { key: string; tally: Tally }[];
    right_not_to_rate: Tally;
    severity: Record<string, number>;
    rating_changed: number;
    missed: number;
  };
  tallyText(t: Tally): string;
  actionFor(ev: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): string | null;
  afterAnswer(i: number, n: number): number;
  contextRange(lines: SheetData['lines'], ids: string[], before: number, after: number): number[];
  fmtTs(s: unknown): string;
  safeHref(u: unknown): string | null;
  VERDICT_QUESTIONS: { key: string }[];
  KEYS: { keys: string[]; action: string }[];
}

const ctx: { PopTruthSheetCore?: Core } = {};
vm.runInNewContext(readFileSync(join(SHEET_ASSETS_DIR, 'sheet-core.js'), 'utf8'), ctx);
const core = ctx.PopTruthSheetCore!;
const sheet = buildSheetData(SESSION, buildSheetScenario().events);
// Objects from the vm context have a different Object.prototype; compare as JSON.
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

describe('state', () => {
  test('setField adds, replaces and removes; an empty entry disappears', () => {
    let s = core.emptyState(SESSION);
    s = core.setField(s, 'verdicts', FLAGS_ID, 'rating_ok', 'yes');
    s = core.setField(s, 'verdicts', FLAGS_ID, 'comment', 'fine');
    assert.deepEqual(plain(s.verdicts), { [FLAGS_ID]: { rating_ok: 'yes', comment: 'fine' } });
    s = core.setField(s, 'verdicts', FLAGS_ID, 'rating_ok', null);
    s = core.setField(s, 'verdicts', FLAGS_ID, 'comment', '');
    assert.deepEqual(plain(s.verdicts), {});
    assert.equal(core.hasAnything(s), false);
  });

  test('setField never mutates the state it was given', () => {
    const s = core.emptyState(SESSION);
    core.setField(s, 'unrated', INTERESTED_ID, 'right_not_to_rate', 'no');
    assert.deepEqual(plain(s.unrated), {});
  });

  test('missed flags carry an optional comment and unflag cleanly', () => {
    let s = core.setMissed(core.emptyState(SESSION), 'u4', true, '');
    assert.deepEqual(plain(s.missed), { u4: {} });
    s = core.setMissed(s, 'u4', true, 'tax rate claim');
    assert.deepEqual(plain(s.missed), { u4: { comment: 'tax rate claim' } });
    s = core.setMissed(s, 'u4', false, '');
    assert.deepEqual(plain(s.missed), {});
  });
});

describe('readGrades', () => {
  const base = { format: 'poptruth-grades', v: 1, session_id: SESSION };

  test('refuses other files, versions and sessions', () => {
    assert.throws(() => core.readGrades({ hello: 1 }, sheet), /not a PopTruth grades file/);
    assert.throws(() => core.readGrades({ ...base, v: 2 }, sheet), /version 2/);
    assert.throws(() => core.readGrades({ ...base, session_id: 'ses_OTHER' }, sheet), /ses_OTHER/);
  });

  test('keeps known ids and valid values, drops the rest and counts what it dropped', () => {
    const { state, dropped } = core.readGrades(
      {
        ...base,
        verdicts: {
          [FLAGS_ID]: { rating_ok: 'no', speaker_ok: 'maybe', correct_rating: 'MISLEADING', severity: 'catastrophic', comment: 'off', junk: 1 },
          vrd_nope: { rating_ok: 'yes' },
        },
        unrated: { [INTERESTED_ID]: { right_not_to_rate: 'unsure', should_be: 'NOT_A_CLAIM' } },
        missed: { u4: { comment: 'missed' }, u5: true, u999: {} },
        overall: 'run note',
      },
      sheet,
    );
    assert.equal(dropped, 2);
    assert.deepEqual(plain(state.verdicts), { [FLAGS_ID]: { rating_ok: 'no', correct_rating: 'MISLEADING', comment: 'off' } });
    assert.deepEqual(plain(state.unrated), { [INTERESTED_ID]: { right_not_to_rate: 'unsure', should_be: 'NOT_A_CLAIM' } });
    assert.deepEqual(plain(state.missed), { u4: { comment: 'missed' }, u5: {} });
    assert.equal(state.overall, 'run note');
  });

  test('an export reads back to the same state', () => {
    let s = core.emptyState(SESSION);
    for (const q of core.VERDICT_QUESTIONS) s = core.setField(s, 'verdicts', FLAGS_ID, q.key, 'yes');
    s = core.setField(s, 'verdicts', FLAGS_ID, 'severity', 'minor');
    s = core.setField(s, 'unrated', INTERESTED_ID, 'right_not_to_rate', 'no');
    s = core.setMissed(s, 'u2', true, 'budget claim');
    s = { ...s, overall: 'ok' };
    const file = plain(core.exportFile(s, sheet, new Date('2026-10-14T12:00:00Z')));
    assert.equal(file['exported_at'], '2026-10-14T12:00:00.000Z');
    assert.equal(Object.keys(file['items'] as object).length, sheet.items.length);
    assert.deepEqual(plain(core.readGrades(file, sheet)), { state: plain(s), dropped: 0 });
  });
});

describe('summarize', () => {
  test('counts progress and agreement, yes out of yes + no, unsure apart', () => {
    let s = core.emptyState(SESSION);
    for (const q of core.VERDICT_QUESTIONS) s = core.setField(s, 'verdicts', FLAGS_ID, q.key, 'yes');
    s = core.setField(s, 'verdicts', FLAGS_ID, 'correct_rating', 'SUBSTANTIALLY TRUE');
    s = core.setField(s, 'verdicts', 'vrd_true', 'rating_ok', 'no');
    s = core.setField(s, 'verdicts', 'vrd_true', 'correct_rating', 'MISLEADING');
    s = core.setField(s, 'verdicts', 'vrd_true', 'severity', 'on_air_error');
    s = core.setField(s, 'verdicts', 'vrd_prov', 'rating_ok', 'unsure');
    s = core.setField(s, 'unrated', INTERESTED_ID, 'right_not_to_rate', 'yes');
    s = core.setMissed(s, 'u2', true, '');
    const sum = core.summarize(s, sheet);
    assert.equal(sum.verdicts.total, sheet.counts.verdicts);
    assert.deepEqual(plain([sum.verdicts.started, sum.verdicts.complete]), [3, 1]);
    assert.deepEqual(plain([sum.unrated.total, sum.unrated.complete]), [sheet.counts.unrated, 1]);
    const rating = sum.questions.find((q) => q.key === 'rating_ok')!.tally;
    assert.deepEqual(plain(rating), { yes: 1, no: 1, unsure: 1, decided: 2 });
    assert.equal(core.tallyText(rating), '1/2 · 1 unsure');
    assert.equal(sum.rating_changed, 1, 'a correct rating equal to what aired is not a change');
    assert.equal(sum.severity['on_air_error'], 1);
    assert.equal(sum.missed, 1);
    assert.equal(core.tallyText(sum.right_not_to_rate), '1/1');
    assert.equal(core.tallyText(sum.questions.find((q) => q.key === 'extraction_ok')!.tally), '1/1');
  });

  test('nothing graded reads as a dash, not 0/0', () => {
    assert.equal(core.tallyText(core.summarize(core.emptyState(SESSION), sheet).questions[0]!.tally), '—');
  });
});

describe('keys', () => {
  test('number keys and letters answer; modifiers are left to the browser', () => {
    assert.equal(core.actionFor({ key: '1' }), 'answer:yes');
    assert.equal(core.actionFor({ key: 'n' }), 'answer:no');
    assert.equal(core.actionFor({ key: '3' }), 'answer:unsure');
    assert.equal(core.actionFor({ key: 'j' }), 'next');
    assert.equal(core.actionFor({ key: 'c', metaKey: true }), null);
    assert.equal(core.actionFor({ key: 'q' }), null);
    assert.equal(core.afterAnswer(0, 5), 1);
    assert.equal(core.afterAnswer(4, 5), 4);
  });

  test('no key is bound twice', () => {
    const all = core.KEYS.flatMap((k) => k.keys);
    assert.equal(new Set(all).size, all.length);
  });
});

describe('helpers', () => {
  test('contextRange: lines before the first source line and after the last, clipped', () => {
    const at = (id: string): number => sheet.lines.findIndex((l) => l.id === id);
    const span = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, k) => from + k);
    assert.deepEqual(plain(core.contextRange(sheet.lines, ['u8'], 3, 2)), span(at('u8') - 3, at('u8') + 2));
    assert.deepEqual(plain(core.contextRange(sheet.lines, ['u8', 'u9'], 3, 2)), span(at('u8') - 3, at('u9') + 2));
    assert.deepEqual(plain(core.contextRange(sheet.lines, ['u17'], 3, 2)), span(at('u17') - 3, sheet.lines.length - 1));
    assert.deepEqual(plain(core.contextRange(sheet.lines, ['u1'], 3, 2)), [0, 1, 2]);
    assert.deepEqual(plain(core.contextRange(sheet.lines, [], 3, 2)), []);
  });

  test('only http(s) links are links', () => {
    assert.equal(core.safeHref('https://records.example.org/x'), 'https://records.example.org/x');
    assert.equal(core.safeHref('javascript:alert(1)'), null);
    assert.equal(core.fmtTs(3725), '1:02:05');
    assert.equal(core.fmtTs(65.9), '01:05');
  });
});
