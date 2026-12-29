// ── Lens pipeline tests — §4.3, §4.5, §6, §7 ──────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { AnthropicLlmClient, FakeLlmClient } from '../llm/index.ts';
import type { LlmCallOptions, LlmClient, LlmUsage, StructuredCompleteResult } from '../llm/index.ts';
import {
  CACHE_TTL_MS,
  LENS_OUTPUT_SCHEMA_NAME,
  createRhetoricLensPipeline,
  toReceiptsInput,
  violatesDisplayLanguageRule,
} from './lenses.ts';
import { DEFAULT_TRACK_POLICIES } from '../producer/types.ts';
import { createTranscriptMemory } from './transcript.ts';
import { spanVerifier } from './spans.ts';
import { RHETORIC_CONFIDENCE, labelForConfidence, type RhetoricDefect, type TranscriptEntry, type TriggeredTurn } from './types.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

function entry(overrides: Partial<TranscriptEntry> & Pick<TranscriptEntry, 'event_id' | 'text'>): TranscriptEntry {
  return {
    media_ts: 0,
    speaker_roster_id: 'spk_bob',
    speaker_label: 'Bob',
    ...overrides,
  };
}

function buildMemoryAndTurn() {
  const memory = createTranscriptMemory();
  const referent = entry({
    event_id: 'evt_r1',
    media_ts: 100,
    speaker_roster_id: 'spk_alice',
    speaker_label: 'Alice',
    text: 'I would support restrictions above a threshold, but not a ban.',
  });
  const quoted = entry({
    event_id: 'evt_q1',
    media_ts: 200,
    speaker_roster_id: 'spk_bob',
    speaker_label: 'Bob',
    text: 'So you want to ban it outright — unbelievable.',
  });
  memory.append(referent);
  memory.append(quoted);

  const turn: TriggeredTurn = {
    entries: [quoted],
    speaker_roster_id: 'spk_bob',
    speaker_label: 'Bob',
    word_count: 20,
    media_ts_start: 200,
    media_ts_end: 205,
    reason: 'turn_changed',
  };

  return { memory, turn };
}

function detectorFindingRaw(overrides: Record<string, unknown> = {}) {
  return {
    technique: 'straw_man',
    target_roster_id: 'spk_alice',
    summary: 'Characterised as a total ban — what was said was restrictions above a threshold.',
    quoted_event_id: 'evt_q1',
    quoted_text: 'ban it outright',
    referent_event_id: 'evt_r1',
    referent_text: 'restrictions above a threshold',
    self_confidence: 'HIGH',
    ...overrides,
  };
}

function defectCollector(): { onDefect: (d: RhetoricDefect) => void; defects: RhetoricDefect[] } {
  const defects: RhetoricDefect[] = [];
  return { onDefect: (d) => defects.push(d), defects };
}

/** Which lens a call was: every lens sends the same schema, so it is told by its instructions block. */
function lensOf(call: LlmCallOptions): string {
  const instructions = call.system?.at(-1)?.text ?? '';
  return /^You are the (\w+) lens/.exec(instructions)?.[1]?.toLowerCase() ?? '?';
}

function callNames(client: FakeLlmClient): string[] {
  return client.calls.map(lensOf);
}

function renderedRequestText(call: LlmCallOptions): string {
  const systemText = (call.system ?? []).map((b) => b.text).join('\n');
  const messageText = call.messages
    .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text).join('\n')))
    .join('\n');
  return `${systemText}\n${messageText}`;
}

// ── Rule 7: detector-empty short-circuits the other lenses ──────────────────

describe('rule 7: an empty detector array short-circuits steelman and receipts', () => {
  test('no findings from the detector means no other lens is ever called', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([{ type: 'success', data: { findings: [] } }]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    const result = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(result, []);
    assert.equal(client.callCount, 1, 'only the detector should have been called');
  });
});

// ── §4.4: the hard gate at the orchestration level ───────────────────────────

describe('the span-verification gate short-circuits the lenses, not just spans.ts in isolation', () => {
  test('a fabricated referent quote never reaches steelman or receipts', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const fabricated = detectorFindingRaw({ referent_text: 'a total, permanent ban on everything, no exceptions' });
    const client = new FakeLlmClient([{ type: 'success', data: { findings: [fabricated] } }]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect });

    const result = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(result, [], 'an unverified finding must never reach RhetoricSpanFinding[]');
    assert.equal(client.callCount, 1, 'steelman/receipts must never be called for a candidate that failed the gate');
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'span_verification_failed');
    assert.match(defects[0]!.detail, /referent_not_verbatim/);
  });

  test('§5 discard: a technique outside {straw_man, whataboutism} is dropped with its own defect kind', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const rogue = detectorFindingRaw({ technique: 'ad_hominem' });
    const client = new FakeLlmClient([{ type: 'success', data: { findings: [rogue] } }]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect });

    const result = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(result, []);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'technique_out_of_scope');
  });
});

// ── §4.7 / task letter G: display-language enforcement ───────────────────────

