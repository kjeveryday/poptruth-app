// ── Anthropic client ──────────────────────────────────────────────────────────
//
// A thin wrapper over @anthropic-ai/sdk exposing two methods. structuredComplete()
// is the one every track uses: CLAUDE.md non-negotiable 5 — fixed pipelines, not
// agent loops; every model call is a single structured call with a known schema.
// citedSearch() is the single exception, for retrieval: one request, one
// server-side web search, plain prose whose only use is the citations the API
// attaches (citations and structured output cannot be combined). Neither is a Tool
// Runner and neither drives a tool-use loop.
//
// Non-goals: no other tool-use, no batching, no token counting, no Managed Agents.
// Add those only if a PRD asks for them — this file is the seam every track
// (verdict, rhetoric, context) is expected to build on, so keep it small.

import Anthropic from '@anthropic-ai/sdk';
import { HAIKU_4_5, SONNET_5, type ModelId } from './models.ts';
import type {
  CitedSearchClient,
  CitedSearchOptions,
  CitedSearchResult,
  LlmCallOptions,
  LlmClient,
  LlmMessage,
  LlmMessageContent,
  LlmUsage,
  PromptTextBlock,
  StructuredCompleteResult,
  ThinkingConfig,
  WebSearchCitation,
  WebSearchEvidence,
  WebSearchHit,
  WebSearchOption,
} from './types.ts';

// ── Sampling-param guard (Sonnet 5) ──────────────────────────────────────────
//
// CLAUDE.md: "Sonnet 5 rejects non-default sampling parameters. Do not send
// temperature, top_p, or top_k — it returns a 400." SonnetCallOptions has no
// field for any of these (see types.ts), which stops a caller writing a
// literal options object with one. This function is the runtime backstop for
// the case that slips past the compiler: an options object assembled
// dynamically (e.g. `{ ...sharedDefaults, model: SONNET_5 }` where
// sharedDefaults happens to carry `temperature`) is not a literal, so
// TypeScript's excess-property check does not fire on it.

const FORBIDDEN_SONNET_SAMPLING_KEYS = ['temperature', 'top_p', 'top_k', 'topP', 'topK'] as const;

export function assertNoSamplingParamsForSonnet(options: LlmCallOptions): void {
  if (options.model !== SONNET_5) return;
  for (const key of FORBIDDEN_SONNET_SAMPLING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(options, key)) {
      throw new Error(
        `[llm] Sonnet 5 rejects sampling parameter "${key}" (CLAUDE.md: it returns a 400). ` +
          `SonnetCallOptions has no field for it — this options object must have been built ` +
          `dynamically. Remove "${key}" before calling structuredComplete().`,
      );
    }
  }
}

// ── Prompt cache minimums ─────────────────────────────────────────────────────
//
// CLAUDE.md: "Prompt-cache minimums differ by model. Haiku 4.5 needs a
// 4096-token prefix before anything caches; Sonnet 5 needs 1024. A shorter
// system prompt silently does not cache."

export const CACHE_MINIMUM_TOKENS: Record<ModelId, number> = {
  [HAIKU_4_5]: 4096,
  [SONNET_5]: 1024,
};

/**
 * Chars/4 heuristic. This is deliberately not a real tokenizer — it exists
 * only to catch an obviously-too-short cacheable prefix at call time, not to
 * predict billed tokens. Use usage.cache_read_input_tokens (verifyCache()) for
 * ground truth.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Logs a warning when a caller marks a system prefix cacheable that is too
 * short to ever cache for that model. CLAUDE.md says verify, don't assume —
 * this is the "don't even bother sending it" half of that; verifyCache() is
 * the "confirm it actually happened" half.
 */
export function warnIfPrefixTooShortToCache(options: LlmCallOptions): void {
  const system = options.system ?? [];
  if (!system.some((block) => block.cacheable)) return;

  const prefixText = system.map((block) => block.text).join('\n');
  const estimated = estimateTokens(prefixText);
  const minimum = CACHE_MINIMUM_TOKENS[options.model];
  if (estimated < minimum) {
    console.warn(
      `[llm] system prefix marked cacheable is ~${estimated} tokens, below the ${minimum}-token ` +
        `minimum for ${options.model} — it will not cache (CLAUDE.md: prompt-cache minimums differ ` +
        `by model; a shorter system prompt silently does not cache).`,
    );
  }
}

/**
 * CLAUDE.md: "Verify with usage.cache_read_input_tokens — do not assume."
 * Reads the field a caller is told to check, rather than inferring a cache hit
 * from anything else.
 */
