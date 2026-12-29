// ── Context track — assembly ──────────────────────────────────────────────────
//
// The pieces of this track were built separately and each is independently
// tested; nothing joined them. This is the join, and it is the one part of the
// context track that is real logic rather than construction — the order of the
// gates is load-bearing and is spelled out in context/index.ts's header.
//
// Ordering, and why each step is where it is:
//
//   1. throttle  — cheapest check. No point costing a retrieval + a Sonnet call
//                  to discover the screen is busy or the interval has not passed.
//   2. balance   — also free, and also disqualifying. Checked before spend for
//                  the same reason.
//   3. retrieve  — the verdict track's Retriever, reused (§3.8 rule 22: there is
//                  ONE retrieval implementation; the context track does not build
//                  a second).
//   4. pickBubble— Sonnet selection plus every mechanical rule selection.ts owns.
//                  Returns null for the common, correct `emit: false`.
//   5. repetition— a fact already aired this session does not air again.
//   6. confidence— rule 28 DISCARDS below the floor. It does not suppress, and
//                  it is not the policy engine's threshold.
//   7. re-check the throttle — media time moved while we were awaiting.
//
// Balance and repetition are recorded only AFTER the policy engine says the
// bubble aired. A bubble the producer killed did not take up that speaker's
// share of the screen, and must not count against them.
//
// Every pass the track acts on ends in exactly one `context.considered`: what it
// read, and either the bubble it emitted or the gate above that held it and why.
// Silence is this track's commonest and most often correct output, and the sixth
// real run could not tell correct silence from a dead track (HANDOVER §9 item 2d).
// A pass whose topic rests on a doubtful word (detection.ts) is recorded too.

import type { SessionBus } from '../core/bus.ts';
import type {
  ContextConsideredPayload,
  ContextHoldGate,
  Envelope,
  MediaTs,
  RosterEntry,
} from '../core/envelope.ts';
import type { LlmClient } from '../llm/index.ts';
import type { Retriever } from '../verdict/types.ts';
import { QUIET_WINDOW_S, MIN_BUBBLE_INTERVAL_S, type PrevettedFactSource, type TopicReading } from './types.ts';
import { isEventMetaTopic } from './event-facts.ts';
import {
  attachBubbleThrottle,
  attachOccupancyMonitor,
  attachTopicDetection,
  balanceSuppressedDefect,
  BubbleThrottle,
  createBalanceLedger,
  DecisionOccupancyMonitor,
  factTextFor,
  HaikuTopicDetector,
  hasSpecificDateOrDocument,
  pickBubble,
  prevettedToCandidateFact,
  retrieveContextCandidates,
  scoreConfidence,
  SessionRepetitionIndex,
  SonnetBubbleSelector,
  type CandidateFact,
  type ContextDefect,
} from './index.ts';

export interface ContextTrackDeps {
  bus: SessionBus;
  llm: LlmClient;
  /** The verdict track's Retriever, reused rather than duplicated (rule 22). */
  retriever: Retriever;
  roster: readonly RosterEntry[];
  eventDate?: string;
  /**
   * Vetted facts about the participants (prep/). For a record-context pass, the subject's
   * facts for the topic are offered AHEAD of the live results. They still go through the
   * selector, the support check, eligibility, balance and repetition like any candidate.
   */
  dossier?: PrevettedFactSource;
  onDefect?: (defect: ContextDefect) => void;
  /** One line per `context.considered` (describeConsidered). main.ts prints it. */
  log?: (line: string) => void;
}

export interface ContextTrackHandle {
  stop(): void;
  /** Awaits the in-flight detection call AND any in-flight bubble pass. */
  settle(): Promise<void>;
}

/** How a pass ended: the bubble it emitted, or the gate that held it. */
type PassOutcome =
  | { bubbleRef: string; candidates: number }
  | { gate: ContextHoldGate; detail: string; candidates: number | null };

/** The console line for one decision, in the `[track:reason]` style of main.ts's defect lines. */
export function describeConsidered(p: ContextConsideredPayload, atMediaTs: MediaTs): string {
  const about =
    `"${p.topic}"${p.entities.length > 0 ? ` (${p.entities.join(', ')})` : ''} @${atMediaTs.toFixed(1)}s` +
    (p.detection_failed !== undefined ? ' [detection failed; topic held over]' : '');
  if (p.outcome === 'selected') return `[context:selected] ${about} → ${p.bubble_ref} from ${p.candidates} candidates`;
  return `[context:held] ${p.gate} · ${about} — ${p.detail}`;
}

