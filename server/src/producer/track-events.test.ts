// ── Track event reporter tests ───────────────────────────────────────────────
//
// What matters here (defect 1, see track-events.ts's header for the full
// reasoning):
//   - `track.error` carries a correctly-escalating `consecutive` count, reset by
//     `reportTrackRecovered`.
//   - `model.degraded` / `model.restored` are a pair; `downtime_s` is computed in
//     media time from the matching degrade.
//   - THE KEY TEST FOR DEFECT 1: the reporter works with nothing but emit access
//     to a bus — no AlertManager, no OperatorConsole, anywhere in scope. That is
//     the whole point of pulling this out of alerts.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Envelope, EventType, PayloadFor } from '../core/envelope.ts';
import { createTrackEventReporter, type TrackEventBusSink } from './track-events.ts';

// ── Fake bus — emit only ─────────────────────────────────────────────────────
//
// Deliberately implements nothing but `emit`. If createTrackEventReporter needed
// anything else (an AlertManager, a console, a subscribe method), this fake would
// fail to satisfy TrackEventBusSink and the file would not compile — that is the
// structural proof behind "the emitting API works with no console in existence."

class FakeEmitBus implements TrackEventBusSink {
  emitted: Envelope[] = [];

  emit<T extends EventType>(type: T, payload: PayloadFor<T>, mediaTs?: number): Envelope<T> {
    const evt = {
      v: 1,
      id: `evt_test_${this.emitted.length}`,
      session_id: 'ses_TEST',
      type,
      seq: this.emitted.length + 1,
      emitted_at: new Date(0).toISOString(),
      media_ts: mediaTs ?? 0,
      payload,
    } as Envelope<T>;
    this.emitted.push(evt);
    return evt;
  }
}

function harness(startMediaTs = 0) {
  const bus = new FakeEmitBus();
  let mediaTs = startMediaTs;
  const mediaNow = () => mediaTs;
  const setMediaTs = (t: number) => {
    mediaTs = t;
  };
  const reporter = createTrackEventReporter({ bus, mediaNow });
  return { bus, reporter, setMediaTs };
}

// ── Key test for defect 1: no console, no AlertManager, anywhere in scope ──

test('the reporter works with no console and no AlertManager in existence — only bus.emit', () => {
  // No import of console.ts or alerts.ts anywhere in this file. FakeEmitBus
  // implements exactly one method. This is the entire proof.
  const { bus, reporter } = harness();

  reporter.reportTrackError('verdict', { detail: 'boom' });
  reporter.reportModelDegraded('claude-sonnet-5', 'rate_limit', '429', 1);
  reporter.reportModelRestored('claude-sonnet-5');

  assert.deepEqual(
    bus.emitted.map((e) => e.type),
    ['track.error', 'model.degraded', 'model.restored'],
  );
});

// ── track.error consecutive escalation ──────────────────────────────────────

test('track.error escalates consecutive across repeated failures for the same track', () => {
  const { bus, reporter, setMediaTs } = harness();

  setMediaTs(1);
  reporter.reportTrackError('verdict', { detail: 'timeout', stage: 'searching', claimRef: 'evt_1' });
  setMediaTs(2);
  reporter.reportTrackError('verdict', { detail: 'timeout again', stage: 'searching', claimRef: 'evt_2' });
  setMediaTs(3);
  reporter.reportTrackError('verdict', { detail: 'still failing' });

  const errors = bus.emitted.filter((e) => e.type === 'track.error') as Envelope<'track.error'>[];
  assert.deepEqual(
    errors.map((e) => e.payload.consecutive),
    [1, 2, 3],
  );
  assert.equal(errors[0]?.payload.stage, 'searching');
  assert.equal(errors[0]?.payload.claim_ref, 'evt_1');
  assert.equal(errors[2]?.payload.stage, null, 'omitted stage defaults to null, not undefined');
  assert.equal(errors[2]?.payload.claim_ref, null);
  assert.deepEqual(
    errors.map((e) => e.media_ts),
    [1, 2, 3],
    'each track.error carries the media time it was reported at',
  );
});

test('different tracks escalate independently', () => {
  const { bus, reporter } = harness();

  reporter.reportTrackError('verdict', { detail: 'x' });
  reporter.reportTrackError('rhetoric', { detail: 'y' });
  reporter.reportTrackError('verdict', { detail: 'x again' });

  const errors = bus.emitted.filter((e) => e.type === 'track.error') as Envelope<'track.error'>[];
  const verdictConsecutive = errors.filter((e) => e.payload.track === 'verdict').map((e) => e.payload.consecutive);
  const rhetoricConsecutive = errors.filter((e) => e.payload.track === 'rhetoric').map((e) => e.payload.consecutive);
  assert.deepEqual(verdictConsecutive, [1, 2]);
  assert.deepEqual(rhetoricConsecutive, [1]);
});

