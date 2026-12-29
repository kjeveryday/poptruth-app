// ── Poll manager tests ───────────────────────────────────────────────────────
//
// Drives createPollManager the way the real pipeline would: bus events in,
// TwitchClient calls and bus events out. A FakeTwitchClient stands in for the
// real Helix/chat client (owned elsewhere); a manually-flushed TimerFn stands in
// for wall-clock waiting, so every test is instant and deterministic (§6).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type {
  AudienceScorePayload,
  Envelope,
  EventType,
  PollClosedPayload,
  PollOpenedPayload,
  VerdictPayload,
} from '../core/envelope.ts';
import {
  buildPollTitle,
  createPollManager,
  isIntelligibleTruncation,
  POLL_TITLE_MAX_LEN,
  truncateAtWordBoundary,
  type PollManager,
} from './polls.ts';
import { DEFAULT_TWITCH_CONFIG, type ChannelTier, type TwitchClient, type TwitchConfig } from './types.ts';

// ── Fake Twitch client ───────────────────────────────────────────────────────

interface FakeClientBehavior {
  tier?: ChannelTier;
  createPoll?: () => Promise<{ id: string }>;
  endPoll?: () => Promise<{ votes: Record<string, number> }>;
  cancelPoll?: () => Promise<void>;
  postChat?: () => Promise<void>;
}

interface FakeClient extends TwitchClient {
  calls: {
    createPoll: { title: string; durationS: number }[];
    endPoll: string[];
    cancelPoll: string[];
    postChat: string[];
  };
}

function makeFakeClient(behavior: FakeClientBehavior = {}): FakeClient {
  let pollSeq = 0;
  const calls: FakeClient['calls'] = { createPoll: [], endPoll: [], cancelPoll: [], postChat: [] };

  return {
    tier: behavior.tier ?? 'affiliate_or_partner',
    chatConnected: true,
    calls,
    async createPoll(title, durationS) {
      calls.createPoll.push({ title, durationS });
      if (behavior.createPoll) return { ...(await behavior.createPoll()), title, choices: ['True', 'False'], duration_s: durationS };
      pollSeq += 1;
      return { id: `pol_${pollSeq}`, title, choices: ['True', 'False'], duration_s: durationS };
    },
    async endPoll(id) {
      calls.endPoll.push(id);
      if (behavior.endPoll) return { id, votes: (await behavior.endPoll()).votes };
      return { id, votes: { True: 10, False: 5 } };
    },
    async cancelPoll(id) {
      calls.cancelPoll.push(id);
      if (behavior.cancelPoll) await behavior.cancelPoll();
    },
    async postChat(message) {
      calls.postChat.push(message);
      if (behavior.postChat) await behavior.postChat();
    },
  };
}

// ── Manually-flushed timer ───────────────────────────────────────────────────

function makeManualTimer() {
  const queue: { ms: number; resolve: () => void }[] = [];
  const timer = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      queue.push({ ms, resolve });
    });
  return {
    timer,
    get pending() {
      return queue.length;
    },
    flushOne(): void {
      queue.shift()?.resolve();
    },
    flushAll(): void {
      while (queue.length > 0) queue.shift()!.resolve();
    },
  };
}

/** One tick past every currently-queued microtask — enough for any depth of
 *  chained `await`s triggered by a manual-timer flush to fully settle, since
 *  nothing in polls.ts schedules real timers itself (every wait goes through
 *  the injected TimerFn). */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// ── Harness ───────────────────────────────────────────────────────────────────

interface Harness {
  bus: SessionBus;
  clock: ManualMediaClock;
  client: FakeClient;
  manual: ReturnType<typeof makeManualTimer>;
  manager: PollManager;
  policy: FakePolicy;
  logs: string[];
  opened: PollOpenedPayload[];
  closed: PollClosedPayload[];
  scores: AudienceScorePayload[];
  setNow(ms: number): void;
  getNow(): number;
}

/** Stands in for the policy engine's cleared output: nothing reaches the poll manager
 *  unless a test explicitly `air`s it, which is exactly the property under test. */
interface FakePolicy {
  onAir(fn: (i: { event: Envelope<EventType> }) => void): () => void;
  onRetract(fn: (i: { target_id: string }) => void): () => void;
  air(event: Envelope<EventType>): void;
  retract(targetId: string): void;
}

