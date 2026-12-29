// ── Session record — derived views (recap + scoreboard) ───────────────────────
//
// prds/session-record.md §3.3, §4.4, §4.6. Two of the record's three derived
// views: `scoreboard` (read by the broadcast overlay) and `recap` (read once,
// after the event, by the post-event recap). The third view — the dedup index —
// belongs to dedup.ts, owned by another agent; nothing here depends on it.
//
// Non-goals of this file:
//   - No judgment, no model calls. Every value here is read straight off the
//     event log — the record stores what happened, it never decides anything
//     (PRD §2, §7).
//   - No rendering. This module exposes the projection; turning it into HTML,
//     an overlay frame, or a document belongs to the features that read it
//     (broadcast-overlay, post-event recap).
//   - No log storage. This file does not append, persist, or own the log —
//     it only ever reads an `EventLogStore` (or a plain event array) and
//     derives a view. See log-store.ts / ingest.ts (owned separately).
//   - No dedup index. See dedup.ts (owned separately).
//
// THE CENTRAL RULE (docs/event-vocabulary.md, "Notes for analysis" #1): the
// presence of a `verdict` (or `rhetoric.finding`, or `context.bubble`) event
// does NOT mean it aired. Both views below are built by joining analysis
// output events against `decision` events with outcome `aired` or
// `aired_marked` — never from the track-output events alone.

import { claimSpeaker, isModeratorLabel } from '../verdict/attribution.ts';
import { SpeakerCorrections, claimNamed } from '../core/speaker-replay.ts';
import {
  isDisplayable,
  DISPLAYABLE_VERDICTS,
  type DisplayableVerdict,
  type Envelope,
  type EventType,
  type RhetoricFindingPayload,
  type RosterEntry,
  type SpeakerReassignedPayload,
  type UtterancePayload,
  type Verdict,
  type VerdictPayload,
} from '../core/envelope.ts';
import type {
  EventLogStore,
  RecapCorrection,
  RecapProjection,
  RecapRhetoricFinding,
  RecapSpeakerSection,
  RecapUnrated,
  RecapVerdict,
  ScoreboardState,
  ScoreboardTally,
} from './types.ts';

// ── Small shared helpers ────────────────────────────────────────────────────

/** Generic discriminated-union narrower for `Envelope` — the default `Envelope`
 *  type (no type argument) has `type: EventType` and a fanned-out `payload`
 *  union, so `evt.type === 'verdict'` alone does not narrow `evt.payload`
 *  under this project's strict TS settings. This gives real narrowing. */
function isType<T extends EventType>(evt: Envelope, t: T): evt is Envelope<T> {
  return evt.type === t;
}

function sortBySeq(events: readonly Envelope[]): Envelope[] {
  return [...events].sort((a, b) => a.seq - b.seq);
}

function zeroCounts(): Record<DisplayableVerdict, number> {
  const counts = {} as Record<DisplayableVerdict, number>;
  for (const v of DISPLAYABLE_VERDICTS) counts[v] = 0;
  return counts;
}

function findSessionCreated(sorted: readonly Envelope[]): Envelope<'session.created'> | undefined {
  return sorted.find((e): e is Envelope<'session.created'> => isType(e, 'session.created'));
}

/** Every `speaker.reassigned`, in seq order (rule 16, and event-vocabulary
 *  "Notes for analysis" #3: corrections are appended, never applied in place —
 *  replay them over the original attributions instead). A correction with a
 *  `from_media_ts` covers only the voice's lines from then on. */
function buildReassignmentMap(sorted: readonly Envelope[]): SpeakerCorrections {
  const corrections = new SpeakerCorrections();
  for (const evt of sorted) {
    if (isType(evt, 'speaker.reassigned')) {
      const payload: SpeakerReassignedPayload = evt.payload;
      corrections.apply(payload);
    } else if (isType(evt, 'speaker.confirmed')) {
      corrections.confirm(evt.payload);
    }
  }
  return corrections;
}

/** Last `decision` per `target_id`, in seq order — folds an aired-then-vetoed
 *  (or any outcome-then-outcome) sequence down to the state that actually
 *  stands (§4.4 rule 15, PRD's ordering-subtlety note). */
function buildFinalDecisions(sorted: readonly Envelope[]): Map<string, Envelope<'decision'>> {
  const map = new Map<string, Envelope<'decision'>>();
  for (const evt of sorted) {
    if (isType(evt, 'decision')) {
      map.set(evt.payload.target_id, evt);
    }
  }
  return map;
}

