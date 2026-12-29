import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panelDropReason, unratedPayload } from './unrated.ts';
import type { CandidateClaim } from './types.ts';

const CLAIM: CandidateClaim = {
  claim: 'She closed the Eastside clinic in her first year.',
  provisional_verdict: 'UNVERIFIABLE',
  source_utterance_ids: ['evt_9'],
  speaker_roster_id: 'spk_A',
  media_ts: 120,
};

test('unratedPayload carries exactly the documented fields', () => {
  assert.deepEqual(unratedPayload(CLAIM, 'duplicate'), {
    claim: CLAIM.claim,
    speaker_roster_id: 'spk_A',
    source_utterance_ids: ['evt_9'],
    reason: 'duplicate',
  });
});

test('panelDropReason: UNVERIFIABLE with nothing retrieved is no_evidence, with sources it is unverifiable', () => {
  assert.equal(panelDropReason('unverifiable', true), 'no_evidence');
  assert.equal(panelDropReason('unverifiable', false), 'unverifiable');
});

test('panelDropReason: the other panel drops pass through, and a missing reason is no_convergence', () => {
  assert.equal(panelDropReason('no_convergence', true), 'no_convergence');
  assert.equal(panelDropReason('lens_errors', false), 'lens_errors');
  assert.equal(panelDropReason(undefined, false), 'no_convergence');
});
