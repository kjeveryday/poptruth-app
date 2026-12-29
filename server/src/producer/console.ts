// ── Producer operator console (prds/producer-controls.md §3.5, §4.7) ──────────
//
// Non-goals / scope boundary:
//   - This component is NEVER in the live path. §6: "Console availability: Not
//     required for airing. The system runs unattended." Acceptance 4 and 13
//     exist specifically to prove this file can be entirely absent, or torn
//     down and rebuilt mid-session, with zero effect on what airs — see
//     console.test.ts for both proofs. Nothing on the live path (the policy
//     engine, the bus, any track) ever imports from this file or calls into it.
//   - `veto` / `killTrack` / `reviveTrack` / `killAll` / `setThreshold` are NOT
//     reimplemented here. Each is a one-line delegation to the injected
//     PolicyEngine (server/src/producer/policy-engine.ts, owned by another
//     agent — coded against here only via the PolicyEngine interface in
//     types.ts, which this file does not edit). This file adds operator
//     attribution and a read-only snapshot on top; it holds no threshold logic,
//     no on-screen-item logic, and no duplicate copy of kill state — see
//     `snapshot()`, which derives `killed_tracks`/`all_killed` from
//     `policyFor()` on every call rather than caching a local copy.
//   - Session start/stop, roster editing, and speaker reassignment are proxied
//     verbatim to the live event feed's Control API
//     (server/src/feed/session/control.ts). `session` below IS the injected
//     `SessionControl` — not a wrapper, not a re-export with different
//     signatures. Same rule: no session-lifecycle logic lives here.
//   - Driving OBS is optional (rule 30) and this file has no obs-websocket
//     dependency — see `ObsController`. When absent, the console still records
//     feed-visibility state correctly; the operator flips the physical scene by
//     hand.
//   - No HTTP transport. This instance's own state (feed toggle, action log) lives
//     only in process memory for its lifetime — it holds no database connection and
//     runs no queries beyond the one optional read at construction (see `record`
//     below). Wiring this to a real operator UI is someone else's job.
//   - The optional `record` reader used to rebuild the feed segment log at
//     construction (defect 2, §4.7 rule 29) is read-only and satisfied by a narrow
//     structural slice of `EventLogStore` — this file has no dependency on the
//     concrete store (`SqliteEventLogStore`, owned by another agent in
//     server/src/record/). A console given no reader, or a reader that returns no
//     events, behaves exactly as before: it starts with one open segment.

import type { SessionBus } from '../core/bus.ts';
import { TRACKS } from '../core/envelope.ts';
import type { Envelope, MediaTs, Track, VetoReasonCode } from '../core/envelope.ts';
import type { SessionControl } from '../feed/session/control.ts';
import type { EventLogStore } from '../record/types.ts';
import type {
  ConsoleSnapshot,
  FeedSegment,
  OperatorAlert,
  PolicyEngine,
  TrackPolicy,
} from './types.ts';

// ── OBS integration (rule 30) ────────────────────────────────────────────────
//
// Optional. No obs-websocket dependency anywhere in this file — this interface
// is the entire seam. "When it is not available, the operator switches the
// scene manually and the console records the state" (rule 30): every code path
// in setFeedVisible below records state and emits the layout event BEFORE it
// ever touches `obs`, so an absent, slow, or throwing OBS controller can never
// stop the state change from being recorded.

export interface ObsController {
  /** Best-effort. Failure here (thrown or rejected) is swallowed — OBS is a
   *  convenience, not a dependency. */
  setSceneVisible(visible: boolean): void | Promise<void>;
}

// ── Bus dependency — narrow: emit + seq + clock + sessionId only ───────────
//
// `sessionId` was added for defect 2: rebuilding the segment log needs to know
// which session's `producer.feed_toggled` history to replay. It is a plain
// readonly field on SessionBus already — picking it adds no behavior.

export type ConsoleBusSource = Pick<SessionBus, 'emit' | 'seq' | 'clock' | 'sessionId'> &
  // Optional: with it, the console learns which tracks are killed from the engine's own
  // durable `producer.*` events (see `snapshot()`); without it, it falls back to
  // `policyFor().enabled`, which is all a test double can offer.
  Partial<Pick<SessionBus, 'on'>>;