/** Last `verdict.corrected` per `target_id`, in seq order — a verdict may be
 *  corrected more than once; docs/event-vocabulary.md `verdict.corrected`
 *  says the scoreboard and recap "follow the corrected value, on the same
 *  principle as veto" (§4.4 rule 15), so only the final correction stands.
 *  This is independent of `buildFinalDecisions`: a correction changes *which*
 *  verdict value is tallied, a decision changes *whether* anything is
 *  tallied at all. Both fold to "last by seq" on their own key, so whichever
 *  interleaving the two streams arrive in, the pair of independent folds
 *  lands on the same final state (corrected-then-vetoed still nets to
 *  vetoed; vetoed-then-corrected still nets to whatever the last decision
 *  says, and a correction on a never-aired item simply has nothing to
 *  attach to). */
function buildFinalCorrections(sorted: readonly Envelope[]): Map<string, Envelope<'verdict.corrected'>> {
  const map = new Map<string, Envelope<'verdict.corrected'>>();
  for (const evt of sorted) {
    if (isType(evt, 'verdict.corrected')) {
      map.set(evt.payload.target_id, evt);
    }
  }
  return map;
}

function buildUtteranceIndex(sorted: readonly Envelope[]): Map<string, Envelope<'utterance'>> {
  const map = new Map<string, Envelope<'utterance'>>();
  for (const evt of sorted) {
    if (isType(evt, 'utterance')) map.set(evt.id, evt);
  }
  return map;
}

interface ResolvedSpeaker {
  roster_id: string | null;
  label: string;
  off_roster: boolean;
  /**
   * The claim's speaker is known only by speaking order (no name cue, no producer): it aired
   * with no name, and no tally is credited with it until it is named.
   */
  unnamed?: true;
}

/** What a verdict or `claim.unrated` event says about where its claim came from. */
interface ClaimSources {
  source_utterance_ids: readonly string[];
  /** The speaker snapshot at emission — used only when no source utterance can be found. */
  speaker_roster_id: string | null;
}

const UNATTRIBUTED_LABEL = 'Unattributed';
const UNNAMED_LABEL = 'Unnamed';

/**
 * Who a claim is attributed to: the SAME rule the fast pass applied when it
 * emitted the claim (verdict/attribution.ts `claimSpeaker`), over the claim's
 * source utterances, with `speaker.reassigned` corrections replayed over each
 * utterance's original binding (rule 16, acceptance 6).
 *
 * This used to read only `source_utterance_ids[0]`, while the fast pass named
 * the window's dominant speaker — so a card and the tally could name different
 * people for one claim, and with omitted indices `[0]` was simply the oldest
 * line in a 15-line window. Both now go through one function.
 *
 * The event payload's own `speaker_roster_id` is a snapshot of what was true
 * when it was emitted — never mutated, because the log keeps the original
 * attribution. It is consulted only when none of the source utterances is in
 * this event set (a dangling reference; no replay is possible without a
 * diarization id). A claim with no sources and a null snapshot is unattributed.
 */
function resolveSpeaker(
  claim: ClaimSources,
  utteranceById: ReadonlyMap<string, Envelope<'utterance'>>,
  finalRosterByDiarization: SpeakerCorrections,
  rosterById: ReadonlyMap<string, RosterEntry>,
): ResolvedSpeaker {
  // `?? []`: a stored payload from an older or malformed event must not take the
  // whole scoreboard down with it.
  const lines = (claim.source_utterance_ids ?? [])
    .map((id) => utteranceById.get(id))
    .filter((e): e is Envelope<'utterance'> => e !== undefined);
  const sources = lines.map((e): UtterancePayload['speaker'] => e.payload.speaker);

  if (sources.length === 0) {
    const snapshot = claim.speaker_roster_id;
    if (snapshot === null) return { roster_id: null, label: UNATTRIBUTED_LABEL, off_roster: true };
    return { roster_id: snapshot, label: rosterById.get(snapshot)?.name ?? snapshot, off_roster: false };
  }

  const finals = lines.map((e) =>
    finalRosterByDiarization.line(e.payload.speaker.diarization_id, e.payload.media_ts_start, e.payload.speaker),
  );
  const finalIds = finals.map((f) => f.roster_id);
  const rosterId = claimSpeaker(finalIds);

  if (rosterId !== null && !claimNamed(rosterId, finals)) {
    return { roster_id: null, label: UNNAMED_LABEL, off_roster: true, unnamed: true };
  }
  if (rosterId !== null) {
    return { roster_id: rosterId, label: rosterById.get(rosterId)?.name ?? rosterId, off_roster: false };
  }
  // Unattributed. If every source was one off-roster voice, keep its own label
  // ("Unknown", "Moderator") so it stays visible as that voice; if the sources
  // split between voices, nobody is named.
  const labels = new Set(sources.map((a) => a.label));
  const onlyLabel = labels.size === 1 && finalIds.every((id) => id === null) ? [...labels][0] : undefined;
  return { roster_id: null, label: onlyLabel ?? UNATTRIBUTED_LABEL, off_roster: true };
}

