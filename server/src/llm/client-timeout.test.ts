// ── Time limits on model calls ─────────────────────────────────────────────────
//
// No network and no key: AnthropicLlmClient is given a scripted `fetch` as its transport.
// What is tested is what the client adds to the SDK: a cap on server-requested retry
// delays, a per-attempt limit, and a hard limit on the whole call (retries and a stalled
// response body included). The failure being guarded against is a call that waits forever.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  AnthropicLlmClient,
  callDeadline,
  capRetryAfter,
  DEFAULT_LLM_TIMEOUTS,
  HAIKU_4_5,
  LlmTimeoutError,
  SONNET_5,
  type LlmTimers,
} from './index.ts';

const MESSAGE = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: HAIKU_4_5,
  content: [{ type: 'text', text: '{"ok":true}' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

function okResponse(): Response {
  return new Response(JSON.stringify(MESSAGE), { status: 200, headers: { 'content-type': 'application/json' } });
}

function rateLimited(headers: Record<string, string>): Response {
  return new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }), {
    status: 429,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** A transport that never answers, but, like a real one, rejects when its request is aborted. */
function stalledFetch(): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fn: typeof fetch = (_input, init) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  };
  return { fetch: fn, calls: () => calls };
}

const CALL = {
  model: HAIKU_4_5,
  messages: [{ role: 'user' as const, content: 'hi' }],
  maxTokens: 64,
  outputSchema: { name: 'ok', schema: { type: 'object' } },
};

function client(overrides: ConstructorParameters<typeof AnthropicLlmClient>[0]): AnthropicLlmClient {
  return new AnthropicLlmClient({ apiKey: 'test-key', ...overrides });
}

describe('capRetryAfter', () => {
  test('shortens a retry-after of an hour to the cap and leaves one header, in ms', async () => {
    const out = capRetryAfter(rateLimited({ 'retry-after': '3600' }), 2_000);
    assert.equal(out.status, 429);
    assert.equal(out.headers.get('retry-after'), null);
    assert.equal(out.headers.get('retry-after-ms'), '2000');
    assert.match(await out.text(), /rate_limit_error/, 'the body is carried over');
  });

  test('caps retry-after-ms too, which the SDK reads first', () => {
    const out = capRetryAfter(rateLimited({ 'retry-after-ms': '600000', 'retry-after': '1' }), 2_000);
    assert.equal(out.headers.get('retry-after-ms'), '2000');
    assert.equal(out.headers.get('retry-after'), null);
  });

  test('caps an HTTP-date retry-after', () => {
    const now = Date.parse('2026-10-13T12:00:00Z');
    const out = capRetryAfter(rateLimited({ 'retry-after': 'Tue, 13 Oct 2026 14:00:00 GMT' }), 2_000, () => now);
    assert.equal(out.headers.get('retry-after-ms'), '2000');
  });

  test('a delay under the cap, a response with no retry header and a success are returned untouched', () => {
    const short = rateLimited({ 'retry-after': '1' });
    assert.equal(capRetryAfter(short, 2_000), short);
    const none = rateLimited({});
    assert.equal(capRetryAfter(none, 2_000), none);
    const ok = okResponse();
    assert.equal(capRetryAfter(ok, 2_000), ok);
  });
});

