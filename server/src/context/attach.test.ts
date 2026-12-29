// ── Context track assembly — on the real bus, with the real policy engine ─────
//
// The balance ledger and the repetition index are fed by `decision` events, and the
// policy engine delivers a decision synchronously, inside the bus.emit() that carried
// the bubble — before emit() has returned the event's id. The unit tests for the ledger
// and the index pass on their own and prove nothing about whether the wiring ever calls
// them, so these run the whole chain: real SessionBus, real createPolicyEngine, only the
// model and the retriever are scripted.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, SourceRef, UtterancePayload } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Retriever, RetrievalQuery, RetrievalResult } from '../verdict/types.ts';
import { attachContextTrack } from './attach.ts';
import type { ContextDefect } from './types.ts';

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

/** Hands out one scripted batch of sources per call. */
class ScriptedRetriever implements Retriever {
  readonly name = 'scripted';
  readonly queries: RetrievalQuery[] = [];
  #index = 0;
  readonly batches: SourceRef[][];
  constructor(batches: SourceRef[][]) {
    this.batches = batches;
  }
  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    this.queries.push(query);
    const sources = this.batches[Math.min(this.#index++, this.batches.length - 1)] ?? [];
    return { sources, empty: sources.length === 0 };
  }
}

const detection = (topic: string) =>
  ({ type: 'success', data: { topic, topic_changed: true, entities: ['spk_A'] } }) as const;

const selection = (headline: string, detail: string) =>
  ({
    type: 'success',
    data: { emit: true, kind: 'record_context', subject_roster_id: 'spk_A', headline, detail, source_index: 0, relevance: 0.9 },
  }) as const;

function utterance(text: string, ts: number): UtterancePayload {
  return {
    text,
    speaker: { diarization_id: 1, roster_id: 'spk_A', label: 'Alice', binding: 'auto' },
    media_ts_start: ts,
    media_ts_end: ts + 3,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed: false,
  };
}

function harness(script: ConstructorParameters<typeof FakeLlmClient>[0], batches: SourceRef[][]) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: (r) => { throw r.error; } });
  createPolicyEngine(bus); // BEFORE the track, as in main.ts: its subscriber runs first
  const llm = new FakeLlmClient(script);
  const retriever = new ScriptedRetriever(batches);
  const defects: ContextDefect[] = [];
  const bubbles: Envelope<'context.bubble'>[] = [];
  bus.on('context.bubble', (e) => bubbles.push(e));
  const track = attachContextTrack({ bus, llm, retriever, roster: ROSTER, onDefect: (d) => defects.push(d) });

  /** One detection pass: the utterance carries media time past the 30s cadence. */
  async function pass(ts: number): Promise<void> {
    clock.advanceTo(ts);
    bus.emit('utterance', utterance('Alice is talking about the minimum wage bill and what it did.', ts), ts);
    await track.settle();
  }
  return { bus, llm, retriever, defects, bubbles, track, pass };
}

describe('attachContextTrack — the guards are fed by the real decision stream', () => {
  test('a fact that already aired is not aired again (repetition index)', async () => {
    const fact = ['Voted against the 2021 minimum wage increase', 'Roll Call Vote 117th Congress: S.53 agreed to 68-32.'] as const;
    const h = harness(
      [detection('minimum wage'), selection(...fact), detection('minimum wage'), selection(...fact)],
      [[source('Senate roll call on S.53')]],
    );

    await h.pass(31);
    assert.equal(h.bubbles.length, 1, 'the first bubble airs');
    await h.pass(125);

    assert.equal(h.bubbles.length, 1, 'the second pass picked the same fact; the old wiring never noted the first, so it aired twice');

    // And the selector was TOLD about it, which the old wiring also never did.
    const secondSelection = h.llm.calls[3]!;
    const prompt = typeof secondSelection.messages[0]!.content === 'string' ? secondSelection.messages[0]!.content : '';
    assert.ok(prompt.includes('Voted against the 2021 minimum wage increase'), 'listed under FACTS ALREADY AIRED');
    h.track.stop();
  });

  test('the balance ledger counts aired bubbles: a third about the same person is refused while the other has none', async () => {
    const h = harness(
      [
        detection('minimum wage'),
        selection('Voted against the 2021 minimum wage increase', 'S.53 agreed to 68-32 on March 5, 2021.'),
        detection('housing'),
        selection('Sponsored the 2019 housing assistance bill', 'H.R. 1319 was introduced on February 4, 2019.'),
        detection('taxes'),
        // If the guard is dead this one is reached — and aired.
        selection('Voted for the 2017 tax reform act', 'Roll call vote 303 passed 51-48 on December 20, 2017.'),
      ],
      [
        [source('Senate roll call on S.53')],
        [source('House bill H.R. 1319 introduced')],
        [source('Senate roll call vote 303 on tax reform')],
      ],
    );

    await h.pass(31);
    await h.pass(125);
    await h.pass(220);

    assert.equal(h.bubbles.length, 2, 'Alice 2, Bob 0: a third about Alice would make the spread 3, over the limit of 2');
    assert.ok(h.defects.some((d) => d.kind === 'balance_suppressed'));
    assert.equal(h.llm.callCount, 5, 'and it was refused BEFORE spending a retrieval or a selection call');
    h.track.stop();
  });

  test('a bubble the policy engine did not air is not counted against anyone', async () => {
    // Confidence under the suppress threshold: an unrated, undated source, low relevance.
    const weak: SourceRef = { url: 'https://example.com/weak', title: 'Senate floor schedule', publisher: 'Example Wire' };
    const h = harness(
      [
        detection('schedule'),
        {
          type: 'success',
          data: { emit: true, kind: 'topic_context', headline: 'Senate floor schedule', detail: 'Senate floor schedule', source_index: 0, relevance: 0.05 },
        },
        detection('schedule'),
        {
          type: 'success',
          data: { emit: true, kind: 'topic_context', headline: 'Senate floor schedule', detail: 'Senate floor schedule', source_index: 0, relevance: 0.05 },
        },
      ],
      [[weak]],
    );
    await h.pass(31);
    await h.pass(125);

    // Neither aired (both suppressed), so the repeat is NOT blocked — it was never seen on screen.
    assert.equal(h.bubbles.length, 2);
    assert.equal(h.llm.callCount, 4);
    h.track.stop();
  });
});
