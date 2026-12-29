// ── Producer alerts — operator alert manager (prds/producer-controls.md §4.6) ──
//
// Non-goals / scope boundary:
//   - This component is NEVER in the live path. CLAUDE.md non-negotiable 2: the
//     operator is an eject button, not an approver, and "the system runs
//     correctly with the console closed." Rule 24: "Alerts never block
//     anything." This file has no reference to the PolicyEngine, the overlay, or
//     any track — it cannot call kill, veto, or anything that changes what airs,
//     because it is not given the means to. Raising or clearing an alert is a
//     pure side effect on this module's own in-memory state.
//   - Rule 25 / §5 "track dies without a kill": a track erroring repeatedly or
//     falling silent is ALERT ONLY. Do not add a kill call here — ever. "A quiet
//     stretch of debate looks identical to a dead track," so this file is
//     deliberately imprecise in the direction of false alarms, never in the
//     direction of unattended action.
//   - Computing confidence, evaluating thresholds, and deciding what airs belong
//     to the policy engine (server/src/producer/policy-engine.ts, owned by
//     another agent). This file only listens to events that already happened.
//   - No HTTP, no persistence beyond in-memory history for the process
//     lifetime. Delivering alerts to an operator UI is the caller's problem —
//     this module exposes activeAlerts()/allAlerts()/onAlert() and nothing more.
//   - `reportTrackError` / `reportModelFailure` / `resolveModelFailure` used to be
//     direct methods on this manager — the only way a track pipeline could report a
//     failure, which meant the condition was visible live and never durably logged
//     (the raw event log IS the research export, prds/session-record.md §3.1). That
//     reporting now lives in track-events.ts's TrackEventReporter, which depends on
//     nothing but bus-emit access and so works with zero AlertManager or console in
//     existence. This file's bus dependency stays `Pick<SessionBus, 'on'>` — no
//     `emit` — and derives `track_silent` / `model_failure` purely by SUBSCRIBING to
//     the `track.error` / `model.degraded` / `model.restored` events that reporter
//     puts on the bus, the same way it already subscribes to `source.degraded` and
//     `record.gap_detected`, which are emitted by components it holds no reference to.
//
// All alert timestamps are MEDIA time (raised_at_media_ts / cleared_at_media_ts),
// per CLAUDE.md: "media_ts vs emitted_at is load-bearing... never emitted_at for
// display or ordering." Callers pass a `mediaNow` function — typically
// `bus.clock.now` — never Date.now.

import { randomUUID } from 'node:crypto';
import type { Envelope, MediaTs, Track } from '../core/envelope.ts';
import { TRACKS } from '../core/envelope.ts';
import type { SessionBus } from '../core/bus.ts';
import { TRACK_OF_EVENT, type AirableEventType } from './types.ts';
import type { AlertKind, AlertSeverity, OperatorAlert } from './types.ts';

// ── Narrow bus dependency ───────────────────────────────────────────────────
//
// Only `on` is needed — this manager is a pure subscriber, never an emitter.
// Structural (Pick<SessionBus, 'on'>, same pattern as feed/session/lifecycle.ts's
// LiveBusOpener/RerunBusOpener), so a fake bus in tests only has to implement one
// method instead of the full SessionBus surface, and so this file has no way to
// call `bus.emit` even by accident.

export type AlertBusSource = Pick<SessionBus, 'on'>;

// ── Injectable timer ─────────────────────────────────────────────────────────
//
// Silence and suppression-spike decay are evaluated on a poll, because neither
// condition has a bus event that announces "still nothing has happened." The
// poll cadence is wall-clock (how often we happen to check); the comparison
// inside each check is media time (what we're checking). The two are
// independent — polling twice as often does not change the threshold, only how
// quickly a breach is noticed.

export interface AlertTimer {
  /** Schedule fn to run every intervalMs. Returns a cancel function. */
  setInterval(fn: () => void, intervalMs: number): () => void;
}