export function verifyCache(usage: LlmUsage): boolean {
  return (usage.cache_read_input_tokens ?? 0) > 0;
}

// ── Streaming threshold ───────────────────────────────────────────────────────
//
// CLAUDE.md: "Stream any call with max_tokens above ~16000 or it risks an HTTP
// timeout."

const STREAMING_THRESHOLD_TOKENS = 16_000;

// ── Request construction ──────────────────────────────────────────────────────

function toContentBlockParam(block: PromptTextBlock): Anthropic.TextBlockParam {
  return {
    type: 'text',
    text: block.text,
    ...(block.cacheable ? { cache_control: { type: 'ephemeral' as const } } : {}),
  };
}

function toMessageContent(content: LlmMessageContent): string | Anthropic.TextBlockParam[] {
  return typeof content === 'string' ? content : content.map(toContentBlockParam);
}

function toAnthropicMessages(messages: LlmMessage[]): Anthropic.MessageParam[] {
  return messages.map((m) => ({ role: m.role, content: toMessageContent(m.content) }));
}

function toAnthropicSystem(system: PromptTextBlock[] | undefined): Anthropic.TextBlockParam[] | undefined {
  if (!system || system.length === 0) return undefined;
  return system.map(toContentBlockParam);
}

function toAnthropicThinking(thinking: ThinkingConfig): Anthropic.ThinkingConfigParam {
  if (thinking.type === 'disabled') return { type: 'disabled' };
  return { type: 'adaptive', ...(thinking.display ? { display: thinking.display } : {}) };
}

/**
 * web_search_20250305, deliberately not web_search_20260209. Measured 2026-10-13: the newer
 * tool filters results through code execution and returns no readable page text and no
 * citations; the older one returns citations with verbatim `cited_text`, in about half the
 * time and under half the tokens. Evidence we can quote is the whole point.
 */
export const WEB_SEARCH_TOOL_TYPE = 'web_search_20250305';

function toWebSearchTool(opts: WebSearchOption): Anthropic.WebSearchTool20250305 {
  return {
    type: WEB_SEARCH_TOOL_TYPE,
    name: 'web_search',
    ...(opts.maxUses !== undefined ? { max_uses: opts.maxUses } : {}),
    ...(opts.allowedDomains !== undefined ? { allowed_domains: opts.allowedDomains } : {}),
    ...(opts.blockedDomains !== undefined ? { blocked_domains: opts.blockedDomains } : {}),
  };
}

function buildParams(options: LlmCallOptions): Anthropic.MessageCreateParamsNonStreaming {
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: options.model,
    max_tokens: options.maxTokens,
    messages: toAnthropicMessages(options.messages),
    output_config: {
      format: { type: 'json_schema', schema: options.outputSchema.schema },
      ...(options.model === SONNET_5 ? { effort: options.effort } : {}),
    },
  };

  const system = toAnthropicSystem(options.system);
  if (system) params.system = system;

  if (options.model === HAIKU_4_5 && options.temperature !== undefined) {
    params.temperature = options.temperature;
  }

  if (options.model === SONNET_5 && options.thinking) {
    params.thinking = toAnthropicThinking(options.thinking);
  }

  return params;
}

/** Request for citedSearch(): plain text (no output_config.format — it cannot be combined with citations). */
export function buildCitedSearchParams(options: CitedSearchOptions): Anthropic.MessageCreateParamsNonStreaming {
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: options.model,
    max_tokens: options.maxTokens,
    messages: toAnthropicMessages(options.messages),
    output_config: { effort: options.effort },
    tools: [toWebSearchTool(options.webSearch)],
  };
  const system = toAnthropicSystem(options.system);
  if (system) params.system = system;
  if (options.thinking) params.thinking = toAnthropicThinking(options.thinking);
  return params;
}

// ── Response parsing ──────────────────────────────────────────────────────────

/**
 * Structured outputs (output_config.format) guarantee schema-valid JSON in the
 * response text, so a plain JSON.parse is correct and sufficient. The
 * extension's parseArray() (indexOf '[' / lastIndexOf ']' + bare try/catch,
 * service-worker-ex.js) is the defect this replaces, not a pattern to copy —
 * CLAUDE.md is explicit that regex JSON extraction is never acceptable here.
 */
