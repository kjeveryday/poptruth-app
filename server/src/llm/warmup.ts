// ── Session warm-up ──────────────────────────────────────────────────────────
//
// Adversarial-review finding 2. realtime-factcheck/src/background/service-worker-ex.js's
// startFactCheck() fires a fire-and-forget 1-token Haiku call and a Serper warm-up
// request the moment a session starts, so cold-start latency (TLS handshake,
// connection pooling, any provider-side warm-up) is paid before the first real
// transcript window lands, not on it. Nothing server-side does this: without this
// module, the broadcast's first claim — the highest-stakes claim of the whole
// session, per CLAUDE.md non-negotiable 1 ("a correct result that arrives after
// the moment has passed is a failed result") — is the one that pays worst-case
// cold-start latency.
//
// warmModels() is the server-side equivalent of the extension's fetch(...).catch(
// () => {}) pair: one minimal structuredComplete() call per model, plus an
// optional caller-supplied retriever warm-up so Serper (or whatever
// prds/verdict-track.md §3.8 lands on) gets primed too — without this file
// importing verdict/retrieval.ts. Retrieval is owned by another agent on this
// PRD; a callback keeps this module retrieval-agnostic, per this PR's brief.
//
// It is an optimisation, never a precondition: warmModels() NEVER throws or
// rejects. A cold cache, a network blip, or a full API outage during warm-up must
// not block session start — the real first call just pays what it would have
// paid anyway. Failures are logged and folded into the report as `ok: false`.
//
// Non-goals:
//   - Does not wire itself to `session.created` or any event bus. Something else
//     (the pipeline / index.ts, not owned by this file) calls warmModels() when a
//     session starts — "callable on session.created" means exactly that: this
//     file only exposes the function, it does not subscribe to anything.
//   - Does NOT fix the fast-pass system prompt being under Haiku 4.5's
//     4096-token cache-minimum floor (CLAUDE.md: "Prompt-cache minimums differ by
//     model... Haiku 4.5 needs a 4096-token prefix before anything caches").
//     Warming a connection is not the same thing as making a too-short cacheable
//     prefix actually cache — that is a separate, already-known issue in
//     fast-pass.ts's prompt length, and nothing here claims to solve it.
//   - Does not retry. A model that fails to warm just reports ok:false; the real
//     first call still goes through AnthropicLlmClient's own maxRetries handling
//     (client.ts), unaffected by whether warm-up succeeded.
//   - Does not attempt to warm the prompt cache specifically (no cacheable system
//     blocks are sent) — the ping has no meaningful shared prefix with any real
//     call, so there is nothing useful to mark cacheable here. See CLAUDE.md /
//     panel.ts's lensSystemBlock() for where cache warming for the panel's own
//     system prompts actually matters, and note it happens on the FIRST real
//     panel call regardless, not here.

import { performance } from 'node:perf_hooks';
import { HAIKU_4_5, SONNET_5, type ModelId } from './models.ts';
import type { LlmCallOptions, LlmClient, OutputSchema } from './types.ts';

// ── The warm-up ping ─────────────────────────────────────────────────────────
//
// "Genuinely minimal" (per this PR's brief): the smallest structured-output call
// that both models can actually answer. The extension's own warm-up used
// max_tokens: 1 against the raw, schema-less Messages API — that shape isn't
// available through structuredComplete(), which always requires a
// schema-conformant JSON reply (CLAUDE.md: never regex JSON extraction), so this
// is the smallest budget that can actually hold a one-field boolean response.

const WARMUP_OUTPUT_SCHEMA: OutputSchema = {
  name: 'warmup_ping',
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  },
};

const WARMUP_USER_MESSAGE = 'ping';

/** Smallest max_tokens that can hold `{"ok":true}` from Haiku 4.5. */
const HAIKU_WARMUP_MAX_TOKENS = 16;
/**
 * Sonnet 5 runs adaptive thinking by default even with effort:"low" (CLAUDE.md:
 * omitting `thinking` does not disable it), so this leaves a little more headroom
 * than Haiku's budget — still tiny relative to the panel's own
 * DEFAULT_LENS_MAX_TOKENS (1024, panel.ts).
 */
const SONNET_WARMUP_MAX_TOKENS = 64;

