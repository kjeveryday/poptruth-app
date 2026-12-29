// ── Retrieval tests ────────────────────────────────────────────────────────────
//
// Exercises the shared post-processing (buildRetrievalResult) through all
// three Retriever implementations. Uses the real published blocklist
// (loadSourceBlocklist()) rather than a fake one, so these tests double as an
// integration check that the fixture file's blocked URLs really are on the
// artifact.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadSourceBlocklist } from './blocklist.ts';
import {
  DEFAULT_FIXTURE_PATH,
  FixtureRetriever,
  NativeSearchRetriever,
  RetrievalTimeoutError,
  SerperRetriever,
  buildNativeSearchResult,
  buildRetrievalResult,
  capSnippet,
  chooseRetriever,
  MAX_SNIPPET_CHARS,
  withinCutoff,
  type RawSerperResponse,
} from './retrieval.ts';
import { verifyLensEvidence } from './panel.ts';
import { SOURCES_KEPT, type RetrievalQuery } from './types.ts';
import {
  FakeLlmClient,
  MeteredLlmClient,
  SONNET_5,
  type CitedSearchClient,
  type CitedSearchResult,
  type ScriptedSearchResponse,
  type WebSearchCitation,
  type WebSearchHit,
} from '../llm/index.ts';

const blocklist = loadSourceBlocklist();

function query(claim: string, event_date?: string): RetrievalQuery {
  return event_date !== undefined ? { claim, event_date } : { claim };
}

// ── withinCutoff ───────────────────────────────────────────────────────────────

describe('withinCutoff', () => {
  test('keeps a source published before the event', () => {
    assert.equal(withinCutoff('2024-01-01', '2024-06-01'), true);
  });

  test('keeps a source published within a year after the event', () => {
    assert.equal(withinCutoff('2025-01-01', '2024-06-01'), true);
  });

  test('drops a source published more than a year after the event', () => {
    assert.equal(withinCutoff('2025-07-01', '2024-06-01'), false);
  });

  test('keeps everything when the event date is missing', () => {
    assert.equal(withinCutoff('2030-01-01', undefined), true);
  });

  test('keeps everything when the published date is missing', () => {
    assert.equal(withinCutoff(undefined, '2024-06-01'), true);
  });

  test('keeps everything when either date is unparseable', () => {
    assert.equal(withinCutoff('not-a-date', '2024-06-01'), true);
    assert.equal(withinCutoff('2024-06-01', 'not-a-date'), true);
  });
});

// ── FixtureRetriever ──────────────────────────────────────────────────────────

