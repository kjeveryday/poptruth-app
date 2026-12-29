// ── Claim dedup index ─────────────────────────────────────────────────────────
//
// Originally a faithful port of `normalizeClaimKey()` and `isDuplicate()` from
// realtime-factcheck/src/background/service-worker-ex.js (prds/session-record.md §4.5,
// rules 18–22), backed by `node:sqlite` so the index survives a process restart —
// that durability is the entire point of moving it into the record. The extension's
// `recentClaims` is an in-process `Map` that empties whenever the service worker is
// recycled, silently letting the same claim get re-checked and re-aired mid-event
// (rule 21, acceptance 5).
//
// CLAUDE.md's "Constants carried over from the extension" table lists the 0.35
// overlap ratio as a "starting point with known provenance" that is "being revisited
// for the broadcast context" — this file is that revisit. The ORIGINAL algorithm is
// kept below as `legacyIsDuplicate()`, exported and tested, purely so the before/after
// comparison in dedup-eval.ts is honest: every claim in this file about the new
// algorithm being better is a claim you can re-run and check. See
// server/src/record/DEDUP-TUNING.md for the full writeup — defect, fix, measured
// rates, chosen threshold, and what's still not solved.
//
// Non-goals of this file:
//   - No semantic/embedding-based matching. Both algorithms below are lexical only —
//     normalized keys, word overlap, figures. DEDUP-TUNING.md names embeddings and a
//     Haiku tiebreaker as the paths to something smarter, and why neither is done here.
//   - No pruning or expiry of rows. Unlike the extension's Map (which deletes stale
//     entries on every isDuplicate() call), this index keeps the full session history
//     on disk — the PRD sizes a session at "a few thousand" events (§3.2), and the
//     window is applied at query time via the media_ts index, not by deleting rows.
//     Deleting rows would also break rebuild()/audit — a view is a cache, but the
//     rows backing it are not disposable the way the extension's Map entries were.
//   - No cross-session matching. Every query is scoped to session_id (rule 20).
//   - No migration framework — see store.ts for why; the same reasoning applies here
//     at an even smaller scale (one table).
//
// THE CRITICAL DEPARTURE FROM THE EXTENSION: the original windows on `Date.now()`
// wall clock. This module windows on MEDIA time instead (`atMediaTs`, passed by the
// caller on every call) — never on wall clock, and `Date.now()` does not appear
// anywhere below. Two independent reasons this matters, both from the PRD:
//   1. The broadcast runs on a ~45s delay (CLAUDE.md, event envelope section) — wall
//      clock and what the audience is hearing are different clocks.
//   2. A re-run can process an entire event faster than real time. If the window were
//      wall-clock-based, a re-run would dedup a different set of claims than the live
//      run did, breaking the "re-run produces an identical transcript/outcome"
//      guarantee the rest of the system depends on (prds/session-record.md §4.7).
// If you find yourself "fixing" this back to `Date.now()`, don't — re-read the above.
// This revisit changes ONLY the match decision (§4.5 rule 19), never the window.

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Envelope, MediaTs } from '../core/envelope.ts';
import {
  CLAIM_DEDUP_MS,
  DEDUP_JACCARD_THRESHOLD,
  DEDUP_OVERLAP_RATIO,
  FIGURE_CONFLICT_CONTENT_THRESHOLD,
  type DedupIndex,
  type DuplicateMatch,
} from './types.ts';

const WINDOW_S = CLAIM_DEDUP_MS / 1000;

// ── Shared tokenizing primitives ────────────────────────────────────────────────

/** service-worker-ex.js normalizeClaimKey() — lowercase, strip non-alphanumeric,
 *  keep words of four characters or more, sort, join. Kept verbatim: it is still
 *  used by legacyIsDuplicate(), and the new identity key below is deliberately
 *  built the same way (see computeIdentityKey) so the two algorithms stay
 *  comparable rather than diverging in tokenizing style for no reason. */
export function normalizeClaimKey(claim: string): string {
  return claim
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((w) => w.length >= 4)
    .sort()
    .join(' ');
}

