// ── LLM client types ──────────────────────────────────────────────────────────
//
// Shared shapes for server/src/llm/client.ts. This is meant to be the single
// seam every track (verdict, rhetoric, context) codes against — call sites
// should never reach past LlmClient into the raw @anthropic-ai/sdk.
//
// CLAUDE.md non-negotiable 5: fixed pipelines, not agent loops. Every model
// call is a single structured call with a known schema. There is deliberately
// one method on LlmClient — no tool-use loop, no multi-turn "agent" method, no
// second way to call the model.
//
// Non-goals: no general tool-use support (this project's model calls are fixed
// pipelines, CLAUDE.md non-negotiable 5), no batching, no token counting. Add
// those only if a PRD actually asks for them. The ONE tool call shape is
// citedSearch() below: a single request, one server-side web search, nothing
// parsed from prose — see CitedSearchClient for why it exists beside
// structuredComplete().

import type { HAIKU_4_5, ModelId, SONNET_5 } from './models.ts';

// ── Prompt content ───────────────────────────────────────────────────────────

export interface PromptTextBlock {
  type: 'text';
  text: string;
  /**
   * Marks this block as a cache boundary — the client sets
   * cache_control: {type: "ephemeral"} here. Whether it actually caches
   * depends on the model's minimum cacheable prefix (CLAUDE.md: 4096 tokens
   * for Haiku 4.5, 1024 for Sonnet 5) — see CACHE_MINIMUM_TOKENS and
   * warnIfPrefixTooShortToCache() in client.ts. Verify with verifyCache(),
   * never assume.
   */
  cacheable?: boolean;
}

export type LlmMessageContent = string | PromptTextBlock[];

export interface LlmUserMessage {
  role: 'user';
  content: LlmMessageContent;
}

export interface LlmAssistantMessage {
  role: 'assistant';
  content: LlmMessageContent;
}

export type LlmMessage = LlmUserMessage | LlmAssistantMessage;

// ── Structured output ────────────────────────────────────────────────────────

/**
 * A JSON Schema object, passed verbatim to output_config.format — never parsed
 * from free text. See client.ts's extractStructuredData() for why: the
 * extension's parseArray() (indexOf '[' / lastIndexOf ']' + bare try/catch) is
 * a defect to replace, not a pattern to copy (CLAUDE.md).
 */
export type JsonSchema = Record<string, unknown>;

export interface OutputSchema {
  /** Informational only — surfaced in error messages, not sent to the API. */
  name: string;
  schema: JsonSchema;
}

// ── Thinking / effort (Sonnet 5 only) ────────────────────────────────────────

/**
 * CLAUDE.md: Sonnet 5 runs adaptive thinking by default, and omitting
 * `thinking` entirely does NOT disable it — that is a fact about the API this
 * type cannot express by itself. A caller that really wants thinking off must
 * say `{type: "disabled"}` explicitly.
 */
export type ThinkingConfig =
  | { type: 'adaptive'; display?: 'omitted' | 'summarized' }
  | { type: 'disabled' };

/** CLAUDE.md: the main latency lever on Sonnet 5. */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// ── Web search (Sonnet 5 only, native tool) ──────────────────────────────────
//
// Native web search on Sonnet 5, used ONLY through citedSearch() below. The tool
// variant is web_search_20250305, not web_search_20260209: measured 2026-10-13,
// the newer variant (dynamic filtering through code execution) returns search
// results with no readable page text and attaches no citations, so it can never
// yield quotable evidence; the older variant returns citations carrying verbatim
// `cited_text`, in about half the time and under half the tokens.

export interface WebSearchOption {
  maxUses?: number;
  allowedDomains?: string[];
  blockedDomains?: string[];
}

// ── Usage / cache ─────────────────────────────────────────────────────────────

export interface LlmUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /** Server-side web searches the call ran (`usage.server_tool_use.web_search_requests`).
   *  Billed per search on top of tokens; absent on calls that carried no search tool. */
  web_search_requests?: number;
}

// ── Call options ──────────────────────────────────────────────────────────────

interface BaseCallOptions {
  system?: PromptTextBlock[];
  messages: LlmMessage[];
  maxTokens: number;
  outputSchema: OutputSchema;
  /**
   * SDK default is 2. CLAUDE.md: raise this for live-path calls where a
   * dropped result is visible on air.
   */
  maxRetries?: number;
  /**
   * Hard cap, in ms, on the WHOLE call: every attempt, every retry and every wait between
   * them. Omitted: the client's default (DEFAULT_LLM_TIMEOUTS.totalMs). There is no way to
   * ask for no limit. A call that passes it ends in an LlmTimeoutError, never a hang.
   */
  timeoutMs?: number;
  /** Cap, in ms, on ONE attempt's wait for the response to start. Default: the client's. */
  attemptTimeoutMs?: number;
}

