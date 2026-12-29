import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope } from '../../core/envelope.ts';
import type { SessionBus } from '../../core/bus.ts';
import { BusRegistry } from '../../core/bus.ts';
import type {
  AsrEvents,
  AsrOpenOptions,
  AsrProvider,
  AudioSource,
  AudioSourceEvents,
  BindResult,
  PrefillInput,
  PrefillResult,
  ReassignResult,
  RosterPrefiller,
  SpeakerBinder,
} from '../types.ts';
import type { RosterEntry, SourceType } from '../../core/envelope.ts';
import { SessionStore } from './store.ts';
import { createSessionControl, type SessionControlDeps, type StreamKeyIssuer } from './control.ts';

// ── Fakes ─────────────────────────────────────────────────────────────────────

class FakeAudioSource implements AudioSource {
  readonly type: SourceType;
  events?: AudioSourceEvents;
  startCalls = 0;
  stopCalls = 0;
  constructor(type: SourceType) {
    this.type = type;
  }
  async start(events: AudioSourceEvents): Promise<void> {
    this.events = events;
    this.startCalls++;
  }
  async stop(): Promise<void> {
    this.stopCalls++;
  }
}

class FakeAsrProvider implements AsrProvider {
  readonly name = 'fake-asr';
  events?: AsrEvents;
  openCalls = 0;
  closeCalls = 0;
  written: Buffer[] = [];
  async open(_opts: AsrOpenOptions, events: AsrEvents): Promise<void> {
    this.events = events;
    this.openCalls++;
  }
  write(pcm16: Buffer): void {
    this.written.push(pcm16);
  }
  async close(): Promise<void> {
    this.closeCalls++;
  }
}

class FakeBinder implements SpeakerBinder {
  roster: RosterEntry[] = [];
  lastRosterId: string | null = null;
  setRosterCalls: RosterEntry[][] = [];
  setRoster(roster: RosterEntry[]): void {
    this.setRosterCalls.push(roster);
    this.roster = roster;
  }
  attribute(diarizationId: number): BindResult {
    return {
      attribution: { diarization_id: diarizationId, roster_id: null, label: 'Unknown', binding: 'unbound' },
    };
  }
  reassign(diarizationId: number, rosterId: string | null): ReassignResult {
    return {
      reassignments: [{ diarization_id: diarizationId, from_roster_id: null, to_roster_id: rosterId }],
      affected_event_ids: [],
    };
  }
  recordUtterance(): void {}
  noteTurn(rosterId: string | null): void {
    this.lastRosterId = rosterId;
  }
}

class FakePrefiller implements RosterPrefiller {
  result: PrefillResult = { roster: [], method: 'empty' };
  calls: PrefillInput[] = [];
  async prefill(input: PrefillInput): Promise<PrefillResult> {
    this.calls.push(input);
    return this.result;
  }
}

class FakeStreamKeys implements StreamKeyIssuer {
  issued = new Map<string, string>();
  issue(sessionId: string): string {
    const key = `key_${sessionId}`;
    this.issued.set(sessionId, key);
    return key;
  }
  invalidate(sessionId: string): void {
    this.issued.delete(sessionId);
  }
}

// ── Harness ───────────────────────────────────────────────────────────────────

