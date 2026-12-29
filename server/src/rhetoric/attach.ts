// ── Rhetoric track — assembly ─────────────────────────────────────────────────
//
// The pieces of this track were built separately and each is independently
// tested; nothing joined them. This is the join — the rhetoric counterpart of
// context/attach.ts. It constructs, subscribes, schedules, and emits. Every
// judgment it passes along was made elsewhere:
//
//   trigger.ts     — WHEN a turn is ready (§4.2), and transcript ingestion.
//   lenses.ts      — detector → span gate → steelman + receipts → confidence.
//                    Whatever evaluateTurn() returns has already cleared the
//                    hard gate (§4.4); nothing here can widen that.
//   gish-gallop.ts — arithmetic over verdict output (§4.6). No model call.
//   transcript.ts  — the finding registry behind §4.8 reassignment.
//
// Findings go on the bus as `rhetoric.finding`; the policy engine routes them on
// the rhetoric thresholds (§3.4). This file never decides what airs.
//
// What this file DOES own, because nothing else could:
//
//   Scheduling. A ready turn is queued, not launched. At most one evaluation is in
//   flight (each one is a detector call plus two lens calls per candidate over the
//   WHOLE transcript), starts are at least EVAL_MIN_INTERVAL_S of media time apart,
//   and everything waiting is evaluated together, so a burst of short "turns" from
//   diarization flicker costs one evaluation rather than one each. A turn is never
//   dropped for being queued — a long one waits, it does not vanish — and at shutdown
//   the interval gate lifts so the queue drains.
//
//   Counting only what aired. Gish gallop is arithmetic over verdicts, and a verdict
//   the operator killed or vetoed, or the policy engine suppressed, never reached the
//   audience; the accusation "12 claims, 7 not supported" must be made from the ones
//   that did. So a verdict is counted when its `decision` says it aired, for roster
//   participants only.
//
//   Reassignment. §4.8, keyed by diarization id (see transcript.ts) so a swap lands
//   correctly, applied to private copies of findings so a bus payload is never rewritten
//   in place, and re-checked at emit time so an evaluation that was in flight when a
//   reassignment landed does not air with the speaker it started with.
//
//   A record of every turn it acted on. Each turn the trigger closes ends in exactly one
//   `rhetoric.considered`: skipped before the detector (too short, or nobody eligible
//   spoke), or evaluated, with how many candidates the detector returned and the gate that
//   dropped each one that did not air. Runs six and seven produced no finding and no trace,
//   and their records could not tell a quiet detector from a dead track.
//
// Non-goals: no thresholds, no display, no retry policy beyond what lenses.ts
// already owns.

import type { SessionBus } from '../core/bus.ts';
import type {
  Envelope,
  MediaTs,
  RhetoricConsideredPayload,
  RhetoricDroppedCandidate,
  RhetoricSkipReason,
  RhetoricSpanFinding,
  RosterEntry,
  SpeakerReassignedPayload,
} from '../core/envelope.ts';
import type { LlmClient } from '../llm/index.ts';
import { RollingGishGallopMeter, toGishGallopFinding } from './gish-gallop.ts';
import { createRhetoricLensPipeline, type TurnEvaluation } from './lenses.ts';
import { spanVerifier } from './spans.ts';
import { createFindingRegistry, createTranscriptMemory } from './transcript.ts';
import { attachRhetoricTrigger } from './trigger.ts';
import {
  EVAL_BACKLOG_WARN_TURNS,
  EVAL_MAX_BATCH_WORDS,
  EVAL_MIN_INTERVAL_S,
  MULTIPLE_SPEAKERS_LABEL,
  TURN_MIN_WORDS,
  type RhetoricDefectSink,
  type TranscriptEntry,
  type TriggeredTurn,
} from './types.ts';