function makeFakePolicy(): FakePolicy {
  const air = new Set<(i: { event: Envelope<EventType> }) => void>();
  const retract = new Set<(i: { target_id: string }) => void>();
  return {
    onAir: (fn) => (air.add(fn), () => air.delete(fn)),
    onRetract: (fn) => (retract.add(fn), () => retract.delete(fn)),
    air: (event) => air.forEach((fn) => fn({ event })),
    retract: (id) => retract.forEach((fn) => fn({ target_id: id })),
  };
}

function makeHarness(
  configOverrides: Partial<TwitchConfig> = {},
  clientBehavior: FakeClientBehavior = {},
  sessionStartWallMs = 0,
): Harness {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
  const client = makeFakeClient(clientBehavior);
  const manual = makeManualTimer();
  const logs: string[] = [];
  let now = 0;

  const config: TwitchConfig = { ...DEFAULT_TWITCH_CONFIG, ...configOverrides };
  const policy = makeFakePolicy();
  const manager = createPollManager(bus, client, config, {
    policy,
    sessionStartWallMs,
    nowMs: () => now,
    timer: manual.timer,
    onLog: (d) => logs.push(d),
  });

  const opened: PollOpenedPayload[] = [];
  const closed: PollClosedPayload[] = [];
  const scores: AudienceScorePayload[] = [];
  bus.on('poll.opened', (e) => opened.push(e.payload));
  bus.on('poll.closed', (e) => closed.push(e.payload));
  bus.on('audience.score', (e) => scores.push(e.payload));

  return {
    bus,
    clock,
    client,
    manual,
    manager,
    policy,
    logs,
    opened,
    closed,
    scores,
    setNow: (ms) => {
      now = ms;
    },
    getNow: () => now,
  };
}

function verdictPayload(overrides: Partial<VerdictPayload> = {}): VerdictPayload {
  return {
    claim: 'test claim',
    verdict: 'FALSE',
    explanation: 'test explanation',
    speaker_roster_id: 'spk_TEST',
    source_utterance_ids: ['evt_SRC'],
    sources: [{ url: 'https://example.com/a', publisher: 'Example' }],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
    ...overrides,
  };
}

/** Emits a verdict at a given media_ts, with `nowMs` set so audience_hears_at
 *  sits comfortably in the future (generous headroom) unless the test overrides
 *  it via `configOverrides`/explicit `nowAt`. */
function emitVerdict(h: Harness, mediaTs: number, nowAt: number, overrides: Partial<VerdictPayload> = {}): Envelope<'verdict'> {
  h.setNow(nowAt);
  const event = h.bus.emit('verdict', verdictPayload(overrides), mediaTs);
  h.policy.air(event); // the policy engine cleared it
  return event;
}

/** A verdict on the bus that the policy engine did NOT clear (suppressed, killed, never aired). */
function emitUncleared(h: Harness, mediaTs: number, nowAt: number, overrides: Partial<VerdictPayload> = {}): Envelope<'verdict'> {
  h.setNow(nowAt);
  return h.bus.emit('verdict', verdictPayload(overrides), mediaTs);
}

// ── §4.3 rules 10-11 / acceptance 6: title construction ─────────────────────

describe('buildPollTitle / truncation intelligibility', () => {
  test('a claim that already fits is never truncated', () => {
    const result = buildPollTitle('short claim');
    assert.deepEqual(result, { title: 'short claim', ok: true });
  });

  test('truncates at a word boundary with an ellipsis when it fits intelligibly', () => {
    const claim = 'the city council approved the new transit budget after months of public hearings and debate';
    const result = buildPollTitle(claim, 50);
    assert.equal(result.ok, true);
    assert.ok(result.title.length <= 50, `title "${result.title}" (${result.title.length}) exceeds 50`);
    assert.ok(result.title.endsWith('…'));
    assert.ok(!result.title.includes('  '), 'no double space at the cut point');
  });

  test('rejects a truncation that drops a trailing negation — meaning would flip (rule 11)', () => {
    const claim = 'Congress passed the bill but the president did not sign it into law';
    const result = buildPollTitle(claim, 40);
    assert.equal(result.ok, false, `expected untruncatable, got title "${result.title}"`);
  });

  test('rejects a truncation that drops the only figure in the claim (rule 11)', () => {
    const claim = 'Inflation peaked at 9.1 percent in June 2022 according to federal data';
    const result = buildPollTitle(claim, 20);
    assert.equal(result.ok, false, `expected untruncatable, got title "${result.title}"`);
  });

  test('a figure that survives truncation is fine', () => {
    const claim = '9.1 percent inflation was recorded even though many analysts expected a much smaller increase';
    const result = buildPollTitle(claim, 30);
    assert.equal(result.ok, true);
  });

  test('a single token longer than the whole budget has no safe word boundary', () => {
    const claim = 'a'.repeat(200);
    assert.equal(truncateAtWordBoundary(claim, 50), '');
    assert.equal(buildPollTitle(claim, 50).ok, false);
  });

  test('isIntelligibleTruncation directly: negation and figure heuristics', () => {
    assert.equal(isIntelligibleTruncation('the bill did not pass', 'the bill did', 15), false);
    assert.equal(isIntelligibleTruncation('the bill clearly passed today', 'the bill clearly', 20), true);
  });

  test('POLL_TITLE_MAX_LEN is the Twitch Helix title cap', () => {
    assert.equal(POLL_TITLE_MAX_LEN, 60);
  });
});

