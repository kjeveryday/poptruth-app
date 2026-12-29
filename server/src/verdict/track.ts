// ── Verdict track — pipeline wiring ───────────────────────────────────────────
//
// Joins the pieces the PRD specifies separately into the §5.2 pipeline:
//
//   utterance → window → pronoun resolution → fast pass → dedup
//     → retrieval ∥ known-claim lookup → three-lens panel → emit
//
// Two passes, one airing (§5.1). The fast pass is an internal filter, never an
// output. Only the panel result reaches the bus, so the policy engine and the
// overlay never see a provisional verdict.
//
// Non-goals: this file decides nothing about what airs (producer controls owns
// that), renders nothing, and holds no dedup state of its own (§3.7 — the index
// lives in the session record so it survives a restart).

import type { SessionBus } from '../core/bus.ts';
import type { ClaimUnratedReason, Envelope, MediaTs, RosterEntry, SourceRef } from '../core/envelope.ts';
import { claimLabelFor } from '../core/claim-label.ts';
import { newId } from '../core/ids.ts';
import { claimRestsOnDoubt, doubtfulSpans, type DoubtfulUtterance } from '../feed/confidence/doubt.ts';
import { toEvidenceSource, toPriorCheck } from '../factcheck/evidence.ts';
import type { KnownClaimMatch, KnownClaimMatcher } from '../factcheck/types.ts';
import type { DuplicateMatch } from '../record/types.ts';
import { ClaimWindowAssembler, fromUtteranceEvent, WINDOW_MAX_WAIT_MS, type WindowTimers } from './window.ts';
import { panelDropReason, unratedPayload } from './unrated.ts';
import { resolveDismissivePronouns } from './pronouns.ts';
import { admitUrl, withDeadline } from './retrieval.ts';
import { independenceShortfall, type SourceScreen } from './independence.ts';
import { figureBackstop } from './figures.ts';
import { EvidenceBar } from './evidence-bar.ts';
import { loadSourceAllowlist } from './allowlist.ts';
import { sourceRank } from './source-type.ts';
import type {
  CandidateClaim,
  ClaimWindow,
  FastPass,
  LensReceipt,
  Retriever,
  SourceBlocklist,
  VerdictDefectSink,
  VerificationPanel,
} from './types.ts';

/**
 * §3.7 rules 18-19: `recentClaims`, `normalizeClaimKey()` and `isDuplicate()` are
 * DELETED from this track. It calls the session record instead, so the index
 * survives a process restart — which the extension's in-memory Map did not,
 * causing the same claims to be re-checked and re-aired mid-event.
 */
export interface DuplicateChecker {
  checkDuplicate(sessionId: string, claimText: string, atMediaTs: MediaTs): DuplicateMatch;
  record(sessionId: string, eventId: string, claimText: string, atMediaTs: MediaTs): void;
}

