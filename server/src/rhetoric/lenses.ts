// ── Three lenses — detection and adversarial verification — §4.3, §7 ─────────
//
// The rest of the track's pipeline. Given a TriggeredTurn (trigger.ts) and
// the TranscriptMemory it was drawn from (transcript.ts), runs the detector
// lens, gates every candidate through the span-verification hard gate
// (spans.ts) BEFORE either verification lens ever runs, then runs steelman
// and receipts in parallel on the survivors, and turns lens agreement into a
// confidence score (§4.5) using the exact RHETORIC_CONFIDENCE mapping from
// types.ts.
//
// Where the span gate sits is the single most important structural decision
// in this file: spanVerifier.verify() is called exactly once per candidate,
// immediately after the detector responds and before any candidate is handed
// to `Promise.all` for steelman/receipts. The array that ever reaches
// steelman/receipts, and therefore the array `RhetoricSpanFinding[]` is ever
// built from, is `verifiedCandidates` — there is no other array, and no
// candidate is ever pushed onto it without first passing verifySpans(). That
// is what makes "no code path from an unverified finding to an emitted one"
// true of this file, not just of spans.ts in isolation.
//
// Prompt caching (§6, acceptance 8) is load-bearing, not an optimisation:
// full-transcript context across three lenses on a 90-minute event is ~$16/
// event-hour uncached, ~$2 cached. prompt-blocks.ts owns the block layout and
// explains why the transcript is cut into sealed, append-only parts.
//
// Non-goals: no gish gallop (that's computed from verdict output, no model
// call — server/src/rhetoric/gish-gallop.ts, owned by another agent). No
// event-bus wiring, no emission — this file returns RhetoricSpanFinding[];
// wiring that to bus.emit('rhetoric.finding', ...) is index.ts's job (merged
// by another agent, not owned here).

import { CACHE_MINIMUM_TOKENS, SONNET_5, verifyCache } from '../llm/index.ts';
import type {
  EffortLevel,
  JsonSchema,
  LlmClient,
  LlmUsage,
  PromptTextBlock,
  SonnetCallOptions,
  StructuredCompleteResult,
} from '../llm/index.ts';
import type { RhetoricDroppedCandidate, RhetoricSpanFinding, SpanRef } from '../core/envelope.ts';
import type { RhetoricTranscriptMemory } from './transcript.ts';
import { buildTranscriptBlocks, renderTranscript, type TranscriptBlocks } from './prompt-blocks.ts';
import {
  MULTIPLE_SPEAKERS_LABEL,
  RHETORIC_CONFIDENCE,
  labelForConfidence,
  type CandidateFinding,
  type DetectableTechnique,
  type ReceiptsResult,
  type RhetoricDefect,
  type RhetoricDefectSink,
  type RhetoricLens,
  type SpanVerificationContext,
  type SpanVerifier,
  type SteelmanResult,
  type TranscriptEntry,
  type TranscriptMemory,
  type TriggeredTurn,
} from './types.ts';

// ── Display-language enforcement — §4.7 / task letter G ──────────────────────
//
// §4.7 rules 23-25: a finding's `summary` must describe the mismatch, never
// the speaker — "Characterised as a total ban, which does not match what was
// said," never "Straw-manned their opponent." The prompt says this (see
// DETECTOR_SYSTEM_PROMPT below), but a prompt instruction is not enforcement
// — this is the code-level backstop the task calls for. The list is a
// heuristic drawn directly from §4.7's Do/Don't table, not an exhaustive
// classifier: it exists to catch the model reaching for a conclusion-about-
// the-speaker verb instead of a mismatch description, not to police every
// possible phrasing. A false positive here just costs a detection (logged,
// not aired); a false negative is the failure mode this exists to shrink,
// not eliminate.

const ACCUSATORY_PATTERNS: readonly RegExp[] = [
  /\bstraw[\s-]?manned?\b/i,
  /\bstraw[\s-]?manning\b/i,
  /\bdeflect(ed|ing)?\s+with\b/i,
  /\bgish[\s-]?gallop(ed|ing)?\b/i,
  /\b(lied|lying)\b/i,
  /\bdishonest(ly)?\b/i,
  /\bdece(iving|ived|it|ption)\b/i,
  /\bmisleading\s+on\s+purpose\b/i,
  /\bbad[\s-]?faith\b/i,
  /\bdodg(ed|ing)\s+the\s+question\b/i,
  /\bmoving\s+the\s+goalposts\b/i,
  /\bmisrepresent(ed|ing)?\s+(him|her|them|the)\b/i,
];

export function violatesDisplayLanguageRule(summary: string): boolean {
  return ACCUSATORY_PATTERNS.some((pattern) => pattern.test(summary));
}

// ── Output schema — ONE for all three lenses (departs from §7.1-7.3) ─────────
//
// The PRD gives each lens its own strict schema. That cannot meet its own acceptance 8
// ("cache_read_input_tokens is non-zero on every lens call after the first"): structured
// outputs add a system prompt describing the format, and the docs say changing
// `output_config.format` invalidates the prompt cache. That injected prompt sits ahead of
// the transcript, so three schemas meant three cache lineages, and steelman and receipts
// (rare, launched together, minutes apart) wrote the whole transcript at the write rate
// instead of reading the one the detector had just written.
//
// So every lens sends this one schema, byte for byte: the union of the three PRD shapes,
// each lens's fields optional at the top level. The per-item detector shape is unchanged.
// What the grammar no longer enforces — that a lens filled in ITS fields — is checked in
// code below (parseSteelman, parseReceipts, the findings check in evaluateTurn), and a lens
// that answers with the wrong fields is treated as a failed call, never as a vote.
// lenses.test.ts pins the shared prefix on the wire.

