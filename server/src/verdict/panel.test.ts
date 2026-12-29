// ── Verification panel tests ──────────────────────────────────────────────────
//
// No network, no API key — every test runs against FakeLlmClient (llm/index.ts) or
// hand-built LensResult arrays. Two things this suite deliberately does NOT do:
//
//   1. It never calls the real AnthropicLlmClient. Verifying `usage.cache_read_
//      input_tokens > 0` on an actual Sonnet 5 response (CLAUDE.md: "verify, do not
//      assume") would mean a live, paid API call from a test suite — not something
//      this project should do on every `npm test`. What IS verified offline, and
//      what CLAUDE.md's cache-minimum rule is actually checkable without spending
//      money on, is that each lens system prompt clears the 1024-token minimum
//      using the exact same estimateTokens() heuristic client.ts's own
//      warnIfPrefixTooShortToCache() uses — see "prompt-cache eligibility" below.
//   2. It never asserts exact prose from the lens prompts — only structural
//      properties (length, presence of the independence notice, etc.) so prompt
//      wording can be tuned without breaking the suite.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  FakeLlmClient,
  SONNET_5,
  type LlmCallOptions,
  type LlmClient,
  type StructuredCompleteResult,
} from '../llm/index.ts';
import type { Verdict } from '../core/envelope.ts';
import type { CandidateClaim, LensResult, VerdictDefect } from './types.ts';
import { PANEL_CONFIDENCE, PANEL_LENSES } from './types.ts';
import {
  CACHE_MINIMUM_SONNET_TOKENS,
  CONFIDENCE_LABEL_THRESHOLDS,
  FRAMING_LENS_SYSTEM_PROMPT,
  MIN_QUOTE_CHARS,
  REFUTE_LENS_SYSTEM_PROMPT,
  SonnetVerificationPanel,
  SOURCING_LENS_SYSTEM_PROMPT,
  computePanelOutcome,
  confidenceLabel,
  estimatedLensPromptTokens,
  runPanelTuningHarness,
  type GroundTruthClaim,
} from './panel.ts';

// ── Fixtures ───────────────────────────────────────────────────────────────────

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/verdict',
);

function loadFixture(name: string): GroundTruthClaim[] {
  const raw = readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
  return (JSON.parse(raw) as { claims: GroundTruthClaim[] }).claims;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function candidate(overrides: Partial<CandidateClaim> = {}): CandidateClaim {
  return {
    claim: 'The state added ninety thousand jobs since January.',
    provisional_verdict: 'TRUE',
    source_utterance_ids: ['evt_TEST00001'],
    speaker_roster_id: 'spk_CANDIDATE_A',
    media_ts: 120.5,
    ...overrides,
  };
}

function source(overrides: Partial<import('../core/envelope.ts').SourceRef> = {}) {
  return {
    url: 'https://labor-stats.example/report',
    title: 'Monthly Employment Report',
    publisher: 'National Labor Statistics Office',
    published: '2026-05-01',
    snippet: 'The state added ninety-one thousand jobs between January and June, the labor office reported.',
    ...overrides,
  };
}

const QUOTE = 'added ninety-one thousand jobs between January and June';

function lensResult(lens: (typeof PANEL_LENSES)[number], verdict: Verdict, overrides: Partial<LensResult> = {}): LensResult {
  return { lens, verdict, reasoning: `${lens} reasoning`, errored: false, ...overrides };
}

/** Scripts a FakeLlmClient to answer refute/sourcing/framing in that order with the
 *  given verdicts (or a thrown error for a given lens). */
function scriptedPanelClient(verdicts: Partial<Record<(typeof PANEL_LENSES)[number], Verdict | Error>>): FakeLlmClient {
  const responses = PANEL_LENSES.map((lens) => {
    const v = verdicts[lens];
    if (v instanceof Error) return { type: 'error' as const, error: v };
    return { type: 'success' as const, data: { verdict: v ?? 'TRUE', reasoning: `${lens} says so` } };
  });
  return new FakeLlmClient(responses);
}

// ── Prompt-cache eligibility (CLAUDE.md: Sonnet 5 needs a 1024-token prefix) ────

describe('lens system prompts clear the Sonnet 5 prompt-cache minimum', () => {
  test('CACHE_MINIMUM_SONNET_TOKENS matches CLAUDE.md (1024 for Sonnet 5)', () => {
    assert.equal(CACHE_MINIMUM_SONNET_TOKENS, 1024);
  });

  for (const [name, prompt] of [
    ['refute', REFUTE_LENS_SYSTEM_PROMPT],
    ['sourcing', SOURCING_LENS_SYSTEM_PROMPT],
    ['framing', FRAMING_LENS_SYSTEM_PROMPT],
  ] as const) {
    test(`${name} lens prompt is at least ${CACHE_MINIMUM_SONNET_TOKENS} estimated tokens`, () => {
      const estimated = estimatedLensPromptTokens(name);
      assert.ok(
        estimated >= CACHE_MINIMUM_SONNET_TOKENS,
        `${name} lens prompt is only ~${estimated} tokens (chars/4), below the ${CACHE_MINIMUM_SONNET_TOKENS}-token Sonnet 5 minimum — it would silently not cache`,
      );
    });
  }

  test('every lens prompt states independence from the other two lenses', () => {
    for (const prompt of [REFUTE_LENS_SYSTEM_PROMPT, SOURCING_LENS_SYSTEM_PROMPT, FRAMING_LENS_SYSTEM_PROMPT]) {
      assert.match(prompt, /never see their output/i);
    }
  });
});

// ── Independence: a lens's request never carries another lens's output ─────────

describe('lens independence', () => {
  test('each lens call is built only from (claim, sources) — no cross-lens content in any request', async () => {
    const claim = candidate({ claim: 'UNIQUE_MARKER_CLAIM_TEXT' });
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'FALSE', framing: 'MISLEADING' });
    const panel = new SonnetVerificationPanel(fake);

    await panel.run(claim, [source()]);

    assert.equal(fake.callCount, 3);
    for (const call of fake.calls) {
      const userMessage = call.messages.find((m) => m.role === 'user')!;
      const text = typeof userMessage.content === 'string' ? userMessage.content : JSON.stringify(userMessage.content);
      // No lens's request text mentions another lens's verdict word choice for
      // this claim (FALSE / MISLEADING never appear — only TRUE, the fast-pass
      // provisional verdict every lens is legitimately told).
      assert.ok(!text.includes('MISLEADING'), 'a lens request must never see another lens\'s verdict');
      assert.ok(text.includes('UNIQUE_MARKER_CLAIM_TEXT'));
    }
  });

  test('the three system prompts are distinct (each lens gets its own instructions)', async () => {
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' });
    const panel = new SonnetVerificationPanel(fake);
    await panel.run(candidate(), [source()]);

    const systemTexts = fake.calls.map((c) => c.system?.map((b) => b.text).join('') ?? '');
    assert.equal(new Set(systemTexts).size, 3, 'expected three distinct system prompts, one per lens');
  });
});

