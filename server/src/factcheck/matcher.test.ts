// ── Known-claim matcher tests ──────────────────────────────────────────────────
//
// The fixture is hand-written, fictional, and Google-shaped; see fixtures/factcheck/.
// The real published blocklist is used so the blocked-source test doubles as a check
// that reddit.com really is on the artifact.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeLlmClient } from '../llm/index.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { isVerbatimSubstring } from '../core/verbatim.ts';
import { toEvidenceSource, toKnownClaimSource, toPriorCheck, previouslyFactCheckedLine } from './evidence.ts';
import {
  DEFAULT_FACTCHECK_FIXTURE_PATH,
  FixtureKnownClaimMatcher,
  loadFactCheckFixture,
} from './fixture.ts';
import type { SameAssertionJudge } from './judge.ts';
import {
  GoogleKnownClaimMatcher,
  KnownClaimPipeline,
  NullKnownClaimMatcher,
  reviewAgeDays,
} from './matcher.ts';
import type { FactCheckLookupEvent } from './types.ts';
import { MAX_JUDGED_CLAIMS } from './types.ts';

const blocklist = loadSourceBlocklist();

const CLAIM = 'Our state has added 200,000 manufacturing jobs since 2022.';
const EVENT_DATE = '2026-10-06';
const SPEAKER = 'Dana Whitmore';
const NOW = () => new Date('2026-10-13T00:00:00Z');

function collect(): { events: FactCheckLookupEvent[]; sink: (e: FactCheckLookupEvent) => void } {
  const events: FactCheckLookupEvent[] = [];
  return { events, sink: (e) => events.push(e) };
}

function dispositions(events: FactCheckLookupEvent[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'candidate') out.set(e.url, e.reason ? `${e.disposition}:${e.reason}` : e.disposition);
  }
  return out;
}

const fixtureResponse = (query: string): unknown =>
  loadFactCheckFixture().responses.find((r) => r.query === query)?.response;

