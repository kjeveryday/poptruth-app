// ── Context track — vetted dossier facts ──────────────────────────────────────
//
// With a dossier loaded, a record-context pass offers the subject's vetted facts for the
// topic AHEAD of the live search results. They are candidates like any other as far as
// the checks go: the model's copy must be supported by the dossier quote (which is the
// candidate's snippet), and balance and repetition still apply. Real bus and policy
// engine; only the model and the live retriever are scripted.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, SourceRef, UtterancePayload } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { loadDossier, type PreppedDossier } from '../prep/dossier.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import type { Retriever, RetrievalQuery, RetrievalResult } from '../verdict/types.ts';
import { attachContextTrack } from './attach.ts';
import { prevettedToCandidateFact } from './selection.ts';
import type { ContextDefect, PrevettedFactSource } from './types.ts';

const EXAMPLE = resolve(fileURLToPath(import.meta.url), '../../../fixtures/prep/dossier.example.json');
const dossier: PreppedDossier = loadDossier(EXAMPLE, { blocklist: loadSourceBlocklist() });

const ROSTER: RosterEntry[] = dossier.roster();
const AVERY = 'spk_AVERY';

const QUOTE = 'Ordinance 23-14 passed 4-1, Commissioners Avery, Doyle, Mbeki and Santos voting yes.';

const live: SourceRef = {
  url: 'https://news.example/transit-levy',
  title: 'Transit levy heads to the ballot',
  publisher: 'Example Wire',
  published: '2023-08-20',
  snippet: 'The county commission voted 4-1 on Tuesday to put a transit sales tax before voters.',
};

class StubRetriever implements Retriever {
  readonly name = 'stub';
  queries: RetrievalQuery[] = [];
  readonly behaviour: 'sources' | 'throws';
  constructor(behaviour: 'sources' | 'throws' = 'sources') {
    this.behaviour = behaviour;
  }
  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    this.queries.push(query);
    if (this.behaviour === 'throws') throw new Error('search is down');
    return { sources: [live], empty: false };
  }
}

const detection = (topic: string, entities: string[] = [AVERY]) =>
  ({ type: 'success', data: { topic, topic_changed: true, entities } }) as const;

/** The model picks candidate `index` and quotes `quote` from it. */
const pick = (index: number, over: { headline?: string; detail?: string; quote?: string } = {}) =>
  ({
    type: 'success',
    data: {
      emit: true,
      kind: 'record_context',
      subject_roster_id: AVERY,
      headline: over.headline ?? 'Voted yes on Ordinance 23-14',
      detail: over.detail ?? 'Ordinance 23-14 passed 4-1 with Avery voting yes.',
      source_index: index,
      evidence_quote: over.quote ?? QUOTE,
      relevance: 0.9,
    },
  }) as const;

function utterance(ts: number): UtterancePayload {
  return {
    text: 'Commissioner Avery is talking about the transit tax levy.',
    speaker: { diarization_id: 1, roster_id: AVERY, label: 'Avery', binding: 'auto' },
    media_ts_start: ts,
    media_ts_end: ts + 3,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed: false,
  };
}

function harness(
  script: ConstructorParameters<typeof FakeLlmClient>[0],
  opts: { dossier?: PrevettedFactSource | null; retriever?: Retriever } = {},
) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_DOSSIER', clock, onSubscriberError: (r) => { throw r.error; } });
  createPolicyEngine(bus);
  const llm = new FakeLlmClient(script);
  const retriever = opts.retriever ?? new StubRetriever();
  const defects: ContextDefect[] = [];
  const bubbles: Envelope<'context.bubble'>[] = [];
  bus.on('context.bubble', (e) => bubbles.push(e));
  const dossierDep = opts.dossier === undefined ? dossier : opts.dossier;
  const track = attachContextTrack({
    bus,
    llm,
    retriever,
    roster: ROSTER,
    ...(dossierDep !== null ? { dossier: dossierDep } : {}),
    onDefect: (d) => defects.push(d),
  });
  async function pass(ts: number): Promise<void> {
    clock.advanceTo(ts);
    bus.emit('utterance', utterance(ts), ts);
    await track.settle();
  }
  return { llm, retriever, defects, bubbles, track, pass };
}

function selectionPrompt(llm: FakeLlmClient, call = 1): string {
  const content = llm.calls[call]!.messages[0]!.content;
  return typeof content === 'string' ? content : '';
}

