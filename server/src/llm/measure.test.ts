// ── Measurement harness tests ─────────────────────────────────────────────────
//
// NO NETWORK CALLS FROM THIS FILE. measure.ts is the one module in this project
// that makes real, billed Anthropic API calls — see its header comment — and
// that behavior is exercised by hand (`node --experimental-strip-types
// src/llm/measure.ts`), never from `npm test`. What IS tested here, entirely
// offline:
//
//   - hasApiKey() / the missing-key message: the harness must refuse to run
//     and exit cleanly, never attempt a call, when ANTHROPIC_API_KEY is unset.
//   - The estimate-vs-actual comparison arithmetic (compareEstimateToActual).
//   - The cost projection arithmetic (costOfUsage, projectCostPerEventHour) —
//     against hand-computed expected values, so a future change to the pricing
//     tables or the formula is caught here rather than only on a live run.
//   - The parallel-vs-sum timing calculation (compareParallelToSum).
//   - buildCacheFindings()'s first-call/second-call bookkeeping, against
//     synthetic CallRecord arrays — never a real usage block.
//
// If a test in this file makes an HTTP request, that is a bug in the test, not
// a feature of the harness.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  MISSING_KEY_MESSAGE,
  hasApiKey,
  compareEstimateToActual,
  compareParallelToSum,
  costOfUsage,
  projectCostPerEventHour,
  pricingFor,
  buildCacheFindings,
  buildSummaryTable,
  HAIKU_4_5_PRICING,
  SONNET_5_PRICING_INTRO,
  SONNET_5_PRICING_STANDARD,
  SONNET_5_INTRO_PRICING_EXPIRES,
  type CallRecord,
  type CostProjectionEntry,
} from './measure.ts';
import { HAIKU_4_5, SONNET_5 } from './models.ts';

// ── hasApiKey / missing-key message ───────────────────────────────────────────

describe('hasApiKey', () => {
  test('false when ANTHROPIC_API_KEY is unset', () => {
    assert.equal(hasApiKey({}), false);
  });

  test('false when ANTHROPIC_API_KEY is an empty string', () => {
    assert.equal(hasApiKey({ ANTHROPIC_API_KEY: '' }), false);
  });

  test('true when ANTHROPIC_API_KEY is a non-empty string', () => {
    assert.equal(hasApiKey({ ANTHROPIC_API_KEY: 'sk-ant-test' }), true);
  });
});

describe('MISSING_KEY_MESSAGE', () => {
  test('names the exact env var and how to run the harness', () => {
    assert.match(MISSING_KEY_MESSAGE, /ANTHROPIC_API_KEY/);
    assert.match(MISSING_KEY_MESSAGE, /node --experimental-strip-types src\/llm\/measure\.ts/);
  });
});

// ── compareEstimateToActual ───────────────────────────────────────────────────

describe('compareEstimateToActual', () => {
  test('reports diff and ratio for a normal case', () => {
    const result = compareEstimateToActual(100, 150);
    assert.equal(result.estimatedTokens, 100);
    assert.equal(result.actualTokens, 150);
    assert.equal(result.diff, 50);
    assert.equal(result.ratio, 1.5);
  });

  test('ratio is exactly 1 when estimate matches actual', () => {
    const result = compareEstimateToActual(400, 400);
    assert.equal(result.diff, 0);
    assert.equal(result.ratio, 1);
  });

  test('handles a zero estimate without dividing by zero', () => {
    const zeroActual = compareEstimateToActual(0, 0);
    assert.equal(zeroActual.ratio, 1);
    const nonZeroActual = compareEstimateToActual(0, 50);
    assert.equal(nonZeroActual.ratio, Infinity);
  });

  test('a below-estimate actual produces a ratio under 1', () => {
    const result = compareEstimateToActual(200, 100);
    assert.equal(result.diff, -100);
    assert.equal(result.ratio, 0.5);
  });
});

// ── compareParallelToSum ──────────────────────────────────────────────────────

