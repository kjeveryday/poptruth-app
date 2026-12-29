// ── Rating normalisation tests ─────────────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENERAL_WORDING,
  GENERIC_RATINGS,
  PUBLISHER_RATINGS,
  RATING_GLOSSARY,
  RATING_PUBLISHERS,
  normaliseRating,
  normaliseRatingText,
} from './ratings.ts';
import { VERDICTS } from '../core/envelope.ts';

describe('normaliseRatingText', () => {
  test('lowercases, strips punctuation and collapses whitespace', () => {
    assert.equal(normaliseRatingText('  Pants on Fire! '), 'pants on fire');
    assert.equal(normaliseRatingText('Half-True'), 'half true');
    assert.equal(normaliseRatingText("It's Missing   Context."), 'its missing context');
  });
});

describe('normaliseRating — generic table', () => {
  const cases: Array<[string, string | null]> = [
    ['True', 'TRUE'],
    ['Correct', 'TRUE'],
    ['Geppetto Checkmark', 'TRUE'],
    ['Mostly True', 'SUBSTANTIALLY TRUE'],
    ['False', 'FALSE'],
    ['Pants on Fire', 'FALSE'],
    ['Pants on Fire!', 'FALSE'],
    ['Four Pinocchios', 'FALSE'],
    ['Two Pinocchios', 'MISLEADING'],
    ['Misleading', 'MISLEADING'],
    ['Missing context', 'MISLEADING'],
    ['Lacks Context', 'MISLEADING'],
    ['Unproven', 'UNVERIFIABLE'],
    ['No evidence', 'UNVERIFIABLE'],
  ];
  for (const [text, expected] of cases) {
    test(`"${text}" → ${expected}`, () => {
      assert.equal(normaliseRating(text), expected);
    });
  }

  test('every table value is one of the five verdicts', () => {
    for (const verdict of GENERIC_RATINGS.values()) {
      assert.ok((VERDICTS as readonly string[]).includes(verdict));
    }
  });
});

describe('normaliseRating — ratings that depend on the publisher', () => {
  test('Mostly False means different things at different publishers', () => {
    assert.equal(normaliseRating('Mostly False', 'politifact.com'), 'MISLEADING');
    assert.equal(normaliseRating('Mostly False', 'snopes.com'), 'FALSE');
  });

  test('a subdomain or a full URL resolves to the same publisher', () => {
    assert.equal(normaliseRating('Mostly False', 'www.politifact.com'), 'MISLEADING');
    assert.equal(normaliseRating('Mostly False', 'https://www.snopes.com/fact-check/x/'), 'FALSE');
  });

  test('Half True is mapped for PolitiFact only', () => {
    assert.equal(normaliseRating('Half True', 'politifact.com'), 'MISLEADING');
    assert.equal(normaliseRating('Half True', 'factdesk.example'), null);
  });

  test('Snopes Mixture is not converted: it could be False or Misleading', () => {
    assert.equal(normaliseRating('Mixture', 'snopes.com'), null);
  });

  test('an unknown or absent publisher gets null for an ambiguous rating', () => {
    assert.equal(normaliseRating('Mostly False', 'factdesk.example'), null);
    assert.equal(normaliseRating('Mostly False', null), null);
    assert.equal(normaliseRating('Mostly False'), null);
  });

  test('a publisher-specific entry does not hide a generic one', () => {
    assert.equal(normaliseRating('False', 'politifact.com'), 'FALSE');
  });
});

describe('normaliseRating — never guesses', () => {
  const unmappable = [
    '',
    '   ',
    'One Pinocchio', // sits between TRUE and MISLEADING; not confidently either
    'Three Pinocchios', // a factual error (FALSE) or badly out of context (MISLEADING)
    'Partly True',
    'Mixed',
    'Satire',
    'Outdated',
    'Miscaptioned',
    'Legend',
    'Opinion',
    'Mostly False and misleading', // no substring matching
    'Not rated',
    'Pants on Fire (but see update)',
  ];
  for (const text of unmappable) {
    test(`"${text}" → null`, () => {
      assert.equal(normaliseRating(text, 'politifact.com'), null);
    });
  }
});

// ── The glossary and the lookup tables cannot drift apart ─────────────────────
//
// The tables are built from RATING_GLOSSARY, the same rows the public methodology page
// shows. These tests pin both directions: what the tables held before they were built
// from the glossary is exactly what they hold now, and every row says what the lookup does.

const sorted = (m: ReadonlyMap<string, string>) => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