export const LENS_OUTPUT_SCHEMA_NAME = 'rhetoric_lens';

export const LENS_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    // Detector (§7.1)
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          technique: { type: 'string', enum: ['straw_man', 'whataboutism'] },
          target_roster_id: { type: 'string' },
          summary: { type: 'string' },
          quoted_event_id: { type: 'string' },
          quoted_text: { type: 'string' },
          referent_event_id: { type: 'string' },
          referent_text: { type: 'string' },
          self_confidence: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
        },
        required: [
          'technique',
          'summary',
          'quoted_event_id',
          'quoted_text',
          'referent_event_id',
          'referent_text',
          'self_confidence',
        ],
        additionalProperties: false,
      },
    },
    // Steelman (§7.2)
    refuted: { type: 'boolean' },
    charitable_reading: { type: 'string' },
    // Receipts (§7.3)
    spans_support_claim: { type: 'boolean' },
    // Steelman and receipts
    reasoning: { type: 'string' },
  },
  additionalProperties: false,
};

// ── System prompts ────────────────────────────────────────────────────────────
//
// Every one of these is a compile-time string constant with zero runtime
// interpolation — no session id, no date, no roster snippet. They sit AFTER the
// transcript in the request (see prompt-blocks.ts), so they are not part of the
// cached prefix; the constraint that matters for the prefix is that the shared
// preamble and every sealed transcript part are byte-stable, and those live there.
// Roster identity is carried inline in the transcript's rendered lines rather than
// in a separately-maintained "roster so far" block, because a second growing block
// would itself have to be perfectly append-only relative to the first.

const DETECTOR_SYSTEM_PROMPT = [
  'You are the DETECTOR lens of the InTruth rhetoric track.',
  '',
  'You look for exactly two rhetorical techniques in the TURN UNDER EVALUATION, checked against',
  'the full transcript that precedes it:',
  '',
  '  straw_man     — a characterisation of what someone else said that does not match what they',
  '                  actually said, in a way that makes their position easier to attack.',
  '  whataboutism  — responding to a question or claim about the speaker (or their side) by',
  '                  raising an unrelated claim about someone else, instead of engaging with it.',
  '',
  'Rules, in order of importance:',
  '',
  '1. Quote verbatim. Never paraphrase. quoted_text and referent_text must be exact,',
  '   character-for-character substrings of the transcript lines you cite by event id. A quote',
  '   that is close but not exact will be discarded by a downstream verification gate regardless',
  '   of how confident you are in the finding — so if you cannot find an exact substring, do not',
  '   report the finding.',
  '2. If no exact referent exists in the transcript for a characterisation, return no finding for',
  '   it. An empty findings array is a correct and common answer — most turns contain neither',
  '   technique, and straining to find one produces false positives this track cannot afford.',
  '3. Only flag a technique used against someone who has spoken in this session. A characterisation',
  '   of an absent third party has no referent to check and is out of scope.',
  '4. Never flag a speaker characterising their own earlier statement — that is not a technique',
  '   used against anyone.',
  '5. Write `summary` as a description of the MISMATCH between the quoted and referent spans —',
  '   never as a conclusion about the speaker\'s honesty or intent. Say what was said and what was',
  '   actually said instead; do not say the speaker "straw-manned," "deflected," "lied," or was',
  '   "dishonest." Example: "Characterised as a total ban — what was said was restrictions above a',
  '   threshold," not "Straw-manned their opponent." This track detects patterns, not intent — it',
  '   can never claim to know what someone meant.',
  '6. `target_roster_id` is the person whose statement was mischaracterised. Omit it if you cannot',
  '   identify them.',
  '',
  'Answer with `findings` only. The other fields in the output format belong to other lenses;',
  'leave them out.',
].join('\n');

const STEELMAN_SYSTEM_PROMPT = [
  'You are the STEELMAN lens of the InTruth rhetoric track.',
  '',
  'You are given a candidate finding — a technique another reviewer flagged — plus the full',
  'transcript it was drawn from. Your job is adversarial: find the most charitable reading under',
  'which the quoted characterisation is a FAIR representation of the referent statement, and try',
  'genuinely to defeat the finding.',
  '',
  'Default to `refuted: true` if a reasonable charitable reading exists — do not require certainty',
  'that the finding is wrong, only that a fair-minded listener could plausibly read the quoted span',
  'as an accurate characterisation of the referent span given the surrounding context. Only return',
  '`refuted: false` when you genuinely cannot construct such a reading after trying.',
  '',
  'A steelman that never refutes anything is not doing its job — you exist specifically to try to',
  'defeat findings that survive a lazy read, not to rubber-stamp the other reviewer.',
  '',
  'Answer with `refuted`, `charitable_reading` and `reasoning`, all three. The other fields in the',
  'output format belong to other lenses; leave them out.',
].join('\n');