// ── Feed segment log reader (defect 2, §4.7 rule 29) ────────────────────────
//
// Narrow on purpose — satisfied by EventLogStore (server/src/record/types.ts) but
// this file depends on nothing beyond the one method it actually calls, exactly
// like AlertBusSource in alerts.ts picks only `on` from SessionBus. A type-only
// import of EventLogStore costs nothing at runtime; there is no import of the
// concrete SqliteEventLogStore anywhere in this file.

export type FeedSegmentReader = Pick<EventLogStore, 'getEvents'>;

// ── Action attribution (§5: "two operators connected → both may act, last
//    write wins, every action attributed") ─────────────────────────────────
//
// There is no locking anywhere in this file, on purpose: every method below is
// a plain, synchronous, immediately-applied call straight through to the
// engine or the feed control API. Whichever call physically happens last IS
// the last write — that is what "last write wins" means for a control plane
// with no queue. `actionLog()` is the attribution trail proving who did what.

export type ConsoleOp =
  | 'veto'
  | 'killTrack'
  | 'reviveTrack'
  | 'reviveAll'
  | 'killAll'
  | 'setThreshold'
  | 'setFeedVisible'
  // Operator actions that are not delegated through this file but belong in the same
  // attribution trail (producer/control-actions.ts records them via `note`).
  | 'pin'
  | 'unpin'
  | 'correctVerdict'
  | 'reassignSpeaker'
  | 'swapSpeakers'
  | 'confirmSpeakerLabels'
  | 'setScene'
  | 'undo';

export interface ConsoleActionRecord {
  operator_id: string;
  op: ConsoleOp;
  detail: string;
  at_media_ts: MediaTs;
}

// ── Console ───────────────────────────────────────────────────────────────────

export interface OperatorConsoleOptions {
  policyEngine: PolicyEngine;
  sessionControl: SessionControl;
  bus: ConsoleBusSource;
  obs?: ObsController;
  /** Supplies ConsoleSnapshot.active_alerts. Optional — a console with no alert
   *  manager wired simply reports none. */
  alerts?: { activeAlerts(): OperatorAlert[] };
  /** The seq this console (or a prior instance) last observed before being torn
   *  down. Pass the value returned by that instance's `destroy()` to compute
   *  `missed_since_seq` on reconnect (§5, acceptance 13). Omit or pass `null` on
   *  first connect. */
  lastSeenSeq?: number | null;
  /** Feed visibility default for a session with no toggle history at all — a brand
   *  new session, or a `record` reader that returns zero `producer.feed_toggled`
   *  events. Ignored whenever the rebuild below finds at least one prior flip: the
   *  rebuilt state wins, even when it disagrees with this default (§5, "Console
   *  disconnects mid-event" / defect 2's disagreeing-default case). */
  initialFeedVisible?: boolean;
  /** Optional reader for rebuilding the feed segment log from durable history on
   *  construction (defect 2). The `producer.feed_toggled` events it returns ARE the
   *  segment log — this console's job is to replay them, not to invent new data.
   *  Omit for a fresh session, or when persistence doesn't matter for the caller:
   *  construction never fails because this is absent, slow, or throws (same posture
   *  as `obs` below) — a failing or missing reader just leaves the console starting
   *  with a single open segment, exactly as before defect 2 was fixed. */
  record?: FeedSegmentReader;
  now?: () => number;
}

export interface OperatorConsole {
  // §3.5 — delegate to PolicyEngine, attribution only.
  veto(operatorId: string, targetId: string, reason?: VetoReasonCode | null, note?: string | null): boolean;
  killTrack(operatorId: string, track: Track): void;
  reviveTrack(operatorId: string, track: Track): void;
  killAll(operatorId: string): void;
  /** The missing counterpart of `killAll`. A console-side convenience, not a new engine
   *  primitive: it is `reviveTrack` for every track, exactly as design/CONSOLE-NOTES.md
   *  describes for the mock's "Revive all tracks" button. */
  reviveAll(operatorId: string): void;
  setThreshold(operatorId: string, track: Track, air: number, suppress: number): boolean;

  /** Appends to the attribution trail for an action performed elsewhere. */
  note(operatorId: string, op: ConsoleOp, detail: string): void;

  // §4.7 — owned here.
  setFeedVisible(operatorId: string, visible: boolean): void;
  feedVisible(): boolean;
  feedSegments(): readonly FeedSegment[];

