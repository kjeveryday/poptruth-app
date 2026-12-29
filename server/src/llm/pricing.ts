// ── Cost ESTIMATE ─────────────────────────────────────────────────────────────
//
// An estimate, not a bill. CLAUDE.md: "Pricing is a moving target — do not hardcode
// assumptions." These numbers are a starting point so a run can show a rough dollar
// figure next to its token count; every place they are printed says "estimate", names
// the date they were written, and says how to override them.
//
// WHERE THE NUMBERS COME FROM. Haiku 4.5 ($1 / $5) and Sonnet 5 ($2 / $10) are the
// rates in Anthropic's model table as cached in the Claude API reference on 2026-10-06;
// the per-search fee is the list price as the author knew it. None of it is read from
// a bill. If an estimate matters, compare it with the Console's usage page.
//
// Cache classes use the meter's own weights (metering.ts DEFAULT_TOKEN_WEIGHTS), which
// are ratios to the input price, so a platform change to caching is one override away.
//
// Override on the command line:  --price claude-sonnet-5=2,10   --search-price 10

import { HAIKU_4_5, SONNET_5 } from './models.ts';
import type { ModelTotals, TokenWeights } from './metering.ts';

export interface ModelPrice {
  /** USD per million ordinary input tokens. */
  input_per_mtok: number;
  /** USD per million output tokens. */
  output_per_mtok: number;
}

export interface PriceTable {
  /** When these numbers were written down. Printed next to every estimate. */
  as_of: string;
  models: Record<string, ModelPrice>;
  /** USD per 1,000 server-side web searches. */
  search_per_1000: number;
  /** What was changed from the defaults on the command line. */
  overridden: string[];
}

export const DEFAULT_PRICES: Readonly<PriceTable> = {
  as_of: '2026-10-13',
  models: {
    [HAIKU_4_5]: { input_per_mtok: 1, output_per_mtok: 5 },
    // From Anthropic's model table as cached in the Claude API reference on
    // 2026-10-06 ($2 / $10). Still an estimate: check current rates before relying on it.
    [SONNET_5]: { input_per_mtok: 2, output_per_mtok: 10 },
  },
  search_per_1000: 10,
  overridden: [],
};

/**
 * `--price <model-id>=<input>,<output>` (USD per million tokens), repeatable, and
 * `--search-price <usd per 1000 searches>`. Throws on a malformed value: a typo that
 * silently fell back to the default would print a confident wrong number.
 */
export function applyPriceOverrides(
  base: Readonly<PriceTable>,
  priceSpecs: readonly string[],
  searchPer1000?: number,
): PriceTable {
  const models: Record<string, ModelPrice> = { ...base.models };
  const overridden = [...base.overridden];
  for (const spec of priceSpecs) {
    const m = /^([^=\s]+)=([0-9]*\.?[0-9]+),([0-9]*\.?[0-9]+)$/.exec(spec.trim());
    if (!m) throw new Error(`--price must look like "<model-id>=<input>,<output>" (USD per million tokens), got "${spec}"`);
    models[m[1]!] = { input_per_mtok: Number(m[2]), output_per_mtok: Number(m[3]) };
    overridden.push(m[1]!);
  }
  if (searchPer1000 !== undefined && (!Number.isFinite(searchPer1000) || searchPer1000 < 0)) {
    throw new Error(`--search-price must be a number of USD per 1,000 searches >= 0, got "${searchPer1000}"`);
  }
  return {
    as_of: base.as_of,
    models,
    search_per_1000: searchPer1000 ?? base.search_per_1000,
    overridden: searchPer1000 !== undefined ? [...overridden, 'web_search'] : overridden,
  };
}

export interface CostEstimate {
  total_usd: number;
  /** Per model, USD; null when the table has no price for it (and it is not in `total_usd`). */
  per_model: Record<string, number | null>;
  search_usd: number;
  /** Model ids that were metered but have no price. The total is a floor when this is non-empty. */
  unpriced: string[];
}

export function estimateCost(
  byModel: Readonly<Record<string, ModelTotals>>,
  prices: Readonly<PriceTable>,
  weights: Readonly<TokenWeights>,
): CostEstimate {
  const per_model: Record<string, number | null> = {};
  const unpriced: string[] = [];
  let tokensUsd = 0;
  let searches = 0;
  for (const [model, t] of Object.entries(byModel)) {
    searches += t.searches;
    const price = prices.models[model];
    if (!price) {
      per_model[model] = null;
      unpriced.push(model);
      continue;
    }
    const inputEquivalent =
      t.input_tokens + t.cache_creation_input_tokens * weights.cache_creation + t.cache_read_input_tokens * weights.cache_read;
    const usd = (inputEquivalent * price.input_per_mtok + t.output_tokens * price.output_per_mtok) / 1_000_000;
    per_model[model] = usd;
    tokensUsd += usd;
  }
  const search_usd = (searches * prices.search_per_1000) / 1000;
  return { total_usd: tokensUsd + search_usd, per_model, search_usd, unpriced };
}

/** The one line that carries an estimate, always labelled as one. */
export function describeEstimate(cost: CostEstimate, prices: Readonly<PriceTable>): string {
  const total = `~$${cost.total_usd.toFixed(2)}`;
  const floor = cost.unpriced.length > 0 ? ` (floor: no price for ${cost.unpriced.join(', ')})` : '';
  const source =
    prices.overridden.length > 0
      ? `price table dated ${prices.as_of}, overridden for ${prices.overridden.join(', ')}`
      : `price table dated ${prices.as_of}, not checked against current pricing; override with --price / --search-price`;
  return `ESTIMATE ${total}${floor} — ${source}`;
}