// ── §4.2 rule 9 / acceptance 5: SUBSTANTIALLY TRUE never polled ─────────────

describe('candidacy — verdict shape and confidence', () => {
  test('SUBSTANTIALLY TRUE is never polled — filtered before it is even a candidate', () => {
    const h = makeHarness();
    emitVerdict(h, 10, 5_000, { verdict: 'SUBSTANTIALLY TRUE', confidence: 0.95 });
    assert.equal(h.client.calls.createPoll.length, 0);
    assert.equal(h.manager.dropped.length, 0, 'not even recorded as a drop — never a candidate at all');
  });

  test('consider() defends against a non-pollable verdict reaching it directly (defense in depth)', () => {
    const h = makeHarness();
    const badCandidate = {
      claim_event_id: 'evt_BAD',
      claim_text: 'test',
      verdict: 'SUBSTANTIALLY TRUE',
      confidence: 0.95,
      claim_media_ts: 10,
      sources: [],
      audience_hears_at_ms: 1_000_000,
    } as unknown as Parameters<PollManager['consider']>[0];
    assert.equal(h.manager.consider(badCandidate, 0), 'not_pollable_verdict');
    assert.equal(h.manager.dropped.length, 1);
  });

  test('below poll_min_confidence is dropped, not scheduled', () => {
    const h = makeHarness();
    emitVerdict(h, 10, 5_000, { verdict: 'FALSE', confidence: 0.5 });
    assert.equal(h.client.calls.createPoll.length, 0);
    assert.equal(h.manager.dropped.at(-1)?.reason, 'below_confidence');
  });
});

// ── §4.1 rules 2-3 / §5: already-heard claims, via the manager ──────────────

describe('candidacy — timing', () => {
  test('a claim whose verdict lands too late is not pollable and is logged (§5)', () => {
    const h = makeHarness();
    // audience_hears_at = 0 + 10_000 + 45_000 = 55_000; arriving at 40_000ms
    // leaves only 15s headroom against a 25s poll duration.
    emitVerdict(h, 10, 40_000);
    assert.equal(h.manager.dropped.at(-1)?.reason, 'already_heard');
    assert.ok(
      h.logs.some((l) => l.includes('already heard')),
      'a diagnostic log line was produced (§5: high rate here means the pipeline is too slow)',
    );
    assert.equal(h.client.calls.createPoll.length, 0);
  });

  test('fixture: scripted-session.json claim_clearly_passed is dropped as already_heard end to end', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../fixtures/twitch/scripted-session.json', import.meta.url), 'utf8'),
    );
    const claim = fixture.claims.find((c: { id: string }) => c.id === 'claim_clearly_passed');
    const h = makeHarness(fixture.config, {}, fixture.session_start_wall_ms);
    emitVerdict(h, claim.claim_media_ts, claim.expect.verdict_arrives_at_ms, {
      verdict: claim.verdict,
      confidence: claim.confidence,
      claim: claim.claim_text,
    });
    assert.equal(h.manager.dropped.at(-1)?.reason, 'already_heard');
  });
});

// ── §4.2 rules 5-6 / acceptance 3: drop, never queue ─────────────────────────

