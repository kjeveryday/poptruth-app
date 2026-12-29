// ── Audience scoring ─────────────────────────────────────────────────────────
//
// prds/twitch-channel.md §4.6. Three pure functions: what the audience answered,
// whether that matches the verdict, and the session-wide tally. Nothing here
// touches the bus, Twitch, or a timer — polls.ts calls these at poll-close time
// to populate each PollRecord, and again at session end to fold every record
// into one AudienceScore.
//
// Non-goals: no bus access, no Twitch calls, no timing, no model calls.

import { CORRECT_ANSWER, type PollableVerdict, type PollRecord } from './types.ts';
import type { AudienceScore } from './types.ts';

// ── §4.6 rule 24: plurality ─────────────────────────────────────────────────

/** Sum of the two choices' votes. Exported because polls.ts needs it too, to
 *  distinguish a zero-vote poll from an exact tie — both come back `null` from
 *  `pluralityAnswer`, but §4.6 rule 26 / the PollRecord shape track them as
 *  distinct exclusion reasons (`no_votes` vs `tie`). */
export function totalVotes(votes: Record<string, number>): number {
  return (votes.True ?? 0) + (votes.False ?? 0);
}

/**
 * The plurality choice between the two options. `null` for both a zero-vote
 * poll and an exact tie (§5's two dedicated edge-case rows) — the caller
 * distinguishes them via `totalVotes` when it needs to, since scoring itself
 * treats them identically: neither produces a scoreable answer.
 */
export function pluralityAnswer(votes: Record<string, number>): 'True' | 'False' | null {
  const trueVotes = votes.True ?? 0;
  const falseVotes = votes.False ?? 0;
  if (trueVotes === falseVotes) return null;
  return trueVotes > falseVotes ? 'True' : 'False';
}

// ── §4.6 rule 25 / §4.3 rule 13: correctness ────────────────────────────────

/** `null` propagates: no answer means no correctness verdict, not a `false`. */
export function scoreAnswer(verdict: PollableVerdict, answer: 'True' | 'False' | null): boolean | null {
  if (answer === null) return null;
  return CORRECT_ANSWER[verdict] === answer;
}

// ── §4.6 rules 26-27: session tally ─────────────────────────────────────────

/**
 * §4.6 rule 26: cancelled, vetoed, tied, and zero-vote polls are excluded —
 * enforced entirely by trusting `excluded_from_scoring`, which polls.ts sets at
 * the one place each of those four conditions is actually detected. This
 * function does not re-derive any of them; re-deriving exclusion here from
 * `votes`/`audience_answer` would let the two places disagree about what
 * "excluded" means, which is exactly the kind of duplicated policy CLAUDE.md's
 * "match the surrounding code" / "no gratuitous abstraction" guidance argues
 * against.
 *
 * §5 "zero polls ran all session → emit no tally rather than 0/0", generalized
 * one step further: if every poll that ran was excluded, there is still
 * nothing eligible to report, and `total: 0` would be exactly the same
 * misleading 0/0 the PRD calls out — so `null` covers both "no polls ran" and
 * "polls ran but none were scoreable." Underspecified in the PRD; documented
 * here as the deliberate reading rather than left implicit.
 */
export function computeTally(records: readonly PollRecord[]): AudienceScore | null {
  const eligible = records.filter((r) => !r.excluded_from_scoring);
  if (eligible.length === 0) return null;

  const correct = eligible.filter((r) => r.audience_correct === true).length;
  const total = eligible.length;
  return {
    correct,
    total,
    // One decimal place — precision isn't specified in types.ts/the PRD; this
    // is a readable default for an on-screen percentage, not a load-bearing
    // choice.
    percentage: Math.round((correct / total) * 1000) / 10,
  };
}
