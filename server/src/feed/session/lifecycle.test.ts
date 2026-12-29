import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope } from '../../core/envelope.ts';
import { BusRegistry, SessionBus } from '../../core/bus.ts';
import { ManualMediaClock, WallMediaClock } from '../../core/clock.ts';
import { rerunSessionId } from '../../core/ids.ts';
import { SessionStore } from './store.ts';
import {
  beginSession,
  startLiveSession,
  startRerun,
  endSession,
  sweepExpiredAudio,
  type OperatorAlert,
} from './lifecycle.ts';

let clockTick = 0;
function fixedNow(): number {
  // Distinct millisecond per call so id minting and ordering stay deterministic
  // without depending on real wall-clock timing.
  return 1_800_000_000_000 + clockTick++;
}

function setUpLiveSession(store: SessionStore, registry: BusRegistry, id = 'ses_LIVE0000001') {
  const clock = new WallMediaClock(fixedNow);
  const bus = new SessionBus({ sessionId: id, clock, nowMs: fixedNow });
  const created = beginSession(store, bus, {
    id,
    title: 'Live Debate',
    source_type: 'rtmp',
    language: 'en',
    roster: [],
    nowMs: fixedNow,
  });
  return { bus, clock, created };
}

test('startLiveSession: created -> running, emits session.started with correct payload', () => {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();
  const { bus } = setUpLiveSession(store, registry);

  const event = startLiveSession({ store, registry, bus, nowMs: fixedNow });

  assert.equal(event.type, 'session.started');
  assert.equal(event.session_id, bus.sessionId);
  assert.equal(event.seq, 2); // session.created was seq 1
  assert.equal(event.payload.source_type, 'rtmp');
  assert.ok(event.payload.started_at);

  const row = store.getSession(bus.sessionId);
  assert.equal(row?.state, 'running');
  assert.equal(row?.started_at, event.payload.started_at);
  assert.equal(registry.live?.sessionId, bus.sessionId);

  store.close();
});

test('second live start is rejected, naming the running session id and title', () => {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();

  const a = setUpLiveSession(store, registry, 'ses_RUNNING001');
  startLiveSession({ store, registry, bus: a.bus, nowMs: fixedNow });

  const b = setUpLiveSession(store, registry, 'ses_BLOCKED002');
  assert.throws(
    () => startLiveSession({ store, registry, bus: b.bus, nowMs: fixedNow }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ses_RUNNING001/);
      assert.match(err.message, /Live Debate/); // the running session's title
      return true;
    },
  );

  // The second session must not have been left running or registered live.
  assert.equal(store.getSession('ses_BLOCKED002')?.state, 'created');
  assert.equal(registry.live?.sessionId, 'ses_RUNNING001');

  store.close();
});

test('endSession orders flush -> session.ended -> closeAsr', async () => {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();
  const { bus } = setUpLiveSession(store, registry);
  startLiveSession({ store, registry, bus, nowMs: fixedNow });

  const calls: string[] = [];
  bus.on('session.ended', () => calls.push('ended'));

  const event = await endSession({
    store,
    bus,
    reason: 'operator_stop',
    flush: async () => {
      calls.push('flush');
    },
    closeAsr: async () => {
      calls.push('close_asr');
    },
    nowMs: fixedNow,
  });

  assert.deepEqual(calls, ['flush', 'ended', 'close_asr']);
  assert.equal(event.payload.reason, 'operator_stop');
  assert.equal(store.getSession(bus.sessionId)?.state, 'ended');
  assert.equal(store.getSession(bus.sessionId)?.end_reason, 'operator_stop');
});

test('endSession with reason source_lost fires the operator alert', async () => {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();
  const { bus } = setUpLiveSession(store, registry, 'ses_SOURCELOST1');
  startLiveSession({ store, registry, bus, nowMs: fixedNow });

  let ended: Envelope<'session.ended'> | undefined;
  bus.on('session.ended', (e) => (ended = e));

  const alerts: OperatorAlert[] = [];
  await endSession({
    store,
    bus,
    reason: 'source_lost',
    flush: async () => {},
    closeAsr: async () => {},
    alertSink: { alert: (a) => alerts.push(a) },
    alertDetail: 'retry ceiling reached after 5 attempts',
    nowMs: fixedNow,
  });

  assert.equal(ended?.payload.reason, 'source_lost');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.kind, 'source_lost');
  assert.equal(alerts[0]?.session_id, bus.sessionId);
  assert.match(alerts[0]?.detail ?? '', /retry ceiling/);
});

test('endSession rejects ending an already-ended session', async () => {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();
  const { bus } = setUpLiveSession(store, registry);
  startLiveSession({ store, registry, bus, nowMs: fixedNow });
  await endSession({ store, bus, reason: 'operator_stop', flush: async () => {}, closeAsr: async () => {}, nowMs: fixedNow });

  await assert.rejects(() =>
    endSession({ store, bus, reason: 'operator_stop', flush: async () => {}, closeAsr: async () => {}, nowMs: fixedNow }),
  );
});

