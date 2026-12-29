// ── Tests: live hub ───────────────────────────────────────────────────────────
//
// Driven by hand (`tick()`) against the real SQLite store and an injected clock, so
// there are no timers and no sleeping.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteEventLogStore } from '../record/log-store.ts';
import { LogHub, type StreamMessage } from './hub.ts';
import { START_MS, SESSION, buildScenario } from './test-events.ts';
import type { Envelope } from '../core/envelope.ts';
import type { LogTurn } from './types.ts';

const { events } = buildScenario();

function setup(delayS = 45) {
  const store = new SqliteEventLogStore(':memory:');
  let now = START_MS;
  const hub = new LogHub({ source: store, sessionId: SESSION, delayS, nowMs: () => now, resyncEvery: 1000 });
  const append = (from: number, to: number) => {
    for (const e of events) if (e.seq >= from && e.seq <= to) store.append(e);
  };
  return { store, hub, append, setNow: (s: number) => (now = START_MS + s * 1000) };
}

function collect(hub: LogHub, audience: 'operator' | 'public') {
  const msgs: StreamMessage[] = [];
  const off = hub.subscribe(audience, (m) => msgs.push(m));
  return { msgs, off };
}

const seqOf = (id: string): number => events.find((e) => e.id === id)!.seq;

describe('LogHub', () => {
  test('a subscriber is sent the full history first', () => {
    const { hub, append } = setup();
    append(1, seqOf('u5'));
    hub.tick();
    const { msgs } = collect(hub, 'operator');
    assert.equal(msgs.length, 1);
    const m = msgs[0]!;
    assert.equal(m.type, 'snapshot');
    assert.equal(m.type === 'snapshot' && m.projection.counts.utterances, 5);
  });

  test('new speech arrives as a patch that appends turns', () => {
    const { hub, append } = setup();
    append(1, seqOf('u4'));
    hub.tick();
    const { msgs } = collect(hub, 'operator');
    append(seqOf('u4') + 1, seqOf('u5'));
    hub.tick();
    assert.equal(msgs.length, 2);
    const p = msgs[1]!;
    assert.ok(p.type === 'patch');
    assert.equal(p.rest.counts.utterances, 5);
    const sentBefore = msgs[0]!.type === 'snapshot' ? msgs[0]!.projection.turns.length : -1;
    assert.equal(p.from, sentBefore, 'only the new turn is sent');
    assert.equal(p.turns.length, 1);
  });

  test('a late verdict on an older line re-sends from that turn, not from the start', () => {
    const { store, hub } = setup();
    const lastU6 = seqOf('u6');
    for (const e of events) if (e.seq <= lastU6) store.append(e);
    hub.tick();
    const { msgs } = collect(hub, 'operator');
    const snapshot = msgs[0]!;
    assert.ok(snapshot.type === 'snapshot');
    assert.equal(snapshot.projection.turns.length, 5);

    // vrd_true rates u3, which sits in turn index 1 (after the moderator's opening).
    for (const e of events) {
      const d = e.payload as { target_id?: string };
      if (e.id === 'vrd_true' || (e.type === 'decision' && d.target_id === 'vrd_true')) store.append(e);
    }
    hub.tick();
    const patch = msgs[1]!;
    assert.ok(patch.type === 'patch');
    assert.equal(patch.from, 1);
    assert.equal(patch.turns.length, 4);
    assert.equal(patch.rest.counts.rated, 1);
  });

  test('nothing is sent when nothing changed', () => {
    const { hub, append } = setup();
    append(1, 30);
    hub.tick();
    const { msgs } = collect(hub, 'operator');
    hub.tick();
    hub.tick();
    assert.equal(msgs.length, 1);
  });

  test('the public view is held back by the delay and gains lines as the clock moves, with no new events', () => {
    const { hub, append, setNow } = setup(45);
    append(1, events.length);
    setNow(45 + 10); // viewer is 10s into the debate: nothing finished yet
    hub.tick();
    const { msgs } = collect(hub, 'public');
    assert.equal(msgs[0]!.type === 'snapshot' && msgs[0]!.projection.counts.utterances, 1, 'only the 5.5s opening line has ended');

    setNow(45 + 25); // 25s: u1..u3 have ended (u3 ends at 22)
    hub.tick();
    const patch = msgs[msgs.length - 1]!;
    assert.ok(patch.type === 'patch');
    assert.equal(patch.rest.counts.utterances, 3);
  });

  test('operator and public see different things for the same log', () => {
    const { hub, append, setNow } = setup(45);
    append(1, events.length);
    setNow(100 + 45);
    hub.tick();
    assert.equal(hub.projection('operator').counts.utterances, 15);
    assert.ok(hub.projection('public').counts.utterances < 15);
    assert.equal(hub.projection('public').audience, 'public');
  });

  test('a public subscriber never receives a line ahead of the cutoff, across a whole replay', () => {
    const { hub, append, setNow } = setup(45);
    append(1, events.length);
    const { msgs } = collect(hub, 'public');
    let turns: LogTurn[] = [];
    let seen = 0;
    for (let t = 0; t <= 230; t += 5) {
      setNow(45 + t);
      hub.tick();
      // Rebuild what the page would hold by applying every message, snapshot or patch.
      for (; seen < msgs.length; seen++) {
        const m = msgs[seen]!;
        turns = m.type === 'snapshot' ? m.projection.turns : turns.slice(0, m.from).concat(m.turns);
      }
      for (const turn of turns) for (const u of turn.utterances) assert.ok(u.media_ts_end <= t, `${u.id} at t=${t}`);
    }
    assert.ok(msgs.length > 3, 'it did move forward');
    assert.equal(turns.flatMap((x) => x.utterances).length, 15, 'and ended up with everything');
  });

  test('events written after the first read are picked up by polling the store', () => {
    const { hub, append } = setup();
    hub.tick();
    assert.equal(hub.projection('operator').counts.utterances, 0);
    append(1, 20);
    hub.tick();
    assert.ok(hub.projection('operator').counts.utterances > 0);
  });

  test('a gap that fills late is healed by the periodic full re-read', () => {
    const store = new SqliteEventLogStore(':memory:');
    const hub = new LogHub({ source: store, sessionId: SESSION, delayS: 45, nowMs: () => START_MS, resyncEvery: 2 });
    const byseq = new Map<number, Envelope>(events.map((e) => [e.seq, e]));
    for (const seq of [1, 2, 3, 5]) store.append(byseq.get(seq)!); // 4 is missing
    hub.tick();
    store.append(byseq.get(4)!); // arrives late
    hub.tick();
    hub.tick();
    assert.equal(hub.events().length, 5);
  });

  test('unsubscribe stops delivery; stop() clears everyone', () => {
    const { hub, append } = setup();
    append(1, 10);
    hub.tick();
    const a = collect(hub, 'operator');
    a.off();
    append(11, 30);
    hub.tick();
    assert.equal(a.msgs.length, 1);
    collect(hub, 'public');
    assert.equal(hub.clientCount(), 1);
    hub.stop();
    assert.equal(hub.clientCount(), 0);
  });

  test('a throwing subscriber is dropped and does not stop the others', () => {
    const { hub, append } = setup();
    append(1, 10);
    hub.tick();
    const good = collect(hub, 'operator');
    hub.subscribe('operator', (m) => {
      if (m.type === 'patch') throw new Error('socket closed');
    });
    append(11, 30);
    hub.tick();
    append(31, 40);
    hub.tick();
    assert.ok(good.msgs.length >= 3);
    assert.equal(hub.clientCount(), 1);
  });
});