export function extractStructuredData<T>(message: Anthropic.Message): T {
  const text = message.content.find((block): block is Anthropic.TextBlock => block.type === 'text')?.text;
  if (text === undefined) {
    throw new Error('[llm] response has no text content block to parse as structured output');
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    // Truncation is the overwhelmingly common cause and it is NOT a structured-output
    // failure. Found live: a lens capped at 256 max_tokens returned JSON cut off
    // mid-string, and the old message blamed output_config.format — which sends the
    // reader to look at schemas when the actual fix is a token budget.
    //
    // Sonnet 5 runs adaptive thinking by default (CLAUDE.md), so thinking tokens come
    // out of the same budget and a cap that looks generous for the visible answer can
    // still truncate it.
    if (message.stop_reason === 'max_tokens') {
      throw new LlmTruncationError(
        `[llm] response hit max_tokens (${message.usage.output_tokens} output tokens) and was cut off ` +
          `mid-JSON — raise max_tokens for this call. This is a token-budget failure, ` +
          `not a schema failure. Underlying parse error: ${(err as Error).message}`,
        message.usage.output_tokens,
      );
    }
    throw new Error(
      `[llm] response text was not valid JSON despite output_config.format ` +
        `(stop_reason: ${message.stop_reason ?? 'unknown'}): ${(err as Error).message}`,
    );
  }
}

// ── Web-search evidence ───────────────────────────────────────────────────────
//
// Lifts what the search tool really returned off the response: the result list
// (web_search_tool_result blocks) and the excerpts the API attached to the model's
// text as citations. Callers build sources from THIS, never from anything the model
// wrote. Exported for tests.

export function extractWebSearchEvidence(message: Anthropic.Message): WebSearchEvidence {
  const results: WebSearchHit[] = [];
  const seen = new Set<string>();
  const citations: WebSearchCitation[] = [];

  for (const block of message.content) {
    if (block.type === 'web_search_tool_result') {
      // A failed search carries an error object here, not a result array.
      if (!Array.isArray(block.content)) continue;
      for (const r of block.content) {
        if (!r.url || seen.has(r.url)) continue;
        seen.add(r.url);
        results.push({
          url: r.url,
          ...(r.title ? { title: r.title } : {}),
          ...(r.page_age ? { page_age: r.page_age } : {}),
        });
      }
    } else if (block.type === 'text' && block.citations) {
      for (const c of block.citations) {
        if (c.type !== 'web_search_result_location' || !c.url || !c.cited_text) continue;
        citations.push({ url: c.url, ...(c.title ? { title: c.title } : {}), cited_text: c.cited_text });
      }
    }
  }
  return { results, citations };
}

/**
 * A call was cut off by its token budget. Distinct from a schema violation so a
 * caller — or a human reading a log at 2am during a broadcast — can tell "give it
 * more room" apart from "the model returned the wrong shape."
 */
export class LlmTruncationError extends Error {
  readonly outputTokens: number;
  constructor(message: string, outputTokens: number) {
    super(message);
    this.name = 'LlmTruncationError';
    this.outputTokens = outputTokens;
  }
}

export function toLlmUsage(usage: Anthropic.Usage): LlmUsage {
  const searches = usage.server_tool_use?.web_search_requests;
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    ...(searches != null ? { web_search_requests: searches } : {}),
    ...(usage.cache_creation_input_tokens != null
      ? { cache_creation_input_tokens: usage.cache_creation_input_tokens }
      : {}),
    ...(usage.cache_read_input_tokens != null
      ? { cache_read_input_tokens: usage.cache_read_input_tokens }
      : {}),
  };
}

// ── Time limits ───────────────────────────────────────────────────────────────
//
// Measured failure this exists for: a run hung at shutdown with a model call in flight.
// Three things in the SDK can wait for a very long time, and none of them is bounded by
// the SDK's own `timeout` option (default 10 minutes):
//   1. a retry sleeps for whatever `retry-after` / `retry-after-ms` the server sent, with
//      no ceiling (client.js retryRequest) and the sleep cannot be aborted;
//   2. the per-attempt timer is armed around fetch() and cleared the moment response
//      HEADERS arrive, so a body that stalls afterwards is never timed;
//   3. nothing bounds the SUM of attempts and sleeps.
// So the limits are layered: capRetryAfter() bounds (1) at the transport, `timeout` bounds
// the wait for headers, and callDeadline() bounds the whole call, bodies and retries
// included. A call that overruns ends in LlmTimeoutError, which callers treat as a normal
// logged defect.

