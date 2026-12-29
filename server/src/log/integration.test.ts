// ── Integration: real bus, real policy engine, real store → the log ───────────
//
// The other log tests build events by hand. This one lets the actual components
// produce them — SessionBus, the policy engine with its pre-air hold, the record's
// ingest and SQLite store — and then reads the log through the hub, the way a
// running session does. It exists to check the two readings the log depends on, which
// are easy to get subtly wrong when events are hand-made:
//
//   - a held item's `decision` is stamped at hold START; the log must add `held_ms`
//     to find when it actually aired;
//   - a veto inside the hold is a decision with no prior `aired`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import { createPolicyEngine } from '../producer/index.ts';
import { createManualHoldTimer } from '../producer/pre-air.ts';
import { RecordIngest, SqliteEventLogStore } from '../record/index.ts';
import { LogHub } from './hub.ts';
import type { LogItem, LogVerdictItem } from './types.ts';

const SESSION = 'ses_LOGINTEG';

function verdictPayload(claim: string, verdict: 'TRUE' | 'FALSE', utteranceId: string, speaker: string) {
  return {
    claim,
    verdict,
    explanation: 'e',
    speaker_roster_id: speaker,
    source_utterance_ids: [utteranceId],
    sources: [{ url: 'https://x.example/a', publisher: 'x.example' }],
    panel: { outcome: 'unanimous' as const, lens_verdicts: { refute: verdict, sourcing: verdict, framing: verdict } },
    confidence: 0.92,
    confidence_label: 'HIGH' as const,
  };
}

test('what the real engine writes reads back correctly through the hub', async () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: SESSION, clock, onSubscriberError: () => {} });
  const store = new SqliteEventLogStore(':memory:');
  const ingest = new RecordIngest(bus, store);
  ingest.start();
  const timer = createManualHoldTimer();
  const engine = createPolicyEngine(bus, { hold: { timer } });

  const wallStart = Date.now();
  bus.emit('session.created', {
    title: 'Integration',
    source_type: 'file',
    language: 'en',
    roster: [
      { id: 'spk_A', name: 'Ann', role: 'participant', bound_diarization_id: 0 },
      { id: 'spk_B', name: 'Bo', role: 'participant', bound_diarization_id: 1 },
    ],
  });
  bus.emit('session.started', { started_at: new Date(wallStart).toISOString(), source_type: 'file' });

  const say = (start: number, end: number, id: string, who: 'A' | 'B', text: string) => {
    clock.advanceTo(end);
    const e = bus.emit(
      'utterance',
      {
        text,
        speaker: { diarization_id: who === 'A' ? 0 : 1, roster_id: `spk_${who}`, label: who === 'A' ? 'Ann' : 'Bo', binding: 'auto' },
        media_ts_start: start,
        media_ts_end: end,
        asr_confidence: 0.95,
        low_confidence_spans: [],
        suppressed: false,
      },
      start,
    );
    return e.id;
  };

  const uA = say(0, 10, 'a', 'A', 'The bridge cost two hundred million dollars.');
  const uB = say(11, 20, 'b', 'B', 'The tunnel has never flooded.');
  const uC = say(21, 30, 'c', 'B', 'Nobody has ever been fined for it.');

  // TRUE about Ann: airs at once.
  clock.advanceTo(31);
  const trueV = bus.emit('verdict', verdictPayload('Bridge cost $200 million.', 'TRUE', uA, 'spk_A'));

  // FALSE naming Bo: the default gate holds it 5s, then it airs.
  clock.advanceTo(32);
  const heldV = bus.emit('verdict', verdictPayload('The tunnel never flooded.', 'FALSE', uB, 'spk_B'));
  assert.equal(timer.pendingCount(), 1, 'it is being held');
  clock.advanceTo(37);
  timer.fireAll(); // the hold runs out: aired at media 37
  clock.advanceTo(40);
  assert.equal(engine.veto(heldV.id, 'evidence_weak', null), true); // pulled 3s after it aired

  // A second FALSE, vetoed inside its hold: never aired.
  clock.advanceTo(41);
  const preV = bus.emit('verdict', verdictPayload('Nobody has been fined.', 'FALSE', uC, 'spk_B'));
  clock.advanceTo(42);
  assert.equal(engine.veto(preV.id, 'legal_risk', null), true);

  await ingest.flush();
  const hub = new LogHub({ source: store, sessionId: SESSION, delayS: 45, nowMs: () => wallStart + 1_000_000 });
  const op = hub.projection('operator');
  const items = op.turns.flatMap((t) => t.utterances.flatMap((u) => u.items)) as LogItem[];
  const get = (id: string) => items.find((i) => i.id === id) as LogVerdictItem;

  assert.equal(get(trueV.id).status, 'standing');

  const held = get(heldV.id);
  assert.equal(held.status, 'retracted');
  assert.equal(held.retraction?.aired, true);
  assert.equal(held.aired_at, 37, 'decision stamped at hold start (32) + held_ms (5s) = when it really aired');
  assert.equal(held.retraction?.media_ts, 40);
  assert.equal(held.retraction?.aired_duration_s, 3);

  const pre = get(preV.id);
  assert.equal(pre.status, 'retracted');
  assert.equal(pre.retraction?.aired, false, 'caught inside the hold: the audience never saw it');

  // The public view of the same log, with the viewer 38s in (45s delay): the held item
  // has aired (37) and has not been vetoed yet (40).
  const at38 = new LogHub({ source: store, sessionId: SESSION, delayS: 45, nowMs: () => wallStart + (38 + 45) * 1000 });
  const pub = at38.projection('public');
  const pubItems = pub.turns.flatMap((t) => t.utterances.flatMap((u) => u.items));
  assert.equal((pubItems.find((i) => i.id === heldV.id) as LogVerdictItem).status, 'standing');
  assert.equal(pubItems.some((i) => i.id === preV.id), false, 'and the withheld one is nowhere in it');

  // The scoreboard header agrees: Bo's FALSE was vetoed, so nothing counts for Bo.
  const bo = op.summary.find((s) => s.label === 'Bo')!;
  assert.equal(bo.total, 0);
  assert.equal(op.summary.find((s) => s.label === 'Ann')!.held_up, 1);

  ingest.stop();
  bus.close();
  store.close();
});
