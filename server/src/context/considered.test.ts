// ── Context track — every pass leaves a `context.considered` ──────────────────
//
// The sixth real run aired no context bubble and its record could not say why: the
// track's gates held passes silently. These tests run the whole chain (real bus, real
// policy engine, scripted model and retriever) and check that each gate, in the order
// attach.ts applies them, leaves exactly one record of what was read and what held it.
// Names and text are fictional.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type {
  ContextConsideredPayload,
  Envelope,
  LowConfidenceSpan,
  RosterEntry,
  SourceRef,
  UtterancePayload,
} from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Retriever, RetrievalQuery, RetrievalResult } from '../verdict/types.ts';
import { attachContextTrack, describeConsidered } from './attach.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_A', name: 'Alice', full_name: 'Alice Anderson', role: 'participant', bound_diarization_id: 1 },
  { id: 'spk_B', name: 'Bob', full_name: 'Bob Brown', role: 'participant', bound_diarization_id: 2 },
];

function source(title: string): SourceRef {
  return {
    url: `https://example.com/${encodeURIComponent(title)}`,
    title,
    publisher: 'Example Wire',
    published: '2021-03-05',
    bias_rating: 'center',
  };
}

/** Hands out one scripted batch of sources per call; an Error in the script is thrown. */
class ScriptedRetriever implements Retriever {
  readonly name = 'scripted';
  readonly queries: RetrievalQuery[] = [];
  #index = 0;
  readonly batches: (SourceRef[] | Error)[];
  constructor(batches: (SourceRef[] | Error)[]) {
    this.batches = batches;
  }
  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    this.queries.push(query);
    const batch = this.batches[Math.min(this.#index++, this.batches.length - 1)] ?? [];
    if (batch instanceof Error) throw batch;
    return { sources: batch, empty: batch.length === 0 };
  }
}

const detection = (topic: string, entities: string[] = ['spk_A']) =>
  ({ type: 'success', data: { topic, topic_changed: true, entities } }) as const;

const recordSelection = (headline: string, detail: string) =>
  ({
    type: 'success',
    data: { emit: true, kind: 'record_context', subject_roster_id: 'spk_A', headline, detail, source_index: 0, relevance: 0.9 },
  }) as const;

const FACT = ['Voted against the 2021 minimum wage increase', 'Roll Call Vote 117th Congress: S.53 agreed to 68-32.'] as const;

function utterance(text: string, ts: number, spans: LowConfidenceSpan[] = []): UtterancePayload {
  return {
    text,
    speaker: { diarization_id: 1, roster_id: 'spk_A', label: 'Alice', binding: 'auto' },
    media_ts_start: ts,
    media_ts_end: ts + 3,
    asr_confidence: 0.95,
    low_confidence_spans: spans,
    suppressed: false,
  };
}

function harness(script: ConstructorParameters<typeof FakeLlmClient>[0], batches: (SourceRef[] | Error)[]) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: (r) => { throw r.error; } });
  createPolicyEngine(bus);
  const llm = new FakeLlmClient(script);
  const retriever = new ScriptedRetriever(batches);
  const considered: Envelope<'context.considered'>[] = [];
  const bubbles: Envelope<'context.bubble'>[] = [];
  const lines: string[] = [];
  bus.on('context.considered', (e) => considered.push(e));
  bus.on('context.bubble', (e) => bubbles.push(e));
  const track = attachContextTrack({ bus, llm, retriever, roster: ROSTER, log: (l) => lines.push(l) });

  async function pass(ts: number, text = 'Alice is talking about the minimum wage bill and what it did.', spans: LowConfidenceSpan[] = []): Promise<void> {
    clock.advanceTo(ts);
    bus.emit('utterance', utterance(text, ts, spans), ts);
    await track.settle();
  }

  /** A verdict the policy engine aired at `ts` — what the occupancy gate watches. */
  function verdictAired(ts: number): void {
    bus.emit(
      'decision',
      {
        target_id: `evt_V${ts}`,
        track: 'verdict',
        outcome: 'aired',
        confidence: 0.92,
        thresholds: { air: 0.75, suppress: 0.45 },
        auto: true,
        decided_at_media_ts: ts,
      },
      ts,
    );
  }

  const last = (): ContextConsideredPayload => {
    const e = considered.at(-1);
    assert.ok(e, 'a context.considered was recorded');
    return e.payload;
  };
  return { bus, llm, retriever, considered, bubbles, lines, track, pass, verdictAired, last };
}

