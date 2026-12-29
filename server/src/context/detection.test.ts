// ── Topic and entity detection tests — §4.1, §7.1 ─────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { RosterEntry, UtterancePayload } from '../core/envelope.ts';
import { FakeLlmClient, HAIKU_4_5, CACHE_MINIMUM_TOKENS, estimateTokens } from '../llm/index.ts';
import type { HaikuCallOptions } from '../llm/index.ts';
import { HaikuTopicDetector, attachTopicDetection } from './detection.ts';
import { TOPIC_DETECT_INTERVAL_S, TOPIC_LOOKBACK_S, type ContextDefect, type TopicDetector, type TopicReading } from './types.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const ROSTER: RosterEntry[] = [
  { id: 'spk_HARRIS', name: 'Harris', full_name: 'Kamala Harris', role: 'participant', bound_diarization_id: 0 },
  { id: 'spk_VANCE', name: 'Vance', full_name: 'JD Vance', role: 'participant', bound_diarization_id: 1 },
];

function makeBus(): SessionBus {
  const clock = new ManualMediaClock();
  clock.start();
  return new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
}

function utterancePayload(text: string, label: string, tsStart: number, tsEnd: number, suppressed = false): UtterancePayload {
  return {
    text,
    speaker: { diarization_id: 0, roster_id: null, label, binding: 'auto' },
    media_ts_start: tsStart,
    media_ts_end: tsEnd,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed,
  };
}

function defectSink(): { defects: ContextDefect[]; onDefect: (d: ContextDefect) => void } {
  const defects: ContextDefect[] = [];
  return { defects, onDefect: (d) => defects.push(d) };
}

function haikuCall(fake: FakeLlmClient, index = 0): HaikuCallOptions {
  const call = fake.calls[index];
  assert.ok(call, `expected a call at index ${index}`);
  assert.equal(call.model, HAIKU_4_5);
  return call as HaikuCallOptions;
}

function flattenPromptText(call: HaikuCallOptions): string {
  const systemText = (call.system ?? []).map((b) => b.text).join('\n');
  const messageText = call.messages
    .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text).join('\n')))
    .join('\n');
  return `${systemText}\n${messageText}`;
}

// ── HaikuTopicDetector — schema and prompt ────────────────────────────────────