const CURRENCY_RE = /\$[\d,]+(?:\.\d+)?(?:\s*(?:trillion|billion|million|thousand))?/gi;

/** service-worker-ex.js's inline figure extraction, factored out since isDuplicate()
 *  runs it on both the incoming claim and each candidate it compares against. Used
 *  only by legacyIsDuplicate() and computeIdentityKey/extractFigures below re-derive
 *  a broadened version — see the comment there for why $-only wasn't enough. */
function extractCurrencyFigures(claim: string): string[] {
  return (claim.match(CURRENCY_RE) ?? []).map((d) => d.replace(/[,\s]/g, '').toLowerCase());
}

// ── Legacy algorithm (kept for the before/after comparison) ────────────────────
//
// This is isDuplicate() itself, lifted out of the DB-shaped check() it used to live
// in and turned into a pure function over an explicit candidate list. Behavior is
// unchanged from the original port: exact key membership test first (a Map/Set
// lookup, not an order-dependent scan — there's at most one row per key), then a
// scan of candidates in insertion order where the first one clearing the 0.35
// asymmetric-ratio bar or sharing a currency figure wins.

export interface LegacyCandidate {
  claim: string;
  eventId: string;
  mediaTs: MediaTs;
}

export function legacyIsDuplicate(candidates: LegacyCandidate[], claimText: string): DuplicateMatch {
  const key = normalizeClaimKey(claimText);

  const exact = candidates.find((c) => normalizeClaimKey(c.claim) === key);
  if (exact) {
    return {
      duplicate: true,
      reason: 'exact_key',
      matched_claim: exact.claim,
      matched_event_id: exact.eventId,
      matched_media_ts: exact.mediaTs,
      overlap_ratio: 1,
    };
  }

  // keyWords is a Set (deduped); each candidate's words stay an array (not
  // deduped) — that asymmetry is inherited from the original and preserved here,
  // see the ratio comment below.
  const keyWords = new Set(key.split(' ').filter(Boolean));
  const figures = extractCurrencyFigures(claimText);

  for (const c of candidates) {
    const cKey = normalizeClaimKey(c.claim);
    const kWords = cKey.split(' ').filter(Boolean);
    const matching = kWords.filter((w) => keyWords.has(w)).length;

    // Ported verbatim from service-worker-ex.js:
    //   kWords.filter(w => keyWords.has(w)).length / Math.max(keyWords.size, kWords.length)
    // Deliberately asymmetric in two ways worth naming:
    //   - The denominator is max(new-claim word count, candidate word count), not
    //     the union or intersection size, so overlap(A, B) != overlap(B, A) in
    //     general.
    //   - keyWords.size counts distinct words in the new claim; kWords.length
    //     counts every word in the candidate including repeats.
    const ratio = matching / Math.max(keyWords.size, kWords.length);

    if (ratio >= DEDUP_OVERLAP_RATIO) {
      return {
        duplicate: true,
        reason: 'word_overlap',
        matched_claim: c.claim,
        matched_event_id: c.eventId,
        matched_media_ts: c.mediaTs,
        overlap_ratio: ratio,
      };
    }

    if (figures.length > 0) {
      const cFigures = extractCurrencyFigures(c.claim);
      if (figures.some((f) => cFigures.includes(f))) {
        return {
          duplicate: true,
          reason: 'shared_figure',
          matched_claim: c.claim,
          matched_event_id: c.eventId,
          matched_media_ts: c.mediaTs,
          overlap_ratio: ratio,
        };
      }
    }
  }

  return { duplicate: false };
}

