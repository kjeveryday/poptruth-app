// ── Panel lens ablation harness ─────────────────────────────────────────────────
//
// Adversarial-review finding 1. prds/verdict-track.md §3.3/§3.4, §7 "Cost": the
// panel runs three Sonnet lenses per claim — refute, sourcing, framing — over
// IDENTICAL retrieved evidence (panel.ts). §7 puts that at roughly 3x the single
// grounded pass's Sonnet spend ("$6-8/event hour... against ~$2.50 for the single
// grounded pass"), the largest line item in the system, and nothing has ever
// measured whether the third lens — or any of the three — actually changes an
// outcome. This file is that measurement.
//
// It answers exactly one question: given the SCRIPTED lens verdicts already
// checked into fixtures/verdict/{ground-truth,contested,inversion}-claims.json,
// is panel.ts's computePanelOutcome() — the pure vote-counting function behind
// unanimous/split/overturned/dropped (§3.4 rule 10) — sensitive to removing each
// lens? Run every fixture claim through the full 3-lens configuration, then
// through three 2-lens configurations (drop refute, drop sourcing, drop framing),
// and compare.
//
// ════════════════════════════════════════════════════════════════════════════
// WHAT THIS DOES NOT MEASURE — read this before quoting a number from this file.
// ════════════════════════════════════════════════════════════════════════════
// Every lens verdict this harness runs on is a HAND-WRITTEN FIXTURE VALUE
// (GroundTruthClaim.lens_verdicts, panel.ts), never live model output — this file
// never calls an LLM, never imports AnthropicLlmClient, and costs nothing to run.
// It cannot tell you:
//   - whether a real Sonnet 5 framing lens would produce a useful verdict on a
//     real claim
//   - whether framing's actual judgment (as opposed to a fixture author's
//     imagination of what framing would say) ever changes a real outcome
//   - anything about lens quality, prompt quality, or model calibration
// It can only tell you whether computePanelOutcome()'s VOTE-COUNTING ARITHMETIC
// treats a lens as load-bearing when fed the votes a fixture happens to script
// for it. A large `framing_deciding_vote_count` here is necessary but nowhere
// close to sufficient evidence the third lens earns its 3x Sonnet cost — it only
// means the arithmetic isn't obviously simplifiable even before asking whether
// the model can back it up. See OutcomeArithmeticSensitivityReport.caveat, which
// repeats this in the report itself so the number can't be lifted out and pasted
// into a doc as "framing lens adds value" or "panel works."
// ════════════════════════════════════════════════════════════════════════════
//
// Non-goals:
//   - Does not call any LLM. Offline, free, deterministic — every run against the
//     same fixtures produces the same numbers.
//   - Does not edit or extend panel.ts, fast-pass.ts, or any index.ts. Reads the
//     fixture JSON already used by panel.test.ts and calls the exported, pure
//     computePanelOutcome() only.
//   - Does not recommend dropping a lens. That is a product/cost decision for a
//     human holding this report plus real eval data (a live-model ablation is a
//     different, much more expensive experiment this file deliberately is not).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Verdict } from '../core/envelope.ts';
import { PANEL_LENSES, type LensResult, type PanelLens, type PanelOutcomeOrNone } from './types.ts';
import { computePanelOutcome, type GroundTruthClaim } from './panel.ts';

// ── Ablation configurations ───────────────────────────────────────────────────

/** `full` is the 3-lens baseline every 2-lens configuration is compared against. */
export const ABLATION_CONFIGS = ['full', 'no_refute', 'no_sourcing', 'no_framing'] as const;
export type AblationConfig = (typeof ABLATION_CONFIGS)[number];

const DROPPED_LENS: Record<AblationConfig, PanelLens | null> = {
  full: null,
  no_refute: 'refute',
  no_sourcing: 'sourcing',
  no_framing: 'framing',
};

function lensesFor(config: AblationConfig): readonly PanelLens[] {
  const dropped = DROPPED_LENS[config];
  return dropped === null ? PANEL_LENSES : PANEL_LENSES.filter((lens) => lens !== dropped);
}

// ── Running one configuration against one fixture claim ─────────────────────────
//
// Deliberately calls computePanelOutcome() directly rather than going through
// SonnetVerificationPanel.run() + FakeLlmClient (the way runPanelTuningHarness()
// in panel.ts does): that machinery exists to exercise the LLM call plumbing,
// which this harness has no need to touch — computePanelOutcome() is pure and
// synchronous, and feeding it a 2-entry LensResult array *is* "what the panel
// would compute if a lens's call were simply never made."

interface ClaimOutcome {
  outcome: PanelOutcomeOrNone;
  verdict: Verdict;
  dropped: boolean;
}