describe('violatesDisplayLanguageRule — §4.7 Do/Don\'t table', () => {
  test('descriptions of the mismatch pass', () => {
    assert.equal(
      violatesDisplayLanguageRule(
        'Characterised as a total ban — what was said was restrictions above a threshold',
      ),
      false,
    );
    assert.equal(violatesDisplayLanguageRule('Responded to a question about X by raising Y'), false);
    assert.equal(violatesDisplayLanguageRule('12 claims in 3 minutes, 7 not supported'), false);
  });

  test('conclusions about the speaker are rejected', () => {
    assert.equal(violatesDisplayLanguageRule('Straw-manned their opponent'), true);
    assert.equal(violatesDisplayLanguageRule('Deflected with whataboutism'), true);
    assert.equal(violatesDisplayLanguageRule('Gish galloping through the debate'), true);
    assert.equal(violatesDisplayLanguageRule('This is dishonest and misleading on purpose'), true);
  });
});

describe('an accusatory summary is discarded before it ever reaches the span gate', () => {
  test('the finding is dropped and a schema_violation defect is logged', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const accusatory = detectorFindingRaw({ summary: 'Straw-manned their opponent about magazine limits.' });
    const client = new FakeLlmClient([{ type: 'success', data: { findings: [accusatory] } }]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect });

    const result = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(result, []);
    assert.equal(client.callCount, 1, 'steelman/receipts are never reached');
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'schema_violation');
  });
});

// ── §7.3: receipts independence, enforced in code ────────────────────────────

describe('toReceiptsInput strips the detector\'s conclusion at the type level', () => {
  test('only the four span fields survive', () => {
    const candidate = {
      technique: 'straw_man' as const,
      target_roster_id: 'spk_alice',
      summary: 'a conclusion that must never reach receipts',
      quoted_event_id: 'evt_q1',
      quoted_text: 'ban it outright',
      referent_event_id: 'evt_r1',
      referent_text: 'restrictions above a threshold',
      self_confidence: 'HIGH' as const,
    };
    const input = toReceiptsInput(candidate);
    assert.deepEqual(Object.keys(input).sort(), ['quoted_event_id', 'quoted_text', 'referent_event_id', 'referent_text']);
    assert.equal('technique' in input, false);
    assert.equal('summary' in input, false);
    assert.equal('target_roster_id' in input, false);
    assert.equal('self_confidence' in input, false);
  });
});

describe('receipts never receives the detector\'s conclusion, end to end', () => {
  test('the actual request sent to the receipts lens excludes technique, summary, target, and self-confidence', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const marker = 'UNIQUE_CONCLUSION_MARKER_DO_NOT_LEAK';
    const finding = detectorFindingRaw({ summary: `Characterised as a total ban ${marker} — not what was said.` });
    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [finding] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' } },
      { type: 'success', data: { spans_support_claim: true, reasoning: '' } },
    ]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(callNames(client), ['detector', 'steelman', 'receipts']);
    const receiptsCall = client.calls[2]!;
    const receiptsText = renderedRequestText(receiptsCall);
    assert.equal(receiptsText.includes(marker), false, 'the summary must never reach the receipts prompt');
    assert.equal(receiptsText.includes('straw_man'), false, 'the technique label must never reach the receipts prompt');
    assert.equal(receiptsText.includes('self-confidence: HIGH') || receiptsText.includes('HIGH'), false);

    // Steelman, by contrast, IS allowed the full candidate (§7.2).
    const steelmanCall = client.calls[1]!;
    assert.ok(renderedRequestText(steelmanCall).includes('straw_man'), 'steelman is allowed the technique label');
  });
});

// ── Rule 8: steelman and receipts run in parallel ────────────────────────────

class TimedRecordingClient implements LlmClient {
  readonly events: string[] = [];
  #index = 0;
  readonly #responses: Array<{ delayMs: number; data: unknown }>;

  constructor(responses: Array<{ delayMs: number; data: unknown }>) {
    this.#responses = responses;
  }

  async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    const label = lensOf(options);
    this.events.push(`start:${label}`);
    const scripted = this.#responses[this.#index]!;
    this.#index++;
    await new Promise<void>((resolve) => setTimeout(resolve, scripted.delayMs));
    this.events.push(`end:${label}`);
    const usage: LlmUsage = { input_tokens: 0, output_tokens: 0 };
    return { data: scripted.data as T, usage, model: options.model, stopReason: 'end_turn' };
  }
}

describe('rule 8: steelman and receipts run in parallel, not sequentially', () => {
  test('both start before either finishes', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new TimedRecordingClient([
      { delayMs: 0, data: { findings: [detectorFindingRaw()] } },
      { delayMs: 25, data: { refuted: false, charitable_reading: '', reasoning: '' } },
      { delayMs: 25, data: { spans_support_claim: true, reasoning: '' } },
    ]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    await pipeline.evaluateTurn(turn, memory);

    const idx = (label: string) => client.events.indexOf(label);
    assert.ok(idx('start:steelman') !== -1 && idx('start:receipts') !== -1);
    assert.ok(
      idx('start:steelman') < idx('end:receipts') &&
        idx('start:receipts') < idx('end:steelman'),
      `both lenses must start before either finishes — got order: ${client.events.join(', ')}`,
    );
  });
});