  // §3.5 — the live event feed's Control API, forwarded verbatim (identity, not
  // a wrapper: `console.session === opts.sessionControl`).
  readonly session: SessionControl;

  snapshot(): ConsoleSnapshot;
  actionLog(): readonly ConsoleActionRecord[];

  /** Tear down. Returns the seq observed at the moment of teardown so the next
   *  instance (constructed later, possibly by a different process) can pass it
   *  as `lastSeenSeq` and report what it missed (§5, acceptance 13). Destroying
   *  a console has no effect on the bus, the engine, or the feed — there is
   *  nothing to roll back, because nothing here was ever load-bearing. */
  destroy(): { lastSeq: number };
}

// ── Feed segment log rebuild (defect 2, §4.7 rule 29) ───────────────────────
//
// Pure function, no console state, so it is independently testable and so the
// construction path above stays a straight-line read of its result.
//
// `producer.feed_toggled` events only exist for actual flips — the no-op guard in
// `setFeedVisible` below never emits one for a toggle to the current state — so the
// log has no direct record of the state BEFORE the very first flip in a session's
// history. That state is recovered by inference: a flip's `payload.visible` is the
// state AFTER it, so the state before must be its negation. That opening segment's
// start time is approximated as media_ts 0 (session media start — the earliest a
// segment could possibly have begun) with the first flip's own wall_clock as the
// closest available anchor, since no earlier wall-clock reading exists in the log
// for feed visibility specifically. Every OTHER boundary is exact: each segment's
// `to_*` fields come straight from the flip that closed it, and the final segment
// is always left open (`to_media_ts: null`, `to_wall_clock: null`) — it represents
// whatever is still true right now.
function rebuildFeedSegments(
  toggles: readonly Envelope<'producer.feed_toggled'>[],
  fallback: { visible: boolean; mediaTs: MediaTs; wallClock: string },
): { visible: boolean; segments: FeedSegment[] } {
  const first = toggles[0];
  if (!first) {
    // No history at all — brand new session, or a reader with nothing recorded for
    // this session_id. Exactly the pre-defect-2 behavior: one open segment, now.
    return {
      visible: fallback.visible,
      segments: [
        {
          visible: fallback.visible,
          from_media_ts: fallback.mediaTs,
          to_media_ts: null,
          from_wall_clock: fallback.wallClock,
          to_wall_clock: null,
        },
      ],
    };
  }

  const segments: FeedSegment[] = [];
  let openVisible = !first.payload.visible;
  let openMediaTs: MediaTs = 0;
  let openWallClock = first.payload.wall_clock;

  for (const toggle of toggles) {
    segments.push({
      visible: openVisible,
      from_media_ts: openMediaTs,
      to_media_ts: toggle.media_ts,
      from_wall_clock: openWallClock,
      to_wall_clock: toggle.payload.wall_clock,
    });
    openVisible = toggle.payload.visible;
    openMediaTs = toggle.media_ts;
    openWallClock = toggle.payload.wall_clock;
  }

  // The state after the last recorded flip is current — leave it open rather than
  // closing it at reconnect time, per "handle the reconstruction case where the
  // last recorded state disagrees with the console's default": the console must
  // come up believing whatever the log says, not resetting to `fallback.visible`.
  segments.push({
    visible: openVisible,
    from_media_ts: openMediaTs,
    to_media_ts: null,
    from_wall_clock: openWallClock,
    to_wall_clock: null,
  });

  return { visible: openVisible, segments };
}