describe('FixtureRetriever', () => {
  test('loads from the default fixture path', () => {
    assert.equal(DEFAULT_FIXTURE_PATH.endsWith('fixtures/verdict/serper-responses.json'), true);
  });

  test('clean claim: organic results survive with no filtering needed', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('inflation peaked at 9.1 percent in 2022', '2024-09-10'));
    assert.equal(result.empty, false);
    assert.equal(result.sources.length, 3);
    assert.equal(result.sources[0]?.url, 'https://www.bls.gov/cpi/');
    assert.equal(result.sources[0]?.publisher, 'U.S. Bureau of Labor Statistics');
  });

  test('mixed claim: blocklisted organic results are filtered out, allowed ones survive', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(
      query('the unemployment rate fell to a 50-year low before the pandemic', '2024-09-10'),
    );
    assert.equal(result.empty, false);
    // 5 organic in the fixture, 2 blocklisted (breitbart.com, dailykos.com) -> 3 survive, capped at SOURCES_KEPT anyway.
    assert.equal(result.sources.length, 3);
    for (const source of result.sources) {
      assert.equal(blocklist.blocks(source.url), false, `${source.url} should have been filtered`);
    }
    const urls = result.sources.map((s) => s.url);
    assert.equal(urls.includes('https://www.breitbart.com/economy/2020/02/unemployment-record-low/'), false);
    assert.equal(urls.includes('https://www.dailykos.com/story/2020/2/economy'), false);
  });

  test('all-organic-blocklisted claim yields empty: true', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(
      query('the stimulus caused runaway inflation according to critics on both sides', '2024-09-10'),
    );
    assert.deepEqual(result.sources, []);
    assert.equal(result.empty, true);
  });

  test('answerBox is included, ordered first, and blocklist-checked', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('what was the US unemployment rate in June 2024', '2024-09-10'));
    assert.equal(result.empty, false);
    assert.equal(result.sources[0]?.url, 'https://www.bls.gov/news.release/empsit.nr0.htm');
    assert.equal(result.sources[0]?.title, 'United States Unemployment Rate — June 2024');
  });

  test('knowledgeGraph is included and blocklist-checked', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('who is the current Federal Reserve chair', '2024-09-10'));
    assert.equal(result.empty, false);
    const kgSource = result.sources.find((s) => s.title === 'Jerome Powell');
    assert.ok(kgSource, 'expected the knowledgeGraph entry to be present');
    assert.equal(kgSource?.url, 'https://www.federalreserve.gov/aboutthefed/bios/board/powell.htm');
  });

  test('answerBox, then knowledgeGraph, then organic — in that order', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(
      query('the federal minimum wage has not increased since 2009', '2024-09-10'),
    );
    assert.equal(result.sources.length, 4); // answerBox + knowledgeGraph + 2 organic
    assert.equal(result.sources[0]?.url, 'https://www.dol.gov/agencies/whd/minimum-wage'); // answerBox
    assert.equal(result.sources[1]?.url, 'https://www.dol.gov/agencies/whd/flsa'); // knowledgeGraph
    assert.equal(result.sources[2]?.url, 'https://www.dol.gov/agencies/whd/minimum-wage/history'); // organic[0]
    assert.equal(result.sources[3]?.url, 'https://www.reuters.com/world/us/minimum-wage-stagnant-2009-2024/');
  });

  test('date cutoff drops sources published more than a year after the event', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('the debt ceiling deal passed in the summer of 2023', '2023-06-01'));
    assert.equal(result.empty, false);
    assert.equal(result.sources.length, 2);
    const urls = result.sources.map((s) => s.url);
    assert.equal(urls.includes('https://www.congress.gov/bill/118th-congress/house-bill/3746'), true);
    assert.equal(urls.includes('https://www.reuters.com/world/us/debt-ceiling-signed-2023-06-03/'), true);
    assert.equal(urls.includes('https://www.reuters.com/world/us/debt-ceiling-anniversary-retrospective-2025-06-03/'), false);
    assert.equal(urls.includes('https://apnews.com/article/debt-ceiling-retrospective-2025'), false);
  });

  test('a claim with no search results at all yields empty: true', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('a claim with no usable search results at all', '2024-09-10'));
    assert.deepEqual(result.sources, []);
    assert.equal(result.empty, true);
  });

  test('top-SOURCES_KEPT organic filtering: a 5-result fixture is capped and order-preserved', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('GDP growth reached 3 percent in the third quarter', '2024-09-10'));
    assert.equal(result.sources.length, SOURCES_KEPT);
    assert.equal(result.sources[0]?.url, 'https://www.bea.gov/news/2024/gross-domestic-product-third-quarter-2024');
    assert.equal(result.sources[3]?.url, 'https://www.wsj.com/economy/central-banking/gdp-q3-2024-growth-rate');
    // 5th organic result in the fixture must have been dropped by the SOURCES_KEPT cap.
    assert.equal(result.sources.some((s) => s.publisher === 'CBS News'), false);
  });

  test('no source is ever given a bias_rating (the placeholder map is gone); publisher names still resolve', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('inflation peaked at 9.1 percent in 2022', '2024-09-10'));
    assert.ok(result.sources.length > 0);
    for (const s of result.sources) assert.equal(s.bias_rating, undefined, s.url);
    assert.equal(result.sources.find((s) => s.url === 'https://www.bls.gov/cpi/')?.publisher, 'U.S. Bureau of Labor Statistics');

    const gdp = await retriever.retrieve(query('GDP growth reached 3 percent in the third quarter', '2024-09-10'));
    const bea = gdp.sources.find((s) => s.url.includes('bea.gov'));
    assert.equal(bea?.publisher, 'bea.gov'); // falls back to bare hostname
  });

  test('every organic source carries its search snippet as evidence text', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('inflation peaked at 9.1 percent in 2022', '2024-09-10'));
    assert.equal(
      result.sources[0]?.snippet,
      'The Consumer Price Index for All Urban Consumers rose 9.1 percent over the 12 months ending June 2022.',
    );
    for (const s of result.sources) assert.ok(s.snippet && s.snippet.length > 0, `${s.url} has no snippet`);
  });

  test('answerBox and knowledgeGraph text becomes the snippet of their sources', () => {
    const result = buildRetrievalResult(
      {
        answerBox: { answer: '3.6%', snippet: 'The unemployment rate was 3.6% in January 2020.', title: 'Rate', link: 'https://www.bls.gov/a' },
        knowledgeGraph: { title: 'Powell', description: 'Jerome Powell is the chair of the Federal Reserve.', descriptionLink: 'https://www.federalreserve.gov/p' },
      },
      query('claim'),
      blocklist,
    );
    assert.equal(result.sources[0]?.snippet, 'The unemployment rate was 3.6% in January 2020.'); // already contains the answer
    assert.equal(result.sources[1]?.snippet, 'Jerome Powell is the chair of the Federal Reserve.');

    const answerOnly = buildRetrievalResult(
      { answerBox: { answer: '3.6%', snippet: 'Rate in January 2020.', link: 'https://www.bls.gov/a' } },
      query('claim'),
      blocklist,
    );
    assert.equal(answerOnly.sources[0]?.snippet, '3.6% — Rate in January 2020.');
  });

  test('a blocklisted source is dropped together with its snippet', () => {
    const result = buildRetrievalResult(
      { organic: [{ link: 'https://www.breitbart.com/x', title: 'X', snippet: 'Partisan text that must not reach a lens.' }] },
      query('claim'),
      blocklist,
    );
    assert.deepEqual(result, { sources: [], empty: true });
  });

  test('a source with no snippet is kept as a source but carries no evidence text', () => {
    const result = buildRetrievalResult({ organic: [{ link: 'https://www.bls.gov/x', title: 'X' }] }, query('claim'), blocklist);
    assert.equal(result.sources.length, 1);
    assert.equal('snippet' in (result.sources[0] ?? {}), false);
  });
});