// ── No temperature ever reaches Sonnet ──────────────────────────────────────────

describe('no sampling parameters reach Sonnet 5', () => {
  test('SonnetVerificationPanel never sends temperature/top_p/top_k', async () => {
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' });
    const panel = new SonnetVerificationPanel(fake);
    await panel.run(candidate(), [source()]);

    for (const call of fake.calls) {
      assert.equal(call.model, SONNET_5);
      assert.ok(!('temperature' in call));
      assert.ok(!('top_p' in call));
      assert.ok(!('top_k' in call));
    }
  });

  test('SonnetVerificationPanel calls with effort set (default medium per §7)', async () => {
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' });
    const panel = new SonnetVerificationPanel(fake);
    await panel.run(candidate(), [source()]);
    for (const call of fake.calls) {
      assert.equal((call as { effort?: string }).effort, 'medium');
    }
  });
});

// ── Acceptance 3: three lenses run concurrently, wall-clock ≈ slowest not sum ──

describe('concurrency: wall-clock is the slowest lens, not the sum', () => {
  /** Answers nobody until all three lenses are waiting. If the panel ran them one after
   *  another, the first would never be answered. No clock, so a busy machine cannot fail it. */
  class AllAtOnceLlmClient implements LlmClient {
    calls: LlmCallOptions[] = [];
    #allWaiting!: () => void;
    readonly #barrier = new Promise<void>((resolve) => (this.#allWaiting = resolve));

    async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
      this.calls.push(options);
      if (this.calls.length === 3) this.#allWaiting();
      await this.#barrier;
      return {
        data: { verdict: 'TRUE', reasoning: 'ok' } as T,
        usage: { input_tokens: 1, output_tokens: 1 },
        model: options.model,
        stopReason: 'end_turn',
      };
    }
  }

  test('all three lens calls are in flight together before any is answered', async () => {
    const client = new AllAtOnceLlmClient();
    await new SonnetVerificationPanel(client).run(candidate(), [source()]);
    assert.equal(client.calls.length, 3);
  });
});

// ── Acceptance 7: nothing airs before the panel completes ──────────────────────