describe('context.considered — one record per pass, naming the gate that held it', () => {
  test('a bubble that is emitted is recorded as selected, pointing at the bubble', async () => {
    const h = harness([detection('minimum wage'), recordSelection(...FACT)], [[source('Senate roll call on S.53')]]);
    await h.pass(31);

    assert.equal(h.bubbles.length, 1);
    assert.equal(h.considered.length, 1);
    assert.deepEqual(h.last(), {
      topic: 'minimum wage',
      topic_changed: true,
      entities: ['spk_A'],
      outcome: 'selected',
      gate: null,
      detail: '',
      candidates: 1,
      bubble_ref: h.bubbles[0]!.id,
    });
    assert.equal(h.considered[0]!.media_ts, 31, 'stamped at the media time of the detection pass');
    assert.ok(h.considered[0]!.seq > h.bubbles[0]!.seq, 'recorded after the bubble it points at');
    assert.match(h.lines[0]!, /^\[context:selected\] "minimum wage" \(spk_A\) @31\.0s → evt_/);
    h.track.stop();
  });

  test('an empty topic is held as no_topic, before any retrieval', async () => {
    const h = harness([detection('', [])], [[source('unused')]]);
    await h.pass(31);
    assert.equal(h.last().gate, 'no_topic');
    assert.equal(h.last().outcome, 'held');
    assert.equal(h.last().candidates, null);
    assert.equal(h.retriever.queries.length, 0);
    h.track.stop();
  });

  test("the event's own housekeeping is held as event_topic, before any retrieval", async () => {
    const h = harness([detection('opening statements in the Senate debate')], [[source('unused')]]);
    await h.pass(31);
    assert.equal(h.last().gate, 'event_topic');
    assert.equal(h.retriever.queries.length, 0);
    assert.match(h.lines[0]!, /^\[context:held\] event_topic · "opening statements in the Senate debate" \(spk_A\) @31\.0s — /);
    h.track.stop();
  });

  test('a verdict on screen holds the pass as busy, and says when it aired', async () => {
    const h = harness([detection('minimum wage')], [[source('unused')]]);
    h.verdictAired(20);
    await h.pass(31);
    assert.equal(h.last().gate, 'busy');
    assert.match(h.last().detail, /aired at 20\.0s; the screen is quiet 20s after/);
    assert.equal(h.retriever.queries.length, 0);
    h.track.stop();
  });

  test('a pass inside the 90 s after a bubble aired is held as min_interval', async () => {
    const h = harness(
      [detection('minimum wage'), recordSelection(...FACT), detection('housing')],
      [[source('Senate roll call on S.53')]],
    );
    await h.pass(31);
    await h.pass(61);
    assert.equal(h.considered.length, 2);
    assert.equal(h.last().gate, 'min_interval');
    assert.match(h.last().detail, /last bubble aired at 31\.0s; bubbles are 90s apart/);
    h.track.stop();
  });

  test('the balance rule is recorded as balance, with the ledger\'s reason', async () => {
    const h = harness(
      [
        detection('minimum wage'),
        recordSelection('Voted against the 2021 minimum wage increase', 'S.53 agreed to 68-32 on March 5, 2021.'),
        detection('housing'),
        recordSelection('Sponsored the 2019 housing assistance bill', 'H.R. 1319 was introduced on February 4, 2019.'),
        detection('taxes'),
      ],
      [[source('Senate roll call on S.53')], [source('House bill H.R. 1319 introduced')]],
    );
    await h.pass(31);
    await h.pass(125);
    await h.pass(220);
    assert.deepEqual(h.considered.map((e) => e.payload.outcome), ['selected', 'selected', 'held']);
    assert.equal(h.last().gate, 'balance');
    assert.ok(h.last().detail.length > 0);
    h.track.stop();
  });

  test('no sources is no_candidates, and a failed retrieval says it failed', async () => {
    const empty = harness([detection('minimum wage')], [[]]);
    await empty.pass(31);
    assert.equal(empty.last().gate, 'no_candidates');
    assert.equal(empty.last().candidates, 0);
    assert.equal(empty.last().detail, 'retrieval returned no sources');
    empty.track.stop();

    const failed = harness([detection('minimum wage')], [new Error('native-web-search search exceeded its 12000 ms retrieval deadline')]);
    await failed.pass(31);
    assert.equal(failed.last().gate, 'no_candidates');
    assert.match(failed.last().detail, /^retrieval failed: .*12000 ms/);
    failed.track.stop();
  });

  test('the selector choosing silence is declined; a failed selection call is not', async () => {
    const declined = harness(
      [detection('minimum wage'), { type: 'success', data: { emit: false, relevance: 0.2 } }],
      [[source('Senate roll call on S.53')]],
    );
    await declined.pass(31);
    assert.equal(declined.last().gate, 'declined');
    assert.equal(declined.last().candidates, 1);
    declined.track.stop();

    const failed = harness(
      [detection('minimum wage'), { type: 'error', error: new Error('overloaded') }],
      [[source('Senate roll call on S.53')]],
    );
    await failed.pass(31);
    assert.equal(failed.last().gate, 'selection', 'a model failure must not read as the model choosing silence');
    assert.match(failed.last().detail, /^selection_error: overloaded/);
    failed.track.stop();
  });

  test('a selection that breaks a rule is held as selection, naming the rule', async () => {
    const h = harness(
      [
        detection('minimum wage'),
        { type: 'success', data: { emit: true, kind: 'topic_context', headline: 'x', detail: 'y', source_index: 7, relevance: 0.9 } },
      ],
      [[source('Senate roll call on S.53')]],
    );
    await h.pass(31);
    assert.equal(h.last().gate, 'selection');
    assert.match(h.last().detail, /^unsourced_bubble: /);
    h.track.stop();
  });

  test('a fact already aired is held as repeat', async () => {
    const h = harness(
      [detection('minimum wage'), recordSelection(...FACT), detection('minimum wage'), recordSelection(...FACT)],
      [[source('Senate roll call on S.53')]],
    );
    await h.pass(31);
    await h.pass(125);
    assert.equal(h.last().gate, 'repeat');
    h.track.stop();
  });

  test('record context from an undated source is held as confidence', async () => {
    const h = harness(
      [detection('minimum wage'), recordSelection('Voted against the 2021 minimum wage increase', 'S.53 agreed to 68-32 on March 5, 2021.')],
      [[{ url: 'https://example.com/s53', title: 'Senate roll call on S.53', publisher: 'Example Wire', bias_rating: 'center' }]],
    );
    await h.pass(31);
    assert.equal(h.last().gate, 'confidence');
    assert.equal(h.bubbles.length, 0);
    h.track.stop();
  });

  test('a topic resting on a doubtful name is recorded as doubtful_topic', async () => {
    const text = 'Alice brought up the Zorbex plant again tonight.';
    const start = text.indexOf('Zorbex');
    const h = harness([detection('Zorbex plant closure')], [[source('unused')]]);
    await h.pass(31, text, [{ start, end: start + 'Zorbex'.length, confidence: 0.4, kind: 'proper_noun' }]);
    assert.equal(h.considered.length, 1);
    assert.equal(h.last().gate, 'doubtful_topic');
    assert.match(h.last().detail, /"Zorbex"/);
    assert.equal(h.retriever.queries.length, 0);
    h.track.stop();
  });

  test('a failed detection call is marked on the pass it leads to', async () => {
    const h = harness([{ type: 'error', error: new Error('rate limited') }], [[source('unused')]]);
    await h.pass(31);
    assert.equal(h.last().gate, 'no_topic');
    assert.equal(h.last().detection_failed, 'topic detection model call failed: rate limited');
    assert.match(h.lines[0]!, /\[detection failed; topic held over\]/);
    h.track.stop();
  });

  test('describeConsidered is one line', () => {
    const line = describeConsidered(
      { topic: 't', topic_changed: false, entities: [], outcome: 'held', gate: 'busy', detail: 'd', candidates: null, bubble_ref: null },
      12.34,
    );
    assert.equal(line, '[context:held] busy · "t" @12.3s — d');
  });
});

