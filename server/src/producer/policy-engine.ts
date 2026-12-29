// ── Policy engine — the live path ────────────────────────────────────────────
//
// prds/producer-controls.md §1: this file is the "Policy engine" half of
// producer controls — synchronous threshold comparison, in the live path, no
// human. The "Operator console" half (server/src/producer/console.ts,
// alerts.ts — owned by another agent) is a separate, human-facing control
// plane that this file must never depend on. CLAUDE.md non-negotiable 2: "the
// system runs correctly with the console closed." This module imports
// nothing console-related and every export works with zero consumers of
// onAir/onRetract and zero calls to veto/killTrack/killAll/setThreshold ever
// made — that is the acceptance-4 case, not a special mode.
//
// ── Pre-air hold window (non-negotiable 2, amended) ─────────────────────────
//
// The project owner has added one capability on top of that: a short, OPTIONAL
// pre-air veto window on high-risk items only (rhetoric findings, and verdict
// FALSE naming a specific person — pre-air.ts's defaultShouldHold), spent out of
// the 45s broadcast delay's slack that was previously spent entirely on Twitch
// poll timing. Non-negotiable 2 still holds, unchanged, for a specific reason:
//
//   The hold is a plain timer (pre-air.ts's HoldTimer), armed unconditionally the
//   instant a qualifying item clears the threshold check below. It fires on its
//   own schedule, calling releaseHeld() below, regardless of whether veto() has
//   ever been called for that item, regardless of whether any console exists,
//   and regardless of whether one that did exist was closed, crashed,
//   disconnected, or never constructed. A veto during the hold is the ONLY thing
//   that stops it — an explicit, synchronous cancel() call, never a passive
//   absence of one. There is no `await`, no Promise, and no branch anywhere in
//   this file or in pre-air.ts that checks for a console, a listener, or a
//   connection before releasing a held item. See policy-engine.test.ts's
//   "no console in scope" tests, which prove this at both the static
//   (module-import) and dynamic (timer-fires-regardless) level.
//
// Non-goals (prds/producer-controls.md §2):
//   - No rendering. The overlay renders `marked`; this module only sets the
//     flag on AirInstruction (rule 7).
//   - No confidence computation. Each track computes its own confidence
//     (§3.1); this module only compares it to a threshold and routes.
//   - No approval queue, review state, or anything that blocks airing. The
//     pre-air hold is not an exception to this: it is a timer with a fixed,
//     small, unconditional expiry, not a queue waiting on a person. If a
//     change here appears to need an actual approval queue, it is out of
//     scope by definition (§2, "Explicitly out of scope" — this is not a
//     judgment call to revisit later, it is the boundary of the component).
//   - No console, no alerts, no OBS driving. Those live in console.ts /
//     alerts.ts, owned elsewhere. This file has zero imports from either.

import {
  TRACKS,
  type DecisionOutcome,
  type DecisionPayload,
  type Envelope,
  type EventType,
  type MediaTs,
  type PayloadFor,
  type Thresholds,
  type Track,
  type VetoReasonCode,
} from '../core/envelope.ts';
import type { SessionBus } from '../core/bus.ts';
import {
  AIRABLE_EVENT_TYPES,
  DEFAULT_TRACK_POLICIES,
  TRACK_OF_EVENT,
  type AirableEventType,
  type AirInstruction,
  type PolicyEngine,
  type PolicyEngineOptions,
  type RetractInstruction,
  type TrackPolicy,
} from './types.ts';
import { createPreAirGate, type HeldItem } from './pre-air.ts';

// ── Veto reason correction window ────────────────────────────────────────────
//
// §3.4 / rule 14: reason is optional at veto time and the operator is never
// blocked on it. The seam (types.ts) gives veto() a single call — there is no
// separate "attach a reason later" method — so a reason supplied afterward
// is just a second call to veto() for the same target_id. Within this window
// that second call is a correction: a fresh producer.vetoed event carrying
// the reason, sharing the original aired_duration_s and timestamp. Outside
// the window, or with no reason to add, the null recorded at veto time
// stands and the call is a no-op. No timer: "never block" is honored by
// never waiting on anything, so the window is just an elapsed-time check on
// whatever call happens to come next, if any ever does.
const VETO_REASON_WINDOW_MS = 60_000;