/** Default: real wall-clock setInterval/clearInterval. */
export const wallClockAlertTimer: AlertTimer = {
  setInterval(fn, intervalMs) {
    const handle = setInterval(fn, intervalMs);
    return () => clearInterval(handle);
  },
};

// ── Tuned values — all initial values, none measured yet ───────────────────
//
// CLAUDE.md convention: "Pin, don't guess... where a value was chosen without
// data, it is labelled as an initial value and its tuning is an acceptance
// criterion." None of the numbers below have been run against a real session.

/**
 * Silence threshold (initial value). A watched track with zero output — no
 * `decision`, no raw `verdict`/`rhetoric.finding`/`context.bubble`, no
 * `pipeline.stage` — for this many seconds of MEDIA time is flagged
 * `track_silent`. 60s is a guess at "longer than an ordinary lull between
 * claims, shorter than a whole ad break" — §5 is explicit that a quiet stretch
 * of debate and a dead track look identical from here, so this knob trades off
 * false alarms against detection latency, not something that can be "solved"
 * without the recorded-session fixture called for in PRD §8.
 */
export const DEFAULT_SILENCE_THRESHOLD_S = 60;

/** Poll cadence for the silence/suppression-decay check. Wall-clock, not tuned
 *  against anything — just frequent enough that detection latency stays well
 *  under the silence threshold itself. */
export const DEFAULT_SILENCE_CHECK_INTERVAL_MS = 5_000;

/**
 * Repeated-track-error threshold (initial value). §4.6 rule 25 groups "a track
 * erroring repeatedly OR falling silent" under one AlertKind (`track_silent`) —
 * there is no separate kind for it. `consecutive` on an incoming `track.error` event
 * (stamped by track-events.ts's TrackEventReporter, which counts back-to-back
 * failures per track) is compared against this line; once it crosses, the same
 * `track_silent` alert is raised rather than waiting for the longer silence timeout.
 */
export const DEFAULT_TRACK_ERROR_RAISE_COUNT = 3;

/**
 * Suppression-spike heuristic (initial value): a rolling media-time window with
 * a raise/clear pair (hysteresis, so the alert doesn't flap right at the
 * boundary). `raiseCount` or more `suppressed` decisions for one track inside a
 * trailing `windowS` seconds of media time raises `suppression_spike`; it
 * clears once the count in that same trailing window falls to `clearCount` or
 * below. 5-in-120s (~1 every 24s) is a guess at "more suppressions than a
 * correctly-tuned track should produce," not a measurement — retune against the
 * recorded-session replay called for in PRD §8's fixtures.
 */
export interface SuppressionSpikeConfig {
  windowS: number;
  raiseCount: number;
  clearCount: number;
}

export const DEFAULT_SUPPRESSION_SPIKE: SuppressionSpikeConfig = {
  windowS: 120,
  raiseCount: 5,
  clearCount: 2,
};

// ── Manager ───────────────────────────────────────────────────────────────────

export interface AlertManagerOptions {
  bus: AlertBusSource;
  /** Current media time. Pass `bus.clock.now` (or equivalent) — never Date.now;
   *  see the file header. */
  mediaNow: () => MediaTs;
  /** Tracks watched for silence/error alerts. Defaults to all three. */
  tracks?: readonly Track[];
  timer?: AlertTimer;
  silenceThresholdS?: number;
  silenceCheckIntervalMs?: number;
  trackErrorRaiseCount?: number;
  suppressionSpike?: Partial<SuppressionSpikeConfig>;
}

export interface AlertManager {
  /** Begin the silence/suppression-decay poll. Idempotent. */
  start(): void;
  /** Stop the poll and unsubscribe from the bus. Alert history is preserved. */
  stop(): void;
  /** Alerts with `cleared_at_media_ts === null`. */
  activeAlerts(): OperatorAlert[];
  /** Every alert ever raised by this instance, active or cleared. */
  allAlerts(): OperatorAlert[];
  /** Fires on every raise and every clear. */
  onAlert(fn: (alert: OperatorAlert) => void): () => void;
}

