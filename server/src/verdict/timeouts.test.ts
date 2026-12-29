// ── A model call that overruns its limit is a logged defect, not a hang ───────
//
// The client's limits are tested in llm/client-timeout.test.ts. This file is the verdict
// track's side: it passes a limit on every call it makes, and a call that overruns ends as
// an `llm_timeout` defect with the right consequence for its stage.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeLlmClient, HAIKU_4_5, LlmTimeoutError, SONNET_5 } from '../llm/index.ts';
import { DEFAULT_LENS_TIMEOUT_MS, SonnetVerificationPanel } from './panel.ts';
import { FAST_PASS_TIMEOUT_MS, HaikuFastPass } from './fast-pass.ts';
import { DEFAULT_RETRIEVAL_DEADLINE_MS } from './track.ts';
import { SHUTDOWN_DEADLINES_MS } from '../shutdown.ts';
import type { CandidateClaim, ClaimWindow, VerdictDefect } from './types.ts';

const claim: CandidateClaim = {
  claim: 'The state added ninety thousand jobs since January.',
  provisional_verdict: 'TRUE',
  source_utterance_ids: ['evt_1'],
  speaker_roster_id: 'spk_A',
  media_ts: 10,
};

const sources = [
  {
    url: 'https://labor-stats.example/report',
    publisher: 'Labor Statistics Office',
    snippet: 'The state added ninety-one thousand jobs between January and June, the labor office reported.',
  },
];

const lensAnswer = (verdict: string) => ({
  type: 'success' as const,
  data: {
    verdict,
    reasoning: 'The excerpt matches.',
    evidence_source: 1,
    evidence_quote: 'The state added ninety-one thousand jobs between January and June',
  },
});

const timeout = (ms: number) => ({ type: 'error' as const, error: new LlmTimeoutError(ms, 'call') });

test('every panel lens call carries the lens time limit, and a custom one overrides it', async () => {
  const fake = new FakeLlmClient([lensAnswer('TRUE'), lensAnswer('TRUE'), lensAnswer('TRUE')]);
  await new SonnetVerificationPanel(fake).run(claim, sources);
  assert.equal(fake.calls.length, 3);
  for (const call of fake.calls) {
    assert.equal(call.model, SONNET_5);
    assert.equal(call.timeoutMs, DEFAULT_LENS_TIMEOUT_MS);
  }

  const custom = new FakeLlmClient([lensAnswer('TRUE'), lensAnswer('TRUE'), lensAnswer('TRUE')]);
  await new SonnetVerificationPanel(custom, { timeoutMs: 1234 }).run(claim, sources);
  assert.ok(custom.calls.every((c) => c.timeoutMs === 1234));
});

test('one lens timing out is an llm_timeout defect and a lost vote: the other two still decide', async () => {
  const defects: VerdictDefect[] = [];
  const fake = new FakeLlmClient([lensAnswer('TRUE'), timeout(10_000), lensAnswer('TRUE')]);
  const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(claim, sources);

  assert.equal(result.dropped, false);
  assert.equal(result.verdict, 'TRUE');
  assert.equal(Object.keys(result.lens_verdicts).length, 2);
  const stall = defects.filter((d) => d.kind === 'llm_timeout');
  assert.equal(stall.length, 1);
  assert.match(stall[0]!.detail, /sourcing lens/, 'the defect names which lens stalled');
  assert.match(stall[0]!.detail, /10000 ms/);
  assert.equal(defects.filter((d) => d.kind === 'lens_error').length, 0, 'a stall is not also counted as a broken call');
});

test('two lenses timing out drops the claim as lens_errors, with two timeout defects', async () => {
  const defects: VerdictDefect[] = [];
  const fake = new FakeLlmClient([timeout(10_000), timeout(10_000), lensAnswer('TRUE')]);
  const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(claim, sources);
  assert.equal(result.dropped, true);
  assert.equal(result.drop_reason, 'lens_errors');
  assert.equal(defects.filter((d) => d.kind === 'llm_timeout').length, 2);
});

test('an ordinary failed call is still a lens_error, not a timeout', async () => {
  const defects: VerdictDefect[] = [];
  const fake = new FakeLlmClient([
    lensAnswer('TRUE'),
    { type: 'error', error: new Error('connection reset') },
    lensAnswer('TRUE'),
  ]);
  await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(claim, sources);
  assert.deepEqual(defects.map((d) => d.kind), ['lens_error']);
});

const window: ClaimWindow = {
  utterances: [
    { event_id: 'evt_1', text: 'The state added ninety thousand jobs.', speaker_roster_id: 'spk_A', speaker_label: 'A', media_ts_start: 0, media_ts_end: 4 },
    { event_id: 'evt_2', text: 'That is what the numbers show.', speaker_roster_id: 'spk_A', speaker_label: 'A', media_ts_start: 4, media_ts_end: 8 },
  ],
  dominant_roster_id: 'spk_A',
  dominant_label: 'A',
  opponent_label: null,
  media_ts_start: 0,
  media_ts_end: 8,
};

test('the fast pass carries its time limit; a stall yields no claims and an llm_timeout defect', async () => {
  const defects: VerdictDefect[] = [];
  const fake = new FakeLlmClient([timeout(FAST_PASS_TIMEOUT_MS)]);
  const claims = await new HaikuFastPass({ client: fake, onDefect: (d) => defects.push(d) }).extract(window);

  assert.deepEqual(claims, []);
  assert.equal(fake.calls[0]!.model, HAIKU_4_5);
  assert.equal(fake.calls[0]!.timeoutMs, FAST_PASS_TIMEOUT_MS);
  assert.deepEqual(defects.map((d) => d.kind), ['llm_timeout']);
  assert.match(defects[0]!.detail, /fast pass/);
});

test('a custom fast-pass limit is passed through', async () => {
  const fake = new FakeLlmClient([{ type: 'success', data: { claims: [] } }]);
  await new HaikuFastPass({ client: fake, timeoutMs: 2500 }).extract(window);
  assert.equal(fake.calls[0]!.timeoutMs, 2500);
});

test('the longest honest claim (fast pass, retrieval, then a lens at its limit) fits the shutdown drain', () => {
  // Raising the lens limit must not make shutdown cut off a claim that was paid for.
  const chain = FAST_PASS_TIMEOUT_MS + DEFAULT_RETRIEVAL_DEADLINE_MS + DEFAULT_LENS_TIMEOUT_MS;
  assert.ok(chain <= SHUTDOWN_DEADLINES_MS.verdict, `${chain} ms against a ${SHUTDOWN_DEADLINES_MS.verdict} ms drain`);
});
