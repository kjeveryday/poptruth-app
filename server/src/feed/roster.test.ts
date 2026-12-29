import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROSTER_SPEC, parseRosterSpec, rosterSpecFor } from './roster.ts';

const names = (spec: string): string[][] => parseRosterSpec(spec).map((e) => [e.id, e.name, e.full_name ?? '', e.role]);

test('roster spec: name, role and full name, in order', () => {
  assert.deepEqual(names('Moderator:moderator, Avery=Jordan Avery,Al-Noor'), [
    ['spk_MODERATOR', 'Moderator', '', 'moderator'],
    ['spk_AVERY', 'Avery', 'Jordan Avery', 'participant'],
    ['spk_ALNOOR', 'Al-Noor', '', 'participant'],
  ]);
  assert.throws(() => parseRosterSpec('A,,B'), /empty name/);
  assert.throws(() => parseRosterSpec('A:host'), /role must be/);
});

test('roster spec: two people never share an id, in any script', () => {
  const ids = parseRosterSpec('Lee,Lee,Иванов,Петров,!,?').map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[2], 'spk_ИВАНОВ');
});

test('typed names: titles and suffixes go, the surname is shown, the full name is matched', () => {
  assert.equal(
    rosterSpecFor({ participants: ['Dr. Jordan Avery', ' Senator  Riley Cho Jr. '], moderator: 'Sam Ortiz' }),
    'Ortiz:moderator=Sam Ortiz,Avery=Jordan Avery,Cho=Riley Cho',
  );
});

test('typed names: a shared surname shows both full names; blanks and repeats are dropped', () => {
  assert.equal(rosterSpecFor({ participants: ['Ana Lee', 'Bo Lee', '', 'ana lee'] }), 'Moderator:moderator,Ana Lee,Bo Lee');
  assert.equal(rosterSpecFor({ participants: ['', '  '] }), DEFAULT_ROSTER_SPEC);
});

test('typed names: punctuation the spec uses cannot break it', () => {
  const spec = rosterSpecFor({ participants: ['Avery, Jordan: x=y', 'Dr.'] });
  assert.equal(parseRosterSpec(spec).length, 3);
});