function fakeGoogleFetch(body: unknown, seen?: string[]): typeof fetch {
  return (async (url: string | URL | Request) => {
    seen?.push(String(url));
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

// ── Fixture matcher: the whole pipeline, offline ──────────────────────────────

describe('FixtureKnownClaimMatcher', () => {
  test('returns only the same-assertion reviews, freshest first, with the stale one marked', async () => {
    const { sink } = collect();
    const matcher = new FixtureKnownClaimMatcher({ blocklist, onEvent: sink, now: NOW });
    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });

    assert.equal(matches.length, 2);
    const [fresh, old] = matches;
    assert.equal(fresh?.publisher, 'Example Fact Desk');
    assert.equal(fresh?.stale, false);
    assert.equal(fresh?.rating_text, 'Mostly False');
    assert.equal(fresh?.rating_verdict, null, 'an unknown publisher’s "Mostly False" is not mapped');
    assert.equal(fresh?.speaker_match, 'confirmed');
    assert.equal(fresh?.classification, 'same');
    assert.match(fresh?.evidence ?? '', /200,000/);

    assert.equal(old?.publisher, 'Second Desk');
    assert.equal(old?.stale, true);
    assert.equal(old?.rating_verdict, 'FALSE');
    assert.ok((old?.review_age_days ?? 0) > 730);
  });

  test('every other review in the response is dropped, each for its own reason', async () => {
    const { events, sink } = collect();
    const matcher = new FixtureKnownClaimMatcher({ blocklist, onEvent: sink, now: NOW });
    await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });

    const d = dispositions(events);
    assert.equal(d.get('https://factdesk.example/checks/whitmore-150k'), 'screened_out:number_mismatch');
    assert.equal(d.get('https://factdesk.example/checks/alvarez-manufacturing-jobs'), 'claimant_mismatch:claimant_names_someone_else');
    assert.equal(d.get('https://factdesk.example/checks/no-200k-jobs'), 'screened_out:negation_mismatch');
    assert.equal(d.get('https://www.reddit.com/r/statepolitics/comments/abc123/whitmore_jobs_claim/'), 'blocked_source');
    assert.equal(d.get('https://factdesk.example/checks/whitmore-tax-breaks-jobs'), 'related_not_same');
    assert.equal(d.get('https://factdesk.example/checks/whitmore-manufacturing-jobs'), 'same');
  });

  test('a different speaker’s version of the claim is not a match even though its text is identical', async () => {
    const { events, sink } = collect();
    const matcher = new FixtureKnownClaimMatcher({ blocklist, onEvent: sink, now: NOW });
    const matches = await matcher.match({ claim: CLAIM, speaker_name: 'Luis Alvarez', event_date: EVENT_DATE });
    assert.deepEqual(matches, []);
    const d = dispositions(events);
    // Whitmore's reviews are refused on the claimant alone, before the judge sees them…
    assert.equal(d.get('https://factdesk.example/checks/whitmore-manufacturing-jobs'), 'claimant_mismatch:claimant_names_someone_else');
    // …and Alvarez's own review reaches the judge, which (nothing recorded) says different.
    assert.equal(d.get('https://factdesk.example/checks/alvarez-manufacturing-jobs'), 'different');
  });

  test('an unrecorded query is the API’s empty answer', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW });
    assert.deepEqual(await matcher.match({ claim: 'Something nobody has ever fact-checked at all.' }), []);
    assert.deepEqual(
      await matcher.match({ claim: 'The unemployment rate in our state is 3.5 percent.', speaker_name: SPEAKER }),
      [],
    );
  });

  test('a response with malformed entries still yields its good one, and reports the bad ones', async () => {
    const { events, sink } = collect();
    const matcher = new FixtureKnownClaimMatcher({ blocklist, onEvent: sink, now: NOW });
    const matches = await matcher.match({
      claim: 'Tuition at state universities has doubled since 2015.',
      speaker_name: SPEAKER,
      event_date: EVENT_DATE,
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.speaker_match, 'unknown', 'the review names no claimant');
    assert.equal(matches[0]?.rating_verdict, null, '"Half True" is only mapped for PolitiFact');
    assert.ok(events.some((e) => e.kind === 'malformed_response'));
  });

  test('requireConfirmedSpeaker drops a review that names no claimant', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW, requireConfirmedSpeaker: true });
    const matches = await matcher.match({
      claim: 'Tuition at state universities has doubled since 2015.',
      speaker_name: SPEAKER,
      event_date: EVENT_DATE,
    });
    assert.deepEqual(matches, []);
  });

  test('no speaker supplied → matches carry speaker_match unknown, never confirmed', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW });
    const matches = await matcher.match({ claim: CLAIM, event_date: EVENT_DATE });
    assert.ok(matches.length > 0);
    assert.equal(matches.every((m) => m.speaker_match === 'unknown'), true);
  });

  test('reviews published more than a year after the event are dropped (hindsight)', async () => {
    const { events, sink } = collect();
    const matcher = new FixtureKnownClaimMatcher({ blocklist, onEvent: sink, now: NOW });
    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: '2024-01-01' });
    // Only the 2023 review predates the cutoff.
    assert.deepEqual(matches.map((m) => m.publisher), ['Second Desk']);
    assert.equal(dispositions(events).get('https://factdesk.example/checks/whitmore-manufacturing-jobs'), 'after_cutoff');
  });

  test('the staleness age is configurable', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW, staleAfterDays: 5000 });
    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });
    assert.equal(matches.every((m) => !m.stale), true);
  });

  test('a blank claim returns nothing without searching', async () => {
    const seen: string[] = [];
    const matcher = new GoogleKnownClaimMatcher({
      apiKey: 'fake-key',
      llm: new FakeLlmClient([]),
      blocklist,
      fetchImpl: fakeGoogleFetch({}, seen),
    });
    assert.deepEqual(await matcher.match({ claim: '   ' }), []);
    assert.equal(seen.length, 0);
  });

  test('the fixture file is readable and is Google-shaped', () => {
    const fixture = loadFactCheckFixture(DEFAULT_FACTCHECK_FIXTURE_PATH);
    assert.ok(fixture.responses.length >= 3);
    assert.throws(() => loadFactCheckFixture('/nonexistent/path.json'), /could not read/);
    const raw = JSON.parse(readFileSync(DEFAULT_FACTCHECK_FIXTURE_PATH, 'utf8')) as { responses: Array<{ response: { claims?: unknown[] } }> };
    assert.ok(Array.isArray(raw.responses[0]?.response.claims));
  });
});