// ── capSnippet ────────────────────────────────────────────────────────────────

describe('capSnippet', () => {
  test('collapses whitespace and passes short text through', () => {
    assert.equal(capSnippet('  rose   9.1\n percent '), 'rose 9.1 percent');
  });

  test('empty, whitespace-only and missing become undefined', () => {
    assert.equal(capSnippet(''), undefined);
    assert.equal(capSnippet('   '), undefined);
    assert.equal(capSnippet(undefined), undefined);
    assert.equal(capSnippet(null), undefined);
  });

  test('caps at MAX_SNIPPET_CHARS on a word boundary without appending anything', () => {
    const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
    const capped = capSnippet(long);
    assert.ok(capped !== undefined);
    assert.ok(capped.length <= MAX_SNIPPET_CHARS);
    assert.ok(long.startsWith(capped), 'capped text must be a prefix of the original');
    assert.equal(capped.endsWith('…'), false);
    assert.equal(/word\d+$/.test(capped), true);
    // Cut on a word boundary: the next original char is a space.
    assert.equal(long[capped.length], ' ');
  });
});

describe('Serper snippets', () => {
  test('are capped at MAX_SNIPPET_CHARS', () => {
    const long = 'inflation '.repeat(200);
    const result = buildRetrievalResult({ organic: [{ link: 'https://www.bls.gov/x', snippet: long }] }, query('claim'), blocklist);
    assert.ok((result.sources[0]?.snippet?.length ?? 0) <= MAX_SNIPPET_CHARS);
  });
});

describe('FixtureRetriever replay', () => {

  test('is deterministic — repeated calls for the same claim return equal results', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const first = await retriever.retrieve(query('inflation peaked at 9.1 percent in 2022', '2024-09-10'));
    const second = await retriever.retrieve(query('inflation peaked at 9.1 percent in 2022', '2024-09-10'));
    assert.deepEqual(first, second);
  });

  test('an unknown claim (no fixture) is reported as empty rather than throwing', async () => {
    const retriever = new FixtureRetriever(blocklist);
    const result = await retriever.retrieve(query('a claim with no fixture at all'));
    assert.deepEqual(result, { sources: [], empty: true });
  });

  test('a missing fixture file fails loudly', () => {
    assert.throws(() => new FixtureRetriever(blocklist, '/nonexistent/path/serper-responses.json'), /could not read fixtures/);
  });
});

// ── SerperRetriever ───────────────────────────────────────────────────────────

