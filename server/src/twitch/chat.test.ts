import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TwitchChat } from './chat.ts';
import { FakeTwitchClient } from './client.ts';
import { AiredClaimIndexImpl } from './claims-index.ts';
import type { ChatThrottleConfig, AudienceScore } from './types.ts';
import type { SourceRef } from '../core/envelope.ts';

const src = (url: string): SourceRef => ({ url, publisher: 'Example Publisher' });

function makeClock(startMs = 0): { now: () => number; advance: (ms: number) => void } {
  let t = startMs;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('TwitchChat — auto-post (§4.5 rule 18, acceptance 8)', () => {
  test('auto-posts sources for FALSE and MISLEADING', async () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null });

    await chat.postVerdictSources('FALSE', 1, [src('https://example.com/false-claim')]);
    await chat.postVerdictSources('MISLEADING', 2, [src('https://example.com/misleading-claim')]);

    assert.equal(client.messages.length, 2);
    assert.match(client.messages[0]!.message, /claim 1 sources/);
    assert.match(client.messages[1]!.message, /claim 2 sources/);
  });

  test('does NOT auto-post for TRUE, SUBSTANTIALLY TRUE, or UNVERIFIABLE', async () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null });

    await chat.postVerdictSources('TRUE', 1, [src('https://example.com/true-claim')]);
    await chat.postVerdictSources('SUBSTANTIALLY TRUE', 2, [src('https://example.com/subtrue-claim')]);
    await chat.postVerdictSources('UNVERIFIABLE', 3, [src('https://example.com/unverifiable-claim')]);

    assert.equal(client.messages.length, 0);
  });
});

describe('TwitchChat — !sources command (rule 20, acceptance 9)', () => {
  test('!sources <id> returns sources for an aired claim', () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null });

    const id = index.register('evt_1', [src('https://example.com/aired')]);
    client.emitChatMessage({ userId: 'u1', username: 'viewer1', text: `!sources ${id}` });

    assert.equal(client.messages.length, 1);
    assert.match(client.messages[0]!.message, /claim 1 sources: Example Publisher https:\/\/example\.com\/aired/);
  });

  test('!sources for a suppressed (never-registered) claim returns not-found and never leaks its content', () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null });

    // One claim airs and gets id 1. A second claim's sources exist in the
    // caller's world but is suppressed before air, so it is deliberately never
    // passed to index.register() — the only way this codebase produces a
    // "suppressed" claim.
    const airedId = index.register('evt_aired', [src('https://example.com/aired')]);
    const suppressedSourceUrl = 'https://example.com/suppressed-secret-evidence';

    // Guess a wide range of ids, including the one immediately after the aired
    // claim (where a naively-implemented index might have reserved a slot for
    // the suppressed claim even though it wasn't displayed).
    for (const guess of [airedId + 1, airedId + 2, 0, -1, 999]) {
      client.emitChatMessage({ userId: `u_${guess}`, username: 'viewer', text: `!sources ${guess}` });
    }

    assert.equal(client.messages.length, 5);
    for (const m of client.messages) {
      assert.match(m.message, /not found/);
      assert.ok(!m.message.includes(suppressedSourceUrl), 'suppressed claim content must never appear');
    }
  });

  test('!sources for an unknown or non-numeric id replies not-found', () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null });
    void chat;

    client.emitChatMessage({ userId: 'u1', username: 'viewer1', text: '!sources banana' });
    assert.equal(client.messages.length, 1);
    assert.match(client.messages[0]!.message, /not found/);
  });
});

describe('TwitchChat — !score command (rule 21)', () => {
  test('!score returns the running audience accuracy', () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const score: AudienceScore = { correct: 7, total: 10, percentage: 70 };
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => score });

    client.emitChatMessage({ userId: 'u1', username: 'viewer1', text: '!score' });

    assert.equal(client.messages.length, 1);
    assert.match(client.messages[0]!.message, /7\/10/);
    assert.match(client.messages[0]!.message, /70%/);
  });

  test('!score with no polls yet reports no tally rather than crashing', () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null });
    void chat;

    client.emitChatMessage({ userId: 'u1', username: 'viewer1', text: '!score' });
    assert.equal(client.messages.length, 1);
    assert.match(client.messages[0]!.message, /no audience score/);
  });
});