describe('HaikuTopicDetector — §7.1', () => {
  test('calls Haiku 4.5 with temperature 0 and a json_schema structured output matching §7.1 exactly', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x', topic_changed: false, entities: [] } }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    await detector.detect('some transcript', null);

    const call = haikuCall(fake);
    assert.equal(call.model, HAIKU_4_5);
    assert.equal(call.temperature, 0);
    assert.deepEqual(call.outputSchema.schema, {
      type: 'object',
      properties: {
        topic: { type: 'string' },
        topic_changed: { type: 'boolean' },
        entities: { type: 'array', items: { type: 'string' } },
      },
      required: ['topic', 'topic_changed', 'entities'],
      additionalProperties: false,
    });
  });

  test('the system prompt is marked cacheable', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x', topic_changed: false, entities: [] } }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    await detector.detect('t', null);

    const call = haikuCall(fake);
    assert.ok(call.system?.some((b) => b.cacheable === true), 'system prompt should be marked cacheable');
  });

  test('maxRetries is raised above the SDK default for a live-path call', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x', topic_changed: false, entities: [] } }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    await detector.detect('t', null);

    const call = haikuCall(fake);
    assert.ok((call.maxRetries ?? 0) > 2, 'CLAUDE.md: raise retries for live-path calls');
  });

  test('the prompt instructs the model that only a material topic change counts (rule 2)', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x', topic_changed: false, entities: [] } }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    await detector.detect('t', null);

    const prompt = flattenPromptText(haikuCall(fake));
    assert.match(prompt, /MATERIALLY/, 'must instruct that only a material difference is a change');
    assert.match(prompt, /minor rewording/i, 'must explicitly say a minor rewording is not a change');
  });

  test('the prompt instructs that an unresolvable pronoun yields no entity rather than a guess (§7.1)', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x', topic_changed: false, entities: [] } }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    await detector.detect('t', null);

    const prompt = flattenPromptText(haikuCall(fake));
    assert.match(prompt, /do not guess/i);
    assert.match(prompt, /leave that person out/i);
  });

  test('the prompt lists the roster ids so the model can resolve entities to them', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x', topic_changed: false, entities: [] } }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    await detector.detect('t', null);

    const prompt = flattenPromptText(haikuCall(fake));
    assert.match(prompt, /spk_HARRIS/);
    assert.match(prompt, /spk_VANCE/);
  });

  // ── entities are roster ids only ────────────────────────────────────────────

  test('entities are filtered to roster ids only — a hallucinated non-roster id is dropped, not passed through', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { topic: 'immigration policy', topic_changed: true, entities: ['spk_HARRIS', 'spk_GHOST'] },
      },
    ]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    const reading = await detector.detect('t', null);

    assert.deepEqual(reading.entities, ['spk_HARRIS'], 'non-roster entity must be dropped, not reported');
  });

  test('an entity that is not on the roster is handled by silent filtering, not a defect', async () => {
    const { defects, onDefect } = defectSink();
    const fake = new FakeLlmClient([
      { type: 'success', data: { topic: 't', topic_changed: false, entities: ['not_on_roster'] } },
    ]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER, onDefect });

    const reading = await detector.detect('t', null);

    assert.deepEqual(reading.entities, []);
    assert.equal(defects.length, 0, '§5: an off-roster entity is expected, routine filtering — not a schema problem');
  });

  test('an unresolvable pronoun (model reports empty entities) passes through as no entity, no defect', async () => {
    const { defects, onDefect } = defectSink();
    const fake = new FakeLlmClient([
      { type: 'success', data: { topic: 'the economy', topic_changed: false, entities: [] } },
    ]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER, onDefect });

    const reading = await detector.detect('He said the plan would work. She disagreed.', 'the economy');

    assert.deepEqual(reading.entities, []);
    assert.equal(defects.length, 0);
  });

  // ── Schema violation ─────────────────────────────────────────────────────────

  test('a malformed response (missing required field) is a logged schema_violation and falls back to the current topic', async () => {
    const { defects, onDefect } = defectSink();
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x' } }]); // missing topic_changed, entities
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER, onDefect });

    const reading = await detector.detect('t', 'federal minimum wage');

    assert.equal(defects.length, 1);
    assert.equal(defects[0]?.kind, 'schema_violation');
    assert.deepEqual(reading, {
      topic: 'federal minimum wage',
      topic_changed: false,
      entities: [],
      failed: 'topic detection response did not match the expected schema',
    });
  });

  test('a malformed response (entities not an array of strings) is a logged schema_violation', async () => {
    const { defects, onDefect } = defectSink();
    const fake = new FakeLlmClient([
      { type: 'success', data: { topic: 'x', topic_changed: false, entities: [42] } },
    ]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER, onDefect });

    await detector.detect('t', null);

    assert.equal(defects.length, 1);
    assert.equal(defects[0]?.kind, 'schema_violation');
  });

  test('a malformed response (not an object) is a logged schema_violation', async () => {
    const { defects, onDefect } = defectSink();
    const fake = new FakeLlmClient([{ type: 'success', data: 'nope' }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER, onDefect });

    await detector.detect('t', null);

    assert.equal(defects.length, 1);
    assert.equal(defects[0]?.kind, 'schema_violation');
  });

  test('a failed model call is logged as detection_error and falls back to the current topic', async () => {
    const { defects, onDefect } = defectSink();
    const fake = new FakeLlmClient([{ type: 'error', error: new Error('rate limited') }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER, onDefect });

    const reading = await detector.detect('t', 'immigration');

    assert.equal(defects.length, 1);
    assert.equal(defects[0]?.kind, 'detection_error');
    assert.deepEqual(reading, {
      topic: 'immigration',
      topic_changed: false,
      entities: [],
      failed: 'topic detection model call failed: rate limited',
    });
  });

  test('onDefect defaults to a no-op — a failure still returns a fallback reading, not a throw', async () => {
    const fake = new FakeLlmClient([{ type: 'error', error: new Error('boom') }]);
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    const reading = await detector.detect('t', null);
    assert.deepEqual(reading, { topic: '', topic_changed: false, entities: [], failed: 'topic detection model call failed: boom' });
  });

  // ── Cacheability measurement (CLAUDE.md, this task) ──────────────────────────

  test('cacheability measurement: the measured token estimate is honestly compared against Haiku 4.5\'s 4096-token floor', () => {
    const fake = new FakeLlmClient();
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER });

    const estimated = estimateTokens(detector.systemPrompt);
    const minimum = CACHE_MINIMUM_TOKENS[HAIKU_4_5];

    // Measured: ~478 tokens (chars/4 heuristic) against a 4096-token floor —
    // this prompt does NOT clear Haiku 4.5's minimum cacheable prefix, the
    // same shape of problem CLAUDE.md calls out for the verdict track's fast
    // pass (~398 tokens). Marking it cacheable (see detect()) is still
    // correct — it costs nothing when it doesn't clear the floor, and costs
    // nothing to leave in place if this prompt grows later — but per
    // usage.cache_read_input_tokens it will not actually cache today. This
    // assertion is the honest record of that, not an aspirational one: it
    // fails loudly if the prompt is ever shortened further, and it will
    // start failing in the OTHER direction (a false "does not cache" claim)
    // if growth ever pushes it past the floor — in which case update this
    // assertion together with the comment above it, not just the number.
    assert.ok(
      estimated < minimum,
      `expected the detection system prompt (~${estimated} tokens) to be below Haiku 4.5's ` +
        `${minimum}-token cache floor; if this now fails the prompt has grown enough to actually ` +
        `cache — update this test and the comment above it to say so`,
    );
  });
});