export interface RhetoricTrackDeps {
  bus: SessionBus;
  llm: LlmClient;
  /**
   * The session roster. Techniques are only attributed to PARTICIPANTS, and gish gallop
   * is only counted for them: the moderator asks questions and cannot straw-man anyone,
   * and an unbound voice has no name to put on screen. Omitted, any bound speaker counts.
   */
  roster?: readonly RosterEntry[];
  /**
   * §4.8 rule 27: pulls an already-emitted finding off the screen. The composition root
   * supplies the policy engine's AUTOMATIC retraction (not the operator's veto — this is
   * the system correcting itself, and the log should say so); the track itself stays
   * ignorant of the producer. Omitted, a retracted finding is dropped from the registry
   * and reported, but whatever is on screen runs out its own clock.
   */
  retract?: (findingEventId: string, reason: string) => void;
  onDefect?: RhetoricDefectSink;
  /** One line per `rhetoric.considered` (describeRhetoricConsidered). main.ts prints it. */
  log?: (line: string) => void;
  /** Testing seam / tuning. Defaults: EVAL_MIN_INTERVAL_S, EVAL_MAX_BATCH_WORDS. */
  minEvalIntervalS?: number;
  maxBatchWords?: number;
}

export interface RhetoricTrackHandle {
  /** Flushes the turn still open, stops listening, and lifts the evaluation interval so
   *  what is queued can drain. Call settle() afterwards to wait for it. */
  stop(): void;
  /** Awaits every queued and in-flight evaluation. */
  settle(): Promise<void>;
}

/** What `speaker.reassigned` boils down to. */
interface Rebinding {
  diarization_id: number;
  from_roster_id: string | null;
  to_roster_id: string | null;
  from_media_ts?: number;
}

/**
 * The binder emits a swap as two events today (A→B, then B→A). It may one day emit it as
 * one; this accepts that too, defensively, as `{ reassignments: [...] }` on the same
 * event type, and treats anything else as the single rebinding it has always been.
 */
function rebindingsOf(payload: SpeakerReassignedPayload): Rebinding[] {
  const nested = (payload as { reassignments?: unknown }).reassignments;
  if (Array.isArray(nested)) {
    return nested.filter(
      (r): r is Rebinding =>
        typeof r === 'object' &&
        r !== null &&
        typeof (r as Rebinding).diarization_id === 'number' &&
        'from_roster_id' in r &&
        'to_roster_id' in r,
    );
  }
  return [payload];
}

function countWords(entries: readonly TranscriptEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    const trimmed = entry.text.trim();
    if (trimmed.length > 0) total += trimmed.split(/\s+/).length;
  }
  return total;
}

/** The console line for one `rhetoric.considered`, in the style of `[context:held]`. */
export function describeRhetoricConsidered(p: RhetoricConsideredPayload): string {
  const about =
    `${p.speaker_label || '(unknown)'} (${p.speaker_roster_id ?? 'unbound'}) ` +
    `${p.media_ts_start.toFixed(1)}–${p.media_ts_end.toFixed(1)}s · ${p.words} words · ${p.triggers.join('+')}` +
    (p.turns > 1 ? ` (${p.turns} turns)` : '');
  if (p.outcome === 'skipped') return `[rhetoric:skipped] ${p.skip_reason} · ${about} — ${p.detail}`;
  if (p.outcome === 'failed') return `[rhetoric:failed] ${about} — ${p.detail}`;
  const dropped = p.dropped.map((d) => (d.gate === 'span' ? `span (${d.reason})` : d.gate)).join(', ');
  const parts = [`${p.candidates} candidate${p.candidates === 1 ? '' : 's'}`];
  if (p.finding_refs.length > 0) parts.push(`→ ${p.finding_refs.join(', ')}`);
  if (dropped !== '') parts.push(`dropped: ${dropped}`);
  return `[rhetoric:${p.outcome}] ${about} — ${parts.join(' · ')}`;
}

/** What an evaluation's record says about its turns; the outcome is added by the caller. */
type ConsideredTurns = Pick<
  RhetoricConsideredPayload,
  'triggers' | 'turns' | 'speaker_roster_id' | 'speaker_label' | 'media_ts_start' | 'media_ts_end' | 'words'
>;

