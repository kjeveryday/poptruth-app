// ── Bounded shutdown ──────────────────────────────────────────────────────────
//
// What these prove: a stage of shutdown that never finishes — however it fails to — costs
// its deadline and no more; it is named on the console and recorded; a second signal
// collapses the waits that are left. The "real tracks" tests use the tracks' own settle()
// against a model call that never comes back, which is the shape of the hang found on the
// first real run: without a deadline that settle() is pending forever.

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from './core/bus.ts';
import { ManualMediaClock } from './core/clock.ts';
import { MeteredLlmClient, type CitedSearchClient, type LlmClient, type StructuredCompleteResult } from './llm/index.ts';
import { HaikuFastPass } from './verdict/fast-pass.ts';
import { attachRhetoricTrack } from './rhetoric/attach.ts';
import { attachContextTrack } from './context/attach.ts';
import { VerdictTrack } from './verdict/track.ts';
import type { CandidateClaim, ClaimWindow, FastPass, Retriever, VerificationPanel } from './verdict/types.ts';
import { HARD_DEADLINE_MS, SHUTDOWN_DEADLINES_MS, ShutdownGuard } from './shutdown.ts';

function guardWithLog(opts: { forcedWaitMs?: number } = {}): { guard: ShutdownGuard; lines: string[] } {
  const lines: string[] = [];
  return { guard: new ShutdownGuard({ log: (l) => lines.push(l), ...opts }), lines };
}

const never = (): Promise<void> => new Promise<void>(() => {});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('ShutdownGuard.phase', () => {
  test('a stage that finishes costs nothing and records nothing', async () => {
    const { guard, lines } = guardWithLog();
    assert.equal(await guard.phase('quick', 1000, async () => {}), 'finished');
    assert.deepEqual(guard.abandoned, []);
    assert.deepEqual(lines, []);
  });

  test('a stage that never settles is abandoned at its deadline, by name', async () => {
    const { guard, lines } = guardWithLog();
    const started = Date.now();
    assert.equal(await guard.phase('rhetoric.settle', 40, never), 'deadline');
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(guard.abandoned, [{ phase: 'rhetoric.settle', cause: 'deadline' }]);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^\[main\] shutdown: rhetoric\.settle did not finish in 0\.0s — continuing$/);
  });

  test('a stage abandoned because of a second signal says so, not that a deadline passed', async () => {
    const { guard, lines } = guardWithLog({ forcedWaitMs: 1 });
    guard.force();
    // Forced: the line names the second signal rather than a deadline that was never reached.
    await guard.phase('verdict.settle', 15_000, never);
    assert.match(lines[0]!, /verdict\.settle abandoned \(second signal\)/);
  });

  test('a stage that throws synchronously, or rejects, is recorded and does not stop shutdown', async () => {
    const { guard, lines } = guardWithLog();
    assert.equal(
      await guard.phase('sync', 1000, () => {
        throw new Error('boom');
      }),
      'error',
    );
    assert.equal(await guard.phase('async', 1000, () => Promise.reject(new Error('nope'))), 'error');
    assert.deepEqual(
      guard.abandoned.map((a) => `${a.phase}:${a.cause}`),
      ['sync:error', 'async:error'],
    );
    assert.match(lines[0]!, /sync failed: boom — continuing/);
    assert.match(lines[1]!, /async failed: nope — continuing/);
  });

  test('an abandoned stage that rejects later is not an unhandled rejection', async () => {
    const { guard } = guardWithLog();
    let rejectLater!: (e: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      rejectLater = reject;
    });
    await guard.phase('slow', 20, () => pending);
    rejectLater(new Error('late'));
    await sleep(20); // an unhandled rejection would fail the test run here
  });

  test('force() cuts a wait that is already under way', async () => {
    const { guard, lines } = guardWithLog({ forcedWaitMs: 10 });
    const started = Date.now();
    const waiting = guard.phase('verdict.settle', 60_000, never);
    await sleep(20);
    guard.force();
    assert.equal(await waiting, 'forced');
    assert.ok(Date.now() - started < 1000, 'a 60s wait ended within a second of the second signal');
    assert.deepEqual(guard.abandoned, [{ phase: 'verdict.settle', cause: 'forced' }]);
    assert.match(lines[0]!, /abandoned \(second signal\)/);
  });

  test('after force(), later stages still run but wait only briefly', async () => {
    const { guard } = guardWithLog({ forcedWaitMs: 10 });
    guard.force();
    let ran = false;
    assert.equal(
      await guard.phase('close', 60_000, () => {
        ran = true;
        return never();
      }),
      'forced',
    );
    assert.equal(ran, true, 'the stage was still started, so the close it performs is initiated');
    assert.equal(await guard.phase('sync-close', 60_000, () => {}), 'finished');
  });

  test('forcedSignal resolves on force() and force() is idempotent', async () => {
    const { guard } = guardWithLog();
    let seen = false;
    void guard.forcedSignal.then(() => (seen = true));
    guard.force();
    guard.force();
    await sleep(0);
    assert.equal(seen, true);
    assert.equal(guard.forced, true);
  });

  test('the hard deadline covers every stage deadline with room to spare', () => {
    const sum =
      SHUTDOWN_DEADLINES_MS.feed +
      SHUTDOWN_DEADLINES_MS.verdict +
      SHUTDOWN_DEADLINES_MS.context +
      SHUTDOWN_DEADLINES_MS.rhetoric +
      SHUTDOWN_DEADLINES_MS.flush +
      5 * SHUTDOWN_DEADLINES_MS.close;
    assert.ok(HARD_DEADLINE_MS > sum, 'the process must not be killed while a stage is still within its deadline');
  });
});