/**
 * Haiku 4.5 still accepts temperature (CLAUDE.md) — Sonnet 5 does not, see
 * SonnetCallOptions below.
 */
export interface HaikuCallOptions extends BaseCallOptions {
  model: typeof HAIKU_4_5;
  temperature?: number;
}

/**
 * Sonnet 5 rejects temperature/top_p/top_k with a 400 (CLAUDE.md). This type
 * has no field for any of them, so a caller building a literal object cannot
 * even name one — that is the type-system half of the enforcement. The
 * runtime half lives in client.ts's assertNoSamplingParamsForSonnet(), for the
 * case where a caller assembles the options object dynamically (e.g. spreads
 * a shared object that happens to carry `temperature`) and the excess-property
 * check on object literals doesn't catch it.
 */
export interface SonnetCallOptions extends BaseCallOptions {
  model: typeof SONNET_5;
  /**
   * Required, not optional. CLAUDE.md: effort is the main latency lever on
   * Sonnet 5 — "set it deliberately on anything on the live path." Making it
   * required is how this client enforces "deliberately": there is no silent
   * default a caller can fall into.
   */
  effort: EffortLevel;
  /**
   * Omit to run adaptive thinking — CLAUDE.md: Sonnet 5 runs it by default and
   * omitting this field does NOT disable it. Pass {type: "disabled"} to
   * actually turn it off.
   */
  thinking?: ThinkingConfig;
}

export type LlmCallOptions = HaikuCallOptions | SonnetCallOptions;

// ── Web-search evidence ──────────────────────────────────────────────────────
//
// What the native search tool actually returned, lifted straight off the
// response's content blocks. The model's own prose is not evidence of anything;
// these are.

export interface WebSearchHit {
  url: string;
  title?: string;
  /** The API's own freshness string, e.g. "April 30, 2025". Not normalised. */
  page_age?: string;
}

/** An excerpt the API attached to the model's text as a web_search_result_location citation. */
export interface WebSearchCitation {
  url: string;
  title?: string;
  cited_text: string;
}

export interface WebSearchEvidence {
  /** Every result the search tool returned, in order, de-duplicated by url. */
  results: WebSearchHit[];
  /** Citation excerpts from the model's text blocks, in order. */
  citations: WebSearchCitation[];
}

export interface StructuredCompleteResult<T> {
  data: T;
  usage: LlmUsage;
  model: ModelId;
  stopReason: string;
}

// ── Cited search (plain text + web search + citations) ───────────────────────
//
// THE ONE DELIBERATE EXCEPTION to "every model call is a structured call".
// Citations and structured output cannot be combined (the API rejects the pair),
// and citations are the only way the search tool hands back quotable source text.
// So this call asks for plain prose and the caller throws the prose away: only
// the citation blocks the API attached are read, and nothing is parsed out of the
// model's sentences. There is no JSON extraction here; the shape is still fixed
// and the control flow is still ours (CLAUDE.md non-negotiable 5).

export interface CitedSearchOptions {
  model: typeof SONNET_5;
  /** Required for the same reason as on SonnetCallOptions: the latency lever, set deliberately. */
  effort: EffortLevel;
  /** Explicit, because omitting it runs adaptive thinking (CLAUDE.md) and thinking tokens
   *  come out of `maxTokens`. */
  thinking?: ThinkingConfig;
  system?: PromptTextBlock[];
  messages: LlmMessage[];
  /** Keep small: the prose is discarded, only the citations matter. A response cut off by
   *  this cap is not an error — citations already attached to earlier text still count. */
  maxTokens: number;
  webSearch: WebSearchOption;
  maxRetries?: number;
  /** Same meaning as BaseCallOptions.timeoutMs: the whole call, retries included. */
  timeoutMs?: number;
  /** Same meaning as BaseCallOptions.attemptTimeoutMs. */
  attemptTimeoutMs?: number;
  /** Aborts the request (the caller owns the deadline). */
  signal?: AbortSignal;
}

export interface CitedSearchResult {
  /** What the tool returned and what the API attached as citations. */
  evidence: WebSearchEvidence;
  /** `usage.web_search_requests` carries the search count. */
  usage: LlmUsage;
  model: ModelId;
  stopReason: string;
}

export interface LlmClient {
  /**
   * The one call shape every component uses: a single structured call with a
   * known schema, joined in code by the caller if it needs fan-out. No agent
   * loop, no tool-use loop — CLAUDE.md non-negotiable 5.
   */
  structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>>;
}

/**
 * An LlmClient that can also run a cited web search. Separate from LlmClient so a
 * component that only needs structuredComplete() (and any test double of it) is not
 * forced to implement a search it never makes; the retriever asks for this one.
 */
export interface CitedSearchClient extends LlmClient {
  citedSearch(options: CitedSearchOptions): Promise<CitedSearchResult>;
}