// ── §4.5: confidence mapping, and acceptance 3 (steelman refutation rate) ────

describe('§4.5 confidence mapping', () => {
  test('steelman survives → RHETORIC_CONFIDENCE.survives_steelman / HIGH; steelman refutes → refuted_by_steelman / MEDIUM', async () => {
    const memory = createTranscriptMemory();
    const r1 = entry({ event_id: 'evt_r1', speaker_roster_id: 'spk_alice', speaker_label: 'Alice', text: 'restrictions above a threshold, not a ban' });
    const r2 = entry({ event_id: 'evt_r2', speaker_roster_id: 'spk_alice', speaker_label: 'Alice', text: 'the plan closes loopholes for large corporations' });
    const q1 = entry({ event_id: 'evt_q1', text: 'ban it outright' });
    const q2 = entry({ event_id: 'evt_q2', text: 'massive tax hikes on every family in this country' });
    for (const e of [r1, r2, q1, q2]) memory.append(e);

    const turn: TriggeredTurn = {
      entries: [q1, q2],
      speaker_roster_id: 'spk_bob',
      speaker_label: 'Bob',
      word_count: 30,
      media_ts_start: 200,
      media_ts_end: 210,
      reason: 'turn_changed',
    };

    const finding1 = detectorFindingRaw();
    const finding2 = detectorFindingRaw({
      summary: 'Characterised as massive tax hikes on families — what was said was closing corporate loopholes.',
      quoted_event_id: 'evt_q2',
      quoted_text: 'massive tax hikes on every family',
      referent_event_id: 'evt_r2',
      referent_text: 'closes loopholes for large corporations',
    });

    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [finding1, finding2] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: 'no fair reading' } }, // steelman for c1 — survives
      { type: 'success', data: { spans_support_claim: true, reasoning: '' } }, // receipts for c1
      { type: 'success', data: { refuted: true, charitable_reading: 'a fair reading exists', reasoning: '' } }, // steelman for c2 — refuted
      { type: 'success', data: { spans_support_claim: true, reasoning: '' } }, // receipts for c2
    ]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    const results = await pipeline.evaluateTurn(turn, memory);

    assert.equal(results.length, 2);
    const survived = results.find((f) => f.quoted_span.event_id === 'evt_q1')!;
    const refuted = results.find((f) => f.quoted_span.event_id === 'evt_q2')!;

    assert.equal(survived.confidence, RHETORIC_CONFIDENCE.survives_steelman);
    assert.equal(survived.confidence_label, labelForConfidence(RHETORIC_CONFIDENCE.survives_steelman));
    assert.equal(survived.confidence_label, 'HIGH');
    assert.deepEqual(survived.lens_votes, { detector: true, steelman: true, receipts: true });

    assert.equal(refuted.confidence, RHETORIC_CONFIDENCE.refuted_by_steelman);
    assert.equal(refuted.confidence_label, labelForConfidence(RHETORIC_CONFIDENCE.refuted_by_steelman));
    assert.equal(refuted.confidence_label, 'MEDIUM');
    assert.deepEqual(refuted.lens_votes, { detector: true, steelman: false, receipts: true });

    // Acceptance 3: the steelman lens demonstrably refutes at least some
    // findings — a rate of 0 (never refutes) or 1 (always refutes) would both
    // indicate a misconfigured, non-adversarial lens.
    const refutationRate = results.filter((f) => f.confidence === RHETORIC_CONFIDENCE.refuted_by_steelman).length / results.length;
    assert.ok(refutationRate > 0 && refutationRate < 1, `expected a genuine mix, got a refutation rate of ${refutationRate}`);
    console.log(`[lenses.test.ts] steelman refutation rate on this fixture: ${(refutationRate * 100).toFixed(0)}%`);
  });

  test('receipts errors twice → the finding is dropped, with a lens_error defect (no exception row for receipts)', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [detectorFindingRaw()] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' } },
      { type: 'error', error: new Error('receipts attempt 1 failed') },
      { type: 'error', error: new Error('receipts attempt 2 (retry) also failed') },
    ]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect });

    const results = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(results, []);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'lens_error');
  });

  test('receipts succeeds but concludes the spans do not support the claim → dropped, no defect (the lens did its job)', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [detectorFindingRaw()] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' } },
      { type: 'success', data: { spans_support_claim: false, reasoning: 'the spans read as a fair characterisation' } },
    ]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect });

    const results = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(results, []);
    assert.deepEqual(defects, [], 'a lens correctly rejecting a candidate is not a system defect');
  });
});

// ── §6 / acceptance 8: prompt-cache verification ─────────────────────────────

/**
 * A transcript long enough to seal several parts and clear the cache minimum, with
 * Alice's statement and Bob's mischaracterisation at the very end so the detector's
 * citations are valid. Returns the memory and the turn (Bob's closing line).
 */
