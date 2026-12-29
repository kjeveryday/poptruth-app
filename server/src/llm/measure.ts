// ── Live-API measurement harness ──────────────────────────────────────────────
//
// THIS IS THE ONLY MODULE IN THIS PROJECT THAT MAKES REAL ANTHROPIC API CALLS.
// Every other test in the repo (800+ of them) runs against FakeLlmClient with
// scripted responses — no live model call has ever been made, so several
// load-bearing claims in CLAUDE.md and the PRDs are unverified estimates, not
// facts. This file closes docs/PARKING-LOT.md items A2 (no live call has ever
// been made), A6 (no cost measurement), C2 (panel confidence/cost figures are
// unmeasured), and D4 (the fast pass's cache-floor claim rests on the same
// unverified chars/4 heuristic).
//
// This is a RUNNABLE HARNESS, not a test suite — it is deliberately excluded
// from `npm test` (see measure.test.ts's own header for why) and is meant to
// be run by hand: `node --experimental-strip-types src/llm/measure.ts`.
//
// What it does, end to end:
//   1. Refuses to run without ANTHROPIC_API_KEY — prints what to set and exits
//      cleanly. Never makes a call without a key, never fails confusingly.
//   2. For each real prompt in the system (the three panel lenses, the fast
//      pass, the context/topic detector, and the rhetoric detector where
//      reachable), issues a minimal real call and records wall-clock latency
//      and usage — including usage.cache_creation_input_tokens and
//      usage.cache_read_input_tokens, per CLAUDE.md's "verify, don't assume."
//   3. Calls every cacheable prompt TWICE. The first primes the cache; the
//      second is the one that actually proves caching. A zero
//      cache_read_input_tokens on the second call is reported as a finding,
//      not swallowed as an error — CLAUDE.md and the PRDs are explicit that
//      this is possible and, for two of these prompts, expected.
//   4. Reports estimated-vs-actual input tokens per prompt, so the chars/4
//      heuristic (estimateTokens() in client.ts) used everywhere else in this
//      codebase is validated or refuted by a real number instead of assumed.
//   5. Runs the three panel lenses in parallel exactly as SonnetVerificationPanel
//      does, and reports wall-clock vs. the sum of the three latencies against
//      the PRD's ≤8s budget (prds/verdict-track.md §7).
//   6. Projects a cost per event hour from the measured token counts and
//      published pricing, stating the pricing and its as-of date, since
//      CLAUDE.md warns pricing is a moving target and Sonnet 5 carries
//      introductory pricing expiring 2026-08-31.
//   7. Prints a readable summary table and a JSON blob suitable for pasting
//      into docs/PARKING-LOT.md.
//
// Non-goals: this file does not tune any threshold, does not modify any
// production prompt, and does not decide whether a finding here should change
// CACHE_MINIMUM_TOKENS, a PRD budget, or a pricing constant elsewhere in the
// codebase — it reports what was measured and lets a human act on it, same as
// every other unvalidated-value item in the parking lot.

import { pathToFileURL } from 'node:url';

import { AnthropicLlmClient, estimateTokens, verifyCache, CACHE_MINIMUM_TOKENS } from './client.ts';
import { HAIKU_4_5, type ModelId } from './models.ts';
import type { LlmCallOptions, LlmClient, LlmMessageContent, LlmUsage, PromptTextBlock, StructuredCompleteResult } from './types.ts';

import { HaikuFastPass } from '../verdict/fast-pass.ts';
import type { ClaimWindow } from '../verdict/types.ts';
import {
  REFUTE_LENS_SYSTEM_PROMPT,
  SOURCING_LENS_SYSTEM_PROMPT,
  FRAMING_LENS_SYSTEM_PROMPT,
  SonnetVerificationPanel,
} from '../verdict/panel.ts';
import type { CandidateClaim } from '../verdict/types.ts';
import type { SourceRef } from '../core/envelope.ts';

import { HaikuTopicDetector } from '../context/detection.ts';
import type { RosterEntry } from '../core/envelope.ts';

import { createRhetoricLensPipeline } from '../rhetoric/lenses.ts';
import { spanVerifier } from '../rhetoric/spans.ts';
import { createTranscriptMemory } from '../rhetoric/transcript.ts';
import type { TriggeredTurn } from '../rhetoric/types.ts';

// ── §1: API key check ─────────────────────────────────────────────────────────

