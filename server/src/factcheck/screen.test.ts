// ── Lexical screen tests ───────────────────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkClaimant,
  extractEntities,
  extractNumbers,
  hasDirectionConflict,
  hasNegation,
  screenPair,
} from './screen.ts';

describe('extractNumbers', () => {
  test('digits, commas, currency and scale words normalise to one canonical figure', () => {
    assert.deepEqual([...extractNumbers('jobs rose by 1,200,000').numbers], ['1200000']);
    assert.deepEqual([...extractNumbers('a $1.2 million deficit').numbers], ['1200000']);
    assert.deepEqual([...extractNumbers('1.2 million people').numbers], ['1200000']);
    assert.deepEqual([...extractNumbers('a deficit of $2 trillion').numbers], ['2000000000000']);
  });

  test('percent forms agree with each other and differ from the plain number', () => {
    assert.deepEqual([...extractNumbers('3.5%').numbers], ['3.5%']);
    assert.deepEqual([...extractNumbers('3.5 percent').numbers], ['3.5%']);
    assert.deepEqual([...extractNumbers('3.5 jobs').numbers], ['3.5']);
  });

  test('number words count; the pronoun "one" does not', () => {
    assert.deepEqual([...extractNumbers('three million voters').numbers], ['3000000']);
    assert.deepEqual([...extractNumbers('a hundred thousand voters').numbers], ['100000']);
    assert.equal(extractNumbers('no one voted for one of them').numbers.size, 0);
  });

  test('bare four-digit years are years, not figures', () => {
    const facts = extractNumbers('since 2022 we added 200,000 jobs');
    assert.deepEqual([...facts.years], ['2022']);
    assert.deepEqual([...facts.numbers], ['200000']);
  });

  test('a dollar amount that looks like a year is a figure', () => {
    const facts = extractNumbers('a $2020 fee');
    assert.equal(facts.years.size, 0);
    assert.deepEqual([...facts.numbers], ['2020']);
  });
});

describe('hasNegation', () => {
  test('detects plain, contracted and apostrophe-less negation', () => {
    assert.equal(hasNegation('he did not vote'), true);
    assert.equal(hasNegation("he didn't vote"), true);
    assert.equal(hasNegation('he didnt vote'), true);
    assert.equal(hasNegation('he never voted'), true);
    assert.equal(hasNegation('he voted'), false);
  });
});

describe('hasDirectionConflict', () => {
  test('opposite directions conflict, synonyms do not', () => {
    assert.equal(hasDirectionConflict('crime rose last year', 'crime fell last year'), true);
    assert.equal(hasDirectionConflict('crime fell last year', 'crime dropped last year'), false);
    assert.equal(hasDirectionConflict('the senate passed it', 'the house passed it'), true);
    assert.equal(hasDirectionConflict('more than 200 jobs', 'fewer than 200 jobs'), true);
  });

  test('a claim mentioning both directions does not veto', () => {
    assert.equal(hasDirectionConflict('prices rose then fell', 'prices fell'), false);
  });
});

describe('extractEntities', () => {
  test('keeps mid-sentence proper nouns and acronyms, drops sentence starts and honorifics', () => {
    const e = extractEntities('Senator Whitmore says Ohio lost GDP growth.');
    assert.deepEqual([...e].sort(), ['gdp', 'ohio', 'whitmore']);
  });

  test('abbreviations do not make the next word a sentence start', () => {
    assert.ok(extractEntities('Sen. Whitmore voted for it').has('whitmore'));
    assert.ok(extractEntities('He said that U.S. Steel closed').has('steel'));
  });

  test('lowercase text yields no entities', () => {
    assert.equal(extractEntities('whitmore says ohio lost jobs').size, 0);
  });

  test('possessives collapse to the name', () => {
    assert.ok(extractEntities('the plan from Whitmore’s office').has('whitmore'));
  });
});

