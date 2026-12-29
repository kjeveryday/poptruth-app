// ── Tests: importing a grading sheet's grades into the grading file ───────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { GradeStore, computeAccuracy } from '../log/grades.ts';
import { composeNote, gradeMarks, importGrades, parseGradesFile, NOTE_MAX } from './import.ts';
import { FLAGS_ID, INTERESTED_ID, SESSION, buildSheetScenario } from './test-events.ts';

const { events, ids } = buildSheetScenario();
const NOW = new Date('2026-10-14T12:00:00Z');
const file = (verdicts: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  parseGradesFile({ format: 'poptruth-grades', v: 1, session_id: SESSION, verdicts, unrated: {}, missed: {}, overall: '', ...extra }, SESSION);

describe('parseGradesFile', () => {
  test('refuses another session, version or format', () => {
    assert.throws(() => parseGradesFile({ format: 'poptruth-grades', v: 1, session_id: 'ses_OTHER' }, SESSION), /ses_OTHER/);
    assert.throws(() => parseGradesFile({ format: 'poptruth-grades', v: 9, session_id: SESSION }, SESSION), /version 9/);
    assert.throws(() => parseGradesFile([], SESSION), /not a PopTruth grades file/);
  });
});

describe('mapping onto the grades table', () => {
  test('speaker → speaker_ok, rating → verdict_ok, sources → source_ok; unsure is unmarked', () => {
    assert.deepEqual(gradeMarks({ speaker_ok: 'yes', rating_ok: 'no', sources_ok: 'unsure' }), {
      speaker_ok: true,
      verdict_ok: false,
      source_ok: null,
      note: '[grading sheet] sources: unsure',
    });
  });

  test('the note is the comment, then everything the table has no column for', () => {
    assert.equal(
      composeNote({ extraction_ok: 'no', should_air: 'no', correct_rating: 'UNVERIFIABLE', severity: 'on_air_error', comment: '  Wrong claim.  ' }),
      'Wrong claim.\n[grading sheet] claim extracted: no · should air: no · correct rating: UNVERIFIABLE · severity: would be an on-air error',
    );
    assert.equal(composeNote({ speaker_ok: 'yes', comment: 'Fine.' }), 'Fine.');
    assert.equal(composeNote({}), '');
  });
});

describe('importGrades', () => {
  test('writes under the log page claim ids, with the snapshot the log page would take', () => {
    const store = new GradeStore(':memory:', () => NOW);
    const result = importGrades(store, SESSION, events, file({
      [FLAGS_ID]: { speaker_ok: 'yes', rating_ok: 'yes', sources_ok: 'no', comment: 'Second receipt is the claimant.' },
      [ids['c_reassigned']!]: { speaker_ok: 'no', rating_ok: 'yes', sources_ok: 'yes' },
    }));
    assert.deepEqual(result.saved, [FLAGS_ID, ids['c_reassigned']]);
    const g = store.get(SESSION, FLAGS_ID);
    assert.deepEqual(
      g && [g.speaker_ok, g.verdict_ok, g.source_ok, g.note, g.speaker_label, g.verdict],
      [true, true, false, 'Second receipt is the claimant.', 'Alder', 'SUBSTANTIALLY TRUE'],
    );
    assert.equal(store.get(SESSION, ids['c_reassigned']!)?.speaker_label, 'Birch', 'final speaker, as the log page shows it');
    const acc = computeAccuracy(SESSION, store.list(SESSION), 9);
    assert.deepEqual([acc.overall.claims_graded, acc.overall.speaker.yes, acc.overall.source.no], [2, 1, 1]);
    store.close();
  });

  test('never clears a mark: an empty entry is skipped, not saved as nothing', () => {
    const store = new GradeStore(':memory:', () => NOW);
    store.save(SESSION, FLAGS_ID, { speaker_ok: true, verdict_ok: true, source_ok: true, note: 'from the log page' }, {
      speaker_key: 'spk_ALDER', speaker_label: 'Alder', verdict: 'SUBSTANTIALLY TRUE', claim: 'x',
    });
    const result = importGrades(store, SESSION, events, file({ [FLAGS_ID]: { comment: '   ' } }));
    assert.deepEqual(result.skipped, [FLAGS_ID]);
    assert.equal(store.get(SESSION, FLAGS_ID)?.note, 'from the log page');
    store.close();
  });

  test('ids that are not rated claims are reported, not written', () => {
    const store = new GradeStore(':memory:', () => NOW);
    const result = importGrades(store, SESSION, events, file(
      { vrd_nope: { rating_ok: 'yes' }, [INTERESTED_ID]: { rating_ok: 'yes' } },
      { unrated: { [INTERESTED_ID]: { right_not_to_rate: 'yes' } }, missed: { u2: {} } },
    ));
    assert.deepEqual(result.unknown, ['vrd_nope', INTERESTED_ID]);
    assert.deepEqual([result.unrated, result.missed], [1, 1]);
    assert.deepEqual(store.list(SESSION), []);
    store.close();
  });

  test('a note longer than the log page accepts is cut, and reported', () => {
    const store = new GradeStore(':memory:', () => NOW);
    const result = importGrades(store, SESSION, events, file({ [FLAGS_ID]: { rating_ok: 'no', comment: 'x'.repeat(NOTE_MAX + 50) } }));
    assert.deepEqual(result.truncated, [FLAGS_ID]);
    assert.equal(store.get(SESSION, FLAGS_ID)?.note.length, NOTE_MAX);
    store.close();
  });
});