describe('AnthropicLlmClient time limits', () => {
  test('a retry-after of an hour does not hold the call: it is capped and the retry goes out', async () => {
    const calls: number[] = [];
    const scripted: typeof fetch = async () => {
      calls.push(Date.now());
      return calls.length === 1 ? rateLimited({ 'retry-after': '3600' }) : okResponse();
    };
    const llm = client({ fetch: scripted, maxRetryAfterMs: 5, maxRetries: 2 });

    const started = Date.now();
    const result = await llm.structuredComplete<{ ok: boolean }>({ ...CALL, timeoutMs: 5_000 });

    assert.deepEqual(result.data, { ok: true });
    assert.equal(calls.length, 2, 'the rate-limited attempt was retried exactly once');
    assert.ok(Date.now() - started < 2_000, 'it waited the capped delay, not an hour');
  });

  test('the total limit spans retries: a server that keeps saying "retry" ends in an LlmTimeoutError', async () => {
    let attempts = 0;
    const scripted: typeof fetch = async () => {
      attempts++;
      return rateLimited({ 'retry-after-ms': '50' });
    };
    // Ten retries at 50 ms each is far past the 120 ms the whole call is allowed.
    const llm = client({ fetch: scripted, maxRetryAfterMs: 50, maxRetries: 10 });

    await assert.rejects(
      llm.structuredComplete({ ...CALL, timeoutMs: 120 }),
      (err: unknown) => err instanceof LlmTimeoutError && err.scope === 'call' && err.timeoutMs === 120,
    );
    assert.ok(attempts >= 1 && attempts < 10, `gave up part-way through the retries (${attempts} attempts)`);
  });

  test('a transport that never answers ends in an LlmTimeoutError at the call limit, and the request is aborted', async () => {
    const stalled = stalledFetch();
    const llm = client({ fetch: stalled.fetch, maxRetries: 0 });

    const started = Date.now();
    await assert.rejects(llm.structuredComplete({ ...CALL, timeoutMs: 60 }), LlmTimeoutError);
    assert.ok(Date.now() - started < 2_000);
    assert.equal(stalled.calls(), 1);
  });

  test('a response whose body stalls after the headers is bounded too (the SDK arms no timer for that)', async () => {
    const stallingBody: typeof fetch = async () =>
      new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    const llm = client({ fetch: stallingBody, maxRetries: 0 });

    await assert.rejects(llm.structuredComplete({ ...CALL, timeoutMs: 60 }), LlmTimeoutError);
  });

  test('one attempt that overruns its own limit is reported as an attempt-scoped timeout', async () => {
    const stalled = stalledFetch();
    const llm = client({ fetch: stalled.fetch, maxRetries: 0, timeoutMs: 5_000 });

    await assert.rejects(
      llm.structuredComplete({ ...CALL, attemptTimeoutMs: 40 }),
      (err: unknown) => err instanceof LlmTimeoutError && err.scope === 'attempt' && err.timeoutMs === 40,
    );
  });

  test('a per-call limit overrides the client default, in either direction', async () => {
    const stalled = stalledFetch();
    const slowDefault = client({ fetch: stalled.fetch, maxRetries: 0, timeoutMs: 60_000 });
    const started = Date.now();
    await assert.rejects(slowDefault.structuredComplete({ ...CALL, timeoutMs: 40 }), LlmTimeoutError);
    assert.ok(Date.now() - started < 2_000, 'the 40 ms per-call limit won over the 60 s default');

    const fastDefault = client({ fetch: async () => okResponse(), timeoutMs: 1 });
    const ok = await fastDefault.structuredComplete<{ ok: boolean }>({ ...CALL, timeoutMs: 5_000 });
    assert.equal(ok.data.ok, true, 'a generous per-call limit let a call through that the default would not');
  });

  test('citedSearch is bounded too, and still honours the caller\'s own abort signal', async () => {
    const stalled = stalledFetch();
    const llm = client({ fetch: stalled.fetch, maxRetries: 0 });
    const search = {
      model: SONNET_5,
      effort: 'low' as const,
      maxTokens: 64,
      messages: [{ role: 'user' as const, content: 'find' }],
      webSearch: { maxUses: 1 },
    };

    await assert.rejects(llm.citedSearch({ ...search, timeoutMs: 40 }), LlmTimeoutError);

    const controller = new AbortController();
    const aborted = llm.citedSearch({ ...search, timeoutMs: 5_000, signal: controller.signal });
    controller.abort();
    await assert.rejects(aborted, (err: unknown) => !(err instanceof LlmTimeoutError));
  });

  test('every call has a limit: zero, negative and non-finite are refused, never read as "none"', async () => {
    const llm = client({ fetch: async () => okResponse() });
    await assert.rejects(llm.structuredComplete({ ...CALL, timeoutMs: 0 }), /positive number of milliseconds/);
    await assert.rejects(llm.structuredComplete({ ...CALL, timeoutMs: Number.POSITIVE_INFINITY }), /positive number/);
    assert.throws(() => client({ timeoutMs: -1 }), /positive number/);
    assert.ok(DEFAULT_LLM_TIMEOUTS.totalMs > 0 && Number.isFinite(DEFAULT_LLM_TIMEOUTS.totalMs));
  });
});

describe('callDeadline with injected timers', () => {
  function fakeTimers(): { timers: LlmTimers; fire: () => void; cleared: () => boolean; armedMs: () => number } {
    let callback: (() => void) | undefined;
    let ms = 0;
    let cleared = false;
    return {
      timers: {
        setTimeout: (fn, delay) => {
          callback = fn;
          ms = delay;
          return 'handle';
        },
        clearTimeout: () => {
          cleared = true;
        },
      },
      fire: () => callback?.(),
      cleared: () => cleared,
      armedMs: () => ms,
    };
  }

  test('rejects with LlmTimeoutError when the timer fires, aborting the request signal, without waiting', async () => {
    const fake = fakeTimers();
    let signal: AbortSignal | undefined;
    const pending = callDeadline(
      8_000,
      (s) => {
        signal = s;
        return new Promise<never>(() => {});
      },
      { timers: fake.timers },
    );
    assert.equal(fake.armedMs(), 8_000);
    assert.equal(signal?.aborted, false);

    fake.fire();
    await assert.rejects(pending, (err: unknown) => err instanceof LlmTimeoutError && err.timeoutMs === 8_000);
    assert.equal(signal?.aborted, true);
  });

  test('a call that finishes in time clears its timer and returns its result', async () => {
    const fake = fakeTimers();
    const out = await callDeadline(8_000, async () => 'done', { timers: fake.timers });
    assert.equal(out, 'done');
    assert.equal(fake.cleared(), true);
  });

  test('a late rejection from the abandoned call is not an unhandled rejection', async () => {
    const fake = fakeTimers();
    let rejectLate: (e: Error) => void = () => {};
    const pending = callDeadline(
      10,
      () => new Promise<never>((_, reject) => (rejectLate = reject)),
      { timers: fake.timers },
    );
    fake.fire();
    await assert.rejects(pending, LlmTimeoutError);
    rejectLate(new Error('the SDK noticed the abort late'));
    await new Promise((r) => setImmediate(r));
  });
});