// ── Google matcher: Haiku judge through the LlmClient seam ────────────────────

describe('GoogleKnownClaimMatcher', () => {
  const judgeScript = {
    type: 'success' as const,
    data: {
      judgements: [
        { index: 0, classification: 'same', evidence: 'Both assert 200,000 manufacturing jobs since 2022.' },
        { index: 1, classification: 'related_not_same', evidence: 'Adds a causal claim.' },
      ],
    },
  };

  test('searches with the claim, makes exactly one judge call for the screened batch, returns `same` only', async () => {
    const seen: string[] = [];
    const llm = new FakeLlmClient([judgeScript]);
    const matcher = new GoogleKnownClaimMatcher({
      apiKey: 'fake-key',
      llm,
      blocklist,
      fetchImpl: fakeGoogleFetch(fixtureResponse(CLAIM), seen),
      now: NOW,
    });

    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });

    assert.equal(seen.length, 1);
    assert.equal(new URL(seen[0]!).searchParams.get('query'), CLAIM);
    assert.equal(llm.callCount, 1);
    const content = (llm.calls[0]?.messages[0]?.content as string) ?? '';
    assert.match(content, /\[0\] claimant: Dana Whitmore/);
    assert.match(content, /\[1\] claimant: Dana Whitmore/);
    assert.equal(content.includes('[2]'), false, 'only the two claims that passed the screen are judged');
    assert.equal(matches.length, 2, 'two reviews of the one `same` claim');
    assert.equal(matches.every((m) => m.checked_claim_text.includes('200,000 manufacturing jobs since 2022.')), true);
    assert.equal(matches.some((m) => m.checked_claim_text.includes('tax breaks')), false);
  });

  test('the judge is not called at all when nothing passes the lexical screen', async () => {
    const llm = new FakeLlmClient([]);
    const matcher = new GoogleKnownClaimMatcher({
      apiKey: 'fake-key',
      llm,
      blocklist,
      // The recorded reviews are all about 200,000 jobs; this claim is about 40,000.
      fetchImpl: fakeGoogleFetch(fixtureResponse(CLAIM)),
      now: NOW,
    });
    const matches = await matcher.match({
      claim: 'Our state has added 40,000 manufacturing jobs since 2022.',
      speaker_name: SPEAKER,
      event_date: EVENT_DATE,
    });
    assert.deepEqual(matches, []);
    assert.equal(llm.callCount, 0);
  });

  test('judges at most MAX_JUDGED_CLAIMS distinct claims and reports the rest as not judged', async () => {
    const claims = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((w) => ({
      text: `Whitmore says the state has added 200,000 manufacturing jobs since 2022 ${w}.`,
      claimant: 'Dana Whitmore',
      claimReview: [
        {
          publisher: { name: 'Example Fact Desk', site: 'factdesk.example' },
          url: `https://factdesk.example/checks/${w}`,
          textualRating: 'False',
          reviewDate: '2026-04-01T00:00:00Z',
        },
      ],
    }));
    const { events, sink } = collect();
    const llm = new FakeLlmClient([{ type: 'success', data: { judgements: [] } }]);
    const matcher = new GoogleKnownClaimMatcher({
      apiKey: 'fake-key',
      llm,
      blocklist,
      fetchImpl: fakeGoogleFetch({ claims }),
      onEvent: sink,
      now: NOW,
    });
    await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });

    const content = (llm.calls[0]?.messages[0]?.content as string) ?? '';
    assert.equal((content.match(/<fact_checked_claim>/g) ?? []).length, MAX_JUDGED_CLAIMS);
    assert.equal(events.filter((e) => e.kind === 'candidate' && e.disposition === 'not_judged').length, claims.length - MAX_JUDGED_CLAIMS);
  });

  test('a judge failure is no match plus an event — never a throw', async () => {
    const { events, sink } = collect();
    const matcher = new GoogleKnownClaimMatcher({
      apiKey: 'fake-key',
      llm: new FakeLlmClient([{ type: 'error', error: new Error('model down') }]),
      blocklist,
      fetchImpl: fakeGoogleFetch(fixtureResponse(CLAIM)),
      onEvent: sink,
      now: NOW,
    });
    assert.deepEqual(await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE }), []);
    assert.ok(events.some((e) => e.kind === 'judge_error' && e.detail.includes('model down')));
  });

  test('a search failure is no match plus an event, and the key is not in it', async () => {
    const { events, sink } = collect();
    const matcher = new GoogleKnownClaimMatcher({
      apiKey: 'fake-secret-key',
      llm: new FakeLlmClient([]),
      blocklist,
      fetchImpl: (async () => new Response('{}', { status: 403 })) as typeof fetch,
      onEvent: sink,
    });
    assert.deepEqual(await matcher.match({ claim: CLAIM }), []);
    const failure = events.find((e) => e.kind === 'search_error');
    assert.ok(failure && failure.kind === 'search_error');
    assert.match(failure.detail, /403/);
    assert.equal(JSON.stringify(events).includes('fake-secret-key'), false);
  });
});

