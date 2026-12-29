// ── Repetition avoidance ────────────────────────────────────────────────────
//
// prds/context-track.md §4.7. "Maintain a per-session index of aired bubbles
// keyed by normalised fact. A fact already aired this session does not air
// again, even if the topic recurs" (rules 24-25, acceptance 5).
//
// §5's "same topic persists for many minutes → at most one bubble per topic
// per session unless a distinct new fact clears the bar" is NOT a separate
// mechanism implemented here — it falls directly out of fact-level dedup. A
// topic recurring with the SAME underlying fact is blocked by seen(); a topic
// recurring with a genuinely DIFFERENT fact normalises to a different key and
// is not blocked at all. No per-topic counter exists in this file — adding
// one would double-count exactly the thing §4.7 already handles and risk the
// two mechanisms disagreeing with each other.
//
// Non-goals: no cross-session index (every check is scoped to session_id,
// same as the record's own dedup — server/src/record/dedup.ts's DedupIndexStore
// is scoped to session_id too), no expiry within a session (§4.7 rule 25 says
// "even if the topic recurs," with no time bound — a fact aired once stays
// blocked for the rest of the session), no persistence (this track has no
// durability requirement of its own; the session record's log is the durable
// copy of what actually aired — prds/session-record.md).

import type { MediaTs } from '../core/envelope.ts';
import { normalizeClaimKey } from '../record/dedup.ts';
import type { RepetitionIndex } from './types.ts';

// ── Rule 26: reuse the record's normalisation, and is that acceptable here? ──
//
// Rule 26: "near-duplicate detection REUSES the session record's
// normalisation from checkDuplicate rather than implementing a second
// scheme." server/src/record/dedup.ts ships TWO algorithms behind that one
// module: the ORIGINAL normalizeClaimKey() (still exported, still used by
// legacyIsDuplicate()) and a newer, broader computeIdentityKey() +
// evaluatePair() fuzzy-match pipeline — Dice overlap, a discriminator-
// conflict veto, figure survival — built specifically for the verdict
// track's live claim dedup and tuned against a 62-pair hand-labelled fixture
// (see DEDUP-TUNING.md). Only normalizeClaimKey() is a NORMALISATION in
// isolation: it sorts and filters a token set into a comparable key. The
// newer pipeline is a whole MATCHING scheme built on top of a different
// normalisation (computeIdentityKey), tuned specifically against the verdict
// track's false-positive cost profile. Rule 26 names "the session record's
// normalisation" — that is normalizeClaimKey(), and it is what's imported
// and used below, not the newer fuzzy-match machinery.
//
// Is the record's (i.e. normalizeClaimKey's) false-positive profile
// acceptable here? Yes, for two independent reasons, with one honestly-named
// gap:
//
//   1. The cost asymmetry runs the OPPOSITE direction from the verdict track.
//      DEDUP-TUNING.md §1 is explicit that a verdict-track false positive is
//      the costly direction: a genuine, distinct CLAIM silently never gets
//      fact-checked, and nothing else in the system catches that — it just
//      never exists on air. Here, a false positive means a genuinely NEW,
//      good bubble is silently never shown. The task brief for this file
//      names this correctly as "cheaper... but not free": cheaper, because
//      the audience loses one optional background fact among many over a
//      multi-hour event and nobody downstream is left holding an
//      un-fact-checked claim the way the verdict track's failure mode
//      leaves; not free, because a silently-dropped bubble is exactly as
//      invisible as a silently-dropped claim, and §4.7's whole design
//      intent assumes wrongly-merged DIFFERENT facts stay rare.
//   2. Plain normalizeClaimKey() EQUALITY (what seen()/note() use below) is
//      materially safer on false positives than either algorithm actually
//      benchmarked in DEDUP-TUNING.md, because there is no overlap-ratio
//      matching happening here at all — two fact strings collide here only
//      if their >=4-character word sets are IDENTICAL once lowercased,
//      stripped, and sorted. That is a narrower net than legacy's 0.35
//      asymmetric ratio (73.7% measured false-positive rate) or the new
//      algorithm's 0.5 Dice threshold (26.3%) — both of those accept a
//      PARTIAL overlap as a match; exact-key equality does not.
//
// The known gap that DOES apply at exact-key equality: DEDUP-TUNING.md §1
// documents that normalizeClaimKey() drops every token under 4 characters,
// so two headlines differing only in a short numeral or dollar figure
// ("...voted against the $12 million cut" / "...voted against the $18
// million cut" — "$12"/"$18" strip down to 2-character tokens and vanish)
// can normalise to the same key and be wrongly treated as a repeat. This is
// a real, named limitation for record-context copy that turns on a specific
// figure — repetition.test.ts exercises it directly so it stays visible
// rather than silently assumed away. It is not fixed here: rule 26 asks for
// reuse over reinvention, and building a second, figure-aware normalisation
// (the record's OWN newer algorithm exists to do exactly that, for a
// different false-positive budget) is precisely the "second scheme" rule 26
// rules out.

/**
 * §4.7 rule 24: "a per-session index of aired bubbles keyed by normalised
 * fact." headline and detail are joined (rather than keying on headline
 * alone) so that two bubbles with the same short headline but materially
 * different substantiating detail are not conflated — §3.2's bubble shape
 * treats headline+detail together as the fact being stated.
 */
export function factTextFor(headline: string, detail: string): string {
  return `${headline} ${detail}`.trim();
}

export class SessionRepetitionIndex implements RepetitionIndex {
  readonly #airedBySession = new Map<string, Map<string, { factText: string; atMediaTs: MediaTs }>>();

  /** Rule 25: has an equivalent fact already aired this session? */
  seen(sessionId: string, factText: string): boolean {
    const key = normalizeClaimKey(factText);
    return this.#airedBySession.get(sessionId)?.has(key) ?? false;
  }

  /** Records a fact as aired. Only call this for bubbles that actually air —
   *  a bubble the policy engine suppressed never occupied a slot, so it must
   *  not block a later, better candidate about the same fact. */
  note(sessionId: string, factText: string, atMediaTs: MediaTs): void {
    const key = normalizeClaimKey(factText);
    let session = this.#airedBySession.get(sessionId);
    if (!session) {
      session = new Map();
      this.#airedBySession.set(sessionId, session);
    }
    session.set(key, { factText, atMediaTs });
  }

  /** Test/ops helper: how many distinct facts have aired this session. */
  countFor(sessionId: string): number {
    return this.#airedBySession.get(sessionId)?.size ?? 0;
  }

  /** Test/ops helper: every fact aired this session, in insertion order. */
  airedFactsFor(sessionId: string): string[] {
    const session = this.#airedBySession.get(sessionId);
    if (!session) return [];
    return [...session.values()].map((v) => v.factText);
  }

  /** Test/ops helper: drop a session's history entirely (session end, or
   *  test teardown). Not part of the RepetitionIndex seam — nothing in the
   *  PRD asks for cross-session behavior, so this exists only for callers
   *  that manage the index's lifecycle explicitly. */
  clearSession(sessionId: string): void {
    this.#airedBySession.delete(sessionId);
  }
}
