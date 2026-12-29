// A headline can carry the finding: the quote gate accepts a verbatim quote from a source's TITLE
// as well as from its excerpt, under the same independence rules, and records that it did.
// Shaped like the fifth run: two lenses cited a fact-check's headline and the receipt was lost
// (`not a verbatim substring of the excerpt`). Fictional people and publishers.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { RosterEntry, SourceRef } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { SourceScreen } from './independence.ts';
import { SonnetVerificationPanel, verifyLensEvidence } from './panel.ts';
import { withReceipts } from './track.ts';
import { PANEL_LENSES, type CandidateClaim, type VerdictDefect } from './types.ts';

const TITLE = 'Fact check: Calloway overstates claim she erased $700M in medical debt';

const checkSource = (over: Partial<SourceRef> = {}): SourceRef => ({
  url: 'https://desk.example/fact-check/medical-debt',
  publisher: 'desk.example',
  title: TITLE,
  snippet: 'The program bought and retired debt with a face value of $700 million, at a cost to the county of a small fraction of that.',
  ...over,
});

const claim: CandidateClaim = {
  claim: 'Calloway erased $700M in medical debt',
  provisional_verdict: 'TRUE',
  source_utterance_ids: ['evt_1'],
  speaker_roster_id: 'spk_CAL',
  media_ts: 10,
};

function run(source: SourceRef, quote: string, sink: VerdictDefect[] = []) {
  return verifyLensEvidence('refute', { evidence_source: 1, evidence_quote: quote }, [source], claim.claim, (d) => sink.push(d));
}

test('a verbatim quote from the title becomes a receipt and says it came from the title', () => {
  assert.deepEqual(run(checkSource(), TITLE), { source_index: 0, quote: TITLE, from_title: true });
});

test('the title comparison uses the same normalisation as the excerpt (case, spacing, smart punctuation)', () => {
  const r = run(checkSource(), 'FACT CHECK:  Calloway overstates claim she erased $700M in medical debt');
  assert.equal(r?.from_title, true);
});

test('a quote that is in the excerpt is a plain receipt even if the title has it too', () => {
  const src = checkSource({ title: 'The program bought and retired debt with a face value of $700 million' });
  const r = run(src, 'bought and retired debt with a face value of $700 million');
  assert.deepEqual(r, { source_index: 0, quote: 'bought and retired debt with a face value of $700 million' });
});

test('a title quote shorter than the minimum is discarded, like any other', () => {
  const sink: VerdictDefect[] = [];
  assert.equal(run(checkSource(), 'Fact check', sink), undefined);
  assert.match(sink[0]!.detail, /shorter than/);
});

test('a paraphrase of the title is discarded and logged', () => {
  const sink: VerdictDefect[] = [];
  assert.equal(run(checkSource(), 'Calloway exaggerated her medical debt claim', sink), undefined);
  assert.equal(sink[0]!.kind, 'quote_unverified');
  assert.match(sink[0]!.detail, /not a verbatim substring of the excerpt or the title/);
});

test('independence applies unchanged: a title on a self-reported or interested source is not quotable', () => {
  const sink: VerdictDefect[] = [];
  assert.equal(run(checkSource({ self_reported: true }), TITLE, sink), undefined);
  assert.equal(run(checkSource({ interested: true }), TITLE, sink), undefined);
  assert.equal(sink.length, 2);
});

test('a title that only reports the claimant asserting the claim is not quotable', () => {
  const sink: VerdictDefect[] = [];
  assert.equal(run(checkSource({ title: 'Calloway says she erased $700M in medical debt', title_self_reported: true }), 'Calloway says she erased $700M in medical debt', sink), undefined);
  assert.match(sink[0]!.detail, /title only reports the claimant/);
});

test('a source with a title but no excerpt can still be cited by its title', () => {
  const { snippet: _omit, ...bare } = checkSource();
  assert.equal(run(bare, TITLE)?.from_title, true);
});

test('through the panel: two lenses citing the headline both produce a receipt', async () => {
  const fake = new FakeLlmClient(
    PANEL_LENSES.map((lens) => ({
      type: 'success' as const,
      data: { verdict: 'MISLEADING', reasoning: `${lens}`, evidence_source: lens === 'sourcing' ? 0 : 1, evidence_quote: lens === 'sourcing' ? '' : TITLE },
    })),
  );
  const defects: VerdictDefect[] = [];
  const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(claim, [checkSource()]);
  assert.equal(defects.length, 0);
  assert.deepEqual(result.receipts, [{ source_index: 0, quote: TITLE, from_title: true }]);
});

test('withReceipts marks the source quote_is_title so the card can show a headline', () => {
  const out = withReceipts([checkSource()], [{ source_index: 0, quote: TITLE, from_title: true }]);
  assert.equal(out[0]!.quote, TITLE);
  assert.equal(out[0]!.quote_is_title, true);
  const plain = withReceipts([checkSource()], [{ source_index: 0, quote: 'a face value of $700 million' }]);
  assert.equal('quote_is_title' in plain[0]!, false);
});

test('the source screen marks a title that names the claimant as the speaker of a reported statement', () => {
  const roster: RosterEntry[] = [
    { id: 'spk_CAL', name: 'Calloway', full_name: 'Dana Calloway', role: 'participant', bound_diarization_id: null },
  ];
  const screen = new SourceScreen({ roster });
  const { sources } = screen.screen(
    { claim: 'Calloway erased $700M in medical debt', speaker_roster_id: 'spk_CAL' },
    [
      { url: 'https://a.example/1', publisher: 'a.example', title: 'Calloway says she erased $700M in medical debt', snippet: 'The county retired debt.' },
      checkSource(),
    ],
  );
  assert.equal(sources[0]!.title_self_reported, true);
  assert.equal(sources[0]!.self_reported, undefined);
  assert.equal('title_self_reported' in sources[1]!, false);
});
