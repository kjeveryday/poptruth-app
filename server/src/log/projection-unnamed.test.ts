// ── Log projection: unnamed speakers ──────────────────────────────────────────
//
// What aired with no name is shown with no name, and an item that was named later says when
// and by what. Built by the real pipeline and cue engine over a fictional transcript.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry } from '../core/envelope.ts';
import { createConfidenceGate } from '../feed/confidence/gate.ts';
import { RosterNameMatcher } from '../feed/names.ts';
import { TranscriptionPipeline } from '../feed/pipeline.ts';
import { RosterSpeakerBinder } from '../feed/speakers/binder.ts';
import { SpeakerCueEngine } from '../feed/speakers/cues.ts';
import { computeLog } from './projection.ts';
import type { LogVerdictItem } from './types.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_HOST', name: 'Moderator', role: 'moderator', bound_diarization_id: null },
  { id: 'spk_CALLOWAY', name: 'Calloway', full_name: 'Rhea Calloway', role: 'participant', bound_diarization_id: null },
  { id: 'spk_BRANDT', name: 'Brandt', full_name: 'Mateo Brandt', role: 'participant', bound_diarization_id: null },
];

function session() {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_LOGUN', clock, onSubscriberError: (r) => { throw r.error; } });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  bus.emit('session.created', { title: 't', source_type: 'file', language: 'en', roster: ROSTER });
  const binder = new RosterSpeakerBinder();
  binder.setRoster(ROSTER.map((r) => ({ ...r })));
  binder.freeze();
  const cues = new SpeakerCueEngine({ binder, matcher: new RosterNameMatcher(binder.roster), note: () => {} });
  const pipeline = new TranscriptionPipeline({
    bus, binder, cues, gate: createConfidenceGate({ onAlignmentFallback: () => {} }), onWarning: () => {}, onSuppression: () => {},
  });
  const say = (voice: number, text: string, at: number): Envelope<'utterance'> => {
    const tokens = text.split(' ');
    clock.advanceTo(at + tokens.length * 0.3);
    return pipeline.handleUtterance({
      text, media_ts_start: at, media_ts_end: at + tokens.length * 0.3, confidence: 0.97, diarization_id: voice,
      words: tokens.map((word, i) => ({ word, start: at + i * 0.3, end: at + i * 0.3 + 0.25, confidence: 0.97, diarization_id: voice })),
    })!;
  };
  const air = (line: Envelope<'utterance'>, at: number): string => {
    clock.advanceTo(at);
    const v = bus.emit('verdict', {
      claim: `claim from ${line.payload.text}`, claim_label: 'A claim', verdict: 'FALSE', explanation: 'x',
      speaker_roster_id: line.payload.speaker.roster_id, source_utterance_ids: [line.id],
      sources: [{ url: 'https://port-alder-ledger.example/a', publisher: 'Port Alder Ledger', quote: 'Base adult fare rises from $1.50 to $2.00.' }],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } }, confidence: 0.92, confidence_label: 'HIGH',
    });
    bus.emit('decision', { target_id: v.id, track: 'verdict', outcome: 'aired', confidence: 0.92, thresholds: { air: 0.75, suppress: 0.45 }, auto: true, decided_at_media_ts: at });
    return v.id;
  };
  return { events, say, air, pipeline };
}

function verdictItem(events: Envelope[], id: string): LogVerdictItem {
  const log = computeLog('ses_LOGUN', events, { audience: 'public' });
  for (const t of log.turns) for (const u of t.utterances) for (const i of u.items) if (i.id === id && i.kind === 'verdict') return i;
  throw new Error(`no item ${id}`);
}

test('aired with no name and named later: the item says when, and by what', () => {
  const s = session();
  s.say(0, 'Good evening.', 0);
  const line = s.say(1, 'Ask anyone who rides the bus. It costs half again what it did in 2023.', 20); // Calloway, by order
  const id = s.air(line, 30);
  s.say(1, 'Thank you. My name is Mateo Brandt.', 40);

  const item = verdictItem(s.events, id);
  assert.equal(item.speaker.roster_id, 'spk_BRANDT');
  assert.deepEqual(item.speaker.named_later, { at: 40, by: 'self_introduction' });
});

test('never confirmed: shown unnamed, in the transcript and on the item', () => {
  const s = session();
  s.say(0, 'Good evening.', 0);
  const line = s.say(1, 'The harbor levy pays for itself twice over.', 20);
  const id = s.air(line, 30);

  const item = verdictItem(s.events, id);
  assert.equal(item.speaker.unnamed, true);
  assert.equal(item.speaker.roster_id, null);
  assert.equal(item.speaker.label, 'Unnamed');
  const log = computeLog('ses_LOGUN', s.events, { audience: 'public' });
  const turn = log.turns.find((t) => t.utterances.some((u) => u.id === line.id))!;
  assert.equal(turn.speaker.unnamed, true);
  assert.ok(!JSON.stringify(log.turns).includes('"Calloway"'), 'the guessed name appears nowhere in the transcript');
});

test('confirmed by the producer before it aired: named, with no named_later', () => {
  const s = session();
  s.say(0, 'Good evening.', 0);
  const line = s.say(1, 'Thanks for having me tonight.', 20);
  s.pipeline.reassignSpeaker(1, 'spk_CALLOWAY', 'stretch');
  const id = s.air(line, 30);
  const item = verdictItem(s.events, id);
  assert.equal(item.speaker.roster_id, 'spk_CALLOWAY');
  assert.equal(item.speaker.named_later, undefined);
  assert.equal(item.speaker.unnamed, undefined);
});