// ── Run six, replayed on its own clock ─────────────────────────────────────────
//
// The media times of every line and every aired verdict in the sixth real run (text
// replaced). Nine detection passes fire. The occupancy gate alone holds four of them,
// whatever the topics were: one 19.9 s after a verdict aired, against a 20 s quiet window.
// The other five reach retrieval whenever their topic is not the event's housekeeping —
// and the run recorded no context search at all, so those five were held earlier, by a
// gate the record did not capture (most likely `event_topic`; see the commit message).
// The next real run records which.

const RUN_SIX_LINES = [
  0.32, 9.0, 13.0, 16.64, 21.61, 25.02, 28.96, 33.53, 36.79, 40.06, 44.13, 49.04, 52.82, 55.6, 60.1, 61.37, 64.5,
  68.55, 72.46, 76.52, 80.24, 84.57, 92.64, 97.04, 98.85, 105.6, 109.92, 115.25, 118.9, 121.36, 122.43, 127.25,
  129.36, 139.32, 143.3, 144.96, 156.74, 158.3, 163.19, 167.86, 171.75, 175.42, 179.05, 180.58, 185.38, 187.5,
  191.79, 196.36, 199.57, 203.3, 207.53, 210.45, 214.41, 219.7, 223.83, 231.61, 236.04, 239.68, 243.73, 247.86,
  249.93, 253.73, 257.18, 260.79, 264.79, 269.35, 272.96, 277.47, 280.36, 282.22, 283.5, 284.76, 288.1, 291.12,
  294.52, 298.53,
];
/** Each aired verdict decision, and the line it landed after (seq order in the record). */
const RUN_SIX_AIRED: { at: number; after: number }[] = [
  { at: 159.586, after: 156.74 },
  { at: 160.05, after: 156.74 },
  { at: 160.664, after: 156.74 },
  { at: 225.772, after: 219.7 },
  { at: 242.439, after: 236.04 },
  { at: 265.065, after: 257.18 },
];

