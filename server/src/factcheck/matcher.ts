// ── KnownClaimMatcher implementations ─────────────────────────────────────────
//
// One pipeline, three entry points:
//
//   GoogleKnownClaimMatcher   — the real thing: Google Fact Check Tools + Haiku judge.
//   FixtureKnownClaimMatcher  — same pipeline over recorded responses and recorded
//                               judgements; no key, no network, no model. (fixture.ts)
//   NullKnownClaimMatcher     — always no match; what runs when no key is configured.
//
// The pipeline (KnownClaimPipeline) is the only place the order of the gates lives:
//
//   search → blocklist → cutoff → claimant → lexical screen → judge (one call) → matches
//
// and the only place the latency ceiling lives. The ceiling covers the WHOLE lookup,
// search and judge together, because the verdict track awaits this in front of
// retrieval. At the ceiling the lookup is abandoned and returns no match; the late
// judge call is not cancellable through the LlmClient seam, so it finishes in the
// background and its result is discarded (a few hundred Haiku tokens, accepted).

import type { Verdict } from '../core/envelope.ts';
import type { LlmClient } from '../llm/index.ts';
import { extractHostname } from '../verdict/blocklist.ts';
import { withinCutoff } from '../verdict/retrieval.ts';
import type { SourceBlocklist } from '../verdict/types.ts';
import {
  GoogleFactCheckClient,
  parseFactCheckResponse,
  type FactCheckSearch,
  type ParsedClaim,
  type ParsedReview,
} from './google.ts';
import { HaikuSameAssertionJudge, type JudgeCandidate, type SameAssertionJudge } from './judge.ts';
import { normaliseRating } from './ratings.ts';
import { checkClaimant, screenPair, type ClaimantCheck, type ScreenResult } from './screen.ts';
import {
  LOOKUP_CEILING_MS,
  MAX_JUDGED_CLAIMS,
  MAX_MATCHES,
  STALE_AFTER_DAYS,
  type CandidateDisposition,
  type FactCheckEventSink,
  type FactCheckLookupEvent,
  type KnownClaimMatch,
  type KnownClaimMatcher,
  type KnownClaimQuery,
} from './types.ts';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CEILING = Symbol('ceiling');

// ── Pipeline ──────────────────────────────────────────────────────────────────

export interface KnownClaimPipelineOptions {
  name: string;
  search: FactCheckSearch;
  judge: SameAssertionJudge;
  blocklist: SourceBlocklist;
  /** Defects and per-candidate audit events. Omit to discard them. */
  onEvent?: FactCheckEventSink;
  /** Hard ceiling for the whole lookup. Defaults to LOOKUP_CEILING_MS. */
  ceilingMs?: number;
  /** Reviews older than this are flagged `stale`. Defaults to STALE_AFTER_DAYS. */
  staleAfterDays?: number;
  /**
   * When true, a review whose claimant is not stated is dropped too (default false: it
   * is kept with speaker_match 'unknown'). A review naming a DIFFERENT claimant is
   * dropped regardless.
   */
  requireConfirmedSpeaker?: boolean;
  /** Injectable clock for the staleness arithmetic. */
  now?: () => Date;
}

interface ScreenedClaim {
  claim: ParsedClaim;
  reviews: ParsedReview[];
  claimant: Exclude<ClaimantCheck, 'mismatch'>;
  screen: ScreenResult;
}

export class KnownClaimPipeline implements KnownClaimMatcher {
  readonly name: string;

  readonly #search: FactCheckSearch;
  readonly #judge: SameAssertionJudge;
  readonly #blocklist: SourceBlocklist;
  readonly #onEvent: FactCheckEventSink;
  readonly #ceilingMs: number;
  readonly #staleAfterDays: number;
  readonly #requireConfirmedSpeaker: boolean;
  readonly #now: () => Date;

  constructor(opts: KnownClaimPipelineOptions) {
    this.name = opts.name;
    this.#search = opts.search;
    this.#judge = opts.judge;
    this.#blocklist = opts.blocklist;
    this.#onEvent = opts.onEvent ?? (() => {});
    this.#ceilingMs = opts.ceilingMs ?? LOOKUP_CEILING_MS;
    this.#staleAfterDays = opts.staleAfterDays ?? STALE_AFTER_DAYS;
    this.#requireConfirmedSpeaker = opts.requireConfirmedSpeaker ?? false;
    this.#now = opts.now ?? (() => new Date());
  }

