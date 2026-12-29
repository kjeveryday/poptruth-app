// ── ASR vocabulary tests ──────────────────────────────────────────────────────

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RosterEntry } from '../../core/envelope.ts';
import {
  KEYTERM_MAX_COUNT,
  KEYTERM_MAX_TERM_CHARS,
  KEYTERM_MAX_TOTAL_CHARS,
  buildKeyterms,
  parseKeytermsFlag,
} from './keyterms.ts';

const roster: RosterEntry[] = [
  { id: 'spk_MOD', name: 'Moderator', role: 'moderator', bound_diarization_id: null },
  { id: 'spk_KING', name: 'King', full_name: 'Rowan King', role: 'participant', bound_diarization_id: null },
  { id: 'spk_ALNOOR', name: 'Al-Noor', full_name: 'Tariq Al-Noor', role: 'participant', bound_diarization_id: null },
];

test('roster: full names first, then short names; a generic role name is not a term', () => {
  assert.deepEqual(buildKeyterms({ roster }), ['Rowan King', 'Tariq Al-Noor', 'King', 'Al-Noor']);
});

test('order is roster, then --keyterms, then dossier names, then dossier offices', () => {
  const terms = buildKeyterms({
    roster,
    extra: ['Harbor County'],
    people: [{ name: 'Pat Quill', full_name: 'Patricia Quill', office_held: 'County Clerk', office_sought: 'State Treasurer' }],
  });
  assert.deepEqual(terms, [
    'Rowan King', 'Tariq Al-Noor', 'King', 'Al-Noor',
    'Harbor County', 'Patricia Quill', 'Pat Quill', 'County Clerk', 'State Treasurer',
  ]);
});

test('duplicates are dropped case-insensitively, first spelling wins; blanks and sentences are dropped', () => {
  const terms = buildKeyterms({
    roster,
    extra: ['rowan king', '   ', 'x'.repeat(KEYTERM_MAX_TERM_CHARS + 1), 'Harbor   County'],
  });
  assert.deepEqual(terms, ['Rowan King', 'Tariq Al-Noor', 'King', 'Al-Noor', 'Harbor County']);
});

test('the count cap holds and the earliest (highest-priority) terms are the ones kept', () => {
  const extra = Array.from({ length: KEYTERM_MAX_COUNT + 20 }, (_, i) => `Term${String(i).padStart(3, '0')}`);
  const terms = buildKeyterms({ roster, extra });
  assert.equal(terms.length, KEYTERM_MAX_COUNT);
  assert.equal(terms[0], 'Rowan King');
  assert.ok(!terms.includes('Term119'));
});

test('the total-size cap holds', () => {
  const extra = Array.from({ length: 80 }, (_, i) => `${'w'.repeat(40)}${i}`);
  const terms = buildKeyterms({ roster, extra });
  assert.ok(terms.join('').length <= KEYTERM_MAX_TOTAL_CHARS);
  assert.deepEqual(terms.slice(0, 4), ['Rowan King', 'Tariq Al-Noor', 'King', 'Al-Noor']);
});

test('--keyterms parsing: comma separated, trimmed, blanks dropped', () => {
  assert.deepEqual(parseKeytermsFlag(' Harbor County , ,Clean Water Act,'), ['Harbor County', 'Clean Water Act']);
});
