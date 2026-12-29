// ── Public log — projection ───────────────────────────────────────────────────
//
// A pure function over the event log: an ordered transcript of utterances grouped
// into speaker turns, with the analysis that AIRED attached to the utterance it is
// about. Same contract as record/views.ts `computeRecap`: no I/O, no clock, no
// model calls, no state — rebuild it from the log at any moment and it is correct.
//
// THE CENTRAL RULE (CLAUDE.md, docs/event-vocabulary.md "Notes for analysis" #1):
// a `verdict`, `rhetoric.finding` or `context.bubble` event existing does NOT mean
// it aired. Every item below is built by joining the output event against its
// `decision` events. A verdict with no `aired`/`aired_marked` decision is never
// shown as a rating.
//
// What this view adds over the recap, on purpose:
//   - the transcript itself, not only the claims;
//   - retracted items stay visible, struck through, instead of vanishing;
//   - claims that were checked but not rated appear with the reason.
//
// Non-goals:
//   - No delay logic. Cutting the log to what a delayed viewer may see is reveal.ts,
//     applied to the EVENTS before they reach this function.
//   - No HTML. Strings are data; the pages render them with textContent.
//   - No grading. Grades live in their own store (grades.ts) and never touch the log.
//   - No new judgment. Counts come from the scoreboard projection, not from here.

import {
  isDisplayable,
  type ClaimUnratedReason,
  type DisplayableVerdict,
  type Envelope,
  type EventType,
  type RosterEntry,
  type SessionSourcePolicy,
  type SourceRef,
  type SpeakerAttribution,
} from '../core/envelope.ts';
import { CardNumbering } from '../core/card-number.ts';
import { SpeakerCorrections, claimNamed, type LineSpeaker } from '../core/speaker-replay.ts';
import { claimLabelFor } from '../core/claim-label.ts';
import { highlightRange } from '../core/quote-highlight.ts';
import { cleanReceiptQuote } from '../overlay/face.ts';
import { newIsDuplicate, type LegacyCandidate } from '../record/dedup.ts';
import { CLAIM_DEDUP_MS } from '../record/types.ts';
import { computeScoreboard, tallyHeadline } from '../record/views.ts';
import { claimSpeaker } from '../verdict/attribution.ts';
import {
  LOG_SCHEMA_VERSION,
  type Audience,
  type LogContextItem,
  type LogCorrectionEntry,
  type LogItem,
  type LogProjection,
  type LogRetraction,
  type LogRhetoricItem,
  type LogSource,
  type LogSaidAgain,
  type LogSpan,
  type LogSpeakerRef,
  type LogSpeakerSummary,
  type LogTurn,
  type LogUnratedItem,
  type LogUtterance,
  type LogVerdictItem,
  type UnratedReason,
} from './types.ts';

export interface ComputeLogOptions {
  audience?: Audience;
  /** Recorded on the projection when the events were cut by reveal.ts. */
  revealedTo?: number | null;
}

// ── Small helpers ─────────────────────────────────────────────────────────────