// ── The latency ceiling ───────────────────────────────────────────────────────

describe('latency ceiling', () => {
  test('a search that never answers is abandoned at the ceiling', async () => {
    const { events, sink } = collect();
    const hanging = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      })) as typeof fetch;
    const matcher = new GoogleKnownClaimMatcher({
      apiKey: 'fake-key',
      llm: new FakeLlmClient([]),
      blocklist,
      fetchImpl: hanging,
      onEvent: sink,
      ceilingMs: 50,
    });

    const started = Date.now();
    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER });
    const elapsed = Date.now() - started;

    assert.deepEqual(matches, []);
    assert.ok(elapsed < 500, `returned in ${elapsed} ms`);
    assert.equal(events.filter((e) => e.kind === 'ceiling_exceeded').length, 1);
    // The aborted request must not also be reported as a separate search failure.
    assert.equal(events.some((e) => e.kind === 'search_error'), false);
  });

  test('a judge that never answers is abandoned at the same ceiling', async () => {
    const { events, sink } = collect();
    const stuckJudge: SameAssertionJudge = { name: 'stuck', judge: () => new Promise(() => {}) };
    const matcher = new KnownClaimPipeline({
      name: 'test',
      search: { name: 'inline', search: async () => fixtureResponse(CLAIM) },
      judge: stuckJudge,
      blocklist,
      onEvent: sink,
      ceilingMs: 50,
      now: NOW,
    });
    const started = Date.now();
    assert.deepEqual(await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE }), []);
    assert.ok(Date.now() - started < 500);
    assert.equal(events.filter((e) => e.kind === 'ceiling_exceeded').length, 1);
  });

  test('a lookup that finishes inside the ceiling is unaffected and leaves no timer behind', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW, ceilingMs: 5000 });
    const started = Date.now();
    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });
    assert.equal(matches.length, 2);
    assert.ok(Date.now() - started < 1000, 'would hang the test runner if the ceiling timer were not cleared');
  });

  test('the default ceiling is the specified initial value', async () => {
    const { LOOKUP_CEILING_MS } = await import('./types.ts');
    assert.equal(LOOKUP_CEILING_MS, 1500);
  });
});

// ── Null matcher, evidence helpers, age arithmetic ────────────────────────────

describe('NullKnownClaimMatcher', () => {
  test('never matches', async () => {
    assert.deepEqual(await new NullKnownClaimMatcher().match(), []);
  });
});

