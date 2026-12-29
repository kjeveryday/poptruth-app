// ── Metering — what counts toward the cap, and what the report shows ─────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { FakeLlmClient } from './client.ts';
import { DEFAULT_TOKEN_WEIGHTS, MeteredLlmClient, SpendCapExceededError, type ModelTotals } from './metering.ts';
import { HAIKU_4_5, SONNET_5 } from './models.ts';
import { DEFAULT_PRICES } from './pricing.ts';
import type { CitedSearchOptions, LlmCallOptions } from './types.ts';

const CALL: LlmCallOptions = {
  model: SONNET_5,
  effort: 'low',
  messages: [{ role: 'user', content: 'hi' }],
  maxTokens: 16,
  outputSchema: { name: 'x', schema: { type: 'object' } },
};

function scripted(usage: Array<Partial<import('./types.ts').LlmUsage>>): FakeLlmClient {
  return new FakeLlmClient(usage.map((u) => ({ type: 'success' as const, data: {}, usage: u })));
}

describe('MeteredLlmClient — cache tokens count toward the cap', () => {
  test('a cached call is mostly cache tokens, and the total says so', async () => {
    const client = new MeteredLlmClient(
      scripted([{ input_tokens: 300, output_tokens: 100, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 2_000 }]),
    );
    await client.structuredComplete(CALL);

    // 300*1 + 100*1 + 2000*1.25 + 50000*0.1
    assert.equal(client.totalTokens, 300 + 100 + 2_500 + 5_000);
    assert.equal(client.rawTokens, 300 + 100 + 50_000 + 2_000);
    assert.equal(DEFAULT_TOKEN_WEIGHTS.cache_read, 0.1);
    assert.equal(DEFAULT_TOKEN_WEIGHTS.cache_creation, 1.25);
  });

  test('the cap trips on cache traffic the old input+output count could not see', async () => {
    // Each call reports just 400 "input+output" tokens but writes 20k to the cache. A cap of
    // 30k used to be unreachable by this traffic; weighted, it is spent on the second call.
    const usage = { input_tokens: 300, output_tokens: 100, cache_creation_input_tokens: 20_000 };
    const exceeded: unknown[] = [];
    const client = new MeteredLlmClient(scripted([usage, usage, usage]), {
      maxTokens: 30_000,
      onExceeded: (totals) => exceeded.push(totals),
    });

    await client.structuredComplete(CALL); // 400 + 25_000
    await client.structuredComplete(CALL); // + 25_400 → past the cap
    await assert.rejects(() => client.structuredComplete(CALL), SpendCapExceededError);

    assert.equal(exceeded.length, 1, 'onExceeded fires once');
    assert.ok(client.totalTokens > 30_000);
  });

  test('weights are overridable and apply to the cap', async () => {
    const client = new MeteredLlmClient(scripted([{ input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 1_000 }]), {
      weights: { cache_read: 1, output: 5 },
    });
    await client.structuredComplete(CALL);
    assert.equal(client.totalTokens, 10 + 50 + 1_000);
  });

  test('the report shows cache writes and reads, and what was counted toward the cap', async () => {
    const client = new MeteredLlmClient(
      scripted([{ input_tokens: 300, output_tokens: 100, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 2_000 }]),
    );
    await client.structuredComplete(CALL);

    const report = client.report();
    assert.match(report, /cache write 2,000/);
    assert.match(report, /cache read 50,000/);
    assert.match(report, /counted toward cap 7,900/);
    assert.match(report, /weighted tokens/);
    assert.match(report, /cache read 0\.1/, 'the weights in force are printed, not assumed');
    assert.equal(/\$/.test(report), false, 'no dollar figure anywhere');
  });

  test('a report with no price table has no dollar figure; one with a table has exactly one labelled ESTIMATE', async () => {
    const usage = [{ input_tokens: 1_000_000, output_tokens: 100_000 }];
    const bare = new MeteredLlmClient(scripted(usage));
    await bare.structuredComplete(CALL);
    assert.equal(bare.estimateLine(), null);
    assert.equal(/\$/.test(bare.meterLines().join('\n')), false);

    const priced = new MeteredLlmClient(scripted(usage), { prices: DEFAULT_PRICES });
    await priced.structuredComplete(CALL);
    const line = priced.estimateLine() ?? '';
    // 1M in at 2 + 0.1M out at 10 (the SONNET_5 row of the table) = 3.00
    assert.match(line, /^ESTIMATE ~\$3\.00/);
    assert.match(line, /dated 2026-10-13/);
    assert.match(priced.report(), /ESTIMATE/);
  });

  test('an uncapped meter never throws, and totals accumulate per model', async () => {
    const client = new MeteredLlmClient(scripted([{ input_tokens: 1, output_tokens: 1 }, { input_tokens: 2, output_tokens: 2 }]));
    await client.structuredComplete(CALL);
    await client.structuredComplete(CALL);
    assert.equal(client.totalCalls, 2);
    assert.equal(client.totalTokens, 6);
    assert.equal(client.byModel[SONNET_5]!.calls, 2);
  });
});