function isType<T extends EventType>(evt: Envelope, t: T): evt is Envelope<T> {
  return evt.type === t;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/**
 * Tolerant source copy: the optional `snippet`/`quote` fields are being added upstream.
 * `claim` is the claim the source is cited for; it is only used to pick the figure to mark in
 * the quote (`quote_highlight`). A source with no claim to compare against gets none.
 */
export function normalizeSource(raw: SourceRef | Record<string, unknown> | null | undefined, claim?: string): LogSource {
  const r = (raw ?? {}) as Record<string, unknown>;
  const verified = str(r['quote']);
  const isTitle = r['quote_is_title'] === true;
  // What the page shows: the verified quote with a provider-cut ending tidied (overlay/face.ts). The
  // record keeps the quote exactly as verified; the highlight is computed on what is shown.
  const quote =
    verified === null
      ? null
      : cleanReceiptQuote(
          verified,
          isTitle ? undefined : (str(r['snippet']) ?? undefined),
          claim ? (highlightRange(claim, verified)?.end ?? 0) : 0,
        );
  const range = claim && quote ? highlightRange(claim, quote) : null;
  return {
    url: typeof r['url'] === 'string' ? r['url'] : '',
    title: str(r['title']),
    publisher: typeof r['publisher'] === 'string' ? r['publisher'] : '',
    published: str(r['published']),
    bias_rating: str(r['bias_rating']),
    snippet: str(r['snippet']),
    quote,
    quote_highlight: range ? { start: range.start, end: range.end } : null,
    ...(verified !== null && isTitle ? { quote_is_title: true as const } : {}),
  };
}

function normalizeSources(raw: readonly (SourceRef | Record<string, unknown>)[] | undefined, claim?: string): LogSource[] {
  return Array.isArray(raw) ? raw.map((s) => normalizeSource(s, claim)) : [];
}

function speakerKey(roster_id: string | null, label: string): string {
  return roster_id ?? `label:${label}`;
}

// ── Folds over the log (mirrors record/views.ts, which keeps its own private) ─

interface DecisionFold {
  /** First `aired`/`aired_marked` decision, by seq. Absent: it never aired. */
  air: Envelope<'decision'> | null;
  /** The decision that stands. */
  last: Envelope<'decision'>;
}

function foldDecisions(sorted: readonly Envelope[]): Map<string, DecisionFold> {
  const map = new Map<string, DecisionFold>();
  for (const evt of sorted) {
    if (!isType(evt, 'decision')) continue;
    const id = evt.payload.target_id;
    const prior = map.get(id);
    const aired = evt.payload.outcome === 'aired' || evt.payload.outcome === 'aired_marked';
    map.set(id, { air: prior?.air ?? (aired ? evt : null), last: evt });
  }
  // A withdrawal flagged `seen_by_audience: false` (docs/event-vocabulary.md `decision`) was
  // cleared by policy but never reached viewers: queued for the delayed video, or due while a
  // slate covered the frame. For every reader of this fold that is "never aired" — the same as
  // an item caught inside the pre-air hold — so the earlier `aired` decision stops counting.
  for (const fold of map.values()) {
    if (fold.air !== null && fold.last.payload.seen_by_audience === false) fold.air = null;
  }
  return map;
}

function lastBy<T extends EventType>(
  sorted: readonly Envelope[],
  type: T,
  key: (e: Envelope<T>) => string,
): Map<string, Envelope<T>> {
  const map = new Map<string, Envelope<T>>();
  for (const evt of sorted) if (isType(evt, type)) map.set(key(evt), evt);
  return map;
}

/** When the item reached the audience: decision stamp plus any pre-air hold. */
function airedAt(fold: DecisionFold): number {
  const d = fold.air!;
  return d.media_ts + (d.payload.held_ms ?? 0) / 1000;
}

function sourcePolicyOf(p: SessionSourcePolicy | undefined): LogProjection['source_policy'] {
  if (!p) return null;
  return { mode: p.mode, allowlist_version: p.allowlist_version ?? null, allowlist_status: p.allowlist_status ?? null };
}

// ── Projection ────────────────────────────────────────────────────────────────

export function computeLog(
  sessionId: string,
  events: readonly Envelope[],
  options: ComputeLogOptions = {},
): LogProjection {
  const audience: Audience = options.audience ?? 'operator';
  const operator = audience === 'operator';
  const sorted = [...events].sort((a, b) => a.seq - b.seq);

  const created = sorted.find((e): e is Envelope<'session.created'> => isType(e, 'session.created'));
  const started = sorted.find((e): e is Envelope<'session.started'> => isType(e, 'session.started'));
  const ended = sorted.find((e): e is Envelope<'session.ended'> => isType(e, 'session.ended'));

  const roster: RosterEntry[] = created?.payload.roster ?? [];
  const rosterById = new Map(roster.map((r) => [r.id, r] as const));

  // ── Speaker resolution (speaker.reassigned replayed as views.ts does) ──────
  //
  // Each reassignment covers its voice's lines from its `from_media_ts` (all of them
  // when absent); the last one covering a line wins. The utterance's own attribution
  // is never mutated; the log keeps both. A line whose name rests on speaking order
  // alone is shown unnamed, as it was on air; an item that aired unnamed and was named
  // later says when, and by what (`speaker.confirmed` or a correction).
  const reassigned = new SpeakerCorrections();
  for (const evt of sorted) {
    const at = { seq: evt.seq, media_ts: evt.media_ts };
    if (isType(evt, 'speaker.reassigned')) reassigned.apply(evt.payload, at);
    else if (isType(evt, 'speaker.confirmed')) reassigned.confirm(evt.payload, at);
  }
  const unnamedRef = (voice?: number): LogSpeakerRef => ({
    key: voice === undefined ? 'unnamed' : `unnamed:${voice}`,
    roster_id: null,
    label: 'Unnamed',
    off_roster: true,
    unnamed: true,
  });

  const refFor = (rosterId: string | null, fallbackLabel: string): LogSpeakerRef => {
    if (rosterId !== null) {
      const entry = rosterById.get(rosterId);
      const label = entry?.name ?? rosterId;
      return { key: speakerKey(rosterId, label), roster_id: rosterId, label, off_roster: false };
    }
    return { key: speakerKey(null, fallbackLabel), roster_id: null, label: fallbackLabel, off_roster: true };
  };

  const lineOf = (u: Envelope<'utterance'>, uptoSeq?: number): LineSpeaker => {
    const a: SpeakerAttribution = u.payload.speaker;
    return reassigned.line(a.diarization_id, u.payload.media_ts_start, a, uptoSeq);
  };

  const resolveUtterance = (u: Envelope<'utterance'>): LogSpeakerRef => {
    const line = lineOf(u);
    if (line.roster_id !== null && !line.named) return unnamedRef(u.payload.speaker.diarization_id);
    return refFor(line.roster_id, u.payload.speaker.label);
  };

  // ── Transcript ──────────────────────────────────────────────────────────────

  const utteranceEvents = sorted
    .filter((e): e is Envelope<'utterance'> => isType(e, 'utterance'))
    .sort((a, b) => a.payload.media_ts_start - b.payload.media_ts_start || a.seq - b.seq);

  const utteranceById = new Map(utteranceEvents.map((u) => [u.id, u] as const));
  const logUtterance = new Map<string, LogUtterance>();
  const speakerOfUtterance = new Map<string, LogSpeakerRef>();

  for (const u of utteranceEvents) {
    logUtterance.set(u.id, {
      id: u.id,
      seq: u.seq,
      text: u.payload.text,
      media_ts_start: u.payload.media_ts_start,
      media_ts_end: u.payload.media_ts_end,
      unreliable: u.payload.suppressed,
      low_confidence_spans: u.payload.low_confidence_spans.map((s) => ({ start: s.start, end: s.end })),
      claim_ids: [],
      items: [],
    });
    speakerOfUtterance.set(u.id, resolveUtterance(u));
  }

  /**
   * Who a claim is credited to: the SAME rule the scoreboard and the overlay card apply
   * (verdict/attribution.ts `claimSpeaker` over the claim's source utterances, each carrying
   * the voice's CURRENT binding). The log used to take the first source alone, so a claim
   * drawn from two voices could be listed under one person here and counted under nobody on
   * the scoreboard. With no traceable source, `fallback` (the emitter's snapshot).
   *
   * `airSeq`: the seq of the decision that aired the item. When the speaker was unnamed then
   * and is named now, the ref carries `named_later`.
   */
  const speakerOfClaim = <F extends LogSpeakerRef | null>(
    ids: readonly string[] | undefined,
    fallback: () => F,
    airSeq?: number,
  ): LogSpeakerRef | F => {
    const sources = (ids ?? [])
      .map((id) => utteranceById.get(id))
      .filter((u): u is Envelope<'utterance'> => u !== undefined);
    if (sources.length === 0) return fallback();
    const finals = sources.map((u) => lineOf(u));
    const finalIds = finals.map((f) => f.roster_id);
    const rosterId = claimSpeaker(finalIds);
    if (rosterId !== null && !claimNamed(rosterId, finals)) return unnamedRef();
    if (rosterId !== null) {
      const ref = refFor(rosterId, rosterId);
      if (airSeq === undefined) return ref;
      const atAir = sources.map((u) => lineOf(u, airSeq));
      const pickedThen = claimSpeaker(atAir.map((f) => f.roster_id));
      if (pickedThen === null || claimNamed(pickedThen, atAir)) return ref;
      const firsts = sources
        .map((u) => reassigned.firstAfter(u.payload.speaker.diarization_id, u.payload.media_ts_start, airSeq))
        .filter((c) => c !== undefined)
        .sort((a, b) => a.seq - b.seq);
      return firsts[0] ? { ...ref, named_later: { at: firsts[0].media_ts, by: firsts[0].basis } } : ref;
    }
    // Unattributed. One off-roster voice keeps its own label; a split between voices names nobody.
    const labels = new Set(sources.map((u) => u.payload.speaker.label));
    const onlyLabel = labels.size === 1 && finalIds.every((id) => id === null) ? [...labels][0] : undefined;
    return refFor(null, onlyLabel ?? 'Unattributed');
  };

  /**
   * Where an item with no usable utterance reference belongs: the last utterance
   * that had started by `ts`, preferring the named speaker. Context bubbles and
   * gish-gallop findings cite no utterance, so this is how they find a place.
   */
  const anchorByTime = (ts: number, preferRosterId: string | null): LogUtterance | null => {
    if (utteranceEvents.length === 0) return null;
    let any: Envelope<'utterance'> | null = null;
    let preferred: Envelope<'utterance'> | null = null;
    for (const u of utteranceEvents) {
      if (u.payload.media_ts_start > ts) break;
      any = u;
      if (preferRosterId !== null && speakerOfUtterance.get(u.id)?.roster_id === preferRosterId) preferred = u;
    }
    const pick = preferred ?? any ?? utteranceEvents[0]!;
    return logUtterance.get(pick.id) ?? null;
  };

  const anchorById = (ids: readonly string[], fallbackTs: number, preferRosterId: string | null): LogUtterance | null => {
    for (const id of ids) {
      const u = logUtterance.get(id);
      if (u) return u;
    }
    return anchorByTime(fallbackTs, preferRosterId);
  };

  // ── Decision joins ──────────────────────────────────────────────────────────

  const decisions = foldDecisions(sorted);

  // The card number is the order verdicts FIRST aired, the rule the overlay composer
  // applies live (core/card-number.ts) — recomputed here from the same decisions, so the
  // number on the log page is the number that was on the card.
  const cardNumbers = new CardNumbering();
  for (const evt of sorted) {
    if (!isType(evt, 'decision') || evt.payload.track !== 'verdict') continue;
    if (evt.payload.outcome === 'aired' || evt.payload.outcome === 'aired_marked') cardNumbers.assign(evt.payload.target_id);
  }
  const corrections = lastBy(sorted, 'verdict.corrected', (e) => e.payload.target_id);
  const vetoes = lastBy(sorted, 'producer.vetoed', (e) => e.payload.target_id);

  const retractionFor = (id: string, fold: DecisionFold): LogRetraction | null => {
    const outcome = fold.last.payload.outcome;
    if (outcome !== 'vetoed' && outcome !== 'killed') return null;
    const aired = fold.air !== null;
    if (outcome === 'vetoed') {
      const v = vetoes.get(id);
      return {
        how: 'veto',
        aired,
        media_ts: v?.payload.vetoed_at_media_ts ?? fold.last.media_ts,
        reason_code: operator ? (v?.payload.reason_code ?? null) : null,
        note: operator ? (v?.payload.note ?? null) : null,
        aired_duration_s: v?.payload.aired_duration_s ?? null,
      };
    }
    return { how: 'kill', aired, media_ts: fold.last.media_ts, reason_code: null, note: null, aired_duration_s: null };
  };

  // ── Items ───────────────────────────────────────────────────────────────────

  const entries: LogCorrectionEntry[] = [];
  const itemsByUtterance = new Map<string, LogItem[]>();
  const place = (u: LogUtterance | null, item: LogItem): void => {
    if (u === null) return;
    const list = itemsByUtterance.get(u.id) ?? [];
    list.push(item);
    itemsByUtterance.set(u.id, list);
  };

  // ── Claims said again ──────────────────────────────────────────────────────
  //
  // The same assertion is often extracted again from an overlapping window and ends as
  // `claim.unrated` with reason `duplicate`. Shown as its own "not rated again" line each
  // time, they buried the entries that mattered (12 of 23 not-rated claims in one run). A
  // repeat is not its own entry: it is counted on the claim it repeats, with the media time of
  // each repeat behind the (?). The original is found the way the live check found it —
  // record/dedup.ts's `newIsDuplicate` over the claims recorded before it, inside the dedup
  // window — because the event carries no link to it. A repeat whose original has no entry
  // here (a verdict that never reached a decision) is dropped without trace.
  const originCandidates: LegacyCandidate[] = [];
  for (const evt of sorted) {
    if (isType(evt, 'verdict')) {
      originCandidates.push({ claim: evt.payload.claim, eventId: evt.id, mediaTs: evt.media_ts });
    } else if ((evt.type as string) === 'claim.unrated' && !isDuplicateUnrated(evt)) {
      const claim = unratedClaimText(evt);
      if (claim !== null) originCandidates.push({ claim, eventId: evt.id, mediaTs: evt.media_ts });
    }
  }
  originCandidates.sort((a, b) => a.mediaTs - b.mediaTs);

  const originOfDuplicate = (evt: Envelope): string | null => {
    const claim = unratedClaimText(evt);
    if (claim === null) return null;
    const earliest = evt.media_ts - CLAIM_DEDUP_MS / 1000;
    const pool = originCandidates.filter((c) => c.eventId !== evt.id && c.mediaTs <= evt.media_ts && c.mediaTs >= earliest);
    const match = newIsDuplicate(pool, claim);
    return match.duplicate && match.matched_event_id !== undefined ? match.matched_event_id : null;
  };

  /** Original event id → media time of each repeat. */
  const repeats = new Map<string, number[]>();
  /** The claim entries a repeat can attach to: rated, retracted or not rated. */
  const claimItems = new Map<string, LogVerdictItem | LogUnratedItem>();

  let ratedCount = 0;
  let retractedCount = 0;
  let unratedCount = 0;
  let rhetoricCount = 0;
  let contextCount = 0;

  for (const evt of sorted) {
    // ── verdicts ──────────────────────────────────────────────────────────────
    if (isType(evt, 'verdict')) {
      const p = evt.payload;
      const fold = decisions.get(evt.id);
      if (!fold) continue; // no decision yet: nothing has been decided, nothing to show

      const speaker = speakerOfClaim(
        p.source_utterance_ids,
        () => refFor(p.speaker_roster_id, p.speaker_roster_id ?? 'Unknown'),
        fold.air?.seq,
      );
      const anchor = anchorById(p.source_utterance_ids, evt.media_ts, p.speaker_roster_id);

      const retraction = retractionFor(evt.id, fold);
      const correction = corrections.get(evt.id);

      if (fold.air === null) {
        // Never aired. The operator keeps the full picture of a veto caught inside
        // the pre-air hold (shown retracted, `aired: false`); everyone else is told
        // only that the claim was checked and not rated, and why.
        if (retraction?.how === 'veto' && operator) {
          const item = buildVerdictItem(evt, fold, retraction, null, speaker, audience, cardNumbers.numberOf(evt.id) ?? null);
          place(anchor, item);
          claimItems.set(item.id, item);
          retractedCount++;
          entries.push(...entriesFor(item, retraction));
        } else {
          const item = unratedFromVerdict(evt, fold, speaker, retraction?.how === 'veto');
          if (item) {
            place(anchor, item);
            claimItems.set(item.id, item);
            unratedCount++;
          }
        }
        continue;
      }
      // UNVERIFIABLE is never a rating, aired or not (CLAUDE.md).
      if (!isDisplayable(p.verdict) && !correction) {
        const item = unratedFromVerdict(evt, fold, speaker, false);
        if (item) {
          place(anchor, item);
          claimItems.set(item.id, item);
          unratedCount++;
        }
        continue;
      }

      const item = buildVerdictItem(evt, fold, retraction, correction ?? null, speaker, audience, cardNumbers.numberOf(evt.id) ?? null);
      place(anchor, item);
      claimItems.set(item.id, item);
      for (const id of p.source_utterance_ids) logUtterance.get(id)?.claim_ids.push(evt.id);
      if (item.status === 'retracted') retractedCount++;
      else ratedCount++;
      entries.push(...entriesFor(item, retraction));
      continue;
    }

    // ── rhetoric ──────────────────────────────────────────────────────────────
    if (isType(evt, 'rhetoric.finding')) {
      const fold = decisions.get(evt.id);
      if (!fold) continue;
      const retraction = retractionFor(evt.id, fold);
      const stands = fold.air !== null && retraction === null;
      // Never aired: nothing public to retract. Operators still see a vetoed one.
      if (!stands && !(retraction && (retraction.aired || (operator && retraction.how === 'veto')))) continue;

      const p = evt.payload;
      let anchor: LogUtterance | null;
      let speaker: LogSpeakerRef;
      let quoted: LogSpan | null = null;
      let referent: LogSpan | null = null;
      let target: LogSpeakerRef | null = null;
      if (p.technique === 'gish_gallop') {
        anchor = anchorByTime(evt.media_ts, p.speaker_roster_id);
        speaker = refFor(p.speaker_roster_id, 'Unknown');
      } else {
        const ids = [p.quoted_span.event_id, ...(p.source_utterance_ids ?? [])];
        anchor = anchorById(ids, evt.media_ts, p.speaker_roster_id);
        const origin = utteranceById.get(ids.find((i) => utteranceById.has(i)) ?? '');
        speaker = origin ? speakerOfClaim([origin.id], () => resolveUtterance(origin), fold.air?.seq) : refFor(p.speaker_roster_id, 'Unknown');
        quoted = { event_id: p.quoted_span.event_id, text: p.quoted_span.text, media_ts: p.quoted_span.media_ts };
        referent = {
          event_id: p.referent_span.event_id,
          text: p.referent_span.text,
          media_ts: p.referent_span.media_ts,
        };
        // The target is whoever spoke the line the finding is measured against, so it follows
        // that voice when it is moved, exactly as `speaker` does. The snapshot stands only for
        // a line no reassignment covers (or a referent line the record does not hold).
        const referentLine = utteranceById.get(p.referent_span.event_id);
        target =
          referentLine !== undefined &&
          (reassigned.resolve(referentLine.payload.speaker.diarization_id, referentLine.payload.media_ts_start) !== undefined ||
            !lineOf(referentLine).named)
            ? speakerOfClaim([referentLine.id], () => resolveUtterance(referentLine), fold.air?.seq)
            : p.target_roster_id !== null
              ? refFor(p.target_roster_id, 'Unknown')
              : null;
      }

      const item: LogRhetoricItem = {
        kind: 'rhetoric',
        id: evt.id,
        aired_at: fold.air ? airedAt(fold) : evt.media_ts,
        technique: p.technique,
        speaker,
        target,
        summary: rhetoricSummary(p),
        status: retraction ? 'retracted' : 'standing',
        provisional: (retraction ? fold.air?.payload.outcome : fold.last.payload.outcome) === 'aired_marked',
        confidence_label: p.confidence_label ?? null,
        quoted_span: quoted,
        referent_span: referent,
        retraction,
      };
      place(anchor, item);
      rhetoricCount++;
      if (retraction) {
        retractedCount++;
        entries.push({
          kind: 'retraction',
          media_ts: retraction.media_ts,
          item_kind: 'rhetoric',
          target_id: evt.id,
          claim: item.summary,
          speaker_label: speaker.label,
          from_verdict: null,
          to_verdict: null,
          by: 'producer',
          aired: retraction.aired,
          explanation: null,
          sources: [],
        });
      }
      continue;
    }

    // ── context bubbles ───────────────────────────────────────────────────────
    if (isType(evt, 'context.bubble')) {
      const fold = decisions.get(evt.id);
      if (!fold) continue;
      const retraction = retractionFor(evt.id, fold);
      const stands = fold.air !== null && retraction === null;
      if (!stands && !(retraction && (retraction.aired || (operator && retraction.how === 'veto')))) continue;

      const p = evt.payload;
      const item: LogContextItem = {
        kind: 'context',
        id: evt.id,
        aired_at: fold.air ? airedAt(fold) : evt.media_ts,
        context_kind: p.kind,
        topic: p.topic,
        headline: p.headline,
        detail: p.detail,
        source: normalizeSource(p.source),
        subject: p.subject_roster_id !== null ? refFor(p.subject_roster_id, 'Unknown') : null,
        status: retraction ? 'retracted' : 'standing',
        provisional: (retraction ? fold.air?.payload.outcome : fold.last.payload.outcome) === 'aired_marked',
        retraction,
      };
      place(anchorByTime(evt.media_ts, p.subject_roster_id), item);
      contextCount++;
      if (retraction) {
        retractedCount++;
        entries.push({
          kind: 'retraction',
          media_ts: retraction.media_ts,
          item_kind: 'context',
          target_id: evt.id,
          claim: p.headline,
          speaker_label: item.subject?.label ?? null,
          from_verdict: null,
          to_verdict: null,
          by: 'producer',
          aired: retraction.aired,
          explanation: null,
          sources: [],
        });
      }
      continue;
    }

    // ── claim.unrated (added by another track; absent from older logs) ─────────
    if ((evt.type as string) === 'claim.unrated') {
      // A duplicate is the same assertion extracted again from an overlapping window. It is
      // not a gap in checking and not its own entry: it is counted on the claim it repeats
      // (below), and shown nowhere else.
      if (isDuplicateUnrated(evt)) {
        const original = originOfDuplicate(evt);
        if (original !== null) {
          const list = repeats.get(original) ?? [];
          list.push(evt.media_ts);
          repeats.set(original, list);
        }
        continue;
      }
      const item = unratedFromEvent(evt, anchorById, speakerOfClaim);
      if (item) {
        place(item.anchor, item.item);
        unratedCount++;
        claimItems.set(item.item.id, item.item);
      }
    }
  }

  for (const [originalId, at] of repeats) {
    const item = claimItems.get(originalId);
    if (item !== undefined) item.said_again = { count: at.length, at: at.sort((a, b) => a - b) };
  }

  // ── Turns ─────────────────────────────────────────────────────────────────────

  const turns: LogTurn[] = [];
  for (const u of utteranceEvents) {
    const lu = logUtterance.get(u.id)!;
    lu.items = (itemsByUtterance.get(u.id) ?? []).sort(
      (a, b) => itemTs(a) - itemTs(b) || kindOrder(a) - kindOrder(b),
    );
    const speaker = speakerOfUtterance.get(u.id)!;
    const current = turns[turns.length - 1];
    if (current && current.speaker.key === speaker.key) {
      current.utterances.push(lu);
      current.media_ts_end = Math.max(current.media_ts_end, lu.media_ts_end);
    } else {
      turns.push({
        id: u.id,
        speaker,
        media_ts_start: lu.media_ts_start,
        media_ts_end: lu.media_ts_end,
        utterances: [lu],
      });
    }
  }

  // ── Summary — straight from the scoreboard projection ─────────────────────────

  const board = computeScoreboard(sessionId, sorted);
  const summary: LogSpeakerSummary[] = board.tallies.map((t) => ({
    key: speakerKey(t.roster_id, t.label),
    roster_id: t.roster_id,
    label: t.label,
    off_roster: t.off_roster,
    role: t.roster_id !== null ? (rosterById.get(t.roster_id)?.role ?? null) : null,
    // The scoreboard's own read of a tally (held up / settled, provisional apart). This used
    // to add up the verdict counts, which counted a split as its final verdict.
    ...(({ held_up, did_not_hold_up, provisional, settled }) => ({ held_up, did_not_hold_up, provisional, settled }))(
      tallyHeadline(t),
    ),
    total: t.total,
    counts: { ...t.counts } as Record<DisplayableVerdict, number>,
  }));

  entries.sort((a, b) => a.media_ts - b.media_ts);

  const startedAt = started?.payload.started_at ?? null;
  return {
    schema: LOG_SCHEMA_VERSION,
    audience,
    session_id: sessionId,
    title: created?.payload.title ?? '',
    started_at: startedAt,
    duration_s: ended?.payload.duration_s ?? null,
    ended: ended !== undefined,
    roster: roster.map((r) => ({ id: r.id, name: r.name, full_name: r.full_name ?? null, role: r.role })),
    blocklist_version: created?.payload.blocklist_version ?? null,
    source_policy: sourcePolicyOf(created?.payload.source_policy),
    through_seq: sorted.length > 0 ? sorted[sorted.length - 1]!.seq : 0,
    revealed_to: options.revealedTo ?? null,
    turns,
    summary,
    corrections: entries,
    counts: {
      utterances: utteranceEvents.length,
      rated: ratedCount,
      retracted: retractedCount,
      unrated: unratedCount,
      rhetoric: rhetoricCount,
      context: contextCount,
    },
  };
}

// ── Ordering of items under one utterance ─────────────────────────────────────

function itemTs(i: LogItem): number {
  return i.kind === 'unrated' ? i.media_ts : i.aired_at;
}

function kindOrder(i: LogItem): number {
  return { verdict: 0, rhetoric: 1, context: 2, unrated: 3 }[i.kind];
}

// ── Verdict item ──────────────────────────────────────────────────────────────

function buildVerdictItem(
  evt: Envelope<'verdict'>,
  fold: DecisionFold,
  retraction: LogRetraction | null,
  correction: Envelope<'verdict.corrected'> | null,
  speaker: LogSpeakerRef,
  audience: Audience,
  cardNumber: number | null,
): LogVerdictItem {
  const p = evt.payload;
  const operator = audience === 'operator';
  const neverAired = retraction !== null && !retraction.aired;

  // Never aired and viewed publicly: the claim is kept (the speaker said it) but
  // nothing the audience was not shown. In practice this branch is operator-only —
  // the public view turns such an item into an `unrated` — kept for safety.
  if (neverAired && !operator) {
    return {
      kind: 'verdict',
      id: evt.id,
      card_number: null,
      aired_at: evt.media_ts,
      claim: p.claim,
      claim_label: claimLabelFor(p.claim, p.claim_label),
      verdict: null,
      original_verdict: null,
      status: 'retracted',
      provisional: false,
      explanation: null,
      confidence_label: null,
      confidence: null,
      panel: null,
      sources: [],
      speaker,
      source_utterance_ids: p.source_utterance_ids,
      correction: null,
      retraction,
      prior_check: null,
    };
  }

  const effective = correction ? correction.payload.to_verdict : p.verdict;
  const correctedToUnverifiable = correction !== null && !isDisplayable(effective);
  const status = retraction || correctedToUnverifiable ? 'retracted' : correction ? 'corrected' : 'standing';

  let finalRetraction = retraction;
  if (finalRetraction === null && correctedToUnverifiable) {
    finalRetraction = {
      how: 'correction',
      aired: true,
      media_ts: correction.media_ts,
      reason_code: null,
      note: null,
      aired_duration_s: null,
    };
  }

  const outcome = fold.air ? fold.air.payload.outcome : fold.last.payload.outcome;
  return {
    kind: 'verdict',
    id: evt.id,
    card_number: cardNumber,
    aired_at: fold.air ? airedAt(fold) : evt.media_ts,
    claim: p.claim,
    claim_label: claimLabelFor(p.claim, p.claim_label),
    verdict: isDisplayable(effective) ? effective : null,
    original_verdict: correction ? correction.payload.from_verdict : null,
    status,
    provisional: outcome === 'aired_marked',
    explanation: p.explanation,
    confidence_label: p.confidence_label,
    confidence: operator ? p.confidence : null,
    panel: { outcome: p.panel.outcome, lens_verdicts: { ...p.panel.lens_verdicts } },
    sources: normalizeSources(p.sources, p.claim),
    speaker,
    source_utterance_ids: [...p.source_utterance_ids],
    correction: correction
      ? {
          from_verdict: correction.payload.from_verdict,
          to_verdict: correction.payload.to_verdict,
          explanation: correction.payload.explanation,
          sources: normalizeSources(correction.payload.sources, p.claim),
          corrected_by: correction.payload.corrected_by,
          media_ts: correction.media_ts,
        }
      : null,
    retraction: finalRetraction,
    prior_check: p.prior_check ? { ...p.prior_check } : null,
  };
}

function entriesFor(item: LogVerdictItem, retraction: LogRetraction | null): LogCorrectionEntry[] {
  const out: LogCorrectionEntry[] = [];
  if (item.correction) {
    out.push({
      kind: 'correction',
      media_ts: item.correction.media_ts,
      item_kind: 'verdict',
      target_id: item.id,
      claim: item.claim,
      speaker_label: item.speaker.label,
      from_verdict: item.correction.from_verdict,
      to_verdict: item.correction.to_verdict,
      by: item.correction.corrected_by,
      aired: true,
      explanation: item.correction.explanation,
      sources: item.correction.sources,
    });
  }
  if (retraction) {
    out.push({
      kind: 'retraction',
      media_ts: retraction.media_ts,
      item_kind: 'verdict',
      target_id: item.id,
      claim: item.claim,
      speaker_label: item.speaker.label,
      from_verdict: retraction.aired ? (item.original_verdict ?? item.verdict) : null,
      to_verdict: null,
      by: 'producer',
      aired: retraction.aired,
      explanation: null,
      sources: [],
    });
  }
  return out;
}

// ── Unrated ───────────────────────────────────────────────────────────────────

export const UNRATED_TEXT: Record<UnratedReason, string> = {
  unverifiable: 'Checked, but the available sources were not enough to rate it.',
  low_confidence: 'Checked, but the result was not confident enough to publish a rating.',
  rating_off: 'Not rated: ratings were switched off when this claim was checked.',
  other: 'Not rated.',
};

export const WITHDRAWN_BEFORE_AIR_TEXT = 'A rating was prepared but withdrawn before it was published.';

function unratedFromVerdict(
  evt: Envelope<'verdict'>,
  fold: DecisionFold,
  speaker: LogSpeakerRef,
  withdrawnBeforeAir: boolean,
): LogUnratedItem | null {
  const outcome = fold.last.payload.outcome;
  let code: UnratedReason;
  let reason: string;
  if (withdrawnBeforeAir) {
    code = 'other';
    reason = WITHDRAWN_BEFORE_AIR_TEXT;
  } else if (!isDisplayable(evt.payload.verdict)) {
    code = 'unverifiable';
    reason = UNRATED_TEXT.unverifiable;
  } else if (outcome === 'suppressed') {
    code = 'low_confidence';
    reason = UNRATED_TEXT.low_confidence;
  } else if (outcome === 'killed') {
    code = 'rating_off';
    reason = UNRATED_TEXT.rating_off;
  } else {
    return null;
  }
  return { kind: 'unrated', id: evt.id, media_ts: evt.media_ts, claim: evt.payload.claim, reason_code: code, reason, speaker };
}

/** A `claim.unrated` whose reason is `duplicate`. Read defensively, like the rest of unrated handling. */
function isDuplicateUnrated(evt: Envelope): boolean {
  const p = (evt.payload ?? {}) as Record<string, unknown>;
  return str(p['reason']) === 'duplicate' || str(p['reason_code']) === 'duplicate';
}

function unratedClaimText(evt: Envelope): string | null {
  const p = (evt.payload ?? {}) as Record<string, unknown>;
  return str(p['claim']) ?? str(p['claim_text']) ?? str(p['text']);
}

/** What each `claim.unrated` reason (docs/event-vocabulary.md) says to a reader. */
export const CLAIM_UNRATED_TEXT: Record<ClaimUnratedReason, string> = {
  duplicate: 'Not rated again: the same claim was already checked earlier in this session.',
  no_evidence: 'Checked, but no usable source was found to rate it against.',
  unverifiable: UNRATED_TEXT.unverifiable,
  no_convergence: 'Checked, but the independent checks did not agree on a rating.',
  lens_errors: 'Not rated: the check could not be completed.',
  doubtful_transcript: 'Not rated: a key number or name was too uncertain in the transcript.',
  only_self_reported: 'Not rated: the only sources found just repeat what the speaker said.',
  off_allowlist: 'Not rated: nothing found came from an approved source.',
  only_interested: 'Not rated: the only sources found come from a side with a stake in the race.',
  number_not_contradicted:
    'Not rated: the sources give a slightly different or larger figure, which does not show the claim is wrong.',
  thin_evidence:
    'Not rated: too few independent sources backed the rating (it needs two, or one official record, wire service or certified fact-checker).',
};

/**
 * Reads `claim.unrated` defensively — stored logs outlive the code that wrote
 * them — accepting the pinned field names and a few plausible older ones. An
 * event with no claim text is skipped rather than rendered as an empty row.
 */
function unratedFromEvent(
  evt: Envelope,
  anchorById: (ids: readonly string[], ts: number, prefer: string | null) => LogUtterance | null,
  speakerOfClaim: (ids: readonly string[], fallback: () => null) => LogSpeakerRef | null,
): { item: LogUnratedItem; anchor: LogUtterance | null } | null {
  const p = (evt.payload ?? {}) as Record<string, unknown>;
  const claim = str(p['claim']) ?? str(p['claim_text']) ?? str(p['text']);
  if (claim === null) return null;
  const ids: string[] = [];
  for (const k of ['source_utterance_ids', 'utterance_ids', 'utterance_id']) {
    const v = p[k];
    if (typeof v === 'string') ids.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') ids.push(x);
  }
  const rawReason = str(p['reason']) ?? str(p['reason_text']) ?? str(p['detail']) ?? str(p['reason_code']);
  const reason = rawReason === null ? UNRATED_TEXT.other : ((CLAIM_UNRATED_TEXT as Record<string, string>)[rawReason] ?? rawReason);
  const anchor = anchorById(ids, evt.media_ts, str(p['speaker_roster_id']));
  const speaker = speakerOfClaim(ids, () => null);
  return {
    anchor,
    item: {
      kind: 'unrated',
      id: evt.id,
      media_ts: evt.media_ts,
      claim,
      reason_code: rawReason === 'unverifiable' ? 'unverifiable' : 'other',
      reason,
      speaker,
    },
  };
}

function rhetoricSummary(p: Envelope<'rhetoric.finding'>['payload']): string {
  if (p.technique === 'gish_gallop') {
    const pct = Math.round(p.unsupported_ratio * 100);
    return `Gish gallop: ${p.claims_per_minute.toFixed(1)} claims a minute, ${pct}% unsupported, over ${p.window_s} seconds.`;
  }
  return p.summary;
}