function longMemoryAndTurn(filler = 140) {
  const memory = createTranscriptMemory();
  for (let i = 0; i < filler; i++) {
    const alice = i % 2 === 0;
    memory.append(
      entry({
        event_id: `evt_f${i}`,
        media_ts: i,
        speaker_roster_id: alice ? 'spk_alice' : 'spk_bob',
        speaker_label: alice ? 'Alice' : 'Bob',
        text: `Filler remark number ${i} about the budget, the schedule, and the order of business for the evening session.`,
      }),
    );
  }
  const { memory: small, turn } = buildMemoryAndTurn();
  for (const e of small.entries) memory.append(e);
  return { memory, turn };
}

const usage = (cache_read_input_tokens: number) => ({ cache_read_input_tokens });
const detect = (reads: number) =>
  ({ type: 'success', data: { findings: [detectorFindingRaw()] }, usage: usage(reads) }) as const;
const steelmanOk = (reads: number) =>
  ({ type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' }, usage: usage(reads) }) as const;
const receiptsOk = (reads: number) =>
  ({ type: 'success', data: { spans_support_claim: true, reasoning: '' }, usage: usage(reads) }) as const;

describe('acceptance 8: a call that should have read the cache and did not is a defect', () => {
  test('a healthy cache logs no cache_miss: the detector writes, steelman and receipts read the SAME transcript', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([
      // Turn 1. The detector call writes the cache. Steelman and receipts share its prefix
      // (the lens instructions come AFTER the transcript), so they are expected to READ it.
      detect(0),
      steelmanOk(9000),
      receiptsOk(9000),
      // Turn 2: everything reads.
      detect(9000),
      steelmanOk(9000),
      receiptsOk(9000),
    ]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);
    await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(defects.filter((d) => d.kind === 'cache_miss'), []);
  });

  test('zero cache reads where reads are expected emits a cache_miss defect naming the lens', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([
      detect(0),
      steelmanOk(9000),
      receiptsOk(9000),
      // Turn 2 — detector and receipts read; steelman does not.
      detect(9000),
      steelmanOk(0),
      receiptsOk(9000),
    ]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);
    await pipeline.evaluateTurn(turn, memory);

    const cacheMisses = defects.filter((d) => d.kind === 'cache_miss');
    assert.equal(cacheMisses.length, 1);
    assert.match(cacheMisses[0]!.detail, /steelman/);
  });

  test('a transcript too short to cache is never flagged — there was nothing to read (the old check cried wolf here)', async () => {
    const { memory, turn } = buildMemoryAndTurn(); // two lines
    const client = new FakeLlmClient([detect(0), steelmanOk(0), receiptsOk(0), detect(0), steelmanOk(0), receiptsOk(0)]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);
    await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(defects, []);
    // And it asked for no cache, so it did not pay the write premium for nothing.
    for (const call of client.calls) assert.equal((call.system ?? []).some((b) => b.cacheable), false);
  });

  test('a miss after the cache TTL is the cache expiring, not a defect', async () => {
    const { memory, turn } = longMemoryAndTurn();
    // The first call after expiry rewrites the cache (reads 0, legitimately); the lenses that
    // follow it read what it just wrote.
    const client = new FakeLlmClient([detect(0), steelmanOk(9000), receiptsOk(9000), detect(0), steelmanOk(9000), receiptsOk(9000)]);
    const { onDefect, defects } = defectCollector();
    let now = 0;
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => now });

    await pipeline.evaluateTurn(turn, memory);
    now += CACHE_TTL_MS + 1;
    await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(defects.filter((d) => d.kind === 'cache_miss'), []);
  });

  test('a miss right after a speaker reassignment rewrote the transcript is not a defect either', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([detect(0), steelmanOk(9000), receiptsOk(9000), detect(0), steelmanOk(9000), receiptsOk(9000)]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);
    memory.append(entry({ event_id: 'evt_dz', text: 'x', diarization_id: 9 }));
    memory.reassign(9, 'spk_bob', 'spk_bob'); // bumps the revision: the prefix bytes changed
    await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(defects.filter((d) => d.kind === 'cache_miss'), []);
  });
});

// ── Request layout: the cacheable prefix is append-only and shared ───────────