/**
 * Initial values, chosen as a backstop for calls that name no limit of their own (the
 * context and rhetoric tracks): nothing on the live path should legitimately take longer.
 * The verdict track passes tighter, per-stage limits (fast pass 6 s, panel lens 15 s since run seven). They
 * are unmeasured guesses sized from the 2026-10-13 run (fast pass 2.6-3.1 s, panel
 * 3-7 s, a native search call 6.4-7.7 s); tuning them is part of the next real run.
 */
export const DEFAULT_LLM_TIMEOUTS = {
  /** The whole call: all attempts and all waits between them. */
  totalMs: 30_000,
  /** One attempt's wait for the response to start. */
  attemptMs: 20_000,
  /** The longest a server-requested retry delay is honoured. A larger one is shortened to this. */
  maxRetryAfterMs: 2_000,
} as const;

/** A call ran past its time limit. `scope` says which limit: the whole call, or one attempt. */
export class LlmTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly scope: 'call' | 'attempt';
  constructor(timeoutMs: number, scope: 'call' | 'attempt', what = 'model call') {
    super(`[llm] ${what} exceeded its ${scope === 'call' ? 'total' : 'per-attempt'} limit of ${timeoutMs} ms`);
    this.name = 'LlmTimeoutError';
    this.timeoutMs = timeoutMs;
    this.scope = scope;
  }
}

/** Timer functions, injectable so a test can drive the call deadline without waiting. */
export interface LlmTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: LlmTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * A copy of an error response whose retry delay is at most `maxMs`. The SDK reads
 * `retry-after-ms` first and `retry-after` (seconds or an HTTP date) second, and honours
 * either without limit; this leaves one header, `retry-after-ms`, already capped. A response
 * that asks for a shorter wait, or carries no retry header, is returned as it is.
 */
export function capRetryAfter(response: Response, maxMs: number, now: () => number = Date.now): Response {
  if (response.ok) return response;
  const ms = response.headers.get('retry-after-ms');
  const seconds = response.headers.get('retry-after');
  if (ms === null && seconds === null) return response;

  let requested: number | undefined;
  const fromMs = ms === null ? NaN : Number.parseFloat(ms);
  if (!Number.isNaN(fromMs)) {
    requested = fromMs;
  } else if (seconds !== null) {
    const fromSeconds = Number.parseFloat(seconds);
    requested = Number.isNaN(fromSeconds) ? Date.parse(seconds) - now() : fromSeconds * 1000;
  }
  // Unparseable: the SDK would ignore it and use its own backoff (bounded at 8 s).
  if (requested === undefined || Number.isNaN(requested) || requested <= maxMs) return response;

  const headers = new Headers(response.headers);
  headers.delete('retry-after');
  headers.set('retry-after-ms', String(Math.max(1, Math.floor(maxMs))));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** `fetch` with capRetryAfter() applied to every response. What the SDK is given as its transport. */
export function fetchWithRetryAfterCap(inner: typeof fetch, maxMs: number): typeof fetch {
  return async (input, init) => capRetryAfter(await inner(input, init), maxMs);
}

/**
 * Runs `run` under a hard wall-clock limit. At the limit the signal is aborted (so the
 * request and any body read are torn down) and the caller gets an LlmTimeoutError at once,
 * whatever the SDK is still doing underneath: a retry sleep it cannot cancel finishes in
 * the background, bounded by capRetryAfter(), and its result is discarded.
 */
export async function callDeadline<T>(
  totalMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  opts: { signal?: AbortSignal | undefined; timers?: LlmTimers; what?: string } = {},
): Promise<T> {
  const timers = opts.timers ?? REAL_TIMERS;
  const controller = new AbortController();
  const signal = opts.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, opts.signal]);
  let handle: unknown;
  const deadline = new Promise<never>((_, reject) => {
    handle = timers.setTimeout(() => {
      controller.abort();
      reject(new LlmTimeoutError(totalMs, 'call', opts.what));
    }, totalMs);
  });
  try {
    // `run` may reject after the deadline already won; Promise.race has attached a handler
    // to it, so that late rejection is not an unhandled one.
    return await Promise.race([run(signal), deadline]);
  } finally {
    timers.clearTimeout(handle);
  }
}

/** The SDK's own per-attempt timeout, reported as the same error type the call deadline throws. */
function asLlmTimeout(err: unknown, attemptMs: number): unknown {
  return err instanceof Anthropic.APIConnectionTimeoutError ? new LlmTimeoutError(attemptMs, 'attempt') : err;
}

/** The SDK takes whole milliseconds, and a limit of zero or less would mean "none". */
function positiveMs(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`[llm] ${name} must be a positive number of milliseconds, got ${String(value)}`);
  }
  return Math.ceil(value);
}

