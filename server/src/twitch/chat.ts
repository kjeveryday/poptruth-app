// ── Twitch chat — posting, commands, throttling ─────────────────────────────
// prds/twitch-channel.md §4.5.
//
// Non-goals: no polls (scheduler.ts/polls.ts own selection and timing), no
// scoring computation (scoring.ts owns the tally; this module only reads it
// through an injected getter), no overlay rendering, no model calls, no IRC
// transport (client.ts owns the socket — this module only calls
// `TwitchClient.postChat` and listens through `ChatMessageSource`).

import type { AudienceScore, AiredClaimIndex, ChatThrottleConfig, TwitchClient } from './types.ts';
import { AUTO_POST_VERDICTS, DEFAULT_CHAT_THROTTLE } from './types.ts';
import type { SourceRef, Verdict } from '../core/envelope.ts';
import type { ChatMessageSource, IncomingChatMessage, TwitchAlert } from './client.ts';

const noopAlert: TwitchAlert = () => {};

// Widen the pinned literal tuple so `.includes()` accepts any `Verdict`.
const AUTO_POST_VERDICT_SET: readonly Verdict[] = AUTO_POST_VERDICTS;

export interface TwitchChatOptions {
  client: TwitchClient & ChatMessageSource;
  claimIndex: AiredClaimIndex;
  /** Owned by another agent's scoring module (scoring.ts) — this module only
   *  reads the current tally, never computes or mutates it. */
  getScore: () => AudienceScore | null;
  /** The public log page, for `!log`. Null/absent: the command says the log is not public yet. */
  publicLogUrl?: string | null;
  throttle?: ChatThrottleConfig;
  now?: () => number;
  onAlert?: TwitchAlert;
}

export interface ChatDropCounters {
  /** Rule 22 / acceptance 10: posts dropped because the sliding window was full. */
  throttled: number;
  /** §5: posts dropped because chat was disconnected (or the send otherwise
   *  failed) when they were due. Never retried, never backfilled. */
  disconnected: number;
}

export class TwitchChat {
  readonly #client: TwitchClient & ChatMessageSource;
  readonly #claimIndex: AiredClaimIndex;
  readonly #getScore: () => AudienceScore | null;
  readonly #throttle: ChatThrottleConfig;
  readonly #now: () => number;
  readonly #alert: TwitchAlert;
  readonly #lastCommandAtMs = new Map<string, number>();
  readonly #lastReplyAtMs = new Map<string, number>();
  readonly #publicLogUrl: string | null;
  readonly #drops: ChatDropCounters = { throttled: 0, disconnected: 0 };

  /** Timestamps (ms) of posts sent within the current sliding window. Used only
   *  to decide whether the window is full — see `#post()`. */
  #sentAtMs: number[] = [];

  constructor(opts: TwitchChatOptions) {
    this.#client = opts.client;
    this.#claimIndex = opts.claimIndex;
    this.#getScore = opts.getScore;
    this.#throttle = opts.throttle ?? DEFAULT_CHAT_THROTTLE;
    this.#now = opts.now ?? Date.now;
    this.#alert = opts.onAlert ?? noopAlert;
    this.#publicLogUrl = opts.publicLogUrl ?? null;
    this.#client.onChatMessage((msg) => this.#handleIncoming(msg));
  }

  /** Drop counters, for tests and operator observability. */
  get drops(): Readonly<ChatDropCounters> {
    return { ...this.#drops };
  }

  // ── Rule 18 / acceptance 8: auto-post sources for FALSE/MISLEADING only ────
  //
  // TRUE and SUBSTANTIALLY TRUE never reach here as an auto-post — those are
  // not the verdicts viewers show up to double-check.

  async postVerdictSources(verdict: Verdict, shortId: number, sources: SourceRef[]): Promise<void> {
    if (!AUTO_POST_VERDICT_SET.includes(verdict)) return;
    await this.#post(formatSourcesLine(shortId, sources));
  }

  // ── Outbound throttle ───────────────────────────────────────────────────
  //
  // Rule 22 / acceptance 10: throttle below Twitch's limit WITH HEADROOM, and
  // UNDER LOAD, DROP MESSAGES RATHER THAN QUEUE THEM. This is the opposite of
  // the usual instinct — do not "fix" this into a queue. A source link that
  // shows up three minutes after the claim aired is noise, not late delivery,
  // and a queue just delays the noise instead of removing it. The sliding
  // window below only ever forgets old timestamps; it never accumulates a
  // backlog of unsent messages to work through later.
  async #post(message: string): Promise<void> {
    const nowMs = this.#now();
    // The same answer to a flood of identical questions is posted once.
    const dupMs = this.#throttle.duplicate_reply_ms ?? 0; // a custom throttle without it: no dedupe
    const lastSame = this.#lastReplyAtMs.get(message);
    if (lastSame !== undefined && nowMs - lastSame < dupMs) return;
    this.#lastReplyAtMs.set(message, nowMs);
    if (this.#lastReplyAtMs.size > 200) {
      for (const [m, t] of this.#lastReplyAtMs) if (nowMs - t >= dupMs) this.#lastReplyAtMs.delete(m);
    }
    this.#sentAtMs = this.#sentAtMs.filter((t) => nowMs - t < this.#throttle.window_ms);
    if (this.#sentAtMs.length >= this.#throttle.max_per_window) {
      this.#drops.throttled++;
      this.#alert('chat post dropped: throttle window full', { message });
      return; // DROPPED, not queued.
    }
    this.#sentAtMs.push(nowMs);
    try {
      await this.#client.postChat(message);
    } catch (err) {
      // §5: "Chat disconnected when a source post is due → Drop it. Do not
      // backfill on reconnect." The throttle slot above is intentionally NOT
      // refunded on failure — a flapping connection must not be usable to
      // dodge the window by retrying, and there is no retry path here anyway.
      this.#drops.disconnected++;
      this.#alert('chat post failed, dropped (no backfill)', err);
    }
  }

  // ── Inbound commands ────────────────────────────────────────────────────

  #handleIncoming(msg: IncomingChatMessage): void {
    const parsed = parseCommand(msg.text);
    if (!parsed) return;
    if (!this.#allowUser(msg.userId)) return; // rule 23: per-user limit, drop silently
    if (parsed.name === 'sources') this.#handleSourcesCommand(parsed.arg);
    else if (parsed.name === 'log') this.#handleLogCommand();
    else this.#handleScoreCommand();
  }

  // Rule 23: per-user command rate limit so one viewer cannot flood chat.
  #allowUser(userId: string): boolean {
    const nowMs = this.#now();
    const last = this.#lastCommandAtMs.get(userId);
    if (last !== undefined && nowMs - last < this.#throttle.per_user_command_interval_ms) {
      return false;
    }
    this.#lastCommandAtMs.set(userId, nowMs);
    return true;
  }

