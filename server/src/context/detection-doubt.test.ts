// ── Topic detection and doubtful transcript words ──────────────────────────────
//
// A topic or an entity built on a number or a name the ASR was unsure of is not acted on
// (feed/confidence/doubt.ts: only `numeral` and `proper_noun` count; `expected_name` is a
// roster member or keyterm in a doubtful spelling, which is not doubt about WHO is meant).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { LowConfidenceKind, RosterEntry, UtterancePayload } from '../core/envelope.ts';
import { attachTopicDetection } from './detection.ts';
import type { ContextDefect, TopicDetector, TopicReading } from './types.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_HARRIS', name: 'Harris', full_name: 'Kamala Harris', role: 'participant', bound_diarization_id: 0 },
  { id: 'spk_VANCE', name: 'Vance', full_name: 'JD Vance', role: 'participant', bound_diarization_id: 1 },
];

function makeBus(): SessionBus {
  const clock = new ManualMediaClock();
  clock.start();
  return new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
}

function line(text: string, ts: number, doubtfulWord?: string, kind?: LowConfidenceKind): UtterancePayload {
  const start = doubtfulWord === undefined ? -1 : text.indexOf(doubtfulWord);
  if (doubtfulWord !== undefined) assert.ok(start >= 0, 'fixture: the doubtful word is in the text');
  return {
    text,
    speaker: { diarization_id: 0, roster_id: null, label: 'Moderator', binding: 'auto' },
    media_ts_start: ts,
    media_ts_end: ts + 2,
    asr_confidence: 0.95,
    low_confidence_spans:
      doubtfulWord === undefined ? [] : [{ start, end: start + doubtfulWord.length, confidence: 0.4, ...(kind ? { kind } : {}) }],
    suppressed: false,
  };
}

class OneReading implements TopicDetector {
  readonly reading: TopicReading;
  constructor(reading: TopicReading) {
    this.reading = reading;
  }
  async detect(): Promise<TopicReading> {
    return this.reading;
  }
}

/** One detection pass over `first`, then a line past the 30 s boundary to trigger it. */
async function pass(reading: TopicReading, first: UtterancePayload, firstTs = 10) {
  const bus = makeBus();
  const defects: ContextDefect[] = [];
  const readings: TopicReading[] = [];
  const handle = attachTopicDetection(bus, {
    detector: new OneReading(reading),
    roster: ROSTER,
    onReading: (r) => readings.push(r),
    onDefect: (d) => defects.push(d),
  });
  bus.emit('utterance', first, firstTs);
  bus.emit('utterance', line('and then another line, clearly heard', 31), 31);
  await handle.settle();
  const out = { readings, defects, topic: handle.currentTopic, entities: [...handle.currentEntities] };
  handle.stop();
  return out;
}

describe('topic detection and doubtful words', () => {
  test('a topic that rests on a doubtful proper noun is not acted on', async () => {
    const r = await pass(
      { topic: 'Zelensky aid package', topic_changed: true, entities: [] },
      line('We have to talk about Zelensky and the aid package.', 10, 'Zelensky', 'proper_noun'),
    );
    assert.equal(r.readings.length, 0, 'no reading reaches the bubble pass');
    assert.equal(r.topic, null, 'the track keeps the topic it had');
    assert.equal(r.defects.length, 1);
    assert.equal(r.defects[0]!.kind, 'doubtful_input');
    assert.match(r.defects[0]!.detail, /Zelensky/);
  });

  test('a topic that rests on a doubtful numeral is not acted on', async () => {
    const r = await pass(
      { topic: 'the 2019 budget', topic_changed: true, entities: [] },
      line('Back in 2019 we passed the budget.', 10, '2019', 'numeral'),
    );
    assert.equal(r.readings.length, 0);
    assert.equal(r.defects[0]?.kind, 'doubtful_input');
  });

  test('a doubtful word the topic does not use does not hold it back', async () => {
    const r = await pass(
      { topic: 'housing costs', topic_changed: true, entities: [] },
      line('Housing costs, and Zelensky, are what I hear about.', 10, 'Zelensky', 'proper_noun'),
    );
    assert.equal(r.readings.length, 1);
    assert.equal(r.topic, 'housing costs');
    assert.equal(r.defects.length, 0);
  });

  test('an entity whose name rests on a doubtful word is left out; the topic stands', async () => {
    const r = await pass(
      { topic: 'transit funding', topic_changed: true, entities: ['spk_HARRIS', 'spk_VANCE'] },
      line('Vance cut transit funding, so said the candidate.', 10, 'Vance', 'proper_noun'),
    );
    assert.equal(r.readings.length, 1);
    assert.deepEqual(r.readings[0]!.entities, ['spk_HARRIS']);
    assert.deepEqual(r.entities, ['spk_HARRIS']);
    assert.equal(r.defects.length, 1);
    assert.match(r.defects[0]!.detail, /spk_VANCE/);
  });

  test('a roster name the ASR hesitated over (expected_name) is not doubt about who is meant', async () => {
    const r = await pass(
      { topic: 'transit funding', topic_changed: true, entities: ['spk_VANCE'] },
      line('Vance cut transit funding.', 10, 'Vance', 'expected_name'),
    );
    assert.deepEqual(r.readings[0]!.entities, ['spk_VANCE']);
    assert.equal(r.defects.length, 0);
  });

  test('an ordinary doubtful word (no kind) is not doubt either', async () => {
    const r = await pass(
      { topic: 'transit funding', topic_changed: true, entities: [] },
      line('We should talk about transit funding.', 10, 'transit'),
    );
    assert.equal(r.readings.length, 1);
  });

  test('only the lines the model was shown count: a doubtful word aged out of the lookback is ignored', async () => {
    const bus = makeBus();
    const defects: ContextDefect[] = [];
    const readings: TopicReading[] = [];
    const handle = attachTopicDetection(bus, {
      detector: new OneReading({ topic: 'Zelensky aid', topic_changed: true, entities: [] }),
      roster: ROSTER,
      onReading: (r) => readings.push(r),
      onDefect: (d) => defects.push(d),
    });
    bus.emit('utterance', line('We have to talk about Zelensky.', 0, 'Zelensky', 'proper_noun'), 0);
    // 200 s later that line is outside TOPIC_LOOKBACK_S when the pass fires.
    bus.emit('utterance', line('Zelensky aid is the topic now, said clearly.', 200), 200);
    await handle.settle();
    assert.equal(readings.length, 1, 'acted on');
    assert.equal(defects.length, 0);
    handle.stop();
  });

  test('without a roster an entity is never held back, but a topic still is', async () => {
    const bus = makeBus();
    const readings: TopicReading[] = [];
    const handle = attachTopicDetection(bus, {
      detector: new OneReading({ topic: 'transit funding', topic_changed: true, entities: ['spk_VANCE'] }),
      onReading: (r) => readings.push(r),
    });
    bus.emit('utterance', line('Vance cut transit funding.', 10, 'Vance', 'proper_noun'), 10);
    bus.emit('utterance', line('another line, clearly heard', 31), 31);
    await handle.settle();
    assert.deepEqual(readings[0]?.entities, ['spk_VANCE']);
    handle.stop();
  });
});