// ── AnthropicLlmClient ────────────────────────────────────────────────────────

export interface AnthropicLlmClientOptions {
  /** Defaults to ANTHROPIC_API_KEY / an `ant auth login` profile, same as a bare `new Anthropic()`. */
  apiKey?: string;
  /** Client-level default. Per-call `maxRetries` (LlmCallOptions) overrides this for one call. */
  maxRetries?: number;
  /**
   * Sent as `anthropic-workspace-id` on every request. Defaults to
   * ANTHROPIC_WORKSPACE_ID. Required by keys that are not tied to a workspace
   * (the API answers 400 without it); harmless to omit for keys that are.
   */
  workspaceId?: string;
  /** Default limit on a whole call, retries included (ms). DEFAULT_LLM_TIMEOUTS.totalMs. */
  timeoutMs?: number;
  /** Default limit on one attempt's wait for a response (ms). DEFAULT_LLM_TIMEOUTS.attemptMs. */
  attemptTimeoutMs?: number;
  /** Longest server-requested retry delay honoured (ms). DEFAULT_LLM_TIMEOUTS.maxRetryAfterMs. */
  maxRetryAfterMs?: number;
  /** The transport. Injectable so a test can script responses, including a stalled one. */
  fetch?: typeof fetch;
  /** Injectable so a test can drive the call deadline. */
  timers?: LlmTimers;
}

/** The header a workspace-less key needs, or nothing. Shared with the startup key check. */
export function workspaceHeaders(workspaceId = process.env.ANTHROPIC_WORKSPACE_ID): Record<string, string> {
  return workspaceId === undefined || workspaceId === '' ? {} : { 'anthropic-workspace-id': workspaceId };
}

export class AnthropicLlmClient implements CitedSearchClient {
  readonly #client: Anthropic;
  readonly #totalMs: number;
  readonly #attemptMs: number;
  readonly #timers: LlmTimers;