describe('the request keeps the transcript in stable, append-only blocks', () => {
  test('every lens call carries the same cacheable prefix; only what follows the last marker differs', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([detect(0), steelmanOk(0), receiptsOk(0)]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    await pipeline.evaluateTurn(turn, memory);

    const prefixes = client.calls.map((call) => {
      const system = call.system ?? [];
      const last = system.map((b) => b.cacheable === true).lastIndexOf(true);
      assert.ok(last > 0, 'a marker was placed once the transcript is long enough');
      return JSON.stringify(system.slice(0, last + 1));
    });
    assert.equal(new Set(prefixes).size, 1, 'detector, steelman and receipts must share one cache lineage');
  });

  test('breakpoints stay within the platform limit, and nothing volatile sits before the last one', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([detect(0), steelmanOk(0), receiptsOk(0)]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    await pipeline.evaluateTurn(turn, memory);

    for (const call of client.calls) {
      const system = call.system ?? [];
      const markers = system.filter((b) => b.cacheable === true).length;
      assert.ok(markers >= 1 && markers <= 4, `${markers} breakpoints`);
      const last = system.map((b) => b.cacheable === true).lastIndexOf(true);
      const cached = system.slice(0, last + 1).map((b) => b.text).join('\n');
      assert.equal(cached.includes('TURN UNDER EVALUATION'), false, 'the turn belongs after the breakpoint');
      assert.equal(/You are the (DETECTOR|STEELMAN|RECEIPTS) lens/.test(cached), false, 'lens instructions follow the transcript');
      // and the user message carries the volatile part, with no marker of its own
      for (const message of call.messages) {
        if (typeof message.content !== 'string') assert.equal(message.content.some((b) => b.cacheable), false);
      }
    }
  });

  test('a later call with more transcript reuses the earlier call\'s cached blocks byte for byte', async () => {
    const { memory, turn } = longMemoryAndTurn(90);
    const client = new FakeLlmClient([detect(0), steelmanOk(0), receiptsOk(0), detect(0), steelmanOk(0), receiptsOk(0)]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    await pipeline.evaluateTurn(turn, memory);
    for (let i = 0; i < 60; i++) {
      memory.append(entry({ event_id: `evt_late${i}`, media_ts: 500 + i, text: `Later remark ${i} that arrived while the first evaluation ran, nothing to see here.` }));
    }
    await pipeline.evaluateTurn(turn, memory);

    const firstSystem = client.calls[0]!.system!;
    const secondSystem = client.calls[3]!.system!;
    const lastMarkerOfFirst = firstSystem.map((b) => b.cacheable === true).lastIndexOf(true);
    assert.ok(lastMarkerOfFirst > 0);
    // Text only: where the markers sit moves as the transcript grows, but the cache is keyed
    // on the content in front of a marker, not on which blocks happen to carry one.
    assert.deepEqual(
      secondSystem.slice(0, lastMarkerOfFirst + 1).map((b) => b.text),
      firstSystem.slice(0, lastMarkerOfFirst + 1).map((b) => b.text),
      "the second call's prefix up to the first call's last breakpoint must be identical, or it cannot hit that entry",
    );
    // The old layout: one block holding the whole transcript, changed by every new line.
    assert.ok(secondSystem.length > firstSystem.length, 'the transcript grew by appending new parts');
  });
});

// ── Item 1: fail closed ──────────────────────────────────────────────────────

describe('a finding whose steelman could not run does not air', () => {
  test('steelman errors twice → dropped with a lens_error defect (overrides the PRD 0.70 row)', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [detectorFindingRaw()] } },
      { type: 'error', error: new Error('steelman attempt 1 failed') },
      { type: 'success', data: { spans_support_claim: true, reasoning: '' } }, // receipts succeeds on the first try
      { type: 'error', error: new Error('steelman attempt 2 (retry) also failed') },
    ]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect });

    const results = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(results, [], 'the old code scored this 0.70 — above the 0.60 suppress threshold — and aired it');
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'lens_error');
    assert.match(defects[0]!.detail, /steelman/);
  });

  test('no confidence in RHETORIC_CONFIDENCE can reach the air threshold without surviving the steelman', () => {
    const policy = DEFAULT_TRACK_POLICIES.rhetoric;
    assert.ok(RHETORIC_CONFIDENCE.refuted_by_steelman < policy.suppress_threshold);
    assert.equal('steelman_errored' in RHETORIC_CONFIDENCE, false);
  });
});

// ── Item 10: the quote belongs to the turn, and so does the credit ───────────

describe('the quoted line must be one of the turn under evaluation', () => {
  test('a quote reaching back into an earlier turn is refused before any lens runs', async () => {
    const { memory } = buildMemoryAndTurn();
    // The turn is Alice's later line; the detector (wrongly) quotes Bob's earlier one.
    const alice2 = entry({ event_id: 'evt_a2', media_ts: 300, speaker_roster_id: 'spk_alice', speaker_label: 'Alice', text: 'And that is all I have to say on the matter for now.' });
    memory.append(alice2);
    const turn: TriggeredTurn = {
      entries: [alice2],
      speaker_roster_id: 'spk_alice',
      speaker_label: 'Alice',
      word_count: 12,
      media_ts_start: 300,
      media_ts_end: 305,
      reason: 'turn_changed',
    };
    const client = new FakeLlmClient([{ type: 'success', data: { findings: [detectorFindingRaw()] } }]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect });

    const results = await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(results, []);
    assert.equal(client.callCount, 1, 'steelman and receipts never ran');
    assert.match(defects[0]!.detail, /quoted_not_in_turn/);
  });

  test('the finding is credited to the speaker of the QUOTED line, not to the turn label', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    // A mislabelled turn (e.g. merged turns): the label says Alice, the quoted line is Bob's.
    const mislabelled: TriggeredTurn = { ...turn, speaker_roster_id: 'spk_alice', speaker_label: 'Alice' };
    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [detectorFindingRaw()] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' } },
      { type: 'success', data: { spans_support_claim: true, reasoning: '' } },
    ]);
    const pipeline = createRhetoricLensPipeline(client, spanVerifier);

    const [finding] = await pipeline.evaluateTurn(mislabelled, memory);

    assert.equal(finding!.speaker_roster_id, 'spk_bob');
  });

  test('a technique is never attributed to the moderator or to an unbound voice', async () => {
    for (const quotedSpeaker of ['spk_moderator', null]) {
      const memory = createTranscriptMemory();
      memory.append(entry({ event_id: 'evt_r1', media_ts: 100, speaker_roster_id: 'spk_alice', speaker_label: 'Alice', text: 'I would support restrictions above a threshold, but not a ban.' }));
      const quoted = entry({ event_id: 'evt_q1', media_ts: 200, speaker_roster_id: quotedSpeaker, speaker_label: 'Someone', text: 'So you want to ban it outright — unbelievable.' });
      memory.append(quoted);
      const turn: TriggeredTurn = { entries: [quoted], speaker_roster_id: quotedSpeaker, speaker_label: 'Someone', word_count: 20, media_ts_start: 200, media_ts_end: 205, reason: 'turn_changed' };
      const client = new FakeLlmClient([{ type: 'success', data: { findings: [detectorFindingRaw()] } }]);
      const { onDefect, defects } = defectCollector();
      const pipeline = createRhetoricLensPipeline(client, spanVerifier, {
        onDefect,
        isEligibleSpeaker: (id) => id !== 'spk_moderator',
      });

      const results = await pipeline.evaluateTurn(turn, memory);

      assert.deepEqual(results, [], `speaker ${String(quotedSpeaker)}`);
      assert.equal(client.callCount, 1, 'no lens call is spent on a finding nobody can be credited with');
      assert.match(defects[0]!.detail, /quoted_speaker_ineligible/);
    }
  });
});

