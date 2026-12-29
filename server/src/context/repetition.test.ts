// ── Repetition avoidance tests ────────────────────────────────────────────────
//
// prds/context-track.md §4.7, §5, acceptance 5.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeClaimKey } from '../record/dedup.ts';
import { SessionRepetitionIndex, factTextFor } from './repetition.ts';

const SESSION = 'ses_01J8X2A0';

describe('SessionRepetitionIndex — basic seen/note', () => {
  test('a fact never noted has not been seen', () => {
    const index = new SessionRepetitionIndex();
    assert.equal(index.seen(SESSION, 'Voted against the 2021 minimum wage increase'), false);
  });

  test('noting a fact makes it seen', () => {
    const index = new SessionRepetitionIndex();
    const fact = factTextFor('Voted against the 2021 minimum wage increase', 'Cast a no vote on Senate Roll Call Vote No. 53.');
    assert.equal(index.seen(SESSION, fact), false);
    index.note(SESSION, fact, 120);
    assert.equal(index.seen(SESSION, fact), true);
  });

  test('is scoped per session — a different session is unaffected', () => {
    const index = new SessionRepetitionIndex();
    const fact = 'Voted against the 2021 minimum wage increase';
    index.note(SESSION, fact, 120);
    assert.equal(index.seen(SESSION, fact), true);
    assert.equal(index.seen('ses_OTHER', fact), false);
  });
});

// ── Rule 26: reuses normalizeClaimKey() from the session record ─────────────

describe('SessionRepetitionIndex — reuses the record\'s normalisation', () => {
  test('two differently-worded facts that normalise to the same key are treated as the same fact', () => {
    const index = new SessionRepetitionIndex();
    const original = 'Voted against the wage increase measure';
    const reworded = 'Measure wage increase against voted'; // same >=4-char word set, different order/case
    assert.equal(normalizeClaimKey(original), normalizeClaimKey(reworded));

    index.note(SESSION, original, 100);
    assert.equal(index.seen(SESSION, reworded), true);
  });

  test('facts with genuinely different content-word sets are not conflated', () => {
    const index = new SessionRepetitionIndex();
    index.note(SESSION, 'Voted against the wage increase measure', 100);
    assert.equal(index.seen(SESSION, 'Voted for the infrastructure funding package'), false);
  });

  test('documents the known gap inherited from normalizeClaimKey: short numerals/figures vanish', () => {
    // DEDUP-TUNING.md §1: normalizeClaimKey() drops tokens under 4 characters,
    // so two facts differing only in a short dollar figure can collide. This
    // is a real, named limitation of reusing normalizeClaimKey() (rule 26) —
    // asserted here so it stays visible rather than silently assumed away
    // (see repetition.ts's file-header comment for the full accounting of
    // why this is an acceptable trade for this track).
    const index = new SessionRepetitionIndex();
    const twelveMillion = 'Voted against the $12 million cut to the program';
    const eighteenMillion = 'Voted against the $18 million cut to the program';
    assert.equal(normalizeClaimKey(twelveMillion), normalizeClaimKey(eighteenMillion));

    index.note(SESSION, twelveMillion, 100);
    // This documents the gap: a DIFFERENT figure is wrongly treated as the
    // same fact. It is the cost named in the file header, not a bug being
    // silently introduced by this file.
    assert.equal(index.seen(SESSION, eighteenMillion), true);
  });
});

// ── §5 edge case: "at most one bubble per topic per session unless a
//    distinct new fact clears the bar" falls out of fact-level dedup ────────

describe('one bubble per topic per session (falls out of fact-level repetition)', () => {
  test('the same topic recurring with the SAME fact is blocked on every later occurrence', () => {
    const index = new SessionRepetitionIndex();
    const fact = factTextFor(
      'Bill passed the Senate 68-32',
      'The Senate approved the broadband funding bill by a vote of 68 to 32.',
    );

    // Simulates the topic "broadband funding" recurring three times across a
    // session, each time producing a candidate about the same underlying
    // fact — only the first should ever have cleared repetition.
    assert.equal(index.seen(SESSION, fact), false);
    index.note(SESSION, fact, 300);

    assert.equal(index.seen(SESSION, fact), true); // 2nd occurrence, same topic
    assert.equal(index.seen(SESSION, fact), true); // 3rd occurrence, same topic
    assert.equal(index.countFor(SESSION), 1);
  });

  test('the same topic recurring with a DISTINCT new fact is not blocked — acceptance 7\'s counterpart', () => {
    const index = new SessionRepetitionIndex();
    const firstFact = 'Bill passed the Senate 68-32 in March';
    const secondFact = 'Bill signed into law by the governor in April';

    index.note(SESSION, firstFact, 300);
    assert.equal(index.seen(SESSION, firstFact), true);
    // A genuinely new fact about the same recurring topic clears the bar.
    assert.equal(index.seen(SESSION, secondFact), false);
    index.note(SESSION, secondFact, 900);
    assert.equal(index.countFor(SESSION), 2);
  });
});

// ── Acceptance 5 ───────────────────────────────────────────────────────────────

describe('acceptance 5: a fact already aired does not air again when the topic recurs', () => {
  test('note() then a later seen() call for the same fact text returns true', () => {
    const index = new SessionRepetitionIndex();
    const fact = factTextFor(
      'Voted against the 2021 minimum wage increase',
      'Cast a no vote on Senate Roll Call Vote No. 53, recorded March 5, 2021.',
    );
    index.note(SESSION, fact, 1200);
    // The topic ("federal minimum wage") recurs later in the session; the
    // same fact is retrieved and selected again.
    assert.equal(index.seen(SESSION, fact), true);
  });
});

// ── Suppressed candidates never occupy a slot ─────────────────────────────────

describe('SessionRepetitionIndex — only aired facts should be noted', () => {
  test('a fact that was never note()-d does not block a later, different candidate', () => {
    const index = new SessionRepetitionIndex();
    // A candidate was considered but never aired (e.g. suppressed by the
    // policy engine) — the caller must not call note() for it. Nothing here
    // enforces that (it's the caller's responsibility), but this test
    // documents the expected usage: seen() before note() is always false.
    assert.equal(index.seen(SESSION, 'A candidate that was never aired'), false);
  });
});

// ── Ops helpers ────────────────────────────────────────────────────────────────

describe('SessionRepetitionIndex — ops helpers', () => {
  test('countFor and airedFactsFor reflect what has been noted', () => {
    const index = new SessionRepetitionIndex();
    assert.equal(index.countFor(SESSION), 0);
    assert.deepEqual(index.airedFactsFor(SESSION), []);

    index.note(SESSION, 'Voted against the wage increase measure', 10);
    index.note(SESSION, 'Voted for the infrastructure funding package', 20);
    assert.equal(index.countFor(SESSION), 2);
    assert.deepEqual(index.airedFactsFor(SESSION).sort(), [
      'Voted against the wage increase measure',
      'Voted for the infrastructure funding package',
    ]);
  });

  test('clearSession drops a session\'s history', () => {
    const index = new SessionRepetitionIndex();
    index.note(SESSION, 'Voted against the wage increase measure', 10);
    assert.equal(index.seen(SESSION, 'Voted against the wage increase measure'), true);
    index.clearSession(SESSION);
    assert.equal(index.seen(SESSION, 'Voted against the wage increase measure'), false);
    assert.equal(index.countFor(SESSION), 0);
  });
});

describe('factTextFor', () => {
  test('joins headline and detail with a space', () => {
    assert.equal(factTextFor('Headline', 'Detail sentence.'), 'Headline Detail sentence.');
  });
});