// ── New algorithm (2026 broadcast-context revisit) ──────────────────────────────
//
// Three fixes, applied together — see DEDUP-TUNING.md for the measured effect of
// each:
//
//   1. SYMMETRIC overlap. Dice's coefficient (2*|A∩B| / (|A|+|B|)) replaces the
//      asymmetric max()-denominator ratio. Note Dice reduces to the OLD ratio
//      exactly when both sides have equal cardinality (2n/(n+n) = n/n), which is
//      why most of the existing boundary-value tests — built from equal-length
//      synthetic word lists — still land at the same ratios; the two algorithms
//      only diverge where set sizes differ, which is exactly where the old ratio
//      was direction-dependent.
//   2. FIGURES SURVIVE. extractFigures() below keeps currency, percentages, and
//      four-digit years regardless of digit count, and folds them into both the
//      identity key and the overlap sets. The old normalizeClaimKey() dropped any
//      bare number under four characters — '12', '18', '80', '95' all vanished —
//      which is how "$12 million" and "$18 million" produced an IDENTICAL exact
//      key despite naming different amounts (see the QUIRK entries in the fixture
//      history). Scale words (million/billion/...) and 'percent' move to
//      BOILERPLATE_TERMS below so they don't ALSO count as independent content
//      words once they're captured inside a figure token.
//   3. DISCRIMINATOR-CONFLICT VETO. DISCRIMINATOR_GROUPS names closed sets of
//      terms — which chamber, which outcome, which direction — that are mutually
//      exclusive within a claim. If two claims each name a *different* term from
//      the same group (senate vs. house, passed vs. rejected, rose vs. fell),
//      that is positive evidence of distinctness and overrides an otherwise-high
//      overlap score. This is the fix for the canonical false positive:
//      "senate passed a bipartisan bill funding rural broadband expansion" vs.
//      "house rejected a bipartisan bill funding rural hospital expansion" — every
//      word except senate/house, broadband/hospital, and passed/rejected is
//      identical boilerplate, so overlap alone (however computed) will always run
//      hot on this pair. Only a conflict signal, not an overlap threshold, fixes it.
//   4. BOILERPLATE DOWN-WEIGHTING. BOILERPLATE_TERMS excludes recurring
//      legislative/reporting scaffolding from the overlap computation entirely,
//      shrinking the denominator so real content words (and figures) carry more
//      weight. A curated list, not IDF: check()'s window is small (a few thousand
//      claims over a 200s slice), so per-check IDF over "the session's own claims"
//      would mean re-scanning and re-weighting the window on every call, which is
//      exactly the kind of per-call cost the 50ms budget (§6) can't absorb as a
//      session grows over a 3-hour event. A fixed list is O(1) to consult.
//
// A FIFTH mechanism — the figure-conflict veto — isn't in the CLAUDE.md task list by
// name but falls directly out of fix #2: once figures survive normalization, "same
// topic words, different figure" becomes visible as a signal in its own right (see
// hasFigureConflict below), not just as an accidental exact-key collision to avoid.

/**
 * Curated low-information terms — legislative/political scaffolding vocabulary that
 * recurs across unrelated claims. Left in the overlap computation, this vocabulary
 * was the direct cause of every FALSE POSITIVE documented in the original 41-pair
 * fixture (fixtures/record/claim-pairs.json, "Category: FALSE POSITIVE" notes).
 *
 * Inclusion criteria (CLAUDE.md rule 3 — editorial lists are public artifacts with
 * stated criteria, not buried constants): a term is listed here if and only if
 * EITHER (a) it appears as shared vocabulary in two or more of the fixture's
 * documented false-positive pairs, where it masked genuinely different subjects, OR
 * (b) it is a numeric-scale word (million/billion/trillion/thousand/percent)
 * already captured verbatim inside a figure token by extractFigures() below, and
 * would otherwise be double-counted as an independent content word on top of that.
 * This list is reviewed alongside DEDUP-TUNING.md whenever the fixture grows new
 * false-positive categories — it is not meant to be extended ad hoc to chase a
 * single failing test.
 */
export const BOILERPLATE_TERMS: ReadonlySet<string> = new Set([
  // (b) numeric-scale words — already represented inside figure tokens
  'percent',
  'thousand',
  'million',
  'billion',
  'trillion',
  // (a) reporting / procedural scaffolding
  'reported',
  'report',
  'released',
  'announced',
  'confirmed',
  'claims',
  'officials',
  'local',
  'news',
  'according',
  'statement',
  // (a) legislative / institutional scaffolding
  'committee',
  'annual',
  'bill',
  'bipartisan',
  'funding',
  'legislation',
  'measure',
  'proposal',
  'initiative',
  'plan',
  'policy',
  'program',
  'administration',
  'critics',
  'argue',
  'package',
  'introduced',
  // (a) generic quantifiers / time scaffolding
  'across',
  'region',
  'significant',
  'significantly',
  'roughly',
  'worth',
  'straight',
  'statewide',
  'nationwide',
  'consecutive',
  'recent',
  'recently',
  'year',
  'years',
  'months',
  'weeks',
  'quarter',
  'yesterday',
  'today',
]);

