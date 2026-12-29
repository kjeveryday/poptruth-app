// ── Panel lens ablation harness tests ───────────────────────────────────────────
//
// No network, no LLM — runPanelAblation() is pure and synchronous (see ablation.ts's
// header). Two groups of tests:
//   1. Against the real fixture files (fixtures/verdict/*.json), the same ones
//      panel.test.ts exercises — proves the harness produces sane, internally
//      consistent numbers over the actual corpus this PR is about.
//   2. Against small hand-built fixture arrays, so the exact arithmetic
//      (which lens removal flips which flag) can be asserted precisely instead of
//      just "> 0".

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { GroundTruthClaim } from './panel.ts';
import {
  ABLATION_CONFIGS,
  FIXTURE_FILES,
  SCRIPTED_FIXTURE_CAVEAT,
  formatAblationSummary,
  loadAllFixtureSets,
  runPanelAblation,
} from './ablation.ts';

// ── Helpers for hand-built fixtures ───────────────────────────────────────────

function claim(overrides: Partial<GroundTruthClaim> & Pick<GroundTruthClaim, 'claim' | 'lens_verdicts'>): GroundTruthClaim {
  return {
    provisional_verdict: 'TRUE',
    ground_truth_verdict: 'TRUE',
    speaker_roster_id: 'spk_TEST',
    source_utterance_ids: ['evt_TEST'],
    media_ts: 0,
    sources: [],
    ...overrides,
  };
}

// ── Tests against the real fixture corpus ─────────────────────────────────────

describe('runPanelAblation — real fixture corpus', () => {
  test('loads exactly the three fixture sets named in the finding', () => {
    const sets = loadAllFixtureSets();
    assert.deepEqual(Object.keys(sets).sort(), Object.keys(FIXTURE_FILES).sort());
    assert.deepEqual(Object.keys(sets).sort(), ['contested', 'ground-truth', 'inversion']);
    for (const claims of Object.values(sets)) assert.ok(claims.length > 0);
  });

  test('reports per-configuration outcome deltas across all three fixture sets', () => {
    const report = runPanelAblation(loadAllFixtureSets());

    assert.deepEqual(report.fixture_sets.sort(), ['contested', 'ground-truth', 'inversion']);
    assert.ok(report.total_claims > 0);

    for (const config of ABLATION_CONFIGS) {
      assert.equal(report.combined[config].total, report.total_claims);
    }
    // 'full' is the baseline compared against itself — never flags a change.
    assert.equal(report.combined.full.any_change, 0);
    assert.equal(report.combined.full.outcome_changed, 0);
    assert.equal(report.combined.full.verdict_changed, 0);
    assert.equal(report.combined.full.dropped_flipped, 0);

    for (const name of report.fixture_sets) {
      assert.ok(report.by_fixture_set[name], `missing per-fixture stats for ${name}`);
      for (const config of ABLATION_CONFIGS) {
        assert.ok(report.by_fixture_set[name]![config]);
      }
    }
  });

  test('per-fixture-set stats sum to the combined stats', () => {
    const report = runPanelAblation(loadAllFixtureSets());
    for (const config of ABLATION_CONFIGS) {
      let total = 0;
      let anyChange = 0;
      for (const stats of Object.values(report.by_fixture_set)) {
        total += stats[config].total;
        anyChange += stats[config].any_change;
      }
      assert.equal(total, report.combined[config].total);
      assert.equal(anyChange, report.combined[config].any_change);
    }
  });

  test('at least one 2-lens configuration diverges from the full panel on real fixtures', () => {
    const report = runPanelAblation(loadAllFixtureSets());
    const diverges = ABLATION_CONFIGS.filter((c) => c !== 'full').some((c) => report.combined[c].any_change > 0);
    assert.ok(diverges, 'expected at least one ablated configuration to differ from the 3-lens baseline');
  });

  test('framing-as-deciding-vote count is computed, matches the no_framing bucket, and is nonzero on this corpus', () => {
    const report = runPanelAblation(loadAllFixtureSets());
    assert.equal(report.framing_deciding_vote_count, report.combined.no_framing.any_change);
    assert.equal(
      report.framing_deciding_vote_rate,
      report.total_claims === 0 ? 0 : report.framing_deciding_vote_count / report.total_claims,
    );
    // ground-truth-claims.json and contested-claims.json both contain entries built
    // specifically so refute+sourcing agree and framing alone dissents with
    // MISLEADING (e.g. "Violent crime in the capital dropped forty percent this
    // year.") — framing removing that dissent changes the outcome, so this must be > 0.
    assert.ok(report.framing_deciding_vote_count > 0);
  });

  test('report output is named and captioned so it cannot be misread as validating the panel', () => {
    const report = runPanelAblation(loadAllFixtureSets());
    assert.equal(report.caveat, SCRIPTED_FIXTURE_CAVEAT);
    assert.match(report.caveat, /not live model judgment/i);
    assert.match(report.caveat, /do not cite this as evidence/i);
    // The field itself carries the caveat in its name too.
    assert.ok('framing_deciding_vote_count' in report);
  });

  test('formatAblationSummary renders a readable summary mentioning framing and the caveat', () => {
    const report = runPanelAblation(loadAllFixtureSets());
    const summary = formatAblationSummary(report);
    assert.match(summary, /FRAMING deciding-vote count/);
    assert.match(summary, /no_framing/);
    assert.match(summary, /HAND-SCRIPTED fixture lens/);
    assert.ok(summary.length > 200);
  });
});

