// ── Poll manager — selection, construction, lifecycle ───────────────────────────
//
// prds/twitch-channel.md §4.2-4.4. Owns the `PollScheduler` seam (types.ts) end to
// end: which candidates become polls, what the poll says, and what happens from
// open through reveal. scheduler.ts supplies the pure timing arithmetic and the
// injectable-timer firing primitive this file calls three times over (open at
// audience_hears_at, close after poll_duration_s, reveal after reveal_gap_s).
//
// This component is a LEAF (§4.7 rule 31, acceptance 11). Every TwitchClient call
// goes through `#safeClient`, which catches, logs, and swallows — never rethrows.
// Twitch being down degrades to "no polls, log it," never to a crash or a stalled
// bus. Non-Affiliate channels are detected once, at construction (§3.1, §5) — not
// re-checked per poll attempt.
//
// Non-goals (owned elsewhere, per the task brief):
//   - No chat implementation. Reveal posts through the injected TwitchClient's
//     `postChat`, same as everything else here — another agent's `chat.ts` /
//     `client.ts` supplies the real one. No throttling logic lives here.
//   - No overlay rendering. Emitting `poll.closed` on the bus *is* the signal
//     (§4.4 rule 15) — the overlay owns what happens when it sees that event.
//   - No model calls, ever (§7).
//   - No `index.ts` — exports are merged by another agent.
//   - Not constructed by main.ts yet (chat only is wired). When it is: it is fed by the
//     policy engine's cleared output (`deps.policy`), never by raw `verdict` events.

import type { Envelope, EventType, MediaTs, PayloadFor, SourceRef } from '../core/envelope.ts';
import type { SessionBus } from '../core/bus.ts';
import { realTimer, type TimerFn } from '../feed/ingest/backoff.ts';
import { audienceHearsAtMs, fireAt, isPollableByTiming, type ScheduledFire } from './scheduler.ts';
import { computeTally, pluralityAnswer, scoreAnswer, totalVotes } from './scoring.ts';
import {
  CORRECT_ANSWER,
  isPollableVerdict,
  POLL_VERDICT_PREFERENCE,
  type PollableVerdict,
  type PollCandidate,
  type PollRecord,
  type PollRejectReason,
  type PollScheduler,
  type TwitchClient,
  type TwitchConfig,
} from './types.ts';

const MS_PER_S = 1000;

// ── §4.3 rules 10-11: poll title construction ───────────────────────────────────
//
// Twitch Helix CreatePoll: title is capped at 60 characters. Treated the same way
// CLAUDE.md treats every other ported/external constant — an initial value with
// known provenance, not derived here, verify against the API before going live.
export const POLL_TITLE_MAX_LEN = 60;

const ELLIPSIS = '…';

/**
 * Words whose absence from the kept text, when they were present in the dropped
 * tail, flips the claim rather than merely shortening it. "The bill did not pass"
 * truncated to "The bill did…" isn't a shorter version of the claim — it's the
 * opposite claim with the ending sanded off. Deliberately a closed list of common
 * negators/contractions rather than a general parser: false negatives here (a
 * negation we fail to recognize) just mean we're slightly less willing to poll,
 * which is the safe direction per rule 11 ("a misleading poll question is worse
 * than no poll").
 */
const NEGATION_WORDS = [
  'not',
  'no',
  'none',
  'nobody',
  'nothing',
  'nowhere',
  'never',
  'neither',
  'nor',
  'without',
  'cannot',
  "can't",
  "won't",
  "don't",
  "doesn't",
  "didn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "hasn't",
  "haven't",
  "hadn't",
  "wouldn't",
  "shouldn't",
  "couldn't",
  "ain't",
] as const;

/** Digits or number-words. A dropped figure with none surviving in the kept
 *  prefix means the substantive part of the claim — the number being checked —
 *  is gone, and "inflation peaked at…" asserts nothing on its own. */
const FIGURE_PATTERN = /\d|percent|per cent|million|billion|thousand|dollars?|\$|€|£/i;