describe('one poll at a time', () => {
  test('a second candidate arriving while a poll is active is dropped and logged, never queued (acceptance 3)', async () => {
    const h = makeHarness();
    // First candidate: opens cleanly.
    emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });
    h.manual.flushAll(); // fires at audience_hears_at -> opens the poll
    await settle();
    assert.equal(h.client.calls.createPoll.length, 1);
    assert.equal(h.opened.length, 1);

    // Second candidate, arriving while the first poll is still open.
    emitVerdict(h, 12, 1_000, { verdict: 'FALSE', confidence: 0.9 });
    assert.equal(h.manager.dropped.at(-1)?.reason, 'poll_active');
    assert.equal(h.client.calls.createPoll.length, 1, 'never a second poll while one is running');
    assert.ok(h.logs.some((l) => l.includes('poll_active')), 'the drop is logged, so coverage is measurable (rule 6)');
  });
});

// ── §4.2 rule 8 / acceptances 3-4: burst fixture ─────────────────────────────

describe('burst fixture — preference order and drop-not-queue', () => {
  test('FALSE wins over MISLEADING over TRUE among simultaneous candidates; the rest are dropped, not queued', async () => {
    const fixture = JSON.parse(readFileSync(new URL('../../fixtures/twitch/burst.json', import.meta.url), 'utf8'));
    const h = makeHarness(fixture.config, {}, fixture.session_start_wall_ms);

    const [c1, c2, c3, c4, c5] = fixture.claims;

    // Offer the four simultaneous candidates in fixture order.
    for (const c of [c1, c2, c3, c4]) {
      emitVerdict(h, c.claim_media_ts, c.expect.verdict_arrives_at_ms, {
        verdict: c.verdict,
        confidence: c.confidence,
        claim: c.claim_text,
      });
    }

    // burst_false_1 (c3) should hold the slot; the other three were displaced
    // or rejected by preference, all logged as poll_active, none queued.
    const droppedIds = h.manager.dropped.map((d) => d.candidate.claim_event_id);
    assert.equal(h.manager.dropped.length, 3, 'exactly the three non-FALSE candidates were dropped');
    assert.ok(h.manager.dropped.every((d) => d.reason === 'poll_active'));

    h.manual.flushAll();
    await settle();

    assert.equal(h.client.calls.createPoll.length, 1, 'exactly one poll ever opened');
    assert.equal(h.opened.length, 1);
    assert.ok(
      !droppedIds.includes(h.opened[0]!.claim_event_id),
      'the winning candidate is not among the dropped ones',
    );

    // The winning poll's title is built from burst_false_1's claim text.
    assert.ok(h.client.calls.createPoll[0]!.title.startsWith('the plant closed'));

    // A fifth candidate offered after the poll has genuinely opened is dropped
    // against an ACTIVE poll, not merely a pending one.
    emitVerdict(h, c5.claim_media_ts, c5.expect.verdict_arrives_at_ms, {
      verdict: c5.verdict,
      confidence: c5.confidence,
      claim: c5.claim_text,
    });
    assert.equal(h.manager.dropped.at(-1)?.reason, 'poll_active');
    assert.equal(h.client.calls.createPoll.length, 1, 'still just the one poll');
  });
});

// ── min_poll_interval_s ───────────────────────────────────────────────────────

describe('min_poll_interval_s', () => {
  test('a candidate arriving before the interval has elapsed since the last close is dropped', async () => {
    const h = makeHarness({ min_poll_interval_s: 120 });

    emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });
    h.manual.flushAll(); // opens
    await settle();
    h.manual.flushAll(); // closes (poll_duration_s later)
    await settle();
    assert.equal(h.client.calls.endPoll.length, 1);

    // 60s after close — inside the 120s minimum interval.
    const closedAt = h.getNow();
    emitVerdict(h, 300, closedAt + 60_000, { verdict: 'FALSE', confidence: 0.9 });
    assert.equal(h.manager.dropped.at(-1)?.reason, 'min_interval');
  });
});

// ── §4.4 reveal timing ────────────────────────────────────────────────────────

