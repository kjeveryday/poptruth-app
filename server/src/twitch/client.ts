// ── Twitch client — Helix polls + IRC chat over plain sockets ──────────────────
// prds/twitch-channel.md §3.1, §4.7. THE SEAMS (`TwitchClient`, `ChannelTier`, …)
// live in ./types.ts and are implemented here exactly, not edited.
//
// Non-goals: no poll scheduling/selection (scheduler.ts), no poll-result
// scoring (scoring.ts), no chat throttling/commands (chat.ts), no claim
// indexing (claims-index.ts), no overlay rendering, no model calls.
//
// This component is a LEAF (CLAUDE.md non-negotiable 1, §4.7 rule 31): Twitch
// being down must never affect the broadcast pipeline. Every public method on
// TwitchIrcHelixClient is `async`, so nothing here throws synchronously — a
// failure always surfaces as a rejected Promise the caller can `.catch()`, and
// before rejecting this module always calls the injected `onAlert` so the
// failure is visible to the operator (log, alert, continue).
//
// STACK: no new npm dependencies. Chat is a plain TCP/TLS line protocol
// (`node:tls`), Helix is HTTPS (`fetch`). No Twitch library.
//
// TOKEN: the OAuth token is a constructor/factory parameter, never an env var
// (none is pinned in this repo — the caller must supply one with scopes
// `channel:manage:polls`, `chat:read`, `chat:edit`). It is never logged or
// included in any alert payload this module produces.
//
// INDEPENDENCE (§4.7 rule 30, acceptance 11): polls and chat are modeled as two
// state machines that share only read-only credentials (token/clientId/login).
// Polls have NO state machine at all — §4.1 rule "polls do not reconnect, each
// is a discrete API call" means createPoll/endPoll/cancelPoll are stateless
// fetches gated only by a tier check computed once at session start. Chat is
// the only stateful piece (the IRC socket + reconnect backoff). Because poll
// methods never read or write chat's socket/backoff/state fields, a chat
// failure cannot reach a poll call and vice versa — see client.test.ts's
// "independence" tests for a demonstration against the real class, not just
// the fake.

import { connect as tlsConnect } from 'node:tls';
import { Backoff, realTimer, type TimerFn } from '../feed/ingest/backoff.ts';
import type { ChannelTier, TwitchClient, TwitchPoll, TwitchPollResult } from './types.ts';

const IRC_HOST = 'irc.chat.twitch.tv';
const IRC_PORT = 6697;
const DEFAULT_HELIX_BASE_URL = 'https://api.twitch.tv/helix';
const DEFAULT_REFRESH_MARGIN_MS = 5 * 60_000;

// ── Errors ───────────────────────────────────────────────────────────────────

/** §3.1 / §5 / acceptance 12: raised instead of ever attempting a poll call on a
 *  non-Affiliate channel. Tier is decided once, at session start — this is never
 *  thrown as a surprise mid-broadcast, only as the deterministic outcome of a
 *  tier already known before the caller asked. */
export class PollsDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PollsDisabledError';
  }
}

// ── Credentials & refresh (§4.7 rule 29) ────────────────────────────────────

export interface TwitchTokenState {
  token: string;
  expiresAtMs: number;
}

/** Caller-supplied: this module has no knowledge of how a token is minted (no
 *  client secret, no token endpoint pinned anywhere in this repo). Called
 *  proactively, before expiry — never in reaction to a failed call. */
export type RefreshTokenFn = () => Promise<TwitchTokenState>;

/** §4.7 rule 31: log, alert, continue. Never throws, never awaited. */
export type TwitchAlert = (message: string, detail?: unknown) => void;

// ── Chat transport seam ─────────────────────────────────────────────────────
//
// Structurally satisfied by `tls.TLSSocket` (the production transport) and by a
// hand-rolled fake in tests — neither this file nor its tests need to open a
// real socket to exercise the IRC state machine.

export interface ChatSocket {
  write(data: string, cb?: (err?: Error) => void): boolean;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  end(): void;
  destroy(): void;
}