/**
 * Standard English function words (articles, prepositions, conjunctions,
 * auxiliary verbs, demonstratives) of four or more characters. Unlike
 * BOILERPLATE_TERMS, this list is domain-general, not fixture-driven or scoped to
 * political/legislative claims — "this", "with", "over" carry no topical content
 * in any subject area. normalizeClaimKey()'s original 4-character filter let
 * these slip through as if they were content, which is part of why generic
 * connective tissue ("this spring", "over five years") could push unrelated
 * claims' overlap ratio up alongside genuine boilerplate.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
  'this',
  'that',
  'these',
  'those',
  'with',
  'from',
  'into',
  'over',
  'each',
  'than',
  'then',
  'when',
  'where',
  'which',
  'while',
  'about',
  'after',
  'before',
  'during',
  'between',
  'under',
  'above',
  'below',
  'again',
  'further',
  'once',
  'here',
  'there',
  'both',
  'more',
  'most',
  'some',
  'such',
  'only',
  'same',
  'very',
  'just',
  'also',
  'being',
  'been',
  'were',
  'will',
  'would',
  'could',
  'should',
  'shall',
  'must',
  'might',
  'their',
  'they',
  'them',
  'what',
  'whom',
  'whose',
]);

/**
 * Curated discriminator AXES — each axis is two (or more) SIDES, and each side is
 * a set of synonymous terms. When one claim hits a term from one side and the
 * other claim hits a term from a DIFFERENT side of the SAME axis, that is treated
 * as positive evidence the claims are distinct, overriding an otherwise-high
 * overlap score. This is the single highest-value fix for the documented false
 * positives — see DEDUP-TUNING.md.
 *
 * Terms WITHIN a side are synonyms, not opposites — "fell" and "dropped" must
 * NOT veto each other (both mean "down"); only a fell/rose-style cross-side pair
 * should. An earlier version of this list was one flat set per axis instead of
 * two sides, which silently vetoed pairs that used two different words for the
 * SAME direction (e.g. "fell" vs "dropped") — see DEDUP-TUNING.md for the fixture
 * pair that caught this.
 *
 * Inclusion criteria: an axis is listed here only if the fixture contains a pair
 * where that exact axis (and nothing else lexical) is what separates a genuine
 * duplicate from a genuinely distinct claim. This is deliberately narrow — a
 * general antonym dictionary would start vetoing pairs that share a topic but
 * differ in an incidental adjective, which trades false positives for false
 * negatives without evidence either way (see DEDUP-TUNING.md "what would help").
 */
type DiscriminatorAxis = ReadonlyArray<ReadonlySet<string>>;

export const DISCRIMINATOR_GROUPS: ReadonlyArray<DiscriminatorAxis> = [
  [new Set(['senate']), new Set(['house'])],
  [new Set(['passed', 'approved']), new Set(['rejected', 'vetoed', 'blocked', 'failed'])],
  [
    new Set(['rose', 'increased', 'jumped', 'grew', 'gained', 'up']),
    new Set(['fell', 'decreased', 'dropped', 'shrank', 'lost', 'down']),
  ],
  [new Set(['hired']), new Set(['fired', 'laid'])], // 'laid' catches "laid off"
  [new Set(['leading']), new Set(['trailing'])],
  [new Set(['incumbent']), new Set(['challenger'])],
  [new Set(['supported', 'backed']), new Set(['opposed'])],
  [new Set(['violent']), new Set(['property'])], // crime-type axis
  [new Set(['won']), new Set(['lost'])], // election-outcome axis
];