function keyFor(speaker: ResolvedSpeaker): string {
  return speaker.roster_id ?? `label:${speaker.label}`;
}

/** A moderator asks the questions; they are not being scored. On the roster by
 *  `role`; off the roster by the label the binder gives an unbound moderator. */
function isModerator(speaker: ResolvedSpeaker, rosterById: ReadonlyMap<string, RosterEntry>): boolean {
  if (speaker.roster_id !== null) return rosterById.get(speaker.roster_id)?.role === 'moderator';
  return isModeratorLabel(speaker.label);
}

/**
 * Settled or provisional. A claim is provisional when it aired in the
 * uncertainty band (`aired_marked`) or the panel split — the two ways the
 * overlay already tells viewers "not sure". A correction (system or producer)
 * restates the claim affirmatively and airs its own card, so it settles it.
 */
function isProvisional(outcome: string, panelOutcome: string, corrected: boolean): boolean {
  if (corrected) return false;
  return outcome === 'aired_marked' || panelOutcome === 'split';
}

function newTally(speaker: ResolvedSpeaker): ScoreboardTally {
  return {
    roster_id: speaker.roster_id,
    label: speaker.label,
    off_roster: speaker.off_roster,
    counts: zeroCounts(),
    total: 0,
    checked: 0,
    held_up: 0,
    did_not_hold_up: 0,
    provisional: 0,
    unrated: 0,
    marks: [],
    corrections: 0,
    retractions: 0,
  };
}

/**
 * THE tally rule, as numbers: how many of a speaker's checked claims held up, out of how
 * many are settled, with the provisional ones kept apart and in neither bucket. The overlay
 * scoreboard and the log's per-speaker summary both read a tally through this, so they
 * cannot disagree (views.test.ts and composer-face.test.ts fail if either stops).
 *
 * "N of M held up" is `held_up` of `settled`. A claim that aired in the uncertainty band, or
 * with a split panel, is `provisional`: counted in `checked`, never in `held_up` or
 * `settled`, whatever its verdict. Before this the log counted it by its final verdict and
 * showed 4 of 5 for a speaker six of whose eight claims were split.
 */
export interface TallyHeadline {
  /** Aired, rated claims still standing: `settled + provisional`. */
  checked: number;
  /** Settled claims rated TRUE or SUBSTANTIALLY TRUE. */
  held_up: number;
  /** Settled claims rated FALSE or MISLEADING. */
  did_not_hold_up: number;
  /** Aired but not settled. In neither bucket above. */
  provisional: number;
  /** `held_up + did_not_hold_up`: the denominator of "N of M held up". */
  settled: number;
}

export function tallyHeadline(
  t: Pick<ScoreboardTally, 'checked' | 'held_up' | 'did_not_hold_up' | 'provisional'>,
): TallyHeadline {
  return {
    checked: t.checked,
    held_up: t.held_up,
    did_not_hold_up: t.did_not_hold_up,
    provisional: t.provisional,
    settled: t.held_up + t.did_not_hold_up,
  };
}

// ── Scoreboard (§4.4, acceptance 7) ─────────────────────────────────────────