describe('MeteredLlmClient — cited searches, per-model lines, and the cap report', () => {
  const SEARCH: CitedSearchOptions = {
    model: SONNET_5,
    effort: 'low',
    maxTokens: 100,
    messages: [{ role: 'user', content: 'q' }],
    webSearch: { maxUses: 1 },
  };
  const evidence = { results: [], citations: [] };

  test('citedSearch is metered: a call, its tokens, and its searches', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch(
      { type: 'success', evidence, usage: { input_tokens: 14_000, output_tokens: 300 }, searches: 1 },
      { type: 'success', evidence, usage: { input_tokens: 10_000, output_tokens: 200 }, searches: 2 },
    );
    const client = new MeteredLlmClient(fake);
    await client.citedSearch(SEARCH);
    await client.citedSearch(SEARCH);
    assert.equal(client.totalCalls, 2);
    assert.equal(client.totalSearches, 3);
    assert.equal(client.byModel[SONNET_5]!.searches, 3);
    assert.equal(client.totalTokens, 14_000 + 300 + 10_000 + 200);
  });

  test('citedSearch is refused once the cap is reached', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch({ type: 'success', evidence, usage: { input_tokens: 500, output_tokens: 0 } });
    const client = new MeteredLlmClient(fake, { maxTokens: 400 });
    await client.citedSearch(SEARCH);
    await assert.rejects(() => client.citedSearch(SEARCH), SpendCapExceededError);
    assert.equal(fake.searchCalls.length, 1, 'the refused call never reached the client');
  });

  test('onExceeded fires as soon as the crossing call lands, once, with the totals', async () => {
    const seen: Array<Readonly<Record<string, ModelTotals>>> = [];
    const under = new MeteredLlmClient(scripted([{ input_tokens: 900, output_tokens: 0 }, { input_tokens: 1, output_tokens: 0 }]), {
      maxTokens: 1_000,
      onExceeded: (t) => seen.push(t),
    });
    await under.structuredComplete(CALL); // 900: under
    await under.structuredComplete(CALL); // 901: still under
    assert.equal(seen.length, 0);

    const over = new MeteredLlmClient(scripted([{ input_tokens: 1_200, output_tokens: 0 }]), {
      maxTokens: 1_000,
      onExceeded: (t) => seen.push(t),
    });
    await over.structuredComplete(CALL); // crosses
    assert.equal(seen.length, 1, 'reported without waiting for a refused call');
    assert.equal(seen[0]![SONNET_5]!.input_tokens, 1_200);
    await assert.rejects(() => over.structuredComplete(CALL), SpendCapExceededError);
    assert.equal(seen.length, 1, 'and only once');
  });

  test('meterLines: a totals line, then one line per model with calls, tokens, cache and searches', async () => {
    const fake = new FakeLlmClient([
      { type: 'success', data: {}, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 50 } },
    ]);
    fake.pushSearch({ type: 'success', evidence, usage: { input_tokens: 14_000, output_tokens: 300 }, searches: 1 });
    const client = new MeteredLlmClient(fake, { maxTokens: 2_000_000 });
    await client.structuredComplete({ ...CALL, model: HAIKU_4_5 } as LlmCallOptions);
    await client.citedSearch(SEARCH);

    const lines = client.meterLines();
    // 100 + 20 + 50*1.25 + 4000*0.1 = 582.5 -> plus 14,300 = 14,882.5 -> rounds
    assert.match(lines[0]!, /\[meter\] 2 calls · 14,88\d\/2,000,000 tokens · 1 searches/);
    const haiku = lines.find((l) => l.includes(HAIKU_4_5))!;
    assert.match(haiku, /1 calls · in 100 · out 20 · cache read 4,000 · cache write 50 · searches 0/);
    const sonnet = lines.find((l) => l.includes(SONNET_5))!;
    assert.match(sonnet, /1 calls · in 14,000 · out 300 · cache read 0 · cache write 0 · searches 1/);
    assert.equal(lines.length, 3, 'no estimate line without a price table');
  });

  test('the full report counts searches too', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch({ type: 'success', evidence, usage: { input_tokens: 10, output_tokens: 1 }, searches: 2 });
    const client = new MeteredLlmClient(fake);
    await client.citedSearch(SEARCH);
    assert.match(client.report(), /searches 2/);
  });
});