describe('run six, replayed', () => {
  test('nine passes, nine records; four held busy by the verdicts on screen', async () => {
    const passes = 9;
    const h = harness(
      Array.from({ length: passes }, () => detection('household costs', [])),
      [[]],
    );
    for (const ts of RUN_SIX_LINES) {
      h.bus.emit('utterance', utterance('A line about household costs.', ts), ts);
      for (const v of RUN_SIX_AIRED.filter((a) => a.after === ts)) h.verdictAired(v.at);
      // Let a detection that started on this line land before the next line, as ~1 s of
      // Haiku does against ~4 s between lines — except where a decision landed first, above.
      await h.track.settle();
    }

    assert.equal(h.llm.callCount, passes, 'one detection call per 30 s of media time, as the run\'s Haiku count shows');
    assert.deepEqual(
      h.considered.map((e) => [Math.round(e.media_ts * 10) / 10, e.payload.gate]),
      [
        [33.5, 'no_candidates'],
        [60.1, 'no_candidates'],
        [92.6, 'no_candidates'],
        [121.4, 'no_candidates'],
        [156.7, 'busy'],
        [180.6, 'busy'],
        [210.5, 'no_candidates'],
        [243.7, 'busy'],
        [273.0, 'busy'],
      ],
    );
    assert.match(h.considered[5]!.payload.detail, /aired at 160\.7s/, '180.58 - 160.664 = 19.9 s: short of quiet by a tenth');
    h.track.stop();
  });
});