describe('reveal timing', () => {
  test('poll.closed (the overlay signal) fires only after both poll_duration_s and reveal_gap_s have elapsed', async () => {
    const h = makeHarness({ poll_duration_s: 25, reveal_gap_s: 3 });
    emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });

    h.manual.flushAll(); // -> opens
    await settle();
    assert.equal(h.opened.length, 1);
    assert.equal(h.closed.length, 0, 'not closed yet');

    h.manual.flushAll(); // -> closes, captures results, schedules the reveal wait
    await settle();
    assert.equal(h.closed.length, 0, 'results captured, but the reveal_gap_s wait has not elapsed yet');
    assert.equal(h.client.calls.endPoll.length, 1);

    h.manual.flushAll(); // -> reveal_gap_s elapses
    await settle();
    assert.equal(h.closed.length, 1, 'poll.closed now signals the overlay');
    assert.equal(h.client.calls.postChat.length, 1, 'chat result posted (rule 16)');
  });
});

// ── §4.4 rule 17 / acceptance 7: veto mid-poll ───────────────────────────────

describe('veto', () => {
  test('vetoing a claim while its poll is running cancels the poll, airs nothing, and excludes it from scoring (acceptance 7)', async () => {
    const h = makeHarness();
    const event = emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });

    h.manual.flushAll(); // opens
    await settle();
    assert.equal(h.opened.length, 1);
    const pollId = h.client.calls.createPoll.length; // sanity: exactly one poll open
    assert.equal(pollId, 1);

    h.bus.emit('producer.vetoed', {
      target_id: event.id,
      reason_code: 'verdict_wrong',
      note: null,
      aired_duration_s: 5,
      vetoed_at_media_ts: 12,
    });
    await settle();

    assert.equal(h.client.calls.cancelPoll.length, 1, 'cancelPoll was called');
    assert.equal(h.client.calls.endPoll.length, 0, 'never a normal close for a vetoed poll');

    // Nothing airs: even after the close/reveal timers would have fired,
    // poll.closed must never be emitted for this claim.
    h.manual.flushAll();
    await settle();
    h.manual.flushAll();
    await settle();
    assert.equal(h.closed.length, 0, 'rule 17: cancel the poll, air nothing');
    assert.equal(h.client.calls.postChat.length, 0);

    const record = h.manager.records.find((r) => r.claim_event_id === event.id);
    assert.ok(record, 'still recorded, for audit, but excluded');
    assert.equal(record!.excluded_from_scoring, true);
    assert.equal(record!.exclusion_reason, 'vetoed');
  });

  test('vetoing a claim while its poll is only pending (not yet opened) cancels the schedule — no poll ever opens', async () => {
    const h = makeHarness();
    const event = emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });

    h.bus.emit('producer.vetoed', {
      target_id: event.id,
      reason_code: null,
      note: null,
      aired_duration_s: 0,
      vetoed_at_media_ts: 1,
    });

    h.manual.flushAll(); // the (now-cancelled) schedule fire
    await settle();

    assert.equal(h.client.calls.createPoll.length, 0, 'never opened');
    assert.equal(h.manager.records.length, 0, 'nothing to record — no poll id was ever minted');
  });
});

// ── §4.7 rule 31 / acceptance 11: leaf behavior ─────────────────────────────