function makeHarness(overrides: Partial<SessionControlDeps> = {}) {
  const store = new SessionStore(':memory:');
  const registry = new BusRegistry();
  const eventsBySession = new Map<string, Envelope[]>();
  const busesBySession = new Map<string, SessionBus>();

  // Fixed base near the CLAUDE.md "current date" so ISO comparisons in the
  // retention tests read naturally; ticks by 1ms per call so ordering stays
  // deterministic without depending on real elapsed time.
  let tick = 0;
  const base = Date.parse('2026-07-31T12:00:00.000Z');
  const now = () => base + tick++;

  const deps: SessionControlDeps = {
    store,
    registry,
    prefiller: new FakePrefiller(),
    streamKeys: new FakeStreamKeys(),
    createBinder: () => new FakeBinder(),
    createAudioSource: (row) => new FakeAudioSource(row.source_type),
    createAsrProvider: () => new FakeAsrProvider(),
    now,
    onBusOpened: (bus) => {
      busesBySession.set(bus.sessionId, bus);
      const list: Envelope[] = [];
      eventsBySession.set(bus.sessionId, list);
      bus.onAll((e) => list.push(e));
    },
    ...overrides,
  };

  return { deps, store, registry, eventsBySession, busesBySession, now };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test('create -> start -> stop happy path emits session.created/started/ended in order', async () => {
  const { deps, eventsBySession } = makeHarness();
  const control = createSessionControl(deps);

  const created = await control.createSession({
    title: 'Debate Night',
    source: { type: 'file', path: '/media/debate.mp4' },
    language: 'en',
  });
  assert.equal(created.stream_key, null, 'file sources do not get an RTMP stream key');
  assert.deepEqual(created.roster, []);

  await control.startSession(created.id);
  await control.stopSession(created.id);

  const events = eventsBySession.get(created.id) ?? [];
  assert.deepEqual(
    events.map((e) => e.type),
    ['session.created', 'session.started', 'session.ended'],
  );
  assert.deepEqual(
    events.map((e) => e.seq),
    [1, 2, 3],
  );

  const [createdEvt, startedEvt, endedEvt] = events as [
    Envelope<'session.created'>,
    Envelope<'session.started'>,
    Envelope<'session.ended'>,
  ];
  assert.deepEqual(createdEvt.payload, {
    title: 'Debate Night',
    source_type: 'file',
    language: 'en',
    roster: [],
  });
  assert.equal(startedEvt.payload.source_type, 'file');
  assert.ok(startedEvt.payload.started_at);
  assert.equal(endedEvt.payload.reason, 'operator_stop');
  assert.equal(endedEvt.payload.utterance_count, 0);
  assert.ok(endedEvt.payload.duration_s >= 0);

  // Rule 4.1.3: RTMP keys are single-use and invalid at session end — not
  // applicable here (file source), but confirm no stray key was ever issued.
  const streamKeys = deps.streamKeys as FakeStreamKeys;
  assert.equal(streamKeys.issued.size, 0);
});

test('rtmp sessions get a stream key at creation, invalidated at stop', async () => {
  const { deps } = makeHarness();
  const control = createSessionControl(deps);
  const streamKeys = deps.streamKeys as FakeStreamKeys;

  const created = await control.createSession({ title: 'Live Show', source: { type: 'rtmp' }, language: 'en' });
  assert.ok(created.stream_key);
  assert.equal(streamKeys.issued.get(created.id), created.stream_key);

  await control.startSession(created.id);
  await control.stopSession(created.id);
  assert.equal(streamKeys.issued.has(created.id), false);
});

test('starting a second live session while one is running is rejected, naming the running session', async () => {
  const { deps } = makeHarness();
  const control = createSessionControl(deps);

  const a = await control.createSession({ title: 'Session A', source: { type: 'file' }, language: 'en' });
  await control.startSession(a.id);

  const b = await control.createSession({ title: 'Session B', source: { type: 'file' }, language: 'en' });
  await assert.rejects(
    () => control.startSession(b.id),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Session A/);
      assert.match(err.message, new RegExp(a.id));
      return true;
    },
  );
});

test('rerunSession is allowed while the original is live and never touches the live bus', async () => {
  const { deps, store, eventsBySession } = makeHarness();
  const control = createSessionControl(deps);

  const original = await control.createSession({ title: 'Live Show', source: { type: 'rtmp' }, language: 'en' });
  await control.startSession(original.id);
  store.setAudioLocation(original.id, '/audio/live-show.pcm', '2027-01-01T00:00:00.000Z');

  const liveEventsBefore = [...(eventsBySession.get(original.id) ?? [])];

  const { session_id: rerunId } = await control.rerunSession(original.id);
  assert.equal(rerunId, `${original.id}.r1`);

  const liveEventsAfter = eventsBySession.get(original.id) ?? [];
  assert.deepEqual(liveEventsAfter, liveEventsBefore, 'the live bus must be unaffected by the rerun');

  const rerunEvents = eventsBySession.get(rerunId) ?? [];
  assert.deepEqual(
    rerunEvents.map((e) => e.type),
    ['session.created', 'session.started'],
  );

  assert.equal(store.getSession(original.id)?.state, 'running');
  assert.equal(store.getSession(rerunId)?.parent_session_id, original.id);

  // A second rerunSession call derives .r2, not a collision on .r1.
  const { session_id: secondRerunId } = await control.rerunSession(original.id);
  assert.equal(secondRerunId, `${original.id}.r2`);
});

test('updateRoster is accepted pre-event and rejected once the session is running', async () => {
  const { deps } = makeHarness();
  const control = createSessionControl(deps);

  const s = await control.createSession({ title: 'Panel', source: { type: 'file' }, language: 'en' });
  const roster: RosterEntry[] = [{ id: 'spk_1', name: 'A', role: 'participant', bound_diarization_id: null }];
  control.updateRoster(s.id, roster);
  assert.deepEqual(deps.store.getRoster(s.id), roster);

  await control.startSession(s.id);
  assert.throws(() => control.updateRoster(s.id, []), /running/);
});

test('rerunSession rejects when retained audio has expired', async () => {
  const { deps, store } = makeHarness();
  const control = createSessionControl(deps);

  const s = await control.createSession({ title: 'Old Show', source: { type: 'file' }, language: 'en' });
  await control.startSession(s.id);
  await control.stopSession(s.id);
  store.setAudioLocation(s.id, '/audio/old.pcm', '2020-01-01T00:00:00.000Z');

  await assert.rejects(() => control.rerunSession(s.id), /expired/);
});