function buildWarmupOptions(model: ModelId): LlmCallOptions {
  const messages: LlmCallOptions['messages'] = [{ role: 'user', content: WARMUP_USER_MESSAGE }];
  if (model === SONNET_5) {
    return {
      model: SONNET_5,
      // CLAUDE.md: effort is the main latency lever on Sonnet 5 — 'low' for a
      // call whose only job is to prime a connection, not to think.
      effort: 'low',
      messages,
      maxTokens: SONNET_WARMUP_MAX_TOKENS,
      outputSchema: WARMUP_OUTPUT_SCHEMA,
    };
  }
  return {
    model: HAIKU_4_5,
    // CLAUDE.md: Haiku 4.5 still accepts temperature — 0 matches the fast pass's
    // own call shape (prds/verdict-track.md §7 Models table) closely enough to be
    // a realistic warm-up, not just any call.
    temperature: 0,
    messages,
    maxTokens: HAIKU_WARMUP_MAX_TOKENS,
    outputSchema: WARMUP_OUTPUT_SCHEMA,
  };
}

// ── Results ────────────────────────────────────────────────────────────────────

export interface ModelWarmupResult {
  model: ModelId;
  ok: boolean;
  latency_ms: number;
  error?: string;
}

export interface RetrieverWarmupResult {
  ok: boolean;
  latency_ms: number;
  error?: string;
}

export interface WarmupReport {
  models: ModelWarmupResult[];
  /** Present only when a `warmRetriever` callback was supplied. */
  retriever?: RetrieverWarmupResult;
  /** Wall-clock for the whole warm-up (models and retriever run concurrently). */
  total_latency_ms: number;
}

// ── Warming one target — never throws ─────────────────────────────────────────

async function warmOneModel(client: LlmClient, model: ModelId): Promise<ModelWarmupResult> {
  const start = performance.now();
  try {
    await client.structuredComplete(buildWarmupOptions(model));
    return { model, ok: true, latency_ms: performance.now() - start };
  } catch (err) {
    // Never propagate: a failed warm-up is a fact to report, not a reason to
    // block session start (see file header).
    return {
      model,
      ok: false,
      latency_ms: performance.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Caller-supplied retriever warm-up. Takes no arguments and returns nothing on
 *  success — this module has no opinion on what "warm" means for a retriever, it
 *  only measures how long the callback took and whether it threw. */
export type RetrieverWarmup = () => Promise<void>;

async function warmRetrieverSafely(warmRetriever: RetrieverWarmup): Promise<RetrieverWarmupResult> {
  const start = performance.now();
  try {
    await warmRetriever();
    return { ok: true, latency_ms: performance.now() - start };
  } catch (err) {
    return {
      ok: false,
      latency_ms: performance.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Public entry point ────────────────────────────────────────────────────────

export interface WarmModelsOptions {
  /**
   * Optional Serper-or-successor warm-up. Never called synchronously with a
   * concrete Retriever type — verdict/retrieval.ts is owned by another agent on
   * this PRD, so taking a zero-arg callback is how this module stays
   * retrieval-agnostic while still letting session start prime it alongside the
   * models.
   */
  warmRetriever?: RetrieverWarmup;
}

/**
 * Issues one minimal structuredComplete() call per model in `models`, plus the
 * optional retriever warm-up, all concurrently. Resolves to a per-target latency
 * report and NEVER rejects — every individual warm-up is caught internally
 * (warmOneModel / warmRetrieverSafely), so there is nothing left that can escape
 * this function as a thrown error.
 *
 * Callable on `session.created`: the pipeline (not this file) decides whether to
 * `await` this before starting capture or fire it and continue immediately —
 * either is safe, since a failure here can never surface as an exception.
 */
export async function warmModels(
  client: LlmClient,
  models: readonly ModelId[],
  options: WarmModelsOptions = {},
): Promise<WarmupReport> {
  const start = performance.now();

  const [modelResults, retrieverResult] = await Promise.all([
    Promise.all(models.map((model) => warmOneModel(client, model))),
    options.warmRetriever ? warmRetrieverSafely(options.warmRetriever) : Promise.resolve(undefined),
  ]);

  for (const result of modelResults) {
    if (!result.ok) {
      console.warn(
        `[llm/warmup] ${result.model} warm-up failed after ${result.latency_ms.toFixed(0)}ms: ${result.error} ` +
          '(non-fatal — session start continues, the real first call pays whatever this would have saved).',
      );
    }
  }
  if (retrieverResult && !retrieverResult.ok) {
    console.warn(
      `[llm/warmup] retriever warm-up failed after ${retrieverResult.latency_ms.toFixed(0)}ms: ${retrieverResult.error} ` +
        '(non-fatal).',
    );
  }

  return {
    models: modelResults,
    ...(retrieverResult ? { retriever: retrieverResult } : {}),
    total_latency_ms: performance.now() - start,
  };
}

/** Convenience default for callers who just want "warm everything this project uses". */
export const DEFAULT_WARMUP_MODELS: readonly ModelId[] = [HAIKU_4_5, SONNET_5];
