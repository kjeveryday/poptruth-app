// ── LLM client tests ──────────────────────────────────────────────────────────
//
// No network, no API key. AnthropicLlmClient itself is not exercised here —
// there is nothing to assert about a real API response without spending money
// — but every guard it shares with FakeLlmClient (assertNoSamplingParamsForSonnet,
// warnIfPrefixTooShortToCache) is exported and tested directly, and
// FakeLlmClient goes through the exact same guards on every call.

import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoSamplingParamsForSonnet,
  CACHE_MINIMUM_TOKENS,
  FakeLlmClient,
  HAIKU_4_5,
  SONNET_5,
  verifyCache,
  warnIfPrefixTooShortToCache,
  type HaikuCallOptions,
  type SonnetCallOptions,
} from './index.ts';

function haikuOptions(overrides: Partial<HaikuCallOptions> = {}): HaikuCallOptions {
  return {
    model: HAIKU_4_5,
    messages: [{ role: 'user', content: 'hello' }],
    maxTokens: 256,
    outputSchema: { name: 'test', schema: { type: 'object' } },
    ...overrides,
  };
}

function sonnetOptions(overrides: Partial<SonnetCallOptions> = {}): SonnetCallOptions {
  return {
    model: SONNET_5,
    effort: 'low',
    messages: [{ role: 'user', content: 'hello' }],
    maxTokens: 256,
    outputSchema: { name: 'test', schema: { type: 'object' } },
    ...overrides,
  };
}

describe('FakeLlmClient', () => {
  test('returns scripted success data and default usage', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: { ok: true } }]);
    const result = await fake.structuredComplete(haikuOptions());
    assert.deepEqual(result.data, { ok: true });
    assert.equal(result.model, HAIKU_4_5);
    assert.equal(result.usage.input_tokens, 0);
    assert.equal(result.usage.output_tokens, 0);
    assert.equal(result.stopReason, 'end_turn');
  });

  test('honors scripted usage and stopReason overrides', async () => {
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { ok: true },
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
        stopReason: 'max_tokens',
      },
    ]);
    const result = await fake.structuredComplete(haikuOptions());
    assert.equal(result.usage.cache_read_input_tokens, 3);
    assert.equal(result.stopReason, 'max_tokens');
  });

  test('throws a scripted error', async () => {
    const fake = new FakeLlmClient([{ type: 'error', error: new Error('boom') }]);
    await assert.rejects(() => fake.structuredComplete(haikuOptions()), /boom/);
  });

  test('throws when no scripted response is queued', async () => {
    const fake = new FakeLlmClient([]);
    await assert.rejects(() => fake.structuredComplete(haikuOptions()), /no scripted response/);
  });

  test('records every call for later assertion (calls / callCount)', async () => {
    const fake = new FakeLlmClient([
      { type: 'success', data: 1 },
      { type: 'success', data: 2 },
    ]);
    assert.equal(fake.callCount, 0);
    await fake.structuredComplete(haikuOptions());
    await fake.structuredComplete(sonnetOptions());
    assert.equal(fake.callCount, 2);
    assert.equal(fake.calls[0]!.model, HAIKU_4_5);
    assert.equal(fake.calls[1]!.model, SONNET_5);
  });

  test('push() queues additional responses without clearing existing ones', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: 'first' }]);
    fake.push({ type: 'success', data: 'second' });
    assert.equal((await fake.structuredComplete(haikuOptions())).data, 'first');
    assert.equal((await fake.structuredComplete(haikuOptions())).data, 'second');
  });
});

describe('sampling params cannot reach Sonnet 5', () => {
  test('assertNoSamplingParamsForSonnet is a no-op for Haiku', () => {
    // Haiku is allowed to carry temperature (CLAUDE.md) — this must not throw.
    assert.doesNotThrow(() => assertNoSamplingParamsForSonnet(haikuOptions({ temperature: 0.4 })));
  });

  test('assertNoSamplingParamsForSonnet throws when temperature is smuggled onto a Sonnet call', () => {
    // SonnetCallOptions has no `temperature` field, so this can only be built
    // by bypassing the type — exactly the "assembled dynamically" case the
    // runtime guard exists for.
    const dynamic = { ...sonnetOptions(), temperature: 0.7 } as unknown as SonnetCallOptions;
    assert.throws(() => assertNoSamplingParamsForSonnet(dynamic), /rejects sampling parameter "temperature"/);
  });

  test('assertNoSamplingParamsForSonnet throws for top_p and top_k too', () => {
    const withTopP = { ...sonnetOptions(), top_p: 0.9 } as unknown as SonnetCallOptions;
    const withTopK = { ...sonnetOptions(), top_k: 5 } as unknown as SonnetCallOptions;
    assert.throws(() => assertNoSamplingParamsForSonnet(withTopP), /top_p/);
    assert.throws(() => assertNoSamplingParamsForSonnet(withTopK), /top_k/);
  });

  test('FakeLlmClient.structuredComplete rejects a smuggled sampling param before touching the queue', async () => {
    const fake = new FakeLlmClient([{ type: 'success', data: 'should never be reached' }]);
    const dynamic = { ...sonnetOptions(), temperature: 0.7 } as unknown as SonnetCallOptions;
    await assert.rejects(() => fake.structuredComplete(dynamic), /rejects sampling parameter "temperature"/);
    // The guard runs before the call is recorded — a rejected call never
    // reaches whatever "sent a 400 to Sonnet 5" would have meant downstream.
    assert.equal(fake.callCount, 0);
  });
});

describe('verifyCache', () => {
  test('true when cache_read_input_tokens is positive', () => {
    assert.equal(verifyCache({ input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 42 }), true);
  });

  test('false when cache_read_input_tokens is zero', () => {
    assert.equal(verifyCache({ input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 }), false);
  });

  test('false when cache_read_input_tokens is absent — never assume a hit', () => {
    assert.equal(verifyCache({ input_tokens: 1, output_tokens: 1 }), false);
  });
});

describe('cache minimums (CLAUDE.md)', () => {
  test('Haiku 4.5 minimum is 4096 tokens', () => {
    assert.equal(CACHE_MINIMUM_TOKENS[HAIKU_4_5], 4096);
  });

  test('Sonnet 5 minimum is 1024 tokens', () => {
    assert.equal(CACHE_MINIMUM_TOKENS[SONNET_5], 1024);
  });

  test('warns when a caller marks a too-short Haiku prefix cacheable', () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      warnIfPrefixTooShortToCache(
        haikuOptions({ system: [{ type: 'text', text: 'short prefix', cacheable: true }] }),
      );
      assert.equal(warn.mock.calls.length, 1);
      assert.match(String(warn.mock.calls[0]!.arguments[0]), /below the 4096-token minimum/);
    } finally {
      warn.mock.restore();
    }
  });

  test('does not warn when the prefix is not marked cacheable', () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      warnIfPrefixTooShortToCache(haikuOptions({ system: [{ type: 'text', text: 'short prefix' }] }));
      assert.equal(warn.mock.calls.length, 0);
    } finally {
      warn.mock.restore();
    }
  });

  test('does not warn when the cacheable prefix clears the minimum', () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      warnIfPrefixTooShortToCache(
        sonnetOptions({ system: [{ type: 'text', text: 'x'.repeat(4100), cacheable: true }] }),
      );
      assert.equal(warn.mock.calls.length, 0);
    } finally {
      warn.mock.restore();
    }
  });
});