const RECEIPTS_SYSTEM_PROMPT = [
  'You are the RECEIPTS lens of the InTruth rhetoric track.',
  '',
  'You are given two spans from the transcript above — Span A and Span B — and nothing else about',
  'why they were flagged. You have not been told what technique (if any) another reviewer named,',
  'what they concluded, or how confident they were. Judge independently, from the transcript and',
  'these two spans alone.',
  '',
  'Decide whether Span B (the earlier, referent statement) genuinely supports treating Span A (the',
  'later statement characterising it) as a meaningful mismatch — i.e. whether, reading both spans',
  'in their surrounding context, Span A does not fairly represent what Span B actually said. You',
  'are checking the EVIDENCE, not confirming anyone\'s conclusion — if the spans, read plainly,',
  'show a fair characterisation rather than a mismatch, say so.',
  '',
  'Answer with `spans_support_claim` and `reasoning`, both. The other fields in the output format',
  'belong to other lenses and tell you nothing about these spans; leave them out.',
].join('\n');

// ── Request assembly ──────────────────────────────────────────────────────────

/**
 * What one turn's three lens calls share: the transcript rendered ONCE, and the memory revision it was
 * rendered at. The detector, steelman and receipts calls of a turn are seconds apart, and the
 * transcript is live (lines arrive, a speaker can be rebound in place), so rendering it again for each
 * call would let the three prefixes drift apart by exactly the bytes a cache read needs to match.
 */
interface TurnPrompt {
  built: TranscriptBlocks;
  revision: number;
}

/**
 * The transcript parts (prompt-blocks.ts), then this lens's instructions. The instructions come last
 * on purpose: the three lenses differ only from that point on (they share model, effort and the one
 * output schema, all of which render ahead of the transcript), so they share the cached transcript
 * instead of each keeping a private copy of it.
 */
function systemBlocks(prompt: TurnPrompt, lensInstructions: string): PromptTextBlock[] {
  return [...prompt.built.blocks, { type: 'text', text: lensInstructions }];
}

// ── Parsing the detector's raw response ──────────────────────────────────────

interface RawDetectorFinding {
  technique?: unknown;
  target_roster_id?: unknown;
  summary?: unknown;
  quoted_event_id?: unknown;
  quoted_text?: unknown;
  referent_event_id?: unknown;
  referent_text?: unknown;
  self_confidence?: unknown;
}

function isConfidenceLabel(value: unknown): value is CandidateFinding['self_confidence'] {
  return value === 'HIGH' || value === 'MEDIUM' || value === 'LOW';
}

/** Returns `null` for anything that doesn't even have the right shape — the
 *  caller treats that as a schema_violation defect. Membership in
 *  DetectableTechnique is re-checked separately in evaluateTurn (§5 "detector
 *  returns a technique outside the three"), because that failure gets its
 *  own defect kind and a message naming the offending value. */
function parseDetectorFinding(raw: unknown): CandidateFinding | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as RawDetectorFinding;

  if (
    typeof r.technique !== 'string' ||
    typeof r.summary !== 'string' ||
    typeof r.quoted_event_id !== 'string' ||
    typeof r.quoted_text !== 'string' ||
    typeof r.referent_event_id !== 'string' ||
    typeof r.referent_text !== 'string' ||
    !isConfidenceLabel(r.self_confidence)
  ) {
    return null;
  }
  if (r.target_roster_id !== undefined && r.target_roster_id !== null && typeof r.target_roster_id !== 'string') {
    return null;
  }

  return {
    // Cast: membership in DetectableTechnique is checked by the caller, not
    // here — this function's job is shape, not scope.
    technique: r.technique as DetectableTechnique,
    target_roster_id: (r.target_roster_id ?? null) as string | null,
    summary: r.summary,
    quoted_event_id: r.quoted_event_id,
    quoted_text: r.quoted_text,
    referent_event_id: r.referent_event_id,
    referent_text: r.referent_text,
    self_confidence: r.self_confidence,
  };
}

// ── Parsing the verification lenses' responses ───────────────────────────────
//
// The shared schema lets any lens answer with any lens's fields, so each answer is checked for
// the fields its own lens owes. A missing one throws: callWithOneRetry retries it once, and a
// second miss is the "errored twice" case, which drops the finding (steelman fails closed).

interface RawLensResponse {
  findings?: unknown;
  refuted?: unknown;
  charitable_reading?: unknown;
  spans_support_claim?: unknown;
  reasoning?: unknown;
}

function parseSteelman(raw: RawLensResponse): { refuted: boolean; charitable_reading: string; reasoning: string } {
  if (typeof raw.refuted !== 'boolean' || typeof raw.charitable_reading !== 'string' || typeof raw.reasoning !== 'string') {
    throw new Error('[rhetoric/lenses] steelman answer is missing refuted, charitable_reading or reasoning');
  }
  return { refuted: raw.refuted, charitable_reading: raw.charitable_reading, reasoning: raw.reasoning };
}

function parseReceipts(raw: RawLensResponse): { spans_support_claim: boolean; reasoning: string } {
  if (typeof raw.spans_support_claim !== 'boolean' || typeof raw.reasoning !== 'string') {
    throw new Error('[rhetoric/lenses] receipts answer is missing spans_support_claim or reasoning');
  }
  return { spans_support_claim: raw.spans_support_claim, reasoning: raw.reasoning };
}