function describeTurns(batch: TriggeredTurn, taken: readonly TriggeredTurn[]): ConsideredTurns {
  return {
    triggers: [...new Set(taken.map((t) => t.reason))],
    turns: taken.length,
    speaker_roster_id: batch.speaker_roster_id,
    speaker_label: batch.speaker_label,
    media_ts_start: batch.media_ts_start,
    media_ts_end: batch.media_ts_end,
    words: batch.word_count,
  };
}

export function attachRhetoricTrack(deps: RhetoricTrackDeps): RhetoricTrackHandle {
  const { bus, llm } = deps;
  const onDefect: RhetoricDefectSink = deps.onDefect ?? (() => {});
  const log = deps.log ?? (() => {});
  const minIntervalS = deps.minEvalIntervalS ?? EVAL_MIN_INTERVAL_S;
  const maxBatchWords = deps.maxBatchWords ?? EVAL_MAX_BATCH_WORDS;

  const participants = deps.roster
    ? new Set(deps.roster.filter((r) => r.role === 'participant').map((r) => r.id))
    : null;
  const isEligibleSpeaker = (rosterId: string | null): boolean =>
    rosterId !== null && (participants === null || participants.has(rosterId));

  const memory = createTranscriptMemory();
  const pipeline = createRhetoricLensPipeline(llm, spanVerifier, { onDefect, isEligibleSpeaker });
  const meter = new RollingGishGallopMeter();
  const registry = createFindingRegistry();

  // ── The record of each evaluation ──────────────────────────────────────────

  function consider(turns: ConsideredTurns, rest: Omit<RhetoricConsideredPayload, keyof ConsideredTurns>, atMediaTs: MediaTs): void {
    const payload: RhetoricConsideredPayload = { ...turns, ...rest };
    bus.emit('rhetoric.considered', payload, atMediaTs);
    log(describeRhetoricConsidered(payload));
  }

  function skipped(turn: TriggeredTurn, reason: RhetoricSkipReason, detail: string): void {
    consider(
      describeTurns(turn, [turn]),
      { outcome: 'skipped', skip_reason: reason, detector_called: false, candidates: null, dropped: [], finding_refs: [], detail },
      turn.media_ts_end,
    );
  }

  // The newest media time this track has seen on any event. Evaluations are gated on
  // media time, and a completing model call has no event of its own to read one from.
  let latestMediaTs = 0;
  const nowTs = (): number => Math.max(latestMediaTs, bus.clock.now());

  // ── Scheduling ─────────────────────────────────────────────────────────────

  const queue: TriggeredTurn[] = [];
  let running: Promise<void> | null = null;
  let lastStartTs = Number.NEGATIVE_INFINITY;
  let stopped = false;
  let backlogReported = false;

  /**
   * Takes the next batch off the queue: whole turns, in order, until the word budget is
   * spent (the first is always taken, however long). Entries are filtered to eligible
   * speakers at THIS moment — bindings may have changed since the turn fired — and a
   * turn with nothing left to evaluate (a moderator's question) costs nothing.
   */
  function takeBatch(): { batch: TriggeredTurn; taken: TriggeredTurn[] } | null {
    const taken: TriggeredTurn[] = [];
    let words = 0;
    while (queue.length > 0) {
      const turn = queue[0]!;
      const entries = turn.entries.filter((e) => isEligibleSpeaker(e.speaker_roster_id));
      const entryWords = countWords(entries);
      if (entries.length === 0 || entryWords < TURN_MIN_WORDS) {
        queue.shift();
        if (entries.length === 0) {
          skipped(turn, 'no_eligible_speaker', 'every line is from the moderator or a voice not bound to a participant');
        } else {
          skipped(
            { ...turn, entries, word_count: entryWords },
            'too_short',
            `${entryWords} words from participants once the moderator's and unbound voices' lines are set aside (minimum ${TURN_MIN_WORDS})`,
          );
        }
        continue;
      }
      if (taken.length > 0 && words + entryWords > maxBatchWords) break;
      queue.shift();
      taken.push({ ...turn, entries, word_count: entryWords });
      words += entryWords;
    }
    if (taken.length === 0) return null;
    if (taken.length === 1) return { batch: taken[0]!, taken };

    const entries = taken.flatMap((t) => t.entries);
    const speakerIds = new Set(entries.map((e) => e.speaker_roster_id));
    const labels = new Set(entries.map((e) => e.speaker_label));
    const batch: TriggeredTurn = {
      entries,
      speaker_roster_id: speakerIds.size === 1 ? (entries[0]!.speaker_roster_id) : null,
      speaker_label: labels.size === 1 ? entries[0]!.speaker_label : MULTIPLE_SPEAKERS_LABEL,
      word_count: words,
      media_ts_start: Math.min(...taken.map((t) => t.media_ts_start)),
      media_ts_end: Math.max(...taken.map((t) => t.media_ts_end)),
      reason: taken.some((t) => t.reason === 'turn_changed') ? 'turn_changed' : taken[0]!.reason,
    };
    return { batch, taken };
  }

  /** `force` lifts the interval gate (shutdown drain); the one-in-flight bound never lifts. */
  function pump(force = false): void {
    if (running !== null || queue.length === 0) return;
    const now = nowTs();
    if (!force && !stopped && now - lastStartTs < minIntervalS) return;

    const next = takeBatch();
    if (next === null) return;
    lastStartTs = now;
    if (queue.length < EVAL_BACKLOG_WARN_TURNS) backlogReported = false;

    const pass: Promise<void> = runBatch(next.batch, describeTurns(next.batch, next.taken))
      .catch((err: unknown) => {
        onDefect({
          kind: 'lens_error',
          detail: `turn evaluation threw: ${err instanceof Error ? err.message : String(err)}`,
        });
      })
      .finally(() => {
        running = null;
        pump(stopped);
      });
    running = pass;
  }

  function enqueue(turn: TriggeredTurn): void {
    latestMediaTs = Math.max(latestMediaTs, turn.media_ts_end);
    queue.push(turn);
    if (queue.length >= EVAL_BACKLOG_WARN_TURNS && !backlogReported) {
      backlogReported = true;
      onDefect({
        kind: 'evaluation_backlog',
        detail:
          `${queue.length} turns are waiting for evaluation (one runs at a time, at least ` +
          `${minIntervalS}s of media apart) — the track is not keeping up with the conversation.`,
      });
    }
    pump();
  }

  // ── Emitting findings ──────────────────────────────────────────────────────

  async function runBatch(batch: TriggeredTurn, turns: ConsideredTurns): Promise<void> {
    const startedAtRevision = memory.revision();
    const atTs = batch.media_ts_end;
    let evaluation: TurnEvaluation;
    try {
      evaluation = await pipeline.evaluate(batch, memory);
    } catch (err) {
      const detail = `detector call failed: ${err instanceof Error ? err.message : String(err)}`;
      consider(turns, { outcome: 'failed', skip_reason: null, detector_called: true, candidates: null, dropped: [], finding_refs: [], detail }, atTs);
      throw err; // reported as a lens_error defect by pump(), as before
    }

    const dropped = [...evaluation.dropped];
    const refs: string[] = [];
    for (const finding of evaluation.findings) {
      const emitted = emitFinding(finding, startedAtRevision);
      if (typeof emitted === 'string') refs.push(emitted);
      else dropped.push(emitted);
    }
    const outcome: RhetoricConsideredPayload['outcome'] =
      evaluation.failure !== undefined ? 'failed' : refs.length > 0 ? 'found' : evaluation.candidates === 0 ? 'none' : 'held';
    consider(
      turns,
      {
        outcome,
        skip_reason: null,
        detector_called: true,
        candidates: evaluation.candidates,
        dropped,
        finding_refs: refs,
        detail: evaluation.failure ?? '',
      },
      atTs,
    );
  }

  /**
   * Re-checks a finding against the bindings as they are NOW. An evaluation takes
   * seconds, and a `speaker.reassigned` can land inside that window: the finding was
   * built from a transcript that said one thing about who spoke, and must not air on it.
   *
   *   - the line it quotes moved: credit the speaker it belongs to now;
   *   - the line it was measured against moved: the target changed, which §4.8 rule 27
   *     withdraws rather than patches — so the finding is dropped before it airs;
   *   - the new speaker is the target, or is no longer eligible: nothing left to say.
   *
   * Returns the emitted event's id, or what dropped it.
   */
  function emitFinding(finding: RhetoricSpanFinding, startedAtRevision: number): string | RhetoricDroppedCandidate {
    const stale = (reason: string): RhetoricDroppedCandidate => ({
      gate: 'stale_attribution',
      reason,
      technique: finding.technique,
      summary: finding.summary,
    });
    const quotedId = finding.quoted_span.event_id;
    const referentId = finding.referent_span.event_id;

    if (memory.reassignedSince(referentId, startedAtRevision)) {
      onDefect({
        kind: 'stale_attribution',
        detail: 'the speaker of the referent was reassigned while this turn was being evaluated — dropped (§4.8 rule 27)',
        finding_summary: finding.summary,
      });
      return stale('the referent\'s speaker was reassigned during the evaluation');
    }

    const speaker = memory.speakerOf(quotedId) ?? null;
    if (!isEligibleSpeaker(speaker) || speaker === finding.target_roster_id) {
      onDefect({
        kind: 'stale_attribution',
        detail: 'the speaker of the quoted line was reassigned while this turn was being evaluated and can no longer carry this finding — dropped',
        finding_summary: finding.summary,
      });
      return stale('the quoted line\'s speaker was reassigned during the evaluation');
    }

    const payload: RhetoricSpanFinding = { ...finding, speaker_roster_id: speaker };
    // Anchored where the technique was spoken, the same way a verdict is
    // anchored at its claim rather than at the moment the panel finished.
    const event = bus.emit('rhetoric.finding', payload, finding.quoted_span.media_ts);
    registry.record(event.id, event.payload);
    return event.id;
  }

  // ── Trigger ────────────────────────────────────────────────────────────────

  const trigger = attachRhetoricTrigger(bus, memory, enqueue, {
    onDefect: (detail) => onDefect({ kind: 'trigger_mismatch', detail }),
    onShortTurn: (turn) =>
      skipped(turn, 'too_short', `${turn.word_count} words in the turn (minimum ${TURN_MIN_WORDS})`),
  });

  // Media time moves with the conversation; a queued turn that was too soon when it
  // arrived is released by the next utterance that carries the clock past the interval.
  const offUtterance = bus.on('utterance', (event) => {
    latestMediaTs = Math.max(latestMediaTs, event.media_ts);
    pump();
  });

  // ── §4.6: gish gallop ──────────────────────────────────────────────────────
  //
  // Computed from verdict output, but only the verdicts that AIRED. `verdict` and its
  // `decision` arrive in either order — the policy engine decides synchronously inside
  // the verdict's own emit, before a later subscriber (this one) has seen the verdict —
  // so both halves are remembered and the verdict is counted when the pair is complete.

  interface VerdictInfo {
    speaker_roster_id: string | null;
    media_ts: number;
    unsupported: boolean;
    primary_utterance_id: string | undefined;
  }
  const verdictInfo = new Map<string, VerdictInfo>();
  const verdictOutcome = new Map<string, string>();
  /** Counted verdicts → their primary source utterance, for reassignment and correction. */
  const countedSource = new Map<string, string | undefined>();

  function settleVerdict(id: string): void {
    const info = verdictInfo.get(id);
    const outcome = verdictOutcome.get(id);
    if (info === undefined || outcome === undefined) return;
    verdictInfo.delete(id);
    verdictOutcome.delete(id);
    if (outcome !== 'aired' && outcome !== 'aired_marked') return; // never reached the audience

    // The payload's speaker is a snapshot from when the verdict was made; the transcript
    // knows who the voice is bound to now.
    const speaker =
      (info.primary_utterance_id !== undefined ? memory.speakerOf(info.primary_utterance_id) : undefined) ??
      info.speaker_roster_id;
    if (!isEligibleSpeaker(speaker)) return; // the moderator, or an unbound voice

    meter.record({ id, speaker_roster_id: speaker, media_ts: info.media_ts, unsupported: info.unsupported });
    countedSource.set(id, info.primary_utterance_id);

    // The card shows every participant's count for the same window, never one speaker alone:
    // counted by the same meter, so an aired-verdicts-only rule holds for all of them.
    const others =
      participants === null
        ? undefined
        : [...participants]
            .filter((id) => id !== speaker)
            .map((id) => ({ speaker_roster_id: id, ...meter.windowCounts(id, info.media_ts) }));
    const finding = toGishGallopFinding(meter.evaluate(speaker, info.media_ts), others);
    if (finding !== null) {
      const event = bus.emit('rhetoric.finding', finding, info.media_ts);
      registry.record(event.id, event.payload);
    }
  }

  const offVerdict = bus.on('verdict', (event) => {
    const { verdict } = event.payload;
    verdictInfo.set(event.id, {
      speaker_roster_id: event.payload.speaker_roster_id,
      media_ts: event.media_ts,
      unsupported: verdict === 'FALSE' || verdict === 'MISLEADING',
      primary_utterance_id: event.payload.source_utterance_ids[0],
    });
    settleVerdict(event.id);
  });

  const offDecision = bus.on('decision', (event) => {
    const { track, target_id: targetId, outcome } = event.payload;
    if (track === 'verdict') {
      if (countedSource.has(targetId)) {
        // Already counted; a later veto or kill takes it back out.
        if (outcome === 'vetoed' || outcome === 'killed') {
          meter.forget(targetId);
          countedSource.delete(targetId);
        }
        return;
      }
      verdictOutcome.set(targetId, outcome);
      settleVerdict(targetId);
    } else if (track === 'rhetoric' && (outcome === 'vetoed' || outcome === 'killed')) {
      // Already off the screen by someone else's hand: nothing left for §4.8 to retract.
      registry.forget(targetId);
    }
  });

  // A correction can move a verdict across the FALSE/MISLEADING line after it counted.
  const offCorrected = bus.on('verdict.corrected', (event) => {
    const { target_id: targetId, to_verdict: to } = event.payload;
    if (countedSource.has(targetId)) meter.amend(targetId, to === 'FALSE' || to === 'MISLEADING');
    const pending = verdictInfo.get(targetId);
    if (pending) pending.unsupported = to === 'FALSE' || to === 'MISLEADING';
  });

  // ── §4.8: speaker reassignment ─────────────────────────────────────────────

  const offReassigned = bus.on('speaker.reassigned', (event: Envelope<'speaker.reassigned'>) => {
    for (const change of rebindingsOf(event.payload)) {
      const affected = new Set(
        memory.reassign(change.diarization_id, change.from_roster_id, change.to_roster_id, change.from_media_ts),
      );

      // Verdicts already counted toward a gallop follow their voice.
      for (const [verdictId, utteranceId] of countedSource) {
        if (utteranceId !== undefined && affected.has(utteranceId)) meter.relabel(verdictId, change.to_roster_id);
      }

      // Re-attribution needs no re-emit: the overlay relabels each card from the voice that
      // spoke its source utterances and the record replays the reassignment through
      // `source_utterance_ids`. Only the rule 27
      // case — the technique's TARGET changed — takes action here.
      const { retracted } = registry.reassign({
        from_roster_id: change.from_roster_id,
        to_roster_id: change.to_roster_id,
        affected_event_ids: affected,
      });
      for (const { event_id: eventId, summary } of retracted) {
        deps.retract?.(eventId, 'rhetoric track: a speaker this finding rests on was reassigned (§4.8 rule 27)');
        onDefect({
          kind: 'finding_retracted',
          detail: 'a speaker this finding rests on was reassigned after emission — finding retracted (§4.8 rule 27)',
          finding_summary: summary,
        });
      }
    }
  });

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  return {
    stop() {
      if (stopped) return;
      // The interval gate lifts BEFORE the final flush so the open turn is evaluated
      // rather than waiting for a next utterance that is never coming.
      stopped = true;
      trigger.stop();
      offUtterance();
      offVerdict();
      offDecision();
      offCorrected();
      offReassigned();
      pump(true);
    },
    async settle() {
      for (;;) {
        if (running === null && queue.length > 0) pump(true);
        if (running === null) return;
        await running;
      }
    },
  };
}