export type ConnectChatFn = (host: string, port: number) => ChatSocket;

const defaultConnectChat: ConnectChatFn = (host, port) =>
  tlsConnect({ host, port, rejectUnauthorized: true }) as unknown as ChatSocket;

// ── Inbound chat (extra surface, on top of the pinned TwitchClient) ────────────
//
// types.ts's TwitchClient has no inbound-message method — it only needs to post.
// Reading viewer commands (rules 20-21) is chat.ts's job, but it needs a way to
// receive lines from *this* module's socket, so both the real client and the
// fake also implement this small additional interface. Nothing in types.ts is
// edited; TwitchClient is still implemented exactly as given.

export interface IncomingChatMessage {
  userId: string;
  username: string;
  text: string;
}

export interface ChatMessageSource {
  onChatMessage(handler: (msg: IncomingChatMessage) => void): void;
}

// ── Helix wire shapes (subset actually used) ────────────────────────────────

interface HelixUsersResponse {
  data: Array<{ id: string; login: string; broadcaster_type: string }>;
}

interface HelixPollChoice {
  id: string;
  title: string;
  votes: number;
}

interface HelixPollsResponse {
  data: Array<{
    id: string;
    title: string;
    choices: HelixPollChoice[];
    duration: number;
    status: string;
  }>;
}

// ── Real client ──────────────────────────────────────────────────────────────

export interface TwitchClientOptions {
  /** Bot/broadcaster login. Also the IRC channel name and the Helix user to
   *  resolve for tier + broadcaster id. */
  login: string;
  /** Helix `Client-Id` header, required on every call. */
  clientId: string;
  initialToken: TwitchTokenState;
  refreshToken: RefreshTokenFn;
  onAlert: TwitchAlert;
  /** How long before expiry to proactively refresh. Default 5 minutes. */
  refreshMarginMs?: number;
  helixBaseUrl?: string;
  fetchImpl?: typeof fetch;
  connectChat?: ConnectChatFn;
  backoff?: Backoff;
  sleep?: TimerFn;
  now?: () => number;
}

type ChatState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

/**
 * Everything this component needs from Twitch, for real: Helix over `fetch` for
 * polls, IRC over `node:tls` for chat. See the module header for how polls and
 * chat are kept independent.
 */
export class TwitchIrcHelixClient implements TwitchClient, ChatMessageSource {
  readonly #tier: ChannelTier;
  readonly #broadcasterId: string | null;
  readonly #login: string;
  readonly #clientId: string;
  readonly #alert: TwitchAlert;
  readonly #refreshTokenFn: RefreshTokenFn;
  readonly #refreshMarginMs: number;
  readonly #helixBaseUrl: string;
  readonly #fetchImpl: typeof fetch;
  readonly #connectChatFn: ConnectChatFn;
  readonly #backoff: Backoff;
  readonly #sleep: TimerFn;
  readonly #now: () => number;
  readonly #messageHandlers: Array<(msg: IncomingChatMessage) => void> = [];

  #token: string;
  #tokenExpiresAtMs: number;
  #refreshInFlight: Promise<void> | null = null;
  #socket: ChatSocket | null = null;
  #chatState: ChatState = 'disconnected';
  #stopped = false;