test('startRerun: re-run session id is derived from the original and the original is untouched', () => {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();
  const { bus: liveBus } = setUpLiveSession(store, registry, 'ses_ORIGINAL01');
  startLiveSession({ store, registry, bus: liveBus, nowMs: fixedNow });
  const originalBefore = store.getSession('ses_ORIGINAL01');

  const rerunId = rerunSessionId('ses_ORIGINAL01', 1);
  const rerunClock = new ManualMediaClock();
  const rerunBus = new SessionBus({ sessionId: rerunId, clock: rerunClock, nowMs: fixedNow });

  const { created, started } = startRerun({
    store,
    registry,
    bus: rerunBus,
    title: 'Live Debate',
    source_type: 'rtmp',
    language: 'en',
    roster: [],
    parent_session_id: 'ses_ORIGINAL01',
    audio_path: '/audio/original.pcm',
    audio_expires_at: '2027-01-01T00:00:00.000Z',
    nowMs: fixedNow,
  });

  assert.equal(rerunId, 'ses_ORIGINAL01.r1');
  assert.equal(created.session_id, rerunId);
  assert.equal(started.session_id, rerunId);
  assert.equal(created.seq, 1);
  assert.equal(started.seq, 2);

  const rerunRow = store.getSession(rerunId);
  assert.equal(rerunRow?.parent_session_id, 'ses_ORIGINAL01');
  assert.equal(rerunRow?.state, 'rerunning');

  // The original session row must be byte-for-byte unaffected by the re-run.
  assert.deepEqual(store.getSession('ses_ORIGINAL01'), originalBefore);
  assert.equal(registry.live?.sessionId, 'ses_ORIGINAL01');
  assert.equal(registry.rerun(rerunId)?.sessionId, rerunId);

  store.close();
});

test('rule 12: events emitted on a re-run bus never reach the live bus subscriber', () => {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();
  const { bus: liveBus } = setUpLiveSession(store, registry, 'ses_ORIGINAL02');
  startLiveSession({ store, registry, bus: liveBus, nowMs: fixedNow });

  const receivedOnLive: string[] = [];
  liveBus.onAll((e) => receivedOnLive.push(e.type));
  receivedOnLive.length = 0; // ignore session.created/started already delivered to earlier subscribers

  const rerunId = rerunSessionId('ses_ORIGINAL02', 1);
  const rerunClock = new ManualMediaClock();
  const rerunBus = new SessionBus({ sessionId: rerunId, clock: rerunClock, nowMs: fixedNow });

  // Passing the *full* BusRegistry here is fine and intentional — startRerun's
  // own parameter type (`RerunBusOpener`, a Pick<BusRegistry, ...> with no
  // openLive/live) is what makes reaching the live bus a compile error inside
  // startRerun, not a runtime narrowing trick performed by the test.
  startRerun({
    store,
    registry,
    bus: rerunBus,
    title: 'Live Debate',
    source_type: 'rtmp',
    language: 'en',
    roster: [],
    parent_session_id: 'ses_ORIGINAL02',
    audio_path: '/audio/original.pcm',
    audio_expires_at: '2027-01-01T00:00:00.000Z',
    nowMs: fixedNow,
  });

  const receivedOnRerun: string[] = [];
  rerunBus.onAll((e) => receivedOnRerun.push(e.type));
  rerunBus.emit('utterance', {
    text: 'a re-run utterance',
    speaker: { diarization_id: 0, roster_id: null, label: 'Unknown', binding: 'unbound' },
    media_ts_start: 0,
    media_ts_end: 1,
    asr_confidence: 0.9,
    low_confidence_spans: [],
    suppressed: false,
  });

  assert.deepEqual(receivedOnLive, [], 'the live bus subscriber must receive nothing during the re-run');
  assert.deepEqual(receivedOnRerun, ['utterance']);

  store.close();
});

test('sweepExpiredAudio deletes only expired audio, logs each deletion, and keeps the row', () => {
  const store = new SessionStore(':memory:');
  const { bus: expiredBus } = setUpLiveSession(store, new BusRegistry(), 'ses_EXP1');
  void expiredBus;
  store.setAudioLocation('ses_EXP1', '/audio/exp1.pcm', '2026-01-01T00:00:00.000Z');

  const { bus: freshBus } = setUpLiveSession(store, new BusRegistry(), 'ses_FRESH1');
  void freshBus;
  store.setAudioLocation('ses_FRESH1', '/audio/fresh1.pcm', '2027-01-01T00:00:00.000Z');

  const logged: Array<{ session_id: string; audio_path: string }> = [];
  const deleted = sweepExpiredAudio(store, new Date('2026-07-31T00:00:00.000Z'), {
    logDeletion: (e) => logged.push(e),
  });

  assert.deepEqual(deleted, ['ses_EXP1']);
  assert.deepEqual(
    logged.map((l) => [l.session_id, l.audio_path]),
    [['ses_EXP1', '/audio/exp1.pcm']],
  );

  assert.equal(store.getSession('ses_EXP1')?.audio_path, null);
  assert.ok(store.getSession('ses_EXP1'), 'the session row itself must survive the sweep');
  assert.equal(store.getSession('ses_FRESH1')?.audio_path, '/audio/fresh1.pcm');

  store.close();
});