/**
 * Minimum fraction of the character budget that must survive truncation.
 * Claim text from the verdict track leads with its assertion rather than a long
 * preamble, so the subject and main verb are, in practice, at or near the start
 * of the sentence and survive any prefix-truncation by construction. This floor
 * exists for the case that assumption breaks — a single very long leading token
 * (a URL, a run-on clause with no early space) forces the word-boundary search
 * back so far that whatever survives is unlikely to still be a full clause. 0.5
 * is a conservative round number, not tuned against a corpus; acceptance 6 only
 * requires that *some* untruncatable claim is caught, not that this exact
 * threshold is optimal.
 */
const MIN_SURVIVING_FRACTION = 0.5;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWord(text: string, word: string): boolean {
  return new RegExp(`\\b${escapeRegExp(word)}\\b`, 'i').test(text);
}

function containsNegation(text: string): boolean {
  return NEGATION_WORDS.some((w) => containsWord(text, w));
}

function containsFigure(text: string): boolean {
  return FIGURE_PATTERN.test(text);
}

/** Truncates at the last whitespace boundary at or before `maxChars`. Empty
 *  string means no safe boundary exists at all (one token longer than the whole
 *  budget) — callers treat that as untruncatable, never as "truncate to nothing." */
export function truncateAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars + 1);
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace <= 0) return '';
  return text.slice(0, lastSpace).trimEnd();
}

/**
 * §4.3 rule 11's intelligibility check. Conservative by design (see the three
 * heuristics' own comments): each one only ever pushes a borderline case toward
 * "don't poll it," never toward "poll it anyway." A false "unintelligible" costs
 * one skipped poll; a false "intelligible" airs a poll question that means
 * something other than what the speaker said, which rule 11 states outright is
 * worse than no poll at all.
 */
export function isIntelligibleTruncation(original: string, truncated: string, maxChars: number): boolean {
  if (truncated.length === 0) return false;

  const dropped = original.slice(truncated.length);

  if (truncated.length < maxChars * MIN_SURVIVING_FRACTION) return false;
  if (containsNegation(dropped)) return false;
  if (containsFigure(original) && !containsFigure(truncated) && containsFigure(dropped)) return false;

  return true;
}

export interface PollTitleResult {
  title: string;
  /** False means: do not poll this claim (rule 11). `title` is still populated
   *  (hard-truncated) for logging, but callers must not send it to Twitch. */
  ok: boolean;
}

/** §4.3 rules 10-11 end to end: fits as-is, or truncates intelligibly, or is
 *  rejected outright. */
export function buildPollTitle(claimText: string, maxLen: number = POLL_TITLE_MAX_LEN): PollTitleResult {
  const trimmed = claimText.trim();
  if (trimmed.length <= maxLen) return { title: trimmed, ok: true };

  const budget = maxLen - ELLIPSIS.length;
  const truncated = truncateAtWordBoundary(trimmed, budget);
  if (!isIntelligibleTruncation(trimmed, truncated, budget)) {
    return { title: trimmed.slice(0, maxLen), ok: false };
  }
  return { title: `${truncated}${ELLIPSIS}`, ok: true };
}

// ── Poll manager ─────────────────────────────────────────────────────────────

/**
 * The only door a verdict reaches a poll through: the policy engine's cleared output.
 * A verdict the engine suppressed, killed or never aired is not a candidate, so a poll
 * can never ask the audience about a claim the broadcast chose not to show. (This used
 * to subscribe to raw `verdict` bus events, which carry no such guarantee.)
 */
export interface PollPolicySource {
  onAir(fn: (instruction: { event: Envelope<EventType> }) => void): () => void;
  onRetract(fn: (instruction: { target_id: string }) => void): () => void;
}

export interface PollManagerDeps {
  /** Cleared output only; see PollPolicySource. */
  policy: PollPolicySource;
  /** Wall-clock ms since epoch when session media started — the anchor
   *  `audienceHearsAtMs` is computed from (§4.1 rule 1). */
  sessionStartWallMs: number;
  nowMs?: () => number;
  /** Shared with scheduler.ts's `fireAt`, used for every timed wait: firing at
   *  audience_hears_at, closing after poll_duration_s, revealing after
   *  reveal_gap_s. One injected seam, three uses — not three seams. */
  timer?: TimerFn;
  /** Every drop, disablement, and Twitch failure is logged through here.
   *  Defaults to `console.error`, matching bus.ts / lifecycle.ts's convention
   *  of a loud default rather than a silent one. */
  onLog?: (detail: string) => void;
}