/**
 * Builds the scoreboard from a session's full event list.
 *
 * - Rule 12: tallies verdicts whose *final* decision outcome is `aired` or
 *   `aired_marked`, grouped by `roster_id`.
 * - Rule 13: `UNVERIFIABLE` is skipped defensively — the `counts` record has
 *   no key for it, so a stray one can never be written into a tally.
 * - Rule 14: off-roster speakers (`speaker_roster_id: null`) accumulate under
 *   their diarization label ("Moderator", "Unknown") in tallies with
 *   `off_roster: true`, kept separate from roster entries.
 * - Rule 15 / acceptance 7: a veto decrements the tally. This is implemented
 *   by folding every `decision` event down to the *last* one recorded per
 *   `target_id` (in `seq` order) before counting anything — an
 *   aired-then-vetoed verdict is therefore never counted in the first place,
 *   which has the same net effect as an increment followed by a decrement,
 *   without needing to track partial state.
 * - `verdict.corrected` (docs/event-vocabulary.md): "the scoreboard and
 *   recap follow the corrected value, on the same principle as veto — the
 *   tally reflects what stands, not what briefly appeared." Implemented the
 *   same way as the veto rule above: fold `verdict.corrected` down to the
 *   last one per `target_id`, then tally the corrected value instead of the
 *   original wherever one exists. A correction only ever reaches this point
 *   for a verdict whose *final* decision is `aired`/`aired_marked` — the
 *   decision fold above already dropped anything suppressed/killed/vetoed,
 *   correction or no. A correction *to* `UNVERIFIABLE` is excluded by the
 *   same `isDisplayable` check that filters an original UNVERIFIABLE, so it
 *   removes the item from the tally rather than creating a bucket for it.
 * - §5: read before anything airs, every roster entry still appears, zeroed.
 *
 * Fairness (MVP): a bare count says nothing without a denominator, so each
 * tally also carries `checked` (aired, rated claims), `held_up`
 * (TRUE + SUBSTANTIALLY TRUE) and `did_not_hold_up` (FALSE + MISLEADING)
 * over SETTLED claims, and `provisional` — aired-in-the-uncertainty-band or
 * split-panel claims — kept apart and in neither bucket. The overlay reads
 * "N of M checked claims held up" off these, and the per-speaker `checked`
 * lets a viewer see whether one speaker was checked far more than the other.
 *
 * Moderators: a roster entry with `role: 'moderator'` (or the off-roster
 * "Moderator" voice) gets no tally. Their claims may still air as cards; they
 * are simply not scored.
 *
 * Attribution is attribution.ts's `claimSpeaker` over the claim's source
 * utterances — the same function the fast pass used for the card.
 */
