// ── Bubble copy is written from, and checked against, the source's snippet ───

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { SourceRef } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import type { Retriever } from '../verdict/types.ts';
import {
  checkBubbleSupport,
  pickBubble,
  retrieveContextCandidates,
  SELECTION_SYSTEM_PROMPT,
  SonnetBubbleSelector,
} from './selection.ts';
import type { BubbleSelector, CandidateFact, ContextDefect, SelectionInput, SelectionResult } from './types.ts';

const SNIPPET =
  'The Senate agreed to S.53 on March 5, 2021 by a vote of 68-32, raising the federal minimum wage floor to $15 an hour by 2025.';

function sourceWith(overrides: Partial<SourceRef> = {}): SourceRef {
  return {
    url: 'https://example.com/s53',
    title: 'Senate passes S.53 minimum wage bill',
    publisher: 'Example Wire',
    published: '2021-03-05',
    bias_rating: 'center',
    snippet: SNIPPET,
    ...overrides,
  };
}

function candidateWith(overrides: Partial<SourceRef> = {}): CandidateFact {
  const source = sourceWith(overrides);
  return { headline: source.title ?? '', detail: source.snippet ?? source.title ?? '', source };
}

function input(candidate: CandidateFact): SelectionInput {
  return { topic: 'minimum wage', entities: ['spk_A'], candidates: [candidate], already_aired: [] };
}

function selectorReturning(result: SelectionResult): BubbleSelector {
  return { select: async () => result };
}

const GOOD: SelectionResult = {
  emit: true,
  kind: 'record_context',
  subject_roster_id: 'spk_A',
  headline: 'Senate passed S.53 on March 5, 2021',
  detail: 'The vote was 68-32 on the bill setting a $15 federal minimum wage floor.',
  source_index: 0,
  evidence_quote: 'agreed to S.53 on March 5, 2021 by a vote of 68-32',
  relevance: 0.9,
};

async function pick(result: SelectionResult, candidate = candidateWith()) {
  const defects: ContextDefect[] = [];
  const bubble = await pickBubble(selectorReturning(result), input(candidate), { defectSink: (d) => defects.push(d) });
  return { bubble, defects };
}

describe('retrieval hands the selector the snippet as its evidence', () => {
  test("the candidate's detail is the snippet when there is one, and the title when there is not", async () => {
    const titleOnly = sourceWith({ url: 'https://example.com/b', title: 'Only a title' });
    delete titleOnly.snippet;
    const retriever: Retriever = {
      name: 'stub',
      async retrieve() {
        return { empty: false, sources: [sourceWith(), titleOnly] };
      },
    };

    const candidates = await retrieveContextCandidates({ retriever, topic: 'minimum wage', kind: 'topic_context' });

    assert.equal(candidates[0]!.headline, 'Senate passes S.53 minimum wage bill');
    assert.equal(candidates[0]!.detail, SNIPPET);
    assert.equal(candidates[1]!.detail, 'Only a title');
  });

  test('the selection prompt shows the snippet and demands a verbatim evidence_quote', async () => {
    const llm = new FakeLlmClient([{ type: 'success', data: { emit: false, relevance: 0 } }]);
    const selector = new SonnetBubbleSelector(llm);
    // headline/detail differ from the snippet here, so it is shown on its own line
    const candidate: CandidateFact = { headline: 'A headline', detail: 'A detail', source: sourceWith() };

    await selector.select(input(candidate));

    const call = llm.calls[0]!;
    const message = typeof call.messages[0]!.content === 'string' ? call.messages[0]!.content : '';
    assert.ok(message.includes(`SNIPPET: ${SNIPPET}`));
    assert.match(SELECTION_SYSTEM_PROMPT, /evidence_quote/);
    assert.match(SELECTION_SYSTEM_PROMPT, /character-for-character/);
    const schema = call.outputSchema.schema as { properties: Record<string, unknown> };
    assert.ok('evidence_quote' in schema.properties);
  });
});

