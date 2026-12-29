// ── Selection / retrieval-reuse tests ─────────────────────────────────────────
//
// prds/context-track.md §4.4, §4.5, §7.2, acceptance 1/2/5/8/9.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { SourceRef } from '../core/envelope.ts';
import { FakeLlmClient, SONNET_5, type SonnetCallOptions } from '../llm/index.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { buildRetrievalResult, type RawSerperResponse } from '../verdict/retrieval.ts';
import type { RetrievalQuery, Retriever, RetrievalResult } from '../verdict/types.ts';
import {
  SonnetBubbleSelector,
  buildContextRetrievalQuery,
  containsEvaluativeLanguage,
  hasDocumentReference,
  hasSpecificDateOrDocument,
  hasVagueAttribution,
  isEligibleForRecordContext,
  pickBubble,
  retrieveContextCandidates,
} from './selection.ts';
import type { CandidateFact, ContextDefect, SelectionInput, SelectionResult } from './types.ts';

// ── Test fixtures ──────────────────────────────────────────────────────────────

// exactOptionalPropertyTypes is on (tsconfig.json) — SourceRef.published and
// .bias_rating cannot be explicitly assigned `undefined`. Overrides pass
// `null` to mean "omit this optional field."
type SourceOverrides = { url?: string; title?: string; publisher?: string; published?: string | null; bias_rating?: string | null };

