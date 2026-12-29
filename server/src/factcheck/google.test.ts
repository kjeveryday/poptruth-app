// ── Google Fact Check client tests ─────────────────────────────────────────────
//
// Every test injects fetch. Nothing here touches the network.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FactCheckApiError, GoogleFactCheckClient, parseFactCheckResponse } from './google.ts';

const TEST_KEY = 'fake-test-key';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch that never answers on its own — it only ends when its signal aborts. */
function hangingFetch(calls: string[]): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  }) as typeof fetch;
}

describe('GoogleFactCheckClient request', () => {
  test('builds the documented URL: query, languageCode, pageSize, key', () => {
    const client = new GoogleFactCheckClient({ apiKey: TEST_KEY });
    const url = new URL(client.buildUrl({ query: 'jobs & "growth" 200,000' }));
    assert.equal(url.origin + url.pathname, 'https://factchecktools.googleapis.com/v1alpha1/claims:search');
    assert.equal(url.searchParams.get('query'), 'jobs & "growth" 200,000');
    assert.equal(url.searchParams.get('languageCode'), 'en');
    assert.equal(url.searchParams.get('pageSize'), '10');
    assert.equal(url.searchParams.get('key'), TEST_KEY);
  });

  test('sends a GET and returns the parsed JSON body', async () => {
    const seen: Array<{ url: string; method: string | undefined }> = [];
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(url), method: init?.method });
        return jsonResponse({ claims: [] });
      }) as typeof fetch,
    });
    const body = await client.search({ query: 'x' });
    assert.deepEqual(body, { claims: [] });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.method, 'GET');
  });
});

describe('GoogleFactCheckClient retry and timeout', () => {
  test('retries once on a 500 and returns the second answer', async () => {
    let n = 0;
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async () => (++n === 1 ? jsonResponse({}, 500) : jsonResponse({ claims: [] }))) as typeof fetch,
    });
    assert.deepEqual(await client.search({ query: 'x' }), { claims: [] });
    assert.equal(n, 2);
  });

  test('retries once on 429', async () => {
    let n = 0;
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async () => (++n === 1 ? jsonResponse({}, 429) : jsonResponse({}))) as typeof fetch,
    });
    await client.search({ query: 'x' });
    assert.equal(n, 2);
  });

  test('gives up after exactly one retry', async () => {
    let n = 0;
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async () => {
        n++;
        return jsonResponse({}, 503);
      }) as typeof fetch,
    });
    await assert.rejects(client.search({ query: 'x' }), (e: unknown) => e instanceof FactCheckApiError && e.status === 503);
    assert.equal(n, 2);
  });

  test('does not retry a 403 (bad key / API not enabled)', async () => {
    let n = 0;
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async () => {
        n++;
        return jsonResponse({ error: { message: 'API not enabled' } }, 403);
      }) as typeof fetch,
    });
    await assert.rejects(client.search({ query: 'x' }), (e: unknown) => e instanceof FactCheckApiError && e.status === 403);
    assert.equal(n, 1);
  });

  test('retries a network error once', async () => {
    let n = 0;
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async () => {
        if (++n === 1) throw new TypeError('fetch failed');
        return jsonResponse({});
      }) as typeof fetch,
    });
    await client.search({ query: 'x' });
    assert.equal(n, 2);
  });

  test('an attempt that hangs is cut off by the attempt timeout', async () => {
    const calls: string[] = [];
    const client = new GoogleFactCheckClient({ apiKey: TEST_KEY, fetchImpl: hangingFetch(calls), attemptTimeoutMs: 30 });
    const started = Date.now();
    await assert.rejects(client.search({ query: 'x' }), FactCheckApiError);
    assert.equal(calls.length, 2, 'a timeout is retried once');
    assert.ok(Date.now() - started < 1000);
  });

  test('the caller signal aborts everything and suppresses the retry', async () => {
    const calls: string[] = [];
    const client = new GoogleFactCheckClient({ apiKey: TEST_KEY, fetchImpl: hangingFetch(calls), attemptTimeoutMs: 5000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(client.search({ query: 'x' }, controller.signal), FactCheckApiError);
    assert.equal(calls.length, 1);
  });

  test('the API key never appears in an error message', async () => {
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async (url: string | URL | Request) => {
        throw new TypeError(`fetch failed for ${String(url)}`);
      }) as typeof fetch,
    });
    await assert.rejects(client.search({ query: 'x' }), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.equal(e.message.includes(TEST_KEY), false);
      return true;
    });
  });

  test('a non-JSON body is an error, not a crash', async () => {
    const client = new GoogleFactCheckClient({
      apiKey: TEST_KEY,
      fetchImpl: (async () => new Response('<html>oops</html>', { status: 200 })) as typeof fetch,
    });
    await assert.rejects(client.search({ query: 'x' }), FactCheckApiError);
  });
});

describe('parseFactCheckResponse', () => {
  const review = {
    publisher: { name: 'Example Fact Desk', site: 'factdesk.example' },
    url: 'https://factdesk.example/a',
    title: 'T',
    reviewDate: '2026-01-01T00:00:00Z',
    textualRating: 'False',
  };

  test('`{}` is the API\'s empty answer: no claims, nothing dropped', () => {
    assert.deepEqual(parseFactCheckResponse({}), { claims: [], dropped: 0 });
  });

  test('parses a well-formed claim', () => {
    const out = parseFactCheckResponse({
      claims: [{ text: ' A claim ', claimant: 'X', claimDate: '2026-01-01T00:00:00Z', claimReview: [review] }],
    });
    assert.equal(out.dropped, 0);
    assert.equal(out.claims[0]?.text, 'A claim');
    assert.equal(out.claims[0]?.claimant, 'X');
    assert.equal(out.claims[0]?.reviews[0]?.rating_text, 'False');
    assert.equal(out.claims[0]?.reviews[0]?.publisher_site, 'factdesk.example');
  });

  test('optional fields become null', () => {
    const out = parseFactCheckResponse({
      claims: [{ text: 'c', claimReview: [{ publisher: { site: 'a.example' }, url: 'https://a.example/x', textualRating: 'True' }] }],
    });
    const r = out.claims[0]?.reviews[0];
    assert.equal(out.claims[0]?.claimant, null);
    assert.equal(r?.title, null);
    assert.equal(r?.review_date, null);
    assert.equal(r?.publisher, 'a.example', 'falls back to the site when there is no name');
  });

  test('drops and counts malformed entries instead of throwing', () => {
    const out = parseFactCheckResponse({
      claims: [
        'garbage',
        { claimReview: [review] }, // no text
        { text: 'no reviews' },
        { text: 'review without rating', claimReview: [{ ...review, textualRating: '' }] },
        { text: 'review without url', claimReview: [{ ...review, url: undefined }] },
        { text: 'good', claimReview: [review] },
      ],
    });
    assert.equal(out.claims.length, 1);
    assert.equal(out.claims[0]?.text, 'good');
    assert.equal(out.dropped, 5);
  });

  test('non-object and non-array bodies are tolerated', () => {
    assert.equal(parseFactCheckResponse(null).claims.length, 0);
    assert.equal(parseFactCheckResponse('x').claims.length, 0);
    assert.deepEqual(parseFactCheckResponse({ claims: 'nope' }), { claims: [], dropped: 1 });
  });
});