export function computeScoreboard(sessionId: string, events: readonly Envelope[]): ScoreboardState {
  const sorted = sortBySeq(events);
  const created = findSessionCreated(sorted);
  const roster = created?.payload.roster ?? [];
  const rosterById = new Map(roster.map((r) => [r.id, r] as const));

  const utteranceById = buildUtteranceIndex(sorted);
  const finalRosterByDiarization = buildReassignmentMap(sorted);
  const finalDecisions = buildFinalDecisions(sorted);
  const finalCorrections = buildFinalCorrections(sorted);
  // Vetoes that took down something the audience had already seen (aired_duration_s > 0).
  const airedVetoes = new Set<string>();
  for (const evt of sorted) {
    if (isType(evt, 'producer.vetoed') && evt.payload.aired_duration_s > 0) airedVetoes.add(evt.payload.target_id);
  }

  const tallyByKey = new Map<string, ScoreboardTally>();
  const order: string[] = [];

  // §5: seed one zeroed tally per roster entry, in roster order, up front —
  // so a scoreboard read before anything airs still lists every participant.
  for (const entry of roster) {
    if (entry.role === 'moderator') continue; // never scored
    tallyByKey.set(entry.id, newTally({ roster_id: entry.id, label: entry.name, off_roster: false }));
    order.push(entry.id);
  }

  for (const evt of sorted) {
    if (isType(evt, 'claim.unrated')) {
      // A duplicate is a repeat of something already checked, not a gap.
      if (evt.payload.reason === 'duplicate') continue;
      const who = resolveSpeaker(evt.payload, utteranceById, finalRosterByDiarization, rosterById);
      if (who.unnamed || isModerator(who, rosterById)) continue;
      const t = tallyByKey.get(keyFor(who));
      if (t) t.unrated += 1; // never opens a tally by itself: unrated is context for a speaker who is listed
      continue;
    }
    if (!isType(evt, 'verdict')) continue;
    const payload: VerdictPayload = evt.payload;

    const decision = finalDecisions.get(evt.id);
    if (!decision) continue; // THE CENTRAL RULE — no decision means it never aired
    if (decision.payload.outcome !== 'aired' && decision.payload.outcome !== 'aired_marked') {
      // A retraction: shown, then pulled by the producer. Counted against the speaker it
      // would have been scored under, never as a standing claim.
      if (airedVetoes.has(evt.id)) {
        const who = resolveSpeaker(payload, utteranceById, finalRosterByDiarization, rosterById);
        if (!who.unnamed && !isModerator(who, rosterById)) {
          const t = tallyByKey.get(keyFor(who));
          if (t) t.retractions += 1;
        }
      }
      continue;
    }

    // Corrections follow the same "fold to last, then use it" shape as the
    // decision above — see the note on buildFinalCorrections().
    const correction = finalCorrections.get(evt.id);
    const effectiveVerdict: Verdict = correction ? correction.payload.to_verdict : payload.verdict;
    if (!isDisplayable(effectiveVerdict)) continue; // rule 13 — UNVERIFIABLE never tallies, corrected-to or not

    const speaker = resolveSpeaker(payload, utteranceById, finalRosterByDiarization, rosterById);
    if (isModerator(speaker, rosterById)) continue; // a moderator's claim may air; it is never scored
    // A guessed name is never credited: the claim is tallied once its speaker is named, by a
    // cue or the producer, and the scoreboard moves then.
    if (speaker.unnamed) continue;
    const key = keyFor(speaker);
    let tally = tallyByKey.get(key);
    if (!tally) {
      tally = newTally(speaker);
      tallyByKey.set(key, tally);
      order.push(key);
    }
    tally.counts[effectiveVerdict] += 1;
    tally.total += 1;
    tally.checked += 1;
    const provisional = isProvisional(decision.payload.outcome, payload.panel.outcome, correction !== undefined);
    tally.marks.push({
      event_id: evt.id,
      verdict: effectiveVerdict,
      state: provisional ? 'provisional' : effectiveVerdict === 'TRUE' || effectiveVerdict === 'SUBSTANTIALLY TRUE' ? 'held' : 'miss',
      split: payload.panel.outcome === 'split' && correction === undefined,
    });
    if (correction !== undefined) tally.corrections += 1;
    if (provisional) {
      tally.provisional += 1;
    } else if (effectiveVerdict === 'TRUE' || effectiveVerdict === 'SUBSTANTIALLY TRUE') {
      tally.held_up += 1;
    } else {
      tally.did_not_hold_up += 1; // FALSE or MISLEADING — UNVERIFIABLE was filtered above
    }
  }

  return {
    session_id: sessionId,
    tallies: order.map((k) => tallyByKey.get(k)!),
    rebuilt_at_seq: sorted.length > 0 ? sorted[sorted.length - 1]!.seq : 0,
  };
}

/** Convenience wrapper reading straight off an `EventLogStore` (§3.5). Always
 *  recomputes from the log — a view is a cache, never a source of truth, so
 *  there is no separate mutable state here to go stale (§3.3, acceptance 9). */
export function getScoreboard(store: EventLogStore, sessionId: string): ScoreboardState {
  return computeScoreboard(sessionId, store.getEvents(sessionId));
}

// ── Recap projection (§4.6, acceptance 8) ───────────────────────────────────

function rhetoricSummary(payload: RhetoricFindingPayload): string {
  if (payload.technique === 'gish_gallop') {
    // GishGallopFinding carries no `summary` (envelope.ts) — it's computed from
    // claim rate, not detected by a model — so synthesize one from its fields.
    const pct = Math.round(payload.unsupported_ratio * 100);
    return `Gish gallop: ${payload.claims_per_minute.toFixed(1)} claims/min, ${pct}% unsupported over a ${payload.window_s}s window.`;
  }
  return payload.summary;
}