describe('leaf behavior', () => {
  test('every TwitchClient method rejecting leaves the bus flowing and throws nothing (acceptance 11)', async () => {
    const failing = () => Promise.reject(new Error('twitch is down'));
    const h = makeHarness(
      {},
      {
        createPoll: failing,
        endPoll: failing,
        cancelPoll: failing,
        postChat: failing,
      },
    );

    let unhandled: unknown = null;
    const onUnhandled = (err: unknown) => {
      unhandled = err;
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // First candidate: createPoll will reject.
      const event = emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });
      assert.doesNotThrow(() => h.manual.flushAll());
      await settle();
      await settle();

      assert.equal(h.opened.length, 0, 'createPoll failed, so nothing opened');
      assert.equal(h.manager.records.length, 0);

      // The bus keeps flowing regardless — unrelated events still deliver.
      let utteranceSeen = false;
      h.bus.on('session.ended', () => {
        utteranceSeen = true;
      });
      assert.doesNotThrow(() =>
        h.bus.emit('session.ended', { reason: 'operator_stop', duration_s: 10, utterance_count: 5 }),
      );
      assert.equal(utteranceSeen, true);

      // A veto against a claim that never got a poll must also not throw.
      assert.doesNotThrow(() =>
        h.bus.emit('producer.vetoed', {
          target_id: event.id,
          reason_code: null,
          note: null,
          aired_duration_s: 0,
          vetoed_at_media_ts: 1,
        }),
      );
      await settle();

      assert.equal(unhandled, null, `an unhandled rejection escaped: ${String(unhandled)}`);
      assert.ok(
        h.logs.some((l) => l.includes('TwitchClient.createPoll failed')),
        'the failure was logged, not silently lost',
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('createPoll succeeds but endPoll and postChat reject — poll still excluded cleanly, no throw', async () => {
    const h = makeHarness(
      {},
      {
        endPoll: () => Promise.reject(new Error('endPoll down')),
        postChat: () => Promise.reject(new Error('chat down')),
      },
    );

    let unhandled: unknown = null;
    const onUnhandled = (err: unknown) => {
      unhandled = err;
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const event = emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });
      h.manual.flushAll(); // open
      await settle();
      assert.equal(h.opened.length, 1);

      h.manual.flushAll(); // close attempt -> endPoll rejects
      await settle();

      const record = h.manager.records.find((r) => r.claim_event_id === event.id);
      assert.ok(record);
      assert.equal(record!.excluded_from_scoring, true);
      assert.equal(record!.exclusion_reason, 'no_votes');
      assert.equal(unhandled, null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

// ── §3.1 / §5 / acceptance 12: non-Affiliate channel ────────────────────────

describe('non-Affiliate channel', () => {
  test('polls disable cleanly at session start; every candidate is dropped as polls_disabled, and nothing throws', () => {
    const h = makeHarness({}, { tier: 'basic' });
    assert.equal(h.manager.pollsDisabled, true);
    assert.ok(h.logs.some((l) => l.includes('polls disabled')), 'logged clearly at session start (§5)');

    emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });
    assert.equal(h.manager.dropped.at(-1)?.reason, 'polls_disabled');
    assert.equal(h.client.calls.createPoll.length, 0);
  });

  test('an Affiliate/Partner channel leaves polls enabled', () => {
    const h = makeHarness({}, { tier: 'affiliate_or_partner' });
    assert.equal(h.manager.pollsDisabled, false);
  });
});

// ── §4.6 / §5: session end ───────────────────────────────────────────────────

describe('endSession', () => {
  test('zero polls ran all session -> no audience.score emitted (§5)', async () => {
    const h = makeHarness();
    await h.manager.endSession();
    assert.equal(h.scores.length, 0);
  });

  test('a poll still open at session end is closed, scored if it has votes, and the tally follows', async () => {
    const h = makeHarness({ poll_duration_s: 25, reveal_gap_s: 3 });
    emitVerdict(h, 10, 0, { verdict: 'FALSE', confidence: 0.9 });
    h.manual.flushAll(); // open
    await settle();
    assert.equal(h.opened.length, 1);

    // Session ends while the poll is still open (never got to flush the close timer).
    await h.manager.endSession();

    assert.equal(h.client.calls.endPoll.length, 1, 'closed at session end');
    assert.equal(h.manager.records.length, 1);
    assert.equal(h.scores.length, 1, 'default fake client returns True:10/False:5 -> a scoreable, non-tied result');
  });
});

// ── Cleared output only ──────────────────────────────────────────────────────

describe('polls are fed by the policy engine, not by raw verdict events', () => {
  test('a verdict on the bus that the engine did not clear never becomes a poll', async () => {
    const h = makeHarness();
    emitUncleared(h, 10, 0, { verdict: 'FALSE', confidence: 0.95 });
    h.manual.flushAll();
    await settle();
    assert.equal(h.client.calls.createPoll.length, 0);
    assert.equal(h.manager.dropped.length, 0, 'it was never a candidate, so not even a recorded drop');
  });

  test('the same verdict, once cleared, is polled at the moment the audience hears it', async () => {
    const h = makeHarness({ broadcast_delay_s: 45 });
    const v = emitUncleared(h, 10, 0);
    h.policy.air(v);
    assert.equal(h.client.calls.createPoll.length, 0, 'not before the audience hears the claim (10 + 45 s)');
    h.setNow(55_000);
    h.manual.flushAll();
    await settle();
    assert.equal(h.client.calls.createPoll.length, 1);
  });

  test('a card the engine takes back while its poll is pending cancels the poll', async () => {
    const h = makeHarness();
    const v = emitVerdict(h, 10, 0);
    h.policy.retract(v.id); // pulled, killed, auto-withdrawn, or withheld under a slate
    h.setNow(60_000);
    h.manual.flushAll();
    await settle();
    assert.equal(h.client.calls.createPoll.length, 0);
  });
});