  // Rule 20 / acceptance 9: `!sources <id>` resolves any AIRED claim. The
  // AiredClaimIndex (claims-index.ts) only ever holds claims that actually
  // aired, so `lookup()` returning null is the ONLY outcome for an unknown,
  // unaired, or suppressed id — there is no second path here that could ever
  // surface a suppressed claim's text.
  #handleSourcesCommand(arg: string): void {
    const id = Number(arg);
    if (!/^\d{1,6}$/.test(arg)) {
      // Not echoed back: whatever a viewer typed is not put in the channel's mouth.
      void this.#post('card not found — use !sources <card number>');
      return;
    }
    const entry = this.#claimIndex.describe(id);
    if (!entry) {
      void this.#post(`card ${id} not found`);
      return;
    }
    void this.#post(formatSourcesLine(id, entry.sources, entry.corrected_to));
  }

  // `!log`: where the whole record lives. Only ever the URL the operator gave.
  #handleLogCommand(): void {
    void this.#post(
      this.#publicLogUrl === null
        ? 'the fact-check log is not public yet'
        : `full transcript and every fact-check: ${this.#publicLogUrl}`,
    );
  }

  // Rule 21: running audience accuracy, read from the injected getter.
  #handleScoreCommand(): void {
    const score = this.#getScore();
    if (!score) {
      void this.#post('no audience score yet this session');
      return;
    }
    void this.#post(`audience accuracy: ${score.correct}/${score.total} (${score.percentage.toFixed(0)}%)`);
  }
}

// ── Command parsing ─────────────────────────────────────────────────────────

type ParsedCommand = { name: 'score' } | { name: 'log' } | { name: 'sources'; arg: string };

function parseCommand(text: string): ParsedCommand | null {
  const trimmed = text.trim();
  if (trimmed === '!score') return { name: 'score' };
  if (trimmed === '!log') return { name: 'log' };
  const match = /^!sources\s+(\S+)/.exec(trimmed);
  if (match && match[1] !== undefined) return { name: 'sources', arg: match[1] };
  return null;
}

/** Twitch caps a chat message at 500 characters; leave room. */
const MAX_REPLY_CHARS = 450;
const MAX_SOURCES_IN_REPLY = 3;

/**
 * "claim 14 sources: quote verified by Reuters https://... | AP https://..." — the source a
 * panel lens quoted verbatim (the verified receipt) first and named as such, then the
 * others. Publisher and link for each; later ones are dropped to fit, never cut mid-link.
 */
function formatSourcesLine(shortId: number, sources: SourceRef[], correctedTo: Verdict | null = null): string {
  const head = correctedTo === null ? `claim ${shortId}` : `claim ${shortId} (corrected to ${correctedTo})`;
  if (sources.length === 0) return `${head}: no sources recorded`;
  const ordered = [...sources.filter((s) => s.quote !== undefined), ...sources.filter((s) => s.quote === undefined)];
  const parts = ordered
    .slice(0, MAX_SOURCES_IN_REPLY)
    .map((s) => (s.quote !== undefined ? `quote verified by ${s.publisher} ${s.url}` : `${s.publisher} ${s.url}`));
  let line = `${head} sources: ${parts[0]}`;
  for (const part of parts.slice(1)) {
    if (line.length + 3 + part.length > MAX_REPLY_CHARS) break;
    line += ` | ${part}`;
  }
  return line;
}