  constructor(opts: AnthropicLlmClientOptions = {}) {
    this.#totalMs = positiveMs('timeoutMs', opts.timeoutMs ?? DEFAULT_LLM_TIMEOUTS.totalMs);
    this.#attemptMs = positiveMs('attemptTimeoutMs', opts.attemptTimeoutMs ?? DEFAULT_LLM_TIMEOUTS.attemptMs);
    const maxRetryAfterMs = positiveMs('maxRetryAfterMs', opts.maxRetryAfterMs ?? DEFAULT_LLM_TIMEOUTS.maxRetryAfterMs);
    this.#timers = opts.timers ?? REAL_TIMERS;
    this.#client = new Anthropic({
      ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
      ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
      timeout: this.#attemptMs,
      fetch: fetchWithRetryAfterCap(opts.fetch ?? globalThis.fetch, maxRetryAfterMs),
      defaultHeaders: workspaceHeaders(opts.workspaceId),
    });
  }

  /** Per-request SDK options: this call's attempt limit, retry count and the deadline's signal. */
  #requestOptions(
    limits: { maxRetries?: number | undefined; attemptTimeoutMs?: number | undefined },
    signal: AbortSignal,
  ): Anthropic.RequestOptions {
    return {
      timeout: positiveMs('attemptTimeoutMs', limits.attemptTimeoutMs ?? this.#attemptMs),
      signal,
      ...(limits.maxRetries !== undefined ? { maxRetries: limits.maxRetries } : {}),
    };
  }

  async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    assertNoSamplingParamsForSonnet(options);
    warnIfPrefixTooShortToCache(options);

    const params = buildParams(options);
    const totalMs = positiveMs('timeoutMs', options.timeoutMs ?? this.#totalMs);

    const message: Anthropic.Message = await callDeadline(
      totalMs,
      async (signal) => {
        const requestOptions = this.#requestOptions(options, signal);
        try {
          // CLAUDE.md: stream any call with max_tokens above ~16000 or it risks an
          // HTTP timeout.
          return options.maxTokens > STREAMING_THRESHOLD_TOKENS
            ? await this.#client.messages.stream(params, requestOptions).finalMessage()
            : await this.#client.messages.create(params, requestOptions);
        } catch (err) {
          throw asLlmTimeout(err, requestOptions.timeout ?? this.#attemptMs);
        }
      },
      { timers: this.#timers },
    );

    return {
      data: extractStructuredData<T>(message),
      usage: toLlmUsage(message.usage),
      model: options.model,
      stopReason: message.stop_reason ?? 'end_turn',
    };
  }

  async citedSearch(options: CitedSearchOptions): Promise<CitedSearchResult> {
    const params = buildCitedSearchParams(options);
    const totalMs = positiveMs('timeoutMs', options.timeoutMs ?? this.#totalMs);

    const message = await callDeadline(
      totalMs,
      async (signal) => {
        const requestOptions = this.#requestOptions(options, signal);
        try {
          return await this.#client.messages.create(params, requestOptions);
        } catch (err) {
          throw asLlmTimeout(err, requestOptions.timeout ?? this.#attemptMs);
        }
      },
      { signal: options.signal, timers: this.#timers, what: 'cited search' },
    );
    return {
      evidence: extractWebSearchEvidence(message),
      usage: toLlmUsage(message.usage),
      model: options.model,
      stopReason: message.stop_reason ?? 'end_turn',
    };
  }
}

// ── FakeLlmClient ─────────────────────────────────────────────────────────────
//
// Scripted responses, no API key, no network call, no spend. Every other
// component (verdict track, rhetoric track, context track, and this feed's own
// model-prefill.ts) is expected to test against this instead of the real
// client.

export type ScriptedResponse<T = unknown> =
  | { type: 'success'; data: T; usage?: Partial<LlmUsage>; stopReason?: string }
  | { type: 'error'; error: Error };

/** A scripted citedSearch() response. `searches` fills usage.web_search_requests (default 1). */
export type ScriptedSearchResponse =
  | {
      type: 'success';
      evidence: WebSearchEvidence;
      usage?: Partial<LlmUsage>;
      searches?: number;
      stopReason?: string;
    }
  | { type: 'error'; error: Error };

export class FakeLlmClient implements CitedSearchClient {
  #responses: ScriptedResponse[];
  #index = 0;
  readonly #calls: LlmCallOptions[] = [];
  readonly #searchResponses: ScriptedSearchResponse[] = [];
  #searchIndex = 0;
  readonly #searchCalls: CitedSearchOptions[] = [];

  constructor(responses: ScriptedResponse[] = []) {
    this.#responses = responses;
  }

  /** Every call this fake has received, in order. Assert on this to prove a call was (or wasn't) made. */
  get calls(): readonly LlmCallOptions[] {
    return this.#calls;
  }

  get callCount(): number {
    return this.#calls.length;
  }

  /** Append more scripted responses without replacing what's already queued. */
  push(...responses: ScriptedResponse[]): void {
    this.#responses.push(...responses);
  }

  async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    // Same guard as the real client — a fake that let bad requests through
    // would give every caller's tests false confidence.
    assertNoSamplingParamsForSonnet(options);
    warnIfPrefixTooShortToCache(options);

    this.#calls.push(options);

    const scripted = this.#responses[this.#index];
    this.#index++;
    if (!scripted) {
      throw new Error(
        `[FakeLlmClient] no scripted response queued for call #${this.#calls.length} ` +
          `(model ${options.model}). Pass more responses to the constructor or push().`,
      );
    }

    if (scripted.type === 'error') throw scripted.error;

    return {
      data: scripted.data as T,
      usage: { input_tokens: 0, output_tokens: 0, ...scripted.usage },
      model: options.model,
      stopReason: scripted.stopReason ?? 'end_turn',
    };
  }

  /** Every citedSearch() call this fake has received, in order. Kept apart from `calls`. */
  get searchCalls(): readonly CitedSearchOptions[] {
    return this.#searchCalls;
  }

  /** Queue citedSearch() responses. They are consumed in order, independent of structuredComplete's. */
  pushSearch(...responses: ScriptedSearchResponse[]): void {
    this.#searchResponses.push(...responses);
  }

  async citedSearch(options: CitedSearchOptions): Promise<CitedSearchResult> {
    this.#searchCalls.push(options);
    const scripted = this.#searchResponses[this.#searchIndex];
    this.#searchIndex++;
    if (!scripted) {
      throw new Error(
        `[FakeLlmClient] no scripted search response queued for citedSearch call #${this.#searchCalls.length}. ` +
          `Use pushSearch().`,
      );
    }
    if (scripted.type === 'error') throw scripted.error;
    return {
      evidence: scripted.evidence,
      usage: { input_tokens: 0, output_tokens: 0, web_search_requests: scripted.searches ?? 1, ...scripted.usage },
      model: options.model,
      stopReason: scripted.stopReason ?? 'end_turn',
    };
  }
}