// ── Receipts independence — §4.3 rule 9 / §7.3 — enforced in code ────────────
//
// The type itself is the enforcement: ReceiptsSpanInput has four fields, and
// none of them is `technique`, `summary`, `target_roster_id`, or
// `self_confidence`. toReceiptsInput builds a brand-new object literal
// containing only those four fields — there is no reference to `candidate`
// left anywhere the receipts call path can reach, so there is no way for the
// detector's conclusion to leak into the receipts prompt short of rewriting
// this function. renderSpansForReceipts only ever accepts a
// ReceiptsSpanInput, not a CandidateFinding, so even a future edit that tries
// to pass more context has to go out of its way to widen this type first.
// The shared output schema does show receipts the detector's field names and its
// two-technique vocabulary — the same for every call, so it says nothing about
// which technique, if any, was flagged on these spans.

export interface ReceiptsSpanInput {
  quoted_event_id: string;
  quoted_text: string;
  referent_event_id: string;
  referent_text: string;
}

export function toReceiptsInput(candidate: CandidateFinding): ReceiptsSpanInput {
  return {
    quoted_event_id: candidate.quoted_event_id,
    quoted_text: candidate.quoted_text,
    referent_event_id: candidate.referent_event_id,
    referent_text: candidate.referent_text,
  };
}

function renderSpansForReceipts(input: ReceiptsSpanInput): string {
  return [
    `Span A (event ${input.quoted_event_id}): "${input.quoted_text}"`,
    `Span B (event ${input.referent_event_id}): "${input.referent_text}"`,
    '',
    'Decide independently, from the transcript above and these two spans only, whether Span B',
    'genuinely supports treating Span A as a meaningful mismatch.',
  ].join('\n');
}

function renderCandidateForSteelman(candidate: CandidateFinding): string {
  return [
    `Technique flagged: ${candidate.technique}`,
    `Summary: ${candidate.summary}`,
    `Span A / quoted (event ${candidate.quoted_event_id}): "${candidate.quoted_text}"`,
    `Span B / referent (event ${candidate.referent_event_id}): "${candidate.referent_text}"`,
    `Target: ${candidate.target_roster_id ?? 'not identified'}`,
    `Detector self-confidence: ${candidate.self_confidence}`,
    '',
    'Find the most charitable reading under which Span A is a fair characterisation of Span B.',
  ].join('\n');
}

function renderTurnHighlight(turn: TriggeredTurn): string {
  const label =
    turn.speaker_label === MULTIPLE_SPEAKERS_LABEL && turn.speaker_roster_id === null
      ? MULTIPLE_SPEAKERS_LABEL
      : `${turn.speaker_label || '(unknown)'} (${turn.speaker_roster_id ?? 'unbound'})`;
  return [
    `TURN UNDER EVALUATION — ${label}, ${turn.media_ts_start.toFixed(2)}s–${turn.media_ts_end.toFixed(2)}s`,
    'A technique may only be reported against a line listed here (quoted_event_id must be one of',
    'these event ids); earlier lines are for finding the referent.',
    `(trigger: ${turn.reason}, ${turn.word_count} words). These lines are already present in the`,
    'transcript above; they are repeated here only to mark which turn to evaluate:',
    renderTranscript(turn.entries),
    '',
    'Evaluate this turn against the full transcript above for straw_man and whataboutism.',
  ].join('\n');
}

// ── Pipeline options ──────────────────────────────────────────────────────────

export interface RhetoricLensPipelineOptions {
  onDefect?: RhetoricDefectSink;
  /** CLAUDE.md / §6: the main latency lever on Sonnet 5. PRD §6 names
   *  "medium" as the (tunable) starting point. */
  effort?: EffortLevel;
  detectorMaxTokens?: number;
  lensMaxTokens?: number;
  maxRetries?: number;
  /**
   * False for a speaker a technique must not be attributed to. The composition root
   * passes the roster here so the moderator is excluded; unbound voices (null) never
   * are eligible, with or without it.
   */
  isEligibleSpeaker?: (rosterId: string | null) => boolean;
  /** Wall clock for the cache-TTL window. Testing seam. */
  nowMs?: () => number;
}

/** What one evaluation came to: the findings, and what happened to everything else the detector said. */
export interface TurnEvaluation {
  findings: RhetoricSpanFinding[];
  /** Candidates the detector returned; null when its answer had no findings array. */
  candidates: number | null;
  /** Every candidate that did not become a finding, and the gate that dropped it. */
  dropped: RhetoricDroppedCandidate[];
  /** Why the detector's answer could not be used. Absent when it could. */
  failure?: string;
}

export interface RhetoricLensPipeline {
  /** Throws when the detector call itself fails; every later failure is a `dropped` entry. */
  evaluate(turn: TriggeredTurn, memory: TranscriptMemory): Promise<TurnEvaluation>;
  /** `evaluate()`'s findings alone. */
  evaluateTurn(turn: TriggeredTurn, memory: TranscriptMemory): Promise<RhetoricSpanFinding[]>;
}

const DEFAULT_DETECTOR_MAX_TOKENS = 4096;
const DEFAULT_LENS_MAX_TOKENS = 1024;

/**
 * The platform's default cache lifetime is 5 minutes, refreshed by every read. Past that
 * a miss is the cache expiring, not a defect, so the check stands down. Slightly under
 * the real figure so a call that races the expiry is not blamed on the prompt.
 */
export const CACHE_TTL_MS = 4.5 * 60_000;