export interface VerdictTrackDeps {
  bus: SessionBus;
  fastPass: FastPass;
  retriever: Retriever;
  panel: VerificationPanel;
  dedup: DuplicateChecker;
  onDefect?: VerdictDefectSink;
  /** Session date, for the source publication cutoff. */
  eventDate?: string;
  /**
   * Matches the claim against professional fact-checks that already exist. Runs in
   * PARALLEL with retrieval, never in front of it (it has its own latency ceiling and
   * never throws). A match is extra evidence for the panel and a "previously
   * fact-checked" line on the card; it never sets or bypasses the verdict. Omitted: no
   * lookup, the track behaves as it did before the module existed.
   */
  knownClaims?: KnownClaimMatcher;
  /**
   * The session roster. Gives the window assembler each speaker's ROLE, so a moderator
   * listed under a personal name is recognised (the "Moderator" label is only the
   * fallback for off-roster voices), and gives the known-claim lookup the speaker's name.
   */
  roster?: readonly RosterEntry[];
  /**
   * Hard per-claim deadline on retrieval, in ms. A claim whose retrieval has not returned
   * by then is dropped as `no_evidence` (with a `retrieval_error` defect) instead of
   * sitting in flight; a late result is discarded. Each claim has its own deadline and its
   * own retrieval, so one slow claim never holds up another. Default 8000 — an initial
   * value: the retrieval budget is 6 s (PRD §7) and the retrievers enforce that themselves,
   * so this is the backstop for one that does not. Tuning it is an acceptance criterion.
   */
  retrievalDeadlineMs?: number;
  /**
   * Marks retrieved sources that are not independent of the claimant or that have a stake in
   * the race (independence.ts). Omitted: no marking, the track behaves as it did before the
   * screen existed.
   */
  sourceScreen?: SourceScreen;
  /**
   * The source policy, for the one stream of sources the retrievers do not touch: existing
   * professional fact-checks (`knownClaims`). With an allowlist in force a fact-check from a
   * publisher that is not on it is dropped, like any other off-list source, and the tier of
   * one that is travels with it. Omitted: fact-checks are filtered as they were (by the
   * matcher's own blocklist check).
   */
  sourcePolicy?: SourceBlocklist;
  /**
   * The owner's evidence bar (evidence-bar.ts): a verdict airs only with two independent quoted
   * sources or one strong one. Omitted: the bar built from docs/source-allowlist.json, which it
   * reads for tiers in either source-policy mode. Injectable for tests.
   */
  evidenceBar?: EvidenceBar;
  /**
   * Longest a finalized line waits for a full window before it is evaluated anyway (ms).
   * Default WINDOW_MAX_WAIT_MS; 0 turns the timer off (windows close on count or speaker
   * change only). See window.ts for the measurement behind it.
   */
  windowMaxWaitMs?: number;
  /** Injectable for tests. */
  windowTimers?: WindowTimers;
}

export const DEFAULT_RETRIEVAL_DEADLINE_MS = 8_000;

/**
 * How many utterances that carry doubtful transcript spans are remembered. A claim is
 * checked within seconds of its window, and a window holds WINDOW_KEEP (15) lines, so this
 * is generous; it exists so a six-hour session cannot grow the map without limit. Only
 * utterances WITH a doubtful span are stored, so it is also far fewer than every utterance.
 */
export const DOUBT_MEMORY = 200;

/**
 * Attaches each receipt's verified quote to its source and puts the sources that carry
 * one first, so sources[0] is the best receipt. The rest keep the retriever's relevance
 * order.
 *
 * "Best" is, first, the kind of source (source-type.ts): the allowlist tier when there is one,
 * otherwise a criterion-based type (an official or primary record, then a wire service or
 * professional fact-check, then established news reporting, then everything else, with
 * encyclopedias and aggregators last), and within a kind the order the lenses gave (sourcing
 * lens first). The sort is stable and only reorders; it never drops a receipt.
 *
 * A receipt a lens took from the source's TITLE is marked `quote_is_title` so a card can show it
 * as a headline.
 */
export function withReceipts(sources: readonly SourceRef[], receipts: readonly LensReceipt[]): SourceRef[] {
  const quoted: SourceRef[] = [];
  const used = new Set<number>();
  for (const r of receipts) {
    const source = sources[r.source_index];
    if (!source || used.has(r.source_index)) continue;
    used.add(r.source_index);
    quoted.push({ ...source, quote: r.quote, ...(r.from_title === true ? { quote_is_title: true as const } : {}) });
  }
  quoted.sort((a, b) => sourceRank(a) - sourceRank(b));
  return [...quoted, ...sources.filter((_, i) => !used.has(i))];
}

export interface VerdictTrackStats {
  windows: number;
  candidates: number;
  duplicates: number;
  dropped: number;
  emitted: number;
  /** Claims dropped because their key number or name sits in a doubtful transcript span. */
  doubtful: number;
  /**
   * Allowlist mode: retrieved results thrown away only for being off the list, summed over
   * claims. What the list is costing. Always 0 in blocklist mode.
   */
  off_list_discarded: number;
  /** Allowlist mode: claims that ended unrated (`off_allowlist`) because the list left nothing. */
  off_allowlist_unrated: number;
  /** Claims whose FALSE or MISLEADING was withheld because it rested only on a rounded or understated figure. */
  figure_backstop: number;
  /** Claims the panel rated that did not clear the evidence bar (`thin_evidence`). */
  thin_evidence: number;
}