describe('context track — dossier facts', () => {
  test('vetted facts for the subject and topic are offered first; the bubble is marked prevetted', async () => {
    const h = harness([detection('transit tax levy'), pick(0)]);
    await h.pass(31);

    const prompt = selectionPrompt(h.llm);
    const vettedAt = prompt.indexOf('[0] HEADLINE: Voted for the 2023 Riverbend transit levy');
    const liveAt = prompt.indexOf('Transit levy heads to the ballot');
    assert.ok(vettedAt >= 0, 'candidate 0 is the dossier fact');
    assert.ok(liveAt > vettedAt, 'live results follow');
    assert.match(prompt, /pre-vetted by the producer/);
    assert.ok(prompt.includes(`SNIPPET: ${QUOTE}`), 'the dossier quote is the evidence text the model writes from');

    assert.equal(h.bubbles.length, 1);
    const p = h.bubbles[0]!.payload;
    assert.equal(p.prevetted, true);
    assert.equal(p.subject_roster_id, AVERY);
    assert.equal(p.source.snippet, QUOTE);
    assert.equal(p.source.url, 'https://records.riverbend-county.example/commission/2023-08-15/minutes');
    assert.deepEqual(h.defects, []);
    h.track.stop();
  });

  test('a live-search bubble is not marked prevetted, even with a dossier loaded', async () => {
    const h = harness([
      detection('transit tax levy'),
      pick(1, {
        headline: 'Commission voted 4-1 on a transit tax',
        detail: 'The commission voted 4-1 to put a transit sales tax before voters.',
        quote: 'voted 4-1 on Tuesday to put a transit sales tax before voters',
      }),
    ]);
    await h.pass(31);

    assert.equal(h.bubbles.length, 1);
    assert.equal('prevetted' in h.bubbles[0]!.payload, false);
    h.track.stop();
  });

  test('without a dossier nothing changes: live candidates only, no flag', async () => {
    const h = harness(
      [
        detection('transit tax levy'),
        pick(0, {
          headline: 'Commission voted 4-1 on a transit tax',
          detail: 'The commission voted 4-1 to put a transit sales tax before voters.',
          quote: 'voted 4-1 on Tuesday to put a transit sales tax before voters',
        }),
      ],
      { dossier: null },
    );
    await h.pass(31);

    assert.ok(!selectionPrompt(h.llm).includes('pre-vetted'));
    assert.equal(h.bubbles.length, 1);
    assert.equal('prevetted' in h.bubbles[0]!.payload, false);
    h.track.stop();
  });

  test('a dossier fact still has to pass the support check: copy its quote does not support is refused', async () => {
    const h = harness([detection('transit tax levy'), pick(0, { detail: 'Ordinance 23-14 passed 5-0 with Avery voting yes.' })]);
    await h.pass(31);

    assert.equal(h.bubbles.length, 0, 'vetted does not mean exempt: 5-0 is not in the quote');
    assert.ok(h.defects.some((d) => d.kind === 'unsupported_bubble'));
    h.track.stop();
  });

  test('a quote that is not verbatim in the dossier quote is refused', async () => {
    const h = harness([detection('transit tax levy'), pick(0, { quote: 'Ordinance 23-14 passed unanimously, all voting yes.' })]);
    await h.pass(31);

    assert.equal(h.bubbles.length, 0);
    assert.ok(h.defects.some((d) => d.kind === 'unsupported_bubble'));
    h.track.stop();
  });

  test('a failed live search does not take the vetted facts down with it', async () => {
    const h = harness([detection('transit tax levy'), pick(0)], { retriever: new StubRetriever('throws') });
    await h.pass(31);

    assert.ok(h.defects.some((d) => d.kind === 'retrieval_error'), 'the failure is still reported');
    assert.equal(h.bubbles.length, 1);
    assert.equal(h.bubbles[0]!.payload.prevetted, true);
    h.track.stop();
  });

  test('no entity, no dossier lookup: topic context never draws on a person’s facts', async () => {
    const asked: Array<[string, string]> = [];
    const spy: PrevettedFactSource = {
      factsFor(id, topic) {
        asked.push([id, topic]);
        return [];
      },
    };
    const h = harness(
      [
        detection('transit tax levy', []),
        {
          type: 'success',
          data: {
            emit: true,
            kind: 'topic_context',
            headline: 'Commission voted 4-1 on a transit tax',
            detail: 'The commission voted 4-1 to put a transit sales tax before voters.',
            source_index: 0,
            evidence_quote: 'voted 4-1 on Tuesday to put a transit sales tax before voters',
            relevance: 0.9,
          },
        },
      ],
      { dossier: spy },
    );
    await h.pass(31);

    assert.deepEqual(asked, []);
    h.track.stop();
  });

  test('the same dossier fact does not air twice (repetition applies)', async () => {
    const h = harness([detection('transit tax levy'), pick(0), detection('transit tax levy'), pick(0)]);
    await h.pass(31);
    await h.pass(125);

    assert.equal(h.bubbles.length, 1);
    h.track.stop();
  });

  test('a person the dossier does not know gets live candidates only', async () => {
    const h = harness(
      [
        detection('transit tax levy', ['spk_BOB']),
        pick(0, {
          headline: 'Commission voted 4-1 on a transit tax',
          detail: 'The commission voted 4-1 to put a transit sales tax before voters.',
          quote: 'voted 4-1 on Tuesday to put a transit sales tax before voters',
        }),
      ],
      { dossier: { factsFor: (id, topic) => dossier.factsFor(id, topic) } },
    );
    await h.pass(31);
    assert.ok(!selectionPrompt(h.llm).includes('pre-vetted'));
    h.track.stop();
  });
});

describe('prevettedToCandidateFact', () => {
  test('the verbatim quote becomes the snippet; the original source is not mutated', () => {
    const source: SourceRef = { url: 'https://x.example/a', publisher: 'X', published: '2023-01-01' };
    const candidate = prevettedToCandidateFact({ headline: 'H', detail: 'D', source, quote: 'a verbatim passage' });
    assert.equal(candidate.prevetted, true);
    assert.equal(candidate.source.snippet, 'a verbatim passage');
    assert.equal(source.snippet, undefined);
  });
});