export function attachContextTrack(deps: ContextTrackDeps): ContextTrackHandle {
  const { bus, llm, retriever, roster } = deps;
  const onDefect = deps.onDefect ?? (() => {});
  const log = deps.log ?? (() => {});

  const nameById = new Map(roster.map((r) => [r.id, r.full_name ?? r.name]));

  const detector = new HaikuTopicDetector({ client: llm, roster, onDefect });
  const occupancy = new DecisionOccupancyMonitor();
  const throttle = new BubbleThrottle(occupancy);
  const ledger = createBalanceLedger(roster.map((r) => r.id));
  const repetition = new SessionRepetitionIndex();

  // Both of these self-feed off `decision` events, so the policy engine must be
  // on this same bus or the track never throttles and never yields the screen.
  const offOccupancy = attachOccupancyMonitor(bus, occupancy);
  const offThrottle = attachBubbleThrottle(bus, throttle);

  // `decision` carries only target_id, so what a bubble was about has to be
  // remembered from emit until the decision lands.
  //
  // The decision usually lands INSIDE bus.emit('context.bubble'): the bus is synchronous
  // and the policy engine decides in its own subscriber, which runs before emit() has
  // returned the event — so before this track can know the event's id to key `pending`
  // on. Keyed only on the id, the lookup always missed, so neither the balance ledger nor
  // the repetition index ever recorded a single bubble and both guards were inert.
  // `emitting` closes the gap: while an emit is in progress, a context decision that
  // arrives for an id we have not seen is that emit's own. A decision that arrives later
  // (a held bubble) finds its entry in `pending` as before.
  type PendingBubble = { subject: string | null; factText: string };
  const pending = new Map<string, PendingBubble>();
  let emitting: { bubble: PendingBubble; decided: boolean } | null = null;

  function settleBubble(bubble: PendingBubble, outcome: string, atMediaTs: MediaTs): void {
    const aired = outcome === 'aired' || outcome === 'aired_marked';
    if (!aired) return;
    if (bubble.subject) ledger.noteAired(bubble.subject, atMediaTs);
    repetition.note(bus.sessionId, bubble.factText, atMediaTs);
  }

  const offDecision = bus.on('decision', (event) => {
    if (event.payload.track !== 'context') return;
    const known = pending.get(event.payload.target_id);
    if (known) {
      pending.delete(event.payload.target_id);
      settleBubble(known, event.payload.outcome, event.media_ts);
      return;
    }
    if (emitting !== null && !emitting.decided) {
      emitting.decided = true;
      settleBubble(emitting.bubble, event.payload.outcome, event.media_ts);
    }
  });

  function consider(reading: TopicReading, atMediaTs: MediaTs, outcome: PassOutcome): void {
    const payload: ContextConsideredPayload = {
      topic: reading.topic,
      topic_changed: reading.topic_changed,
      entities: [...reading.entities],
      ...('bubbleRef' in outcome
        ? { outcome: 'selected' as const, gate: null, detail: '', candidates: outcome.candidates, bubble_ref: outcome.bubbleRef }
        : { outcome: 'held' as const, gate: outcome.gate, detail: outcome.detail, candidates: outcome.candidates, bubble_ref: null }),
      ...(reading.failed !== undefined ? { detection_failed: reading.failed } : {}),
    };
    bus.emit('context.considered', payload, atMediaTs);
    log(describeConsidered(payload, atMediaTs));
  }

  // onReading is synchronous and the bubble pass is not, so the passes are
  // tracked here rather than by the detection handle — settle() has to await
  // both or a shutdown can cut a bubble off mid-flight.
  const inFlight = new Set<Promise<void>>();

  const detection = attachTopicDetection(bus, {
    detector,
    roster,
    onDefect,
    onReading: (reading, atMediaTs) => {
      const pass = runBubblePass(reading.topic, reading.entities, atMediaTs)
        .catch((err: unknown): PassOutcome => {
          const detail = `bubble pass threw: ${err instanceof Error ? err.message : String(err)}`;
          onDefect({ kind: 'selection_error', detail, topic: reading.topic });
          return { gate: 'error', detail, candidates: null };
        })
        .then((outcome) => consider(reading, atMediaTs, outcome));
      inFlight.add(pass);
      void pass.finally(() => inFlight.delete(pass));
    },
    onDoubtfulTopic: (reading, atMediaTs, detail) =>
      consider(reading, atMediaTs, { gate: 'doubtful_topic', detail, candidates: null }),
  });

  /** The throttle's answer as a hold, or null when it allows the bubble. */
  function throttleHold(atMediaTs: MediaTs, candidates: number | null, when: string): PassOutcome | null {
    const gate = throttle.mayEmit(atMediaTs);
    if (gate.allowed) return null;
    if (gate.reason === 'min_interval') {
      return {
        gate: 'min_interval',
        detail: `${when}the last bubble aired at ${throttle.lastBubbleAiredAt?.toFixed(1)}s; bubbles are ${MIN_BUBBLE_INTERVAL_S}s apart`,
        candidates,
      };
    }
    return {
      gate: 'busy',
      detail: `${when}a verdict or rhetoric finding aired at ${occupancy.lastCompetingAiredAt?.toFixed(1)}s; the screen is quiet ${QUIET_WINDOW_S}s after`,
      candidates,
    };
  }

  async function runBubblePass(
    topic: string,
    entities: readonly string[],
    atMediaTs: MediaTs,
  ): Promise<PassOutcome> {
    if (topic.trim() === '') return { gate: 'no_topic', detail: 'detection returned no topic', candidates: null };
    // The event's own housekeeping (its introduction, format, moderators) is not a topic this track
    // writes about: a search cannot tell this event from an earlier one (event-facts.ts). Skipped
    // before any retrieval or model call is paid for.
    if (isEventMetaTopic(topic)) {
      return { gate: 'event_topic', detail: 'the topic is the event\'s own housekeeping (event-facts.ts)', candidates: null };
    }
    const early = throttleHold(atMediaTs, null, '');
    if (early !== null) return early;

    const subject = entities[0] ?? null;
    const kind = subject ? ('record_context' as const) : ('topic_context' as const);

    if (subject) {
      const outcome = ledger.check(subject, atMediaTs);
      if (!outcome.allowed) {
        const defect = balanceSuppressedDefect(outcome, topic);
        onDefect(defect);
        return { gate: 'balance', detail: defect.detail, candidates: null };
      }
    }

    // Vetted facts first: the selector sees candidates in order, and the producer's own
    // checked facts should win a tie with a search snippet.
    const vetted: CandidateFact[] =
      subject && deps.dossier ? deps.dossier.factsFor(subject, topic).map(prevettedToCandidateFact) : [];

    let candidates: CandidateFact[];
    let retrievalFailure: string | null = null;
    try {
      candidates = await retrieveContextCandidates({
        retriever,
        topic,
        kind,
        subjectName: subject ? (nameById.get(subject) ?? null) : null,
        ...(deps.eventDate !== undefined ? { eventDate: deps.eventDate } : {}),
      });
    } catch (err) {
      retrievalFailure = err instanceof Error ? err.message : String(err);
      onDefect({ kind: 'retrieval_error', detail: retrievalFailure, topic });
      // A failed live search does not take the vetted facts down with it.
      candidates = [];
    }
    candidates = [...vetted, ...candidates];
    if (candidates.length === 0) {
      return {
        gate: 'no_candidates',
        detail: retrievalFailure !== null ? `retrieval failed: ${retrievalFailure}` : 'retrieval returned no sources',
        candidates: 0,
      };
    }

    // The first defect raised while selecting is why this pass's bubble was refused. A
    // selector per pass, so a defect from a pass still in flight is never mistaken for this one's.
    const refusals: ContextDefect[] = [];
    const selectionSink = (defect: ContextDefect): void => {
      refusals.push(defect);
      onDefect(defect);
    };
    const bubble = await pickBubble(
      new SonnetBubbleSelector(llm, { defectSink: selectionSink }),
      {
        topic,
        entities: [...entities],
        candidates,
        already_aired: repetition.airedFactsFor(bus.sessionId),
      },
      {
        defectSink: selectionSink,
        ...(deps.eventDate !== undefined ? { eventDate: deps.eventDate } : {}),
      },
    );
    if (bubble === null) {
      const refusal = refusals[0];
      return refusal === undefined
        ? { gate: 'declined', detail: 'the selector chose not to emit', candidates: candidates.length }
        : { gate: 'selection', detail: `${refusal.kind}: ${refusal.detail}`, candidates: candidates.length };
    }

    const factText = factTextFor(bubble.headline, bubble.detail);
    if (repetition.seen(bus.sessionId, factText)) {
      return { gate: 'repeat', detail: `already aired this session: "${factText}"`, candidates: candidates.length };
    }

    const score = scoreConfidence(
      {
        source: bubble.source,
        relevance: bubble.relevance,
        specific: hasSpecificDateOrDocument({
          headline: bubble.headline,
          detail: bubble.detail,
          source: bubble.source,
        }),
      },
      bubble.kind,
    );
    // The source is always resolved by now, so a discard is a record fact from an undated source.
    if (score.discarded) {
      return { gate: 'confidence', detail: 'record context from an undated source', candidates: candidates.length };
    }

    const late = throttleHold(atMediaTs, candidates.length, 'after selection: ');
    if (late !== null) return late;

    const entry: PendingBubble = { subject: bubble.subject_roster_id, factText };
    emitting = { bubble: entry, decided: false };
    let decidedDuringEmit: boolean;
    let event: Envelope<'context.bubble'>;
    try {
      event = bus.emit(
        'context.bubble',
        {
          kind: bubble.kind,
          subject_roster_id: bubble.subject_roster_id,
          topic,
          headline: bubble.headline,
          detail: bubble.detail,
          source: bubble.source,
          confidence: score.confidence,
          relevance: bubble.relevance,
          ...(bubble.prevetted ? { prevetted: true } : {}),
        },
        atMediaTs,
      );
    } finally {
      decidedDuringEmit = emitting.decided;
      emitting = null;
    }
    if (!decidedDuringEmit) pending.set(event.id, entry);
    return { bubbleRef: event.id, candidates: candidates.length };
  }

  return {
    stop() {
      detection.stop();
      offOccupancy.stop();
      offThrottle.stop();
      offDecision();
    },
    async settle() {
      await detection.settle();
      await Promise.allSettled([...inFlight]);
    },
  };
}