/**
 * Builds the recap projection from a session's full event list.
 *
 * - Rule 23: metadata, participants, aired verdicts grouped by speaker with
 *   timestamps/sources, aired rhetoric findings, and summary counts.
 * - Rule 24: `suppressed` / `vetoed` / `killed` items are excluded (same
 *   final-decision fold as the scoreboard) but remain in the log untouched.
 * - `verdict.corrected`: unlike veto, a correction does not retract — "an
 *   affirmative restatement [that] airs its own card" (docs/event-vocabulary.md)
 *   — so a corrected verdict still appears in the recap, not excluded like
 *   rule 24's list. `verdict` / `explanation` / `sources` are the corrected
 *   values (same fold as the scoreboard); the prior value and who corrected
 *   it are surfaced via `RecapVerdict.correction` rather than silently
 *   overwritten, per the task's requirement that the correction be visible,
 *   not just applied. A correction to `UNVERIFIABLE` removes the verdict
 *   from the recap entirely, same as the scoreboard.
 * - `claim.unrated`: surfaced as `unrated` — extracted, check-worthy claims
 *   that never produced a verdict, with the reason. Not joined against a
 *   decision (they never reached the policy engine). Empty for older logs.
 * - Rule 25: context bubbles are excluded outright — they are background
 *   facts, not claims about anyone, and are skipped regardless of outcome.
 * - Rule 26: computed on demand — this function does no caching itself.
 * - Every timestamp uses the event's `media_ts`, never `emitted_at`
 *   (CLAUDE.md; docs/event-vocabulary.md "Reading media_ts vs emitted_at").
 * - §5: zero aired verdicts still produces a valid (empty `by_speaker`)
 *   projection, never an error.
 *
 * Speaker attribution for the `by_speaker` grouping replays
 * `speaker.reassigned` exactly as the scoreboard does (acceptance 6: a
 * reassignment moves affected claims in both views).
 */
