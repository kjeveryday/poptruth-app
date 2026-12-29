// ── DefaultRosterPrefiller (routing) tests ────────────────────────────────────
//
// End-to-end through the public RosterPrefiller interface, offline via
// FakeLlmClient. The "one name is a miss" rule (PRD §5) is unit-tested
// directly on isRegexMiss() in title-regex.test.ts — parseSpeakersFromTitle()
// never actually produces a length-1 array (see that file), so there is no
// real title that exercises it end-to-end here; what matters operationally is
// that the routing predicate treats 1 the same as 0, which is what's tested
// there and relied on by DefaultRosterPrefiller.prefill() below.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FakeLlmClient } from '../../llm/index.ts';
import { DefaultRosterPrefiller } from './index.ts';
import type { PrefillInput } from '../types.ts';

describe('DefaultRosterPrefiller — regex path (rule 26)', () => {
  test('a two-person debate title populates the roster via regex with NO model call made', async () => {
    const fake = new FakeLlmClient([]); // any call here is a bug — nothing scripted to return
    const prefiller = new DefaultRosterPrefiller(fake);

    const input: PrefillInput = { title: '1 Liberal vs 20 Conservatives' };
    const result = await prefiller.prefill(input);

    assert.equal(result.method, 'regex');
    assert.equal(result.roster.length, 2);
    assert.equal(result.roster[0]!.name, 'Liberal');
    assert.equal(result.roster[1]!.name, 'Conservatives');
    // Rule 27: regex results populate `name` only.
    assert.equal(result.roster[0]!.full_name, undefined);
    assert.equal(result.roster[0]!.role, 'participant');
    assert.equal(result.roster[0]!.bound_diarization_id, null);

    // PRD acceptance 10: the model call must never happen on a regex hit.
    assert.equal(fake.callCount, 0);
  });

  test('the Dean Withers shape also skips the model call', async () => {
    const fake = new FakeLlmClient([]);
    const prefiller = new DefaultRosterPrefiller(fake);
    const result = await prefiller.prefill({ title: 'Dean Withers vs 20 MAGA Women' });
    assert.equal(result.method, 'regex');
    assert.deepEqual(
      result.roster.map((r) => r.name),
      ['Withers', 'Women'],
    );
    assert.equal(fake.callCount, 0);
  });

  test('regex-minted roster ids are valid speaker ids and unique', async () => {
    const fake = new FakeLlmClient([]);
    const prefiller = new DefaultRosterPrefiller(fake);
    const result = await prefiller.prefill({ title: 'Harris vs Trump Full Debate' });
    const ids = result.roster.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.match(id, /^spk_/);
  });
});

describe('DefaultRosterPrefiller — model path (rule 28)', () => {
  test('a panel title falls through and returns more than two participants with roles (acceptance 11)', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          participants: [
            { name: 'Harris', full_name: 'Kamala Harris', role: 'participant' },
            { name: 'Ramaswamy', full_name: 'Vivek Ramaswamy', role: 'participant' },
            { name: 'DeSantis', full_name: 'Ron DeSantis', role: 'participant' },
            { name: 'Baier', full_name: 'Bret Baier', role: 'moderator' },
          ],
          confidence: 'HIGH',
        },
      },
    ]);
    const prefiller = new DefaultRosterPrefiller(fake);
    const result = await prefiller.prefill({ title: 'Fox News GOP Debate Panel Discussion' });

    assert.equal(result.method, 'model');
    assert.equal(fake.callCount, 1);
    assert.ok(result.roster.length > 2, `expected more than two participants, got ${result.roster.length}`);
    assert.equal(result.roster.filter((r) => r.role === 'moderator').length, 1);
    assert.equal(result.roster.filter((r) => r.role === 'participant').length, 3);
    for (const entry of result.roster) assert.ok(entry.id.startsWith('spk_'));
  });

  test('zero names from the regex also falls through to the model', async () => {
    const fake = new FakeLlmClient([
      { type: 'success', data: { participants: [{ name: 'Newsom', role: 'participant' }], confidence: 'HIGH' } },
    ]);
    const prefiller = new DefaultRosterPrefiller(fake);
    const result = await prefiller.prefill({ title: 'Town Hall with Governor Newsom' });
    assert.equal(result.method, 'model');
    assert.equal(fake.callCount, 1);
  });

  test('model error returns an empty roster (rule 29)', async () => {
    const fake = new FakeLlmClient([{ type: 'error', error: new Error('network blip') }]);
    const prefiller = new DefaultRosterPrefiller(fake);
    const result = await prefiller.prefill({ title: 'Town Hall with Governor Newsom' });
    assert.deepEqual(result, { roster: [], method: 'empty' });
  });

  test('malformed model output returns an empty roster (rule 29)', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { nonsense: true } }]);
    const prefiller = new DefaultRosterPrefiller(fake);
    const result = await prefiller.prefill({ title: 'Town Hall with Governor Newsom' });
    assert.deepEqual(result, { roster: [], method: 'empty' });
  });

  test('confidence LOW returns an empty roster (rule 29) even with well-formed participants', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { participants: [{ name: 'Newsom', role: 'participant' }], confidence: 'LOW' },
      },
    ]);
    const prefiller = new DefaultRosterPrefiller(fake);
    const result = await prefiller.prefill({ title: 'Town Hall with Governor Newsom' });
    assert.deepEqual(result, { roster: [], method: 'empty' });
  });
});
