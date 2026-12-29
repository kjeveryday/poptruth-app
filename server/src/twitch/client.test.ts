import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Backoff } from '../feed/ingest/backoff.ts';
import {
  TwitchIrcHelixClient,
  FakeTwitchClient,
  PollsDisabledError,
  type ChatSocket,
  type TwitchClientOptions,
} from './client.ts';

// ── Test helpers ─────────────────────────────────────────────────────────────

/** A scriptable stand-in for `tls.TLSSocket`, driven by direct method calls
 *  instead of a real socket — same idea as FakeRtmpSource in
 *  feed/ingest/rtmp-source.ts. */
class ScriptedSocket implements ChatSocket {
  written: string[] = [];
  destroyed = false;
  #listeners: {
    data: Array<(chunk: Buffer | string) => void>;
    close: Array<() => void>;
    error: Array<(err: Error) => void>;
  } = { data: [], close: [], error: [] };

  write(data: string, cb?: (err?: Error) => void): boolean {
    this.written.push(data);
    cb?.();
    return true;
  }

  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'data' | 'close' | 'error', listener: (...args: never[]) => void): unknown {
    (this.#listeners[event] as Array<(...args: never[]) => void>).push(listener);
    return this;
  }

  end(): void {}
  destroy(): void {
    this.destroyed = true;
  }

  emitData(line: string): void {
    for (const l of this.#listeners.data) l(Buffer.from(`${line}\r\n`));
  }
  emitClose(): void {
    for (const l of this.#listeners.close) l();
  }
  emitError(err: Error): void {
    for (const l of this.#listeners.error) l(err);
  }
}

/** Flushes pending microtasks (fetch fakes, chained `.then`s) so a test can
 *  observe state that settles asynchronously before the socket exists. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function fakeHelixResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

type FetchInput = Parameters<typeof fetch>[0];
interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

function makeFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: FetchInput, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function usersResponse(broadcasterType: 'affiliate' | 'partner' | ''): Response {
  return fakeHelixResponse(200, {
    data: [{ id: 'bcaster_1', login: 'thechannel', broadcaster_type: broadcasterType }],
  });
}

const instantSleep = async (): Promise<void> => {};

function baseOptions(overrides: Partial<TwitchClientOptions> = {}): TwitchClientOptions {
  return {
    login: 'thechannel',
    clientId: 'client_abc',
    initialToken: { token: 'initial-token', expiresAtMs: 1_000_000 },
    refreshToken: async () => ({ token: 'refreshed-token', expiresAtMs: 2_000_000 }),
    onAlert: () => {},
    connectChat: () => new ScriptedSocket(),
    sleep: instantSleep,
    now: () => 0,
    backoff: new Backoff({ random: () => 0.5, ceiling: 3, baseMs: 1, capMs: 5 }),
    ...overrides,
  };
}

// ── Tier detection at session start ─────────────────────────────────────────

describe('TwitchIrcHelixClient — tier detection (§3.1, §4.7 rule 29)', () => {
  test('affiliate channel: tier is detected once at session start', async () => {
    const sockets: ScriptedSocket[] = [];
    const { fetchImpl, calls } = makeFetch((url) => {
      assert.match(url, /\/users\?login=thechannel/);
      return usersResponse('affiliate');
    });
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };

    const clientPromise = TwitchIrcHelixClient.connect(baseOptions({ fetchImpl, connectChat }));
    await flush();
    sockets[0]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome');
    const client = await clientPromise;

    assert.equal(client.tier, 'affiliate_or_partner');
    assert.equal(calls.length, 1, 'tier is looked up exactly once, at session start');
  });

  test('non-Affiliate channel: polls disable cleanly at session start, chat still works (acceptance 12)', async () => {
    const sockets: ScriptedSocket[] = [];
    const { fetchImpl, calls } = makeFetch(() => usersResponse(''));
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };
    const alerts: string[] = [];

    const clientPromise = TwitchIrcHelixClient.connect(
      baseOptions({ fetchImpl, connectChat, onAlert: (msg) => alerts.push(msg) }),
    );
    await flush();
    sockets[0]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome');
    const client = await clientPromise;

    assert.equal(client.tier, 'basic');
    assert.ok(alerts.some((a) => /polls disabled/.test(a)), 'disabling is logged clearly at start');
    assert.equal(client.chatConnected, true, 'chat still works on a non-Affiliate channel');

    // The FIRST poll attempt mid-broadcast must reject cleanly using the
    // already-known tier — it must NOT be the moment that discovers the
    // channel can't run polls (that happened at session start above), and it
    // must not touch the network at all.
    const callsBeforePoll = calls.length;
    await assert.rejects(() => client.createPoll('is this true', 25), PollsDisabledError);
    assert.equal(calls.length, callsBeforePoll, 'createPoll never calls Helix when polls are disabled');
  });

  test('tier detection failure fails safe toward disabling polls, and does not block chat', async () => {
    const sockets: ScriptedSocket[] = [];
    const { fetchImpl } = makeFetch(() => fakeHelixResponse(500, { error: 'boom' }));
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };

    const clientPromise = TwitchIrcHelixClient.connect(baseOptions({ fetchImpl, connectChat }));
    await flush();
    sockets[0]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome');
    const client = await clientPromise;

    assert.equal(client.tier, 'basic');
    assert.equal(client.chatConnected, true);
  });
});

// ── Independence: chat and polls fail independently (rule 30, acceptance 11) ─

describe('TwitchIrcHelixClient — chat and polls fail independently', () => {
  test('chat repeatedly failing does not stop polls from working', async () => {
    const sockets: ScriptedSocket[] = [];
    const { fetchImpl } = makeFetch((url, init) => {
      if (url.includes('/users')) return usersResponse('affiliate');
      if (init?.method === 'POST') {
        return fakeHelixResponse(200, {
          data: [{ id: 'poll_1', title: 'x', choices: [{ id: 'c1', title: 'True', votes: 0 }], duration: 25, status: 'ACTIVE' }],
        });
      }
      return fakeHelixResponse(200, { data: [] });
    });
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };

    const clientPromise = TwitchIrcHelixClient.connect(
      baseOptions({ fetchImpl, connectChat, backoff: new Backoff({ random: () => 0.5, ceiling: 2, baseMs: 1, capMs: 2 }) }),
    );
    await flush();
    // The very first chat connection attempt fails outright.
    sockets[0]!.emitError(new Error('ECONNRESET'));
    const client = await clientPromise;

    assert.equal(client.chatConnected, false);

    // Let the reconnect loop run to exhaustion, failing every attempt.
    await flush();
    for (let i = 1; i < sockets.length; i++) sockets[i]?.emitError(new Error('ECONNRESET again'));
    await flush();
    await flush();

    assert.equal(client.chatConnected, false, 'chat never recovers in this scenario');

    // Polls, which share no state with chat, work throughout and after.
    const poll = await client.createPoll('inflation peaked at 9.1 percent', 25);
    assert.equal(poll.id, 'poll_1');
  });

  test('Helix (polls) failing repeatedly does not affect chat', async () => {
    const sockets: ScriptedSocket[] = [];
    let pollCallCount = 0;
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes('/users')) return usersResponse('affiliate');
      pollCallCount++;
      throw new Error('Twitch Helix is down');
    });
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };

    const clientPromise = TwitchIrcHelixClient.connect(baseOptions({ fetchImpl, connectChat }));
    await flush();
    sockets[0]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome');
    const client = await clientPromise;

    assert.equal(client.chatConnected, true);

    await assert.rejects(() => client.createPoll('claim text', 25));
    await assert.rejects(() => client.endPoll('poll_1'));
    await assert.rejects(() => client.cancelPoll('poll_1'));
    assert.equal(pollCallCount, 3);

    // Chat is completely unaffected — still connected, still able to post.
    assert.equal(client.chatConnected, true);
    await client.postChat('source link here');
    assert.ok(sockets[0]!.written.some((w) => w.includes('PRIVMSG')));
  });
});

// ── Token refresh before expiry (rule 29) ───────────────────────────────────

describe('TwitchIrcHelixClient — token refresh', () => {
  test('refreshes the token before it expires, proactively, not on failure', async () => {
    const sockets: ScriptedSocket[] = [];
    const seenAuthHeaders: string[] = [];
    const { fetchImpl } = makeFetch((url, init) => {
      if (url.includes('/users')) return usersResponse('affiliate');
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
      seenAuthHeaders.push(auth);
      return fakeHelixResponse(200, {
        data: [{ id: 'poll_1', title: 'x', choices: [{ id: 'c1', title: 'True', votes: 3 }], duration: 25, status: 'TERMINATED' }],
      });
    });
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };

    let refreshCalls = 0;
    let nowMs = 0;
    const clientPromise = TwitchIrcHelixClient.connect(
      baseOptions({
        fetchImpl,
        connectChat,
        now: () => nowMs,
        // Expires very soon; a 5-minute default margin means we're already "due".
        initialToken: { token: 'about-to-expire', expiresAtMs: 1_000 },
        refreshMarginMs: 5 * 60_000,
        refreshToken: async () => {
          refreshCalls++;
          return { token: 'fresh-token', expiresAtMs: nowMs + 60 * 60_000 };
        },
      }),
    );
    await flush();
    sockets[0]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome');
    const client = await clientPromise;

    await client.endPoll('poll_1');

    assert.equal(refreshCalls, 1, 'refreshed before use, proactively');
    assert.ok(seenAuthHeaders.some((h) => h === 'Bearer fresh-token'));
  });

  test('a refresh failure logs/alerts and keeps using the existing token rather than throwing', async () => {
    const sockets: ScriptedSocket[] = [];
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes('/users')) return usersResponse('affiliate');
      return fakeHelixResponse(200, {
        data: [{ id: 'poll_1', title: 'x', choices: [], duration: 25, status: 'TERMINATED' }],
      });
    });
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };
    const alerts: string[] = [];

    const clientPromise = TwitchIrcHelixClient.connect(
      baseOptions({
        fetchImpl,
        connectChat,
        initialToken: { token: 'stale-token', expiresAtMs: 0 },
        refreshMarginMs: 999_999_999,
        refreshToken: async () => {
          throw new Error('refresh endpoint down');
        },
        onAlert: (msg) => alerts.push(msg),
      }),
    );
    await flush();
    sockets[0]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome');
    const client = await clientPromise;

    await client.endPoll('poll_1'); // does not throw despite refresh failing
    assert.ok(alerts.some((a) => /token refresh failed/.test(a)));
  });
});

// ── Chat reconnect with backoff ─────────────────────────────────────────────

describe('TwitchIrcHelixClient — chat reconnect', () => {
  test('reconnects with backoff after a disconnect, and recovers', async () => {
    const sockets: ScriptedSocket[] = [];
    const { fetchImpl } = makeFetch(() => usersResponse('affiliate'));
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };
    const sleeps: number[] = [];

    const clientPromise = TwitchIrcHelixClient.connect(
      baseOptions({
        fetchImpl,
        connectChat,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        backoff: new Backoff({ random: () => 0.5, ceiling: 5, baseMs: 10, capMs: 100 }),
      }),
    );
    await flush();
    sockets[0]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome');
    const client = await clientPromise;
    assert.equal(client.chatConnected, true);

    // Connection drops.
    sockets[0]!.emitClose();
    await flush();
    assert.equal(client.chatConnected, false);
    assert.equal(sleeps.length, 1, 'backoff was consulted before reconnecting');

    // Reconnect attempt succeeds.
    await flush();
    assert.equal(sockets.length, 2, 'a new socket was opened for the reconnect attempt');
    sockets[1]!.emitData(':tmi.twitch.tv 001 thechannel :Welcome back');
    await flush();
    assert.equal(client.chatConnected, true);
  });
});

// ── Every method resolves or rejects cleanly — nothing throws synchronously ──

describe('TwitchIrcHelixClient — leaf-failure guarantee (rule 31, acceptance 11)', () => {
  test('every client method fails as a rejected promise, never a synchronous throw', async () => {
    const sockets: ScriptedSocket[] = [];
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes('/users')) return usersResponse('affiliate');
      throw new Error('Helix down');
    });
    const connectChat = () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    };

    const clientPromise = TwitchIrcHelixClient.connect(baseOptions({ fetchImpl, connectChat }));
    await flush();
    sockets[0]!.emitError(new Error('chat down too'));
    const client = await clientPromise;

    for (const call of [
      () => client.createPoll('x', 25),
      () => client.endPoll('poll_1'),
      () => client.cancelPoll('poll_1'),
      () => client.postChat('hi'),
    ]) {
      let thrown = false;
      let promise: Promise<unknown> | undefined;
      try {
        promise = call();
      } catch {
        thrown = true;
      }
      assert.equal(thrown, false, 'must not throw synchronously');
      await assert.rejects(() => promise!);
    }
  });
});

// ── FakeTwitchClient surface, for other agents ──────────────────────────────

describe('FakeTwitchClient', () => {
  test('records posted chat messages in order', async () => {
    const fake = new FakeTwitchClient();
    await fake.postChat('hello');
    await fake.postChat('world');
    assert.deepEqual(fake.messages.map((m) => m.message), ['hello', 'world']);
  });

  test('tier is settable and gates createPoll the same way as the real client', async () => {
    const fake = new FakeTwitchClient({ tier: 'basic' });
    await assert.rejects(() => fake.createPoll('x', 25), PollsDisabledError);
    fake.setTier('affiliate_or_partner');
    const poll = await fake.createPoll('x', 25);
    assert.ok(poll.id);
  });

  test('failNext injects a one-shot failure per method', async () => {
    const fake = new FakeTwitchClient();
    fake.failNext('postChat', new Error('scripted failure'));
    await assert.rejects(() => fake.postChat('will fail'), /scripted failure/);
    await fake.postChat('will succeed');
    assert.equal(fake.messages.length, 1);
  });

  test('setChatConnected toggles postChat availability', async () => {
    const fake = new FakeTwitchClient();
    fake.setChatConnected(false);
    await assert.rejects(() => fake.postChat('x'));
    fake.setChatConnected(true);
    await fake.postChat('x');
    assert.equal(fake.messages.length, 1);
  });

  test('emitChatMessage drives onChatMessage handlers, for exercising commands', () => {
    const fake = new FakeTwitchClient();
    const received: string[] = [];
    fake.onChatMessage((msg) => received.push(msg.text));
    fake.emitChatMessage({ userId: 'u1', username: 'viewer', text: '!score' });
    assert.deepEqual(received, ['!score']);
  });

  test('setPollVotes controls what endPoll returns', async () => {
    const fake = new FakeTwitchClient();
    const poll = await fake.createPoll('x', 25);
    fake.setPollVotes(poll.id, { True: 10, False: 3 });
    const result = await fake.endPoll(poll.id);
    assert.deepEqual(result.votes, { True: 10, False: 3 });
  });
});