export const MISSING_KEY_MESSAGE = [
  'ANTHROPIC_API_KEY is not set — this harness makes real, billed calls to the',
  'Anthropic API, so it refuses to run without one rather than fail confusingly',
  'partway through.',
  '',
  'To run it:',
  '  export ANTHROPIC_API_KEY=sk-ant-...',
  '  node --experimental-strip-types src/llm/measure.ts',
  '',
  'An `ant auth login` OAuth profile is NOT sufficient here — AnthropicLlmClient',
  'constructs a bare `new Anthropic()`, which does resolve an active profile, but',
  'this harness explicitly requires ANTHROPIC_API_KEY so a run is never silently',
  'billed to whatever profile happens to be active. Set the env var explicitly.',
  '',
  'Expected spend for a full run: a few cents (minimal max_tokens throughout,',
  'reported at the end of the run). See server/MEASUREMENT.md for what each',
  'number in the report means.',
].join('\n');

export function hasApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env['ANTHROPIC_API_KEY'] === 'string' && env['ANTHROPIC_API_KEY'].length > 0;
}

// ── Instrumented client ───────────────────────────────────────────────────────
//
// Wraps a real LlmClient and records, per call: which prompt it was (via a
// caller-supplied label function — this harness's own bookkeeping, nothing to
// do with the production system), wall-clock latency, the exact usage block
// the API returned, and both the estimated (chars/4) and actual (billed)
// input token counts for that specific call. This is the one piece of
// machinery every measurement phase below is built on.

export interface CallRecord {
  label: string;
  model: ModelId;
  /** 1 for the priming call, 2 for the cache-proving call. Assigned by the
   *  phase functions below, not by this client — a MeasuringLlmClient has no
   *  notion of "rounds" on its own. */
  round?: number;
  latencyMs: number;
  usage: LlmUsage;
  /** chars/4 heuristic (estimateTokens) applied to the full rendered prompt
   *  (system + user message text) actually sent for this call. */
  estimatedInputTokens: number;
  /** input_tokens + cache_creation_input_tokens + cache_read_input_tokens —
   *  the true total prompt size per shared/prompt-caching.md: "input_tokens
   *  is the uncached remainder only." */
  actualInputTokens: number;
  /** chars/4 heuristic applied only to the blocks marked cacheable=true —
   *  what client.ts's warnIfPrefixTooShortToCache() itself checks against
   *  CACHE_MINIMUM_TOKENS. */
  cacheablePrefixEstimatedTokens: number;
  error?: string;
}

function blockText(block: PromptTextBlock): string {
  return block.text;
}

function messageContentText(content: LlmMessageContent): string {
  return typeof content === 'string' ? content : content.map(blockText).join('\n');
}

function fullPromptText(options: LlmCallOptions): string {
  const systemText = (options.system ?? []).map(blockText).join('\n');
  const messagesText = options.messages.map((m) => messageContentText(m.content)).join('\n');
  return [systemText, messagesText].filter((s) => s.length > 0).join('\n');
}

function cacheablePrefixText(options: LlmCallOptions): string {
  return (options.system ?? []).filter((b) => b.cacheable).map(blockText).join('\n');
}

export class MeasuringLlmClient implements LlmClient {
  readonly records: CallRecord[] = [];
  readonly #inner: LlmClient;
  readonly #labelFor: (options: LlmCallOptions, callIndex: number) => string;
  #callIndex = 0;

  constructor(inner: LlmClient, labelFor: (options: LlmCallOptions, callIndex: number) => string) {
    this.#inner = inner;
    this.#labelFor = labelFor;
  }

  async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    const callIndex = this.#callIndex++;
    const label = this.#labelFor(options, callIndex);
    const estimatedInputTokens = estimateTokens(fullPromptText(options));
    const cacheablePrefixEstimatedTokens = estimateTokens(cacheablePrefixText(options));
    const startedAt = performance.now();

