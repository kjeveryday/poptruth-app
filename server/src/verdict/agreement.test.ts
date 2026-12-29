// ── What counts as agreement on the panel ──────────────────────────────────────
//
// A real five-minute debate gave 6 splits in 8 verdicts, and three of the six were TRUE
// against SUBSTANTIALLY TRUE: one judgment, two degrees of emphasis. See the comment above
// AGREEMENT_CLASS in panel.ts for the decision and the reasons. `split` must keep meaning
// that the lenses disagree about the claim.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Verdict } from '../core/envelope.ts';
import { computePanelOutcome, runPanelTuningHarness, sameAgreementClass, type GroundTruthClaim } from './panel.ts';
import { PANEL_CONFIDENCE, type LensResult, type PanelLens } from './types.ts';

function votes(refute: Verdict, sourcing: Verdict, framing: Verdict, provisional: Verdict = 'TRUE') {
  const lens = (l: PanelLens, verdict: Verdict): LensResult => ({
    lens: l,
    verdict,
    reasoning: `${l} says ${verdict}`,
    errored: false,
    receipts: [{ source_index: l === 'refute' ? 0 : l === 'sourcing' ? 1 : 2, quote: `${l} quote that is long enough` }],
  });
  return computePanelOutcome({
    provisionalVerdict: provisional,
    lensResults: [lens('refute', refute), lens('sourcing', sourcing), lens('framing', framing)],
    sourcesEmpty: false,
  });
}

describe('TRUE and SUBSTANTIALLY TRUE are one judgment', () => {
  test('the pair is an agreement class; nothing else is', () => {
    assert.equal(sameAgreementClass('TRUE', 'SUBSTANTIALLY TRUE'), true);
    assert.equal(sameAgreementClass('FALSE', 'MISLEADING'), false, 'FALSE and MISLEADING make different assertions');
    assert.equal(sameAgreementClass('SUBSTANTIALLY TRUE', 'MISLEADING'), false);
    assert.equal(sameAgreementClass('TRUE', 'UNVERIFIABLE'), false);
  });

  test('TRUE / TRUE / SUBSTANTIALLY TRUE is unanimous, and the card airs the more conservative verdict', () => {
    const r = votes('TRUE', 'TRUE', 'SUBSTANTIALLY TRUE');
    assert.equal(r.outcome, 'unanimous');
    assert.equal(r.verdict, 'SUBSTANTIALLY TRUE');
    assert.equal(r.confidence, PANEL_CONFIDENCE.unanimous);
    assert.deepEqual(r.lens_verdicts, { refute: 'TRUE', sourcing: 'TRUE', framing: 'SUBSTANTIALLY TRUE' }, 'every lens vote is kept as cast');
  });

  test('SUBSTANTIALLY TRUE / TRUE / TRUE and ST / TRUE / ST are unanimous too', () => {
    assert.equal(votes('SUBSTANTIALLY TRUE', 'TRUE', 'TRUE').outcome, 'unanimous');
    const r = votes('SUBSTANTIALLY TRUE', 'TRUE', 'SUBSTANTIALLY TRUE');
    assert.equal(r.outcome, 'unanimous');
    assert.equal(r.verdict, 'SUBSTANTIALLY TRUE');
  });

  test('a fast-pass TRUE against three SUBSTANTIALLY TRUE is not an overturn', () => {
    const r = votes('SUBSTANTIALLY TRUE', 'SUBSTANTIALLY TRUE', 'SUBSTANTIALLY TRUE', 'TRUE');
    assert.equal(r.outcome, 'unanimous');
    assert.equal(r.confidence, PANEL_CONFIDENCE.unanimous);
  });

  test('...but a fast-pass FALSE against three TRUE/ST lenses is still overturned', () => {
    const r = votes('TRUE', 'SUBSTANTIALLY TRUE', 'TRUE', 'FALSE');
    assert.equal(r.outcome, 'overturned');
    assert.equal(r.verdict, 'SUBSTANTIALLY TRUE');
  });

  test('every lens whose vote is in the aired class contributes a receipt; a dissenter does not', () => {
    const agree = votes('TRUE', 'SUBSTANTIALLY TRUE', 'TRUE');
    assert.equal(agree.receipts?.length, 3, 'a TRUE lens backs a SUBSTANTIALLY TRUE card: same judgment');

    const dissent = votes('TRUE', 'SUBSTANTIALLY TRUE', 'MISLEADING');
    assert.equal(dissent.outcome, 'split');
    assert.deepEqual(dissent.receipts?.map((x) => x.source_index).sort(), [0, 1], 'the MISLEADING lens does not back the card');
  });
});