function source(overrides: SourceOverrides = {}): SourceRef {
  const merged: Record<string, unknown> = {
    url: 'https://congress.gov/roll-call-vote/117/senate/53',
    title: 'Roll Call Vote 117th Congress — Vote Number 53',
    publisher: 'U.S. Congress',
    published: '2021-03-05',
    bias_rating: 'center',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged as unknown as SourceRef;
}

function candidate(overrides: Partial<CandidateFact> = {}): CandidateFact {
  return {
    headline: 'Voted against the 2021 minimum wage increase',
    detail: 'Cast a no vote on Senate Roll Call Vote No. 53, recorded March 5, 2021.',
    source: source(),
    ...overrides,
  };
}

function selectionInput(overrides: Partial<SelectionInput> = {}): SelectionInput {
  return {
    topic: 'federal minimum wage',
    entities: ['spk_CANDIDATE_A'],
    candidates: [candidate()],
    already_aired: [],
    ...overrides,
  };
}

// ── §4.4 rule 11: query construction ─────────────────────────────────────────

describe('buildContextRetrievalQuery', () => {
  test('topic_context searches the topic alone', () => {
    const q = buildContextRetrievalQuery({ topic: 'federal minimum wage', kind: 'topic_context', subjectName: 'Jane Roe' });
    assert.equal(q.claim, 'federal minimum wage');
  });

  test('record_context searches the subject and the topic together', () => {
    const q = buildContextRetrievalQuery({
      topic: 'federal minimum wage',
      kind: 'record_context',
      subjectName: 'Jane Roe',
    });
    assert.equal(q.claim, 'Jane Roe federal minimum wage');
  });

  test('record_context with no subject name falls back to the topic alone', () => {
    const q = buildContextRetrievalQuery({ topic: 'federal minimum wage', kind: 'record_context', subjectName: null });
    assert.equal(q.claim, 'federal minimum wage');
  });

  test('passes event_date through when given, omits it when not', () => {
    const withDate = buildContextRetrievalQuery({
      topic: 'x',
      kind: 'topic_context',
      eventDate: '2026-06-01',
    });
    assert.equal(withDate.event_date, '2026-06-01');
    const withoutDate = buildContextRetrievalQuery({ topic: 'x', kind: 'topic_context' });
    assert.equal('event_date' in withoutDate, false);
  });
});

// ── §4.4 rule 12: retrieval reuses the verdict track's stack, not a fork ─────
//
// The whole point of this suite: retrieveContextCandidates() is exercised
// through the REAL buildRetrievalResult() (imported from
// server/src/verdict/retrieval.ts) and the REAL published blocklist
// (loadSourceBlocklist()) — nothing here reimplements blocklist matching or
// the date cutoff. If those filters didn't actually run, this test would
// fail, which is the point of testing it this way rather than mocking
// Retriever.retrieve() with pre-filtered data.

describe('retrieveContextCandidates — reuses the verdict track retrieval stack', () => {
  const blocklist = loadSourceBlocklist();

  function sharedStackRetriever(raw: RawSerperResponse): Retriever {
    return {
      name: 'test-shared-stack',
      retrieve: (query: RetrievalQuery): Promise<RetrievalResult> =>
        Promise.resolve(buildRetrievalResult(raw, query, blocklist)),
    };
  }

  test('a blocklisted source never reaches a CandidateFact', async () => {
    const raw: RawSerperResponse = {
      organic: [
        { link: 'https://www.reddit.com/r/politics/comments/xyz', title: 'A reddit thread', date: '2026-01-01' },
        { link: 'https://apnews.com/article/wage-vote', title: 'Senate passes wage bill', date: '2026-01-02' },
      ],
    };
    const candidates = await retrieveContextCandidates({
      retriever: sharedStackRetriever(raw),
      topic: 'federal minimum wage',
      kind: 'topic_context',
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.source.url, 'https://apnews.com/article/wage-vote');
  });

  test('a source dated more than a year after the event is dropped (rule 13)', async () => {
    const raw: RawSerperResponse = {
      organic: [
        { link: 'https://apnews.com/article/before', title: 'Before cutoff', date: '2026-06-01' },
        { link: 'https://apnews.com/article/after', title: 'After cutoff', date: '2028-01-01' },
      ],
    };
    const candidates = await retrieveContextCandidates({
      retriever: sharedStackRetriever(raw),
      topic: 'federal minimum wage',
      kind: 'topic_context',
      eventDate: '2026-06-01',
    });
    assert.deepEqual(
      candidates.map((c) => c.source.url),
      ['https://apnews.com/article/before'],
    );
  });

  test('maps each retrieved source into a CandidateFact carrying that exact SourceRef', async () => {
    const raw: RawSerperResponse = {
      organic: [{ link: 'https://bls.gov/news.release/empsit.nr0.htm', title: 'Employment Situation Summary', date: '2026-06-02' }],
    };
    const candidates = await retrieveContextCandidates({
      retriever: sharedStackRetriever(raw),
      topic: 'unemployment rate',
      kind: 'topic_context',
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.source.publisher, 'U.S. Bureau of Labor Statistics');
    // The verdict track's placeholder bias map was removed (no real data source behind
    // it), so retrieved sources are unrated until a real rating provider exists.
    assert.equal(candidates[0]?.source.bias_rating, undefined);
    // Known gap (documented in selection.ts's header): SourceRef carries no
    // snippet, so headline/detail fall back to the source's own title.
    assert.equal(candidates[0]?.headline, 'Employment Situation Summary');
  });
});

// ── §4.4 rule 14: record-context eligibility, implemented mechanically ──────

describe('isEligibleForRecordContext', () => {
  test('a centre-adjacent, dated primary-document source is eligible', () => {
    assert.equal(isEligibleForRecordContext(candidate()), true);
  });

  test('rejects a source with no date and no document reference', () => {
    const c = candidate({
      headline: 'Voted against the funding bill',
      detail: 'Voted no on the funding bill.',
      source: source({ published: null }),
    });
    assert.equal(hasSpecificDateOrDocument(c), false);
    assert.equal(isEligibleForRecordContext(c), false);
  });

  test('accepts a document reference even with no date', () => {
    const c = candidate({
      detail: 'Voted no on Senate Roll Call Vote No. 53.',
      source: source({ published: null }),
    });
    assert.equal(hasDocumentReference(c.detail), true);
    assert.equal(isEligibleForRecordContext(c), true);
  });

  test('accepts a rated-partisan source when dated and specific: the centre-adjacent requirement is gone', () => {
    const c = candidate({ source: source({ bias_rating: 'right' }) });
    assert.equal(isEligibleForRecordContext(c), true);
  });

  test('accepts an UNRATED source (no bias_rating at all) — every retrieved source is unrated now', () => {
    const c = candidate({ source: source({ bias_rating: null }) });
    assert.equal(isEligibleForRecordContext(c), true);
  });

  test('still rejects an explicit conspiracy or satire rating', () => {
    for (const rating of ['conspiracy', 'satire']) {
      assert.equal(isEligibleForRecordContext(candidate({ source: source({ bias_rating: rating }) })), false, rating);
    }
  });

  test('rejects vague attribution ("reports suggest") even from a centre-adjacent, dated source', () => {
    const c = candidate({
      headline: 'Reports suggest a pattern of skipped votes',
      detail: 'Reports suggest the lawmaker has skipped several committee votes this term.',
    });
    assert.equal(hasVagueAttribution(c.headline), true);
    assert.equal(isEligibleForRecordContext(c), false);
  });

  test('rejects vague attribution ("critics say")', () => {
    const c = candidate({ detail: 'Critics say the vote favored campaign donors over constituents.' });
    assert.equal(hasVagueAttribution(c.detail), true);
    assert.equal(isEligibleForRecordContext(c), false);
  });
});

// ── Rule 17's mechanical half: evaluative language ────────────────────────────

describe('containsEvaluativeLanguage', () => {
  test('"voted against the 2021 increase" is a documented fact, not evaluative', () => {
    assert.equal(containsEvaluativeLanguage('Voted against the 2021 increase'), false);
  });

  test('"has a poor record on wages" is evaluative — the PRD\'s own worked example', () => {
    assert.equal(containsEvaluativeLanguage('Has a poor record on wages'), true);
  });

  test('"has a history of missing votes" is a pattern claim, not a specific instance', () => {
    assert.equal(containsEvaluativeLanguage('Has a history of missing committee votes'), true);
  });

  test('"always votes against" is a frequency/pattern claim', () => {
    assert.equal(containsEvaluativeLanguage('Always votes against infrastructure spending'), true);
  });
});

// ── §7.2 / rule 15: the Sonnet call itself ────────────────────────────────────

describe('SonnetBubbleSelector', () => {
  test('calls Sonnet 5 at effort "low" with no temperature field', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { emit: false, relevance: 0.1 } }]);
    const selector = new SonnetBubbleSelector(fake);
    await selector.select(selectionInput());

    assert.equal(fake.callCount, 1);
    const call = fake.calls[0] as SonnetCallOptions;
    assert.equal(call.model, SONNET_5);
    assert.equal(call.effort, 'low');
    assert.equal('temperature' in call, false);
  });

  test('a schema-violating response is logged as a defect and treated as emit:false', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { nonsense: true } }]);
    const defects: ContextDefect[] = [];
    const selector = new SonnetBubbleSelector(fake, { defectSink: (d) => defects.push(d) });

    const result = await selector.select(selectionInput());
    assert.equal(result.emit, false);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]?.kind, 'schema_violation');
  });

  test('a thrown call is logged as a selection_error and treated as emit:false', async () => {
    const fake = new FakeLlmClient([{ type: 'error', error: new Error('network blip') }]);
    const defects: ContextDefect[] = [];
    const selector = new SonnetBubbleSelector(fake, { defectSink: (d) => defects.push(d) });

    const result = await selector.select(selectionInput());
    assert.equal(result.emit, false);
    assert.equal(defects[0]?.kind, 'selection_error');
  });
});