describe('the glossary is the table', () => {
  test('GENERIC_RATINGS holds exactly the published conversions', () => {
    const before: Array<[string, string[]]> = [
    ['TRUE', ['true', 'correct', 'accurate', 'correct attribution', 'geppetto checkmark']],
    ['SUBSTANTIALLY TRUE', ['mostly true', 'mostly accurate', 'mostly correct', 'largely true', 'largely accurate']],
    ['FALSE', ['false', 'not true', 'incorrect', 'inaccurate', 'wrong', 'pants on fire', 'fake', 'fabricated', 'misattributed', 'four pinocchios', '4 pinocchios']],
    ['MISLEADING', ['misleading', 'missing context', 'lacks context', 'lacking context', 'needs context', 'out of context', 'two pinocchios', '2 pinocchios']],
    ['UNVERIFIABLE', ['unproven', 'unverified', 'unsupported', 'unsubstantiated', 'no evidence', 'not enough evidence', 'cannot be verified', 'undetermined', 'research in progress']],
    ];
    const expected = new Map(before.flatMap(([v, keys]) => keys.map((k): [string, string] => [k, v])));
    assert.deepEqual(sorted(GENERIC_RATINGS), sorted(expected));
  });

  test('PUBLISHER_RATINGS holds exactly the published conversions', () => {
    assert.deepEqual(
      [...PUBLISHER_RATINGS.entries()].map(([site, t]) => [site, sorted(t)]).sort(([a], [b]) => (a! < b! ? -1 : 1)),
      [
        ['politifact.com', [['half true', 'MISLEADING'], ['mostly false', 'MISLEADING']]],
        ['snopes.com', [['mostly false', 'FALSE']]],
      ],
    );
  });

  test('every phrase on the page converts to the verdict its row shows, at the publisher it is shown under', () => {
    for (const row of RATING_GLOSSARY) {
      for (const phrase of row.phrases) {
        const site = row.only_for_site ?? 'factdesk.example';
        assert.equal(normaliseRating(phrase, site), row.verdict, `${row.publisher}: "${phrase}"`);
        if (row.only_for_site !== null) {
          assert.equal(normaliseRating(phrase, 'factdesk.example'), GENERIC_RATINGS.get(normaliseRatingText(phrase)) ?? null,
            `"${phrase}" is converted for ${row.only_for_site} only`);
        }
      }
    }
  });

  test('every table entry is shown on the page, by exactly one row', () => {
    const owners = (key: string, site: string | null) =>
      RATING_GLOSSARY.filter((r) => r.only_for_site === site && r.phrases.some((p) => normaliseRatingText(p) === key));
    for (const key of GENERIC_RATINGS.keys()) assert.equal(owners(key, null).length, 1, `"${key}"`);
    for (const [site, t] of PUBLISHER_RATINGS) for (const key of t.keys()) assert.equal(owners(key, site).length, 1, `${site} "${key}"`);
  });

  test('a rating shown as not converted is in no table', () => {
    const skipped = RATING_GLOSSARY.filter((r) => r.verdict === null);
    for (const p of ['One Pinocchio', 'Three Pinocchios', 'Mixture']) assert.ok(skipped.some((r) => r.phrases.includes(p)), p);
    for (const row of skipped) {
      for (const phrase of row.phrases) {
        const key = normaliseRatingText(phrase);
        assert.equal(GENERIC_RATINGS.has(key), false, phrase);
        for (const t of PUBLISHER_RATINGS.values()) assert.equal(t.has(key), false, phrase);
      }
    }
  });

  test('every row belongs to a listed publisher, every publisher has rows, and the wording is short', () => {
    const names = new Set(RATING_PUBLISHERS.map((p) => p.name));
    assert.ok(names.has(GENERAL_WORDING));
    for (const row of RATING_GLOSSARY) {
      assert.ok(names.has(row.publisher), row.publisher);
      assert.ok(row.phrases.length > 0 && row.definition !== '' && row.reason !== '');
      // A paraphrase, not a quotation of the publisher's published definition.
      assert.ok(row.definition.length <= 120, `${row.publisher} ${row.phrases[0]}: definition is a paraphrase, kept short`);
    }
    for (const name of names) assert.ok(RATING_GLOSSARY.some((r) => r.publisher === name), name);
  });

  test('the decisions the owner made stand', () => {
    const at = (phrase: string, site: string | null) => normaliseRating(phrase, site);
    assert.equal(at('True', 'politifact.com'), 'TRUE');
    assert.equal(at('Mostly True', 'politifact.com'), 'SUBSTANTIALLY TRUE');
    assert.equal(at('Half True', 'politifact.com'), 'MISLEADING');
    assert.equal(at('Mostly False', 'politifact.com'), 'MISLEADING');
    assert.equal(at('False', 'politifact.com'), 'FALSE');
    assert.equal(at('Pants on Fire', 'politifact.com'), 'FALSE');
    assert.equal(at('Mostly False', 'snopes.com'), 'FALSE');
    assert.equal(at('Mixture', 'snopes.com'), null);
    assert.equal(at('Four Pinocchios', 'washingtonpost.com'), 'FALSE');
    assert.equal(at('Three Pinocchios', 'washingtonpost.com'), null);
    assert.equal(at('Two Pinocchios', 'washingtonpost.com'), 'MISLEADING');
    assert.equal(at('One Pinocchio', 'washingtonpost.com'), null);
  });
});
