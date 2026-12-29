// ── Session warm-up tests ────────────────────────────────────────────────────
//
// No network, no API key — everything runs against FakeLlmClient (client.ts).
// Covers: one call issued per model, failures swallowed (never throw), latency
// reported per model and in total, retriever callback wiring (success and
// failure), and that a fully-failing warm-up still resolves rather than rejects.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FakeLlmClient } from './client.ts';
import type { LlmCallOptions, LlmClient, StructuredCompleteResult } from './types.ts';
import { HAIKU_4_5, SONNET_5 } from './models.ts';
import { DEFAULT_WARMUP_MODELS, warmModels } from './warmup.ts';

function okResponse() {
  return { type: 'success' as const, data: { ok: true } };
}

describe('warmModels', () => {
  test('issues exactly one call per requested model', async () => {
    const fake = new FakeLlmClient([okResponse(), okResponse()]);
    const report = await warmModels(fake, [HAIKU_4_5, SONNET_5]);

    assert.equal(fake.callCount, 2);
    assert.deepEqual(
      fake.calls.map((c) => c.model),
      [HAIKU_4_5, SONNET_5],
    );
    assert.equal(report.models.length, 2);
    assert.ok(report.models.every((m) => m.ok));
  });

  test('the Sonnet call sets effort and no forbidden sampling params; the Haiku call sets temperature', async () => {
    const fake = new FakeLlmClient([okResponse(), okResponse()]);
    await warmModels(fake, [HAIKU_4_5, SONNET_5]);

    const haikuCall = fake.calls.find((c) => c.model === HAIKU_4_5)!;
    const sonnetCall = fake.calls.find((c) => c.model === SONNET_5)!;

    assert.equal((haikuCall as { temperature?: number }).temperature, 0);
    assert.equal((sonnetCall as { effort?: string }).effort, 'low');
    assert.ok(!('temperature' in sonnetCall));

    // Genuinely minimal, per this PR's brief.
    assert.ok(haikuCall.maxTokens <= 32);
    assert.ok(sonnetCall.maxTokens <= 128);
    assert.ok(haikuCall.outputSchema.schema);
  });

  test('a failed model warm-up is swallowed and reported, not thrown', async () => {
    const fake = new FakeLlmClient([{ type: 'error', error: new Error('ECONNRESET') }, okResponse()]);

    const report = await warmModels(fake, [HAIKU_4_5, SONNET_5]);

    const haikuResult = report.models.find((m) => m.model === HAIKU_4_5)!;
    const sonnetResult = report.models.find((m) => m.model === SONNET_5)!;
    assert.equal(haikuResult.ok, false);
    assert.match(haikuResult.error ?? '', /ECONNRESET/);
    assert.equal(sonnetResult.ok, true);
  });

  test('both models failing still resolves the promise instead of rejecting', async () => {
    const fake = new FakeLlmClient([
      { type: 'error', error: new Error('boom 1') },
      { type: 'error', error: new Error('boom 2') },
    ]);

    await assert.doesNotReject(async () => {
      const report = await warmModels(fake, [HAIKU_4_5, SONNET_5]);
      assert.ok(report.models.every((m) => !m.ok));
    });
  });

  test('reports per-model latency as a non-negative number', async () => {
    const fake = new FakeLlmClient([okResponse(), okResponse()]);
    const report = await warmModels(fake, [HAIKU_4_5, SONNET_5]);

    for (const result of report.models) {
      assert.equal(typeof result.latency_ms, 'number');
      assert.ok(result.latency_ms >= 0);
    }
    assert.equal(typeof report.total_latency_ms, 'number');
    assert.ok(report.total_latency_ms >= 0);
  });

  test('omitting a retriever callback leaves `retriever` absent from the report', async () => {
    const fake = new FakeLlmClient([okResponse()]);
    const report = await warmModels(fake, [HAIKU_4_5]);
    assert.equal(report.retriever, undefined);
  });

  test('a successful retriever callback is invoked and its latency reported', async () => {
    const fake = new FakeLlmClient([okResponse()]);
    let calls = 0;
    const report = await warmModels(fake, [HAIKU_4_5], {
      warmRetriever: async () => {
        calls++;
      },
    });

    assert.equal(calls, 1);
    assert.ok(report.retriever);
    assert.equal(report.retriever!.ok, true);
    assert.ok(report.retriever!.latency_ms >= 0);
  });

  test('a throwing retriever callback is swallowed and reported, not thrown, and does not block the model warm-up', async () => {
    const fake = new FakeLlmClient([okResponse()]);

    const report = await warmModels(fake, [HAIKU_4_5], {
      warmRetriever: async () => {
        throw new Error('serper down');
      },
    });

    assert.ok(report.retriever);
    assert.equal(report.retriever!.ok, false);
    assert.match(report.retriever!.error ?? '', /serper down/);
    // Model warm-up still succeeded independently.
    assert.equal(report.models[0]!.ok, true);
  });

  test('models and retriever warm-up run concurrently, not sequentially', async () => {
    // Each side finishes only once the other has started, so running them one after the
    // other, in either order, never completes. No clock: a busy machine cannot fail this.
    let modelStarted!: () => void;
    let retrieverStarted!: () => void;
    const model = new Promise<void>((resolve) => (modelStarted = resolve));
    const retriever = new Promise<void>((resolve) => (retrieverStarted = resolve));
    const fake = new FakeLlmClient([okResponse()]);
    const client: LlmClient = {
      async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
        modelStarted();
        await retriever;
        return fake.structuredComplete<T>(options);
      },
    };

    const report = await warmModels(client, [HAIKU_4_5], {
      warmRetriever: async () => {
        retrieverStarted();
        await model;
      },
    });
    assert.equal(report.models[0]!.ok, true);
    assert.equal(report.retriever!.ok, true);
  });

  test('DEFAULT_WARMUP_MODELS covers both pinned models', () => {
    assert.deepEqual([...DEFAULT_WARMUP_MODELS].sort(), [HAIKU_4_5, SONNET_5].sort());
  });

  test('never throws even with an empty models list and no retriever', async () => {
    const fake = new FakeLlmClient([]);
    const report = await warmModels(fake, []);
    assert.deepEqual(report.models, []);
    assert.equal(report.retriever, undefined);
  });
});