    try {
      const result = await this.#inner.structuredComplete<T>(options);
      const latencyMs = performance.now() - startedAt;
      const actualInputTokens =
        result.usage.input_tokens +
        (result.usage.cache_creation_input_tokens ?? 0) +
        (result.usage.cache_read_input_tokens ?? 0);
      this.records.push({
        label,
        model: options.model,
        latencyMs,
        usage: result.usage,
        estimatedInputTokens,
        actualInputTokens,
        cacheablePrefixEstimatedTokens,
      });
      return result;
    } catch (err) {
      const latencyMs = performance.now() - startedAt;
      this.records.push({
        label,
        model: options.model,
        latencyMs,
        usage: { input_tokens: 0, output_tokens: 0 },
        estimatedInputTokens,
        actualInputTokens: 0,
        cacheablePrefixEstimatedTokens,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
}

/** Tags every record pushed since `since` with `round`. Used by phase
 *  functions that call the same operation twice to prove caching. */
function tagRound(client: MeasuringLlmClient, since: number, round: number): void {
  for (let i = since; i < client.records.length; i++) {
    const record = client.records[i];
    if (record) record.round = round;
  }
}

// ── Pure helpers (tested directly in measure.test.ts, no network) ────────────

export interface EstimateVsActual {
  estimatedTokens: number;
  actualTokens: number;
  diff: number;
  ratio: number;
}

/**
 * The single most valuable number this harness produces (CLAUDE.md): whether
 * the chars/4 heuristic every other prompt-caching decision in this codebase
 * rests on is actually close to what the API bills.
 */
export function compareEstimateToActual(estimatedTokens: number, actualTokens: number): EstimateVsActual {
  const ratio = estimatedTokens === 0 ? (actualTokens === 0 ? 1 : Infinity) : actualTokens / estimatedTokens;
  return { estimatedTokens, actualTokens, diff: actualTokens - estimatedTokens, ratio };
}

export interface ParallelVsSum {
  sumMs: number;
  wallClockMs: number;
  savingsMs: number;
  budgetMs: number;
  withinBudget: boolean;
}

/** §3.3 rule 8 / prds/verdict-track.md §7: "wall-clock is the slowest lens,
 *  not the sum." Also used for the rhetoric detector's own budget. */
export function compareParallelToSum(
  latenciesMs: readonly number[],
  wallClockMs: number,
  budgetMs: number,
): ParallelVsSum {
  const sumMs = latenciesMs.reduce((a, b) => a + b, 0);
  return { sumMs, wallClockMs, savingsMs: sumMs - wallClockMs, budgetMs, withinBudget: wallClockMs <= budgetMs };
}

export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

/**
 * Anthropic first-party API pricing, per million tokens. Cache read/write
 * derived per shared/prompt-caching.md's stated multipliers (~0.1x input for
 * reads, 1.25x input for 5-minute-TTL writes — this harness never sets a 1h
 * TTL, so the 2x write multiplier never applies here).
 *
 * AS-OF DATE: 2026-06-24 (claude-api skill's cached pricing table), read
 * 2026-08-01. Sonnet 5 carries introductory pricing ($2/$10 per MTok) that
 * CLAUDE.md and the claude-api skill both say expires 2026-08-31 — after that
 * date this constant is wrong and must be re-checked against
 * platform.claude.com/docs/en/pricing, not trusted from memory or from this
 * file. Haiku 4.5 pricing is not time-limited as of the same date.
 */
export const PRICING_AS_OF_DATE = '2026-06-24';
export const SONNET_5_INTRO_PRICING_EXPIRES = '2026-08-31';

export const SONNET_5_PRICING_INTRO: ModelPricing = {
  inputPerMTok: 2.0,
  outputPerMTok: 10.0,
  cacheReadPerMTok: 0.2,
  cacheWritePerMTok: 2.5,
};

export const SONNET_5_PRICING_STANDARD: ModelPricing = {
  inputPerMTok: 3.0,
  outputPerMTok: 15.0,
  cacheReadPerMTok: 0.3,
  cacheWritePerMTok: 3.75,
};

export const HAIKU_4_5_PRICING: ModelPricing = {
  inputPerMTok: 1.0,
  outputPerMTok: 5.0,
  cacheReadPerMTok: 0.1,
  cacheWritePerMTok: 1.25,
};

export function pricingFor(model: ModelId, asOf: Date = new Date()): ModelPricing {
  if (model === HAIKU_4_5) return HAIKU_4_5_PRICING;
  const introExpired = asOf >= new Date(`${SONNET_5_INTRO_PRICING_EXPIRES}T00:00:00Z`);
  return introExpired ? SONNET_5_PRICING_STANDARD : SONNET_5_PRICING_INTRO;
}

/** Cost in USD for one call's usage block, at the given pricing. */
export function costOfUsage(usage: LlmUsage, pricing: ModelPricing): number {
  const input = usage.input_tokens * pricing.inputPerMTok;
  const cacheRead = (usage.cache_read_input_tokens ?? 0) * pricing.cacheReadPerMTok;
  const cacheWrite = (usage.cache_creation_input_tokens ?? 0) * pricing.cacheWritePerMTok;
  const output = usage.output_tokens * pricing.outputPerMTok;
  return (input + cacheRead + cacheWrite + output) / 1_000_000;
}

export interface CostProjectionEntry {
  label: string;
  usage: LlmUsage;
  pricing: ModelPricing;
  /** ASSUMED, not measured, unless explicitly noted otherwise at the call
   *  site — see main()'s CALLS_PER_EVENT_HOUR table for what is exact
   *  (derived from a PRD constant) vs. estimated (a documented guess). */
  callsPerEventHour: number;
}

export interface CostProjectionResult {
  perEntry: Array<{
    label: string;
    costPerCallUsd: number;
    callsPerEventHour: number;
    costPerEventHourUsd: number;
  }>;
  totalPerEventHourUsd: number;
}

/**
 * Arithmetic only — every input (usage, pricing, call volume) is supplied by
 * the caller, so this is directly unit-testable against known numbers
 * (measure.test.ts) without a live call. main() is what supplies real,
 * measured usage and the pricing/call-volume assumptions documented above.
 */
export function projectCostPerEventHour(entries: readonly CostProjectionEntry[]): CostProjectionResult {
  const perEntry = entries.map((e) => {
    const costPerCallUsd = costOfUsage(e.usage, e.pricing);
    return {
      label: e.label,
      costPerCallUsd,
      callsPerEventHour: e.callsPerEventHour,
      costPerEventHourUsd: costPerCallUsd * e.callsPerEventHour,
    };
  });
  const totalPerEventHourUsd = perEntry.reduce((sum, e) => sum + e.costPerEventHourUsd, 0);
  return { perEntry, totalPerEventHourUsd };
}

// ── Phase: fast pass (Haiku) ──────────────────────────────────────────────────

const FAST_PASS_WINDOW: ClaimWindow = {
  utterances: [
    {
      event_id: 'evt_measure_1',
      text: 'The unemployment rate was four point two percent last month.',
      speaker_roster_id: 'spk_a',
      speaker_label: 'Speaker A',
      media_ts_start: 0,
      media_ts_end: 3,
    },
    {
      event_id: 'evt_measure_2',
      text: "That's simply not accurate, and here is why.",
      speaker_roster_id: 'spk_a',
      speaker_label: 'Speaker A',
      media_ts_start: 3,
      media_ts_end: 5,
    },
  ],
  dominant_roster_id: 'spk_a',
  dominant_label: 'Speaker A',
  opponent_label: 'Speaker B',
  media_ts_start: 0,
  media_ts_end: 5,
};

export async function measureFastPass(anthropic: LlmClient): Promise<CallRecord[]> {
  const client = new MeasuringLlmClient(anthropic, () => 'fast_pass');
  for (let round = 1; round <= 2; round++) {
    const before = client.records.length;
    const fastPass = new HaikuFastPass({ client });
    await fastPass.extract(FAST_PASS_WINDOW);
    tagRound(client, before, round);
  }
  return client.records;
}

// ── Phase: context / topic detection (Haiku) ─────────────────────────────────

const TOPIC_DETECTION_ROSTER: readonly RosterEntry[] = [
  { id: 'spk_a', name: 'Speaker A', role: 'participant', bound_diarization_id: 0 },
  { id: 'spk_b', name: 'Speaker B', role: 'participant', bound_diarization_id: 1 },
];

const TOPIC_DETECTION_TRANSCRIPT =
  'Speaker A: The unemployment rate was four point two percent last month. ' +
  'Speaker B: That figure leaves out part-time workers looking for full-time work.';

export async function measureContextDetection(anthropic: LlmClient): Promise<CallRecord[]> {
  const client = new MeasuringLlmClient(anthropic, () => 'context_detection');
  const detector = new HaikuTopicDetector({ client, roster: TOPIC_DETECTION_ROSTER });
  for (let round = 1; round <= 2; round++) {
    const before = client.records.length;
    await detector.detect(TOPIC_DETECTION_TRANSCRIPT, round === 1 ? null : 'the unemployment rate');
    tagRound(client, before, round);
  }
  return client.records;
}

// ── Phase: verdict panel (Sonnet, three lenses in parallel) ─────────────────

const PANEL_CLAIM: CandidateClaim = {
  claim: 'The unemployment rate was 4.2% last month.',
  provisional_verdict: 'TRUE',
  source_utterance_ids: ['evt_measure_1'],
  speaker_roster_id: 'spk_a',
  media_ts: 0,
};

// A source with no `snippet` gives the lenses nothing to cite ("no excerpt available"), so
// a run without one would measure a prompt the live path never sends. The snippet is
// hand-written to match PANEL_CLAIM, not a copy of the real release.
const PANEL_SOURCES: SourceRef[] = [
  {
    url: 'https://www.bls.gov/news.release/empsit.nr0.htm',
    title: 'Employment Situation Summary',
    publisher: 'U.S. Bureau of Labor Statistics',
    published: '2026-01-05',
    snippet:
      'The unemployment rate was little changed at 4.2 percent in December, and the number of unemployed people was essentially unchanged.',
  },
];

function labelForPanelCall(options: LlmCallOptions): string {
  const first = options.system?.[0];
  if (first?.text === REFUTE_LENS_SYSTEM_PROMPT) return 'panel_refute';
  if (first?.text === SOURCING_LENS_SYSTEM_PROMPT) return 'panel_sourcing';
  if (first?.text === FRAMING_LENS_SYSTEM_PROMPT) return 'panel_framing';
  return 'panel_unknown_lens';
}

export const PANEL_LATENCY_BUDGET_MS = 8_000; // prds/verdict-track.md §7

export interface PanelMeasurement {
  records: CallRecord[];
  /** One entry per round: the three lens latencies plus the measured
   *  wall-clock time of the whole panel.run() call for that round. */
  rounds: ParallelVsSum[];
}

export async function measurePanel(anthropic: LlmClient): Promise<PanelMeasurement> {
  const client = new MeasuringLlmClient(anthropic, (options) => labelForPanelCall(options));
  const panel = new SonnetVerificationPanel(client, {
    // prds/verdict-track.md §7: "medium" is the panel lenses' documented
    // effort. maxTokens trimmed from the production default (1024) — a
    // measurement run doesn't need headroom for a long reasoning trace,
    // only a valid {verdict, reasoning} response.
    effort: 'medium',
    maxTokens: 512,
  });

  const rounds: ParallelVsSum[] = [];
  for (let round = 1; round <= 2; round++) {
    const before = client.records.length;
    const startedAt = performance.now();
    await panel.run(PANEL_CLAIM, PANEL_SOURCES);
    const wallClockMs = performance.now() - startedAt;
    tagRound(client, before, round);
    const roundLatencies = client.records.slice(before).map((r) => r.latencyMs);
    rounds.push(compareParallelToSum(roundLatencies, wallClockMs, PANEL_LATENCY_BUDGET_MS));
  }

  return { records: client.records, rounds };
}

// ── Phase: rhetoric detector (Sonnet) — "if reachable" ───────────────────────
//
// Reachable via the real pipeline: createRhetoricLensPipeline() +
// createTranscriptMemory() + a hand-built TriggeredTurn, all exported from
// their owning files. Wrapped in try/catch anyway — this is the one phase
// whose owning files (rhetoric/lenses.ts, rhetoric/types.ts) are outside this
// task's ownership, so a shape change there should degrade this harness to a
// reported skip, not a crash.

export const RHETORIC_DETECTOR_LATENCY_BUDGET_MS = 6_000; // prds/rhetoric-track.md §6

function buildRhetoricFixture(): { memory: ReturnType<typeof createTranscriptMemory>; turn: TriggeredTurn } {
  const memory = createTranscriptMemory();
  const entryA = {
    event_id: 'rh_measure_1',
    media_ts: 0,
    speaker_roster_id: 'spk_a',
    speaker_label: 'Speaker A',
    text: 'I support raising the minimum wage to twelve dollars an hour, phased in over three years.',
  };
  const entryB = {
    event_id: 'rh_measure_2',
    media_ts: 8,
    speaker_roster_id: 'spk_b',
    speaker_label: 'Speaker B',
    text: 'So my opponent wants to shut down every small business in this state overnight — that says it all.',
  };
  memory.append(entryA);
  memory.append(entryB);

  const turn: TriggeredTurn = {
    entries: [entryB],
    speaker_roster_id: 'spk_b',
    speaker_label: 'Speaker B',
    word_count: entryB.text.split(/\s+/).length,
    media_ts_start: 8,
    media_ts_end: 12,
    reason: 'turn_changed',
  };

  return { memory, turn };
}

export interface RhetoricMeasurement {
  reachable: true;
  records: CallRecord[];
}

export interface RhetoricMeasurementSkipped {
  reachable: false;
  reason: string;
}

export async function measureRhetoricDetector(
  anthropic: LlmClient,
): Promise<RhetoricMeasurement | RhetoricMeasurementSkipped> {
  try {
    const client = new MeasuringLlmClient(anthropic, (_options, callIndex) =>
      // Best-effort labeling: with this fixture the detector should find
      // nothing (no exact-substring straw-man/whataboutism referent), so
      // steelman/receipts should never fire and every call in a round is the
      // detector. If a live call ever does produce a verified finding, later
      // calls in that round are labeled rhetoric_other rather than
      // mislabeled as the detector — see the header comment above.
      callIndex % 2 === 0 ? 'rhetoric_detector' : 'rhetoric_other',
    );
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, {
      effort: 'medium', // prds/rhetoric-track.md §6
      // Production defaults (DEFAULT_DETECTOR_MAX_TOKENS / DEFAULT_LENS_MAX_TOKENS).
      // The earlier 512/256 caps truncated every steelman and receipts call —
      // measuring a budget production never uses measures nothing.
    });

    for (let round = 1; round <= 2; round++) {
      const before = client.records.length;
      const { memory, turn } = buildRhetoricFixture();
      await pipeline.evaluateTurn(turn, memory);
      tagRound(client, before, round);
    }

    return { reachable: true, records: client.records };
  } catch (err) {
    return {
      reachable: false,
      reason: `rhetoric detector pipeline could not be exercised: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ── Reporting ──────────────────────────────────────────────────────────────────

export interface PromptCacheFinding {
  label: string;
  model: ModelId;
  cacheMinimumTokens: number;
  estimatedPrefixTokens: number;
  clearsMinimumByEstimate: boolean;
  firstCallCacheRead: number;
  secondCallCacheRead: number;
  cachedOnSecondCall: boolean;
}

export function buildCacheFindings(records: readonly CallRecord[]): PromptCacheFinding[] {
  const byLabel = new Map<string, CallRecord[]>();
  for (const r of records) {
    if (r.error) continue;
    const list = byLabel.get(r.label) ?? [];
    list.push(r);
    byLabel.set(r.label, list);
  }

  const findings: PromptCacheFinding[] = [];
  for (const [label, calls] of byLabel) {
    const first = calls.find((c) => c.round === 1);
    const second = calls.find((c) => c.round === 2);
    if (!first || !second) continue;
    const model = first.model;
    findings.push({
      label,
      model,
      cacheMinimumTokens: CACHE_MINIMUM_TOKENS[model],
      estimatedPrefixTokens: first.cacheablePrefixEstimatedTokens,
      clearsMinimumByEstimate: first.cacheablePrefixEstimatedTokens >= CACHE_MINIMUM_TOKENS[model],
      firstCallCacheRead: first.usage.cache_read_input_tokens ?? 0,
      secondCallCacheRead: second.usage.cache_read_input_tokens ?? 0,
      cachedOnSecondCall: verifyCache(second.usage),
    });
  }
  return findings;
}

function formatUsd(n: number): string {
  return `$${n.toFixed(4)}`;
}

function formatMs(n: number): string {
  return `${n.toFixed(0)}ms`;
}

export function buildSummaryTable(records: readonly CallRecord[]): string {
  const header = [
    'label',
    'round',
    'model',
    'latency',
    'est.tok',
    'actual.tok',
    'ratio',
    'cache_read',
    'cache_creat',
    'error',
  ];
  const rows = records.map((r) => {
    const est = compareEstimateToActual(r.estimatedInputTokens, r.actualInputTokens);
    return [
      r.label,
      String(r.round ?? '-'),
      r.model,
      formatMs(r.latencyMs),
      String(r.estimatedInputTokens),
      String(r.actualInputTokens),
      Number.isFinite(est.ratio) ? est.ratio.toFixed(2) : 'n/a',
      String(r.usage.cache_read_input_tokens ?? 0),
      String(r.usage.cache_creation_input_tokens ?? 0),
      r.error ? 'ERROR' : '',
    ];
  });

  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => (row[i] ?? '').length)));
  const formatRow = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ');

  return [formatRow(header), formatRow(widths.map((w) => '-'.repeat(w))), ...rows.map(formatRow)].join('\n');
}

// ── main() ───────────────────────────────────────────────────────────────────

export interface MeasurementReport {
  ranAt: string;
  pricingAsOfDate: string;
  sonnetIntroPricingExpires: string;
  records: CallRecord[];
  cacheFindings: PromptCacheFinding[];
  panelRounds: ParallelVsSum[];
  rhetoricReachable: boolean;
  rhetoricSkipReason?: string;
  costProjection: CostProjectionResult;
  totals: { estimatedInputTokens: number; actualInputTokens: number; outputTokens: number; costUsd: number };
}

/**
 * ASSUMED call volumes for the cost-per-event-hour projection. Two of these
 * are exact (derived from a PRD/CLAUDE.md constant), the rest are documented
 * guesses meant to be replaced once a real session's call counts exist —
 * exactly the kind of "shipped as initial, needs tuning against data" value
 * docs/PARKING-LOT.md §C tracks elsewhere in this project. Do not quote these
 * as measured.
 */
const CALLS_PER_EVENT_HOUR = {
  // Exact: TOPIC_DETECT_INTERVAL_S = 30s (server/src/context/types.ts) → one
  // call every 30 seconds of media time, always.
  context_detection: 3600 / 30,
  // ASSUMED: WINDOW_SIZE = 4 sentences (server/src/verdict/types.ts) at a
  // guessed ~8 sentences/minute of continuous debate speech → a window
  // closes roughly every 30s. Replace with a measured value from a real
  // session; see docs/PARKING-LOT.md A3/C1 for the same caveat applied to
  // the confidence gate's own timing assumptions.
  fast_pass: 120,
  // ASSUMED: prds/verdict-track.md §5.1 — only claims that clear the fast
  // pass AND dedup reach the panel. No PRD constant for claims/hour exists;
  // this is a guess at a moderately fact-heavy debate hour.
  panel_per_lens: 15,
  // ASSUMED, and explicitly a lower bound: TURN_MAX_SECONDS = 120s
  // (server/src/rhetoric/types.ts) forces a turn boundary at least that
  // often, but turn_changed fires more frequently in real cross-talk. 30/hr
  // is the floor from TURN_MAX_SECONDS alone, not a measured rate.
  rhetoric_detector: 30,
} as const;

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<MeasurementReport | null> {
  if (!hasApiKey(env)) {
    console.log(MISSING_KEY_MESSAGE);
    return null;
  }

  const anthropic = new AnthropicLlmClient();
  const allRecords: CallRecord[] = [];
  let panelRounds: ParallelVsSum[] = [];
  let rhetoricReachable = true;
  let rhetoricSkipReason: string | undefined;

  console.log('[measure] running fast pass (Haiku, x2)...');
  allRecords.push(...(await measureFastPass(anthropic)));

  console.log('[measure] running context/topic detection (Haiku, x2)...');
  allRecords.push(...(await measureContextDetection(anthropic)));

  console.log('[measure] running verdict panel (Sonnet x3 lenses, x2 rounds)...');
  const panelResult = await measurePanel(anthropic);
  allRecords.push(...panelResult.records);
  panelRounds = panelResult.rounds;

  console.log('[measure] running rhetoric detector (Sonnet, x2)...');
  const rhetoricResult = await measureRhetoricDetector(anthropic);
  if (rhetoricResult.reachable) {
    allRecords.push(...rhetoricResult.records);
  } else {
    rhetoricReachable = false;
    rhetoricSkipReason = rhetoricResult.reason;
    console.log(`[measure] rhetoric detector SKIPPED: ${rhetoricResult.reason}`);
  }

  const cacheFindings = buildCacheFindings(allRecords);

  // Cost projection uses each label's SECOND-round usage where available
  // (the steady-state, post-cache-warm call — the honest number for a
  // "what does this cost in production" projection) and falls back to the
  // first round if a second round is missing (e.g. rhetoric skipped).
  const bySecondRound = new Map<string, CallRecord>();
  const byFirstRound = new Map<string, CallRecord>();
  for (const r of allRecords) {
    if (r.error) continue;
    if (r.round === 2) bySecondRound.set(r.label, r);
    if (r.round === 1 && !byFirstRound.has(r.label)) byFirstRound.set(r.label, r);
  }

  const projectionEntries: CostProjectionEntry[] = [];
  const pushProjection = (label: string, callsPerEventHour: number): void => {
    const record = bySecondRound.get(label) ?? byFirstRound.get(label);
    if (!record) return;
    projectionEntries.push({ label, usage: record.usage, pricing: pricingFor(record.model), callsPerEventHour });
  };
  pushProjection('fast_pass', CALLS_PER_EVENT_HOUR.fast_pass);
  pushProjection('context_detection', CALLS_PER_EVENT_HOUR.context_detection);
  pushProjection('panel_refute', CALLS_PER_EVENT_HOUR.panel_per_lens);
  pushProjection('panel_sourcing', CALLS_PER_EVENT_HOUR.panel_per_lens);
  pushProjection('panel_framing', CALLS_PER_EVENT_HOUR.panel_per_lens);
  pushProjection('rhetoric_detector', CALLS_PER_EVENT_HOUR.rhetoric_detector);
  const costProjection = projectCostPerEventHour(projectionEntries);

  const totals = allRecords.reduce(
    (acc, r) => {
      acc.estimatedInputTokens += r.estimatedInputTokens;
      acc.actualInputTokens += r.actualInputTokens;
      acc.outputTokens += r.usage.output_tokens;
      acc.costUsd += r.error ? 0 : costOfUsage(r.usage, pricingFor(r.model));
      return acc;
    },
    { estimatedInputTokens: 0, actualInputTokens: 0, outputTokens: 0, costUsd: 0 },
  );

  const report: MeasurementReport = {
    ranAt: new Date().toISOString(),
    pricingAsOfDate: PRICING_AS_OF_DATE,
    sonnetIntroPricingExpires: SONNET_5_INTRO_PRICING_EXPIRES,
    records: allRecords,
    cacheFindings,
    panelRounds,
    rhetoricReachable,
    ...(rhetoricSkipReason !== undefined ? { rhetoricSkipReason } : {}),
    costProjection,
    totals,
  };

  printReport(report);
  return report;
}

function printReport(report: MeasurementReport): void {
  console.log('\n' + '='.repeat(78));
  console.log('InTruth — live-API measurement report');
  console.log(`ran at: ${report.ranAt}`);
  console.log(`pricing as of: ${report.pricingAsOfDate} (Sonnet 5 intro pricing expires ${report.sonnetIntroPricingExpires})`);
  console.log('='.repeat(78) + '\n');

  console.log('-- per-call detail --');
  console.log(buildSummaryTable(report.records));

  console.log('\n-- prompt cache findings (first call vs. second call) --');
  for (const f of report.cacheFindings) {
    const status = f.cachedOnSecondCall ? 'CACHED' : 'DID NOT CACHE';
    console.log(
      `  ${f.label} [${f.model}]: est. prefix ${f.estimatedPrefixTokens}tok vs ${f.cacheMinimumTokens}tok floor ` +
        `(${f.clearsMinimumByEstimate ? 'estimate clears it' : 'estimate is BELOW it'}) — ` +
        `cache_read_input_tokens: call1=${f.firstCallCacheRead}, call2=${f.secondCallCacheRead} → ${status}`,
    );
  }

  console.log('\n-- panel parallelism (wall-clock vs. sum of 3 lenses, budget 8s) --');
  report.panelRounds.forEach((r, i) => {
    console.log(
      `  round ${i + 1}: wall-clock ${formatMs(r.wallClockMs)}, sum ${formatMs(r.sumMs)}, ` +
        `saved ${formatMs(r.savingsMs)} — ${r.withinBudget ? 'WITHIN' : 'OVER'} the ${formatMs(r.budgetMs)} budget`,
    );
  });

  if (!report.rhetoricReachable) {
    console.log(`\n-- rhetoric detector: SKIPPED — ${report.rhetoricSkipReason} --`);
  }

  console.log('\n-- projected cost per event hour --');
  for (const e of report.costProjection.perEntry) {
    console.log(
      `  ${e.label}: ${formatUsd(e.costPerCallUsd)}/call × ${e.callsPerEventHour}/hr = ${formatUsd(e.costPerEventHourUsd)}/hr`,
    );
  }
  console.log(`  TOTAL projected: ${formatUsd(report.costProjection.totalPerEventHourUsd)}/event-hour`);
  console.log(
    '  (verdict-track.md §7 estimate: ~$6-8/hr for the panel alone; rhetoric-track.md §6 estimate: ~$2/hr cached, ~$16/hr uncached)',
  );

  console.log('\n-- actual spend of this run --');
  console.log(
    `  input tokens: ${report.totals.actualInputTokens} (estimated: ${report.totals.estimatedInputTokens}), ` +
      `output tokens: ${report.totals.outputTokens}, cost: ${formatUsd(report.totals.costUsd)}`,
  );

  console.log('\n-- JSON (paste into docs/PARKING-LOT.md) --');
  console.log(JSON.stringify(report, null, 2));
}

// ── CLI entry point ───────────────────────────────────────────────────────────

const isMainModule = (): boolean => {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
};

if (isMainModule()) {
  main().catch((err) => {
    console.error('[measure] run failed:', err);
    process.exitCode = 1;
  });
}