export class VerdictTrack {
  readonly #bus: SessionBus;
  readonly #fastPass: FastPass;
  readonly #retriever: Retriever;
  readonly #panel: VerificationPanel;
  readonly #dedup: DuplicateChecker;
  readonly #onDefect: VerdictDefectSink;
  readonly #eventDate: string | undefined;
  readonly #knownClaims: KnownClaimMatcher | undefined;
  readonly #speakerNames: ReadonlyMap<string, string>;
  readonly #assembler: ClaimWindowAssembler;
  readonly #retrievalDeadlineMs: number;
  readonly #sourceScreen: SourceScreen | undefined;
  readonly #sourcePolicy: SourceBlocklist | undefined;
  readonly #evidenceBar: EvidenceBar;

  /** Utterances that carry a doubtful span, by event id, oldest first. Bounded: DOUBT_MEMORY. */
  readonly #doubtful = new Map<string, DoubtfulUtterance>();

  /** Last non-suppressed utterance pushed, and the last one a window ended on. They
   *  differ exactly when utterances are sitting in the assembler unevaluated. */
  #lastPushedId: string | null = null;
  #lastWindowEndId: string | null = null;

  readonly #stats: VerdictTrackStats = {
    windows: 0,
    candidates: 0,
    duplicates: 0,
    dropped: 0,
    emitted: 0,
    doubtful: 0,
    off_list_discarded: 0,
    off_allowlist_unrated: 0,
    figure_backstop: 0,
    thin_evidence: 0,
  };

  /** In-flight window evaluations, so a caller can await quiescence in tests. */
  readonly #inFlight = new Set<Promise<void>>();
  #unsubscribe: (() => void) | null = null;

  constructor(deps: VerdictTrackDeps) {
    this.#bus = deps.bus;
    this.#fastPass = deps.fastPass;
    this.#retriever = deps.retriever;
    this.#panel = deps.panel;
    this.#dedup = deps.dedup;
    this.#onDefect = deps.onDefect ?? (() => {});
    this.#eventDate = deps.eventDate;
    this.#knownClaims = deps.knownClaims;
    this.#retrievalDeadlineMs = deps.retrievalDeadlineMs ?? DEFAULT_RETRIEVAL_DEADLINE_MS;
    this.#sourceScreen = deps.sourceScreen;
    this.#sourcePolicy = deps.sourcePolicy;
    this.#evidenceBar = deps.evidenceBar ?? new EvidenceBar(loadSourceAllowlist());
    this.#speakerNames = new Map((deps.roster ?? []).map((r) => [r.id, r.full_name ?? r.name] as const));
    this.#assembler = new ClaimWindowAssembler({
      maxWaitMs: deps.windowMaxWaitMs ?? WINDOW_MAX_WAIT_MS,
      ...(deps.windowTimers !== undefined ? { timers: deps.windowTimers } : {}),
      onWindow: (w) => {
        this.#lastWindowEndId = w.utterances[w.utterances.length - 1]?.event_id ?? null;
        this.#schedule(w);
      },
      ...(deps.roster !== undefined
        ? { moderatorIds: deps.roster.filter((r) => r.role === 'moderator').map((r) => r.id) }
        : {}),
    });
  }

  get stats(): Readonly<VerdictTrackStats> {
    return this.#stats;
  }

  /**
   * §3.1 rules 1-2: consume `utterance` from the bus. Utterances with
   * `suppressed: true` are skipped entirely — the window assembler drops them, so
   * a claim is never built on mis-transcribed numbers.
   */
  start(): void {
    if (this.#unsubscribe) return;
    this.#unsubscribe = this.#bus.on('utterance', (event: Envelope<'utterance'>) => {
      const utterance = fromUtteranceEvent(event);
      this.#assembler.push(utterance);
      if (!utterance.suppressed) {
        this.#lastPushedId = utterance.event_id;
        this.#rememberDoubt(event);
      }
    });
  }

  /** Keeps an utterance's text and spans only if it has a doubtful span a claim could rest on. */
  #rememberDoubt(event: Envelope<'utterance'>): void {
    const u: DoubtfulUtterance = {
      text: event.payload.text,
      low_confidence_spans: event.payload.low_confidence_spans,
    };
    if (doubtfulSpans(u).length === 0) return;
    this.#doubtful.set(event.id, u);
    if (this.#doubtful.size > DOUBT_MEMORY) {
      const oldest = this.#doubtful.keys().next().value;
      if (oldest !== undefined) this.#doubtful.delete(oldest);
    }
  }

  /**
   * Stops listening and evaluates the tail. Windows fire every WINDOW_SIZE utterances
   * or on a speaker change, so when a session ends the last 1-3 utterances are
   * buffered but were never in a window, and without this their claims are never
   * checked. The flush is skipped when the last window already ended on the last
   * utterance (nothing new to evaluate). The evaluation it schedules is in flight
   * when this returns: callers await settle() before closing the bus.
   */
  stop(): void {
    if (this.#unsubscribe === null) return;
    this.#unsubscribe();
    this.#unsubscribe = null;
    this.#assembler.stopTimer();
    if (this.#lastPushedId !== null && this.#lastPushedId !== this.#lastWindowEndId) {
      this.#assembler.flush();
    }
  }

  /** Await every in-flight window. Tests and clean shutdown use this. */
  async settle(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.all([...this.#inFlight]);
    }
  }

  #schedule(window: ClaimWindow): void {
    const task = this.#evaluate(window).catch((err: unknown) => {
      this.#onDefect({
        kind: 'fast_pass_error',
        detail: `window evaluation failed: ${String(err)}`,
      });
    });
    this.#inFlight.add(task);
    void task.finally(() => this.#inFlight.delete(task));
  }

  async #evaluate(window: ClaimWindow): Promise<void> {
    this.#stats.windows++;

    // §5.2 rule 5: resolve dismissive pronouns using roster names before the model
    // sees the text. "coming from someone who…" becomes a name.
    const resolved: ClaimWindow = {
      ...window,
      utterances: window.utterances.map((u) => ({
        ...u,
        text: resolveDismissivePronouns(
          u.text,
          u.speaker_label,
          window.opponent_label ?? null,
        ),
      })),
    };

    this.#bus.emit(
      'pipeline.stage',
      { track: 'verdict', stage: 'detecting', detail: 'fast pass', claim_ref: null },
      window.media_ts_end,
    );

    const candidates = await this.#fastPass.extract(resolved);
    this.#stats.candidates += candidates.length;

    // §6: no claims is normal and frequent. Emit nothing, log nothing.
    if (candidates.length === 0) return;

    // Before dedup, so a claim dropped for doubt does not reserve its slot: it was never
    // evaluated, and an honest repeat of it (heard clearly) should still be checked.
    const trusted = candidates.filter((c) => this.#keepAfterDoubt(c, window.media_ts_end));
    const surviving = trusted.filter((c) => this.#keepAfterDedup(c));
    if (surviving.length === 0) return;

    // §5.2 rules 8-9: retrieval and panel run in parallel per claim.
    await Promise.all(surviving.map((c) => this.#evaluateClaim(c, window.media_ts_end)));
  }

  /**
   * A claim whose key number or name the ASR was unsure of is not checked: a verdict on a
   * mis-heard figure is the worst failure this system has (PRD §3.1 rule 2 — the same
   * reasoning that skips suppressed utterances, applied to the part of an utterance the
   * gate only labelled). It is recorded as unrated, not silently lost.
   */
  #keepAfterDoubt(claim: CandidateClaim, atMediaTs: MediaTs): boolean {
    for (const id of claim.source_utterance_ids) {
      const utterance = this.#doubtful.get(id);
      if (utterance === undefined) continue;
      const span = claimRestsOnDoubt(claim.claim, utterance);
      if (span === null) continue;

      this.#stats.doubtful++;
      this.#onDefect({
        kind: 'doubtful_transcript',
        detail:
          `claim dropped: it rests on "${utterance.text.slice(span.start, span.end)}", a ${span.kind ?? 'doubtful'} span ` +
          `the transcriber was unsure of (confidence ${span.confidence})`,
        claim: claim.claim,
      });
      this.#bus.emit('claim.unrated', unratedPayload(claim, 'doubtful_transcript'), claim.media_ts);
      this.#bus.emit(
        'pipeline.stage',
        { track: 'verdict', stage: 'done', detail: 'dropped: doubtful transcript', claim_ref: null },
        atMediaTs,
      );
      return false;
    }
    return true;
  }

  /** §5.2 rule 7 and §3.7: dedup is a call to the record, not local state. */
  #keepAfterDedup(claim: CandidateClaim): boolean {
    const match = this.#dedup.checkDuplicate(
      this.#bus.sessionId,
      claim.claim,
      claim.media_ts,
    );
    if (match.duplicate) {
      this.#stats.duplicates++;
      this.#bus.emit('claim.unrated', unratedPayload(claim, 'duplicate'), claim.media_ts);
      return false;
    }

    // Claim the slot NOW rather than when the verdict emits.
    //
    // Windows evaluate concurrently (#schedule never awaits), and the rolling
    // WINDOW_KEEP buffer means consecutive windows re-present the same
    // sentences — so the same claim is extracted repeatedly, a few seconds
    // apart. Indexing only at emit left the whole retrieval-plus-panel span
    // unguarded: every one of those windows checked, found nothing recorded
    // yet, and proceeded. Measured against the real models, one claim aired
    // five times, each copy attributed to whichever speaker dominated its
    // window — the same assertion credited to both candidates.
    //
    // Recording here also makes the "we index every claim we evaluated" rule
    // below literally true: a claim the panel drops has still been paid for in
    // tokens, and re-evaluating it 20 seconds later buys the same drop twice.
    //
    // The id is a CLAIM id, not an event id: no verdict event exists yet and
    // there may never be one. It is overwritten with the real event id at emit
    // — same normalized key, so the store's INSERT OR REPLACE replaces the row
    // in place rather than adding a second one.
    this.#dedup.record(this.#bus.sessionId, newId('claim'), claim.claim, claim.media_ts);
    return true;
  }

  /** A claim that will not air for lack of evidence: counted, visible on the research
   *  feed, and recorded as unrated so the log can say what was not checked and why. */
  #drop(claim: CandidateClaim, atMediaTs: MediaTs, detail: string, reason: ClaimUnratedReason = 'no_evidence'): void {
    this.#stats.dropped++;
    this.#bus.emit('claim.unrated', unratedPayload(claim, reason), claim.media_ts);
    this.#bus.emit(
      'pipeline.stage',
      { track: 'verdict', stage: 'done', detail, claim_ref: null },
      atMediaTs,
    );
  }

  /** `same` matches, best first. The matcher never throws; this guards a replacement that does. */
  async #lookUpKnownClaims(claim: CandidateClaim): Promise<KnownClaimMatch[]> {
    if (this.#knownClaims === undefined) return [];
    const speakerName = claim.speaker_roster_id === null ? undefined : this.#speakerNames.get(claim.speaker_roster_id);
    try {
      return await this.#knownClaims.match({
        claim: claim.claim,
        ...(speakerName !== undefined ? { speaker_name: speakerName } : {}),
        ...(this.#eventDate !== undefined ? { event_date: this.#eventDate } : {}),
      });
    } catch (err) {
      this.#onDefect({ kind: 'retrieval_error', detail: `known-claim lookup threw: ${String(err)}`, claim: claim.claim });
      return [];
    }
  }

  async #evaluateClaim(claim: CandidateClaim, atMediaTs: MediaTs): Promise<void> {
    this.#bus.emit(
      'pipeline.stage',
      { track: 'verdict', stage: 'searching', detail: 'retrieving', claim_ref: null },
      atMediaTs,
    );

    // Started first and awaited second so the two run side by side: the lookup has its own
    // 1.5 s ceiling and is never in front of retrieval.
    const knownLookup = this.#lookUpKnownClaims(claim);

    let retrieved: Awaited<ReturnType<Retriever['retrieve']>>;
    try {
      // This claim's own deadline. A retrieval that overruns it is abandoned: its late
      // result is never read, the claim is dropped no_evidence below, and nothing else in
      // flight (other claims, other windows) waits on it.
      retrieved = await withDeadline(this.#retrievalDeadlineMs, `${this.#retriever.name} retrieval`, () =>
        this.#retriever.retrieve(
          this.#eventDate === undefined
            ? { claim: claim.claim }
            : { claim: claim.claim, event_date: this.#eventDate },
        ),
      );
    } catch (err) {
      this.#onDefect({
        kind: 'retrieval_error',
        detail: String(err),
        claim: claim.claim,
      });
      retrieved = { sources: [], empty: true };
    }

    this.#stats.off_list_discarded += retrieved.off_list_discarded ?? 0;

    // Existing fact-checks go AHEAD of the retrieved sources, as evidence the panel
    // weighs like any other. A retrieved result for the same page is dropped in favour of
    // the fact-check's own entry.
    const knownAll = await knownLookup;
    let known = knownAll;
    const policy = this.#sourcePolicy;
    const knownTier = new Map<string, SourceRef['tier']>();
    if (policy !== undefined && policy.allowlistVersion != null) {
      known = knownAll.filter((m) => {
        const a = admitUrl(policy, m.url);
        if (!a.admitted) {
          if (a.reason === 'off_list') this.#stats.off_list_discarded++;
          return false;
        }
        knownTier.set(m.url, a.tier);
        return true;
      });
    }
    const knownSources = known.map((m) => {
      const source = toEvidenceSource(m);
      const tier = knownTier.get(m.url);
      return tier !== undefined ? { ...source, tier } : source;
    });
    const knownUrls = new Set(knownSources.map((s) => s.url));

    // Mark what is not independent of the speaker, or has a stake in the race. Retrieved
    // sources only: an existing professional fact-check is an evaluation by construction, and
    // its excerpt quoting the claim is the thing it is evaluating.
    const screened = this.#sourceScreen?.screen(claim, retrieved.sources);
    const retrievedSources = screened?.sources ?? retrieved.sources;
    const checkedClaim: CandidateClaim = screened?.about_own_statement === true ? { ...claim, about_own_statement: true } : claim;

    const sources = {
      sources: [...knownSources, ...retrievedSources.filter((s) => !knownUrls.has(s.url))],
      empty: retrieved.empty && knownSources.length === 0,
    };

    // CLAUDE.md non-negotiable 4: no unsourced verdicts. This used to run the panel on
    // the fast verdict alone with zero sources and air the result at 0.60 confidence,
    // which is a model's memory with a verdict badge on it. Evidence is text: a source
    // with no snippet cannot back a quote, so "has sources" means "has at least one
    // source with an excerpt". Anything less is dropped here, before the panel is
    // paid for. The claim stays indexed (see #keepAfterDedup), so it is not retried.
    if (!sources.sources.some((s) => s.snippet)) {
      // Nothing usable, and the allowlist is the reason (it threw results away and left none):
      // say so, so the owner can see what the list costs. Without it, a claim the web simply
      // had nothing on stays `no_evidence`.
      if ((retrieved.off_list_discarded ?? 0) > 0 && retrieved.sources.length === 0) {
        this.#stats.off_allowlist_unrated++;
        this.#drop(claim, atMediaTs, `dropped: nothing on the allowlist (${retrieved.off_list_discarded} results off-list)`, 'off_allowlist');
        return;
      }
      this.#drop(claim, atMediaTs, 'dropped: no evidence');
      return;
    }

    // Every source with text is the speaker's own word or a side's: nothing here can be a
    // receipt, so the panel is not paid for, and the fast pass's provisional verdict does not
    // stand in for the evidence that is missing.
    const shortfall = independenceShortfall(sources.sources);
    if (shortfall !== null) {
      this.#drop(
        claim,
        atMediaTs,
        shortfall === 'only_self_reported' ? 'dropped: only self-reported sources' : 'dropped: only sources with a stake in the race',
        shortfall,
      );
      return;
    }

    this.#bus.emit(
      'pipeline.stage',
      { track: 'verdict', stage: 'judging', detail: 'three lenses', claim_ref: null },
      atMediaTs,
    );

    const result = await this.#panel.run(checkedClaim, sources.sources);

    // §5.2 rule 10 and §6: no convergence, UNVERIFIABLE, or two lens errors → drop.
    // UNVERIFIABLE never airs, so it never reaches the bus at all.
    if (result.dropped) {
      this.#stats.dropped++;
      this.#bus.emit(
        'claim.unrated',
        unratedPayload(claim, panelDropReason(result.drop_reason, sources.empty)),
        claim.media_ts,
      );
      this.#bus.emit(
        'pipeline.stage',
        { track: 'verdict', stage: 'done', detail: `dropped: ${result.drop_reason}`, claim_ref: null },
        atMediaTs,
      );
      return;
    }

    // The mechanical gate on the way out: at least one lens must have cited a quote
    // that is verbatim in the snippet of the source it named (panel.ts, verifyLensEvidence).
    // The panel having sources is not enough; the verdict has to rest on text a viewer
    // can read. A verdict nobody could back with a real quote does not air.
    const receipts = result.receipts ?? [];
    if (receipts.length === 0) {
      this.#drop(claim, atMediaTs, 'dropped: no evidence (no verified quote)');
      return;
    }

    // The figure backstop (figures.ts): a FALSE or MISLEADING that rests only on a number that is
    // rounded, or that UNDERSTATES what the speaker credits themselves with, is not a falsehood.
    // It is not rated; it is never turned into a true.
    const backstop = figureBackstop({
      claim: claim.claim,
      verdict: result.verdict,
      explanation: result.explanation,
      quotes: receipts.map((r) => r.quote),
    });
    if (backstop.fire) {
      this.#stats.figure_backstop++;
      this.#drop(claim, atMediaTs, `dropped: number not contradicted (${backstop.detail})`, 'number_not_contradicted');
      return;
    }

    // The evidence bar (evidence-bar.ts), the owner's rule: two independent quoted sources, or one
    // strong one. Counted on the sources as the verdict would carry them.
    const quotedSources = withReceipts(sources.sources, receipts);
    const bar = this.#evidenceBar.check(quotedSources);
    if (!bar.passes) {
      this.#stats.thin_evidence++;
      this.#drop(claim, atMediaTs, `dropped: thin evidence (${bar.detail})`, 'thin_evidence');
      return;
    }

    // A non-dropped result always carries a real outcome. Checking rather than
    // casting means a panel that ever returns 'none' without `dropped` surfaces as a
    // defect here instead of putting the string "none" on air as a panel outcome.
    if (result.outcome === 'none') {
      this.#onDefect({
        kind: 'schema_violation',
        detail: 'panel returned outcome "none" without dropped: true',
        claim: claim.claim,
      });
      this.#stats.dropped++;
      this.#bus.emit('claim.unrated', unratedPayload(claim, 'no_convergence'), claim.media_ts);
      return;
    }

    const priorCheck = known.find((m) => m.speaker_match === 'confirmed');
    const event = this.#bus.emit(
      'verdict',
      {
        claim: claim.claim,
        claim_label: claimLabelFor(claim.claim, claim.claim_label),
        verdict: result.verdict,
        explanation: result.explanation,
        speaker_roster_id: claim.speaker_roster_id,
        source_utterance_ids: claim.source_utterance_ids,
        sources: quotedSources,
        panel: {
          outcome: result.outcome,
          lens_verdicts: result.lens_verdicts as Record<string, typeof result.verdict>,
        },
        confidence: result.confidence,
        confidence_label: result.confidence_label,
        ...(result.unsupported_part !== undefined ? { unsupported_part: result.unsupported_part } : {}),
        // "Previously fact-checked" is a check of THIS speaker's claim, so only a review that names
        // them. One that does not name the claimant stays among the sources, as evidence about the
        // claim, and is never presented as a check of the speaker (the methodology page says so).
        ...(priorCheck !== undefined ? { prior_check: toPriorCheck(priorCheck) } : {}),
      },
      claim.media_ts,
    );

    // §4.5 rule 22 of the record: suppressed claims are indexed too. We index every
    // claim we evaluated, regardless of what the policy engine later does with it —
    // re-evaluating it minutes later would spend tokens for the same outcome.
    //
    // The row already exists — #keepAfterDedup reserved it under a claim id before
    // this evaluation began. This overwrites that reservation with the real event
    // id, so the index points at the verdict a later duplicate is a duplicate OF.
    this.#dedup.record(this.#bus.sessionId, event.id, claim.claim, claim.media_ts);
    this.#stats.emitted++;

    this.#bus.emit(
      'pipeline.stage',
      { track: 'verdict', stage: 'done', detail: result.outcome, claim_ref: event.id },
      atMediaTs,
    );
  }
}