describe('SerperRetriever', () => {
  function fakeFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
    return impl as unknown as typeof fetch;
  }

  test('sends the claim as the query, in English, with the API key header', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const raw: RawSerperResponse = {
      organic: [{ link: 'https://www.reuters.com/x', title: 'X', snippet: 'Y', date: '2024-01-01' }],
    };
    const retriever = new SerperRetriever({
      apiKey: 'test-key',
      blocklist,
      fetchImpl: fakeFetch(async (url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return new Response(JSON.stringify(raw), { status: 200 });
      }),
    });

    const result = await retriever.retrieve(query('some claim'));

    assert.equal(capturedUrl, 'https://google.serper.dev/search');
    assert.equal((capturedInit?.headers as Record<string, string>)['X-API-KEY'], 'test-key');
    const body = JSON.parse(capturedInit?.body as string) as Record<string, unknown>;
    assert.equal(body['q'], 'some claim');
    assert.equal(body['gl'], 'us');
    assert.equal(body['hl'], 'en');
    assert.equal(result.sources.length, 1);
  });

  test('retries on failure and eventually returns an empty result rather than throwing', async () => {
    let calls = 0;
    const retriever = new SerperRetriever({
      apiKey: 'test-key',
      blocklist,
      retries: 2,
      fetchImpl: fakeFetch(async () => {
        calls++;
        throw new Error('network down');
      }),
    });

    const result = await retriever.retrieve(query('some claim'));

    assert.equal(calls, 3); // 1 initial attempt + 2 retries
    assert.deepEqual(result, { sources: [], empty: true });
  });

  test('a non-OK HTTP response is treated as a failure and retried', async () => {
    let calls = 0;
    const retriever = new SerperRetriever({
      apiKey: 'test-key',
      blocklist,
      retries: 0,
      fetchImpl: fakeFetch(async () => {
        calls++;
        return new Response('server error', { status: 500 });
      }),
    });

    const result = await retriever.retrieve(query('some claim'));
    assert.equal(calls, 1);
    assert.deepEqual(result, { sources: [], empty: true });
  });
});

describe('SerperRetriever — evidence text and the deadline', () => {
  function fakeFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
    return impl as unknown as typeof fetch;
  }

  test('end to end through fetch: organic, answerBox and knowledgeGraph sources all carry their snippet', async () => {
    const raw: RawSerperResponse = {
      answerBox: { answer: '3.6%', snippet: 'The unemployment rate was 3.6% in January 2020.', title: 'Rate', link: 'https://www.bls.gov/a' },
      knowledgeGraph: { title: 'Jerome Powell', description: 'Jerome Powell is the chair of the Federal Reserve.', descriptionLink: 'https://www.federalreserve.gov/p' },
      organic: [
        { link: 'https://www.reuters.com/x', title: 'X', snippet: 'Unemployment held at a 50-year low.', date: '2024-01-01' },
        { link: 'https://www.npr.org/y', title: 'Y' },
      ],
    };
    const retriever = new SerperRetriever({
      apiKey: 'k',
      blocklist,
      fetchImpl: fakeFetch(async () => new Response(JSON.stringify(raw), { status: 200 })),
    });

    const result = await retriever.retrieve(query('unemployment', '2024-09-10'));

    assert.deepEqual(
      result.sources.map((s) => [s.url, s.snippet]),
      [
        ['https://www.bls.gov/a', 'The unemployment rate was 3.6% in January 2020.'],
        ['https://www.federalreserve.gov/p', 'Jerome Powell is the chair of the Federal Reserve.'],
        ['https://www.reuters.com/x', 'Unemployment held at a 50-year low.'],
        ['https://www.npr.org/y', undefined],
      ],
    );
  });

  test('a hung request is cut off at the deadline with a RetrievalTimeoutError, and the fetch is aborted', async () => {
    let aborted = false;
    const retriever = new SerperRetriever({
      apiKey: 'k',
      blocklist,
      timeoutMs: 30,
      fetchImpl: fakeFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
      ),
    });

    const started = Date.now();
    await assert.rejects(() => retriever.retrieve(query('some claim')), (err: unknown) => {
      assert.ok(err instanceof RetrievalTimeoutError);
      assert.match((err as Error).message, /serper search exceeded its 30 ms retrieval deadline/);
      return true;
    });
    assert.ok(Date.now() - started < 1_000);
    assert.equal(aborted, true, 'the request does not keep running after the deadline');
  });

  test('retries share the one deadline: a failing endpoint with a long backoff times out rather than retrying forever', async () => {
    let calls = 0;
    const retriever = new SerperRetriever({
      apiKey: 'k',
      blocklist,
      timeoutMs: 40,
      retries: 5,
      backoffMs: 1_000,
      fetchImpl: fakeFetch(async () => {
        calls++;
        throw new Error('network down');
      }),
    });
    await assert.rejects(() => retriever.retrieve(query('c')), RetrievalTimeoutError);
    assert.equal(calls, 1, 'the first attempt failed, then the deadline hit during the backoff');
  });

  test('a fast failure still ends as an empty result, not an error (unchanged)', async () => {
    const retriever = new SerperRetriever({
      apiKey: 'k',
      blocklist,
      retries: 1,
      backoffMs: 1,
      fetchImpl: fakeFetch(async () => new Response('boom', { status: 503 })),
    });
    assert.deepEqual(await retriever.retrieve(query('c')), { sources: [], empty: true });
  });
});