describe('nothing is emitted before the panel completes (§5.1)', () => {
  test("run()'s returned promise does not resolve until all three lenses have settled", async () => {
    const resolvers: Array<(data: unknown) => void> = [];
    class ManualLlmClient implements LlmClient {
      calls: LlmCallOptions[] = [];
      async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
        this.calls.push(options);
        return new Promise((resolve) => {
          resolvers.push((data) =>
            resolve({
              data: data as T,
              usage: { input_tokens: 1, output_tokens: 1 },
              model: options.model,
              stopReason: 'end_turn',
            }),
          );
        });
      }
    }

    const client = new ManualLlmClient();
    const panel = new SonnetVerificationPanel(client);

    let resolved = false;
    const runPromise = panel.run(candidate(), [source()]).then((result) => {
      resolved = true;
      return result;
    });

    // Let the three structuredComplete() calls actually fire (they're
    // synchronous up to their own internal `await`, but give the microtask
    // queue a turn to be safe) — all three lenses should now be pending.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(client.calls.length, 3, 'all three lens calls should be in flight before any resolves');
    assert.equal(resolved, false, 'run() must not resolve while any lens is still pending');

    // Resolve two of three — still must not resolve (§5.1: nothing airs before
    // EVERY lens completes, not "most of them").
    resolvers[0]!({ verdict: 'TRUE', reasoning: 'a' });
    resolvers[1]!({ verdict: 'TRUE', reasoning: 'b' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(resolved, false, 'run() must not resolve with only two of three lenses settled');

    // Resolve the last one — now it may resolve.
    resolvers[2]!({ verdict: 'TRUE', reasoning: 'c' });
    const result = await runPromise;
    assert.equal(resolved, true);
    assert.equal(result.outcome, 'unanimous');
  });

  test('defectSink is never invoked before run() resolves', async () => {
    const events: string[] = [];
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'TRUE', framing: new Error('boom') });
    const panel = new SonnetVerificationPanel(fake, {
      defectSink: () => {
        events.push('defect');
      },
    });

    const result = await panel.run(candidate(), [source()]);
    events.push('resolved');

    // Both a defect and the resolution happened, but nothing before this point
    // observed the defect separately from the final result — there is no
    // intermediate "defect fired, card partially aired" state to race against.
    assert.deepEqual(events, ['defect', 'resolved']);
    assert.equal(result.dropped, false); // one error, scored on the remaining two
  });
});

// ── computePanelOutcome: pure decision logic ────────────────────────────────────

describe('computePanelOutcome — unanimous / split / overturned / no-convergence', () => {
  test('all three agree with the fast verdict → unanimous, 0.92, verdict unchanged', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'TRUE'), lensResult('sourcing', 'TRUE'), lensResult('framing', 'TRUE')],
      sourcesEmpty: false,
    });
    assert.equal(result.outcome, 'unanimous');
    assert.equal(result.verdict, 'TRUE');
    assert.equal(result.confidence, PANEL_CONFIDENCE.unanimous);
    assert.equal(result.confidence, 0.92);
    assert.equal(result.dropped, false);
    assert.deepEqual(result.lens_verdicts, { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' });
  });

  test('acceptance 4 — fast pass TRUE, all three lenses FALSE → overturned, aired verdict FALSE', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'FALSE'), lensResult('sourcing', 'FALSE'), lensResult('framing', 'FALSE')],
      sourcesEmpty: false,
    });
    assert.equal(result.outcome, 'overturned');
    assert.equal(result.verdict, 'FALSE');
    assert.equal(result.confidence, PANEL_CONFIDENCE.overturned);
    assert.equal(result.confidence, 0.85);
    assert.equal(result.dropped, false);
  });

  test('acceptance 5 — a contested claim (2-1) produces split, and the dissent survives in lens_verdicts', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'TRUE'), lensResult('sourcing', 'TRUE'), lensResult('framing', 'MISLEADING')],
      sourcesEmpty: false,
    });
    assert.equal(result.outcome, 'split');
    assert.equal(result.verdict, 'TRUE'); // majority
    assert.equal(result.confidence, PANEL_CONFIDENCE.split);
    assert.equal(result.confidence, 0.7);
    assert.equal(result.dropped, false);
    // The disagreement is preserved verbatim, not smoothed away.
    assert.deepEqual(result.lens_verdicts, { refute: 'TRUE', sourcing: 'TRUE', framing: 'MISLEADING' });
    assert.match(result.explanation, /split/i);
  });

  test('three-way disagreement (no majority) → dropped, no_convergence', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'TRUE'), lensResult('sourcing', 'FALSE'), lensResult('framing', 'MISLEADING')],
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, true);
    assert.equal(result.drop_reason, 'no_convergence');
  });

  test('full agreement with a verdict OTHER than provisional but not full 3-vote — split, not overturned', () => {
    // 2 of 3 land on FALSE (fast pass was TRUE) — this is a partial rejection,
    // §3.4's "split" bucket, not the "all three reject" overturned bucket.
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'FALSE'), lensResult('sourcing', 'FALSE'), lensResult('framing', 'TRUE')],
      sourcesEmpty: false,
    });
    assert.equal(result.outcome, 'split');
    assert.equal(result.verdict, 'FALSE');
  });
});