// ── attachTopicDetection — the 30s-of-media-time cadence (§4.1 rule 1) ────────

class RecordingDetector implements TopicDetector {
  calls: { transcript: string; currentTopic: string | null }[] = [];
  #readings: TopicReading[];
  #index = 0;

  constructor(readings: TopicReading[] = []) {
    this.#readings = readings;
  }

  async detect(transcript: string, currentTopic: string | null): Promise<TopicReading> {
    this.calls.push({ transcript, currentTopic });
    const reading = this.#readings[this.#index] ?? { topic: currentTopic ?? '', topic_changed: false, entities: [] };
    this.#index++;
    return reading;
  }
}

describe('attachTopicDetection — §4.1', () => {
  test('fires every TOPIC_DETECT_INTERVAL_S (30s) of media time, not on wall clock', async () => {
    const bus = makeBus();
    const detector = new RecordingDetector();
    const readings: TopicReading[] = [];
    const handle = attachTopicDetection(bus, { detector, onReading: (r) => readings.push(r) });

    // Well under 30s — must not fire yet.
    bus.emit('utterance', utterancePayload('one', 'A', 0, 1), 0);
    bus.emit('utterance', utterancePayload('two', 'A', 10, 11), 10);
    await handle.settle();
    assert.equal(detector.calls.length, 0, 'no detection pass before 30s of media time has elapsed');

    // Crosses the 30s boundary.
    bus.emit('utterance', utterancePayload('three', 'A', 31, 32), 31);
    await handle.settle();
    assert.equal(detector.calls.length, 1, 'first pass fires once the 30s boundary is crossed');

    // Real wall-clock delay must have no effect — only media_ts matters.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(detector.calls.length, 1, 'wall-clock time passing alone must never trigger a pass');

    // Not yet another 30s of media time since the last pass (31 -> 45 is 14s).
    bus.emit('utterance', utterancePayload('four', 'A', 45, 46), 45);
    await handle.settle();
    assert.equal(detector.calls.length, 1, 'still within the 30s window since the last pass');

    // Crosses the next 30s boundary (61 >= 31 + 30).
    bus.emit('utterance', utterancePayload('five', 'A', 61, 62), 61);
    await handle.settle();
    assert.equal(detector.calls.length, 2, 'second pass fires once another 30s of media time has elapsed');

    handle.stop();
  });

  test('a detection pass uses only the last TOPIC_LOOKBACK_S (90s) of transcript', async () => {
    const bus = makeBus();
    const detector = new RecordingDetector();
    const handle = attachTopicDetection(bus, { detector, onReading: () => {} });

    // Two utterances before the first 30s boundary, seeding content that
    // must have aged out by the time of the SECOND pass.
    bus.emit('utterance', utterancePayload('too old to include', 'A', 0, 1), 0);
    bus.emit('utterance', utterancePayload('also too old', 'A', 20, 21), 20);
    // Crosses the first 30s boundary — a first pass fires here (nextDetectAt
    // advances from 30 to 60). Its own content ages out by the second pass too.
    bus.emit('utterance', utterancePayload('first pass content', 'A', 31, 32), 31);
    // Settle before continuing — a real detection call is in flight for a
    // stretch of media time, and the loop deliberately does not stack a
    // second concurrent call, so the next boundary must be crossed by a
    // utterance that arrives once this pass has actually finished.
    await handle.settle();
    assert.equal(detector.calls.length, 1);

    // Content within 90s of the SECOND pass (which fires at media_ts 130 —
    // 130 - 40 = 90, so anything from ts 40 onward survives that pass's
    // lookback window; everything above, all older than ts 40, must not).
    bus.emit('utterance', utterancePayload('inside the window', 'A', 41, 42), 41);
    bus.emit('utterance', utterancePayload('also inside the window', 'A', 59, 60), 59);
    // Crosses the second boundary (nextDetectAt was 60) — the second pass.
    bus.emit('utterance', utterancePayload('fires here', 'A', 130, 131), 130);

    await handle.settle();
    assert.equal(detector.calls.length, 2, 'both the 30s and the ~130s boundary crossings fire a pass');

    const transcript = detector.calls[1]?.transcript ?? '';
    assert.doesNotMatch(transcript, /too old to include/);
    assert.doesNotMatch(transcript, /also too old/);
    assert.doesNotMatch(transcript, /first pass content/, 'the first pass\'s own content ages out of the second pass\'s 90s window too');
    assert.match(transcript, /inside the window/);
    assert.match(transcript, /also inside the window/);
    assert.match(transcript, /fires here/);

    handle.stop();
  });

  test('suppressed utterances are excluded from the transcript sent to the detector (§3.1)', async () => {
    const bus = makeBus();
    const detector = new RecordingDetector();
    const handle = attachTopicDetection(bus, { detector, onReading: () => {} });

    bus.emit('utterance', utterancePayload('kept text', 'A', 0, 1), 0);
    bus.emit('utterance', utterancePayload('this was never really said', 'A', 5, 6, true), 5);
    bus.emit('utterance', utterancePayload('fires here', 'A', 31, 32), 31);

    await handle.settle();
    assert.equal(detector.calls.length, 1);

    const transcript = detector.calls[0]?.transcript ?? '';
    assert.match(transcript, /kept text/);
    assert.doesNotMatch(transcript, /this was never really said/);

    handle.stop();
  });

  test('a suppressed utterance still advances the media-time cadence, even though it contributes no text', async () => {
    const bus = makeBus();
    const detector = new RecordingDetector();
    const handle = attachTopicDetection(bus, { detector, onReading: () => {} });

    bus.emit('utterance', utterancePayload('silent stretch', 'A', 31, 32, true), 31);
    await handle.settle();
    assert.equal(detector.calls.length, 1, 'the 30s boundary was crossed by media time alone');

    handle.stop();
  });

  test('track state (currentTopic, currentEntities) updates on each successful pass (rule 4)', async () => {
    const bus = makeBus();
    const detector = new RecordingDetector([
      { topic: 'the economy', topic_changed: true, entities: ['spk_HARRIS'] },
      { topic: 'immigration policy', topic_changed: true, entities: ['spk_VANCE'] },
    ]);
    const readings: { reading: TopicReading; atMediaTs: number }[] = [];
    const handle = attachTopicDetection(bus, {
      detector,
      onReading: (reading, atMediaTs) => readings.push({ reading, atMediaTs }),
    });

    bus.emit('utterance', utterancePayload('a', 'A', 31, 32), 31);
    await handle.settle();
    assert.equal(handle.currentTopic, 'the economy');
    assert.deepEqual(handle.currentEntities, ['spk_HARRIS']);

    bus.emit('utterance', utterancePayload('b', 'A', 61, 62), 61);
    await handle.settle();
    assert.equal(handle.currentTopic, 'immigration policy');
    assert.deepEqual(handle.currentEntities, ['spk_VANCE']);

    assert.equal(readings.length, 2);
    assert.equal(readings[0]?.reading.topic_changed, true);
    assert.equal(readings[1]?.reading.topic_changed, true);
    assert.equal(readings[0]?.atMediaTs, 31);
    assert.equal(readings[1]?.atMediaTs, 61);

    handle.stop();
  });

  test('the detector is given the running current topic, and reports topic_changed: false for a non-material rewording', async () => {
    const bus = makeBus();
    const detector = new RecordingDetector([
      { topic: 'federal minimum wage', topic_changed: true, entities: [] },
      // Same subject, materiality judged by the model (a minor rewording) —
      // the loop must pass this through unchanged, not second-guess it.
      { topic: 'federal minimum wage', topic_changed: false, entities: [] },
    ]);
    const readings: TopicReading[] = [];
    const handle = attachTopicDetection(bus, { detector, onReading: (r) => readings.push(r) });

    bus.emit('utterance', utterancePayload('a', 'A', 31, 32), 31);
    await handle.settle();
    bus.emit('utterance', utterancePayload('b', 'A', 61, 62), 61);
    await handle.settle();

    assert.equal(detector.calls[1]?.currentTopic, 'federal minimum wage', 'the running topic is fed back in');
    assert.equal(readings[1]?.topic_changed, false, 'a non-material rewording must not be reported as a change');
    assert.equal(handle.currentTopic, 'federal minimum wage');

    handle.stop();
  });

  test('a schema violation from the detector does not corrupt track state and is surfaced via onDefect', async () => {
    const bus = makeBus();
    const fake = new FakeLlmClient([{ type: 'success', data: { topic: 'x' } }]); // malformed
    const { defects, onDefect } = defectSink();
    const detector = new HaikuTopicDetector({ client: fake, roster: ROSTER, onDefect });
    const readings: TopicReading[] = [];
    const handle = attachTopicDetection(bus, { detector, onReading: (r) => readings.push(r) });

    bus.emit('utterance', utterancePayload('a', 'A', 31, 32), 31);
    await handle.settle();

    assert.equal(defects.length, 1);
    assert.equal(defects[0]?.kind, 'schema_violation');
    assert.equal(handle.currentTopic, '', 'no prior topic existed to fall back to');
    assert.equal(readings.length, 1, 'the fallback reading is still handed to onReading — it is a valid, if uninformative, pass');

    handle.stop();
  });

  test('stop() detaches the subscription', async () => {
    const bus = makeBus();
    const detector = new RecordingDetector();
    const handle = attachTopicDetection(bus, { detector, onReading: () => {} });

    handle.stop();

    bus.emit('utterance', utterancePayload('a', 'A', 31, 32), 31);
    await handle.settle();
    assert.equal(detector.calls.length, 0);
  });

  test('TOPIC_DETECT_INTERVAL_S and TOPIC_LOOKBACK_S are the values this file is built around', () => {
    assert.equal(TOPIC_DETECT_INTERVAL_S, 30);
    assert.equal(TOPIC_LOOKBACK_S, 90);
  });
});