const AIRABLE_TYPES = ['verdict', 'rhetoric.finding', 'context.bubble'] as const satisfies readonly AirableEventType[];

export function createAlertManager(options: AlertManagerOptions): AlertManager {
  const bus = options.bus;
  const mediaNow = options.mediaNow;
  const tracks = options.tracks ?? TRACKS;
  const timer = options.timer ?? wallClockAlertTimer;
  const silenceThresholdS = options.silenceThresholdS ?? DEFAULT_SILENCE_THRESHOLD_S;
  const silenceCheckIntervalMs = options.silenceCheckIntervalMs ?? DEFAULT_SILENCE_CHECK_INTERVAL_MS;
  const trackErrorRaiseCount = options.trackErrorRaiseCount ?? DEFAULT_TRACK_ERROR_RAISE_COUNT;
  const spike: SuppressionSpikeConfig = { ...DEFAULT_SUPPRESSION_SPIKE, ...options.suppressionSpike };

  // ── State ────────────────────────────────────────────────────────────────
  const history: OperatorAlert[] = [];
  const listeners = new Set<(a: OperatorAlert) => void>();

  const lastActivityMediaTs = new Map<Track, MediaTs>();
  const trackSilentAlertId = new Map<Track, string>();

  const sourceDegradedAlertId = new Map<string, string>(); // keyed by component
  const modelFailureAlertId = new Map<string, string>(); // keyed by model id
  const suppressionTimestamps = new Map<Track, MediaTs[]>();
  const suppressionSpikeAlertId = new Map<Track, string>();

  let cancelTimer: (() => void) | null = null;
  const unsubscribes: Array<() => void> = [];

  // ── Raise / clear primitives ────────────────────────────────────────────
  //
  // Both are synchronous, allocate nothing beyond a plain object, and do no
  // I/O. That is the concrete proof behind "alerts never block" — there is
  // nothing in either function that could take unbounded time.

  function notify(alert: OperatorAlert): void {
    for (const fn of [...listeners]) {
      try {
        fn(alert);
      } catch {
        // A listener's bug must never stop other listeners or unwind into the
        // bus subscriber that triggered this — same posture as core/bus.ts's
        // own subscriber-error containment.
      }
    }
  }

  function raise(kind: AlertKind, severity: AlertSeverity, detail: string, mediaTs: MediaTs): OperatorAlert {
    const alert: OperatorAlert = {
      id: `alrt_${randomUUID()}`,
      kind,
      severity,
      detail,
      raised_at_media_ts: mediaTs,
      cleared_at_media_ts: null,
    };
    history.push(alert);
    notify(alert);
    return alert;
  }

  function clearById(id: string | undefined, mediaTs: MediaTs): void {
    if (!id) return;
    const alert = history.find((a) => a.id === id);
    if (!alert || alert.cleared_at_media_ts !== null) return;
    alert.cleared_at_media_ts = mediaTs;
    notify(alert);
  }

  function safely(fn: () => void): void {
    try {
      fn();
    } catch {
      // Defensive: this manager must survive a malformed event or a subscriber
      // that isn't wrapped by a real SessionBus's own error containment (a
      // fake bus in a test harness, for instance). Never propagate — never
      // block, never crash the caller that emitted the triggering event.
    }
  }

  // ── source.degraded / source.restored → source_degraded ────────────────

  unsubscribes.push(
    bus.on('source.degraded', (evt) =>
      safely(() => {
        const component = evt.payload.component;
        if (sourceDegradedAlertId.has(component)) return; // already active; don't spam
        const alert = raise(
          'source_degraded',
          'warning',
          `${component} degraded: ${evt.payload.detail} (retry ${evt.payload.retry_count})`,
          evt.media_ts,
        );
        sourceDegradedAlertId.set(component, alert.id);
      }),
    ),
  );

  unsubscribes.push(
    bus.on('source.restored', (evt) =>
      safely(() => {
        const component = evt.payload.component;
        const id = sourceDegradedAlertId.get(component);
        clearById(id, evt.media_ts);
        sourceDegradedAlertId.delete(component);
      }),
    ),
  );

  // ── record.gap_detected → record_gap (critical, never auto-clears) ─────
  //
  // Deliberate: rule 26 says alerts clear "when their condition resolves," but
  // a seq gap has no resolution event — the gap already happened and the
  // events in it are gone (docs/event-vocabulary.md: "a gap means something
  // aired that was never recorded... a defect, not a warning"). Unlike
  // source_degraded, there is nothing to wait for. Each gap is also its own
  // alert rather than being coalesced, because each is a distinct incident an
  // analyst will want to find individually in the log.

  unsubscribes.push(
    bus.on('record.gap_detected', (evt) =>
      safely(() => {
        raise(
          'record_gap',
          'critical',
          `seq gap: expected ${evt.payload.expected_seq}, next seen ${evt.payload.detected_at_seq}`,
          evt.media_ts,
        );
      }),
    ),
  );

  // ── Track heartbeat: decision / verdict / rhetoric.finding / context.bubble
  //    / pipeline.stage all count as "the track is alive" ─────────────────

  function noteActivity(track: Track, mediaTs: MediaTs): void {
    lastActivityMediaTs.set(track, mediaTs);
    const id = trackSilentAlertId.get(track);
    if (id) {
      clearById(id, mediaTs);
      trackSilentAlertId.delete(track);
    }
  }

  unsubscribes.push(
    bus.on('decision', (evt) =>
      safely(() => {
        noteActivity(evt.payload.track, evt.media_ts);
        if (evt.payload.outcome === 'suppressed') {
          noteSuppression(evt.payload.track, evt.media_ts);
        }
      }),
    ),
  );

  for (const type of AIRABLE_TYPES) {
    unsubscribes.push(
      bus.on(type, (evt: Envelope<typeof type>) =>
        safely(() => noteActivity(TRACK_OF_EVENT[type], evt.media_ts)),
      ),
    );
  }

  unsubscribes.push(
    bus.on('pipeline.stage', (evt) => safely(() => noteActivity(evt.payload.track, evt.media_ts))),
  );

  // ── track.error → track_silent (defect 1) ───────────────────────────────
  //
  // `consecutive` is stamped by the emitter (track-events.ts's TrackEventReporter,
  // which owns the counting — see that file's header for why it lives there rather
  // than here). This handler only compares it against the threshold. §4.6 rule 25
  // groups "erroring repeatedly OR falling silent" under the one `track_silent`
  // kind, so this reuses `trackSilentAlertId` — the same guard that stops the
  // silence poll from raising a second alert for a track already flagged. Clearing
  // happens the same way silence-triggered alerts clear: via `noteActivity` above,
  // the next time the track produces real output.

  unsubscribes.push(
    bus.on('track.error', (evt) =>
      safely(() => {
        const { track, consecutive, detail } = evt.payload;
        if (consecutive >= trackErrorRaiseCount && !trackSilentAlertId.has(track)) {
          const alert = raise(
            'track_silent',
            'warning',
            `${track} track failed ${consecutive} times consecutively (latest: ${detail}). ` +
              `Alert only, per rule 25.`,
            evt.media_ts,
          );
          trackSilentAlertId.set(track, alert.id);
        }
      }),
    ),
  );

  // ── model.degraded / model.restored → model_failure (defect 1) ─────────
  //
  // Deliberately the same idiom as source.degraded / source.restored above:
  // raise on first degrade, ignore repeats while already active (retries still
  // land in the durable log via track-events.ts — this file's job is only to
  // avoid spamming the operator with one alert per retry), clear on restore.
  // Keyed by `model` rather than `track`, because the payload carries a model id,
  // not a track — one model can serve more than one track.

  unsubscribes.push(
    bus.on('model.degraded', (evt) =>
      safely(() => {
        const { model, kind, detail, retry_count } = evt.payload;
        if (modelFailureAlertId.has(model)) return; // already active; don't spam
        const alert = raise(
          'model_failure',
          'warning',
          `${model} ${kind}: ${detail} (retry ${retry_count})`,
          evt.media_ts,
        );
        modelFailureAlertId.set(model, alert.id);
      }),
    ),
  );

  unsubscribes.push(
    bus.on('model.restored', (evt) =>
      safely(() => {
        const id = modelFailureAlertId.get(evt.payload.model);
        clearById(id, evt.media_ts);
        modelFailureAlertId.delete(evt.payload.model);
      }),
    ),
  );

  // ── suppression_spike ────────────────────────────────────────────────────

  function noteSuppression(track: Track, mediaTs: MediaTs): void {
    const buf = suppressionTimestamps.get(track) ?? [];
    buf.push(mediaTs);
    const trimmed = buf.filter((t) => mediaTs - t <= spike.windowS);
    suppressionTimestamps.set(track, trimmed);
    evaluateSpike(track, mediaTs, trimmed.length);
  }

  function evaluateSpike(track: Track, mediaTs: MediaTs, count: number): void {
    const activeId = suppressionSpikeAlertId.get(track);
    if (!activeId && count >= spike.raiseCount) {
      const alert = raise(
        'suppression_spike',
        'warning',
        `${track}: ${count} suppressions in the trailing ${spike.windowS}s of media time — thresholds may be wrong for this event`,
        mediaTs,
      );
      suppressionSpikeAlertId.set(track, alert.id);
    } else if (activeId && count <= spike.clearCount) {
      clearById(activeId, mediaTs);
      suppressionSpikeAlertId.delete(track);
    }
  }

  // ── Periodic poll: silence + suppression-window decay ──────────────────
  //
  // Suppression decay needs a poll too — if a track's suppressions simply stop
  // (the good outcome), nothing will ever emit another `decision` event to
  // re-evaluate the trailing window and clear the alert.

  function checkSilence(): void {
    const now = mediaNow();
    for (const track of tracks) {
      const last = lastActivityMediaTs.get(track) ?? now;
      const silentFor = now - last;
      if (silentFor >= silenceThresholdS && !trackSilentAlertId.has(track)) {
        const alert = raise(
          'track_silent',
          'warning',
          `${track} track has produced no output for ${silentFor.toFixed(0)}s of media time ` +
            `(threshold ${silenceThresholdS}s). Alert only — this is not auto-killed; a quiet ` +
            `stretch of debate looks identical to a dead track (PRD §5).`,
          now,
        );
        trackSilentAlertId.set(track, alert.id);
      }
    }
  }

  function checkSuppressionDecay(): void {
    const now = mediaNow();
    for (const track of tracks) {
      const buf = suppressionTimestamps.get(track);
      if (!buf || buf.length === 0) continue;
      const trimmed = buf.filter((t) => now - t <= spike.windowS);
      suppressionTimestamps.set(track, trimmed);
      evaluateSpike(track, now, trimmed.length);
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  function start(): void {
    if (cancelTimer) return; // idempotent
    const now = mediaNow();
    for (const track of tracks) lastActivityMediaTs.set(track, now);
    cancelTimer = timer.setInterval(() => {
      safely(checkSilence);
      safely(checkSuppressionDecay);
    }, silenceCheckIntervalMs);
  }

  function stop(): void {
    cancelTimer?.();
    cancelTimer = null;
    for (const off of unsubscribes) off();
    unsubscribes.length = 0;
  }

  return {
    start,
    stop,
    activeAlerts: () => history.filter((a) => a.cleared_at_media_ts === null),
    allAlerts: () => [...history],
    onAlert: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