/**
 * Figures: currency amounts, percentages, comma-grouped counts, and four-digit
 * years, regardless of digit count. Broadened from the original's $-only
 * CURRENCY_RE (still used by legacyIsDuplicate) because a claim's numbers are its
 * most discriminating tokens — dropping any of them under normalizeClaimKey's
 * 4-character filter throws away exactly the information that would keep "$12
 * million" and "$18 million" from colliding. The comma-grouped branch exists for
 * the same reason applied to bare (non-currency) precise counts — "230,000" and
 * "215,000" are two different figures, not noise, even with no $ or scale word.
 * Deliberately does NOT capture bare UNGROUPED small numbers with no currency,
 * percent, year, or comma marker ("12 workers") — an unmarked short integer is too
 * ambiguous a signal to either force a match (shared_figure) or force a veto
 * (figure conflict); see DEDUP-TUNING.md.
 */
const FIGURE_RE =
  /\$[\d,]+(?:\.\d+)?(?:\s*(?:trillion|billion|million|thousand))?|\d+(?:\.\d+)?\s*(?:%|percent)|\d+(?:\.\d+)?\s*(?:trillion|billion|million|thousand)|\d{1,3}(?:,\d{3})+|\b(?:19|20)\d{2}\b/gi;

export function extractFigures(claim: string): Set<string> {
  const matches = claim.match(FIGURE_RE) ?? [];
  return new Set(matches.map((m) => m.replace(/[,\s]/g, '').toLowerCase()));
}

/** Content words: lowercase, alphabetic, four characters or more, minus
 *  BOILERPLATE_TERMS. Pure-numeric tokens are excluded entirely — they live in
 *  extractFigures()'s domain now, not here, so a figure is never counted twice. */
export function extractContentWords(claim: string): Set<string> {
  return new Set(
    claim
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(/\s+/)
      .filter(
        (w) => w.length >= 4 && /[a-z]/.test(w) && !BOILERPLATE_TERMS.has(w) && !STOPWORDS.has(w),
      ),
  );
}

/** Raw words (no length floor, no boilerplate filter) — the domain
 *  DISCRIMINATOR_GROUPS is matched against, since several discriminator terms
 *  ("rose", "fell", "laid") are under four characters. */
function extractRawWords(claim: string): Set<string> {
  return new Set(
    claim
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(/\s+/)
      .filter(Boolean),
  );
}

/** Symmetric overlap: Dice's coefficient over the union of content words and
 *  figures. Reduces to the legacy ratio exactly when |A| = |B| (see the file-header
 *  comment) and is always direction-independent, unlike the ported max()-ratio. */
function diceOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const w of a) if (b.has(w)) intersection++;
  return (2 * intersection) / (a.size + b.size);
}

function hasSharedMember(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const w of a) if (b.has(w)) return true;
  return false;
}

/** Which side(s) of an axis a claim's raw words touch — usually zero or one, but a
 *  claim could in principle hit two sides (e.g. quoting both "rose" and "fell"),
 *  hence a Set of side indices rather than a single value. */
function sideIndicesHit(axis: DiscriminatorAxis, words: ReadonlySet<string>): Set<number> {
  const hit = new Set<number>();
  axis.forEach((side, i) => {
    for (const term of side) {
      if (words.has(term)) {
        hit.add(i);
        break;
      }
    }
  });
  return hit;
}

/** True when both claims hit a side of the SAME axis, but not the SAME side —
 *  e.g. one says "senate" (side 0), the other says "house" (side 1). Positive
 *  evidence of distinctness that overrides an otherwise-high overlap score. */
function hasDiscriminatorConflict(wordsA: ReadonlySet<string>, wordsB: ReadonlySet<string>): boolean {
  for (const axis of DISCRIMINATOR_GROUPS) {
    const hitsA = sideIndicesHit(axis, wordsA);
    const hitsB = sideIndicesHit(axis, wordsB);
    if (hitsA.size === 0 || hitsB.size === 0) continue;
    const shareASide = [...hitsA].some((i) => hitsB.has(i));
    if (!shareASide) return true;
  }
  return false;
}