// ── Tests against hand-built fixtures (exact arithmetic) ──────────────────────

describe('runPanelAblation — exact arithmetic on synthetic claims', () => {
  test('unanimous claim: removing any single lens is a no-op', () => {
    const claims: GroundTruthClaim[] = [
      claim({
        claim: 'unanimous-stable',
        provisional_verdict: 'TRUE',
        lens_verdicts: {
          refute: { verdict: 'TRUE', reasoning: 'r' },
          sourcing: { verdict: 'TRUE', reasoning: 's' },
          framing: { verdict: 'TRUE', reasoning: 'f' },
        },
      }),
    ];
    const report = runPanelAblation({ synthetic: claims });
    for (const config of ABLATION_CONFIGS) {
      assert.equal(report.combined[config].any_change, 0, `expected no change for ${config}`);
    }
    assert.equal(report.framing_deciding_vote_count, 0);
  });

  test('framing is the sole dissenter: removing framing resolves to unanimous, removing either majority lens drops the claim', () => {
    // refute + sourcing agree with the provisional verdict; framing alone dissents
    // with MISLEADING. Full panel: split (majority TRUE, 2 of 3).
    const claims: GroundTruthClaim[] = [
      claim({
        claim: 'framing-sole-dissenter',
        provisional_verdict: 'TRUE',
        lens_verdicts: {
          refute: { verdict: 'TRUE', reasoning: 'r' },
          sourcing: { verdict: 'TRUE', reasoning: 's' },
          framing: { verdict: 'MISLEADING', reasoning: 'f' },
        },
      }),
    ];
    const report = runPanelAblation({ synthetic: claims });
    const [full, noRefute, noSourcing, noFraming] = ABLATION_CONFIGS.map((c) =>
      report.claim_results.find((r) => r.config === c),
    );

    assert.equal(full!.full.outcome, 'split');
    assert.equal(full!.full.verdict, 'TRUE');
    assert.equal(full!.full.dropped, false);

    // Dropping framing: refute + sourcing both TRUE -> full agreement -> unanimous.
    // Outcome label changes (split -> unanimous) but the aired verdict and
    // dropped-status are unchanged.
    assert.equal(noFraming!.ablated.outcome, 'unanimous');
    assert.equal(noFraming!.ablated.verdict, 'TRUE');
    assert.equal(noFraming!.ablated.dropped, false);
    assert.equal(noFraming!.outcome_changed, true);
    assert.equal(noFraming!.verdict_changed, false);
    assert.equal(noFraming!.dropped_flipped, false);

    // Dropping refute (or sourcing): the one remaining majority lens (sourcing)
    // ties 1-1 against framing's MISLEADING -> no convergence -> dropped.
    for (const cmp of [noRefute!, noSourcing!]) {
      assert.equal(cmp.ablated.dropped, true, `expected ${cmp.config} to drop the claim`);
      assert.equal(cmp.ablated.verdict, 'UNVERIFIABLE');
      assert.equal(cmp.outcome_changed, true);
      assert.equal(cmp.verdict_changed, true);
      assert.equal(cmp.dropped_flipped, true);
    }

    // The report's headline "framing decides" number reflects exactly this claim.
    assert.equal(report.framing_deciding_vote_count, 1);
    assert.equal(report.framing_deciding_vote_rate, 1);
    // But note: refute's and sourcing's removal ALSO changed something here (they
    // flip the claim to dropped) — the finding is about whether framing decides
    // ANYTHING, not that it's uniquely decisive over the other two lenses.
    assert.equal(report.combined.no_refute.any_change, 1);
    assert.equal(report.combined.no_sourcing.any_change, 1);
  });

  test('per-fixture-set breakdown covers multiple synthetic fixture sets independently', () => {
    const stable: GroundTruthClaim[] = [
      claim({
        claim: 'stable',
        provisional_verdict: 'FALSE',
        lens_verdicts: {
          refute: { verdict: 'FALSE', reasoning: 'r' },
          sourcing: { verdict: 'FALSE', reasoning: 's' },
          framing: { verdict: 'FALSE', reasoning: 'f' },
        },
      }),
    ];
    const dissenting: GroundTruthClaim[] = [
      claim({
        claim: 'dissenting',
        provisional_verdict: 'TRUE',
        lens_verdicts: {
          refute: { verdict: 'TRUE', reasoning: 'r' },
          sourcing: { verdict: 'TRUE', reasoning: 's' },
          framing: { verdict: 'MISLEADING', reasoning: 'f' },
        },
      }),
    ];

    const report = runPanelAblation({ set_a: stable, set_b: dissenting });

    assert.equal(report.total_claims, 2);
    assert.equal(report.by_fixture_set['set_a']!.no_framing.any_change, 0);
    assert.equal(report.by_fixture_set['set_b']!.no_framing.any_change, 1);
    assert.equal(report.combined.no_framing.any_change, 1);
    assert.equal(report.framing_deciding_vote_count, 1);
    assert.equal(report.framing_deciding_vote_rate, 0.5);
  });

  test('empty fixture set yields zeroed report without dividing by zero', () => {
    const report = runPanelAblation({});
    assert.equal(report.total_claims, 0);
    assert.equal(report.framing_deciding_vote_count, 0);
    assert.equal(report.framing_deciding_vote_rate, 0);
    assert.deepEqual(report.fixture_sets, []);
  });
});
