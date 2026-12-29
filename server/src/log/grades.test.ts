// ── Tests: grading store and accuracy ─────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GradeStore, MIN_GRADED_FOR_PERCENTAGE, computeAccuracy, parseMarks } from './grades.ts';
import { SqliteEventLogStore } from '../record/log-store.ts';
import { SESSION, buildScenario } from './test-events.ts';
import type { GradeMarks } from './types.ts';

const none: GradeMarks = { speaker_ok: null, verdict_ok: null, source_ok: null, note: '' };
const snap = (label = 'Alder', key = 'spk_ALDER') => ({ speaker_key: key, speaker_label: label, verdict: 'TRUE', claim: 'A claim' });

describe('GradeStore', () => {
  test('saves three marks and a note, and reads them back', () => {
    const g = new GradeStore();
    g.save('s', 'c1', { speaker_ok: true, verdict_ok: false, source_ok: null, note: ' check the date ' }, snap());
    const row = g.get('s', 'c1')!;
    assert.equal(row.speaker_ok, true);
    assert.equal(row.verdict_ok, false);
    assert.equal(row.source_ok, null);
    assert.equal(row.note, 'check the date', 'note is trimmed');
    assert.equal(row.speaker_label, 'Alder');
    assert.equal(row.verdict, 'TRUE');
  });

  test('saving again updates in place and keeps the original graded_at', () => {
    let t = 0;
    const g = new GradeStore(':memory:', () => new Date(Date.UTC(2026, 9, 1, 0, 0, t++)));
    g.save('s', 'c1', { ...none, speaker_ok: true }, snap());
    const first = g.get('s', 'c1')!;
    g.save('s', 'c1', { ...none, speaker_ok: true, verdict_ok: true }, snap());
    const second = g.get('s', 'c1')!;
    assert.equal(g.list('s').length, 1);
    assert.equal(second.verdict_ok, true);
    assert.equal(second.graded_at, first.graded_at);
    assert.notEqual(second.updated_at, first.updated_at);
  });

  test('clearing every mark and the note removes the row, so a stray key never counts as graded', () => {
    const g = new GradeStore();
    g.save('s', 'c1', { ...none, verdict_ok: true }, snap());
    assert.equal(g.save('s', 'c1', none, snap()), null);
    assert.equal(g.get('s', 'c1'), null);
    assert.deepEqual(g.list('s'), []);
  });

  test('a note alone is kept (a reviewer can flag a claim without marking it)', () => {
    const g = new GradeStore();
    g.save('s', 'c1', { ...none, note: 'ask the desk' }, snap());
    assert.equal(g.get('s', 'c1')!.note, 'ask the desk');
  });

  test('sessions are separate', () => {
    const g = new GradeStore();
    g.save('s1', 'c1', { ...none, verdict_ok: true }, snap());
    assert.equal(g.list('s2').length, 0);
  });

  test('persists to a file of its own, apart from the event log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grades-'));
    try {
      const gradesPath = join(dir, 'grades.db');
      const eventsPath = join(dir, 'events.db');
      const events = new SqliteEventLogStore(eventsPath);
      const { events: scenario } = buildScenario();
      for (const e of scenario) events.append(e);
      const before = events.getEvents(SESSION);

      const g = new GradeStore(gradesPath);
      g.save(SESSION, 'vrd_true', { speaker_ok: true, verdict_ok: true, source_ok: true, note: '' }, snap());
      g.close();

      assert.ok(existsSync(gradesPath));
      assert.deepEqual(events.getEvents(SESSION), before, 'the event log is exactly as it was');
      assert.equal(new GradeStore(gradesPath).list(SESSION).length, 1, 'and the grade survived a reopen');
      events.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseMarks', () => {
  test('accepts true/false/null and a short note', () => {
    assert.deepEqual(parseMarks({ speaker_ok: true, verdict_ok: false, source_ok: null, note: 'x' }), {
      speaker_ok: true, verdict_ok: false, source_ok: null, note: 'x',
    });
    assert.deepEqual(parseMarks({}), none);
  });

  test('rejects anything that is not yes, no or unmarked', () => {
    assert.equal(parseMarks({ speaker_ok: 'yes' }), null);
    assert.equal(parseMarks({ verdict_ok: 1 }), null);
    assert.equal(parseMarks({ note: 5 }), null);
    assert.equal(parseMarks({ note: 'x'.repeat(2001) }), null);
    assert.equal(parseMarks(null), null);
    assert.equal(parseMarks('nope'), null);
  });
});

describe('computeAccuracy', () => {
  function rows(spec: [claim: string, label: string, sp: boolean | null, vd: boolean | null, so: boolean | null][]) {
    const g = new GradeStore();
    for (const [claim, label, speaker_ok, verdict_ok, source_ok] of spec) {
      g.save('s', claim, { speaker_ok, verdict_ok, source_ok, note: '' }, snap(label, `spk_${label}`));
    }
    return g.list('s');
  }

  test('counts yes / no per mark; unmarked is not graded', () => {
    const a = computeAccuracy('s', rows([
      ['c1', 'Alder', true, true, true],
      ['c2', 'Alder', true, false, null],
      ['c3', 'Birch', false, true, false],
    ]), 10);
    assert.equal(a.claims_total, 10);
    assert.equal(a.overall.claims_graded, 3);
    assert.deepEqual(a.overall.speaker, { yes: 2, no: 1, graded: 3, pct: 2 / 3 });
    assert.deepEqual(a.overall.verdict, { yes: 2, no: 1, graded: 3, pct: 2 / 3 });
    assert.deepEqual(a.overall.source, { yes: 1, no: 1, graded: 2, pct: 0.5 });
  });

  test('per speaker, using the attribution the grader saw', () => {
    const a = computeAccuracy('s', rows([
      ['c1', 'Alder', true, true, true],
      ['c2', 'Alder', true, false, null],
      ['c3', 'Birch', false, true, false],
    ]), 3);
    assert.deepEqual(a.by_speaker.map((s) => s.label), ['Alder', 'Birch']);
    assert.deepEqual(a.by_speaker[0]!.verdict, { yes: 1, no: 1, graded: 2, pct: 0.5 });
    assert.deepEqual(a.by_speaker[1]!.speaker, { yes: 0, no: 1, graded: 1, pct: 0 });
  });

  test('a note-only grade is not a graded claim', () => {
    const g = new GradeStore();
    g.save('s', 'c1', { ...none, note: 'hm' }, snap());
    const a = computeAccuracy('s', g.list('s'), 5);
    assert.equal(a.overall.claims_graded, 0);
    assert.equal(a.overall.verdict.pct, null);
  });

  test('nothing graded is null percentages, never zero', () => {
    const a = computeAccuracy('s', [], 7);
    assert.equal(a.overall.claims_graded, 0);
    assert.equal(a.overall.speaker.pct, null);
    assert.deepEqual(a.by_speaker, []);
  });

  test('carries the minimum sample for quoting a percentage', () => {
    assert.equal(computeAccuracy('s', [], 0).min_graded_for_percentage, MIN_GRADED_FOR_PERCENTAGE);
  });
});