export function createOperatorConsole(opts: OperatorConsoleOptions): OperatorConsole {
  const nowMs = opts.now ?? Date.now;
  const bus = opts.bus;
  const actions: ConsoleActionRecord[] = [];

  function record(operatorId: string, op: ConsoleOp, detail: string): void {
    actions.push({ operator_id: operatorId, op, detail, at_media_ts: bus.clock.now() });
  }

  // ── §5 / acceptance 13: missed_since_seq ────────────────────────────────
  //
  // Computed once, at construction, from whatever the caller says this
  // session's console last saw. `bus.seq` is read directly (SessionBus already
  // exposes it) rather than by re-deriving it from a subscription — the console
  // does not need to have witnessed every event to know how many it missed.

  const seqAtConnect = bus.seq;
  const missedSinceSeq =
    opts.lastSeenSeq != null && seqAtConnect > opts.lastSeenSeq ? seqAtConnect - opts.lastSeenSeq : null;

  // ── §4.7 feed toggle state (rules 27–30) ────────────────────────────────
  //
  // "The console holds the authoritative feed on/off state" (rule 27). §5's
  // "no overlay connected" case is handled structurally by
  // ConsoleSnapshot.feed_visible being readable at any time — an overlay that
  // connects late reads current state directly, it does not need to have caught
  // the toggle event.
  //
  // Defect 2 fix: `producer.feed_toggled` is already a durable bus event, and the
  // session record already persists every bus event verbatim — no data was ever
  // actually lost when a console instance died, this file just never read it back.
  // When `opts.record` is supplied, construction replays this session's
  // `producer.feed_toggled` history and rebuilds `segments` / `visible` from it
  // instead of starting fresh, so a reconnecting console comes up believing
  // whatever the log says actually happened — including disagreeing with
  // `initialFeedVisible` if the feed was last toggled to the opposite of that
  // default before the prior console died. See `rebuildFeedSegments` below for
  // how the open/closed boundary and the "state before the very first flip"
  // gap are handled. A missing `record`, or one with no history for this session,
  // falls back to exactly the pre-defect-2 behavior: one open segment starting now.

  const connectMediaTs = bus.clock.now();
  const connectWallClock = new Date(nowMs()).toISOString();

  let priorToggles: Envelope<'producer.feed_toggled'>[] = [];
  if (opts.record) {
    try {
      priorToggles = opts.record
        .getEvents(bus.sessionId, { type: 'producer.feed_toggled' })
        .filter((e): e is Envelope<'producer.feed_toggled'> => e.type === 'producer.feed_toggled');
    } catch {
      // Never let a broken or unavailable reader stop construction — see the
      // `record` option's doc comment. Falls through to the empty-history path.
      priorToggles = [];
    }
  }

  const rebuilt = rebuildFeedSegments(priorToggles, {
    visible: opts.initialFeedVisible ?? true,
    mediaTs: connectMediaTs,
    wallClock: connectWallClock,
  });

  let visible = rebuilt.visible;
  const segments: FeedSegment[] = rebuilt.segments;

  function setFeedVisible(operatorId: string, next: boolean): void {
    if (next === visible) return; // toggling to the current state is not a flip

    const mediaTs = bus.clock.now();
    const wallClock = new Date(nowMs()).toISOString();

    // Rule 29: every flip is written to the segment log with BOTH timebases —
    // this is a legal-exposure feature (a takedown must map back to a specific
    // stream and window), so both fields are set unconditionally before
    // anything else below runs.
    const open = segments[segments.length - 1];
    if (open) {
      open.to_media_ts = mediaTs;
      open.to_wall_clock = wallClock;
    }
    segments.push({
      visible: next,
      from_media_ts: mediaTs,
      to_media_ts: null,
      from_wall_clock: wallClock,
      to_wall_clock: null,
    });
    visible = next;

    // Rule 28: emit the layout event so the overlay recomposes rather than
    // leaving a hole. Emitted unconditionally, whether or not an overlay is
    // currently subscribed — §5's "no overlay connected" row is satisfied by
    // `visible`/`segments` above already being updated by this point, which
    // `snapshot().feed_visible` exposes to whatever connects later.
    bus.emit('producer.feed_toggled', { visible: next, wall_clock: wallClock });

    // Rule 30: OBS is optional and best-effort. State above is already
    // committed, so nothing past this point can undo the recorded toggle.
    if (opts.obs) {
      try {
        const result = opts.obs.setSceneVisible(next);
        if (result && typeof (result as Promise<void>).then === 'function') {
          (result as Promise<void>).catch(() => {
            // OBS is optional; a rejection here is not this console's failure.
          });
        }
      } catch {
        // Same reasoning, synchronous throw.
      }
    }

    record(operatorId, 'setFeedVisible', `feed ${next ? 'shown' : 'hidden'} at ${wallClock}`);
  }

  // ── §3.5 — pure delegation to PolicyEngine ──────────────────────────────

  function veto(
    operatorId: string,
    targetId: string,
    reason: VetoReasonCode | null = null,
    note: string | null = null,
  ): boolean {
    const result = opts.policyEngine.veto(targetId, reason, note);
    record(operatorId, 'veto', `${targetId} reason=${reason ?? 'null'} accepted=${result}`);
    return result;
  }

  function killTrack(operatorId: string, track: Track): void {
    opts.policyEngine.killTrack(track);
    record(operatorId, 'killTrack', track);
  }

  function reviveTrack(operatorId: string, track: Track): void {
    opts.policyEngine.reviveTrack(track);
    record(operatorId, 'reviveTrack', track);
  }

  function killAll(operatorId: string): void {
    opts.policyEngine.killAll();
    record(operatorId, 'killAll', 'all tracks');
  }

  function reviveAll(operatorId: string): void {
    for (const t of TRACKS) opts.policyEngine.reviveTrack(t);
    record(operatorId, 'reviveAll', 'all tracks');
  }

  function setThreshold(operatorId: string, track: Track, air: number, suppress: number): boolean {
    const result = opts.policyEngine.setThreshold(track, air, suppress);
    record(operatorId, 'setThreshold', `${track} air=${air} suppress=${suppress} accepted=${result}`);
    return result;
  }

  // ── Kill state ───────────────────────────────────────────────────────────
  //
  // The real engine does NOT flip `policyFor(t).enabled` when a track is killed — it
  // keeps a separate killed set that no getter exposes — so deriving "killed" from
  // `enabled` alone (all a test double has) reports a killed track as alive, and the
  // operator page would show a green track that is in fact dark. The engine does emit
  // `producer.track_killed` / `killed_all` / `track_revived` for every change, durably
  // and in order, so when the bus can be subscribed to this follows those. It is a
  // read of the engine's own announcements, not a second source of truth: nothing
  // here ever decides a track is killed.
  const killedByEvent = new Set<Track>();
  const unsubscribes: Array<() => void> = [];

  // A console built after kills already happened (acceptance 13: torn down and rebuilt
  // mid-session) replays them from the durable record, the same way it rebuilds the
  // feed segment log. A missing or failing reader leaves the set empty, as before.
  if (opts.record) {
    try {
      const history = (['producer.track_killed', 'producer.killed_all', 'producer.track_revived'] as const)
        .flatMap((type) => opts.record!.getEvents(bus.sessionId, { type }))
        .sort((a, b) => a.seq - b.seq);
      for (const e of history) {
        if (e.type === 'producer.track_killed') killedByEvent.add((e as Envelope<'producer.track_killed'>).payload.track);
        else if (e.type === 'producer.killed_all') TRACKS.forEach((t) => killedByEvent.add(t));
        else if (e.type === 'producer.track_revived') killedByEvent.delete((e as Envelope<'producer.track_revived'>).payload.track);
      }
    } catch {
      // Same posture as the feed-toggle rebuild above: never stop construction.
    }
  }
  if (opts.bus.on) {
    unsubscribes.push(
      opts.bus.on('producer.track_killed', (e) => void killedByEvent.add(e.payload.track)),
      opts.bus.on('producer.killed_all', () => void TRACKS.forEach((t) => killedByEvent.add(t))),
      opts.bus.on('producer.track_revived', (e) => void killedByEvent.delete(e.payload.track)),
    );
  }

  // ── Snapshot ─────────────────────────────────────────────────────────────
  //
  // Every field is derived fresh from the engine (or from this file's own
  // feed-toggle state) on every call — no cached copy of engine state exists
  // here to drift out of sync with it.

  function snapshot(): ConsoleSnapshot {
    const policies = {} as Record<Track, TrackPolicy>;
    const killed: Track[] = [];
    for (const t of TRACKS) {
      const p = opts.policyEngine.policyFor(t);
      policies[t] = p;
      if (!p.enabled || killedByEvent.has(t)) killed.push(t);
    }
    return {
      policies,
      killed_tracks: killed,
      all_killed: killed.length === TRACKS.length,
      feed_visible: visible,
      active_alerts: opts.alerts?.activeAlerts() ?? [],
      on_screen: opts.policyEngine.onScreen(),
      missed_since_seq: missedSinceSeq,
    };
  }

  function destroy(): { lastSeq: number } {
    for (const off of unsubscribes.splice(0)) off();
    return { lastSeq: bus.seq };
  }

  return {
    veto,
    killTrack,
    reviveTrack,
    killAll,
    reviveAll,
    setThreshold,
    note: record,
    setFeedVisible,
    feedVisible: () => visible,
    feedSegments: () => segments,
    session: opts.sessionControl,
    snapshot,
    actionLog: () => actions,
    destroy,
  };
}