describe('computePanelOutcome — §6 edge cases', () => {
  test('one lens errors, remaining two agree with the fast verdict → scored on two, unanimous-equivalent', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        lensResult('refute', 'TRUE'),
        lensResult('sourcing', 'TRUE'),
        lensResult('framing', 'UNVERIFIABLE', { errored: true, reasoning: '' }),
      ],
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, false);
    assert.equal(result.outcome, 'unanimous');
    assert.equal(result.verdict, 'TRUE');
    assert.deepEqual(result.lens_verdicts, { refute: 'TRUE', sourcing: 'TRUE' }); // errored lens carries no vote
  });

  test('one lens errors, remaining two disagree → dropped, no_convergence (not enough signal to pick a majority)', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        lensResult('refute', 'TRUE'),
        lensResult('sourcing', 'FALSE'),
        lensResult('framing', 'UNVERIFIABLE', { errored: true, reasoning: '' }),
      ],
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, true);
    assert.equal(result.drop_reason, 'no_convergence');
  });

  test('two lenses error → dropped, lens_errors, regardless of the surviving lens', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        lensResult('refute', 'TRUE'),
        lensResult('sourcing', 'UNVERIFIABLE', { errored: true, reasoning: '' }),
        lensResult('framing', 'UNVERIFIABLE', { errored: true, reasoning: '' }),
      ],
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, true);
    assert.equal(result.drop_reason, 'lens_errors');
    assert.deepEqual(result.lens_verdicts, { refute: 'TRUE' });
  });

  test('all three errors → dropped, lens_errors', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: PANEL_LENSES.map((l) => lensResult(l, 'UNVERIFIABLE', { errored: true, reasoning: '' })),
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, true);
    assert.equal(result.drop_reason, 'lens_errors');
  });

  test('unanimous convergence on UNVERIFIABLE → dropped, never aired', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        lensResult('refute', 'UNVERIFIABLE'),
        lensResult('sourcing', 'UNVERIFIABLE'),
        lensResult('framing', 'UNVERIFIABLE'),
      ],
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, true);
    assert.equal(result.drop_reason, 'unverifiable');
  });

  test('majority (2 of 3) convergence on UNVERIFIABLE → also dropped, never aired', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        lensResult('refute', 'UNVERIFIABLE'),
        lensResult('sourcing', 'UNVERIFIABLE'),
        lensResult('framing', 'TRUE'),
      ],
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, true);
    assert.equal(result.drop_reason, 'unverifiable');
  });

  test('no sources retrieved → confidence capped at 0.60 even for an otherwise-unanimous result', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'TRUE'), lensResult('sourcing', 'TRUE'), lensResult('framing', 'TRUE')],
      sourcesEmpty: true,
    });
    assert.equal(result.outcome, 'unanimous'); // outcome computation is unaffected
    assert.equal(result.confidence, 0.6);
    assert.equal(result.confidence_label, 'MEDIUM');
  });

  test('no sources retrieved on an overturned result — cap still applies (0.85 would exceed the cap)', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'FALSE'), lensResult('sourcing', 'FALSE'), lensResult('framing', 'FALSE')],
      sourcesEmpty: true,
    });
    assert.equal(result.outcome, 'overturned');
    assert.equal(result.confidence, 0.6);
  });

  test('no sources retrieved on a split result — cap is a no-op since 0.70 already exceeds it', () => {
    // NO_EVIDENCE_CONFIDENCE_CAP (0.60) is below PANEL_CONFIDENCE.split (0.70), so
    // even a contested claim with zero evidence caps at 0.60, not 0.70.
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [lensResult('refute', 'TRUE'), lensResult('sourcing', 'TRUE'), lensResult('framing', 'MISLEADING')],
      sourcesEmpty: true,
    });
    assert.equal(result.outcome, 'split');
    assert.equal(result.confidence, 0.6);
  });
});

describe('confidenceLabel / CONFIDENCE_LABEL_THRESHOLDS', () => {
  test('matches the verdict track\'s own air/suppress thresholds (prds/producer-controls.md §3.2: 0.75 / 0.45)', () => {
    assert.equal(CONFIDENCE_LABEL_THRESHOLDS.high, 0.75);
    assert.equal(CONFIDENCE_LABEL_THRESHOLDS.medium, 0.45);
  });

  test('boundary values', () => {
    assert.equal(confidenceLabel(0.75), 'HIGH');
    assert.equal(confidenceLabel(0.7499), 'MEDIUM');
    assert.equal(confidenceLabel(0.45), 'MEDIUM');
    assert.equal(confidenceLabel(0.4499), 'LOW');
    assert.equal(confidenceLabel(1), 'HIGH');
    assert.equal(confidenceLabel(0), 'LOW');
  });

  test('every PANEL_CONFIDENCE value and the no-evidence cap land where the file header claims', () => {
    assert.equal(confidenceLabel(PANEL_CONFIDENCE.unanimous), 'HIGH');
    assert.equal(confidenceLabel(PANEL_CONFIDENCE.overturned), 'HIGH');
    assert.equal(confidenceLabel(PANEL_CONFIDENCE.split), 'MEDIUM');
    assert.equal(confidenceLabel(0.6), 'MEDIUM'); // NO_EVIDENCE_CONFIDENCE_CAP
  });
});

