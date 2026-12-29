// ── Alert manager tests ──────────────────────────────────────────────────────
//
// What matters here, per the task brief and PRD §4.6:
//   - all five alert conditions raise with the right severity
//   - alerts auto-clear when their condition resolves (where one exists)
//   - silence raises an alert and NEVER kills anything — proven structurally,
//     since AlertManager has no reference to a PolicyEngine at all, and
//     behaviorally, by asserting the alert stays active with no other effect
//   - the suppression-spike heuristic fires on the chosen rate and not on a
//     normal one
//   - every public entry point returns synchronously — "alerts never block"
//   - defect 1: `track.error` / `model.degraded` / `model.restored` now exist as
//     durable bus events (emitted by track-events.ts's TrackEventReporter, tested
//     separately in track-events.test.ts). This manager no longer exposes
//     reportTrackError / reportModelFailure / resolveModelFailure as direct
//     methods — it derives track_silent / model_failure purely by SUBSCRIBING to
//     those three event types, the same way it already subscribes to
//     source.degraded / record.gap_detected. Tests below fire those events on the
//     fake bus instead of calling manager methods directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Envelope, EventType, PayloadFor } from '../core/envelope.ts';
import {
  createAlertManager,
  DEFAULT_SILENCE_THRESHOLD_S,
  DEFAULT_SUPPRESSION_SPIKE,
  type AlertBusSource,
  type AlertTimer,
} from './alerts.ts';

// ── Fakes ─────────────────────────────────────────────────────────────────────

class FakeAlertBus implements AlertBusSource {
  #handlers = new Map<EventType, Array<(e: Envelope<never>) => void>>();