/**
 * `PollManager` *is* the `PollScheduler` from types.ts (`consider`/`dropped`) plus
 * everything else §4.2-4.4 need: session-start disablement, the record log
 * scoring.ts reads at session end, the entry point that turns a `verdict` bus
 * event into a candidate, and the veto/session-end lifecycle hooks. One object
 * rather than several because every piece of state it manages — the active poll,
 * the one pending candidate, `lastPollClosedAtMs` — is read by more than one of
 * these operations, and splitting them apart would mean synchronizing that state
 * across objects instead of within one.
 */
export interface PollManager extends PollScheduler {
  /** §3.1 / §5: true when the channel isn't Affiliate/Partner. Decided once, at
   *  construction, from `client.tier` — never re-checked mid-broadcast. */
  readonly pollsDisabled: boolean;
  /** Every poll this session reached a Twitch poll id for, scored or excluded.
   *  What scoring.ts's `computeTally` reads at session end. */
  readonly records: readonly PollRecord[];
  /** Feed a `verdict` bus event in. Safe to call for every verdict emitted —
   *  non-pollable verdicts (§4.2 rule 9) and everything else `consider` rejects
   *  are handled internally and never throw. */
  offerVerdict(event: Envelope<'verdict'>): void;
  /** §5 "session ends with a poll still open": close it, score it if it has
   *  votes, then emit the final tally (or none, per scoring.ts, if nothing was
   *  ever eligible). Awaited so callers know the tally has been emitted (or
   *  deliberately withheld) before tearing the session down. */
  endSession(): Promise<void>;
}

interface PendingSlot {
  candidate: PollCandidate;
  fire: ScheduledFire;
}

interface ActivePoll {
  candidate: PollCandidate;
  twitchPollId: string;
  closeFire: ScheduledFire;
}

/** §4.2 rule 7's checks, in the order this implementation applies them. Order is
 *  arbitrary where the PRD doesn't specify precedence between simultaneously-true
 *  reasons, chosen so the cheapest / most structural checks run first:
 *  verdict shape, then confidence, then session-wide disablement, then the two
 *  per-candidate timing/spacing checks, then title construction, then finally
 *  the stateful one-poll-at-a-time / preference contention (§4.2 rules 5-6, 8) —
 *  checked last because it is the only check whose outcome depends on what else
 *  is happening in the scheduler right now rather than on the candidate alone. */
function preferenceIndex(verdict: PollableVerdict): number {
  return POLL_VERDICT_PREFERENCE.indexOf(verdict);
}