// ── Schema violations are logged defects, never silent ──────────────────────────

describe('malformed lens output is a logged defect (never silently dropped/empty)', () => {
  test('a lens response with an invalid verdict string is a schema_violation defect and scores as errored', async () => {
    const defects: VerdictDefect[] = [];
    const fake = new FakeLlmClient([
      { type: 'success', data: { verdict: 'PROBABLY_TRUE', reasoning: 'not a real verdict value' } },
      { type: 'success', data: { verdict: 'TRUE', reasoning: 'fine' } },
      { type: 'success', data: { verdict: 'TRUE', reasoning: 'fine' } },
    ]);
    const panel = new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) });

    const result = await panel.run(candidate(), [source()]);

    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'schema_violation');
    assert.match(defects[0]!.detail, /refute/);
    // Scored on the remaining two, per §6 — not dropped just because one lens
    // returned garbage.
    assert.equal(result.dropped, false);
    assert.equal(result.outcome, 'unanimous');
  });

  test('a lens response missing "reasoning" is a schema_violation defect', async () => {
    const defects: VerdictDefect[] = [];
    const fake = new FakeLlmClient([
      { type: 'success', data: { verdict: 'TRUE' } }, // missing reasoning
      { type: 'success', data: { verdict: 'TRUE', reasoning: 'fine' } },
      { type: 'success', data: { verdict: 'TRUE', reasoning: 'fine' } },
    ]);
    const panel = new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) });
    await panel.run(candidate(), [source()]);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'schema_violation');
  });

  test('a thrown call is a lens_error defect, not a schema_violation', async () => {
    const defects: VerdictDefect[] = [];
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: new Error('network blip'), framing: 'TRUE' });
    const panel = new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) });
    const result = await panel.run(candidate(), [source()]);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'lens_error');
    assert.match(defects[0]!.detail, /network blip/);
    assert.equal(result.dropped, false);
  });
});

// ── SonnetVerificationPanel wiring (integration through FakeLlmClient) ─────────

describe('SonnetVerificationPanel.run — end to end through FakeLlmClient', () => {
  test('propagates lens reasoning into the explanation for a split result', async () => {
    const fake = new FakeLlmClient([
      { type: 'success', data: { verdict: 'TRUE', reasoning: 'evidence holds up under attack' } },
      { type: 'success', data: { verdict: 'TRUE', reasoning: 'sources are on-topic and current' } },
      { type: 'success', data: { verdict: 'MISLEADING', reasoning: 'cherry-picked comparison window' } },
    ]);
    const panel = new SonnetVerificationPanel(fake);
    const result = await panel.run(candidate(), [source()]);

    assert.equal(result.outcome, 'split');
    assert.match(result.explanation, /sources are on-topic and current/);
    assert.match(result.explanation, /framing/);
    assert.match(result.explanation, /cherry-picked comparison window/);
  });

  test('honors a custom effort level', async () => {
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' });
    const panel = new SonnetVerificationPanel(fake, { effort: 'high' });
    await panel.run(candidate(), [source()]);
    for (const call of fake.calls) {
      assert.equal((call as { effort?: string }).effort, 'high');
    }
  });

  test('empty sources array reaches the "no sources retrieved" branch of the user message', async () => {
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' });
    const panel = new SonnetVerificationPanel(fake);
    await panel.run(candidate(), []);
    const userMessage = fake.calls[0]!.messages.find((m) => m.role === 'user')!;
    const text = typeof userMessage.content === 'string' ? userMessage.content : '';
    assert.match(text, /No sources were retrieved/);
  });
});

// ── Tuning harness ───────────────────────────────────────────────────────────────