  private constructor(
    tier: ChannelTier,
    broadcasterId: string | null,
    opts: TwitchClientOptions,
  ) {
    this.#tier = tier;
    this.#broadcasterId = broadcasterId;
    this.#login = opts.login;
    this.#clientId = opts.clientId;
    this.#token = opts.initialToken.token;
    this.#tokenExpiresAtMs = opts.initialToken.expiresAtMs;
    this.#refreshTokenFn = opts.refreshToken;
    this.#alert = opts.onAlert;
    this.#refreshMarginMs = opts.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
    this.#helixBaseUrl = opts.helixBaseUrl ?? DEFAULT_HELIX_BASE_URL;
    this.#fetchImpl = opts.fetchImpl ?? fetch;
    this.#connectChatFn = opts.connectChat ?? defaultConnectChat;
    this.#backoff = opts.backoff ?? new Backoff();
    this.#sleep = opts.sleep ?? realTimer;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * §3.1 / §4.7 rule 29 / acceptance 12: detects tier at session start (once,
   * via Helix), then attempts the first chat connection. Resolves whether or
   * not chat succeeds — a chat failure at startup is exactly the kind of leaf
   * failure rule 31 says must never block the rest of the broadcast, so it is
   * logged/alerted here and the factory still resolves.
   */
  static async connect(opts: TwitchClientOptions): Promise<TwitchIrcHelixClient> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const helixBaseUrl = opts.helixBaseUrl ?? DEFAULT_HELIX_BASE_URL;
    const detection = await TwitchIrcHelixClient.#detectTier(
      fetchImpl,
      helixBaseUrl,
      opts.clientId,
      opts.initialToken.token,
      opts.login,
    );
    if (detection.tier === 'basic') {
      // §3.1 / §5: "If the channel is not Affiliate, polls are disabled and
      // everything else still runs... log it clearly rather than failing on
      // the first poll attempt mid-broadcast." This is that log point.
      opts.onAlert(
        detection.detectionFailed
          ? 'channel tier could not be confirmed at session start; polls disabled defensively'
          : 'channel is not Affiliate/Partner; polls disabled for this session, chat still runs',
        detection.error,
      );
    } else {
      opts.onAlert(`channel tier detected: ${detection.tier}`, undefined);
    }

    const client = new TwitchIrcHelixClient(detection.tier, detection.broadcasterId, opts);
    await client.#connectChatOnce();
    return client;
  }

  static async #detectTier(
    fetchImpl: typeof fetch,
    helixBaseUrl: string,
    clientId: string,
    token: string,
    login: string,
  ): Promise<{ tier: ChannelTier; broadcasterId: string | null; detectionFailed: boolean; error?: unknown }> {
    try {
      const res = await fetchImpl(`${helixBaseUrl}/users?login=${encodeURIComponent(login)}`, {
        headers: { Authorization: `Bearer ${token}`, 'Client-Id': clientId },
      });
      if (!res.ok) throw new Error(`Helix /users failed: ${res.status}`);
      const json = (await res.json()) as HelixUsersResponse;
      const user = json.data[0];
      if (!user) throw new Error(`Helix /users returned no data for login "${login}"`);
      const tier: ChannelTier =
        user.broadcaster_type === 'affiliate' || user.broadcaster_type === 'partner'
          ? 'affiliate_or_partner'
          : 'basic';
      return { tier, broadcasterId: user.id, detectionFailed: false };
    } catch (err) {
      // Fail SAFE toward 'basic': never enable polls when tier could not be
      // confirmed (rule 31 — log, alert, continue; never assume the paid tier).
      return { tier: 'basic', broadcasterId: null, detectionFailed: true, error: err };
    }
  }

  get tier(): ChannelTier {
    return this.#tier;
  }

  get chatConnected(): boolean {
    return this.#chatState === 'connected';
  }

  // ── Polls: stateless Helix calls, gated only by tier ──────────────────────

  async createPoll(title: string, durationS: number): Promise<TwitchPoll> {
    if (this.#tier !== 'affiliate_or_partner') {
      const err = new PollsDisabledError(
        'createPoll rejected: channel is not Affiliate/Partner (decided at session start)',
      );
      this.#alert('poll create skipped: polls disabled for this channel tier', err);
      throw err;
    }
    try {
      const json = await this.#helixRequest<HelixPollsResponse>('/polls', {
        method: 'POST',
        body: JSON.stringify({
          broadcaster_id: this.#broadcasterId,
          title,
          choices: [{ title: 'True' }, { title: 'False' }],
          duration: durationS,
        }),
      });
      const poll = json.data[0];
      if (!poll) throw new Error('Helix createPoll returned no data');
      return { id: poll.id, title: poll.title, choices: ['True', 'False'] as const, duration_s: poll.duration };
    } catch (err) {
      this.#alert('createPoll failed', err);
      throw err;
    }
  }

  async endPoll(pollId: string): Promise<TwitchPollResult> {
    try {
      const json = await this.#helixRequest<HelixPollsResponse>('/polls', {
        method: 'PATCH',
        body: JSON.stringify({ broadcaster_id: this.#broadcasterId, id: pollId, status: 'TERMINATED' }),
      });
      const poll = json.data[0];
      const votes: Record<string, number> = {};
      for (const choice of poll?.choices ?? []) votes[choice.title] = choice.votes;
      return { id: pollId, votes };
    } catch (err) {
      this.#alert('endPoll failed', err);
      throw err;
    }
  }

  /** §4.4 rule 17: a vetoed claim must not become an audience question. */
  async cancelPoll(pollId: string): Promise<void> {
    try {
      await this.#helixRequest<HelixPollsResponse>('/polls', {
        method: 'PATCH',
        body: JSON.stringify({ broadcaster_id: this.#broadcasterId, id: pollId, status: 'ARCHIVED' }),
      });
    } catch (err) {
      this.#alert('cancelPoll failed', err);
      throw err;
    }
  }

  async #helixRequest<T>(path: string, init: RequestInit): Promise<T> {
    await this.#ensureFreshToken();
    const res = await this.#fetchImpl(`${this.#helixBaseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.#token}`,
        'Client-Id': this.#clientId,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new Error(`Helix ${init.method ?? 'GET'} ${path} failed: ${res.status} ${bodyText}`);
    }
    return (await res.json()) as T;
  }

  // ── Token refresh (§4.7 rule 29: before expiry, not on failure) ──────────
  //
  // Checked lazily, before every Helix call and before every chat (re)connect,
  // against `#refreshMarginMs` of headroom — a background timer would need its
  // own injectable-clock machinery duplicating what call sites already have,
  // for no behavioral difference during a live broadcast where both call sites
  // fire constantly.

  async #ensureFreshToken(): Promise<void> {
    const nowMs = this.#now();
    if (nowMs + this.#refreshMarginMs < this.#tokenExpiresAtMs) return;
    if (this.#refreshInFlight) {
      await this.#refreshInFlight;
      return;
    }
    this.#refreshInFlight = this.#doRefresh();
    try {
      await this.#refreshInFlight;
    } finally {
      this.#refreshInFlight = null;
    }
  }

  async #doRefresh(): Promise<void> {
    try {
      const next = await this.#refreshTokenFn();
      this.#token = next.token;
      this.#tokenExpiresAtMs = next.expiresAtMs;
    } catch (err) {
      // rule 31: log, alert, continue — keep using the existing token until it
      // actually fails outright rather than throwing here.
      this.#alert('token refresh failed; continuing with existing token', err);
    }
  }

  // ── Chat: the only stateful piece, isolated from polls entirely ──────────

  async #connectChatOnce(): Promise<void> {
    if (this.#stopped) return;
    this.#chatState = 'connecting';
    await this.#ensureFreshToken();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      let socket: ChatSocket;
      try {
        socket = this.#connectChatFn(IRC_HOST, IRC_PORT);
      } catch (err) {
        this.#onChatFailure(err, true);
        finish();
        return;
      }
      this.#socket = socket;
      let buffer = '';

      socket.on('error', (err) => {
        this.#onChatFailure(err, true);
        finish();
      });
      socket.on('close', () => {
        const wasConnecting = this.#chatState !== 'connected';
        this.#onChatFailure(new Error('chat connection closed'), true);
        if (wasConnecting) finish();
      });
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\r\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          this.#handleIrcLine(line, () => {
            this.#chatState = 'connected';
            this.#backoff.reset();
            finish();
          });
        }
      });

      // Twitch IRC handshake order: capabilities, then auth, then join.
      socket.write('CAP REQ :twitch.tv/commands twitch.tv/tags\r\n');
      socket.write(`PASS oauth:${this.#token}\r\n`);
      socket.write(`NICK ${this.#login}\r\n`);
      socket.write(`JOIN #${this.#login}\r\n`);
    });
  }

  #onChatFailure(err: unknown, scheduleReconnect: boolean): void {
    const wasConnected = this.#chatState === 'connected';
    this.#chatState = 'disconnected';
    this.#socket = null;
    this.#alert(wasConnected ? 'chat disconnected' : 'chat connect failed', err);
    if (scheduleReconnect && !this.#stopped) this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    const delay = this.#backoff.next();
    if (delay === null) {
      this.#chatState = 'disconnected';
      this.#alert('chat retry ceiling reached; giving up until session restart', undefined);
      return;
    }
    this.#chatState = 'reconnecting';
    void this.#sleep(delay).then(() => {
      if (!this.#stopped) void this.#connectChatOnce();
    });
  }

  #handleIrcLine(rawLine: string, onWelcome: () => void): void {
    const line = rawLine.trim();
    if (!line) return;

    let rest = line;
    let tags: Record<string, string> = {};
    if (rest.startsWith('@')) {
      const sp = rest.indexOf(' ');
      if (sp === -1) return;
      tags = parseIrcTags(rest.slice(1, sp));
      rest = rest.slice(sp + 1);
    }
    let prefix = '';
    if (rest.startsWith(':')) {
      const sp = rest.indexOf(' ');
      if (sp === -1) return;
      prefix = rest.slice(1, sp);
      rest = rest.slice(sp + 1);
    }
    const sp = rest.indexOf(' ');
    const command = sp === -1 ? rest : rest.slice(0, sp);
    const params = sp === -1 ? '' : rest.slice(sp + 1);

    if (command === 'PING') {
      this.#socket?.write(`PONG ${params}\r\n`);
      return;
    }
    if (command === '001') {
      onWelcome();
      return;
    }
    if (command === 'NOTICE' && /login authentication failed|improperly formatted auth/i.test(params)) {
      this.#onChatFailure(new Error(`IRC auth failed: ${params}`), true);
      return;
    }
    if (command === 'PRIVMSG') {
      const colon = params.indexOf(':');
      if (colon === -1) return;
      const text = params.slice(colon + 1);
      const nick = prefix.split('!')[0] ?? prefix;
      const userId = tags['user-id'] ?? nick;
      const msg: IncomingChatMessage = { userId, username: nick, text };
      for (const handler of this.#messageHandlers) handler(msg);
    }
  }

  onChatMessage(handler: (msg: IncomingChatMessage) => void): void {
    this.#messageHandlers.push(handler);
  }

  async postChat(message: string): Promise<void> {
    if (this.#chatState !== 'connected' || !this.#socket) {
      const err = new Error('chat not connected');
      this.#alert('postChat dropped: chat not connected', err);
      throw err;
    }
    const socket = this.#socket;
    try {
      await new Promise<void>((resolve, reject) => {
        socket.write(`PRIVMSG #${this.#login} :${sanitizeIrcLine(message)}\r\n`, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch (err) {
      this.#alert('postChat failed', err);
      throw err;
    }
  }

  /** Not part of `TwitchClient` — test/shutdown hygiene only. Stops the chat
   *  reconnect loop for good; polls are unaffected since they hold no state. */
  close(): void {
    this.#stopped = true;
    this.#socket?.destroy();
    this.#socket = null;
    this.#chatState = 'disconnected';
  }
}

function parseIrcTags(raw: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const pair of raw.split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    tags[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return tags;
}

function sanitizeIrcLine(text: string): string {
  const clean = text.replace(/[\r\n]+/g, ' ');
  return clean.length > 480 ? `${clean.slice(0, 477)}...` : clean;
}

// ── Fake, for tests and for the scheduler/polls/overlay agents ─────────────
//
// Scriptable failures per method, a settable tier, and a captured message log —
// the other agents building scheduler.ts/polls.ts depend on exactly this shape.

export interface FakeTwitchClientOptions {
  tier?: ChannelTier;
  chatConnected?: boolean;
  now?: () => number;
}

export interface RecordedChatMessage {
  message: string;
  atMs: number;
}

type FakeFailableMethod = 'createPoll' | 'endPoll' | 'cancelPoll' | 'postChat';

export class FakeTwitchClient implements TwitchClient, ChatMessageSource {
  tier: ChannelTier;

  readonly #now: () => number;
  readonly #messages: RecordedChatMessage[] = [];
  readonly #polls = new Map<string, TwitchPoll>();
  readonly #pollVotes = new Map<string, Record<string, number>>();
  readonly #messageHandlers: Array<(msg: IncomingChatMessage) => void> = [];
  readonly #failNext = new Map<FakeFailableMethod, () => Error>();
  #chatConnected: boolean;
  #nextPollSeq = 1;

  constructor(opts: FakeTwitchClientOptions = {}) {
    this.tier = opts.tier ?? 'affiliate_or_partner';
    this.#chatConnected = opts.chatConnected ?? true;
    this.#now = opts.now ?? Date.now;
  }

  get chatConnected(): boolean {
    return this.#chatConnected;
  }

  /** All chat messages this fake has "sent," in send order — for assertions. */
  get messages(): readonly RecordedChatMessage[] {
    return this.#messages;
  }

  /** All polls ever created, keyed by id — for assertions. */
  get polls(): ReadonlyMap<string, TwitchPoll> {
    return this.#polls;
  }

  // ── Test controls ──────────────────────────────────────────────────────

  setTier(tier: ChannelTier): void {
    this.tier = tier;
  }

  setChatConnected(connected: boolean): void {
    this.#chatConnected = connected;
  }

  /** Makes the next call to `method` reject with `err` (or a default Error),
   *  then behave normally again afterward. */
  failNext(method: FakeFailableMethod, err?: Error): void {
    this.#failNext.set(method, () => err ?? new Error(`${method} failed (scripted)`));
  }

  /** Sets the vote tally `endPoll` returns for a given poll id. */
  setPollVotes(pollId: string, votes: Record<string, number>): void {
    this.#pollVotes.set(pollId, votes);
  }

  /** Simulates an incoming chat line (a viewer command, typically), for
   *  exercising chat.ts's command handling without a real socket. */
  emitChatMessage(msg: IncomingChatMessage): void {
    for (const handler of this.#messageHandlers) handler(msg);
  }

  onChatMessage(handler: (msg: IncomingChatMessage) => void): void {
    this.#messageHandlers.push(handler);
  }

  #maybeThrow(method: FakeFailableMethod): void {
    const makeErr = this.#failNext.get(method);
    if (makeErr) {
      this.#failNext.delete(method);
      throw makeErr();
    }
  }

  // ── TwitchClient ───────────────────────────────────────────────────────

  async createPoll(title: string, durationS: number): Promise<TwitchPoll> {
    this.#maybeThrow('createPoll');
    if (this.tier !== 'affiliate_or_partner') {
      throw new PollsDisabledError('createPoll rejected: channel is not Affiliate/Partner');
    }
    const poll: TwitchPoll = {
      id: `poll_${this.#nextPollSeq++}`,
      title,
      choices: ['True', 'False'] as const,
      duration_s: durationS,
    };
    this.#polls.set(poll.id, poll);
    return poll;
  }

  async endPoll(pollId: string): Promise<TwitchPollResult> {
    this.#maybeThrow('endPoll');
    return { id: pollId, votes: this.#pollVotes.get(pollId) ?? {} };
  }

  async cancelPoll(pollId: string): Promise<void> {
    this.#maybeThrow('cancelPoll');
    this.#polls.delete(pollId);
  }

  async postChat(message: string): Promise<void> {
    this.#maybeThrow('postChat');
    if (!this.#chatConnected) {
      throw new Error('chat not connected');
    }
    this.#messages.push({ message, atMs: this.#now() });
  }
}