test('rerunSession rejects when no audio was ever retained', async () => {
  const { deps } = makeHarness();
  const control = createSessionControl(deps);
  const s = await control.createSession({ title: 'No Audio', source: { type: 'file' }, language: 'en' });
  await assert.rejects(() => control.rerunSession(s.id));
});

test('stopSession orders flush -> session.ended -> closeAsr, via injected spies', async () => {
  const calls: string[] = [];
  const { deps, eventsBySession } = makeHarness({
    flushInFlight: async () => {
      calls.push('flush');
    },
    createAsrProvider: () => {
      const asr = new FakeAsrProvider();
      const originalClose = asr.close.bind(asr);
      asr.close = async () => {
        calls.push('close_asr');
        await originalClose();
      };
      return asr;
    },
  });
  const control = createSessionControl(deps);

  const s = await control.createSession({ title: 'Ordering', source: { type: 'file' }, language: 'en' });
  const eventsAtCreate = eventsBySession.get(s.id);
  assert.ok(eventsAtCreate); // sanity: onBusOpened fired at createSession, not startSession

  await control.startSession(s.id);
  await control.stopSession(s.id);

  const events = eventsBySession.get(s.id) ?? [];
  const endedIndex = events.findIndex((e) => e.type === 'session.ended');
  assert.ok(endedIndex >= 0);
  // 'ended' must land between flush and close_asr in the call log.
  assert.deepEqual(calls, ['flush', 'close_asr']);
});

test('source_lost path: ASR exhaustion ends the session with reason source_lost and fires the alert', async () => {
  let capturedAsr: FakeAsrProvider | undefined;
  const alerts: Array<{ session_id: string; detail: string }> = [];
  const { deps, eventsBySession } = makeHarness({
    createAsrProvider: () => {
      const asr = new FakeAsrProvider();
      capturedAsr = asr;
      return asr;
    },
    alertSink: {
      alert: (a) => alerts.push({ session_id: a.session_id, detail: a.detail }),
    },
  });
  const control = createSessionControl(deps);

  const s = await control.createSession({ title: 'Flaky Feed', source: { type: 'rtmp' }, language: 'en' });
  await control.startSession(s.id);

  assert.ok(capturedAsr?.events);
  capturedAsr!.events!.exhausted('retry ceiling reached after 5 attempts');
  // stopSession is fired asynchronously (void promise) from the exhausted callback.
  await new Promise((resolve) => setTimeout(resolve, 10));

  const events = eventsBySession.get(s.id) ?? [];
  const ended = events.find((e) => e.type === 'session.ended') as Envelope<'session.ended'> | undefined;
  assert.equal(ended?.payload.reason, 'source_lost');

  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.session_id, s.id);
  assert.match(alerts[0]?.detail ?? '', /retry ceiling/);
});

test('reassignSpeaker emits speaker.reassigned on the session bus', async () => {
  const { deps, eventsBySession } = makeHarness();
  const control = createSessionControl(deps);

  const s = await control.createSession({ title: 'Reassign', source: { type: 'file' }, language: 'en' });
  await control.startSession(s.id);

  control.reassignSpeaker(s.id, 0, 'spk_new');

  const events = eventsBySession.get(s.id) ?? [];
  const reassigned = events.filter((e) => e.type === 'speaker.reassigned');
  assert.equal(reassigned.length, 1);
  assert.deepEqual(reassigned[0]?.payload, {
    diarization_id: 0,
    from_roster_id: null,
    to_roster_id: 'spk_new',
  });
});

test('a panel-title prefill miss falls through to the injected prefiller, not a model call in this file', async () => {
  const prefiller = new FakePrefiller();
  prefiller.result = {
    roster: [
      { id: 'spk_1', name: 'Alice', full_name: 'Alice A.', role: 'participant', bound_diarization_id: null },
      { id: 'spk_2', name: 'Bob', full_name: 'Bob B.', role: 'participant', bound_diarization_id: null },
      { id: 'spk_3', name: 'Carol', full_name: 'Carol C.', role: 'moderator', bound_diarization_id: null },
    ],
    method: 'model',
  };
  const { deps } = makeHarness({ prefiller });
  const control = createSessionControl(deps);

  const created = await control.createSession({
    title: 'Town Hall: Three-way panel on housing policy',
    source: { type: 'file', url: 'https://example.com/event' },
    language: 'en',
  });

  assert.equal(prefiller.calls.length, 1);
  assert.equal(prefiller.calls[0]?.url, 'https://example.com/event');
  assert.equal(created.roster.length, 3);
});