describe('checkClaimant', () => {
  test('a surname is enough when one side is a single token', () => {
    assert.equal(checkClaimant('Dana Cho', 'Cho'), 'confirmed');
    assert.equal(checkClaimant('Cho', 'Rep. Dana Cho'), 'confirmed');
    assert.equal(checkClaimant('Al-Noor', 'Tariq Al-Noor'), 'confirmed');
  });

  test('two full names must agree on two tokens — a shared surname is not enough', () => {
    assert.equal(checkClaimant('Ron Johnson', 'Mike Johnson'), 'mismatch');
    assert.equal(checkClaimant('Ron Johnson', 'Sen. Ron Johnson'), 'confirmed');
  });

  test('a different named claimant is a mismatch', () => {
    assert.equal(checkClaimant('Dana Whitmore', 'Luis Alvarez'), 'mismatch');
    assert.equal(checkClaimant('Dana Whitmore', 'Facebook posts'), 'mismatch');
  });

  test('no claimant, or no speaker, is unknown — not a mismatch', () => {
    assert.equal(checkClaimant('Dana Whitmore', null), 'unknown');
    assert.equal(checkClaimant('Dana Whitmore', '   '), 'unknown');
    assert.equal(checkClaimant(null, 'Dana Whitmore'), 'unknown');
    assert.equal(checkClaimant(undefined, undefined), 'unknown');
  });
});

describe('screenPair', () => {
  const claim = 'Our state has added 200,000 manufacturing jobs since 2022.';

  test('the same assertion in different words passes', () => {
    const r = screenPair(claim, 'Whitmore says the state has added 200,000 manufacturing jobs since 2022.');
    assert.equal(r.pass, true);
    assert.ok(r.content_overlap > 0.7);
  });

  test('a different key number is vetoed', () => {
    const r = screenPair(claim, 'Whitmore says the state has added 150,000 manufacturing jobs since 2022.');
    assert.equal(r.pass, false);
    assert.equal(r.reason, 'number_mismatch');
  });

  test('a number on one side only is vetoed', () => {
    const r = screenPair(claim, 'Whitmore says the state has added many manufacturing jobs since 2022.');
    assert.equal(r.reason, 'number_mismatch');
  });

  test('the same figure written another way still agrees', () => {
    const r = screenPair(
      'Unemployment is 3.5 percent in the county.',
      'The county unemployment rate is 3.5% right now.',
    );
    assert.equal(r.pass, true);
  });

  test('extra context numbers on the longer side are allowed', () => {
    assert.equal(
      screenPair(claim, 'The state has added 200,000 manufacturing jobs since 2022, and 5 new plants.').pass,
      true,
    );
    assert.equal(
      screenPair('The state added 200,000 manufacturing jobs.', 'The state added 200,000 manufacturing jobs and 40,000 retail jobs.').pass,
      true,
    );
  });

  test('negation on one side is vetoed', () => {
    const r = screenPair(claim, 'The state has not added 200,000 manufacturing jobs since 2022.');
    assert.equal(r.reason, 'negation_mismatch');
  });

  test('a flipped direction is vetoed', () => {
    const r = screenPair(
      'Crime in the city rose by 12 percent last year, according to police data.',
      'Crime in the city fell by 12 percent last year, according to police data.',
    );
    assert.equal(r.reason, 'direction_conflict');
  });

  test('different years are vetoed', () => {
    const r = screenPair(
      'The state added 200,000 manufacturing jobs since 2022.',
      'The state added 200,000 manufacturing jobs since 2015.',
    );
    assert.equal(r.reason, 'year_mismatch');
  });

  test('a named entity on one side that the other lacks is vetoed', () => {
    const r = screenPair(
      'My opponent voted for the Brown Highway Bill in the senate.',
      'Whitmore voted for the Smith Highway Bill in the senate.',
    );
    assert.equal(r.reason, 'entity_mismatch');
  });

  test('unrelated claims fail on overlap', () => {
    const r = screenPair(claim, 'Tuition at state universities has risen steadily over the decade.');
    assert.equal(r.pass, false);
    assert.equal(r.reason, 'low_overlap');
  });

  test('a claim with too little substance is refused', () => {
    const r = screenPair('That is wrong.', 'That is wrong, says the state.');
    assert.equal(r.reason, 'claim_too_thin');
  });

  test('overlap is reported even on a veto', () => {
    const r = screenPair(claim, 'The state has not added 200,000 manufacturing jobs since 2022.');
    assert.ok(r.content_overlap > 0.5);
  });
});