describe('split still means the lenses disagree', () => {
  test('FALSE against MISLEADING is a split: they are not the same assertion', () => {
    const r = votes('FALSE', 'MISLEADING', 'MISLEADING');
    assert.equal(r.outcome, 'split');
    assert.equal(r.verdict, 'MISLEADING');
    assert.equal(r.confidence, PANEL_CONFIDENCE.split);
  });

  test('SUBSTANTIALLY TRUE against MISLEADING is a split', () => {
    const r = votes('SUBSTANTIALLY TRUE', 'SUBSTANTIALLY TRUE', 'MISLEADING');
    assert.equal(r.outcome, 'split');
    assert.equal(r.verdict, 'SUBSTANTIALLY TRUE');
  });

  test('a TRUE/ST pair outvoting a dissent is a split that airs the conservative verdict of the pair', () => {
    const r = votes('TRUE', 'SUBSTANTIALLY TRUE', 'FALSE');
    assert.equal(r.outcome, 'split');
    assert.equal(r.verdict, 'SUBSTANTIALLY TRUE');
    assert.match(r.explanation, /framing lens dissented with FALSE/);
  });

  test('TRUE, FALSE, MISLEADING: still no convergence', () => {
    const r = votes('TRUE', 'FALSE', 'MISLEADING');
    assert.equal(r.dropped, true);
    assert.equal(r.drop_reason, 'no_convergence');
  });

  test('TRUE, SUBSTANTIALLY TRUE across two surviving lenses is full agreement of the two', () => {
    const r = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        { lens: 'refute', verdict: 'TRUE', reasoning: 'a', errored: false },
        { lens: 'sourcing', verdict: 'SUBSTANTIALLY TRUE', reasoning: 'b', errored: false },
        { lens: 'framing', verdict: 'UNVERIFIABLE', reasoning: '', errored: true },
      ],
      sourcesEmpty: false,
    });
    assert.equal(r.outcome, 'unanimous');
    assert.equal(r.verdict, 'SUBSTANTIALLY TRUE');
  });
});

describe('"cannot tell from these excerpts" is not worded as disagreement', () => {
  test('one UNVERIFIABLE lens against two definite ones still splits, but says the sources were insufficient', () => {
    const r = votes('TRUE', 'TRUE', 'UNVERIFIABLE');
    assert.equal(r.outcome, 'split');
    assert.equal(r.verdict, 'TRUE');
    assert.match(r.explanation, /framing lens found the sources insufficient to decide/);
    assert.doesNotMatch(r.explanation, /dissented/);
  });

  test('two UNVERIFIABLE lenses still drop the claim as unverifiable', () => {
    const r = votes('UNVERIFIABLE', 'UNVERIFIABLE', 'TRUE');
    assert.equal(r.dropped, true);
    assert.equal(r.drop_reason, 'unverifiable');
  });
});

describe('the tuning harness reports the split rate under the same rule', () => {
  test('TRUE/ST pairs are not counted as splits, real dissent is', async () => {
    const entry = (claim: string, lenses: [Verdict, Verdict, Verdict]): GroundTruthClaim => ({
      claim,
      provisional_verdict: 'TRUE',
      ground_truth_verdict: 'TRUE',
      speaker_roster_id: null,
      source_utterance_ids: [],
      media_ts: 0,
      sources: [],
      lens_verdicts: {
        refute: { verdict: lenses[0], reasoning: 'r' },
        sourcing: { verdict: lenses[1], reasoning: 's' },
        framing: { verdict: lenses[2], reasoning: 'f' },
      },
    });
    const report = await runPanelTuningHarness([
      entry('one', ['TRUE', 'TRUE', 'SUBSTANTIALLY TRUE']),
      entry('two', ['TRUE', 'TRUE', 'MISLEADING']),
      entry('three', ['TRUE', 'TRUE', 'TRUE']),
      entry('four', ['TRUE', 'SUBSTANTIALLY TRUE', 'TRUE']),
    ]);
    assert.equal(report.aired, 4);
    assert.equal(report.byOutcome.split.count, 1);
    assert.equal(report.split_rate, 0.25);
  });
});

describe('the eight verdicts of the 2026-10-13 debate, by lens vote alone', () => {
  // Only the votes (refute, sourcing, framing) of the real record, as shapes: no text, no names.
  // Before the agreement classes: 6 split, 2 unanimous. After: 3 split, 5 unanimous.
  const VOTES: Array<[Verdict, Verdict, Verdict]> = [
    ['TRUE', 'TRUE', 'SUBSTANTIALLY TRUE'],
    ['FALSE', 'MISLEADING', 'MISLEADING'],
    ['TRUE', 'TRUE', 'TRUE'],
    ['TRUE', 'TRUE', 'TRUE'],
    ['SUBSTANTIALLY TRUE', 'TRUE', 'SUBSTANTIALLY TRUE'],
    ['FALSE', 'MISLEADING', 'MISLEADING'],
    ['SUBSTANTIALLY TRUE', 'SUBSTANTIALLY TRUE', 'MISLEADING'],
    ['SUBSTANTIALLY TRUE', 'TRUE', 'TRUE'],
  ];

  test('three of the six splits were the TRUE / SUBSTANTIALLY TRUE artefact; the other three are real', () => {
    const outcomes = VOTES.map(([a, b, c]) => votes(a, b, c).outcome);
    assert.deepEqual(outcomes, [
      'unanimous', 'split', 'unanimous', 'unanimous', 'unanimous', 'split', 'split', 'unanimous',
    ]);
    assert.equal(outcomes.filter((o) => o === 'split').length, 3);
  });
});
