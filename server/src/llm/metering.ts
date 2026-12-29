// ── Token metering and spend cap ──────────────────────────────────────────────
//
// Wraps any LlmClient and counts what it actually consumed, per model. Exists
// because this project had no accounting at all: every call returned `usage` and
// nothing looked at it, so a session's cost was invisible until a billing page
// said otherwise.
//
// It counts TOKENS, not dollars, and that is deliberate. CLAUDE.md: "Pricing is a
// moving target — do not hardcode assumptions." A rate baked in here would be
// wrong within months and would be trusted anyway because it printed a dollar
// sign. Pass `--rate-in`/`--rate-out` if you want an estimate; the token counts
// are the fact, the money is your arithmetic.
//
// WHAT COUNTS TOWARD THE CAP
//
// A response reports four token figures, and the cap used to look at two of them.
// `input_tokens` is only the part of the prompt that was neither read from nor written
// to the cache, so a cached pipeline reports a few hundred "input" tokens per call while
// moving tens of thousands — the cap was blind to exactly the traffic prompt caching
// creates. All four now count, each scaled by a WEIGHT RELATIVE TO ONE ORDINARY INPUT
// TOKEN:
//
//   input_tokens                  1     the unit
//   output_tokens                 1     unchanged from before, so the default cap means what
//                                       it always did. Output really costs several times an
//                                       input token; pass a larger weight to reflect that.
//   cache_creation_input_tokens   1.25  a cache write is billed at a premium over input
//   cache_read_input_tokens       0.1   a cache read is billed at a fraction of input
//
// The two cache weights are the published multiples of the base input price (and so move
// only if the platform changes how caching is priced) — they are ratios, not prices, and
// no dollar figure appears anywhere in this file. Override them with `weights` if that
// happens. `totalTokens` is the weighted figure the cap compares against; `rawTokens` is
// the plain sum, for anyone who wants the unweighted count.
//
// WEB SEARCHES
//
// Server-side searches (citedSearch) are billed per search on top of tokens. They are
// COUNTED per model (`searches`, from usage.server_tool_use.web_search_requests) and
// priced in the optional estimate, but they carry no weight toward the TOKEN cap: a
// search is not a token. The cap is a seatbelt on tokens; the estimate line is where
// the search fee shows up.
//
// THE ESTIMATE
//
// Pass `prices` (llm/pricing.ts) and the report and the per-minute line carry one
// dollar figure, labelled an ESTIMATE with the date of the table behind it. Without
// `prices` no dollar figure is printed anywhere.

import { describeEstimate, estimateCost, type PriceTable } from './pricing.ts';
import type {
  CitedSearchClient,
  CitedSearchOptions,
  CitedSearchResult,
  LlmCallOptions,
  LlmUsage,
  StructuredCompleteResult,
} from './types.ts';

export interface ModelTotals {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  /** Calls whose cacheable prefix produced no cache read. Each one is full price. */
  uncached_calls: number;
  /** Server-side web searches run (billed per search, outside the token counts). */
  searches: number;
}

/** Multipliers on one ordinary input token. See the header for what they are and are not. */
export interface TokenWeights {
  input: number;
  output: number;
  cache_creation: number;
  cache_read: number;
}

export const DEFAULT_TOKEN_WEIGHTS: Readonly<TokenWeights> = {
  input: 1,
  output: 1,
  cache_creation: 1.25,
  cache_read: 0.1,
};

export interface MeteringOptions {
  /**
   * Stop making calls once the weighted total (`totalTokens`: input, output, cache
   * writes and cache reads, each by its weight) crosses this. The next call throws
   * instead of spending. Omit for no cap — which is what burned the credits that
   * motivated this file.
   */
  maxTokens?: number;
  /** Override any of DEFAULT_TOKEN_WEIGHTS. */
  weights?: Partial<TokenWeights>;
  /** Called once, when the cap is first crossed — right after the call that crossed it,
   *  or before the next call if something else got there first. */
  onExceeded?: (totals: Readonly<Record<string, ModelTotals>>) => void;
  /** A price table for the ESTIMATE line. Omit and no dollar figure is ever printed. */
  prices?: Readonly<PriceTable>;
}

export class SpendCapExceededError extends Error {
  constructor(used: number, cap: number) {
    super(
      `[metering] token cap reached: ${Math.round(used).toLocaleString()} of ${cap.toLocaleString()} ` +
        `weighted tokens used (input, output, cache writes and cache reads). No further model calls will be made. ` +
        `Raise --max-tokens deliberately, or stop the session.`,
    );
    this.name = 'SpendCapExceededError';
  }
}

function emptyTotals(): ModelTotals {
  return {
    calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    uncached_calls: 0,
    searches: 0,
  };
}

export class MeteredLlmClient implements CitedSearchClient {
  readonly #inner: CitedSearchClient;
  readonly #maxTokens: number | undefined;
  readonly #weights: Readonly<TokenWeights>;
  readonly #onExceeded: ((totals: Readonly<Record<string, ModelTotals>>) => void) | undefined;
  readonly #prices: Readonly<PriceTable> | undefined;
  readonly #byModel = new Map<string, ModelTotals>();
  #exceededFired = false;

  constructor(inner: CitedSearchClient, opts: MeteringOptions = {}) {
    this.#inner = inner;
    this.#maxTokens = opts.maxTokens;
    this.#weights = { ...DEFAULT_TOKEN_WEIGHTS, ...opts.weights };
    this.#onExceeded = opts.onExceeded;
    this.#prices = opts.prices;
  }