export function computeRecap(sessionId: string, events: readonly Envelope[]): RecapProjection {
  const sorted = sortBySeq(events);
  const created = findSessionCreated(sorted);
  const started = sorted.find((e): e is Envelope<'session.started'> => isType(e, 'session.started'));
  const ended = sorted.find((e): e is Envelope<'session.ended'> => isType(e, 'session.ended'));

  const roster = created?.payload.roster ?? [];
  const rosterById = new Map(roster.map((r) => [r.id, r] as const));
  const rosterOrder = new Map(roster.map((r, i) => [r.id, i] as const));

  const utteranceById = buildUtteranceIndex(sorted);
  const finalRosterByDiarization = buildReassignmentMap(sorted);
  const finalDecisions = buildFinalDecisions(sorted);
  const finalCorrections = buildFinalCorrections(sorted);

  const sectionsByKey = new Map<string, RecapSpeakerSection>();
  const sectionOrder: string[] = [];
  const rhetoric: RecapRhetoricFinding[] = [];
  const unrated: RecapUnrated[] = [];

  const totals = { aired: 0, aired_marked: 0, suppressed: 0, vetoed: 0, killed: 0 };
  // "Summary counts" (rule 23) — folded final outcome per target, across every
  // track, so a vetoed-after-aired item is counted once, as vetoed.
  for (const decision of finalDecisions.values()) {
    totals[decision.payload.outcome] += 1;
  }

  for (const evt of sorted) {
    if (isType(evt, 'verdict')) {
      const payload: VerdictPayload = evt.payload;

      const decision = finalDecisions.get(evt.id);
      if (!decision) continue; // no decision => never aired => not in the recap
      const outcome = decision.payload.outcome;
      if (outcome !== 'aired' && outcome !== 'aired_marked') continue; // rule 24

      // Corrections follow the same "fold to last, then use it" shape as the
      // scoreboard — see the note on buildFinalCorrections().
      const correction = finalCorrections.get(evt.id);
      const effectiveVerdict: Verdict = correction ? correction.payload.to_verdict : payload.verdict;
      if (!isDisplayable(effectiveVerdict)) continue; // never displayed regardless of outcome, corrected-to or not

      const speaker = resolveSpeaker(payload, utteranceById, finalRosterByDiarization, rosterById);
      const key = keyFor(speaker);
      let section = sectionsByKey.get(key);
      if (!section) {
        section = { roster_id: speaker.roster_id, label: speaker.label, verdicts: [], counts: zeroCounts() };
        sectionsByKey.set(key, section);
        sectionOrder.push(key);
      }
      const correctionInfo: RecapCorrection | null = correction
        ? {
            from_verdict: correction.payload.from_verdict,
            corrected_by: correction.payload.corrected_by,
            operator_id: correction.payload.operator_id ?? null,
            corrected_at_media_ts: correction.payload.corrected_at_media_ts,
          }
        : null;
      const recapVerdict: RecapVerdict = {
        event_id: evt.id,
        claim: payload.claim,
        verdict: effectiveVerdict,
        explanation: correction ? correction.payload.explanation : payload.explanation,
        sources: correction ? correction.payload.sources : payload.sources,
        media_ts: evt.media_ts,
        confidence: payload.confidence,
        confidence_label: payload.confidence_label,
        marked: outcome === 'aired_marked',
        correction: correctionInfo,
      };
      section.verdicts.push(recapVerdict);
      section.counts[effectiveVerdict] += 1;
    } else if (isType(evt, 'claim.unrated')) {
      // "Claim X by speaker Y was not rated because Z." Nothing is joined against
      // a decision: an unrated claim never reached the policy engine at all.
      const who = resolveSpeaker(evt.payload, utteranceById, finalRosterByDiarization, rosterById);
      unrated.push({
        event_id: evt.id,
        claim: evt.payload.claim,
        speaker_roster_id: who.roster_id,
        speaker_label: who.label,
        source_utterance_ids: evt.payload.source_utterance_ids,
        reason: evt.payload.reason,
        media_ts: evt.media_ts,
      });
    } else if (isType(evt, 'rhetoric.finding')) {
      const payload: RhetoricFindingPayload = evt.payload;
      const decision = finalDecisions.get(evt.id);
      if (!decision) continue;
      const outcome = decision.payload.outcome;
      if (outcome !== 'aired' && outcome !== 'aired_marked') continue; // rule 24

      rhetoric.push({
        event_id: evt.id,
        technique: payload.technique,
        speaker_roster_id: payload.speaker_roster_id,
        summary: rhetoricSummary(payload),
        media_ts: evt.media_ts,
      });
    }
    // context.bubble events are intentionally not handled here — rule 25:
    // they never appear in the recap, regardless of decision outcome.
  }

  // Order: roster entries in roster order, then off-roster sections in
  // first-appearance (seq) order — matches computeScoreboard's ordering.
  const orderedKeys = [...sectionOrder].sort((a, b) => {
    const secA = sectionsByKey.get(a)!;
    const secB = sectionsByKey.get(b)!;
    const idxA = secA.roster_id !== null ? (rosterOrder.get(secA.roster_id) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    const idxB = secB.roster_id !== null ? (rosterOrder.get(secB.roster_id) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    if (idxA !== idxB) return idxA - idxB;
    return sectionOrder.indexOf(a) - sectionOrder.indexOf(b);
  });

  const by_speaker: RecapSpeakerSection[] = orderedKeys.map((k) => {
    const section = sectionsByKey.get(k)!;
    section.verdicts.sort((x, y) => x.media_ts - y.media_ts);
    return section;
  });

  rhetoric.sort((a, b) => a.media_ts - b.media_ts);
  unrated.sort((a, b) => a.media_ts - b.media_ts);

  const startedAtIso = started?.payload.started_at ?? null;
  const durationS = ended?.payload.duration_s ?? null;
  const endedAtIso =
    startedAtIso !== null && durationS !== null
      ? new Date(new Date(startedAtIso).getTime() + durationS * 1000).toISOString()
      : null;

  return {
    session_id: sessionId,
    title: created?.payload.title ?? '',
    started_at: startedAtIso,
    ended_at: endedAtIso,
    duration_s: durationS,
    participants: roster,
    by_speaker,
    rhetoric,
    unrated,
    totals,
  };
}

/** Convenience wrapper reading straight off an `EventLogStore` (§3.5). */
export function getRecap(store: EventLogStore, sessionId: string): RecapProjection {
  return computeRecap(sessionId, store.getEvents(sessionId));
}

// ── Rebuild (acceptance 9) ───────────────────────────────────────────────────

/**
 * Recomputes both views from the log. Both `computeScoreboard` and
 * `computeRecap` are pure functions of the event list — there is no
 * incremental or cached state anywhere in this module — so "rebuild" and
 * "compute" are the same operation. That is deliberate: a view here can never
 * drift from the log because nothing is ever mutated in place, and rebuilding
 * during a live event is always safe (§5) since it never blocks or races
 * against ingestion, it only reads.
 */
export function rebuildViews(
  store: EventLogStore,
  sessionId: string,
): { scoreboard: ScoreboardState; recap: RecapProjection } {
  const events = store.getEvents(sessionId);
  return {
    scoreboard: computeScoreboard(sessionId, events),
    recap: computeRecap(sessionId, events),
  };
}