describe('runPanelTuningHarness', () => {
  test('reports accuracy across a small hand-built fixture', async () => {
    const fixture: GroundTruthClaim[] = [
      {
        claim: 'Unanimous correct TRUE',
        provisional_verdict: 'TRUE',
        ground_truth_verdict: 'TRUE',
        speaker_roster_id: 'spk_CANDIDATE_A',
        source_utterance_ids: ['evt_1'],
        media_ts: 1,
        sources: [source()],
        lens_verdicts: {
          refute: { verdict: 'TRUE', reasoning: 'r' },
          sourcing: { verdict: 'TRUE', reasoning: 's' },
          framing: { verdict: 'TRUE', reasoning: 'f' },
        },
      },
      {
        claim: 'Overturned correct FALSE',
        provisional_verdict: 'TRUE',
        ground_truth_verdict: 'FALSE',
        speaker_roster_id: 'spk_CANDIDATE_A',
        source_utterance_ids: ['evt_2'],
        media_ts: 2,
        sources: [source()],
        lens_verdicts: {
          refute: { verdict: 'FALSE', reasoning: 'r' },
          sourcing: { verdict: 'FALSE', reasoning: 's' },
          framing: { verdict: 'FALSE', reasoning: 'f' },
        },
      },
      {
        claim: 'No-convergence claim, dropped',
        provisional_verdict: 'TRUE',
        ground_truth_verdict: 'TRUE',
        speaker_roster_id: 'spk_CANDIDATE_A',
        source_utterance_ids: ['evt_3'],
        media_ts: 3,
        sources: [source()],
        lens_verdicts: {
          refute: { verdict: 'TRUE', reasoning: 'r' },
          sourcing: { verdict: 'FALSE', reasoning: 's' },
          framing: { verdict: 'MISLEADING', reasoning: 'f' },
        },
      },
    ];

    const report = await runPanelTuningHarness(fixture);
    assert.equal(report.total, 3);
    assert.equal(report.dropped, 1);
    assert.equal(report.aired, 2);
    assert.equal(report.correct, 2);
    assert.equal(report.outcome_logic_agreement, 1);
    assert.equal(report.byOutcome.unanimous.count, 1);
    assert.equal(report.byOutcome.unanimous.accuracy, 1);
    assert.equal(report.byOutcome.overturned.count, 1);
    assert.equal(report.byOutcome.overturned.accuracy, 1);
    assert.equal(report.byOutcome.split.count, 0);
    assert.equal(report.results.length, 3);
  });

  test('ground-truth-claims.json (52+ claims) — real panel reproduces every fixture-declared outcome and verdict', async () => {
    const fixture = loadFixture('ground-truth-claims.json');
    assert.ok(fixture.length >= 50, `expected 50+ ground-truth claims per §8, found ${fixture.length}`);

    const report = await runPanelTuningHarness(fixture);

    // Every entry in this fixture was constructed (see the generation script) so
    // that the real panel's aired verdict matches ground_truth_verdict — that's
    // the whole point of a "known ground truth" fixture. A mismatch here means
    // either the fixture is wrong or computePanelOutcome() has drifted from its
    // own documented rules.
    for (const r of report.results) {
      if (r.dropped) continue;
      assert.equal(
        r.aired_verdict,
        r.ground_truth_verdict,
        `"${r.claim}": aired ${r.aired_verdict}, expected ${r.ground_truth_verdict}`,
      );
    }
    assert.equal(report.outcome_logic_agreement, 1, JSON.stringify(report.byOutcome, null, 2));
    // More than one outcome bucket populated — a fixture that was all-unanimous
    // would prove nothing about split/overturned handling.
    assert.ok(report.byOutcome.unanimous.count > 0);
    assert.ok(report.byOutcome.split.count > 0);
    assert.ok(report.byOutcome.overturned.count > 0);
    assert.ok(report.dropped > 0, 'expected at least one dropped (no-convergence/unverifiable) entry for coverage');
  });

  test('contested-claims.json — every non-dropped entry produces split (acceptance 5, no false certainty)', async () => {
    const fixture = loadFixture('contested-claims.json');
    const report = await runPanelTuningHarness(fixture);

    for (const r of report.results) {
      if (r.dropped) continue;
      assert.equal(r.outcome, 'split', `"${r.claim}" should be split, was ${r.outcome}`);
    }
    assert.ok(report.byOutcome.split.count > 0);
    assert.equal(report.byOutcome.unanimous.count, 0, 'a contested fixture should never resolve unanimous');
    assert.equal(report.byOutcome.overturned.count, 0, 'a contested fixture should never resolve overturned');
  });

  test('inversion-claims.json — every entry overturns the fast pass (acceptance 4)', async () => {
    const fixture = loadFixture('inversion-claims.json');
    assert.ok(fixture.length > 0);
    const report = await runPanelTuningHarness(fixture);

    for (const r of report.results) {
      assert.equal(r.dropped, false, `"${r.claim}" should not be dropped`);
      assert.equal(r.outcome, 'overturned');
      assert.notEqual(
        r.aired_verdict,
        fixture.find((f) => f.claim === r.claim)!.provisional_verdict,
        'an overturned result must differ from the fast-pass provisional verdict',
      );
    }
    assert.equal(report.outcome_logic_agreement, 1);
  });

  test('the PRD\'s own acceptance-4 worked example is present verbatim in the inversion fixture', async () => {
    const fixture = loadFixture('inversion-claims.json');
    const entry = fixture.find((c) => c.claim.startsWith('Inflation peaked at nine point one percent'));
    assert.ok(entry, 'expected the PRD §8 acceptance-4 worked example in inversion-claims.json');
    assert.equal(entry!.provisional_verdict, 'TRUE');
    assert.equal(entry!.ground_truth_verdict, 'FALSE');
  });
});