// ── NativeSearchRetriever ──────────────────────────────────────────────────────
//
// The evidence below is shaped like the response measured on 2026-10-13 for
// web_search_20250305 + plain text: web_search_tool_result results (title, url,
// page_age) and web_search_result_location citations on the text blocks carrying
// `cited_text`. No call is made; the fake scripts what extractWebSearchEvidence lifts.

describe('NativeSearchRetriever', () => {
  const hit = (url: string, title: string, page_age?: string): WebSearchHit => ({
    url,
    title,
    ...(page_age ? { page_age } : {}),
  });
  const cite = (url: string, cited_text: string, title?: string): WebSearchCitation => ({
    url,
    cited_text,
    ...(title ? { title } : {}),
  });
  const scripted = (results: WebSearchHit[], citations: WebSearchCitation[] = []): ScriptedSearchResponse => ({
    type: 'success',
    evidence: { results, citations },
  });
  const fakeWith = (...responses: ScriptedSearchResponse[]): FakeLlmClient => {
    const fake = new FakeLlmClient();
    fake.pushSearch(...responses);
    return fake;
  };

  test('asks for one cited search on the older tool: low effort, thinking off, small cap, no structured output', async () => {
    const fake = fakeWith(scripted([]));
    const retriever = new NativeSearchRetriever({ llm: fake, blocklist });

    await retriever.retrieve(query('some claim', '2024-09-10'));

    assert.equal(fake.searchCalls.length, 1);
    assert.equal(fake.callCount, 0, 'the structured path is not used at all');
    const call = fake.searchCalls[0]!;
    assert.equal(call.model, SONNET_5);
    assert.equal(call.effort, 'low');
    assert.deepEqual(call.thinking, { type: 'disabled' });
    assert.equal(call.webSearch.maxUses, 1);
    assert.ok(call.maxTokens <= 1024, `maxTokens ${call.maxTokens} should be small`);
    assert.equal('outputSchema' in call, false);
    assert.equal(call.signal instanceof AbortSignal, true);
  });

  test('max_uses and effort are constructor options', async () => {
    const fake = fakeWith(scripted([]));
    await new NativeSearchRetriever({ llm: fake, blocklist, maxUses: 3, effort: 'medium', maxTokens: 300 }).retrieve(query('c'));
    const call = fake.searchCalls[0]!;
    assert.equal(call.webSearch.maxUses, 3);
    assert.equal(call.effort, 'medium');
    assert.equal(call.maxTokens, 300);
  });

  test('passes blocked_domains derived from the published blocklist artifact', async () => {
    const fake = fakeWith(scripted([]));
    await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('some claim'));
    assert.deepEqual(
      [...(fake.searchCalls[0]!.webSearch.blockedDomains ?? [])].sort(),
      [...blocklist.entries.map((e) => e.domain)].sort(),
    );
  });

  test('the prompt carries the claim and the event date, and asks for cited statements, not a verdict', async () => {
    const fake = fakeWith(scripted([]));
    await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('inflation hit 9.1 percent', '2024-09-10'));
    const prompt = String(fake.searchCalls[0]!.messages[0]!.content);
    assert.match(prompt, /inflation hit 9\.1 percent/);
    assert.match(prompt, /2024-09-10/);
    assert.match(prompt, /Ground each statement in a different source/);
    assert.match(prompt, /no verdict/i);
  });

  test('sources come only from citations: one per cited URL, snippet is the verbatim cited text, title from the citation, publisher from the host', async () => {
    const fake = fakeWith(
      scripted(
        [
          hit('https://www.bls.gov/cpi/', 'Consumer Price Index (search title)', 'June 14, 2024'),
          hit('https://www.reuters.com/world/example', 'Example'),
          hit('https://www.npr.org/uncited', 'Searched but never cited'),
        ],
        [
          cite('https://www.bls.gov/cpi/', 'rose 9.1 percent over the 12 months ending June 2022', 'Consumer Price Index Summary'),
          cite('https://www.reuters.com/world/example', 'the largest annual increase since November 1981', 'Reuters Example'),
          cite('https://www.bls.gov/cpi/', 'then eased through 2023'),
        ],
      ),
    );

    const result = await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('inflation hit 9.1 percent', '2024-09-10'));

    assert.equal(result.empty, false);
    assert.deepEqual(
      result.sources.map((s) => s.url),
      ['https://www.bls.gov/cpi/', 'https://www.reuters.com/world/example'],
      'the uncited result is not a source',
    );
    const bls = result.sources[0]!;
    assert.equal(bls.snippet, 'rose 9.1 percent over the 12 months ending June 2022 … then eased through 2023');
    assert.equal(bls.title, 'Consumer Price Index Summary');
    assert.equal(bls.publisher, 'U.S. Bureau of Labor Statistics');
    assert.equal(bls.published, 'June 14, 2024');
    assert.equal(result.sources[1]!.publisher, 'Reuters');
    assert.equal(result.sources[1]!.snippet, 'the largest annual increase since November 1981');
  });

  test('a quote lifted from the produced snippet passes the panel quote gate', async () => {
    const fake = fakeWith(
      scripted([hit('https://www.bls.gov/cpi/', 'CPI')], [cite('https://www.bls.gov/cpi/', 'rose 9.1 percent over the 12 months ending June 2022')]),
    );
    const { sources } = await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('c'));
    const defects: unknown[] = [];
    const receipt = verifyLensEvidence(
      'sourcing',
      { evidence_source: 1, evidence_quote: 'rose 9.1 percent over the 12 months' },
      sources,
      'inflation hit 9.1 percent',
      (d) => defects.push(d),
    );
    assert.deepEqual(receipt, { source_index: 0, quote: 'rose 9.1 percent over the 12 months' });
    assert.deepEqual(defects, []);
  });

  test('the title falls back to the search result title when the citation has none', async () => {
    const fake = fakeWith(scripted([hit('https://www.bls.gov/x', 'Search Title')], [cite('https://www.bls.gov/x', 'text')]));
    const result = await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('c'));
    assert.equal(result.sources[0]?.title, 'Search Title');
  });

  test('a citation counts even when its URL is not in the result list (it is API-attached, not model-typed); it just has no date', async () => {
    const fake = fakeWith(scripted([], [cite('https://www.bls.gov/only-cited', 'cited text', 'T')]));
    const result = await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('c', '2024-09-10'));
    assert.deepEqual(result.sources.map((s) => s.url), ['https://www.bls.gov/only-cited']);
    assert.equal(result.sources[0]?.published, undefined);
  });

  test('the date cutoff uses the result list page_age: a source published more than a year after the event is dropped', async () => {
    const fake = fakeWith(
      scripted(
        [hit('https://www.reuters.com/world/example', 'Example', '2024-01-01'), hit('https://www.reuters.com/world/late', 'Too Late', '2026-01-01')],
        [cite('https://www.reuters.com/world/example', 'on time text'), cite('https://www.reuters.com/world/late', 'retrospective text')],
      ),
    );
    const result = await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('c', '2024-06-01'));
    assert.deepEqual(result.sources.map((s) => s.url), ['https://www.reuters.com/world/example']);
  });

  test('filters out a blocklisted cited source even if the search returns one anyway (defense in depth)', async () => {
    const fake = fakeWith(
      scripted([hit('https://www.breitbart.com/x', 'X')], [cite('https://www.breitbart.com/x', 'Partisan text.')]),
    );
    const result = await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('c'));
    assert.deepEqual(result, { sources: [], empty: true });
  });

  test('capped at SOURCES_KEPT, in the order first cited', () => {
    const urls = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => `https://www.bls.gov/${x}`);
    const result = buildNativeSearchResult(
      { results: urls.map((u) => hit(u, u)), citations: [urls[4]!, urls[1]!, urls[5]!, urls[0]!, urls[2]!, urls[3]!].map((u) => cite(u, `text ${u}`)) },
      query('claim'),
      blocklist,
    );
    assert.equal(result.sources.length, SOURCES_KEPT);
    assert.deepEqual(result.sources.map((s) => s.url), [urls[4], urls[1], urls[5], urls[0]]);
  });

  test('duplicate excerpts are not repeated, and URL variants (host case, trailing slash, fragment) merge into one source', () => {
    const result = buildNativeSearchResult(
      {
        results: [hit('https://WWW.bls.gov/cpi/', 'CPI')],
        citations: [cite('https://www.bls.gov/cpi', 'first excerpt'), cite('https://www.bls.gov/cpi#top', 'second excerpt'), cite('https://www.bls.gov/cpi', 'first excerpt')],
      },
      query('claim'),
      blocklist,
    );
    assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0]?.snippet, 'first excerpt … second excerpt');
  });

  test('searched but nothing cited: empty — a headline is not evidence', async () => {
    const fake = fakeWith(scripted([hit('https://www.bls.gov/x', 'X'), hit('https://www.npr.org/y', 'Y')], []));
    const result = await new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('c'));
    assert.deepEqual(result, { sources: [], empty: true });
  });

  test('no evidence at all yields empty: true', () => {
    assert.deepEqual(buildNativeSearchResult(undefined, query('c'), blocklist), { sources: [], empty: true });
  });

  test('a call that outruns the deadline is aborted and throws RetrievalTimeoutError', async () => {
    let signal: AbortSignal | undefined;
    const hung: CitedSearchClient = {
      structuredComplete: () => Promise.reject(new Error('not used')),
      citedSearch: (options) => {
        signal = options.signal;
        return new Promise<CitedSearchResult>(() => {});
      },
    };
    const retriever = new NativeSearchRetriever({ llm: hung, blocklist, timeoutMs: 30 });

    await assert.rejects(() => retriever.retrieve(query('c')), (err: unknown) => {
      assert.ok(err instanceof RetrievalTimeoutError);
      assert.match((err as Error).message, /native-web-search search exceeded its 30 ms retrieval deadline/);
      return true;
    });
    assert.equal(signal?.aborted, true);
  });

  test('the search call also carries a client-side limit, a beat after the retriever\'s own deadline', async () => {
    const fake = fakeWith(scripted([hit('https://www.bls.gov/x', 'X')], [cite('https://www.bls.gov/x', 'The rate was 4.1 percent in June.', 'X')]));
    await new NativeSearchRetriever({ llm: fake, blocklist, timeoutMs: 7000 }).retrieve(query('c'));
    assert.equal(fake.searchCalls[0]!.timeoutMs, 7500);
  });

  test('an API error propagates (the track logs it as retrieval_error)', async () => {
    const fake = fakeWith({ type: 'error', error: new Error('overloaded') });
    await assert.rejects(() => new NativeSearchRetriever({ llm: fake, blocklist }).retrieve(query('c')), /overloaded/);
  });

  test('through the meter: the call and its search are counted', async () => {
    const fake = fakeWith({
      type: 'success',
      evidence: { results: [], citations: [] },
      usage: { input_tokens: 14_009, output_tokens: 250 },
      searches: 1,
    });
    const metered = new MeteredLlmClient(fake);
    await new NativeSearchRetriever({ llm: metered, blocklist }).retrieve(query('c'));
    assert.equal(metered.totalCalls, 1);
    assert.equal(metered.totalSearches, 1);
    assert.equal(metered.totalTokens, 14_259);
  });
});

// ── chooseRetriever ───────────────────────────────────────────────────────────

describe('chooseRetriever', () => {
  test('no flag: Serper when its key is set, native when not, and the reason says which', () => {
    assert.deepEqual(chooseRetriever(undefined, true), { kind: 'serper', reason: 'default: SERPER_API_KEY is set' });
    const native = chooseRetriever(undefined, false);
    assert.equal(native.kind, 'native');
    assert.match(native.reason, /no SERPER_API_KEY/);
  });

  test('an explicit flag always wins, key or no key', () => {
    assert.equal(chooseRetriever('native', true).kind, 'native');
    assert.equal(chooseRetriever('serper', false).kind, 'serper');
    assert.equal(chooseRetriever('fixture', true).kind, 'fixture');
    assert.match(chooseRetriever('native', true).reason, /--retriever native given/);
  });

  test('an unknown value is an error, not a silent fallback to native', () => {
    assert.throws(() => chooseRetriever('bing', true), /--retriever must be serper, native or fixture/);
  });
});