  get byModel(): Readonly<Record<string, ModelTotals>> {
    return Object.fromEntries(this.#byModel);
  }

  /** What the cap compares against: every token class, weighted. See the header. */
  get totalTokens(): number {
    let sum = 0;
    for (const t of this.#byModel.values()) sum += this.#weighted(t);
    return Math.round(sum);
  }

  /** The plain sum of all four token classes, unweighted. */
  get rawTokens(): number {
    let sum = 0;
    for (const t of this.#byModel.values()) {
      sum += t.input_tokens + t.output_tokens + t.cache_creation_input_tokens + t.cache_read_input_tokens;
    }
    return sum;
  }

  #weighted(t: ModelTotals): number {
    const w = this.#weights;
    return (
      t.input_tokens * w.input +
      t.output_tokens * w.output +
      t.cache_creation_input_tokens * w.cache_creation +
      t.cache_read_input_tokens * w.cache_read
    );
  }

  get totalCalls(): number {
    let sum = 0;
    for (const t of this.#byModel.values()) sum += t.calls;
    return sum;
  }

  get totalSearches(): number {
    let sum = 0;
    for (const t of this.#byModel.values()) sum += t.searches;
    return sum;
  }

  /** Checked BEFORE a call, so the cap bounds spend rather than reporting it after the fact. */
  #assertUnderCap(): void {
    if (this.#maxTokens !== undefined && this.totalTokens >= this.#maxTokens) {
      this.#fireExceeded();
      throw new SpendCapExceededError(this.totalTokens, this.#maxTokens);
    }
  }

  #fireExceeded(): void {
    if (this.#exceededFired) return;
    this.#exceededFired = true;
    this.#onExceeded?.(this.byModel);
  }

  async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    this.#assertUnderCap();
    const result = await this.#inner.structuredComplete<T>(options);
    this.#record(options.model, result.usage);
    return result;
  }

  async citedSearch(options: CitedSearchOptions): Promise<CitedSearchResult> {
    this.#assertUnderCap();
    const result = await this.#inner.citedSearch(options);
    this.#record(options.model, result.usage);
    return result;
  }

  #record(model: string, usage: LlmUsage): void {
    let totals = this.#byModel.get(model);
    if (!totals) {
      totals = emptyTotals();
      this.#byModel.set(model, totals);
    }
    totals.calls++;
    totals.input_tokens += usage.input_tokens;
    totals.output_tokens += usage.output_tokens;
    totals.cache_read_input_tokens += usage.cache_read_input_tokens ?? 0;
    totals.cache_creation_input_tokens += usage.cache_creation_input_tokens ?? 0;
    totals.searches += usage.web_search_requests ?? 0;
    if ((usage.cache_read_input_tokens ?? 0) === 0) totals.uncached_calls++;

    // Reported the moment the call that crossed the cap lands, not when the next one is
    // refused: a run that stops making calls would otherwise never say so.
    if (this.#maxTokens !== undefined && this.totalTokens >= this.#maxTokens) this.#fireExceeded();
  }

  /** The estimate line, or null when no price table was given. */
  estimateLine(): string | null {
    if (this.#prices === undefined) return null;
    return describeEstimate(estimateCost(this.byModel, this.#prices, this.#weights), this.#prices);
  }

  /**
   * The once-a-minute progress block: a totals line, then one line per model. Short
   * model names; every figure is a running total since the process started.
   */
  meterLines(): string[] {
    const cap = this.#maxTokens !== undefined ? `/${this.#maxTokens.toLocaleString()}` : '';
    const lines = [`[meter] ${this.totalCalls} calls · ${this.totalTokens.toLocaleString()}${cap} tokens · ${this.totalSearches} searches`];
    for (const [model, t] of this.#byModel) {
      lines.push(
        `[meter]   ${model}: ${t.calls} calls · in ${t.input_tokens.toLocaleString()} · out ${t.output_tokens.toLocaleString()}` +
          ` · cache read ${t.cache_read_input_tokens.toLocaleString()} · cache write ${t.cache_creation_input_tokens.toLocaleString()}` +
          ` · searches ${t.searches}`,
      );
    }
    const estimate = this.estimateLine();
    if (estimate !== null) lines.push(`[meter]   ${estimate}`);
    return lines;
  }

  /** Human-readable summary. Printed at shutdown so a session always ends with its bill. */
  report(): string {
    const lines: string[] = [];
    lines.push('── token usage ─────────────────────────────────────────────');
    if (this.#byModel.size === 0) {
      lines.push('  no model calls made');
      return lines.join('\n');
    }
    for (const [model, t] of this.#byModel) {
      lines.push(`  ${model}`);
      lines.push(
        `    calls ${t.calls}  ·  in ${t.input_tokens.toLocaleString()}  ·  out ${t.output_tokens.toLocaleString()}` +
          `  ·  searches ${t.searches}`,
      );
      lines.push(
        `    cache write ${t.cache_creation_input_tokens.toLocaleString()}  ·  ` +
          `cache read ${t.cache_read_input_tokens.toLocaleString()}  ·  ` +
          `uncached calls ${t.uncached_calls}/${t.calls}`,
      );
      lines.push(`    counted toward cap ${Math.round(this.#weighted(t)).toLocaleString()}`);
    }
    const w = this.#weights;
    lines.push(
      `  TOTAL ${this.totalCalls} calls · ${Math.round(this.totalTokens).toLocaleString()} weighted tokens ` +
        `(${this.rawTokens.toLocaleString()} raw) — weights in ${w.input} · out ${w.output} · ` +
        `cache write ${w.cache_creation} · cache read ${w.cache_read}`,
    );
    lines.push(`  searches ${this.totalSearches} (counted, not weighted into the token cap)`);
    const estimate = this.estimateLine();
    if (estimate !== null) lines.push(`  ${estimate}`);
    return lines.join('\n');
  }
}