  async match(query: KnownClaimQuery): Promise<KnownClaimMatch[]> {
    const claim = query.claim.trim();
    if (claim === '') return [];

    const controller = new AbortController();
    // After the ceiling fires, the abandoned work may still try to report; it is noise.
    const emit = (event: FactCheckLookupEvent): void => {
      if (!controller.signal.aborted) this.#onEvent(event);
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const ceiling = new Promise<typeof CEILING>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(CEILING);
      }, this.#ceilingMs);
    });

    const work = this.#run(query, claim, controller.signal, emit).catch((err: unknown) => {
      emit({ kind: 'internal_error', detail: (err as Error).message, claim });
      return [] as KnownClaimMatch[];
    });

    try {
      const result = await Promise.race([work, ceiling]);
      if (result === CEILING) {
        this.#onEvent({ kind: 'ceiling_exceeded', ceiling_ms: this.#ceilingMs, claim });
        return [];
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async #run(
    query: KnownClaimQuery,
    claim: string,
    signal: AbortSignal,
    emit: (event: FactCheckLookupEvent) => void,
  ): Promise<KnownClaimMatch[]> {
    // ── Search ──
    let raw: unknown;
    try {
      raw = await this.#search.search({ query: claim, languageCode: 'en', pageSize: 10 }, signal);
    } catch (err) {
      emit({ kind: 'search_error', detail: (err as Error).message, claim });
      return [];
    }

    const parsed = parseFactCheckResponse(raw);
    if (parsed.dropped > 0) {
      emit({ kind: 'malformed_response', detail: `${parsed.dropped} malformed entr${parsed.dropped === 1 ? 'y' : 'ies'} dropped`, claim });
    }

    // ── Per-claim gates ──
    const survivors: ScreenedClaim[] = [];
    const note = (c: ParsedClaim, r: ParsedReview, disposition: CandidateDisposition, reason?: string): void =>
      emit({
        kind: 'candidate',
        claim,
        checked_claim_text: c.text,
        url: r.url,
        disposition,
        ...(reason !== undefined ? { reason } : {}),
      });

    for (const c of parsed.claims) {
      const claimant = checkClaimant(query.speaker_name, c.claimant);
      if (claimant === 'mismatch' || (claimant === 'unknown' && this.#requireConfirmedSpeaker)) {
        const reason = claimant === 'mismatch' ? 'claimant_names_someone_else' : 'speaker_unconfirmed';
        for (const r of c.reviews) note(c, r, 'claimant_mismatch', reason);
        continue;
      }

      const reviews: ParsedReview[] = [];
      for (const r of c.reviews) {
        if (this.#isBlocked(r)) {
          note(c, r, 'blocked_source');
        } else if (!withinCutoff(r.review_date ?? undefined, query.event_date)) {
          note(c, r, 'after_cutoff');
        } else {
          reviews.push(r);
        }
      }
      if (reviews.length === 0) continue;

      const screen = screenPair(claim, c.text);
      if (!screen.pass) {
        for (const r of reviews) note(c, r, 'screened_out', screen.reason);
        continue;
      }
      survivors.push({ claim: c, reviews, claimant, screen });
    }

    if (survivors.length === 0) return [];

    // ── Judge: best overlap first, one call for the batch ──
    survivors.sort((a, b) => b.screen.content_overlap - a.screen.content_overlap);
    const judged = survivors.slice(0, MAX_JUDGED_CLAIMS);
    for (const s of survivors.slice(MAX_JUDGED_CLAIMS)) {
      for (const r of s.reviews) note(s.claim, r, 'not_judged');
    }

    const candidates: JudgeCandidate[] = judged.map((s, index) => ({
      index,
      text: s.claim.text,
      claimant: s.claim.claimant,
    }));

    let judgements;
    try {
      judgements = await this.#judge.judge({
        claim,
        speaker_name: query.speaker_name ?? null,
        candidates,
      });
    } catch (err) {
      emit({ kind: 'judge_error', detail: (err as Error).message, claim });
      return [];
    }

    // ── Matches: `same` and nothing else ──
    const matches: KnownClaimMatch[] = [];
    for (const [i, s] of judged.entries()) {
      const j = judgements.find((x) => x.index === i);
      const classification = j?.classification ?? 'different';
      if (classification !== 'same') {
        for (const r of s.reviews) note(s.claim, r, classification);
        continue;
      }
      for (const r of s.reviews) {
        note(s.claim, r, 'same');
        matches.push(this.#toMatch(s, r, j?.evidence ?? '', query));
      }
    }

    return rank(matches).slice(0, MAX_MATCHES);
  }

  #isBlocked(review: ParsedReview): boolean {
    return (
      this.#blocklist.blocks(review.url) ||
      (review.publisher_site !== null && this.#blocklist.blocks(review.publisher_site))
    );
  }

  #toMatch(s: ScreenedClaim, r: ParsedReview, evidence: string, query: KnownClaimQuery): KnownClaimMatch {
    const age = reviewAgeDays(r.review_date, query.event_date, this.#now());
    const verdict: Verdict | null = normaliseRating(r.rating_text, r.publisher_site ?? extractHostname(r.url));
    return {
      classification: 'same',
      evidence,
      publisher: r.publisher,
      publisher_site: r.publisher_site,
      url: r.url,
      title: r.title,
      review_date: r.review_date,
      rating_text: r.rating_text,
      rating_verdict: verdict,
      checked_claim_text: s.claim.text,
      claimant: s.claim.claimant,
      claim_date: s.claim.claim_date,
      speaker_match: s.claimant === 'confirmed' ? 'confirmed' : 'unknown',
      stale: age !== null && age > this.#staleAfterDays,
      review_age_days: age,
      content_overlap: s.screen.content_overlap,
    };
  }
}

