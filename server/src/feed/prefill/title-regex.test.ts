// ── title-regex tests ─────────────────────────────────────────────────────────
//
// Covers all three match strategies ported from service-worker-ex.js, the two
// title shapes named explicitly in the port instructions, the §5 "one name is
// a miss" rule, and the full titles/corpus.json fixture (PRD acceptance 10).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isRegexMiss, parseSpeakersFromTitle, SPEAKER_PARSE_NOISE } from './title-regex.ts';

describe('parseSpeakersFromTitle — the three match strategies', () => {
  test("'N role vs N role' — e.g. '1 Liberal vs 20 Conservatives'", () => {
    assert.deepEqual(parseSpeakersFromTitle('1 Liberal vs 20 Conservatives'), [
      'Liberal',
      'Conservatives',
    ]);
  });

  test("'Name vs N Description' — e.g. 'Dean Withers vs 20 MAGA Women'", () => {
    assert.deepEqual(parseSpeakersFromTitle('Dean Withers vs 20 MAGA Women'), ['Withers', 'Women']);
  });

  test('plain vs split — takes the last non-noise capitalized word from each side', () => {
    assert.deepEqual(parseSpeakersFromTitle('Trump vs Biden Presidential Debate 2024'), [
      'Trump',
      'Biden',
    ]);
  });

  test('plain split also matches "and" and "&"', () => {
    assert.deepEqual(parseSpeakersFromTitle('Newsom and DeSantis Face Off'), ['Newsom', 'Off']);
  });

  test('strips everything after a "|" before matching', () => {
    assert.deepEqual(parseSpeakersFromTitle('Sanders vs Cruz Full Debate | C-SPAN'), ['Sanders', 'Cruz']);
  });

  test('a trailing noise word, even capitalized, is skipped in favor of the word before it', () => {
    assert.ok(SPEAKER_PARSE_NOISE.has('debate'));
    // "Debate" is the last word and capitalized (would otherwise match
    // /^[A-Z]/), but it's noise — the third strategy must walk past it to
    // "Newsom" rather than stopping at the first capitalized word it sees.
    assert.deepEqual(parseSpeakersFromTitle('Harris vs Newsom Debate'), ['Harris', 'Newsom']);
  });

  test('a title of noise words alone matches nothing', () => {
    assert.deepEqual(parseSpeakersFromTitle('Debate vs Debate'), []);
  });

  test('no match on a title with no "vs"/"and"/"&" separator', () => {
    assert.deepEqual(parseSpeakersFromTitle('Town Hall with Governor Newsom'), []);
  });

  test('empty/null/undefined title returns an empty array', () => {
    assert.deepEqual(parseSpeakersFromTitle(''), []);
    assert.deepEqual(parseSpeakersFromTitle(null), []);
    assert.deepEqual(parseSpeakersFromTitle(undefined), []);
  });
});

describe('isRegexMiss — PRD §5: one name is a miss, not a partial win', () => {
  test('zero names is a miss', () => {
    assert.equal(isRegexMiss([]), true);
  });

  test('exactly one name is a miss', () => {
    assert.equal(isRegexMiss(['Harris']), true);
  });

  test('two names is a hit', () => {
    assert.equal(isRegexMiss(['Harris', 'Trump']), false);
  });

  test('more than two names is still a hit', () => {
    assert.equal(isRegexMiss(['Harris', 'Trump', 'Moderator']), false);
  });
});

describe('titles/corpus.json — PRD acceptance 10', () => {
  const corpusPath = fileURLToPath(
    new URL('../../../fixtures/titles/corpus.json', import.meta.url),
  );
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8')) as {
    titles: Array<{ title: string; expectedRoute: 'regex' | 'model'; expectedNames?: string[] }>;
  };

  test('the fixture has at least 20 titles spanning multiple categories', () => {
    assert.ok(corpus.titles.length >= 20, `expected >= 20 titles, got ${corpus.titles.length}`);
    const regexCount = corpus.titles.filter((t) => t.expectedRoute === 'regex').length;
    const modelCount = corpus.titles.filter((t) => t.expectedRoute === 'model').length;
    assert.ok(regexCount >= 2, 'expected at least one regex-routed shape beyond the two named examples');
    assert.ok(modelCount >= 2, 'expected at least one model-routed shape (panel/town hall/solo speech)');
  });

  for (const entry of corpus.titles) {
    test(`routes correctly: ${JSON.stringify(entry.title)}`, () => {
      const names = parseSpeakersFromTitle(entry.title);
      const actualRoute = isRegexMiss(names) ? 'model' : 'regex';
      assert.equal(actualRoute, entry.expectedRoute, `title: ${entry.title}`);
      if (entry.expectedRoute === 'regex') {
        assert.deepEqual(names, entry.expectedNames, `title: ${entry.title}`);
      }
    });
  }
});