describe('compareParallelToSum', () => {
  test('sums the three latencies and compares to measured wall-clock', () => {
    const result = compareParallelToSum([1000, 2500, 1800], 2600, 8000);
    assert.equal(result.sumMs, 5300);
    assert.equal(result.wallClockMs, 2600);
    assert.equal(result.savingsMs, 2700);
    assert.equal(result.budgetMs, 8000);
    assert.equal(result.withinBudget, true);
  });

  test('flags over-budget when wall-clock exceeds the budget', () => {
    const result = compareParallelToSum([3000, 4000, 5000], 9000, 8000);
    assert.equal(result.withinBudget, false);
  });

  test('wall-clock exactly at the budget counts as within budget', () => {
    const result = compareParallelToSum([1000], 8000, 8000);
    assert.equal(result.withinBudget, true);
  });

  test('empty latency array sums to zero', () => {
    const result = compareParallelToSum([], 0, 8000);
    assert.equal(result.sumMs, 0);
    assert.equal(result.savingsMs, 0);
  });
});

// ── pricingFor ─────────────────────────────────────────────────────────────────

describe('pricingFor', () => {
  test('Haiku 4.5 always uses HAIKU_4_5_PRICING, regardless of date', () => {
    assert.deepEqual(pricingFor(HAIKU_4_5, new Date('2020-01-01')), HAIKU_4_5_PRICING);
    assert.deepEqual(pricingFor(HAIKU_4_5, new Date('2030-01-01')), HAIKU_4_5_PRICING);
  });

  test('Sonnet 5 uses intro pricing before the expiry date', () => {
    assert.deepEqual(pricingFor(SONNET_5, new Date('2026-08-01')), SONNET_5_PRICING_INTRO);
    assert.deepEqual(
      pricingFor(SONNET_5, new Date(`${SONNET_5_INTRO_PRICING_EXPIRES}T00:00:00Z`)),
      SONNET_5_PRICING_STANDARD,
    );
  });

  test('Sonnet 5 falls back to standard pricing after the expiry date', () => {
    assert.deepEqual(pricingFor(SONNET_5, new Date('2027-01-01')), SONNET_5_PRICING_STANDARD);
  });
});

// ── costOfUsage ────────────────────────────────────────────────────────────────

describe('costOfUsage', () => {
  test('computes cost from input, output, cache-read, and cache-creation tokens', () => {
    // 1,000,000 input @ $2, 1,000,000 output @ $10, 1,000,000 cache-read @
    // $0.20, 1,000,000 cache-creation @ $2.50 -> exactly one of each price.
    const usage = {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    };
    const cost = costOfUsage(usage, SONNET_5_PRICING_INTRO);
    assert.ok(Math.abs(cost - (2.0 + 10.0 + 0.2 + 2.5)) < 1e-9);
  });

  test('a plain small call matches hand computation', () => {
    // 500 input tokens @ $1/MTok, 200 output tokens @ $5/MTok (Haiku pricing).
    const usage = { input_tokens: 500, output_tokens: 200 };
    const expected = (500 * 1.0 + 200 * 5.0) / 1_000_000;
    assert.ok(Math.abs(costOfUsage(usage, HAIKU_4_5_PRICING) - expected) < 1e-12);
  });

  test('missing cache fields are treated as zero', () => {
    const usage = { input_tokens: 100, output_tokens: 100 };
    const cost = costOfUsage(usage, SONNET_5_PRICING_INTRO);
    const expected = (100 * 2.0 + 100 * 10.0) / 1_000_000;
    assert.ok(Math.abs(cost - expected) < 1e-12);
  });
});

// ── projectCostPerEventHour ────────────────────────────────────────────────────

describe('projectCostPerEventHour', () => {
  test('multiplies per-call cost by call volume and sums across entries', () => {
    const entries: CostProjectionEntry[] = [
      {
        label: 'a',
        usage: { input_tokens: 1000, output_tokens: 100 },
        pricing: HAIKU_4_5_PRICING, // (1000*1 + 100*5) / 1e6 = 0.0015
        callsPerEventHour: 100,
      },
      {
        label: 'b',
        usage: { input_tokens: 2000, output_tokens: 300 },
        pricing: SONNET_5_PRICING_INTRO, // (2000*2 + 300*10) / 1e6 = 0.007
        callsPerEventHour: 10,
      },
    ];
    const result = projectCostPerEventHour(entries);

    assert.equal(result.perEntry.length, 2);
    const a = result.perEntry.find((e) => e.label === 'a')!;
    const b = result.perEntry.find((e) => e.label === 'b')!;

    assert.ok(Math.abs(a.costPerCallUsd - 0.0015) < 1e-9);
    assert.ok(Math.abs(a.costPerEventHourUsd - 0.0015 * 100) < 1e-9);
    assert.ok(Math.abs(b.costPerCallUsd - 0.007) < 1e-9);
    assert.ok(Math.abs(b.costPerEventHourUsd - 0.007 * 10) < 1e-9);

    const expectedTotal = 0.0015 * 100 + 0.007 * 10;
    assert.ok(Math.abs(result.totalPerEventHourUsd - expectedTotal) < 1e-9);
  });

  test('empty entries produce a zero total', () => {
    const result = projectCostPerEventHour([]);
    assert.equal(result.perEntry.length, 0);
    assert.equal(result.totalPerEventHourUsd, 0);
  });
});