// ── The tracks' own settle(), against a model call that never returns ─────────

function hangingLlm(): LlmClient {
  return {
    structuredComplete<T>(): Promise<StructuredCompleteResult<T>> {
      return never() as unknown as Promise<StructuredCompleteResult<T>>;
    },
  };
}

function makeBus(): SessionBus {
  const clock = new ManualMediaClock();
  clock.start();
  return new SessionBus({ sessionId: 'ses_SD', clock, onSubscriberError: () => {} });
}

const ROSTER = [
  { id: 'spk_a', name: 'Alice', role: 'participant', bound_diarization_id: 1 },
  { id: 'spk_b', name: 'Bob', role: 'participant', bound_diarization_id: 2 },
] as const;

function say(bus: SessionBus, text: string, rosterId: string, ts: number): void {
  bus.emit(
    'utterance',
    {
      text,
      speaker: { diarization_id: rosterId === 'spk_a' ? 1 : 2, roster_id: rosterId, label: rosterId, binding: 'auto' },
      media_ts_start: ts,
      media_ts_end: ts + 3,
      asr_confidence: 0.95,
      low_confidence_spans: [],
      suppressed: false,
    },
    ts,
  );
}

const THIRTEEN_WORDS = 'one two three four five six seven eight nine ten eleven twelve thirteen';

// ── The first real run's shape: the token cap reached, every call throwing ────
//
// Ruled out as the cause of the hang (these pass on the code as it was): a model call that
// THROWS, synchronously or not, leaves no promise pending in any track's settle(). Kept as
// regressions. The hang needs a call that never settles at all, which is what the
// deadline tests below stand in for.

describe('settle() when every model call throws the metering cap error', () => {
  function cappedLlm(): MeteredLlmClient {
    const inner: CitedSearchClient = {
      async structuredComplete<T>(): Promise<StructuredCompleteResult<T>> {
        return { data: { findings: [] } as T, usage: { input_tokens: 10, output_tokens: 10 }, model: 'x' as never, stopReason: 'end_turn' };
      },
      // Never reached: the cap is spent by the first structured call.
      async citedSearch() {
        throw new Error('citedSearch is not used in these tests');
      },
    };
    return new MeteredLlmClient(inner, { maxTokens: 1 });
  }

  async function overCap(): Promise<MeteredLlmClient> {
    const llm = cappedLlm();
    await llm.structuredComplete({ model: 'm' } as never); // spends past the cap; every later call throws
    return llm;
  }

  async function settles(settle: () => Promise<void>): Promise<void> {
    const outcome = await Promise.race([settle().then(() => 'settled'), sleep(500).then(() => 'hung')]);
    assert.equal(outcome, 'settled');
  }

  test('rhetoric: the open turn is flushed into a throwing detector call and settle() returns', async () => {
    const bus = makeBus();
    const rhetoric = attachRhetoricTrack({ bus, llm: await overCap(), roster: [...ROSTER] });
    say(bus, THIRTEEN_WORDS, 'spk_a', 10);
    say(bus, THIRTEEN_WORDS, 'spk_b', 20);
    bus.emit('turn.changed', { from_roster_id: 'spk_b', to_roster_id: 'spk_a' }, 21);
    say(bus, THIRTEEN_WORDS, 'spk_a', 30);
    rhetoric.stop();
    await settles(() => rhetoric.settle());
  });

  test('context: a detection call in flight and a bubble pass behind it both settle', async () => {
    const bus = makeBus();
    const context = attachContextTrack({
      bus,
      llm: await overCap(),
      retriever: { name: 'none', retrieve: async () => ({ sources: [], empty: true }) },
      roster: [...ROSTER],
    });
    say(bus, THIRTEEN_WORDS, 'spk_a', 31);
    context.stop();
    await settles(() => context.settle());
  });

  test('verdict: the tail window flushed by stop() settles', async () => {
    const bus = makeBus();
    const llm = await overCap();
    const track = new VerdictTrack({
      bus,
      fastPass: new HaikuFastPass({ client: llm }),
      retriever: { name: 'none', retrieve: async () => ({ sources: [], empty: true }) },
      panel: { run: () => never() as never },
      dedup: { checkDuplicate: () => ({ duplicate: false }) as never, record: () => {} },
    });
    track.start();
    say(bus, 'The unemployment rate fell to four percent last year.', 'spk_a', 10);
    say(bus, 'And inflation is under three percent as well.', 'spk_a', 14);
    track.stop();
    await settles(() => track.settle());
  });
});