// ── Fifth run: a receipts call missed a cache that an earlier call wrote ─────
//
// 2026-10-13: "[rhetoric:cache_miss] receipts lens call had cache_read_input_tokens=0 with a
// ~1545-token cacheable prefix that an earlier call wrote". Reading the code found two things to
// fix and one thing it cannot rule out: the transcript was rendered again for every lens call (from
// the live store, seconds apart), and the diagnostic said nothing about WHY. These pin the fixes.

class SideEffectClient extends FakeLlmClient {
  onCall: ((n: number) => void) | undefined;
  override async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    const result = await super.structuredComplete<T>(options);
    this.onCall?.(this.callCount);
    return result;
  }
}

const fullUsage = (u: Partial<LlmUsage>): Partial<LlmUsage> => ({ input_tokens: 320, output_tokens: 40, ...u });

describe('one turn renders the transcript once', () => {
  test('lines that arrive while the detector is in flight do not change the prefix the other two lenses send', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new SideEffectClient([
      { type: 'success', data: { findings: [detectorFindingRaw()] }, usage: usage(0) },
      steelmanOk(9000),
      receiptsOk(9000),
    ]);
    client.onCall = (n) => {
      if (n !== 1) return;
      // Sixty more lines land during the detector call: enough to seal another part.
      for (let i = 0; i < 60; i++) {
        memory.append(entry({ event_id: `evt_late${i}`, media_ts: 300 + i, text: `Late remark number ${i} about the budget, the schedule, and the order of business.` }));
      }
    };
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);

    const withoutInstructions = (i: number) => (client.calls[i]!.system ?? []).slice(0, -1);
    assert.equal(client.callCount, 3);
    assert.deepEqual(withoutInstructions(1), withoutInstructions(0), "steelman sends the detector's transcript blocks, byte for byte");
    assert.deepEqual(withoutInstructions(2), withoutInstructions(0), 'so does receipts');
  });
});