test('reportTrackRecovered resets the consecutive count for that track only', () => {
  const { bus, reporter } = harness();

  reporter.reportTrackError('context', { detail: 'a' });
  reporter.reportTrackError('context', { detail: 'b' });
  reporter.reportTrackError('rhetoric', { detail: 'c' });

  reporter.reportTrackRecovered('context');
  reporter.reportTrackError('context', { detail: 'd' });
  reporter.reportTrackError('rhetoric', { detail: 'e' });

  const errors = bus.emitted.filter((e) => e.type === 'track.error') as Envelope<'track.error'>[];
  const contextConsecutive = errors.filter((e) => e.payload.track === 'context').map((e) => e.payload.consecutive);
  const rhetoricConsecutive = errors.filter((e) => e.payload.track === 'rhetoric').map((e) => e.payload.consecutive);
  assert.deepEqual(contextConsecutive, [1, 2, 1], 'reset back to 1 after recovery, not continuing from 2');
  assert.deepEqual(rhetoricConsecutive, [1, 2], 'unaffected by context recovering');
});

test('reportTrackRecovered on a track with no prior errors is a harmless no-op', () => {
  const { reporter } = harness();
  assert.doesNotThrow(() => reporter.reportTrackRecovered('verdict'));
});

// ── model.degraded / model.restored pair ────────────────────────────────────

test('model.degraded / model.restored pair with downtime_s computed in media time', () => {
  const { bus, reporter, setMediaTs } = harness();

  setMediaTs(100);
  reporter.reportModelDegraded('claude-sonnet-5', 'timeout', 'no response', 1);
  setMediaTs(112.4);
  reporter.reportModelRestored('claude-sonnet-5');

  const degraded = bus.emitted.find((e) => e.type === 'model.degraded') as Envelope<'model.degraded'>;
  const restored = bus.emitted.find((e) => e.type === 'model.restored') as Envelope<'model.restored'>;
  assert.equal(degraded.media_ts, 100);
  assert.deepEqual(degraded.payload, {
    model: 'claude-sonnet-5',
    kind: 'timeout',
    detail: 'no response',
    retry_count: 1,
  });
  assert.equal(restored.media_ts, 112.4);
  assert.ok(
    Math.abs(restored.payload.downtime_s - 12.4) < 1e-9,
    `expected downtime_s ~= 12.4, got ${restored.payload.downtime_s}`,
  );
});

test('repeated reportModelDegraded calls for an ongoing outage each emit, but downtime_s anchors to the first', () => {
  const { bus, reporter, setMediaTs } = harness();

  setMediaTs(0);
  reporter.reportModelDegraded('claude-haiku-4-5-20251001', 'rate_limit', '429', 1);
  setMediaTs(5);
  reporter.reportModelDegraded('claude-haiku-4-5-20251001', 'rate_limit', '429', 2);
  setMediaTs(10);
  reporter.reportModelRestored('claude-haiku-4-5-20251001');

  const degradedEvents = bus.emitted.filter((e) => e.type === 'model.degraded');
  assert.equal(degradedEvents.length, 2, 'every retry is visible in the log');

  const restored = bus.emitted.find((e) => e.type === 'model.restored') as Envelope<'model.restored'>;
  assert.equal(restored.payload.downtime_s, 10, 'anchored to the FIRST degrade (t=0), not the second (t=5)');
});

test('reportModelRestored for a model that was never degraded is a no-op — no event emitted', () => {
  const { bus, reporter } = harness();
  reporter.reportModelRestored('claude-sonnet-5');
  assert.equal(bus.emitted.length, 0);
});

test('two different models degrade and restore independently', () => {
  const { bus, reporter, setMediaTs } = harness();

  setMediaTs(0);
  reporter.reportModelDegraded('claude-sonnet-5', 'overloaded', '529', 1);
  setMediaTs(3);
  reporter.reportModelDegraded('claude-haiku-4-5-20251001', 'error', '500', 1);
  setMediaTs(5);
  reporter.reportModelRestored('claude-sonnet-5');

  const restored = bus.emitted.filter((e) => e.type === 'model.restored') as Envelope<'model.restored'>[];
  assert.equal(restored.length, 1, 'restoring one model must not restore the other');
  assert.equal(restored[0]?.payload.model, 'claude-sonnet-5');
  assert.equal(restored[0]?.payload.downtime_s, 5);
});