function outcomeFor(claim: GroundTruthClaim, config: AblationConfig): ClaimOutcome {
  const lensResults: LensResult[] = lensesFor(config).map((lens) => {
    const scripted = claim.lens_verdicts[lens];
    return { lens, verdict: scripted.verdict, reasoning: scripted.reasoning, errored: false };
  });
  const result = computePanelOutcome({
    provisionalVerdict: claim.provisional_verdict,
    lensResults,
    sourcesEmpty: claim.sources.length === 0,
  });
  return { outcome: result.outcome, verdict: result.verdict, dropped: result.dropped };
}

// ── Per-claim comparison ──────────────────────────────────────────────────────

export interface AblationClaimResult {
  fixture: string;
  claim: string;
  config: AblationConfig;
  full: ClaimOutcome;
  ablated: ClaimOutcome;
  /** `panel.ts` outcome (unanimous/split/overturned/none) differs from the 3-lens baseline. */
  outcome_changed: boolean;
  /** Aired verdict differs from the 3-lens baseline. */
  verdict_changed: boolean;
  /** Claim flips between aired and dropped relative to the 3-lens baseline. */
  dropped_flipped: boolean;
}

function compare(fixture: string, claim: GroundTruthClaim, config: AblationConfig, full: ClaimOutcome): AblationClaimResult {
  if (config === 'full') {
    // The baseline compared against itself — recorded so claim_results carries a
    // 'full' row per claim too (useful for anyone auditing verdict distributions),
    // but a config can never "change" relative to itself.
    return {
      fixture,
      claim: claim.claim,
      config,
      full,
      ablated: full,
      outcome_changed: false,
      verdict_changed: false,
      dropped_flipped: false,
    };
  }
  const ablated = outcomeFor(claim, config);
  return {
    fixture,
    claim: claim.claim,
    config,
    full,
    ablated,
    outcome_changed: ablated.outcome !== full.outcome,
    verdict_changed: ablated.verdict !== full.verdict,
    dropped_flipped: ablated.dropped !== full.dropped,
  };
}

// ── Per-configuration aggregate stats ─────────────────────────────────────────

export interface AblationConfigStats {
  config: AblationConfig;
  total: number;
  outcome_changed: number;
  verdict_changed: number;
  dropped_flipped: number;
  /** Union of the three flags above — claims where removing this lens changed
   *  SOMETHING about what would air. The headline number per configuration. */
  any_change: number;
}

function emptyStats(config: AblationConfig): AblationConfigStats {
  return { config, total: 0, outcome_changed: 0, verdict_changed: 0, dropped_flipped: 0, any_change: 0 };
}

function accumulate(stats: AblationConfigStats, cmp: AblationClaimResult): void {
  stats.total++;
  if (cmp.outcome_changed) stats.outcome_changed++;
  if (cmp.verdict_changed) stats.verdict_changed++;
  if (cmp.dropped_flipped) stats.dropped_flipped++;
  if (cmp.outcome_changed || cmp.verdict_changed || cmp.dropped_flipped) stats.any_change++;
}

function emptyStatsByConfig(): Record<AblationConfig, AblationConfigStats> {
  return {
    full: emptyStats('full'),
    no_refute: emptyStats('no_refute'),
    no_sourcing: emptyStats('no_sourcing'),
    no_framing: emptyStats('no_framing'),
  };
}

// ── Top-level report ──────────────────────────────────────────────────────────
//
// The field name and the `caveat` string are the two mechanisms this file uses so
// the report can't be misquoted as validating the panel — see the header comment.
// Neither is decorative: `caveat` is asserted verbatim in ablation.test.ts, and
// "OutcomeArithmeticSensitivityReport" was chosen over the shorter, more quotable
// "PanelAccuracyReport" / "LensValueReport" on purpose.

export const SCRIPTED_FIXTURE_CAVEAT =
  'This harness runs panel.ts outcome arithmetic against HAND-SCRIPTED fixture lens ' +
  'verdicts, not live model judgment. It measures whether computePanelOutcome() treats a ' +
  'lens as load-bearing given the votes a fixture author wrote for it — it says nothing ' +
  'about whether a real Sonnet 5 refute/sourcing/framing lens would produce those votes, ' +
  'or whether the panel is worth 3x the grounded-pass Sonnet cost (prds/verdict-track.md ' +
  '§7). Do not cite this as evidence the panel, or any one lens, "works."';

export interface OutcomeArithmeticSensitivityReport {
  /** See SCRIPTED_FIXTURE_CAVEAT. Read this before using any number below. */
  caveat: string;
  fixture_sets: string[];
  total_claims: number;
  /** Per fixture-set, per-configuration stats. */
  by_fixture_set: Record<string, Record<AblationConfig, AblationConfigStats>>;
  /** Same stats, summed across all fixture sets. */
  combined: Record<AblationConfig, AblationConfigStats>;
  /**
   * §3.3 rule 9 / this PR's finding: framing is "the only lens positioned to
   * distinguish false from true-but-constructed-to-deceive," and therefore the
   * lens whose removal would be most consequential if it turns out to never
   * decide anything. Equal to combined.no_framing.any_change — pulled to the top
   * level because it's the one number this finding is specifically about.
   */
  framing_deciding_vote_count: number;
  framing_deciding_vote_rate: number;
  claim_results: AblationClaimResult[];
}