describe('the cache-miss defect says what it measured and where to look', () => {
  test('an expected read that did not happen names the writer, the measured tokens, and that the prefix matched', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [detectorFindingRaw()] }, usage: fullUsage({ cache_creation_input_tokens: 9100, cache_read_input_tokens: 0 }) },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' }, usage: fullUsage({ cache_read_input_tokens: 9100 }) },
      { type: 'success', data: { spans_support_claim: true, reasoning: '' }, usage: fullUsage({ input_tokens: 9400, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }) },
    ]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);

    const misses = defects.filter((d) => d.kind === 'cache_miss');
    assert.equal(misses.length, 1);
    const detail = misses[0]!.detail;
    assert.match(detail, /receipts lens call had cache_read_input_tokens=0/);
    assert.match(detail, /input_tokens=9400, cache_creation_input_tokens=0, cache_read_input_tokens=0/);
    assert.match(detail, /the detector call wrote 0s ago \(it reported cache_creation_input_tokens=9100\)/);
    assert.match(detail, /byte-identical to that call's \(fingerprint [0-9a-f]{16}\)/);
    assert.match(detail, /same model, effort and output schema/);
  });

  test('a writer that reports writing nothing is called out as such, and no later call is blamed for not reading', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([
      { type: 'success', data: { findings: [detectorFindingRaw()] }, usage: fullUsage({ input_tokens: 9000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }) },
      { type: "success", data: { refuted: false, charitable_reading: "", reasoning: "" }, usage: fullUsage({ cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }) },
      { type: "success", data: { spans_support_claim: true, reasoning: "" }, usage: fullUsage({ cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }) },
    ]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);

    const misses = defects.filter((d) => d.kind === 'cache_miss');
    assert.equal(misses.length, 1, 'one defect, on the call that wrote nothing');
    assert.match(misses[0]!.detail, /detector lens call wrote no cache/);
    assert.match(misses[0]!.detail, /chars\/4 and can be wrong/);
    assert.match(misses[0]!.detail, /1024-token Sonnet 5 minimum/);
  });

  test('a line of an already-sent part rewritten in place, with no revision bump, is named by part number', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([detect(0), steelmanOk(9000), receiptsOk(9000), detect(0)]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);
    (memory.entries[3] as TranscriptEntry).text = 'A remark that was edited after it was sent.';
    await pipeline.evaluateTurn(turn, memory);

    const misses = defects.filter((d) => d.kind === 'cache_miss');
    assert.equal(misses.length, 1);
    assert.match(misses[0]!.detail, /differs from the .* call's at part 1 of \d+, with no speaker rebinding in between/);
  });

  test('growth of the transcript between turns is not a rewrite', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const client = new FakeLlmClient([detect(0), steelmanOk(9000), receiptsOk(9000), detect(9000), steelmanOk(9000), receiptsOk(9000)]);
    const { onDefect, defects } = defectCollector();
    const pipeline = createRhetoricLensPipeline(client, spanVerifier, { onDefect, nowMs: () => 0 });

    await pipeline.evaluateTurn(turn, memory);
    for (let i = 0; i < 60; i++) {
      memory.append(entry({ event_id: `evt_more${i}`, media_ts: 400 + i, text: `More remark number ${i} about the budget, the schedule, and the order of business.` }));
    }
    await pipeline.evaluateTurn(turn, memory);

    assert.deepEqual(defects.filter((d) => d.kind === 'cache_miss'), []);
  });
});

// ── The shared cache prefix, pinned on the wire ──────────────────────────────
//
// Structured outputs add a system prompt describing the format, and changing
// `output_config.format` invalidates the prompt cache (platform docs, structured outputs →
// "Prompt modification and token costs"). With one schema per lens the three lenses could
// never read each other's cache: steelman and receipts paid the write rate on the whole
// transcript every time a candidate reached them. These tests capture the exact request
// bodies the real client sends (scripted transport, no network, no key) and require that
// everything the API renders up to the last cache marker is byte-identical across lenses —
// so a per-lens model, effort, thinking, schema, tool or system difference ahead of the
// transcript fails here instead of silently on the bill.

interface WireBody {
  model: string;
  max_tokens: number;
  messages: unknown[];
  system?: Array<{ type: string; text: string; cache_control?: unknown }>;
  [key: string]: unknown;
}

