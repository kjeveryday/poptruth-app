// ── Cost estimate ─────────────────────────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_TOKEN_WEIGHTS, type ModelTotals } from './metering.ts';
import { HAIKU_4_5, SONNET_5 } from './models.ts';
import { DEFAULT_PRICES, applyPriceOverrides, describeEstimate, estimateCost } from './pricing.ts';

const totals = (over: Partial<ModelTotals>): ModelTotals => ({
  calls: 1,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  uncached_calls: 0,
  searches: 0,
  ...over,
});

describe('estimateCost', () => {
  test('input, output, cache classes (by the meter weights) and searches', () => {
    const cost = estimateCost(
      {
        [HAIKU_4_5]: totals({ input_tokens: 1_000_000, output_tokens: 200_000, cache_read_input_tokens: 10_000_000 }),
        [SONNET_5]: totals({ input_tokens: 100_000, cache_creation_input_tokens: 80_000, output_tokens: 10_000, searches: 50 }),
      },
      DEFAULT_PRICES,
      DEFAULT_TOKEN_WEIGHTS,
    );
    // Haiku: (1M + 10M*0.1) * $1 + 0.2M * $5 = 2 + 1 = 3.00
    assert.ok(Math.abs((cost.per_model[HAIKU_4_5] ?? 0) - 3) < 1e-9);
    // Sonnet: (0.1M + 0.08M*1.25) * $2 + 0.01M * $10 = 0.4 + 0.1 = 0.50
    assert.ok(Math.abs((cost.per_model[SONNET_5] ?? 0) - 0.5) < 1e-9);
    // 50 searches at $10 per 1,000
    assert.ok(Math.abs(cost.search_usd - 0.5) < 1e-9);
    // 3.00 + 0.50 + 0.50
    assert.ok(Math.abs(cost.total_usd - 4) < 1e-9);
    assert.deepEqual(cost.unpriced, []);
  });

  test('a model with no price is flagged and left out, so the total is declared a floor', () => {
    const cost = estimateCost({ 'claude-unknown': totals({ input_tokens: 1_000_000 }) }, DEFAULT_PRICES, DEFAULT_TOKEN_WEIGHTS);
    assert.equal(cost.total_usd, 0);
    assert.deepEqual(cost.unpriced, ['claude-unknown']);
    assert.match(describeEstimate(cost, DEFAULT_PRICES), /floor: no price for claude-unknown/);
  });
});

describe('describeEstimate', () => {
  test('always says ESTIMATE, names the table date, and says it is unchecked', () => {
    const text = describeEstimate(estimateCost({}, DEFAULT_PRICES, DEFAULT_TOKEN_WEIGHTS), DEFAULT_PRICES);
    assert.match(text, /^ESTIMATE ~\$0\.00/);
    assert.match(text, /dated 2026-10-13/);
    assert.match(text, /not checked against current pricing/);
    assert.match(text, /--price/);
  });

  test('says so when the table was overridden', () => {
    const prices = applyPriceOverrides(DEFAULT_PRICES, [`${SONNET_5}=2,10`], 12);
    const text = describeEstimate(estimateCost({}, prices, DEFAULT_TOKEN_WEIGHTS), prices);
    assert.match(text, new RegExp(`overridden for ${SONNET_5}, web_search`));
    assert.doesNotMatch(text, /not checked/);
  });
});

describe('applyPriceOverrides', () => {
  test('replaces one model, leaves the others, and does not mutate the defaults', () => {
    const prices = applyPriceOverrides(DEFAULT_PRICES, [`${SONNET_5}=2.5,12.5`]);
    assert.deepEqual(prices.models[SONNET_5], { input_per_mtok: 2.5, output_per_mtok: 12.5 });
    assert.deepEqual(prices.models[HAIKU_4_5], DEFAULT_PRICES.models[HAIKU_4_5]);
    assert.deepEqual(DEFAULT_PRICES.models[SONNET_5], { input_per_mtok: 2, output_per_mtok: 10 });
    assert.deepEqual(prices.overridden, [SONNET_5]);
  });

  test('a malformed spec throws rather than silently keeping the default', () => {
    assert.throws(() => applyPriceOverrides(DEFAULT_PRICES, ['claude-sonnet-5=three,15']), /--price must look like/);
    assert.throws(() => applyPriceOverrides(DEFAULT_PRICES, ['no-equals-sign']), /--price must look like/);
    assert.throws(() => applyPriceOverrides(DEFAULT_PRICES, [], -1), /--search-price/);
  });
});
