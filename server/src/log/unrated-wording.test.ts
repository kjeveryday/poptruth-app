// Every reason a claim can end unrated has wording a viewer can read. A reason added to the
// vocabulary without a sentence here fails this test, instead of reaching the public log as a
// raw code like `only_self_reported`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CLAIM_UNRATED_REASONS } from '../core/envelope.ts';
import { CLAIM_UNRATED_TEXT, computeLog } from './projection.ts';
import { Log, ROSTER, SESSION } from './test-events.ts';

test('every claim.unrated reason has plain wording in the log projection', () => {
  for (const reason of CLAIM_UNRATED_REASONS) {
    const text = CLAIM_UNRATED_TEXT[reason];
    assert.equal(typeof text, 'string', `no wording for "${reason}"`);
    assert.ok(text.length >= 25, `wording for "${reason}" is too short to be a sentence: ${JSON.stringify(text)}`);
    assert.ok(!text.includes('_'), `wording for "${reason}" leaks a code: ${JSON.stringify(text)}`);
    assert.ok(/[.]$/.test(text), `wording for "${reason}" is not a sentence: ${JSON.stringify(text)}`);
  }
});

test('the map has no entry for a reason that is not in the vocabulary', () => {
  assert.deepEqual(Object.keys(CLAIM_UNRATED_TEXT).sort(), [...CLAIM_UNRATED_REASONS].sort());
});

test('a claim.unrated of each non-duplicate reason reaches the log with that wording, not the code', () => {
  for (const reason of CLAIM_UNRATED_REASONS) {
    if (reason === 'duplicate') continue; // a duplicate is counted on the claim it repeats, never an item of its own
    const L = new Log();
    L.add('session.created', 0, { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
    L.utterance('u1', 10, 14, 1, 'spk_ALDER', 'Alder', 'The city held four hundred and seventy five events.');
    L.add('claim.unrated', 20, {
      claim: 'The city held 475 events',
      speaker_roster_id: 'spk_ALDER',
      source_utterance_ids: ['u1'],
      reason,
    });
    for (const audience of ['operator', 'public'] as const) {
      const p = computeLog(SESSION, L.events, { audience });
      const item = p.turns.flatMap((t) => t.utterances.flatMap((u) => u.items)).find((i) => i.kind === 'unrated');
      assert.ok(item && item.kind === 'unrated', `"${reason}" (${audience}) produced no unrated item`);
      assert.equal(item.reason, CLAIM_UNRATED_TEXT[reason], `"${reason}" (${audience})`);
    }
  }
});