export function createPollManager(
  bus: SessionBus,
  client: TwitchClient,
  config: TwitchConfig,
  deps: PollManagerDeps,
): PollManager {
  const nowMs = deps.nowMs ?? Date.now;
  const timer = deps.timer ?? realTimer;
  const onLog = deps.onLog ?? ((detail: string) => console.error(detail));

  // §3.1 / §5: decided once, here, not re-derived per poll attempt.
  const pollsDisabled = client.tier !== 'affiliate_or_partner';
  if (pollsDisabled) {
    onLog(
      `[twitch/polls] channel tier is "${client.tier}", not Affiliate/Partner — polls disabled for this session, everything else runs (§3.1, §5)`,
    );
  }

  const dropped: { candidate: PollCandidate; reason: PollRejectReason }[] = [];
  const records: PollRecord[] = [];
  const vetoedTargets = new Set<string>();

  let pending: PendingSlot | null = null;
  let active: ActivePoll | null = null;
  let lastPollClosedAtMs: number | null = null;

  // ── Leaf safety (§4.7 rule 31, acceptance 11) ─────────────────────────────
  //
  // Every TwitchClient call and every bus emit passes through one of these two.
  // Neither ever rethrows — a Twitch failure becomes a log line and a `null`,
  // never an exception that could reach the bus or the broadcast pipeline.

  async function safeClient<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (error) {
      onLog(`[twitch/polls] TwitchClient.${label} failed — leaf, pipeline unaffected: ${String(error)}`);
      return null;
    }
  }

  function safeEmit<T extends EventType>(type: T, payload: PayloadFor<T>, mediaTs?: MediaTs): void {
    try {
      bus.emit(type, payload, mediaTs);
    } catch (error) {
      onLog(`[twitch/polls] bus.emit(${type}) failed: ${String(error)}`);
    }
  }

  /** Fire-and-forget async work started from inside a synchronous bus handler.
   *  `safeClient`/`safeEmit` already catch everything expected; this is the
   *  last line of defense against a genuine bug in this file ever surfacing as
   *  an unhandled rejection. */
  function runSafely(label: string, fn: () => Promise<void>): void {
    fn().catch((error: unknown) => {
      onLog(`[twitch/polls] unexpected failure in ${label}: ${String(error)}`);
    });
  }

  // ── §4.2: the gate ─────────────────────────────────────────────────────────

  function recordDrop(candidate: PollCandidate, reason: PollRejectReason): PollRejectReason {
    dropped.push({ candidate, reason });
    onLog(`[twitch/polls] dropped claim ${candidate.claim_event_id} (${candidate.verdict}): ${reason}`);
    return reason;
  }

  function consider(candidate: PollCandidate, now: number): PollRejectReason | null {
    // Rule 9 / acceptance 5: SUBSTANTIALLY TRUE and UNVERIFIABLE never reach a
    // PollCandidate through offerVerdict (isPollableVerdict is checked there
    // first), but consider() re-checks defensively — this is the seam another
    // caller could reach directly with a cast, and a defect here must be
    // caught, not trusted away.
    if (!isPollableVerdict(candidate.verdict)) return recordDrop(candidate, 'not_pollable_verdict');
    if (candidate.confidence < config.poll_min_confidence) return recordDrop(candidate, 'below_confidence');
    if (pollsDisabled) return recordDrop(candidate, 'polls_disabled');

    if (!isPollableByTiming(candidate.audience_hears_at_ms, now, config.poll_duration_s)) {
      // §5: "a high rate here means the pipeline is too slow for the configured
      // delay" — a diagnostic signal, logged distinctly from a plain drop.
      onLog(
        `[twitch/polls] claim ${candidate.claim_event_id} already heard (or too close) — pipeline slower than the configured ${config.broadcast_delay_s}s delay (§5)`,
      );
      return recordDrop(candidate, 'already_heard');
    }

    if (lastPollClosedAtMs !== null && now - lastPollClosedAtMs < config.min_poll_interval_s * MS_PER_S) {
      return recordDrop(candidate, 'min_interval');
    }

    const built = buildPollTitle(candidate.claim_text);
    if (!built.ok) return recordDrop(candidate, 'untruncatable');

    // §4.2 rules 5-6: one poll at a time, drop rather than queue.
    if (active) return recordDrop(candidate, 'poll_active');

    if (pending) {
      // §4.2 rule 8: preference among simultaneous candidates. Treated as
      // contention over the single poll slot (the same reason code as an
      // already-open poll) because a pending candidate has already claimed
      // that slot just as surely — nothing has aired yet either way, so a
      // higher-preference newcomer may still displace it, but a lower- or
      // equal-preference one loses the same way it would against a poll that
      // had already opened.
      if (preferenceIndex(candidate.verdict) < preferenceIndex(pending.candidate.verdict)) {
        pending.fire.cancel();
        recordDrop(pending.candidate, 'poll_active');
        schedule(candidate, built.title, now);
        return null;
      }
      return recordDrop(candidate, 'poll_active');
    }

    schedule(candidate, built.title, now);
    return null;
  }

  // ── §4.1 rule 4 + §4.2: enter the scheduler, fire at audience_hears_at ─────

  function schedule(candidate: PollCandidate, title: string, now: number): void {
    const fire = fireAt(
      candidate.audience_hears_at_ms,
      () => {
        pending = null;

        // Re-check on fire: state may have changed since consider() ran (a
        // poll opened, or this exact claim was vetoed while still pending).
        if (active) {
          recordDrop(candidate, 'poll_active');
          return;
        }
        if (vetoedTargets.has(candidate.claim_event_id)) {
          onLog(`[twitch/polls] claim ${candidate.claim_event_id} vetoed before its poll opened — not polled`);
          return;
        }
        runSafely('openPoll', () => openPoll(candidate, title));
      },
      { timer, nowMs },
    );
    pending = { candidate, fire };
    void now; // consider()'s `now` isn't needed inside the fire callback — audience_hears_at_ms is absolute.
  }

  // ── §4.3/§4.4: open, close, reveal ─────────────────────────────────────────

  async function openPoll(candidate: PollCandidate, title: string): Promise<void> {
    const poll = await safeClient('createPoll', () => client.createPoll(title, config.poll_duration_s));
    if (!poll) {
      onLog(`[twitch/polls] createPoll failed for claim ${candidate.claim_event_id}; skipping this poll`);
      return;
    }

    const openedAtMediaTs = bus.clock.now();
    const closeFire = fireAt(
      nowMs() + config.poll_duration_s * MS_PER_S,
      () => runSafely('closePoll', () => closePoll(candidate, poll.id, openedAtMediaTs)),
      { timer, nowMs },
    );
    active = { candidate, twitchPollId: poll.id, closeFire };

    safeEmit(
      'poll.opened',
      { claim_event_id: candidate.claim_event_id, twitch_poll_id: poll.id, duration_s: config.poll_duration_s },
      candidate.claim_media_ts,
    );
  }

  async function closePoll(candidate: PollCandidate, pollId: string, openedAtMediaTs: MediaTs): Promise<void> {
    // Already handled by a veto in the meantime (see handleVeto) — nothing left
    // to do here.
    if (active?.twitchPollId !== pollId) return;

    const result = await safeClient('endPoll', () => client.endPoll(pollId));
    active = null;
    lastPollClosedAtMs = nowMs();

    if (!result) {
      onLog(`[twitch/polls] endPoll failed for claim ${candidate.claim_event_id}; excluding from scoring`);
      records.push(buildRecord(candidate, pollId, {}, openedAtMediaTs, 'no_votes'));
      return;
    }

    const answer = pluralityAnswer(result.votes);
    const correct = scoreAnswer(candidate.verdict, answer);
    const exclusionReason: PollRecord['exclusion_reason'] =
      answer === null ? (totalVotes(result.votes) === 0 ? 'no_votes' : 'tie') : undefined;

    const record = buildRecord(candidate, pollId, result.votes, openedAtMediaTs, exclusionReason, answer, correct);
    records.push(record);

    // §4.4 rules 14-15: capture now, reveal after reveal_gap_s.
    fireAt(nowMs() + config.reveal_gap_s * MS_PER_S, () => runSafely('reveal', () => reveal(record)), {
      timer,
      nowMs,
    });
  }

  async function reveal(record: PollRecord): Promise<void> {
    // §4.4 rule 15: this emit *is* the overlay signal. The overlay owns the
    // treatment; timing it is this component's whole job.
    safeEmit('poll.closed', {
      claim_event_id: record.claim_event_id,
      votes: record.votes,
      audience_answer: record.audience_answer,
      verdict: record.verdict,
      audience_correct: record.audience_correct,
    });

    // §4.4 rule 16: audience split, verdict, sources.
    await safeClient('postChat', () => client.postChat(formatRevealMessage(record)));
  }

  function formatRevealMessage(record: PollRecord): string {
    const trueVotes = record.votes.True ?? 0;
    const falseVotes = record.votes.False ?? 0;
    const sources = candidateSources.get(record.claim_event_id) ?? [];
    const sourcePart = sources.length > 0 ? ` Sources: ${sources.map((s) => s.url).join(' ')}` : '';
    return `Poll result — True: ${trueVotes} False: ${falseVotes}. Verdict: ${record.verdict}.${sourcePart}`;
  }

  function buildRecord(
    candidate: PollCandidate,
    twitchPollId: string,
    votes: Record<string, number>,
    openedAtMediaTs: MediaTs,
    exclusionReason?: PollRecord['exclusion_reason'],
    answer: 'True' | 'False' | null = null,
    correct: boolean | null = null,
  ): PollRecord {
    return {
      claim_event_id: candidate.claim_event_id,
      twitch_poll_id: twitchPollId,
      claim_text: candidate.claim_text,
      opened_at_media_ts: openedAtMediaTs,
      closed_at_wall: new Date(nowMs()).toISOString(),
      votes,
      audience_answer: answer,
      verdict: candidate.verdict,
      audience_correct: correct,
      excluded_from_scoring: exclusionReason !== undefined,
      ...(exclusionReason !== undefined ? { exclusion_reason: exclusionReason } : {}),
    };
  }

  // ── §4.4 rule 17 / acceptance 7: veto cancels, airs nothing, excludes ──────

  function handleVeto(targetId: string): void {
    vetoedTargets.add(targetId);

    if (pending && pending.candidate.claim_event_id === targetId) {
      pending.fire.cancel();
      pending = null;
      onLog(`[twitch/polls] claim ${targetId} vetoed while pending — never scheduled a poll`);
      return;
    }

    if (active && active.candidate.claim_event_id === targetId) {
      const { candidate, twitchPollId, closeFire } = active;
      closeFire.cancel();
      active = null;
      lastPollClosedAtMs = nowMs();
      runSafely('cancelPoll', () => cancelActivePoll(candidate, twitchPollId));
    }
  }

  async function cancelActivePoll(candidate: PollCandidate, pollId: string): Promise<void> {
    await safeClient('cancelPoll', () => client.cancelPoll(pollId));
    onLog(`[twitch/polls] claim ${candidate.claim_event_id} vetoed mid-poll — cancelled, airing nothing (rule 17)`);
    // No `poll.closed` emitted: that event is the overlay's air signal (rule
    // 15), and rule 17 is explicit that a vetoed claim airs nothing. The
    // record is still kept, excluded, so scoring.ts and any audit trail can
    // see a poll happened and was pulled, without it ever counting.
    records.push(
      buildRecord(candidate, pollId, {}, bus.clock.now(), 'vetoed'),
    );
  }

  // ── Candidate construction from the bus ────────────────────────────────────
  //
  // Sources aren't part of PollCandidate/PollRecord (types.ts keeps those to
  // scoring-relevant fields) but rule 16 needs them for the reveal chat message.
  // Kept in a side map, cleared as each record is built, rather than widening a
  // shared type for one internal need of this file.
  const candidateSources = new Map<string, SourceRef[]>();

  function offerVerdict(event: Envelope<'verdict'>): void {
    const payload = event.payload;
    const verdict = payload.verdict;

    // Rule 9 / acceptance 5: filtered before a PollCandidate is even built —
    // SUBSTANTIALLY TRUE and UNVERIFIABLE are structurally never candidates,
    // not merely rejected ones. `consider()` still defends against the same
    // condition (see its own comment) for callers that bypass this path.
    if (!isPollableVerdict(verdict)) return;

    candidateSources.set(event.id, payload.sources);

    const candidate: PollCandidate = {
      claim_event_id: event.id,
      claim_text: payload.claim,
      verdict,
      confidence: payload.confidence,
      claim_media_ts: event.media_ts,
      sources: payload.sources,
      audience_hears_at_ms: audienceHearsAtMs(deps.sessionStartWallMs, event.media_ts, config.broadcast_delay_s),
    };

    consider(candidate, nowMs());
  }

  // Policy-cleared verdicts only. The timing is unchanged and already respects the delay:
  // the poll opens at `audience_hears_at_ms` (claim media_ts + broadcast delay), the moment
  // the card airs, and a candidate whose moment has passed is dropped (`already_heard`).
  deps.policy.onAir((instruction) => {
    if (instruction.event.type === 'verdict') offerVerdict(instruction.event as Envelope<'verdict'>);
  });
  // Anything the engine takes back — an operator pull, a kill, an automatic withdrawal, a
  // card withheld under a slate — cancels the poll for it. The bus event is kept too: it
  // is the durable record of a pull and costs nothing when both fire.
  deps.policy.onRetract((instruction) => handleVeto(instruction.target_id));
  bus.on('producer.vetoed', (event) => handleVeto(event.payload.target_id));

  // ── §5 "session ends with a poll still open" ────────────────────────────────

  async function endSession(): Promise<void> {
    pending?.fire.cancel();
    pending = null;

    if (active) {
      const { candidate, twitchPollId, closeFire } = active;
      closeFire.cancel();
      // Reuse the normal close path so scoring/exclusion rules stay in one
      // place; `openedAtMediaTs` isn't tracked on ActivePoll (only needed at
      // build-record time), so fall back to the current media clock — the
      // small drift versus the true open time is immaterial at session end.
      await closePoll(candidate, twitchPollId, bus.clock.now());
    }

    const tally = computeTally(records);
    if (tally) {
      safeEmit('audience.score', tally);
    }
  }

  return {
    pollsDisabled,
    get dropped() {
      return [...dropped];
    },
    get records() {
      return [...records];
    },
    consider,
    offerVerdict,
    endSession,
  };
}