/** Confirmed speaker first, then fresh over stale, then newest review, then overlap. */
function rank(matches: KnownClaimMatch[]): KnownClaimMatch[] {
  return [...matches].sort((a, b) => {
    if (a.speaker_match !== b.speaker_match) return a.speaker_match === 'confirmed' ? -1 : 1;
    if (a.stale !== b.stale) return a.stale ? 1 : -1;
    const da = a.review_date ? Date.parse(a.review_date) : -Infinity;
    const db = b.review_date ? Date.parse(b.review_date) : -Infinity;
    if (da !== db) return db - da;
    return b.content_overlap - a.content_overlap;
  });
}

/**
 * Age of a review in whole days, measured from the event date (what the audience is
 * watching) and falling back to now. Never negative: a review published after the event
 * is not "fresher than fresh". Null when the review has no parseable date.
 */
export function reviewAgeDays(
  reviewDate: string | null,
  eventDate: string | undefined,
  now: Date,
): number | null {
  if (reviewDate === null) return null;
  const review = Date.parse(reviewDate);
  if (Number.isNaN(review)) return null;
  const parsedEvent = eventDate !== undefined ? Date.parse(eventDate) : NaN;
  const reference = Number.isNaN(parsedEvent) ? now.getTime() : parsedEvent;
  return Math.max(0, Math.floor((reference - review) / MS_PER_DAY));
}

// ── GoogleKnownClaimMatcher ───────────────────────────────────────────────────

export interface GoogleKnownClaimMatcherOptions {
  apiKey: string;
  llm: LlmClient;
  blocklist: SourceBlocklist;
  fetchImpl?: typeof fetch;
  onEvent?: FactCheckEventSink;
  ceilingMs?: number;
  staleAfterDays?: number;
  requireConfirmedSpeaker?: boolean;
  now?: () => Date;
  /** Overridable for tests. */
  endpoint?: string;
}

export class GoogleKnownClaimMatcher extends KnownClaimPipeline {
  constructor(opts: GoogleKnownClaimMatcherOptions) {
    super({
      name: 'google-factcheck',
      search: new GoogleFactCheckClient({
        apiKey: opts.apiKey,
        ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
        ...(opts.endpoint !== undefined ? { endpoint: opts.endpoint } : {}),
      }),
      judge: new HaikuSameAssertionJudge(opts.llm),
      blocklist: opts.blocklist,
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
      ...(opts.ceilingMs !== undefined ? { ceilingMs: opts.ceilingMs } : {}),
      ...(opts.staleAfterDays !== undefined ? { staleAfterDays: opts.staleAfterDays } : {}),
      ...(opts.requireConfirmedSpeaker !== undefined ? { requireConfirmedSpeaker: opts.requireConfirmedSpeaker } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
  }
}

// ── NullKnownClaimMatcher ─────────────────────────────────────────────────────

/** Never matches. What runs when GOOGLE_FACTCHECK_API_KEY is unset — the verdict track
 *  behaves exactly as it did before this module existed. */
export class NullKnownClaimMatcher implements KnownClaimMatcher {
  readonly name = 'null';
  async match(): Promise<KnownClaimMatch[]> {
    return [];
  }
}