// ── buildCacheFindings ────────────────────────────────────────────────────────

function record(overrides: Partial<CallRecord>): CallRecord {
  return {
    label: 'fast_pass',
    model: HAIKU_4_5,
    latencyMs: 500,
    usage: { input_tokens: 100, output_tokens: 50 },
    estimatedInputTokens: 100,
    actualInputTokens: 100,
    cacheablePrefixEstimatedTokens: 700,
    ...overrides,
  };
}

describe('buildCacheFindings', () => {
  test('pairs round 1 and round 2 calls for the same label and reports cache status', () => {
    const records: CallRecord[] = [
      record({ round: 1, usage: { input_tokens: 700, output_tokens: 50 } }),
      record({
        round: 2,
        usage: { input_tokens: 0, output_tokens: 50, cache_read_input_tokens: 700 },
      }),
    ];
    const findings = buildCacheFindings(records);
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.equal(f!.label, 'fast_pass');
    assert.equal(f!.cachedOnSecondCall, true);
    assert.equal(f!.firstCallCacheRead, 0);
    assert.equal(f!.secondCallCacheRead, 700);
  });

  test('reports cachedOnSecondCall=false when the second call still shows zero cache reads', () => {
    const records: CallRecord[] = [
      record({ round: 1, usage: { input_tokens: 400, output_tokens: 50 } }),
      record({ round: 2, usage: { input_tokens: 400, output_tokens: 50, cache_read_input_tokens: 0 } }),
    ];
    const findings = buildCacheFindings(records);
    assert.equal(findings[0]!.cachedOnSecondCall, false);
  });

  test('a label with no round 2 call produces no finding', () => {
    const records: CallRecord[] = [record({ round: 1 })];
    assert.equal(buildCacheFindings(records).length, 0);
  });

  test('errored calls are excluded from findings', () => {
    const records: CallRecord[] = [
      record({ round: 1, error: 'boom' }),
      record({ round: 2 }),
    ];
    assert.equal(buildCacheFindings(records).length, 0);
  });

  test('clearsMinimumByEstimate reflects the model-specific cache floor', () => {
    const belowFloor = buildCacheFindings([
      record({ round: 1, model: HAIKU_4_5, cacheablePrefixEstimatedTokens: 700 }),
      record({ round: 2, model: HAIKU_4_5, cacheablePrefixEstimatedTokens: 700 }),
    ]);
    assert.equal(belowFloor[0]!.clearsMinimumByEstimate, false); // Haiku floor is 4096

    const aboveFloor = buildCacheFindings([
      record({ round: 1, model: SONNET_5, cacheablePrefixEstimatedTokens: 1500 }),
      record({ round: 2, model: SONNET_5, cacheablePrefixEstimatedTokens: 1500 }),
    ]);
    assert.equal(aboveFloor[0]!.clearsMinimumByEstimate, true); // Sonnet floor is 1024
  });
});

// ── buildSummaryTable ─────────────────────────────────────────────────────────

describe('buildSummaryTable', () => {
  test('produces a header row and one row per record, column-aligned', () => {
    const table = buildSummaryTable([record({ round: 1 }), record({ round: 2, label: 'panel_refute' })]);
    const lines = table.split('\n');
    assert.equal(lines.length, 4); // header, separator, 2 data rows
    assert.match(lines[0]!, /label/);
    assert.match(lines[2]!, /fast_pass/);
    assert.match(lines[3]!, /panel_refute/);
  });

  test('marks errored rows', () => {
    const table = buildSummaryTable([record({ round: 1, error: 'network down' })]);
    assert.match(table, /ERROR/);
  });

  test('handles an empty record list', () => {
    const table = buildSummaryTable([]);
    assert.match(table, /label/); // still prints header + separator
  });
});