// ── pickBubble: the full mechanical validation layer ─────────────────────────

function scriptedSelector(result: SelectionResult): { select: (input: SelectionInput) => Promise<SelectionResult> } {
  return { select: () => Promise.resolve(result) };
}

describe('pickBubble', () => {
  test('acceptance: emit:false is common and correct — returns null, fires no defect', async () => {
    const defects: ContextDefect[] = [];
    const bubble = await pickBubble(
      scriptedSelector({ emit: false, relevance: 0.2 }),
      selectionInput(),
      { defectSink: (d) => defects.push(d) },
    );
    assert.equal(bubble, null);
    assert.equal(defects.length, 0);
  });

  test('acceptance: nothing clears the bar → pickBubble emits nothing (no candidates)', async () => {
    const bubble = await pickBubble(
      scriptedSelector({ emit: false, relevance: 0 }),
      selectionInput({ candidates: [] }),
    );
    assert.equal(bubble, null);
  });

  test('acceptance 2 / §2: an unresolvable source_index is discarded, not repaired', async () => {
    const defects: ContextDefect[] = [];
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'topic_context',
        headline: 'Unemployment fell to 3.9 percent',
        detail: 'The labor bureau reported 3.9 percent for the stated month.',
        source_index: 7, // out of range — only 1 candidate in selectionInput()
        relevance: 0.9,
      }),
      selectionInput(),
      { defectSink: (d) => defects.push(d) },
    );
    assert.equal(bubble, null);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]?.kind, 'unsourced_bubble');
  });

  test('a negative source_index is discarded the same way', async () => {
    const defects: ContextDefect[] = [];
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'topic_context',
        headline: 'Unemployment fell',
        detail: 'Reported by the labor bureau.',
        source_index: -1,
        relevance: 0.9,
      }),
      selectionInput(),
      { defectSink: (d) => defects.push(d) },
    );
    assert.equal(bubble, null);
    assert.equal(defects[0]?.kind, 'unsourced_bubble');
  });

  test('acceptance: evaluative copy is rejected by the mechanical check even if emit:true', async () => {
    const defects: ContextDefect[] = [];
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'record_context',
        subject_roster_id: 'spk_CANDIDATE_A',
        headline: 'Has a poor record on wages',
        detail: 'Consistently votes against wage increases.',
        source_index: 0,
        relevance: 0.9,
      }),
      selectionInput(),
      { defectSink: (d) => defects.push(d) },
    );
    assert.equal(bubble, null);
    assert.equal(defects[0]?.kind, 'selection_error');
    assert.match(defects[0]?.detail ?? '', /evaluative/i);
  });

  test('acceptance 8 / rule 14: record context is rejected when its source lacks a date or document reference', async () => {
    const defects: ContextDefect[] = [];
    const undatedCandidate = candidate({
      headline: 'Voted against the funding bill',
      detail: 'Cast a no vote on the funding measure.',
      source: source({ published: null, url: 'https://example-news.example/no-date-story' }),
    });
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'record_context',
        subject_roster_id: 'spk_CANDIDATE_A',
        headline: 'Voted against the funding bill',
        detail: 'Cast a no vote on the funding measure.',
        source_index: 0,
        relevance: 0.9,
      }),
      selectionInput({ candidates: [undatedCandidate] }),
      { defectSink: (d) => defects.push(d) },
    );
    assert.equal(bubble, null);
    assert.equal(defects[0]?.kind, 'selection_error');
    assert.match(defects[0]?.detail ?? '', /rule 14/);
  });

  test('rule 14: record context is rejected for vague attribution even with emit:true', async () => {
    const vagueCandidate = candidate({
      headline: 'Reports suggest missed votes',
      detail: 'Reports suggest a pattern of missed committee votes this term.',
    });
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'record_context',
        subject_roster_id: 'spk_CANDIDATE_A',
        headline: 'Reports suggest missed votes',
        detail: 'Reports suggest a pattern of missed committee votes this term.',
        source_index: 0,
        relevance: 0.8,
      }),
      selectionInput({ candidates: [vagueCandidate] }),
    );
    assert.equal(bubble, null);
  });

  test('a record_context selection with no subject_roster_id is discarded', async () => {
    const defects: ContextDefect[] = [];
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'record_context',
        headline: 'Voted against the 2021 minimum wage increase',
        detail: 'Cast a no vote on Senate Roll Call Vote No. 53.',
        source_index: 0,
        relevance: 0.9,
      }),
      selectionInput(),
      { defectSink: (d) => defects.push(d) },
    );
    assert.equal(bubble, null);
    assert.equal(defects[0]?.kind, 'selection_error');
  });

  test('a well-formed, eligible record_context selection produces a bubble', async () => {
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'record_context',
        subject_roster_id: 'spk_CANDIDATE_A',
        headline: 'Voted against the 2021 minimum wage increase',
        detail: 'Cast a no vote on Senate Roll Call Vote No. 53, recorded March 5, 2021.',
        source_index: 0,
        relevance: 0.91,
      }),
      selectionInput(),
    );
    assert.ok(bubble);
    assert.equal(bubble?.kind, 'record_context');
    assert.equal(bubble?.subject_roster_id, 'spk_CANDIDATE_A');
    assert.equal(bubble?.source.url, candidate().source.url);
    assert.equal(bubble?.relevance, 0.91);
  });

  test('a well-formed topic_context selection carries subject_roster_id: null', async () => {
    const bubble = await pickBubble(
      scriptedSelector({
        emit: true,
        kind: 'topic_context',
        headline: 'Unemployment fell to 3.9 percent',
        detail: 'The labor bureau reported 3.9 percent for the stated month.',
        source_index: 0,
        relevance: 0.85,
      }),
      selectionInput(),
    );
    assert.ok(bubble);
    assert.equal(bubble?.kind, 'topic_context');
    assert.equal(bubble?.subject_roster_id, null);
  });
});