export function createRhetoricLensPipeline(
  client: LlmClient,
  spanVerifier: SpanVerifier,
  options: RhetoricLensPipelineOptions = {},
): RhetoricLensPipeline {
  const onDefect: RhetoricDefectSink = options.onDefect ?? (() => {});
  const effort: EffortLevel = options.effort ?? 'medium';
  const detectorMaxTokens = options.detectorMaxTokens ?? DEFAULT_DETECTOR_MAX_TOKENS;
  const lensMaxTokens = options.lensMaxTokens ?? DEFAULT_LENS_MAX_TOKENS;
  const maxRetriesOpt = options.maxRetries;
  const nowMs = options.nowMs ?? Date.now;
  const isEligibleSpeaker = (rosterId: string | null): boolean =>
    rosterId !== null && (options.isEligibleSpeaker?.(rosterId) ?? true);

  // ── §6 / acceptance 8: cache-miss detection ─────────────────────────────
  //
  // All three lenses share one cached transcript (prompt-blocks.ts), so there is one
  // lineage to watch rather than one per lens. A call is EXPECTED to read from the
  // cache when an earlier call in this pipeline wrote a breakpoint, recently enough
  // for it to be alive, and nothing in the transcript has been rewritten since. The
  // first call, a call too short to have a breakpoint at all, a call after a speaker
  // reassignment, and a call after the TTL are all legitimately uncached and are
  // never flagged — the old check flagged every short transcript, which made it
  // noise. Zero reads where reads are expected means a silent invalidator crept into
  // the prefix and the track is paying the full rate.
  //
  // "An earlier call wrote it" is judged by what the call actually sent: every sealed part of the
  // transcript has a fingerprint of the bytes up to it (prompt-blocks.ts), and a call is expected to
  // read when one of its parts' fingerprints is one a recent call asked to have cached. So the check
  // can say more than "a silent invalidator is likely": it can say the prefix WAS byte-identical (the
  // cause is not the transcript), or which part differed, or that the writing call reported writing
  // nothing at all (the real prefix is under the model's minimum and the estimate was wrong).
  interface WriteRecord {
    at: number;
    revision: number;
    lens: RhetoricLens;
    /** `usage.cache_creation_input_tokens` the writing call reported; null when it reported none. */
    created: number | null;
  }
  const written = new Map<string, WriteRecord>();
  let wroteNothingReported = false;
  let lastPrefix: { at: number; revision: number; lens: RhetoricLens; fingerprints: string[] } | null = null;

  function reportDefect(defect: RhetoricDefect): void {
    try {
      onDefect(defect);
    } catch {
      // A defect sink must never be able to take down the pipeline it's
      // reporting on.
    }
  }

  function revisionOf(memory: TranscriptMemory): number {
    const rich = memory as Partial<RhetoricTranscriptMemory>;
    return typeof rich.revision === 'function' ? rich.revision() : 0;
  }

  function checkCache(lens: RhetoricLens, prompt: TurnPrompt, usage: LlmUsage): void {
    const { built, revision } = prompt;
    if (built.cachedPrefixTokens === 0) return; // no marker was placed: no expectation either way
    const now = nowMs();
    const alive = (w: WriteRecord): boolean => w.revision === revision && now - w.at < CACHE_TTL_MS;
    const measured =
      `input_tokens=${usage.input_tokens}, cache_creation_input_tokens=${usage.cache_creation_input_tokens ?? 'unreported'}, ` +
      `cache_read_input_tokens=${usage.cache_read_input_tokens ?? 'unreported'}`;

    // The newest part of this call's prefix that a live earlier call asked to have cached.
    let hit: { part: number; record: WriteRecord; fingerprint: string } | null = null;
    for (let i = built.boundaries.length - 1; i >= 0 && hit === null; i--) {
      const b = built.boundaries[i]!;
      const record = written.get(b.fingerprint);
      if (record !== undefined && alive(record)) hit = { part: b.part, record, fingerprint: b.fingerprint };
    }

    const fingerprints = built.boundaries.map((b) => b.fingerprint);
    const previous = lastPrefix;
    lastPrefix = { at: now, revision, lens, fingerprints };

    const created = usage.cache_creation_input_tokens;
    const wroteNothing = created === 0 && (usage.cache_read_input_tokens ?? 0) === 0;
    if (wroteNothing && hit === null) {
      // A marker was sent, no earlier call had written this prefix, and the platform neither wrote
      // nor read anything. Nothing was cached, so nothing later can be expected to read: do not
      // record this prefix as written. Said once until the cache does something, not on every call.
      if (!wroteNothingReported) {
        wroteNothingReported = true;
        reportDefect({
          kind: 'cache_miss',
          detail:
            `[rhetoric/lenses] ${lens} lens call wrote no cache (${measured}) for a prefix marked cacheable and ` +
            `estimated at ~${built.cachedPrefixTokens} tokens. The estimate is chars/4 and can be wrong: the real prefix ` +
            `may be under the ${CACHE_MINIMUM_TOKENS[SONNET_5]}-token Sonnet 5 minimum, or the marker was ignored. ` +
            `The track is paying the full rate on every call until this clears.`,
        });
      }
      return;
    }
    if (created !== undefined && created > 0) wroteNothingReported = false;
    for (const b of built.boundaries) {
      if (!b.marked) continue;
      // A call that READ a prefix refreshes its lifetime but is not its writer: the diagnostic names
      // the call that actually wrote it, which is the one whose request shape a miss is compared with.
      const existing = written.get(b.fingerprint);
      if (existing !== undefined && alive(existing)) existing.at = now;
      else written.set(b.fingerprint, { at: now, revision, lens, created: created ?? null });
    }

    if (hit === null) {
      // Nothing to read, and a legitimate reason (first call, TTL, speaker rebinding) is the usual one.
      // The exception: a recent call at the same revision whose parts do not match this call's. Sealed
      // parts are append-only, so that means bytes already sent changed in place without the revision
      // moving: that IS a silent invalidator, and the part number says where.
      if (previous !== null && previous.revision === revision && now - previous.at < CACHE_TTL_MS) {
        const common = Math.min(previous.fingerprints.length, fingerprints.length);
        for (let i = 0; i < common; i++) {
          if (previous.fingerprints[i] !== fingerprints[i]) {
            reportDefect({
              kind: 'cache_miss',
              detail:
                `[rhetoric/lenses] the ${lens} lens call's transcript prefix differs from the ${previous.lens} call's ` +
                `at part ${i + 1} of ${fingerprints.length}, with no speaker rebinding in between (${measured}). Sealed parts are ` +
                `append-only, so something rewrote a line that had already been sent. That part is where to look.`,
            });
            break;
          }
        }
      }
      return;
    }

    if (verifyCache(usage)) return;
    const b = built.boundaries[hit.part - 1]!;
    const ageS = Math.round((now - hit.record.at) / 1000);
    const writtenNote =
      hit.record.created === null
        ? 'it did not report cache_creation_input_tokens'
        : `it reported cache_creation_input_tokens=${hit.record.created}`;
    reportDefect({
      kind: 'cache_miss',
      detail:
        `[rhetoric/lenses] ${lens} lens call had cache_read_input_tokens=0 (${measured}) with a ` +
        `~${b.estimated_tokens}-token cacheable prefix (through part ${b.part} of ${built.boundaries.length}) that the ` +
        `${hit.record.lens} call wrote ${ageS}s ago (${writtenNote}). The prefix is byte-identical to that call's ` +
        `(fingerprint ${hit.fingerprint}), so the transcript did not change, and every lens sends the same model, ` +
        `effort and output schema, so nothing ahead of it did either. Look at routing (workspace, key) before the prompt. ` +
        `The track is costing up to 8x what it should.`,
    });
  }

  /**
   * One lens call. Everything that renders ahead of the transcript — model, effort, output schema —
   * is set here and nowhere else, identically for every lens, so the three cannot drift apart.
   */
  async function callLens(
    lens: RhetoricLens,
    prompt: TurnPrompt,
    instructions: string,
    task: string,
    maxTokens: number,
  ): Promise<StructuredCompleteResult<RawLensResponse>> {
    const result = await client.structuredComplete<RawLensResponse>({
      ...baseSonnetOptions(maxTokens),
      system: systemBlocks(prompt, instructions),
      messages: [{ role: 'user', content: [{ type: 'text', text: task }] }],
      outputSchema: { name: LENS_OUTPUT_SCHEMA_NAME, schema: LENS_OUTPUT_SCHEMA },
    });
    checkCache(lens, prompt, result.usage);
    return result;
  }

  /** §4.5: "Any lens errors twice — drop the finding." Up to one retry per
   *  lens call; `null` means both attempts failed. */
  async function callWithOneRetry<T>(attempt: () => Promise<T>): Promise<T | null> {
    try {
      return await attempt();
    } catch {
      try {
        return await attempt();
      } catch {
        return null;
      }
    }
  }

  /**
   * Every field every Sonnet 5 call in this pipeline shares. Explicitly
   * typed against SonnetCallOptions (rather than left to inference) so a
   * spread at each call site is guaranteed to still satisfy the union —
   * `model` carries its literal type, `effort` is always set (CLAUDE.md:
   * required, no silent default a caller can fall into), and there is no
   * `temperature`/`top_p`/`top_k` field to even accidentally add.
   */
  function baseSonnetOptions(
    maxTokens: number,
  ): Pick<SonnetCallOptions, 'model' | 'effort' | 'maxTokens'> & Partial<Pick<SonnetCallOptions, 'maxRetries'>> {
    return {
      model: SONNET_5,
      effort,
      maxTokens,
      // exactOptionalPropertyTypes: omit the key entirely rather than ever
      // assigning `maxRetries: undefined` explicitly.
      ...(maxRetriesOpt !== undefined ? { maxRetries: maxRetriesOpt } : {}),
    };
  }

  // ── Detector ─────────────────────────────────────────────────────────────

  async function callDetector(
    prompt: TurnPrompt,
    turn: TriggeredTurn,
  ): Promise<StructuredCompleteResult<RawLensResponse>> {
    return callLens('detector', prompt, DETECTOR_SYSTEM_PROMPT, renderTurnHighlight(turn), detectorMaxTokens);
  }

  // ── Steelman ─────────────────────────────────────────────────────────────

  async function runSteelman(candidate: CandidateFinding, prompt: TurnPrompt): Promise<SteelmanResult> {
    const raw = await callWithOneRetry(async () => {
      const result = await callLens('steelman', prompt, STEELMAN_SYSTEM_PROMPT, renderCandidateForSteelman(candidate), lensMaxTokens);
      return parseSteelman(result.data);
    });

    if (raw === null) {
      return { refuted: false, charitable_reading: '', reasoning: '', errored: true };
    }
    return { ...raw, errored: false };
  }

  // ── Receipts ─────────────────────────────────────────────────────────────

  async function runReceipts(candidate: CandidateFinding, prompt: TurnPrompt): Promise<ReceiptsResult | null> {
    // Independence enforcement lives here: `input` is the ONLY thing derived
    // from `candidate` that reaches the receipts call, and it is built by
    // toReceiptsInput (see its comment above) — there is no `candidate`
    // reference below this line.
    const input = toReceiptsInput(candidate);

    const raw = await callWithOneRetry(async () => {
      const result = await callLens('receipts', prompt, RECEIPTS_SYSTEM_PROMPT, renderSpansForReceipts(input), lensMaxTokens);
      return parseReceipts(result.data);
    });

    if (raw === null) return null; // §4.5: errored twice, no exception row — caller drops
    return { ...raw, errored: false };
  }

  // ── Confidence — §4.5 rule 14 ────────────────────────────────────────────

  function scoreOne(
    candidate: CandidateFinding,
    speakerRosterId: string | null,
    memory: TranscriptMemory,
    entries: readonly TranscriptEntry[],
    steelman: SteelmanResult,
    receipts: ReceiptsResult,
  ): RhetoricSpanFinding {
    // steelman.errored never reaches here: scoreCandidate drops it first.
    const confidence = steelman.refuted
      ? RHETORIC_CONFIDENCE.refuted_by_steelman
      : RHETORIC_CONFIDENCE.survives_steelman;

    return {
      technique: candidate.technique,
      speaker_roster_id: speakerRosterId,
      target_roster_id: candidate.target_roster_id,
      // The two events this finding rests on, so a speaker.reassigned correction can
      // re-attribute it the way verdicts are re-attributed. Both ids have already
      // cleared the span gate, so neither can be a hallucination.
      source_utterance_ids: [candidate.quoted_event_id, candidate.referent_event_id],
      summary: candidate.summary,
      quoted_span: resolveSpan(memory, entries, candidate.quoted_event_id, candidate.quoted_text),
      referent_span: resolveSpan(memory, entries, candidate.referent_event_id, candidate.referent_text),
      confidence,
      confidence_label: labelForConfidence(confidence),
      lens_votes: {
        detector: true,
        steelman: !steelman.refuted,
        receipts: receipts.spans_support_claim,
      },
    };
  }

  function resolveSpan(
    memory: TranscriptMemory,
    entries: readonly TranscriptEntry[],
    eventId: string,
    text: string,
  ): SpanRef {
    const rich = memory as Partial<RhetoricTranscriptMemory>;
    const pool = typeof rich.allEntries === 'function' ? rich.allEntries() : entries;
    const found = pool.find((e) => e.event_id === eventId);
    return { event_id: eventId, text, media_ts: found?.media_ts ?? 0 };
  }

  /** The CURRENT speaker of an event — the one a finding about that line is credited to. */
  function speakerOfEvent(memory: TranscriptMemory, entries: readonly TranscriptEntry[], eventId: string): string | null {
    const rich = memory as Partial<RhetoricTranscriptMemory>;
    const pool = typeof rich.allEntries === 'function' ? rich.allEntries() : entries;
    return pool.find((e) => e.event_id === eventId)?.speaker_roster_id ?? null;
  }

  async function scoreCandidate(
    candidate: CandidateFinding,
    memory: TranscriptMemory,
    entries: readonly TranscriptEntry[],
    prompt: TurnPrompt,
  ): Promise<RhetoricSpanFinding | RhetoricDroppedCandidate> {
    const drop = (gate: RhetoricDroppedCandidate['gate'], reason: string): RhetoricDroppedCandidate => ({
      gate,
      reason,
      technique: candidate.technique,
      summary: candidate.summary,
    });
    // Rule 8: steelman and receipts run in parallel against this candidate.
    const [steelman, receipts] = await Promise.all([runSteelman(candidate, prompt), runReceipts(candidate, prompt)]);

    if (receipts === null) {
      reportDefect({
        kind: 'lens_error',
        detail: `[rhetoric/lenses] receipts lens errored twice for candidate "${candidate.summary}" — dropped (§4.5).`,
        finding_summary: candidate.summary,
      });
      return drop('receipts_error', 'the receipts lens errored twice');
    }
    if (steelman.errored) {
      // FAIL CLOSED. PRD §4.5 row 3 scores this case 0.70, which clears the 0.60 suppress
      // threshold and airs with the track's only adversarial check missing. A finding
      // nobody tried to defeat does not get to air. Dropped here, not scored low, so it
      // holds however the operator has tuned the thresholds. See RHETORIC_CONFIDENCE.
      reportDefect({
        kind: 'lens_error',
        detail:
          `[rhetoric/lenses] steelman lens errored twice for candidate "${candidate.summary}" — dropped, not aired: ` +
          `a finding whose only adversarial check is missing fails closed (overrides the PRD §4.5 0.70 row).`,
        finding_summary: candidate.summary,
      });
      return drop('steelman_error', 'the steelman lens errored twice; fails closed');
    }
    if (!receipts.spans_support_claim) {
      // The evidence lens looked at the spans and said they don't support
      // the claim of distortion — that is the system working as intended,
      // not a defect to log. It is recorded, though: it is a gate like any other.
      return drop('receipts_rejected', 'the receipts lens found the spans show no mismatch');
    }

    // Credited to whoever said the quoted line (the span gate has already confirmed the
    // line belongs to this turn and that its speaker is eligible), not to whoever the
    // turn happened to be labelled as.
    return scoreOne(candidate, speakerOfEvent(memory, entries, candidate.quoted_event_id), memory, entries, steelman, receipts);
  }

  // ── evaluateTurn — the whole pipeline for one turn ──────────────────────

  async function evaluate(turn: TriggeredTurn, memory: TranscriptMemory): Promise<TurnEvaluation> {
    const entries = memory.entries;
    const dropped: RhetoricDroppedCandidate[] = [];
    // Rendered once for the whole turn. `entries` is the live transcript: the detector call and the
    // steelman and receipts calls that follow it are seconds apart, and each used to render it again.
    const prompt: TurnPrompt = { built: buildTranscriptBlocks(entries), revision: revisionOf(memory) };

    const detectorResult = await callDetector(prompt, turn);
    if (!Array.isArray(detectorResult.data.findings)) {
      // The shared schema makes `findings` optional, so the grammar no longer guarantees it. No
      // findings is the safe reading; saying so keeps a detector answering as another lens visible.
      reportDefect({ kind: 'schema_violation', detail: '[rhetoric/lenses] detector answer had no findings array — read as no findings.' });
      return { findings: [], candidates: null, dropped, failure: 'the detector answer had no findings array' };
    }
    const rawFindings: unknown[] = detectorResult.data.findings;

    // Rule 7: an empty array from the detector is correct and common, and
    // short-circuits everything else — steelman and receipts are never
    // called when there is nothing to verify.
    if (rawFindings.length === 0) return { findings: [], candidates: 0, dropped };

    const candidates: CandidateFinding[] = [];
    for (const raw of rawFindings) {
      const parsed = parseDetectorFinding(raw);
      if (!parsed) {
        reportDefect({ kind: 'schema_violation', detail: '[rhetoric/lenses] detector finding did not match the expected shape — discarded.' });
        const summary = (raw as RawDetectorFinding | null)?.summary;
        dropped.push({
          gate: 'shape',
          reason: 'did not match the detector finding shape',
          technique: null,
          summary: typeof summary === 'string' ? summary : '',
        });
        continue;
      }
      if (parsed.technique !== 'straw_man' && parsed.technique !== 'whataboutism') {
        // §5: "detector returns a technique outside the three — discard, log
        // a defect. The prompt is leaking scope."
        reportDefect({
          kind: 'technique_out_of_scope',
          detail: `[rhetoric/lenses] detector returned technique "${String((raw as RawDetectorFinding).technique)}" outside {straw_man, whataboutism} — the prompt is leaking scope.`,
          finding_summary: parsed.summary,
        });
        dropped.push({ gate: 'technique_out_of_scope', reason: `technique "${String(parsed.technique)}"`, technique: String(parsed.technique), summary: parsed.summary });
        continue;
      }
      if (violatesDisplayLanguageRule(parsed.summary)) {
        // §4.7 / task letter G: a summary phrased as a conclusion about the
        // speaker, not the mismatch, is a display-contract violation. Never
        // let it reach the span gate — it can never air regardless of what
        // the spans say.
        reportDefect({
          kind: 'schema_violation',
          detail: `[rhetoric/lenses] detector summary uses accusatory framing rather than describing the mismatch — discarded (§4.7): "${parsed.summary}"`,
          finding_summary: parsed.summary,
        });
        dropped.push({ gate: 'display_language', reason: 'summary judges the speaker, not the mismatch (§4.7)', technique: parsed.technique, summary: parsed.summary });
        continue;
      }
      candidates.push(parsed);
    }
    const found = { candidates: rawFindings.length, dropped };
    if (candidates.length === 0) return { findings: [], ...found };

    // ── THE HARD GATE — §4.4 ────────────────────────────────────────────
    //
    // Every candidate is verified exactly once, here, before any lens sees
    // it. `verifiedCandidates` is the only array anything downstream reads
    // from — an unverified candidate is dropped in this loop and never
    // constructed into anything resembling a finding.
    const context: SpanVerificationContext = {
      turnEventIds: new Set(turn.entries.map((e) => e.event_id)),
      isEligibleSpeaker,
    };
    const verifiedCandidates: CandidateFinding[] = [];
    for (const candidate of candidates) {
      const verification = spanVerifier.verify(candidate, memory, context);
      if (!verification.verified) {
        // Rule 12: verification failures are logged as defects — a model
        // hallucinating quotes is a signal the prompt needs work, not
        // routine noise to absorb.
        reportDefect({
          kind: verification.failure === 'technique_out_of_scope' ? 'technique_out_of_scope' : 'span_verification_failed',
          detail: `[rhetoric/lenses] span verification failed (${verification.failure ?? 'unknown'}) for candidate "${candidate.summary}" — discarded outright, not scored (§4.4 rules 11-12).`,
          finding_summary: candidate.summary,
        });
        dropped.push({ gate: 'span', reason: verification.failure ?? 'unknown', technique: candidate.technique, summary: candidate.summary });
        continue;
      }
      verifiedCandidates.push(candidate);
    }
    if (verifiedCandidates.length === 0) return { findings: [], ...found };

    const scored = await Promise.all(
      verifiedCandidates.map((candidate) => scoreCandidate(candidate, memory, entries, prompt)),
    );

    const findings: RhetoricSpanFinding[] = [];
    for (const result of scored) {
      if ('gate' in result) dropped.push(result);
      else findings.push(result);
    }
    return { findings, ...found };
  }

  return { evaluate, evaluateTurn: async (turn, memory) => (await evaluate(turn, memory)).findings };
}
