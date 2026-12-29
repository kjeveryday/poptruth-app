// ── Fast pass: no predictions, hypotheticals or promises as claims ────────────
//
// Shaped like the fifth real run (2026-10-13): a speaker said that if the rival won, health care,
// voting rights, Social Security and Medicare would be eliminated or significantly harmed; the
// fast pass extracted that as a claim and the panel rated it MISLEADING on the rival's voting
// record, which the speaker never stated. Every name and line below is FICTIONAL.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { estimateTokens, FakeLlmClient, CACHE_MINIMUM_TOKENS, HAIKU_4_5 } from '../llm/index.ts';
import type { RosterEntry } from '../core/envelope.ts';
import { HaikuFastPass, isConditionalFuture, SYSTEM_PROMPT } from './fast-pass.ts';
import type { ClaimWindow, VerdictDefect, WindowedUtterance } from './types.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_hart', name: 'Hart', full_name: 'Maya Hart', role: 'participant', bound_diarization_id: null },
  { id: 'spk_cole', name: 'Cole', full_name: 'Ben Cole', role: 'participant', bound_diarization_id: null },
];

function line(n: number, id: string, label: string, text: string): WindowedUtterance {
  return { event_id: `evt_${n}`, text, speaker_roster_id: id, speaker_label: label, media_ts_start: 100 + n, media_ts_end: 101 + n };
}

const window: ClaimWindow = {
  utterances: [
    line(0, 'spk_hart', 'Hart', 'If Cole wins this race, health care, voting rights, Social Security and Medicare will be eliminated or significantly harmed.'),
    line(1, 'spk_hart', 'Hart', 'Cole voted fourteen times to weaken the county health plan, and if he wins he will do it again.'),
  ],
  dominant_roster_id: 'spk_hart',
  dominant_label: 'Hart',
  opponent_label: 'Cole',
  media_ts_start: 100,
  media_ts_end: 102,
};

describe('isConditionalFuture', () => {
  const yes = [
    'If Cole wins the race, health care, voting rights, civil rights, Social Security, and Medicare will be eliminated or significantly harmed.',
    'if the bill passes, prices will double',
    'When she gets to the Senate, jobs will leave the state.',
    'Unless the plan changes, the fund would run dry by 2030.',
    "If he's elected he'll cut the program",
    'Prices will double if the bill passes.',
    'Hart will end the program once she is in office.',
  ];
  const no = [
    'Cole voted fourteen times to weaken the county health plan',
    'The bill will take effect on January 1',
    'Cole said taxes would rise if the bill passed',
    'Cole promised in 2019 that she would never raise the retirement age',
    'When Hart was county executive, the backlog fell from eleven months to six weeks',
    'If the vote had gone the other way, the bill failed by one vote',
    'Unemployment fell to 3.4 percent',
  ];
  for (const c of yes) test(`flags: ${c}`, () => assert.equal(isConditionalFuture(c), true));
  for (const c of no) test(`leaves alone: ${c}`, () => assert.equal(isConditionalFuture(c), false));
});

describe('the fast pass drops a conditional future that the model extracted, and says so', () => {
  test('the prediction is dropped with a defect; the past-tense claim beside it survives', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: {
          claims: [
            {
              claim: 'If Cole wins the race, health care, voting rights, Social Security and Medicare will be eliminated or significantly harmed.',
              claim_label: 'Cole election consequences',
              provisional_verdict: 'UNVERIFIABLE',
              source_indices: [0],
            },
            {
              claim: 'Cole voted fourteen times to weaken the county health plan',
              claim_label: 'County health plan votes',
              provisional_verdict: 'UNVERIFIABLE',
              source_indices: [1],
            },
          ],
        },
      },
    ]);
    const defects: VerdictDefect[] = [];
    const fastPass = new HaikuFastPass({ client: fake, roster: ROSTER, onDefect: (d) => defects.push(d) });

    const claims = await fastPass.extract(window);

    assert.deepEqual(claims.map((c) => c.claim), ['Cole voted fourteen times to weaken the county health plan']);
    assert.equal(claims[0]!.speaker_roster_id, 'spk_hart');
    assert.equal(fastPass.stats.conditional_dropped, 1);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'conditional_claim');
    assert.match(defects[0]!.claim ?? '', /^If Cole wins/);
  });

  test('a window with only the prediction yields no claims', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { claims: [{ claim: 'If Cole wins, Medicare will be harmed', provisional_verdict: 'MISLEADING', source_indices: [0] }] },
      },
    ]);
    const fastPass = new HaikuFastPass({ client: fake, roster: ROSTER });
    assert.deepEqual(await fastPass.extract(window), []);
    assert.equal(fastPass.stats.conditional_dropped, 1);
  });
});

describe('the system prompt', () => {
  test('rules out conditionals, predictions and promises, and out rewriting one into a past-tense claim', () => {
    assert.match(SYSTEM_PROMPT, /Conditionals, predictions and promises/);
    assert.match(SYSTEM_PROMPT, /If Reyes wins, health care and Social Security will be eliminated/);
    assert.match(SYSTEM_PROMPT, /I will protect Medicare/);
    assert.match(SYSTEM_PROMPT, /stand-in for a prediction/);
    assert.match(SYSTEM_PROMPT, /extracted ALONE/);
    assert.match(SYSTEM_PROMPT, /Example 13/);
  });

  test('is still comfortably over the Haiku 4.5 cache minimum', () => {
    assert.ok(estimateTokens(SYSTEM_PROMPT) >= CACHE_MINIMUM_TOKENS[HAIKU_4_5] * 1.3);
  });
});
