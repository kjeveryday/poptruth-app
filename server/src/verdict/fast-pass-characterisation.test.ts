// ── The fast pass does not extract characterisations ──────────────────────────
//
// "Republicans are propping up <rival>'s campaign" was rated MISLEADING on thin, tangential
// quotes in the first real debate: an interpretation, not a checkable fact. The rule lives in
// the system prompt, and what a model does with a prompt cannot be tested offline. What can
// be pinned: the rule and its examples are in the prompt, the prompt still caches, and the
// call still goes out with it as the cacheable system block. Whether the model now leaves the
// characterisation out is on the list of things to verify with a real run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CACHE_MINIMUM_TOKENS, estimateTokens, FakeLlmClient, HAIKU_4_5 } from '../llm/index.ts';
import { HaikuFastPass, SYSTEM_PROMPT } from './fast-pass.ts';
import type { ClaimWindow } from './types.ts';

test('the prompt states the rule, the exception, and a worked example of each', () => {
  assert.match(SYSTEM_PROMPT, /# Characterisations and interpretations/);
  assert.match(SYSTEM_PROMPT, /Do not extract a characterisation/);
  assert.match(SYSTEM_PROMPT, /extract that\s*assertion ALONE|assertion ALONE/);
  assert.match(SYSTEM_PROMPT, /propping up/);
  assert.match(SYSTEM_PROMPT, /most radical/);
  assert.match(SYSTEM_PROMPT, /failed the people|failed this state/);
  assert.match(SYSTEM_PROMPT, /Example 12/);
  assert.match(SYSTEM_PROMPT, /do not turn a label into a factual claim/);
});

test('...and it keeps "what someone did" as a plain claim, so the rule does not swallow records', () => {
  assert.match(SYSTEM_PROMPT, /She closed the Eastside clinic|she closed the Eastside clinic/);
  assert.match(SYSTEM_PROMPT, /could two honest people with the same documents disagree only/);
});

test('the prompt still clears the Haiku 4.5 cache floor with margin', () => {
  const estimated = estimateTokens(SYSTEM_PROMPT);
  const floor = CACHE_MINIMUM_TOKENS[HAIKU_4_5];
  assert.ok(estimated >= floor * 1.5, `~${estimated} estimated tokens against a ${floor}-token floor`);
});

test('the prompt goes out as the cacheable system block', async () => {
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  const window: ClaimWindow = {
    utterances: [
      { event_id: 'e1', text: 'Republicans are propping up his campaign.', speaker_roster_id: 'spk_A', speaker_label: 'A', media_ts_start: 0, media_ts_end: 3 },
      { event_id: 'e2', text: 'That is what the record shows.', speaker_roster_id: 'spk_A', speaker_label: 'A', media_ts_start: 3, media_ts_end: 6 },
    ],
    dominant_roster_id: 'spk_A',
    dominant_label: 'A',
    opponent_label: null,
    media_ts_start: 0,
    media_ts_end: 6,
  };
  assert.deepEqual(await new HaikuFastPass({ client: fake }).extract(window), []);
  const system = fake.calls[0]!.system!;
  assert.equal(system.length, 1);
  assert.equal(system[0]!.cacheable, true);
  assert.equal(system[0]!.text, SYSTEM_PROMPT);
});
