// ── replay-log tests ──────────────────────────────────────────────────────────
//
// Synthetic, fictional log payloads in the shape a recorded session has. The tool exists so
// a real log can be re-judged by the current gate and cue rules; these tests pin that it
// reconstructs words faithfully and reports the legacy and current policies side by side.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { UtterancePayload } from '../core/envelope.ts';
import { ExpectedTerms, RosterNameMatcher } from './names.ts';
import { parseRosterSpec, reconstructUtterance, replayGate, replaySpeakers, type LoggedUtterance } from './replay-log.ts';

function payload(
  voice: number,
  text: string,
  start: number,
  end: number,
  mean: number,
  lows: Array<[string, number]> = [],
  suppressed = false,
): UtterancePayload {
  return {
    text,
    speaker: { diarization_id: voice, roster_id: null, label: 'x', binding: 'auto' },
    media_ts_start: start,
    media_ts_end: end,
    asr_confidence: mean,
    low_confidence_spans: lows.map(([word, confidence]) => ({ start: text.indexOf(word), end: text.indexOf(word) + word.length, confidence })),
    suppressed,
  };
}

const roster = parseRosterSpec('Moderator:moderator,King=Rowan King,Al-Noor=Tariq Al-Noor');

const log: LoggedUtterance[] = [
  { seq: 1, payload: payload(0, 'Welcome to the debate. Doctor Al Nour, you have the floor.', 0, 6, 0.95) },
  // Legacy rule suppressed this one for the doubtful name alone.
  { seq: 2, payload: payload(1, 'Thank you. My name is Tariq Al Nur.', 8, 11, 0.93, [['Nur', 0.59]], true) },
  { seq: 3, payload: payload(1, 'Taxes rose 4.7 percent last year.', 12, 15, 0.9, [['4.7', 0.4]], false) },
  { seq: 4, payload: payload(1, 'plain clean words with nothing wrong at all here', 16, 19, 0.98) },
];

test('reconstruct: words inside a logged span get its confidence, the rest reproduce the logged mean', () => {
  const u = reconstructUtterance(log[1]!.payload);
  assert.equal(u.words.length, 8);
  const nur = u.words.find((w) => w.word.startsWith('Nur'))!;
  assert.equal(nur.confidence, 0.59);
  const mean = u.words.reduce((a, w) => a + w.confidence, 0) / u.words.length;
  assert.ok(Math.abs(mean - 0.93) < 1e-9);
  assert.equal(u.diarization_id, 1);
});

test('replayGate: the legacy rule is re-derived, and the current policy is reported beside it', () => {
  const expected = new ExpectedTerms(new RosterNameMatcher(roster));
  const g = replayGate(log, { expected });
  assert.equal(g.total, 4);
  assert.equal(g.logged_suppressed, 1);
  assert.deepEqual(g.legacy_seqs, [2, 3], 'the name, and the numeral');
  assert.equal(g.legacy_proper_noun_only, 1);
  assert.deepEqual(g.current_seqs, [3], 'only the numeral still suppresses');
  assert.deepEqual(g.current_by_rule, { mean: 0, low_share: 0, numeral: 1 });
  assert.equal(g.carried_spans.expected_name, 1);
});

test('replaySpeakers: the cue fires on a suppressed utterance, and the result is contrasted with order-only', () => {
  const s = replaySpeakers(log, roster);
  const reassigned = s.events.filter((e) => e.type === 'speaker.reassigned');
  assert.equal(reassigned.length, 1);
  assert.equal(reassigned[0]!.to, 'Al-Noor');
  assert.equal(reassigned[0]!.basis, 'self_introduction');
  assert.equal(reassigned[0]!.media_ts, 8);
  assert.deepEqual(s.final.map((f) => [f.diarization_id, f.label]), [[0, 'Moderator'], [1, 'Al-Noor']]);
  assert.deepEqual(s.without_cues.map((f) => [f.diarization_id, f.roster_id]), [[0, 'spk_MODERATOR'], [1, 'spk_KING']]);
});

test('parseRosterSpec: name, role and full name, in binding order', () => {
  assert.deepEqual(roster.map((r) => [r.id, r.name, r.role, r.full_name]), [
    ['spk_MODERATOR', 'Moderator', 'moderator', undefined],
    ['spk_KING', 'King', 'participant', 'Rowan King'],
    ['spk_ALNOOR', 'Al-Noor', 'participant', 'Tariq Al-Noor'],
  ]);
  assert.throws(() => parseRosterSpec('A:referee'), /role must be/);
});