/**
 * True when both claims carry at least one figure, the figures are disjoint (no
 * exact figure in common), and the surrounding CONTENT (figures aside) is nearly
 * identical. That combination — same topic words, different number — is treated as
 * strong evidence of two distinct claims: "the city budget shortfall grew to $12
 * million this year" and "... $18 million this year" are not the same claim
 * restated, they disagree about the number. Gated on content similarity (not
 * figure disjointness alone) so that two unrelated claims which each happen to
 * mention some dollar amount don't veto each other for no reason.
 */
function hasFigureConflict(
  contentOverlap: number,
  figuresA: ReadonlySet<string>,
  figuresB: ReadonlySet<string>,
): boolean {
  if (figuresA.size === 0 || figuresB.size === 0) return false;
  if (hasSharedMember(figuresA, figuresB)) return false;
  return contentOverlap >= FIGURE_CONFLICT_CONTENT_THRESHOLD;
}

/** The new identity key used for the exact-match fast path and for storage. Same
 *  shape as normalizeClaimKey() (sorted, space-joined) but built from content words
 *  PLUS figures, so two claims that differ only in a figure no longer collapse to
 *  the same key (see the file-header comment, fix #2). */
export function computeIdentityKey(claim: string): string {
  const tokens = [...extractContentWords(claim), ...extractFigures(claim)];
  return tokens.sort().join(' ');
}

interface MatchInputs {
  contentWords: Set<string>;
  rawWords: Set<string>;
  figures: Set<string>;
}

function tokenizeForMatch(claim: string): MatchInputs {
  return {
    contentWords: extractContentWords(claim),
    rawWords: extractRawWords(claim),
    figures: extractFigures(claim),
  };
}

/**
 * The core decision, factored out so both DedupIndexStore.check() (SQLite-backed)
 * and dedup-eval.ts (in-memory, run across the whole fixture) call the exact same
 * logic. Returns a reason when new/candidate should be treated as duplicates,
 * `undefined` when a discriminator or figure conflict vetoes an otherwise-matching
 * pair, or when overlap simply doesn't clear the bar.
 */
export function evaluatePair(
  incoming: MatchInputs,
  candidate: MatchInputs,
): { reason: 'word_overlap' | 'shared_figure'; ratio: number } | undefined {
  if (hasDiscriminatorConflict(incoming.rawWords, candidate.rawWords)) return undefined;

  const combinedA = new Set([...incoming.contentWords, ...incoming.figures]);
  const combinedB = new Set([...candidate.contentWords, ...candidate.figures]);
  const ratio = diceOverlap(combinedA, combinedB);

  const contentOnlyRatio = diceOverlap(incoming.contentWords, candidate.contentWords);
  if (hasFigureConflict(contentOnlyRatio, incoming.figures, candidate.figures)) return undefined;

  if (ratio >= DEDUP_JACCARD_THRESHOLD) return { reason: 'word_overlap', ratio };

  if (incoming.figures.size > 0 && hasSharedMember(incoming.figures, candidate.figures)) {
    return { reason: 'shared_figure', ratio };
  }

  return undefined;
}

/**
 * Pure, in-memory analog of DedupIndexStore.check()'s new-algorithm path, built
 * from the exact same primitives (computeIdentityKey, tokenizeForMatch,
 * evaluatePair) the store uses. DedupIndexStore keeps its own SQL-exact-lookup
 * fast path for performance (§6, a primary-key hit avoids fetching the whole
 * window), but the *decision logic* is identical either way — this is what lets
 * dedup-eval.ts and dedup.test.ts exercise the new algorithm against the fixture
 * without spinning up SQLite per pair.
 */
export function newIsDuplicate(candidates: LegacyCandidate[], claimText: string): DuplicateMatch {
  const key = computeIdentityKey(claimText);
  const exact = candidates.find((c) => computeIdentityKey(c.claim) === key);
  if (exact) {
    return {
      duplicate: true,
      reason: 'exact_key',
      matched_claim: exact.claim,
      matched_event_id: exact.eventId,
      matched_media_ts: exact.mediaTs,
      overlap_ratio: 1,
    };
  }

  const incoming = tokenizeForMatch(claimText);
  for (const c of candidates) {
    const candidate = tokenizeForMatch(c.claim);
    const outcome = evaluatePair(incoming, candidate);
    if (!outcome) continue;

    return {
      duplicate: true,
      reason: outcome.reason,
      matched_claim: c.claim,
      matched_event_id: c.eventId,
      matched_media_ts: c.mediaTs,
      overlap_ratio: outcome.ratio,
    };
  }

  return { duplicate: false };
}