describe('TwitchChat — throttle drops rather than queues (rule 22, acceptance 10)', () => {
  test('a synthetic burst drops excess messages instead of queueing them', async () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const clock = makeClock();
    const throttle: ChatThrottleConfig = { max_per_window: 3, window_ms: 10_000, per_user_command_interval_ms: 5_000 };
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null, throttle, now: clock.now });

    // 10 verdicts arrive in a tight burst, all within the same window.
    for (let i = 1; i <= 10; i++) {
      await chat.postVerdictSources('FALSE', i, [src(`https://example.com/${i}`)]);
    }

    assert.equal(client.messages.length, 3, 'only the window capacity is ever sent');
    assert.equal(chat.drops.throttled, 7, 'the rest are dropped, not queued for later');
  });

  test('the window recovers once messages age out, without replaying drops', async () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const clock = makeClock();
    const throttle: ChatThrottleConfig = { max_per_window: 2, window_ms: 1_000, per_user_command_interval_ms: 500 };
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null, throttle, now: clock.now });

    await chat.postVerdictSources('FALSE', 1, [src('https://example.com/1')]);
    await chat.postVerdictSources('FALSE', 2, [src('https://example.com/2')]);
    await chat.postVerdictSources('FALSE', 3, [src('https://example.com/3')]); // dropped, window full
    assert.equal(client.messages.length, 2);

    clock.advance(1_100); // window fully ages out
    await chat.postVerdictSources('FALSE', 4, [src('https://example.com/4')]);

    // The dropped #3 is never replayed — only the fresh #4 shows up.
    assert.equal(client.messages.length, 3);
    assert.ok(!client.messages.some((m) => m.message.includes('claim 3')));
    assert.ok(client.messages.some((m) => m.message.includes('claim 4')));
  });
});

describe('TwitchChat — per-user command rate limit (rule 23)', () => {
  test('a flood of commands from one viewer beyond the interval is dropped silently', () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const clock = makeClock();
    const throttle = { max_per_window: 100, window_ms: 60_000, per_user_command_interval_ms: 10_000 };
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => ({ correct: 1, total: 1, percentage: 100 }), throttle, now: clock.now });

    for (let i = 0; i < 5; i++) {
      client.emitChatMessage({ userId: 'flooder', username: 'flooder', text: '!score' });
    }
    assert.equal(client.messages.length, 1, 'only the first command in the interval is honored');

    clock.advance(10_000);
    client.emitChatMessage({ userId: 'flooder', username: 'flooder', text: '!score' });
    assert.equal(client.messages.length, 2, 'a new command is allowed once the interval has elapsed');
  });

  test('different viewers are rate-limited independently of one another', () => {
    const client = new FakeTwitchClient();
    const index = new AiredClaimIndexImpl();
    const clock = makeClock();
    const throttle = { max_per_window: 100, window_ms: 60_000, per_user_command_interval_ms: 10_000 };
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => ({ correct: 1, total: 1, percentage: 100 }), throttle, now: clock.now });

    client.emitChatMessage({ userId: 'alice', username: 'alice', text: '!score' });
    client.emitChatMessage({ userId: 'bob', username: 'bob', text: '!score' });
    assert.equal(client.messages.length, 2);
  });
});

describe('TwitchChat — disconnect drops the due post, no backfill (§5)', () => {
  test('a post due while chat is disconnected is dropped and never sent on reconnect', async () => {
    const client = new FakeTwitchClient({ chatConnected: false });
    const index = new AiredClaimIndexImpl();
    const chat = new TwitchChat({ client, claimIndex: index, getScore: () => null });

    await chat.postVerdictSources('FALSE', 1, [src('https://example.com/1')]);
    assert.equal(client.messages.length, 0);
    assert.equal(chat.drops.disconnected, 1);

    // Reconnect: nothing is replayed for the dropped post.
    client.setChatConnected(true);
    assert.equal(client.messages.length, 0);

    // A NEW post after reconnect goes through normally.
    await chat.postVerdictSources('FALSE', 2, [src('https://example.com/2')]);
    assert.equal(client.messages.length, 1);
  });
});