// ── Internal bookkeeping ──────────────────────────────────────────────────────

/**
 * Every item this engine has ever aired (aired or aired_marked), keyed by
 * target_id. Never cleared. This — not `displayed` — is what veto() consults,
 * which is what makes both §5 edge cases fall out for free instead of needing
 * special-case code:
 *   - "veto on an item that already expired from screen": the engine has no
 *     concept of visual expiry (that is the overlay's timer, not ours), so an
 *     item the audience can no longer see is, from here, indistinguishable
 *     from one still on screen — it is simply still in this map.
 *   - "veto during a global kill": killAll/killTrack clear `displayed` but
 *     never touch this map, so a killed item can still be vetoed afterward.
 */
interface AiredMemory {
  track: Track;
  aired_at_media_ts: MediaTs;
  confidence: number;
  thresholds: Thresholds;
}

/** Bookkeeping for the veto reason correction window described above. */
interface VetoMemory {
  track: Track;
  aired_duration_s: number;
  vetoed_at_media_ts: MediaTs;
  vetoed_at_wall_ms: number;
}

// ── Engine ────────────────────────────────────────────────────────────────────

export function createPolicyEngine(
  bus: SessionBus,
  options: PolicyEngineOptions = {},
): PolicyEngine {
  const onDefect = options.onDefect ?? (() => {});
  const nowMs = Date.now;

  const policies = new Map<Track, TrackPolicy>(
    TRACKS.map((t) => [t, { ...DEFAULT_TRACK_POLICIES[t], ...options.policies?.[t] }]),
  );

  // §A/§B: pre-air hold window. See this file's header and pre-air.ts's header for
  // why arming this can never make airing depend on a console.
  const gate = createPreAirGate(options.hold);
  const airDelayS = options.airTiming?.delayS ?? 0;
  const airLeadInS = options.airTiming?.leadInS ?? 0;

  /** Cleared, but the delayed audience has not reached it: pulling it is not pulling something they saw. */
  function awaitingAir(targetId: string): boolean {
    try {
      return options.awaitingAir?.(targetId) === true;
    } catch (error) {
      onDefect(`[policy-engine] awaitingAir threw: ${String(error)}`);
      return false;
    }
  }

  /**
   * How long to hold an item that qualifies, ms. The default hold, shortened to the time
   * left before the delayed audience reaches the item's moment (`anchor + delay + lead_in`,
   * all media time — the same instant the overlay's air timing releases it at). Absorbed
   * by the delay normally; when analysis ran long it shrinks, and at zero the item gets no
   * hold at all rather than being made later by it. Pure arithmetic on numbers already in
   * hand; nothing here waits. With no delay it is the flat default, exactly as before.
   */
  function holdWindowMs(anchorMediaTs: MediaTs, nowMediaTs: MediaTs): number {
    if (airDelayS <= 0) return gate.hold_ms;
    const leftMs = (anchorMediaTs + airDelayS + airLeadInS - nowMediaTs) * 1000;
    return Math.min(gate.hold_ms, Math.max(0, Math.round(leftMs)));
  }

  /**
   * When an item cleared at `clearedAtMediaTs` actually appears on screen: the instant the
   * overlay's air timing releases it (`anchor + delay + lead_in`, an anchor ahead of the
   * clock taken as now, as air-timing.ts does), or the clearance itself when that moment has
   * passed or there is no delay. Media time throughout. Backs aired_duration_s, which is
   * time in front of the audience — not time since policy cleared it.
   */
  function onScreenFrom(anchorMediaTs: MediaTs, clearedAtMediaTs: MediaTs): MediaTs {
    if (airDelayS <= 0) return clearedAtMediaTs;
    return Math.max(clearedAtMediaTs, Math.min(anchorMediaTs, clearedAtMediaTs) + airDelayS + airLeadInS);
  }

  // Per-track kill state. killAll is implemented as "kill every track" plus
  // one producer.killed_all event, rather than a separate global flag — that
  // way reviveTrack (the only revival primitive the seam offers) already
  // undoes it one track at a time, with no second code path to keep in sync.
  const killedTracks = new Set<Track>();
  const killedAtMediaTs = new Map<Track, MediaTs>();

  /** Currently displayed. Cleared by veto and by kill. Backs onScreen(). */
  const displayed = new Map<string, AirInstruction>();
  /** Persistent aired history. Backs veto(). See AiredMemory's comment. */
  const airedRegistry = new Map<string, AiredMemory>();
  /** Correction-window bookkeeping. See VETO_REASON_WINDOW_MS's comment. */
  const vetoMemory = new Map<string, VetoMemory>();

  const airListeners = new Set<(instruction: AirInstruction) => void>();
  const retractListeners = new Set<(instruction: RetractInstruction) => void>();

  // ── Defensive helpers ────────────────────────────────────────────────────
  //
  // Rule 19 (§4.4) / acceptance 9: kill paths depend on nothing that can be
  // unavailable. Applied engine-wide rather than only inside killTrack/
  // killAll — a broken subscriber or a bus that has stopped accepting writes
  // must never stop an operator action from taking local effect, and must
  // never throw out of a public method. All local state mutation below
  // happens unconditionally, before any of these are called; these two only
  // guard the best-effort notification/logging side of things.

  function safeEmit<T extends EventType>(type: T, payload: PayloadFor<T>, mediaTs: MediaTs): void {
    try {
      bus.emit(type, payload, mediaTs);
    } catch (error) {
      onDefect(`[policy-engine] emit(${type}) failed: ${String(error)}`);
    }
  }

  function safeNotify<A>(listeners: Set<(arg: A) => void>, arg: A): void {
    for (const fn of [...listeners]) {
      try {
        fn(arg);
      } catch (error) {
        onDefect(`[policy-engine] listener threw: ${String(error)}`);
      }
    }
  }

  function emitDecision(
    targetId: string,
    track: Track,
    outcome: DecisionOutcome,
    confidence: number,
    thresholds: Thresholds,
    ts: MediaTs,
    auto: boolean,
    // §A: set only when this decision is for an item that sat in a pre-air hold
    // before airing. exactOptionalPropertyTypes forbids assigning `held_ms:
    // undefined` below, so absence is expressed by omitting the key entirely —
    // which is also exactly what DecisionPayload.held_ms's doc comment promises:
    // "Absent means it aired immediately."
    heldMs?: number,
    // Set only on an automatic retraction (retractAutomatic below).
    reason?: string,
    // A withdrawal of something the audience never saw (see DecisionPayload.seen_by_audience).
    unseen = false,
  ): void {
    const payload: DecisionPayload = {
      target_id: targetId,
      track,
      outcome,
      confidence,
      thresholds,
      auto,
      decided_at_media_ts: ts,
      ...(heldMs !== undefined ? { held_ms: heldMs } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(unseen ? { seen_by_audience: false as const } : {}),
    };
    safeEmit('decision', payload, ts);
  }

  // ── §5: defect handling ──────────────────────────────────────────────────
  //
  // Read defensively rather than assuming a shape — gish_gallop findings carry
  // a different payload than span findings, and both are read here the same
  // way. TS declares `confidence: number` on every payload type, but that is
  // a promise from the track, not a runtime guarantee; a track emitting an
  // unscored item is exactly the defect this function exists to catch.

  function readConfidence(
    payload: unknown,
    track: Track,
    targetId: string,
  ): { confidence: number; defect: boolean } {
    const raw = (payload as { confidence?: unknown } | null | undefined)?.confidence;

    if (typeof raw !== 'number' || Number.isNaN(raw)) {
      onDefect(
        `[policy-engine] ${track} item ${targetId} arrived with no confidence — treating as 0, suppressing (§5)`,
      );
      return { confidence: 0, defect: true };
    }
    if (raw < 0 || raw > 1) {
      const clamped = Math.min(1, Math.max(0, raw));
      onDefect(
        `[policy-engine] ${track} item ${targetId} confidence ${raw} outside 0-1 — clamped to ${clamped} (§5)`,
      );
      return { confidence: clamped, defect: true };
    }
    return { confidence: raw, defect: false };
  }

  // ── §4.1: policy evaluation ──────────────────────────────────────────────

  function evaluate(event: Envelope<AirableEventType>): void {
    const track = TRACK_OF_EVENT[event.type];
    // §5 "threshold changed mid-flight": snapshot the policy the instant the
    // item enters the engine. Everything below reads only this local
    // reference, never the `policies` map again — so a setThreshold call
    // from anywhere, including a listener synchronously invoked by this very
    // evaluation, can never retroactively change this item's outcome.
    const policy = policies.get(track)!;
    const targetId = event.id;
    const ts = bus.clock.now();
    const thresholds: Thresholds = { air: policy.air_threshold, suppress: policy.suppress_threshold };

    const { confidence } = readConfidence(event.payload, track, targetId);

    // Rule 5: a disabled track (via policy) or a killed track (via the
    // console's killTrack/killAll) suppresses everything and emits `killed`
    // decisions, not `suppressed` ones. `auto: true` — this is the engine
    // auto-applying an already-established state to a new arrival, not a
    // fresh operator click for this specific item.
    if (killedTracks.has(track) || !policy.enabled) {
      emitDecision(targetId, track, 'killed', confidence, thresholds, ts, true);
      return;
    }

    let outcome: DecisionOutcome;
    let marked: boolean;
    if (confidence >= policy.air_threshold) {
      outcome = 'aired';
      marked = false;
    } else if (confidence >= policy.suppress_threshold) {
      outcome = 'aired_marked';
      marked = true;
    } else {
      outcome = 'suppressed';
      marked = false;
    }

    if (outcome === 'suppressed') {
      // Rule 4: suppressed items are still logged. Never held — there is
      // nothing to hold back from an item that was never going to air.
      emitDecision(targetId, track, outcome, confidence, thresholds, ts, true);
      return;
    }

    // ── §A/§B: pre-air hold ───────────────────────────────────────────────
    //
    // Only reachable for 'aired' / 'aired_marked' outcomes. gate.shouldHold is a
    // pure function of (track, event) — see pre-air.ts — so this is a plain
    // branch, not a queue: qualifying items take the hold path below and
    // non-qualifying items fall through to the exact same immediate-air code
    // that ran before this feature existed, with held_ms simply absent.
    //
    // A qualifying item whose moment is already here (holdWindowMs = 0, only possible
    // with a delay) takes the immediate path too: a hold would only make it later.
    const qualifies = gate.shouldHold(track, event);
    const holdMs = qualifies ? holdWindowMs(event.media_ts, ts) : 0;
    if (qualifies && (holdMs > 0 || airDelayS <= 0)) {
      // No decision emitted yet, no display, no airListener notification — all
      // of that happens in releaseHeld() below, unconditionally, when the timer
      // fires. gate.hold() arms that timer and returns synchronously; nothing
      // here waits on it.
      gate.hold({ targetId, track, event, confidence, thresholds, marked, heldAtMediaTs: ts, holdMs }, () =>
        releaseHeld(targetId, track, event, outcome, marked, confidence, thresholds, ts, holdMs),
      );
      return;
    }

    emitDecision(targetId, track, outcome, confidence, thresholds, ts, true);
    const instruction: AirInstruction = { event, track, marked, thresholds, confidence };
    displayed.set(targetId, instruction);
    airedRegistry.set(targetId, { track, aired_at_media_ts: onScreenFrom(event.media_ts, ts), confidence, thresholds });
    safeNotify(airListeners, instruction);
  }

  bus.onAny(AIRABLE_EVENT_TYPES, evaluate);

  /**
   * The hold's onRelease callback (§A). Runs when gate's timer fires — which is
   * unconditional, per this file's header — never as a result of anything
   * console-related. `decided_at_media_ts` uses `heldAtMediaTs` (the time this
   * item entered the engine and its policy was evaluated), matching how
   * thresholds are already snapshotted at entry (§5) rather than at whatever
   * later moment the outcome becomes visible; `held_ms` is what tells the log
   * this decision was delayed and by how long. `airedRegistry`'s own
   * `aired_at_media_ts` starts from the release-time clock reading instead (pushed
   * on to the delayed audience's moment by onScreenFrom), because that value backs
   * aired_duration_s for any later (post-air) veto, which must measure from when
   * the item actually appeared on screen.
   */
  function releaseHeld(
    targetId: string,
    track: Track,
    event: Envelope<AirableEventType>,
    outcome: DecisionOutcome,
    marked: boolean,
    confidence: number,
    thresholds: Thresholds,
    heldAtMediaTs: MediaTs,
    holdMs: number,
  ): void {
    emitDecision(targetId, track, outcome, confidence, thresholds, heldAtMediaTs, true, holdMs);
    const instruction: AirInstruction = { event, track, marked, thresholds, confidence };
    displayed.set(targetId, instruction);
    airedRegistry.set(targetId, { track, aired_at_media_ts: onScreenFrom(event.media_ts, bus.clock.now()), confidence, thresholds });
    safeNotify(airListeners, instruction);
  }

  // ── §4.3: veto ────────────────────────────────────────────────────────────

  function veto(
    targetId: string,
    reason: VetoReasonCode | null = null,
    note: string | null = null,
  ): boolean {
    const ts = bus.clock.now();

    // ── §B: pre-air veto ──────────────────────────────────────────────────
    //
    // The item is still inside its hold window and has never aired: gate.cancel
    // both stops the pending release (so releaseHeld() will never run for this
    // target) and returns what was held. This is the operator's ONE way to
    // preempt the timer; absent this call the hold fires regardless (§A/§B —
    // this file's header).
    const held = gate.cancel(targetId);
    if (held) {
      emitDecision(targetId, held.track, 'vetoed', held.confidence, held.thresholds, ts, false);
      safeEmit(
        'producer.vetoed',
        {
          target_id: targetId,
          reason_code: reason,
          note,
          // The zero is the record: this item never aired, caught inside the
          // hold window, distinct from a positive aired_duration_s on an item
          // the operator pulled off screen after it was already visible.
          aired_duration_s: 0,
          vetoed_at_media_ts: ts,
        },
        ts,
      );
      // Deliberately no safeNotify to airListeners or retractListeners: the
      // overlay was never told this item existed (releaseHeld() never ran), so
      // there is nothing to retract and no "reaches no overlay listener" case
      // to violate.
      vetoMemory.set(targetId, {
        track: held.track,
        aired_duration_s: 0,
        vetoed_at_media_ts: ts,
        vetoed_at_wall_ms: nowMs(),
      });
      return true;
    }

    // ── Correction window (§3.4) ──────────────────────────────────────────
    //
    // Applies whether the original veto was pre-air (above — never touched
    // airedRegistry) or post-air (below). Checked before the airedRegistry
    // lookup so a reason supplied after a pre-air veto is not mistaken for "an
    // unknown target" just because that target never aired.
    if (vetoMemory.has(targetId)) {
      const prior = vetoMemory.get(targetId)!;
      // Rule 13: a veto cannot be undone — this branch only ever records a
      // reason correction, never re-airs or re-retracts anything.
      if (reason !== null && nowMs() - prior.vetoed_at_wall_ms <= VETO_REASON_WINDOW_MS) {
        safeEmit(
          'producer.vetoed',
          {
            target_id: targetId,
            reason_code: reason,
            note,
            aired_duration_s: prior.aired_duration_s,
            vetoed_at_media_ts: prior.vetoed_at_media_ts,
          },
          ts,
        );
        return true;
      }
      return false; // window closed, or nothing new to record
    }

    // ── Post-air veto (§4.3) ──────────────────────────────────────────────
    const memory = airedRegistry.get(targetId);
    if (!memory) return false; // never aired, never held, never vetoed — nothing to veto

    // First veto for this target. Immediate — rule 11, never blocks on a
    // reason — rule 14.
    //
    // Still waiting for its moment in the overlay's queue: the audience never saw it, so
    // it was on screen for zero seconds, whatever the clock says since it cleared policy.
    const unseen = awaitingAir(targetId);
    const airedDurationS = unseen ? 0 : Math.max(0, ts - memory.aired_at_media_ts);
    displayed.delete(targetId); // rule 12: leaves the scoreboard via this decision

    emitDecision(targetId, memory.track, 'vetoed', memory.confidence, memory.thresholds, ts, false, undefined, undefined, unseen);
    safeEmit(
      'producer.vetoed',
      {
        target_id: targetId,
        reason_code: reason,
        note,
        aired_duration_s: airedDurationS,
        vetoed_at_media_ts: ts,
      },
      ts,
    );
    safeNotify(retractListeners, { target_id: targetId, track: memory.track, reason: 'vetoed' });

    vetoMemory.set(targetId, {
      track: memory.track,
      aired_duration_s: airedDurationS,
      vetoed_at_media_ts: ts,
      vetoed_at_wall_ms: nowMs(),
    });
    return true;
  }

  // ── Automatic retraction ──────────────────────────────────────────────────
  //
  // A track discovering that something it already produced is wrong (a rhetoric finding
  // whose target speaker was reassigned) must be able to pull it — and the record must
  // not say a person did. veto() is the operator's call: `auto: false`, plus a
  // `producer.vetoed` event whose whole meaning is "a human pulled this". Routing a
  // system correction through it put the system's decisions in the operator's name.
  //
  // Same on-screen effect as veto(); recorded as a `vetoed` decision with `auto: true`
  // and a reason, no `producer.vetoed`. The item is also dropped from airedRegistry, so
  // a later operator veto of something already withdrawn is a no-op rather than a
  // second removal.
  function retractAutomatic(targetId: string, reason: string, unseen = false): boolean {
    const ts = bus.clock.now();

    const held = gate.cancel(targetId);
    if (held) {
      emitDecision(targetId, held.track, 'vetoed', held.confidence, held.thresholds, ts, true, undefined, reason);
      return true;
    }

    const instruction = displayed.get(targetId);
    if (!instruction) return false; // never aired, already withdrawn, or already killed
    displayed.delete(targetId);
    airedRegistry.delete(targetId);
    emitDecision(
      targetId,
      instruction.track,
      'vetoed',
      instruction.confidence,
      instruction.thresholds,
      ts,
      true,
      undefined,
      reason,
      unseen || awaitingAir(targetId),
    );
    safeNotify(retractListeners, { target_id: targetId, track: instruction.track, reason: 'vetoed' });
    return true;
  }

  // ── §4.4: kill switches ──────────────────────────────────────────────────
  //
  // Rule 19: no I/O, no async, no external state — every statement here is a
  // Set/Map mutation or a `safeEmit`/`safeNotify` call, both of which are
  // synchronous and cannot throw out of this function. Nothing here is
  // reachable only through the console, the ASR connection, or the session
  // store, so none of their failures can block a kill.

  function clearDisplayedFor(track: Track | null, ts: MediaTs): void {
    for (const [targetId, instruction] of [...displayed]) {
      if (track !== null && instruction.track !== track) continue;
      displayed.delete(targetId);
      emitDecision(
        targetId,
        instruction.track,
        'killed',
        instruction.confidence,
        instruction.thresholds,
        ts,
        false, // this specific removal is the direct result of the operator's call
        undefined,
        undefined,
        awaitingAir(targetId),
      );
      safeNotify(retractListeners, { target_id: targetId, track: instruction.track, reason: 'killed' });
    }
  }

  // §A/§B: an item waiting out its hold when the operator kills its track (or
  // everything) must not go on to air. gate.clear() cancels the pending timers
  // before they can fire — the same synchronous cancel veto() uses — and
  // returns what was cleared so each gets a `killed` decision, same as an
  // already-displayed item does in clearDisplayedFor. No held_ms (rule: it
  // never aired) and no overlay notification (the overlay was never told it
  // existed).
  function clearHeldFor(track: Track | null, ts: MediaTs): void {
    const removed: HeldItem[] = gate.clear(track === null ? undefined : (item) => item.track === track);
    for (const item of removed) {
      emitDecision(item.target_id, item.track, 'killed', item.confidence, item.thresholds, ts, false);
    }
  }

  function killTrack(track: Track): void {
    if (killedTracks.has(track)) return; // idempotent — avoid clobbering killedAtMediaTs
    const ts = bus.clock.now();
    killedTracks.add(track);
    killedAtMediaTs.set(track, ts);
    clearDisplayedFor(track, ts);
    clearHeldFor(track, ts);
    safeEmit('producer.track_killed', { track }, ts);
  }

  function reviveTrack(track: Track): void {
    if (!killedTracks.has(track)) return; // nothing to revive
    const ts = bus.clock.now();
    const killedAt = killedAtMediaTs.get(track) ?? ts;
    killedTracks.delete(track);
    killedAtMediaTs.delete(track);
    // Rule 17: items suppressed while killed are not replayed — trivially
    // true, since evaluate() never buffered them anywhere; it only emitted a
    // `killed` decision and returned.
    safeEmit('producer.track_revived', { track, duration_s: Math.max(0, ts - killedAt) }, ts);
  }

  function killAll(): void {
    // §5: killAll while already killed is a no-op, not an error.
    if (TRACKS.every((t) => killedTracks.has(t))) return;
    const ts = bus.clock.now();
    for (const t of TRACKS) {
      if (killedTracks.has(t)) continue;
      killedTracks.add(t);
      killedAtMediaTs.set(t, ts);
    }
    clearDisplayedFor(null, ts);
    clearHeldFor(null, ts);
    safeEmit('producer.killed_all', {}, ts);
  }

  // ── §4.5: threshold adjustment ───────────────────────────────────────────

  function setThreshold(track: Track, air: number, suppress: number): boolean {
    // Rule 23 / §5: air_threshold must be greater than suppress_threshold.
    // Reject invalid pairs, keep the previous values in force, signal so the
    // console can alert (onDefect is that signal here).
    if (!Number.isFinite(air) || !Number.isFinite(suppress) || air <= suppress) {
      onDefect(
        `[policy-engine] rejected threshold pair for ${track}: air=${air} suppress=${suppress} (air must be > suppress)`,
      );
      return false;
    }
    const current = policies.get(track)!;
    const from: Thresholds = { air: current.air_threshold, suppress: current.suppress_threshold };
    const to: Thresholds = { air, suppress };
    // Rule 21: forward only. Replacing the map entry does not touch any item
    // already evaluated — evaluate() only ever read `policy` into a local
    // const, never held a reference to the map entry itself.
    policies.set(track, { ...current, air_threshold: air, suppress_threshold: suppress });
    safeEmit('producer.threshold_changed', { track, from, to }, bus.clock.now());
    return true;
  }

  // ── Facade ────────────────────────────────────────────────────────────────

  return {
    policyFor(track) {
      return { ...policies.get(track)! };
    },
    onAir(fn) {
      airListeners.add(fn);
      return () => airListeners.delete(fn);
    },
    onRetract(fn) {
      retractListeners.add(fn);
      return () => retractListeners.delete(fn);
    },
    veto,
    retractAutomatic,
    killTrack,
    reviveTrack,
    killAll,
    setThreshold,
    onScreen() {
      return Array.from(displayed.values());
    },
    heldItems() {
      return gate.list();
    },
  };
}