function scriptedTransport(answer: (body: WireBody) => unknown): { fetch: typeof fetch; bodies: WireBody[] } {
  const bodies: WireBody[] = [];
  const fn: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as WireBody;
    bodies.push(body);
    const message = {
      id: `msg_${bodies.length}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'text', text: JSON.stringify(answer(body)) }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: fn, bodies };
}

const wireLens = (body: WireBody): string =>
  /^You are the (\w+) lens/.exec(body.system?.at(-1)?.text ?? '')?.[1]?.toLowerCase() ?? '?';

function lensAnswer(body: WireBody): unknown {
  switch (wireLens(body)) {
    case 'detector':
      return { findings: [detectorFindingRaw()] };
    case 'steelman':
      return { refuted: false, charitable_reading: 'none', reasoning: 'none holds' };
    default:
      return { spans_support_claim: true, reasoning: 'they differ' };
  }
}

/** Index of the last system block carrying a cache marker, or -1. */
function lastMarker(body: WireBody): number {
  return (body.system ?? []).findLastIndex((b) => b.cache_control !== undefined);
}

/**
 * Every byte the API renders up to and including the last cache marker: all top-level fields
 * except the two that are not part of the prompt (`messages`, which come after `system`, and
 * `max_tokens`), with `system` cut at the marker. The markers themselves are left out: where a
 * marker sits decides where an entry is written, not what the prefix's bytes are (the caching
 * docs: a marker that moves between requests is not an invalidator).
 */
function cachedPrefix(body: WireBody, throughBlock = lastMarker(body)): string {
  const { messages: _messages, max_tokens: _maxTokens, system, ...rest } = body;
  const blocks = (system ?? []).slice(0, throughBlock + 1).map(({ cache_control: _marker, ...block }) => block);
  return JSON.stringify({ ...rest, system: blocks });
}

/** The platform walks back at most 20 blocks from a marker looking for an earlier entry. */
const CACHE_LOOKBACK_BLOCKS = 20;

describe('the cached prefix is shared by all three lenses, byte for byte, on the wire', () => {
  test('detector, steelman and receipts send identical bytes through the last cache marker', async () => {
    const { memory, turn } = longMemoryAndTurn();
    const wire = scriptedTransport(lensAnswer);
    const llm = new AnthropicLlmClient({ apiKey: 'test-no-network', fetch: wire.fetch, maxRetries: 0 });

    const findings = await createRhetoricLensPipeline(llm, spanVerifier).evaluateTurn(turn, memory);

    assert.equal(findings.length, 1, 'the candidate went through all three lenses');
    assert.deepEqual(wire.bodies.map(wireLens), ['detector', 'steelman', 'receipts']);
    const [detector, steelman, receipts] = wire.bodies as [WireBody, WireBody, WireBody];

    const marker = lastMarker(detector);
    assert.ok(marker > 0, 'the transcript is long enough that a cache marker is placed');
    assert.equal(lastMarker(steelman), marker);
    assert.equal(lastMarker(receipts), marker);
    assert.equal(cachedPrefix(steelman), cachedPrefix(detector), 'steelman can read the cache the detector wrote');
    assert.equal(cachedPrefix(receipts), cachedPrefix(detector), 'receipts can read the cache the detector wrote');

    // What rendered ahead of the transcript, spelled out: one schema, one effort, no per-lens thinking.
    const config = (b: WireBody) => JSON.stringify([b.model, b.output_config, b.thinking, b.tools, b.tool_choice]);
    assert.equal(config(steelman), config(detector));
    assert.equal(config(receipts), config(detector));

    // The lenses differ only after the marker: the instructions block, then the task.
    for (const body of wire.bodies) {
      const instructions = body.system!.findIndex((b) => /^You are the \w+ lens/.test(b.text));
      assert.ok(instructions > marker, `${wireLens(body)} instructions come after the cache marker`);
    }
  });

  test("a lens's own next call re-sends the prefix its last call marked, so it reads it", async () => {
    const { memory, turn } = longMemoryAndTurn();
    const wire = scriptedTransport((body) => (wireLens(body) === 'detector' ? { findings: [] } : lensAnswer(body)));
    const llm = new AnthropicLlmClient({ apiKey: 'test-no-network', fetch: wire.fetch, maxRetries: 0 });
    const pipeline = createRhetoricLensPipeline(llm, spanVerifier);

    await pipeline.evaluateTurn(turn, memory);
    for (let i = 0; i < 60; i++) {
      memory.append(entry({ event_id: `evt_next${i}`, media_ts: 500 + i, text: `Next remark number ${i} about the budget, the schedule, and the order of business.` }));
    }
    await pipeline.evaluateTurn(turn, memory);

    const [first, second] = wire.bodies as [WireBody, WireBody];
    assert.ok(lastMarker(second) > lastMarker(first), 'the transcript grew past another sealed part');
    assert.equal(cachedPrefix(second, lastMarker(first)), cachedPrefix(first), "the second call starts with the first call's cached prefix");
    assert.ok(lastMarker(second) - lastMarker(first) < CACHE_LOOKBACK_BLOCKS, "and its marker is near enough to find the first call's entry");
  });

  test('every lens names the one schema', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([detect(0), steelmanOk(0), receiptsOk(0)]);

    await createRhetoricLensPipeline(client, spanVerifier).evaluateTurn(turn, memory);

    assert.deepEqual(client.calls.map((c) => c.outputSchema.name), Array(3).fill(LENS_OUTPUT_SCHEMA_NAME));
    assert.equal(new Set(client.calls.map((c) => JSON.stringify(c.outputSchema.schema))).size, 1);
  });
});

// ── The shared schema no longer forces each lens's fields: code does ─────────

describe('a lens that answers with the wrong fields is a failed call, never a vote', () => {
  test('a detector answer without findings is a schema_violation and nothing else runs', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([{ type: 'success', data: { refuted: true, charitable_reading: '', reasoning: '' } }]);
    const { onDefect, defects } = defectCollector();

    const results = await createRhetoricLensPipeline(client, spanVerifier, { onDefect }).evaluateTurn(turn, memory);

    assert.deepEqual(results, []);
    assert.equal(client.callCount, 1);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'schema_violation');
    assert.match(defects[0]!.detail, /no findings array/);
  });

  test('a steelman that twice answers with the receipts fields fails closed', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([
      detect(0),
      { type: 'success', data: { spans_support_claim: true, reasoning: 'wrong lens' } }, // steelman, attempt 1
      receiptsOk(0),
      { type: 'success', data: { findings: [] } }, // steelman, retry
    ]);
    const { onDefect, defects } = defectCollector();

    const results = await createRhetoricLensPipeline(client, spanVerifier, { onDefect }).evaluateTurn(turn, memory);

    assert.deepEqual(results, []);
    assert.deepEqual(callNames(client), ['detector', 'steelman', 'receipts', 'steelman']);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'lens_error');
    assert.match(defects[0]!.detail, /steelman lens errored twice/);
  });

  test('a receipts answer missing its fields is retried, and the retry counts', async () => {
    const { memory, turn } = buildMemoryAndTurn();
    const client = new FakeLlmClient([
      detect(0),
      steelmanOk(0),
      { type: 'success', data: { reasoning: 'forgot the verdict' } }, // receipts, attempt 1
      receiptsOk(0), // receipts, retry
    ]);

    const results = await createRhetoricLensPipeline(client, spanVerifier).evaluateTurn(turn, memory);

    assert.equal(results.length, 1);
    assert.deepEqual(callNames(client), ['detector', 'steelman', 'receipts', 'receipts']);
  });
});