describe('evidence helpers', () => {
  test('a match becomes a SourceRef whose title carries the rating, plus a verbatim-only quote', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW });
    const [match] = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });
    assert.ok(match);

    const source = toKnownClaimSource(match);
    assert.equal(source.url, match.url);
    assert.equal(source.publisher, 'Example Fact Desk');
    assert.equal(source.published, '2026-04-12T00:00:00Z');
    assert.match(source.title ?? '', /rated “Mostly False”/);
    assert.match(source.title ?? '', /already planned/);
    assert.equal(source.quote, '“Whitmore\'s manufacturing jobs figure counts jobs that were already planned” — rated “Mostly False” by Example Fact Desk');
    assert.equal(source.rating_verdict, null);

    assert.equal(
      previouslyFactCheckedLine(match),
      'Previously fact-checked by Example Fact Desk — rated “Mostly False”',
    );
  });

  test('a match can serve as panel evidence: the source carries a verbatim snippet and no pre-made quote', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW });
    const [match] = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });
    assert.ok(match);

    const evidence = toEvidenceSource(match);
    // The panel only issues a receipt for a quote verbatim in a snippet, and the verdict
    // track drops a claim whose sources have no snippet.
    assert.ok(evidence.snippet);
    assert.ok(isVerbatimSubstring('rated “Mostly False” by Example Fact Desk', evidence.snippet));
    // The snippet is publisher text only: headline and rating, nothing the judge or we wrote.
    assert.match(evidence.snippet, /counts jobs that were already planned/);
    assert.equal(evidence.snippet.includes(match.evidence), false);
    // `quote` on a SourceRef means "a lens cited this and it passed the gate".
    assert.equal('quote' in evidence, false);
    assert.equal('rating_text' in evidence, false);
    assert.equal(evidence.url, match.url);
    assert.match(evidence.title ?? '', /rated “Mostly False”/);
  });

  test('a match becomes the card payload field, stale flag and date included', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW });
    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });
    assert.deepEqual(toPriorCheck(matches[0]!), {
      publisher: 'Example Fact Desk',
      rating: 'Mostly False',
      url: 'https://factdesk.example/checks/whitmore-manufacturing-jobs',
      review_date: '2026-04-12T00:00:00Z',
      stale: false,
    });
    assert.equal(toPriorCheck(matches[1]!).stale, true);
  });

  test('a stale review says so in both places', async () => {
    const matcher = new FixtureKnownClaimMatcher({ blocklist, now: NOW });
    const matches = await matcher.match({ claim: CLAIM, speaker_name: SPEAKER, event_date: EVENT_DATE });
    const old = matches[1]!;
    assert.match(toKnownClaimSource(old).title ?? '', /older review/);
    assert.match(previouslyFactCheckedLine(old), /older review/);
  });

  test('a review with no title or date still produces a valid source', () => {
    const source = toKnownClaimSource({
      classification: 'same',
      evidence: '',
      publisher: 'P',
      publisher_site: null,
      url: 'https://p.example/x',
      title: null,
      review_date: null,
      rating_text: 'False',
      rating_verdict: 'FALSE',
      checked_claim_text: 'c',
      claimant: null,
      claim_date: null,
      speaker_match: 'unknown',
      stale: false,
      review_age_days: null,
      content_overlap: 1,
    });
    assert.equal('published' in source, false);
    assert.equal(source.quote, 'Rated “False” by P');
  });
});

describe('reviewAgeDays', () => {
  const now = new Date('2026-10-13T00:00:00Z');
  test('measured from the event date when there is one', () => {
    assert.equal(reviewAgeDays('2026-09-06T00:00:00Z', '2026-10-06', now), 30);
  });
  test('measured from now when there is no event date', () => {
    assert.equal(reviewAgeDays('2026-10-03T00:00:00Z', undefined, now), 10);
  });
  test('never negative', () => {
    assert.equal(reviewAgeDays('2026-12-01T00:00:00Z', '2026-10-06', now), 0);
  });
  test('null for a missing or unparseable review date', () => {
    assert.equal(reviewAgeDays(null, '2026-10-06', now), null);
    assert.equal(reviewAgeDays('soon', '2026-10-06', now), null);
  });
});