describe('shutdown with a track whose model call never returns', () => {
  test('rhetoric: settle() alone is pending forever; through the guard it costs the deadline', async () => {
    const bus = makeBus();
    const rhetoric = attachRhetoricTrack({ bus, llm: hangingLlm(), roster: [...ROSTER] });
    say(bus, THIRTEEN_WORDS, 'spk_a', 10);
    rhetoric.stop(); // flushes the open turn into a detector call that never answers

    const unbounded = await Promise.race([rhetoric.settle().then(() => 'settled'), sleep(100).then(() => 'still pending')]);
    assert.equal(unbounded, 'still pending', 'the premise: without a deadline this wait never ends');

    const { guard, lines } = guardWithLog();
    assert.equal(await guard.phase('rhetoric.settle', 50, () => rhetoric.settle()), 'deadline');
    assert.match(lines[0]!, /rhetoric\.settle did not finish/);
  });

  test('verdict: a fast pass that never returns is bounded the same way', async () => {
    const bus = makeBus();
    const fastPass: FastPass = { extract: (_w: ClaimWindow): Promise<CandidateClaim[]> => never() as never };
    const retriever: Retriever = { name: 'none', retrieve: async () => ({ sources: [], empty: true }) };
    const panel: VerificationPanel = { run: () => never() as never };
    const track = new VerdictTrack({
      bus,
      fastPass,
      retriever,
      panel,
      dedup: { checkDuplicate: () => ({ duplicate: false }) as never, record: () => {} },
    });
    track.start();
    say(bus, 'The unemployment rate fell to four percent last year.', 'spk_a', 10);
    say(bus, 'And inflation is under three percent as well.', 'spk_a', 14);

    const { guard } = guardWithLog();
    const outcome = await guard.phase('verdict.settle', 50, async () => {
      track.stop(); // the tail window is evaluated: fast pass, never answered
      await track.settle();
    });
    assert.equal(outcome, 'deadline');
    assert.deepEqual(guard.abandoned, [{ phase: 'verdict.settle', cause: 'deadline' }]);
  });

  test('context: a detection call that never returns is bounded the same way', async () => {
    const bus = makeBus();
    const context = attachContextTrack({
      bus,
      llm: hangingLlm(),
      retriever: { name: 'none', retrieve: async () => ({ sources: [], empty: true }) },
      roster: [...ROSTER],
    });
    // Past the first detection interval, so a detection call starts and never answers.
    say(bus, THIRTEEN_WORDS, 'spk_a', 31);

    const { guard } = guardWithLog();
    const outcome = await guard.phase('context.settle', 50, async () => {
      context.stop();
      await context.settle();
    });
    assert.equal(outcome, 'deadline');
  });

  test('a stuck stage does not stop the stages after it', async () => {
    const { guard } = guardWithLog();
    const order: string[] = [];
    await guard.phase('verdict.settle', 20, never);
    order.push('after-verdict');
    await guard.phase('rhetoric.settle', 20, async () => {
      order.push('rhetoric-ran');
    });
    order.push('after-rhetoric');
    assert.deepEqual(order, ['after-verdict', 'rhetoric-ran', 'after-rhetoric']);
    assert.deepEqual(guard.abandoned, [{ phase: 'verdict.settle', cause: 'deadline' }]);
  });
});
