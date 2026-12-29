// ── Scoring tests ────────────────────────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { computeTally, pluralityAnswer, scoreAnswer, totalVotes } from './scoring.ts';
import type { PollRecord } from './types.ts';

// ── §4.6 rule 24: plurality ──────────────────────────────────────────────────

describe('pluralityAnswer', () => {
  test('returns the majority choice', () => {
    assert.equal(pluralityAnswer({ True: 412, False: 155 }), 'True');
    assert.equal(pluralityAnswer({ True: 100, False: 300 }), 'False');
  });

  test('an exact tie is null, not an arbitrary pick (§5)', () => {
    assert.equal(pluralityAnswer({ True: 50, False: 50 }), null);
  });

  test('zero votes on both sides is null (§5)', () => {
    assert.equal(pluralityAnswer({ True: 0, False: 0 }), null);
    assert.equal(pluralityAnswer({}), null);
  });

  test('missing keys default to zero', () => {
    assert.equal(pluralityAnswer({ True: 5 }), 'True');
    assert.equal(pluralityAnswer({ False: 5 }), 'False');
  });
});

describe('totalVotes', () => {
  test('sums both choices, treating missing keys as zero', () => {
    assert.equal(totalVotes({ True: 3, False: 4 }), 7);
    assert.equal(totalVotes({}), 0);
    assert.equal(totalVotes({ True: 2 }), 2);
  });
});

// ── §4.3 rule 13 / §4.6 rule 25: correctness mapping ────────────────────────

describe('scoreAnswer', () => {
  test('TRUE is correct only when the audience answered True', () => {
    assert.equal(scoreAnswer('TRUE', 'True'), true);
    assert.equal(scoreAnswer('TRUE', 'False'), false);
  });

  test('FALSE is correct only when the audience answered False', () => {
    assert.equal(scoreAnswer('FALSE', 'False'), true);
    assert.equal(scoreAnswer('FALSE', 'True'), false);
  });

  test('MISLEADING maps to False, same as FALSE (§4.3 rule 13)', () => {
    assert.equal(scoreAnswer('MISLEADING', 'False'), true);
    assert.equal(scoreAnswer('MISLEADING', 'True'), false);
  });

  test('no answer means no correctness verdict — null propagates, never false', () => {
    assert.equal(scoreAnswer('TRUE', null), null);
    assert.equal(scoreAnswer('FALSE', null), null);
  });
});

// ── §4.6 rules 26-27 / acceptance 13: session tally ─────────────────────────

function record(overrides: Partial<PollRecord>): PollRecord {
  return {
    claim_event_id: 'evt_TEST',
    twitch_poll_id: 'pol_TEST',
    claim_text: 'test claim',
    opened_at_media_ts: 100,
    closed_at_wall: '2026-07-30T20:16:12Z',
    votes: { True: 10, False: 5 },
    audience_answer: 'True',
    verdict: 'TRUE',
    audience_correct: true,
    excluded_from_scoring: false,
    ...overrides,
  };
}

describe('computeTally', () => {
  test('zero polls ran all session → no tally, not 0/0 (§5)', () => {
    assert.equal(computeTally([]), null);
  });

  test('excludes cancelled, vetoed, tied, and zero-vote polls (rule 26, acceptance 13)', () => {
    const records: PollRecord[] = [
      record({ claim_event_id: 'e1', audience_correct: true }), // eligible, correct
      record({ claim_event_id: 'e2', audience_correct: false }), // eligible, incorrect
      record({
        claim_event_id: 'e3',
        votes: {},
        audience_answer: null,
        audience_correct: null,
        excluded_from_scoring: true,
        exclusion_reason: 'cancelled',
      }),
      record({
        claim_event_id: 'e4',
        votes: {},
        audience_answer: null,
        audience_correct: null,
        excluded_from_scoring: true,
        exclusion_reason: 'vetoed',
      }),
      record({
        claim_event_id: 'e5',
        votes: { True: 20, False: 20 },
        audience_answer: null,
        audience_correct: null,
        excluded_from_scoring: true,
        exclusion_reason: 'tie',
      }),
      record({
        claim_event_id: 'e6',
        votes: { True: 0, False: 0 },
        audience_answer: null,
        audience_correct: null,
        excluded_from_scoring: true,
        exclusion_reason: 'no_votes',
      }),
    ];

    const tally = computeTally(records);
    assert.ok(tally);
    assert.equal(tally.total, 2, 'only e1 and e2 are eligible');
    assert.equal(tally.correct, 1);
    assert.equal(tally.percentage, 50);
  });

  test('percentage is computed only over eligible polls, to one decimal place', () => {
    const records: PollRecord[] = [
      record({ claim_event_id: 'e1', audience_correct: true }),
      record({ claim_event_id: 'e2', audience_correct: true }),
      record({ claim_event_id: 'e3', audience_correct: false }),
      record({
        claim_event_id: 'e4',
        excluded_from_scoring: true,
        exclusion_reason: 'vetoed',
        audience_correct: null,
        audience_answer: null,
      }),
    ];
    const tally = computeTally(records);
    assert.ok(tally);
    assert.equal(tally.total, 3);
    assert.equal(tally.correct, 2);
    assert.equal(tally.percentage, 66.7);
  });

  test('polls ran but every one was excluded → still no tally, generalizing §5\'s zero-polls rule', () => {
    const records: PollRecord[] = [
      record({
        claim_event_id: 'e1',
        excluded_from_scoring: true,
        exclusion_reason: 'vetoed',
        audience_correct: null,
        audience_answer: null,
      }),
      record({
        claim_event_id: 'e2',
        votes: {},
        excluded_from_scoring: true,
        exclusion_reason: 'no_votes',
        audience_correct: null,
        audience_answer: null,
      }),
    ];
    assert.equal(computeTally(records), null);
  });
});