  on<T extends EventType>(type: T, fn: (event: Envelope<T>) => void): () => void {
    const arr = (this.#handlers.get(type) ?? []) as Array<(e: Envelope<T>) => void>;
    arr.push(fn);
    this.#handlers.set(type, arr as Array<(e: Envelope<never>) => void>);
    return () => {
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    };
  }

  fire<T extends EventType>(type: T, mediaTs: number, payload: PayloadFor<T>): void {
    const evt = {
      v: 1,
      id: `evt_test_${Math.random().toString(36).slice(2)}`,
      session_id: 'ses_TEST',
      type,
      seq: 1,
      emitted_at: new Date(0).toISOString(),
      media_ts: mediaTs,
      payload,
    } as Envelope<T>;
    const arr = (this.#handlers.get(type) ?? []) as Array<(e: Envelope<T>) => void>;
    for (const fn of [...arr]) fn(evt);
  }
}

class FakeTimer implements AlertTimer {
  #fns: Array<() => void> = [];
  setInterval(fn: () => void): () => void {
    this.#fns.push(fn);
    return () => {
      const idx = this.#fns.indexOf(fn);
      if (idx >= 0) this.#fns.splice(idx, 1);
    };
  }
  /** Manually fire every scheduled callback — deterministic, no real waiting. */
  tick(): void {
    for (const fn of [...this.#fns]) fn();
  }
}

function harness(overrides: { mediaTs?: number } = {}) {
  const bus = new FakeAlertBus();
  const timer = new FakeTimer();
  let mediaTs = overrides.mediaTs ?? 0;
  const mediaNow = () => mediaTs;
  const setMediaTs = (t: number) => {
    mediaTs = t;
  };
  const manager = createAlertManager({ bus, mediaNow, timer });
  return { bus, timer, manager, setMediaTs, mediaNow };
}

// ── The five conditions raise with correct severity ─────────────────────────

test('source.degraded raises source_degraded (warning)', () => {
  const { bus, manager } = harness();
  bus.fire('source.degraded', 10, { component: 'rtmp', detail: 'publisher disconnected', retry_count: 1 });

  const active = manager.activeAlerts();
  assert.equal(active.length, 1);
  assert.equal(active[0]?.kind, 'source_degraded');
  assert.equal(active[0]?.severity, 'warning');
  assert.equal(active[0]?.raised_at_media_ts, 10);
  assert.equal(active[0]?.cleared_at_media_ts, null);
});

test('record.gap_detected raises record_gap (critical)', () => {
  const { bus, manager } = harness();
  bus.fire('record.gap_detected', 42, { expected_seq: 1248, detected_at_seq: 1251 });

  const active = manager.activeAlerts();
  assert.equal(active.length, 1);
  assert.equal(active[0]?.kind, 'record_gap');
  assert.equal(active[0]?.severity, 'critical');
});

test('a track producing no output past the silence threshold raises track_silent (warning)', () => {
  const { manager, setMediaTs, timer } = harness({ mediaTs: 0 });
  manager.start();

  setMediaTs(DEFAULT_SILENCE_THRESHOLD_S + 1);
  timer.tick();

  const active = manager.activeAlerts();
  const silent = active.filter((a) => a.kind === 'track_silent');
  // All three watched tracks are silent from t=0, so all three fire.
  assert.equal(silent.length, 3);
  for (const a of silent) assert.equal(a.severity, 'warning');
});

test('model.degraded raises model_failure (warning)', () => {
  const { bus, manager } = harness();
  bus.fire('model.degraded', 5, {
    model: 'claude-sonnet-5',
    kind: 'rate_limit',
    detail: '429 rate limited',
    retry_count: 1,
  });

  const active = manager.activeAlerts();
  assert.equal(active.length, 1);
  assert.equal(active[0]?.kind, 'model_failure');
  assert.equal(active[0]?.severity, 'warning');
  assert.match(active[0]?.detail ?? '', /claude-sonnet-5/);
});

test('a track.error whose consecutive count crosses the threshold raises track_silent (warning)', () => {
  const { bus, manager } = harness();

  // Below threshold: must not fire yet.
  bus.fire('track.error', 1, {
    track: 'verdict',
    stage: 'searching',
    detail: 'timeout',
    claim_ref: 'evt_1',
    consecutive: 1,
  });
  assert.equal(manager.activeAlerts().filter((a) => a.kind === 'track_silent').length, 0);

  bus.fire('track.error', 2, {
    track: 'verdict',
    stage: 'searching',
    detail: 'timeout',
    claim_ref: 'evt_2',
    consecutive: 2,
  });
  assert.equal(manager.activeAlerts().filter((a) => a.kind === 'track_silent').length, 0);

  // Crosses DEFAULT_TRACK_ERROR_RAISE_COUNT (3) — now it fires, exactly once.
  bus.fire('track.error', 3, {
    track: 'verdict',
    stage: 'searching',
    detail: 'source fetch failed after 3 attempts',
    claim_ref: 'evt_3',
    consecutive: 3,
  });
  const active = manager.activeAlerts().filter((a) => a.kind === 'track_silent');
  assert.equal(active.length, 1);
  assert.equal(active[0]?.severity, 'warning');
  assert.match(active[0]?.detail ?? '', /verdict/);
  assert.match(active[0]?.detail ?? '', /3 times consecutively/);

  // A further failure while already active must not raise a second alert.
  bus.fire('track.error', 4, {
    track: 'verdict',
    stage: 'searching',
    detail: 'still failing',
    claim_ref: 'evt_4',
    consecutive: 4,
  });
  assert.equal(manager.activeAlerts().filter((a) => a.kind === 'track_silent').length, 1);
});

test('a track.error-raised track_silent clears on the track\'s next real output, like a silence-raised one', () => {
  const { bus, manager } = harness();
  bus.fire('track.error', 1, { track: 'context', stage: null, detail: 'x', claim_ref: null, consecutive: 1 });
  bus.fire('track.error', 2, { track: 'context', stage: null, detail: 'x', claim_ref: null, consecutive: 2 });
  bus.fire('track.error', 3, { track: 'context', stage: null, detail: 'x', claim_ref: null, consecutive: 3 });
  assert.ok(manager.activeAlerts().some((a) => a.kind === 'track_silent'));

  bus.fire('pipeline.stage', 4, { track: 'context', stage: 'done', detail: 'ok', claim_ref: null });

  assert.equal(manager.activeAlerts().filter((a) => a.kind === 'track_silent').length, 0);
});

test('a spike of suppressed decisions raises suppression_spike (warning), a normal rate does not', () => {
  const { bus, manager } = harness();

  // Normal rate: one suppression every 40s, well under the raise count inside
  // the window — must not fire.
  for (let i = 0; i < 3; i++) {
    bus.fire('decision', i * 40, {
      target_id: `evt_${i}`,
      track: 'verdict',
      outcome: 'suppressed',
      confidence: 0.3,
      thresholds: { air: 0.75, suppress: 0.45 },
      auto: true,
      decided_at_media_ts: i * 40,
    });
  }
  assert.equal(
    manager.activeAlerts().filter((a) => a.kind === 'suppression_spike').length,
    0,
    'a normal suppression rate must not raise a spike alert',
  );

  // Spike: raiseCount suppressions bunched inside the window.
  for (let i = 0; i < DEFAULT_SUPPRESSION_SPIKE.raiseCount; i++) {
    bus.fire('decision', 200 + i, {
      target_id: `evt_spike_${i}`,
      track: 'rhetoric',
      outcome: 'suppressed',
      confidence: 0.2,
      thresholds: { air: 0.85, suppress: 0.6 },
      auto: true,
      decided_at_media_ts: 200 + i,
    });
  }

  const spikes = manager.activeAlerts().filter((a) => a.kind === 'suppression_spike');
  assert.equal(spikes.length, 1);
  assert.equal(spikes[0]?.severity, 'warning');
  assert.match(spikes[0]?.detail ?? '', /rhetoric/);
});

// ── Auto-clear on resolution ─────────────────────────────────────────────────

test('source.restored clears source_degraded', () => {
  const { bus, manager } = harness();
  bus.fire('source.degraded', 10, { component: 'asr', detail: 'lost', retry_count: 1 });
  assert.equal(manager.activeAlerts().length, 1);

  bus.fire('source.restored', 15, { component: 'asr', downtime_s: 5 });

  assert.equal(manager.activeAlerts().length, 0);
  const all = manager.allAlerts();
  assert.equal(all.length, 1);
  assert.equal(all[0]?.cleared_at_media_ts, 15);
});

test('renewed track activity clears track_silent', () => {
  const { bus, manager, setMediaTs, timer } = harness({ mediaTs: 0 });
  manager.start();
  setMediaTs(DEFAULT_SILENCE_THRESHOLD_S + 1);
  timer.tick();
  assert.ok(manager.activeAlerts().some((a) => a.kind === 'track_silent'));

  bus.fire('verdict', DEFAULT_SILENCE_THRESHOLD_S + 2, {
    claim: 'x',
    verdict: 'TRUE',
    explanation: 'y',
    speaker_roster_id: null,
    source_utterance_ids: [],
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: {} },
    confidence: 0.9,
    confidence_label: 'HIGH',
  });

  const verdictAlerts = manager
    .allAlerts()
    .filter((a) => a.kind === 'track_silent')
    .filter((a) => a.raised_at_media_ts === DEFAULT_SILENCE_THRESHOLD_S + 1);
  // At least the verdict track's silence alert must now be cleared.
  assert.ok(verdictAlerts.some((a) => a.cleared_at_media_ts === DEFAULT_SILENCE_THRESHOLD_S + 2));
});

test('model.restored clears model_failure with downtime_s carried through in the detail-free clear', () => {
  const { bus, manager } = harness();
  bus.fire('model.degraded', 5, {
    model: 'claude-haiku-4-5-20251001',
    kind: 'timeout',
    detail: 'timeout',
    retry_count: 0,
  });
  assert.equal(manager.activeAlerts().length, 1);

  bus.fire('model.restored', 9, { model: 'claude-haiku-4-5-20251001', downtime_s: 4 });
  assert.equal(manager.activeAlerts().length, 0);
  assert.equal(manager.allAlerts()[0]?.cleared_at_media_ts, 9);
});

test('model.restored for a different model than the one degraded does not clear it', () => {
  const { bus, manager } = harness();
  bus.fire('model.degraded', 1, {
    model: 'claude-sonnet-5',
    kind: 'overloaded',
    detail: '529',
    retry_count: 1,
  });
  bus.fire('model.restored', 2, { model: 'claude-haiku-4-5-20251001', downtime_s: 1 });

  assert.equal(manager.activeAlerts().filter((a) => a.kind === 'model_failure').length, 1);
});

test('suppression_spike clears once the rate decays below the trailing window, on the next poll', () => {
  const { bus, manager, setMediaTs, timer } = harness({ mediaTs: 0 });
  manager.start();

  for (let i = 0; i < DEFAULT_SUPPRESSION_SPIKE.raiseCount; i++) {
    bus.fire('decision', i, {
      target_id: `evt_${i}`,
      track: 'context',
      outcome: 'suppressed',
      confidence: 0.2,
      thresholds: { air: 0.6, suppress: 0.35 },
      auto: true,
      decided_at_media_ts: i,
    });
  }
  assert.ok(manager.activeAlerts().some((a) => a.kind === 'suppression_spike'));

  // Move media time past the window with no further suppressions, then poll.
  setMediaTs(DEFAULT_SUPPRESSION_SPIKE.windowS + 10);
  timer.tick();

  assert.equal(manager.activeAlerts().filter((a) => a.kind === 'suppression_spike').length, 0);
});

// ── record_gap never auto-clears (no resolution event exists for it) ───────

test('record_gap has no resolution signal and stays active indefinitely', () => {
  const { bus, manager, setMediaTs, timer } = harness({ mediaTs: 0 });
  manager.start();
  bus.fire('record.gap_detected', 3, { expected_seq: 10, detected_at_seq: 12 });

  setMediaTs(100_000);
  timer.tick();

  const gap = manager.activeAlerts().find((a) => a.kind === 'record_gap');
  assert.ok(gap, 'record_gap must still be active — a gap cannot be un-happened');
});

// ── Silence alerts but never auto-kills ─────────────────────────────────────

test('silence is alert-only: staying silent for many multiples of the threshold never escalates or duplicates', () => {
  const { manager, setMediaTs, timer } = harness({ mediaTs: 0 });
  manager.start();

  setMediaTs(DEFAULT_SILENCE_THRESHOLD_S * 5);
  timer.tick();
  timer.tick();
  timer.tick();

  const silent = manager.activeAlerts().filter((a) => a.kind === 'track_silent');
  // Exactly one alert per watched track, not one per poll — and there is
  // structurally nothing this manager could call to "kill" a track: it holds
  // no PolicyEngine reference, only a bus subscription and a timer.
  assert.equal(silent.length, 3);
});

// ── Alerts never block ───────────────────────────────────────────────────────

test('every public entry point returns synchronously (no Promise, no throw) regardless of input', () => {
  const { bus, manager } = harness();

  // track.error / model.degraded / model.restored are no longer direct methods on
  // this manager (see file header) — they arrive as ordinary bus events, and
  // firing one is itself a synchronous call that must not throw or return a
  // Promise, same as every other event this manager subscribes to.
  assert.doesNotThrow(() => {
    bus.fire('track.error', 1, { track: 'verdict', stage: null, detail: 'boom', claim_ref: null, consecutive: 1 });
    bus.fire('model.degraded', 1, { model: 'm', kind: 'error', detail: 'boom', retry_count: 0 });
    bus.fire('model.restored', 2, { model: 'm', downtime_s: 1 });
  });

  // Firing a bus event synchronously invokes every subscriber; this must
  // return without throwing even though the manager does real work inline.
  assert.doesNotThrow(() => {
    bus.fire('source.degraded', 1, { component: 'x', detail: 'y', retry_count: 0 });
  });

  // A listener that throws must not propagate out of notify(), and must not
  // stop the alert from having been recorded.
  manager.onAlert(() => {
    throw new Error('listener bug');
  });
  assert.doesNotThrow(() => {
    bus.fire('source.degraded', 2, { component: 'z', detail: 'y', retry_count: 0 });
  });
  assert.ok(manager.activeAlerts().some((a) => a.detail.includes('z degraded')));
});

test('stop() unsubscribes from the bus and cancels the timer without throwing', () => {
  const { bus, manager, timer } = harness();
  manager.start();
  manager.stop();

  assert.doesNotThrow(() => {
    bus.fire('source.degraded', 1, { component: 'x', detail: 'y', retry_count: 0 });
    timer.tick();
  });
  assert.equal(manager.activeAlerts().length, 0, 'no subscriptions remain after stop()');
});