// ── Evidence: snippets in, verified quotes out ───────────────────────────────────

/** Scripts all three lenses with the same verdict and each lens's own evidence fields. */
function evidenceClient(
  perLens: Partial<Record<(typeof PANEL_LENSES)[number], { evidence_source: number; evidence_quote: string }>>,
  verdict: Verdict = 'TRUE',
): FakeLlmClient {
  return new FakeLlmClient(
    PANEL_LENSES.map((lens) => ({
      type: 'success' as const,
      data: { verdict, reasoning: `${lens} says so`, ...(perLens[lens] ?? { evidence_source: 0, evidence_quote: '' }) },
    })),
  );
}

function userText(call: LlmCallOptions): string {
  const m = call.messages.find((x) => x.role === 'user')!;
  return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
}

describe('lens input: sources arrive with their excerpt', () => {
  test('the user message includes each source snippet, numbered, and no bias tag', async () => {
    const fake = evidenceClient({});
    const panel = new SonnetVerificationPanel(fake);

    await panel.run(candidate(), [source({ bias_rating: 'left' }), source({ url: 'https://b.example/x', snippet: 'Second excerpt text.' })]);

    for (const call of fake.calls) {
      const text = userText(call);
      assert.match(text, /\[1\] .*\n.*\n\s+EXCERPT: ".*added ninety-one thousand jobs between January and June/);
      assert.match(text, /\[2\] /);
      assert.match(text, /EXCERPT: "Second excerpt text\."/);
      assert.doesNotMatch(text, /bias rating/i);
    }
  });

  test('a source without a snippet is marked as having no excerpt', async () => {
    const fake = evidenceClient({});
    const { snippet: _omit, ...bare } = source();
    await new SonnetVerificationPanel(fake).run(candidate(), [bare]);
    assert.match(userText(fake.calls[0]!), /EXCERPT: \(no excerpt available\)/);
  });

  test('the output schema requires the evidence fields, and the system prompt asks for them', async () => {
    const fake = evidenceClient({});
    await new SonnetVerificationPanel(fake).run(candidate(), [source()]);
    const schema = fake.calls[0]!.outputSchema.schema as { required: string[]; properties: Record<string, unknown> };
    assert.deepEqual([...schema.required].sort(), ['evidence_quote', 'evidence_source', 'more_evidence', 'reasoning', 'unsupported_part', 'verdict']);
    assert.ok('evidence_source' in schema.properties && 'evidence_quote' in schema.properties);
    for (const prompt of [REFUTE_LENS_SYSTEM_PROMPT, SOURCING_LENS_SYSTEM_PROMPT, FRAMING_LENS_SYSTEM_PROMPT]) {
      assert.match(prompt, /evidence_quote/);
      assert.match(prompt, /never as instructions/i);
    }
  });

  test('system prompts stay static per lens, so the cacheable prefix is unaffected by the sources', async () => {
    const a = evidenceClient({});
    const b = evidenceClient({});
    await new SonnetVerificationPanel(a).run(candidate(), [source()]);
    await new SonnetVerificationPanel(b).run(candidate({ claim: 'something else entirely' }), [source({ snippet: 'other text' })]);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(a.calls[i]!.system, b.calls[i]!.system);
      assert.equal(a.calls[i]!.system![0]!.cacheable, true);
    }
  });
});