// ── Row shapes ────────────────────────────────────────────────────────────────

interface ClaimRow {
  rid: number;
  normalized_key: string;
  claim_text: string;
  event_id: string;
  media_ts: number;
}

interface ExactRow {
  claim_text: string;
  event_id: string;
  media_ts: number;
}

// ── Store ─────────────────────────────────────────────────────────────────────

const SCHEMA_VERSION = 1;

export class DedupIndexStore implements DedupIndex {
  readonly #db: DatabaseSync;

  // Prepared once and reused. §6 gives check() a 50ms budget — re-preparing (i.e.
  // re-parsing and re-planning) the same SQL text on every call is pure overhead
  // that buys nothing, and it's the kind of thing that erodes the safety margin
  // as a session's claim count grows over a 3-hour event.
  readonly #stmtExact: StatementSync;
  readonly #stmtWindow: StatementSync;
  readonly #stmtInsert: StatementSync;
  readonly #stmtDeleteSession: StatementSync;

  constructor(location: string = ':memory:') {
    this.#db = new DatabaseSync(location);
    this.#migrate();

    this.#stmtExact = this.#db.prepare(
      `SELECT claim_text, event_id, media_ts FROM dedup_claims
       WHERE session_id = ? AND normalized_key = ? AND media_ts >= ? AND media_ts <= ?`,
    );
    this.#stmtWindow = this.#db.prepare(
      `SELECT rowid AS rid, normalized_key, claim_text, event_id, media_ts
       FROM dedup_claims
       WHERE session_id = ? AND media_ts >= ? AND media_ts <= ?
       ORDER BY rid ASC`,
    );
    this.#stmtInsert = this.#db.prepare(
      `INSERT OR REPLACE INTO dedup_claims
         (session_id, normalized_key, claim_text, event_id, media_ts)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.#stmtDeleteSession = this.#db.prepare('DELETE FROM dedup_claims WHERE session_id = ?');
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        version INTEGER NOT NULL
      );
    `);
    const existing = this.#db.prepare('SELECT version FROM schema_meta LIMIT 1').get() as
      | { version: number }
      | undefined;

    if (!existing) {
      this.#applyV1();
      this.#db.prepare('INSERT INTO schema_meta (version) VALUES (?)').run(SCHEMA_VERSION);
      return;
    }

    // Future migrations go here as `if (existing.version < N) { ...; bump }` steps.
    // There is nothing to do yet — v1 is the only schema this file has shipped.
    // NOTE: `normalized_key` now stores computeIdentityKey()'s output (content
    // words + figures), not the original normalizeClaimKey() output — a pure
    // change of what value fills an existing column, not a shape change, so it
    // does not warrant a schema bump.
  }

  #applyV1(): void {
    this.#db.exec(`
      -- Keyed by (session_id, normalized_key): a repeat occurrence of the same
      -- normalized key overwrites the row, matching the original Map's semantics
      -- (recentClaims.set(key, ...) has exactly one entry per key at a time).
      CREATE TABLE dedup_claims (
        session_id     TEXT NOT NULL,
        normalized_key TEXT NOT NULL,
        claim_text     TEXT NOT NULL,
        event_id       TEXT NOT NULL,
        media_ts       REAL NOT NULL,
        PRIMARY KEY (session_id, normalized_key)
      );

      -- The window query filters on (session_id, media_ts) — this is what keeps
      -- check() fast regardless of total session size (§6: <= 50ms). A naive full
      -- table scan per check is exactly the failure mode this index exists to avoid.
      CREATE INDEX idx_dedup_media_ts ON dedup_claims (session_id, media_ts);
    `);
  }

  // ── DedupIndex ─────────────────────────────────────────────────────────────

  /**
   * §4.5 rule 19's match conditions, computed by the algorithm documented in the
   * "New algorithm" section above (dedup-eval.ts benchmarks it against the ORIGINAL
   * ported isDuplicate(), retained as legacyIsDuplicate()). Checked in this order:
   *
   *   1. Exact identity-key match (computeIdentityKey: content words + figures).
   *      A primary-key lookup — at most one row can match, so there's no tie to
   *      break.
   *   2. A scan of candidates within the media-time window, oldest first. The
   *      first candidate evaluatePair() returns a reason for wins — this is the
   *      "two claims tie on overlap ratio -> first match wins, order by seq" rule
   *      from §5. Insertion order here matches seq order because record() is
   *      called by the caller as claims are evaluated, i.e. in ascending
   *      seq/media_ts order (§4.2 rule 6) — the same invariant the log itself
   *      relies on.
   *
   * Windowed to the last 200 seconds of MEDIA time — see the file header for why
   * this must never be wall clock.
   */
  check(sessionId: string, claimText: string, atMediaTs: MediaTs): DuplicateMatch {
    const key = computeIdentityKey(claimText);
    const windowStart = atMediaTs - WINDOW_S;

    const exact = this.#stmtExact.get(sessionId, key, windowStart, atMediaTs) as
      | ExactRow
      | undefined;

    if (exact) {
      return {
        duplicate: true,
        reason: 'exact_key',
        matched_claim: exact.claim_text,
        matched_event_id: exact.event_id,
        matched_media_ts: exact.media_ts,
        overlap_ratio: 1,
      };
    }

    const incoming = tokenizeForMatch(claimText);
    const rows = this.#stmtWindow.all(sessionId, windowStart, atMediaTs) as unknown as ClaimRow[];

    for (const row of rows) {
      const candidate = tokenizeForMatch(row.claim_text);
      const outcome = evaluatePair(incoming, candidate);
      if (!outcome) continue;

      return {
        duplicate: true,
        reason: outcome.reason,
        matched_claim: row.claim_text,
        matched_event_id: row.event_id,
        matched_media_ts: row.media_ts,
        overlap_ratio: outcome.ratio,
      };
    }

    return { duplicate: false };
  }

  /**
   * Rule 22: suppressed claims are indexed too. They were evaluated, and
   * re-evaluating them a few minutes later — only to reach the same suppressed
   * outcome — wastes a model call for nothing new. record() does not look at
   * outcome at all; it is called unconditionally by the caller for every claim
   * that was evaluated, regardless of whether it aired, was marked, or was
   * suppressed. Do not add outcome filtering here — that would silently undo
   * rule 22 for whoever "cleans this up" later.
   */
  record(sessionId: string, eventId: string, claimText: string, atMediaTs: MediaTs): void {
    this.#insert(sessionId, eventId, claimText, atMediaTs);
  }

  /**
   * Recomputes the index from a log slice. A view is a cache, never a source of
   * truth (§3.3) — this is how the dedup index earns that property. Only `verdict`
   * events carry claim text; every verdict event represents an evaluated claim
   * regardless of the downstream decision outcome (rule 22 again), so no outcome
   * filtering happens here either. Replays in ascending seq order so that, if the
   * same normalized key appears twice, the later occurrence wins — matching what
   * live ingestion would have produced.
   */
  rebuild(sessionId: string, events: Envelope[]): void {
    this.#db.exec('BEGIN');
    try {
      this.#stmtDeleteSession.run(sessionId);

      const verdicts = events
        .filter((e) => e.session_id === sessionId && e.type === 'verdict')
        .slice()
        .sort((a, b) => a.seq - b.seq);

      for (const e of verdicts) {
        const payload = e.payload as { claim: string };
        this.#insert(sessionId, e.id, payload.claim, e.media_ts);
      }

      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  #insert(sessionId: string, eventId: string, claimText: string, mediaTs: MediaTs): void {
    const key = computeIdentityKey(claimText);
    this.#stmtInsert.run(sessionId, key, claimText, eventId, mediaTs);
  }

  close(): void {
    this.#db.close();
  }
}
