// ── Twitch channel — internal seams ───────────────────────────────────────────
//
// Turns the broadcast from something the audience watches into something they play
// along with.
//
// THE DELAY IS THE MECHANISM, not a liability. A verdict is computed ~30s before the
// audience hears the claim it refers to. Normally that gap is a problem — a verdict
// arriving after the moment has passed. Here: hold the verdict, open a poll the
// instant the audience hears the claim, let them commit, then reveal.
//
// This component is a LEAF. Twitch being down must never affect the broadcast
// pipeline (§4.7 rule 31, acceptance 11). It makes no model calls, ever.

import type { MediaTs, SourceRef, Verdict } from '../core/envelope.ts';

// ── Configuration ─────────────────────────────────────────────────────────────

export interface TwitchConfig {
  /** Must match what OBS is actually doing — a mismatch desynchronises every poll,
   *  which is why §3.2 says it is surfaced in the console rather than buried. */
  broadcast_delay_s: number;
  poll_duration_s: number;
  reveal_gap_s: number;
  min_poll_interval_s: number;
  poll_min_confidence: number;
}

export const DEFAULT_TWITCH_CONFIG: TwitchConfig = {
  broadcast_delay_s: 45,
  poll_duration_s: 25,
  reveal_gap_s: 3,
  min_poll_interval_s: 120,
  poll_min_confidence: 0.8,
};

/** §3.1: polls require Affiliate or Partner. Chat works on any channel. */
export type ChannelTier = 'affiliate_or_partner' | 'basic';

// ── Poll eligibility ──────────────────────────────────────────────────────────

/**
 * §4.2 rule 8. Confident false claims are where an audience is most likely to guess
 * wrong, which is what makes the reveal land.
 */
export const POLL_VERDICT_PREFERENCE = ['FALSE', 'MISLEADING', 'TRUE'] as const;
export type PollableVerdict = (typeof POLL_VERDICT_PREFERENCE)[number];

/** §4.2 rule 9: SUBSTANTIALLY TRUE is never polled — too fine for a binary vote. */
export function isPollableVerdict(v: Verdict): v is PollableVerdict {
  return v === 'FALSE' || v === 'MISLEADING' || v === 'TRUE';
}

/** §4.3 rule 13. MISLEADING maps to False for scoring. */
export const CORRECT_ANSWER: Record<PollableVerdict, 'True' | 'False'> = {
  TRUE: 'True',
  FALSE: 'False',
  MISLEADING: 'False',
};

export type PollRejectReason =
  | 'not_pollable_verdict'
  | 'below_confidence'
  | 'already_heard'
  | 'poll_active'
  | 'min_interval'
  | 'untruncatable'
  | 'polls_disabled';

export interface PollCandidate {
  claim_event_id: string;
  claim_text: string;
  verdict: PollableVerdict;
  confidence: number;
  claim_media_ts: MediaTs;
  sources: SourceRef[];
  /** Wall-clock instant the audience will hear the claim (§4.1 rule 1). */
  audience_hears_at_ms: number;
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

export interface PollScheduler {
  /**
   * §4.1 rules 2-3: pollable only if the audience has not yet heard the claim, with
   * more than a poll duration of headroom. If the pipeline was slower than the delay,
   * the claim is not pollable — a poll about something already heard has no tension.
   */
  consider(candidate: PollCandidate, nowMs: number): PollRejectReason | null;
  /** §4.2 rules 5-6: a candidate arriving while a poll is active is DROPPED, never
   *  queued — by the time the current poll ends the moment has passed. Every drop is
   *  logged so poll coverage is measurable. */
  readonly dropped: readonly { candidate: PollCandidate; reason: PollRejectReason }[];
}

// ── Twitch API surface ────────────────────────────────────────────────────────

export interface TwitchPoll {
  id: string;
  title: string;
  choices: readonly ['True', 'False'];
  duration_s: number;
}

export interface TwitchPollResult {
  id: string;
  votes: Record<string, number>;
}

/**
 * Everything this component needs from Twitch, behind one interface so the whole
 * pipeline runs offline against a fake. Polls and chat fail INDEPENDENTLY (§4.7
 * rule 30) — losing chat must not stop polls, or vice versa.
 */
export interface TwitchClient {
  readonly tier: ChannelTier;
  createPoll(title: string, durationS: number): Promise<TwitchPoll>;
  endPoll(pollId: string): Promise<TwitchPollResult>;
  /** §4.4 rule 17: a vetoed claim must not become an audience question. */
  cancelPoll(pollId: string): Promise<void>;
  postChat(message: string): Promise<void>;
  readonly chatConnected: boolean;
}

// ── Scoring ───────────────────────────────────────────────────────────────────

export interface PollRecord {
  claim_event_id: string;
  twitch_poll_id: string;
  claim_text: string;
  opened_at_media_ts: MediaTs;
  closed_at_wall: string;
  votes: Record<string, number>;
  audience_answer: string | null;
  verdict: Verdict;
  audience_correct: boolean | null;
  /** §4.6 rule 26: cancelled, vetoed, tied and zero-vote polls are excluded. */
  excluded_from_scoring: boolean;
  exclusion_reason?: 'cancelled' | 'vetoed' | 'tie' | 'no_votes';
}

export interface AudienceScore {
  correct: number;
  total: number;
  percentage: number;
}

// ── Chat ──────────────────────────────────────────────────────────────────────

/** §4.5 rule 18: sources auto-post for FALSE and MISLEADING only — the ones viewers
 *  actually want to check. */
export const AUTO_POST_VERDICTS = ['FALSE', 'MISLEADING'] as const satisfies readonly Verdict[];

export interface AiredClaimIndex {
  /** §4.5 rule 19: a short sequential id, shown on the overlay card. Called when the card
   *  actually reaches the overlay (twitch/attach.ts), never on the policy decision. */
  register(claimEventId: string, sources: SourceRef[]): number;
  /** §5: unknown or unaired id replies not-found and NEVER reveals a suppressed
   *  claim (acceptance 9). */
  lookup(shortId: number): SourceRef[] | null;
  /** `lookup` plus whether a correction has replaced the verdict since. Null when unknown. */
  describe(shortId: number): { sources: SourceRef[]; corrected_to: Verdict | null } | null;
  /** The card was pulled or killed: chat stops answering for it. No-op if unknown. */
  remove(claimEventId: string): void;
  /** A correction aired: its sources replace the originals and the reply says so. */
  update(claimEventId: string, sources: SourceRef[], correctedTo: Verdict): void;
}

export interface ChatThrottleConfig {
  /** §4.5 rule 22: under load, DROP messages rather than queue them — a source link
   *  arriving three minutes late is noise. */
  max_per_window: number;
  window_ms: number;
  /** Rule 23: per-user command limit, so one viewer cannot flood chat. */
  per_user_command_interval_ms: number;
  /** An identical reply is not posted again within this window, however many viewers ask:
   *  fifty people typing `!log` get one answer. Default config: 15 s; absent on a custom throttle means no dedupe. */
  duplicate_reply_ms?: number;
}

export const DEFAULT_CHAT_THROTTLE: ChatThrottleConfig = {
  max_per_window: 15,
  window_ms: 30_000,
  per_user_command_interval_ms: 10_000,
  duplicate_reply_ms: 15_000,
};