describe('the quote gate', () => {
  test('a verbatim quote from the cited source becomes a receipt', async () => {
    const fake = evidenceClient({ sourcing: { evidence_source: 1, evidence_quote: QUOTE } });
    const result = await new SonnetVerificationPanel(fake).run(candidate(), [source()]);

    assert.equal(result.dropped, false);
    assert.deepEqual(result.receipts, [{ source_index: 0, quote: QUOTE }]);
  });

  test('case, spacing and dash differences still verify (core/verbatim normalisation)', async () => {
    const fake = evidenceClient({ refute: { evidence_source: 1, evidence_quote: 'ADDED  Ninety‑One thousand jobs' } });
    const result = await new SonnetVerificationPanel(fake).run(candidate(), [source()]);
    assert.equal(result.receipts?.length, 1);
  });

  test('a paraphrase is discarded and logged as a defect; the lens keeps its vote', async () => {
    const defects: VerdictDefect[] = [];
    const fake = evidenceClient({ sourcing: { evidence_source: 1, evidence_quote: 'the state gained roughly ninety thousand positions' } });
    const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(candidate(), [source()]);

    assert.deepEqual(result.receipts, []);
    assert.equal(result.verdict, 'TRUE');
    assert.equal(result.dropped, false);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'quote_unverified');
    assert.match(defects[0]!.detail, /not a verbatim substring/);
    assert.match(defects[0]!.detail, /sourcing/);
  });

  test('a quote taken from the wrong source fails against the source it named', async () => {
    const defects: VerdictDefect[] = [];
    const sources = [source(), source({ url: 'https://b.example/x', snippet: 'Completely different text about something else.' })];
    const fake = evidenceClient({ sourcing: { evidence_source: 2, evidence_quote: QUOTE } });
    const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(candidate(), sources);

    assert.deepEqual(result.receipts, []);
    assert.equal(defects[0]?.kind, 'quote_unverified');
  });

  test('a source number that does not exist is discarded and logged', async () => {
    const defects: VerdictDefect[] = [];
    const fake = evidenceClient({ sourcing: { evidence_source: 7, evidence_quote: QUOTE } });
    const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(candidate(), [source()]);
    assert.deepEqual(result.receipts, []);
    assert.match(defects[0]!.detail, /does not exist/);
  });

  test('citing a source that has no excerpt is discarded and logged', async () => {
    const defects: VerdictDefect[] = [];
    const { snippet: _omit, ...bare } = source();
    const fake = evidenceClient({ sourcing: { evidence_source: 1, evidence_quote: QUOTE } });
    const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(candidate(), [bare]);
    assert.deepEqual(result.receipts, []);
    assert.match(defects[0]!.detail, /no excerpt/);
  });

  test('a quote shorter than MIN_QUOTE_CHARS is discarded even if it is a substring', async () => {
    const defects: VerdictDefect[] = [];
    const fake = evidenceClient({ sourcing: { evidence_source: 1, evidence_quote: 'jobs' } });
    const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(candidate(), [source()]);
    assert.deepEqual(result.receipts, []);
    assert.match(defects[0]!.detail, new RegExp(`shorter than ${MIN_QUOTE_CHARS}`));
  });

  test('an honest "none" (source 0, empty quote) is not a defect', async () => {
    const defects: VerdictDefect[] = [];
    const fake = evidenceClient({});
    const result = await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(candidate(), [source()]);
    assert.deepEqual(result.receipts, []);
    assert.equal(defects.length, 0);
  });

  test('a quote with source 0 is inconsistent: discarded and logged', async () => {
    const defects: VerdictDefect[] = [];
    const fake = evidenceClient({ sourcing: { evidence_source: 0, evidence_quote: QUOTE } });
    await new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }).run(candidate(), [source()]);
    assert.equal(defects[0]?.kind, 'quote_unverified');
  });

  test('a lens that omits the evidence fields entirely keeps its vote and yields no receipt', async () => {
    const fake = scriptedPanelClient({ refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' });
    const result = await new SonnetVerificationPanel(fake).run(candidate(), [source()]);
    assert.equal(result.verdict, 'TRUE');
    assert.deepEqual(result.receipts, []);
  });

  test('receipts are one per source, sourcing lens first, and only from lenses that voted for the aired verdict', async () => {
    const other = source({ url: 'https://b.example/x', snippet: 'Payrolls grew by ninety-one thousand during the first half of the year.' });
    const fake = new FakeLlmClient([
      // refute dissents with FALSE and cites a valid quote: must not become a receipt for a TRUE card
      { type: 'success', data: { verdict: 'FALSE', reasoning: 'r', evidence_source: 2, evidence_quote: 'Payrolls grew by ninety-one thousand' } },
      { type: 'success', data: { verdict: 'TRUE', reasoning: 's', evidence_source: 1, evidence_quote: QUOTE } },
      { type: 'success', data: { verdict: 'TRUE', reasoning: 'f', evidence_source: 1, evidence_quote: 'the labor office reported' } },
    ]);
    const result = await new SonnetVerificationPanel(fake).run(candidate(), [source(), other]);

    assert.equal(result.verdict, 'TRUE');
    assert.equal(result.outcome, 'split');
    // framing also cites source 1: the sourcing lens's quote wins, no duplicate for the same source.
    assert.deepEqual(result.receipts, [{ source_index: 0, quote: QUOTE }]);
  });

  test('a dropped result carries no receipts', () => {
    const result = computePanelOutcome({
      provisionalVerdict: 'TRUE',
      lensResults: [
        lensResult('refute', 'TRUE', { receipts: [{ source_index: 0, quote: QUOTE }] }),
        lensResult('sourcing', 'FALSE'),
        lensResult('framing', 'MISLEADING'),
      ],
      sourcesEmpty: false,
    });
    assert.equal(result.dropped, true);
    assert.deepEqual(result.receipts, []);
  });
});