export function runPanelAblation(
  fixtureSets: Record<string, readonly GroundTruthClaim[]>,
): OutcomeArithmeticSensitivityReport {
  const byFixtureSet: Record<string, Record<AblationConfig, AblationConfigStats>> = {};
  const combined = emptyStatsByConfig();
  const claimResults: AblationClaimResult[] = [];
  let totalClaims = 0;

  for (const [fixtureName, claims] of Object.entries(fixtureSets)) {
    const perFixture = emptyStatsByConfig();

    for (const claim of claims) {
      totalClaims++;
      const full = outcomeFor(claim, 'full');
      for (const config of ABLATION_CONFIGS) {
        const cmp = compare(fixtureName, claim, config, full);
        claimResults.push(cmp);
        accumulate(perFixture[config], cmp);
        accumulate(combined[config], cmp);
      }
    }

    byFixtureSet[fixtureName] = perFixture;
  }

  return {
    caveat: SCRIPTED_FIXTURE_CAVEAT,
    fixture_sets: Object.keys(fixtureSets),
    total_claims: totalClaims,
    by_fixture_set: byFixtureSet,
    combined,
    framing_deciding_vote_count: combined.no_framing.any_change,
    framing_deciding_vote_rate: totalClaims === 0 ? 0 : combined.no_framing.any_change / totalClaims,
    claim_results: claimResults,
  };
}

// ── Human-readable summary ────────────────────────────────────────────────────

export function formatAblationSummary(report: OutcomeArithmeticSensitivityReport): string {
  const lines: string[] = [];
  lines.push('── Panel lens ablation: outcome-arithmetic sensitivity ──');
  lines.push('');
  lines.push(report.caveat);
  lines.push('');
  lines.push(`Fixture sets: ${report.fixture_sets.join(', ')}  (${report.total_claims} claims total)`);
  lines.push('');
  lines.push('Per configuration, combined across all fixture sets:');
  for (const config of ABLATION_CONFIGS) {
    if (config === 'full') continue;
    const s = report.combined[config];
    const pct = s.total === 0 ? '0.0' : ((100 * s.any_change) / s.total).toFixed(1);
    lines.push(
      `  ${config.padEnd(12)} total=${s.total}  outcome_changed=${s.outcome_changed}  ` +
        `verdict_changed=${s.verdict_changed}  dropped_flipped=${s.dropped_flipped}  ` +
        `any_change=${s.any_change} (${pct}%)`,
    );
  }
  lines.push('');
  lines.push(
    `FRAMING deciding-vote count: ${report.framing_deciding_vote_count} / ${report.total_claims} ` +
      `(${(report.framing_deciding_vote_rate * 100).toFixed(1)}%) — see caveat above before citing this figure.`,
  );
  lines.push('');
  lines.push('Per fixture-set breakdown (any_change / total):');
  for (const [name, stats] of Object.entries(report.by_fixture_set)) {
    const parts = ABLATION_CONFIGS.filter((c) => c !== 'full').map(
      (c) => `${c}=${stats[c].any_change}/${stats[c].total}`,
    );
    lines.push(`  ${name}: ${parts.join('  ')}`);
  }
  return lines.join('\n');
}

// ── Fixture loading ────────────────────────────────────────────────────────────
//
// Same three fixture files panel.test.ts loads for runPanelTuningHarness(), read
// the same way (readFileSync relative to this file, resolved via import.meta.url
// so it works regardless of cwd).

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/verdict');

export const FIXTURE_FILES: Record<string, string> = {
  'ground-truth': 'ground-truth-claims.json',
  contested: 'contested-claims.json',
  inversion: 'inversion-claims.json',
};

function loadFixtureClaims(filename: string): GroundTruthClaim[] {
  const raw = readFileSync(path.join(FIXTURES_DIR, filename), 'utf8');
  return (JSON.parse(raw) as { claims: GroundTruthClaim[] }).claims;
}

export function loadAllFixtureSets(): Record<string, GroundTruthClaim[]> {
  const sets: Record<string, GroundTruthClaim[]> = {};
  for (const [name, file] of Object.entries(FIXTURE_FILES)) {
    sets[name] = loadFixtureClaims(file);
  }
  return sets;
}

// ── CLI entry ──────────────────────────────────────────────────────────────────
//
// `node --experimental-strip-types src/verdict/ablation.ts` runs the harness
// against the real fixture files on disk and prints the summary — this is what
// this PR's VERIFY step runs by hand. ablation.test.ts drives runPanelAblation()
// directly and doesn't exercise this branch.

function isMainModule(): boolean {
  const invoked = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
  return invoked === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const report = runPanelAblation(loadAllFixtureSets());
  console.log(formatAblationSummary(report));
}