describe('checkBubbleSupport — the copy must be in the snippet', () => {
  const evidence = { snippet: SNIPPET, title: 'Senate passes S.53 minimum wage bill' };
  const copy = { headline: GOOD.headline!, detail: GOOD.detail!, evidence_quote: GOOD.evidence_quote };

  test('supported copy passes', () => {
    assert.equal(checkBubbleSupport(copy, evidence), null);
  });

  test('no quote, or a trivially short one, fails', () => {
    assert.equal(checkBubbleSupport({ ...copy, evidence_quote: undefined }, evidence), 'no_quote');
    assert.equal(checkBubbleSupport({ ...copy, evidence_quote: 'the' }, evidence), 'no_quote');
  });

  test('a quote that is not in the snippet fails — the model paraphrased or invented it', () => {
    assert.equal(
      checkBubbleSupport({ ...copy, evidence_quote: 'the Senate rejected S.53 on March 5, 2021' }, evidence),
      'quote_not_verbatim',
    );
  });

  test('typography noise (curly quotes, dashes, case, whitespace) does not defeat a true quote', () => {
    const snippet = 'The vote—as reported—was “68-32”,   a clear margin.';
    assert.equal(
      checkBubbleSupport(
        { headline: 'The vote was 68-32', detail: 'A clear margin on the vote.', evidence_quote: 'the VOTE-as reported-was "68-32"' },
        { snippet },
      ),
      null,
    );
  });

  test('a figure that is not in the snippet or title fails, even with a true quote', () => {
    assert.equal(
      checkBubbleSupport({ ...copy, detail: 'The vote was 72-28 on the bill setting a $15 federal minimum wage floor.' }, evidence),
      'unsupported_figure',
    );
    assert.equal(
      checkBubbleSupport({ ...copy, headline: 'Senate passed S.53 on March 5, 2019' }, evidence),
      'unsupported_figure',
    );
  });

  test('thousands separators do not make a figure look new', () => {
    assert.equal(
      checkBubbleSupport(
        { headline: 'Raised the floor to 1,200 dollars', detail: 'A monthly floor of 1200 dollars was agreed.', evidence_quote: 'floor of 1,200 dollars was agreed' },
        { snippet: 'A monthly floor of 1,200 dollars was agreed in the final text.' },
      ),
      null,
    );
  });

  test('copy that mostly says things the snippet does not fails on word overlap', () => {
    assert.equal(
      checkBubbleSupport(
        {
          headline: 'Championed sweeping healthcare overhaul legislation',
          detail: 'Introduced comprehensive reform covering hospitals, insurers, pharmaceutical pricing.',
          evidence_quote: 'agreed to S.53 on March 5, 2021 by a vote of 68-32',
        },
        evidence,
      ),
      'low_word_overlap',
    );
  });
});

describe('pickBubble — copy the snippet does not support is dropped', () => {
  test('supported copy becomes a bubble', async () => {
    const { bubble, defects } = await pick(GOOD);
    assert.ok(bubble);
    assert.deepEqual(defects, []);
  });

  test('a fabricated figure is dropped with an unsupported_bubble defect', async () => {
    const { bubble, defects } = await pick({ ...GOOD, detail: 'The vote was 72-28 on the bill setting a $15 federal minimum wage floor.' });
    assert.equal(bubble, null);
    assert.equal(defects[0]!.kind, 'unsupported_bubble');
    assert.match(defects[0]!.detail, /unsupported_figure/);
  });

  test('a missing evidence_quote is dropped when the candidate has a snippet', async () => {
    const { evidence_quote: _dropped, ...withoutQuote } = GOOD;
    const { bubble, defects } = await pick(withoutQuote);
    assert.equal(bubble, null);
    assert.match(defects[0]!.detail, /no_quote/);
  });

  test('a headline-only candidate (no snippet) is not subject to the check: nothing to check against', async () => {
    const titleOnly = candidateWith();
    delete titleOnly.source.snippet;
    titleOnly.detail = titleOnly.headline;
    const { evidence_quote: _dropped, ...withoutQuote } = GOOD;

    const { bubble, defects } = await pick({ ...withoutQuote, headline: 'Voted for the Senate minimum wage bill', detail: 'The Senate passes S.53 minimum wage bill.' }, titleOnly);

    assert.ok(bubble, 'older behaviour is preserved for candidates with no snippet');
    assert.deepEqual(defects, []);
  });
});
