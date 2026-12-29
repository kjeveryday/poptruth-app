// ── Name matching tests ───────────────────────────────────────────────────────
//
// Fictional people throughout. The shapes are the ones a real debate produced: a surname
// with an Arabic article that ASR spells three ways, a given name that drifts, and a
// roster where two surnames are one letter apart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RosterEntry } from '../core/envelope.ts';
import { ExpectedTerms, RosterNameMatcher, foldName, parseAliasSpecs, tokenizeNames } from './names.ts';

function entry(id: string, name: string, full: string | undefined, role: RosterEntry['role'] = 'participant'): RosterEntry {
  return { id, name, ...(full ? { full_name: full } : {}), role, bound_diarization_id: null };
}

const ROSTER: RosterEntry[] = [
  entry('spk_MOD', 'Moderator', undefined, 'moderator'),
  entry('spk_KING', 'King', 'Rowan King'),
  entry('spk_ALNOOR', 'Al-Noor', 'Tariq Al-Noor'),
];

const m = new RosterNameMatcher(ROSTER);

test('fold: spellings of one sound collapse to the same key, different names do not', () => {
  assert.equal(foldName('noor'), foldName('nuur'));
  assert.equal(foldName('noor'), foldName('nour'));
  assert.notEqual(foldName('king'), foldName('noor'));
});

test('tokenize: possessives and hyphens are handled, capitalisation is recorded', () => {
  const t = tokenizeNames("Al-Noor's plan, Rowan");
  assert.deepEqual(t.map((x) => x.norm), ['al', 'noor', 'plan', 'rowan']);
  assert.deepEqual(t.map((x) => x.capitalized), [true, true, false, true]);
});

test('every observed variant of one surname matches the same roster entry', () => {
  for (const text of ['Tariq Al Noor', 'Tariq Al Nour', 'Tariq El Nuur', 'Tariq Alnoor', 'Tariq Al-Noor']) {
    const hits = m.findAll(text);
    assert.equal(hits.length, 1, text);
    assert.equal(hits[0]!.roster_id, 'spk_ALNOOR', text);
    assert.equal(hits[0]!.kind, 'full', text);
  }
});

test('a drifting given name still matches when the family name does (Tariq / Tarik)', () => {
  const hits = m.findAll('Tarik Al Noor');
  assert.equal(hits[0]?.roster_id, 'spk_ALNOOR');
});

test('a prefix of the given name matches (Rowan / Rowanne)', () => {
  assert.equal(m.findAll('Rowanne King')[0]?.roster_id, 'spk_KING');
});

test('family name alone matches, with a title and with an article', () => {
  assert.equal(m.findAll('Doctor Al Nour, you have a minute')[0]?.roster_id, 'spk_ALNOOR');
  assert.equal(m.findAll('Congressman King, your response')[0]?.roster_id, 'spk_KING');
});

test('a lower-case common word that equals a surname is not a name', () => {
  assert.deepEqual(m.findAll('he said it was a king-sized problem'), []);
  assert.equal(m.findAll('King-sized problems, said King')[0]?.roster_id, 'spk_KING', 'capitalised, it is');
});

test('a lower-case sound-alike is rejected; the exact spelling is not', () => {
  const loose = new RosterNameMatcher([entry('spk_NUR', 'Nur', 'Omar Nur'), entry('spk_X', 'Ford', 'Dana Ford')]);
  assert.deepEqual(loose.findAll('what she nor did about it'), []);
  assert.equal(loose.findAll('Doctor Nour, welcome')[0]?.roster_id, 'spk_NUR');
  assert.deepEqual(loose.findAll('Nour arrived early'), [], 'short phonetic match with no article, title or given name');
});

test('two roster members cannot both match one fragment: a sound-alike tie matches neither', () => {
  const twins = new RosterNameMatcher([entry('spk_A', 'Stevens', 'Dana Stevens'), entry('spk_B', 'Stephens', 'Lee Stephens')]);
  assert.equal(twins.findAll('Congresswoman Stevens')[0]?.roster_id, 'spk_A', 'exact spelling beats the sound-alike');
  assert.equal(twins.findAll('Congressman Stephens')[0]?.roster_id, 'spk_B');
  assert.deepEqual(twins.findAll('Congressman Stevons'), [], 'close to both, equal to neither: ambiguous');
});

test('two roster members sharing a given name: the bare given name matches neither', () => {
  const dupes = new RosterNameMatcher([entry('spk_A', 'Reed', 'Sam Reed'), entry('spk_B', 'Cole', 'Sam Cole')]);
  assert.deepEqual(dupes.findAll('Sam, go ahead'), []);
  assert.equal(dupes.findAll('Sam Cole, go ahead')[0]?.roster_id, 'spk_B');
});

test('a generic role name has nothing to match', () => {
  assert.deepEqual(m.findAll('the moderator said'), []);
});

test('an operator alias matches exactly and only its own entry', () => {
  const withAlias = new RosterNameMatcher(ROSTER, [{ variant: 'Mr Nuru', roster_id: 'spk_ALNOOR' }]);
  assert.equal(withAlias.findAll('Mr Nuru has the floor')[0]?.roster_id, 'spk_ALNOOR');
  assert.equal(withAlias.findAll('Mr Nuru has the floor')[0]?.kind, 'alias');
  assert.deepEqual(m.findAll('Mr Nuru has the floor'), [], 'without the alias it is not matched');
  const unknown = new RosterNameMatcher(ROSTER, [{ variant: 'Nobody', roster_id: 'spk_NOT_IN_ROSTER' }]);
  assert.deepEqual(unknown.findAll('Nobody'), []);
});

test('--alias specs resolve by id, name or full name; a bad target or shape throws', () => {
  assert.deepEqual(parseAliasSpecs(['Mr Nuru=Al-Noor', 'Rowanne=Rowan King', 'R King=spk_king'], ROSTER), [
    { variant: 'Mr Nuru', roster_id: 'spk_ALNOOR' },
    { variant: 'Rowanne', roster_id: 'spk_KING' },
    { variant: 'R King', roster_id: 'spk_KING' },
  ]);
  assert.throws(() => parseAliasSpecs(['Nuru=Nobody'], ROSTER), /no roster entry is called "Nobody"/);
  assert.throws(() => parseAliasSpecs(['no equals sign'], ROSTER), /expects "variant=roster name"/);
  assert.throws(() => parseAliasSpecs(['=Al-Noor'], ROSTER), /expects/);
});

test('matchAt anchors at the offset and skips a title', () => {
  const text = 'My name is Doctor Tariq Al Nour and I run a clinic.';
  const at = text.indexOf('Doctor');
  assert.equal(m.matchAt(text, at)?.roster_id, 'spk_ALNOOR');
  assert.equal(m.matchAt(text, text.indexOf('and I')), null);
});

test('matches report offsets into the searched text', () => {
  const text = 'Thank you, Rowan King. Next up';
  const hit = m.findAll(text)[0]!;
  assert.equal(text.slice(hit.start, hit.end), 'Rowan King');
});

test('ExpectedTerms: roster variants and supplied keyterms are expected; strangers are not', () => {
  const expected = new ExpectedTerms(m, ['Harbor County', 'Clean Water Act']);
  assert.ok(expected.matches('Tariq Al Nour'));
  assert.ok(expected.matches('Al Nour'));
  assert.ok(expected.matches('Harbor County'));
  assert.ok(expected.matches('harbor'), 'a fragment of a supplied term');
  assert.ok(!expected.matches('Pat Quill'));
  assert.ok(!expected.matches('Democratic'));
});
