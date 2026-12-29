// ── Track event reporter — durable, console-independent (prds/producer-controls.md
//    §4.6; docs/event-vocabulary.md `track.error` / `model.degraded` / `model.restored`) ──
//
// Defect fixed here: `track.error` / `model.degraded` / `model.restored` used to be
// visible only as an in-memory OperatorAlert, because the only place a track pipeline
// could report a failure was AlertManager.reportTrackError() et al. — and the raw event
// log IS the research export (prds/session-record.md §3.1), so a condition the console
// could see and the log could not was invisible to anyone analysing a session afterward.
//
// Why this lives in its own file instead of on AlertManager:
//   - AlertManager is deliberately a pure subscriber — its bus dependency is
//     `Pick<SessionBus, 'on'>` (see alerts.ts), specifically so it has no way to call
//     `bus.emit` even by accident. Durable emission needs `emit`, so it cannot live
//     there without widening that seam and undoing the guarantee.
//   - Neither AlertManager nor OperatorConsole is required to exist for the live path
//     to run (CLAUDE.md non-negotiable 2; prds/producer-controls.md §6 "Console
//     availability: Not required for airing"). If reporting a track failure required an
//     AlertManager instance, the failure would go unrecorded in exactly the deployments
//     where no one is watching — the case the log-as-export design exists to cover.
//   - So: track pipelines call THIS reporter directly. It depends on nothing but emit
//     access to the session bus (always present on the live path) and a media-time
//     source. AlertManager separately SUBSCRIBES to the events this reporter puts on
//     the bus, exactly as it already subscribes to `source.degraded` / `record.gap_detected`,
//     which are emitted by components it holds no reference to either.
//
// No alerting logic here. This file's only job is to compute `consecutive` for
// `track.error` and `downtime_s` for `model.restored`, and put a correctly-shaped event
// on the bus. Deciding severity, raising an OperatorAlert, or clearing one belongs to
// alerts.ts.

import type { MediaTs, ModelDegradeKind, PipelineStage, Track } from '../core/envelope.ts';
import type { SessionBus } from '../core/bus.ts';

// ── Narrow bus dependency — emit only ───────────────────────────────────────
//
// The mirror image of alerts.ts's `AlertBusSource = Pick<SessionBus, 'on'>`: this
// reporter only ever emits, never subscribes, so a fake bus in tests needs to
// implement exactly one method.

export type TrackEventBusSink = Pick<SessionBus, 'emit'>;

export interface TrackEventReporterOptions {
  bus: TrackEventBusSink;
  /** Current media time. Per CLAUDE.md, "media_ts vs emitted_at is load-bearing" —
   *  pass `bus.clock.now` (or equivalent), never Date.now. */
  mediaNow: () => MediaTs;
}

export interface TrackErrorReport {
  /** Where it failed, when known. */
  stage?: PipelineStage | null;
  detail: string;
  /** The utterance or claim being processed, when the failure is item-scoped. */
  claimRef?: string | null;
}

export interface TrackEventReporter {
  /**
   * A track's pipeline failed on one item — work was lost (distinct from
   * `pipeline.stage`, which is informational). Consecutive failures for this track are
   * counted here and stamped on the event as `consecutive`, so escalation is visible in
   * the log without reconstructing it from a stream of individual failures.
   */
  reportTrackError(track: Track, report: TrackErrorReport): void;
  /**
   * The track produced output (or otherwise recovered) — resets its consecutive-failure
   * count back to zero. Call this on every successful item, not only after a prior
   * error; it is a no-op when the count is already zero. No bus event is emitted: a
   * recovery is already visible as whatever normal output event the track just
   * produced (verdict / rhetoric.finding / context.bubble / pipeline.stage) — this only
   * resets the escalation counter kept here.
   */
  reportTrackRecovered(track: Track): void;
  /**
   * The model API is failing or rate-limiting for `model`. Emits every call (so
   * retries are visible in the log with their own `retry_count`), but only starts a
   * new downtime window if one is not already open — repeated degrade reports for the
   * same outage do not reset the clock used for `downtime_s`.
   */
  reportModelDegraded(model: string, kind: ModelDegradeKind, detail: string, retryCount: number): void;
  /**
   * The next call for `model` succeeded. Emits `model.restored` with `downtime_s`
   * computed in media time from the matching `reportModelDegraded` call. No-op if
   * `model` was not currently degraded.
   */
  reportModelRestored(model: string): void;
}

export function createTrackEventReporter(options: TrackEventReporterOptions): TrackEventReporter {
  const { bus, mediaNow } = options;

  const consecutiveFailures = new Map<Track, number>();
  const degradedSinceMediaTs = new Map<string, MediaTs>();

  function reportTrackError(track: Track, report: TrackErrorReport): void {
    const consecutive = (consecutiveFailures.get(track) ?? 0) + 1;
    consecutiveFailures.set(track, consecutive);
    const now = mediaNow();
    bus.emit(
      'track.error',
      {
        track,
        stage: report.stage ?? null,
        detail: report.detail,
        claim_ref: report.claimRef ?? null,
        consecutive,
      },
      now,
    );
  }

  function reportTrackRecovered(track: Track): void {
    consecutiveFailures.delete(track);
  }

  function reportModelDegraded(
    model: string,
    kind: ModelDegradeKind,
    detail: string,
    retryCount: number,
  ): void {
    const now = mediaNow();
    if (!degradedSinceMediaTs.has(model)) {
      degradedSinceMediaTs.set(model, now);
    }
    bus.emit('model.degraded', { model, kind, detail, retry_count: retryCount }, now);
  }

  function reportModelRestored(model: string): void {
    const since = degradedSinceMediaTs.get(model);
    if (since === undefined) return; // not currently degraded — nothing to resolve
    degradedSinceMediaTs.delete(model);
    const now = mediaNow();
    const downtimeS = now - since;
    bus.emit('model.restored', { model, downtime_s: downtimeS }, now);
  }

  return {
    reportTrackError,
    reportTrackRecovered,
    reportModelDegraded,
    reportModelRestored,
  };
}
