// ── Unnamed until confirmed: the feed's side ─────────────────────────────────
//
// The owner's decision (2026-10-14): a card whose speaker rests on speaking order alone airs
// with no name, and the producer can assign the voice from the control page. These cover what
// the feed records for it — `speaker.confirmed`, the displaced half of a swap, the producer's
// scope — and the replay rule every consumer uses to decide whether a line is named.
// Fictional names throughout.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../../core/bus.ts';
import { ManualMediaClock } from '../../core/clock.ts';
import type { Envelope, RosterEntry } from '../../core/envelope.ts';
import { SpeakerCorrections, basisNames, claimNamed } from '../../core/speaker-replay.ts';
import { createConfidenceGate } from '../confidence/gate.ts';
import { RosterNameMatcher } from '../names.ts';
import { TranscriptionPipeline } from '../pipeline.ts';
import type { AsrUtterance } from '../types.ts';
import { RosterSpeakerBinder } from './binder.ts';
import { SpeakerCueEngine } from './cues.ts';

const HOST = 'spk_HOST';
const CALLOWAY = 'spk_CALLOWAY';
const BRANDT = 'spk_BRANDT';

function rig(opts: { cues?: boolean } = {}) {
  const roster: RosterEntry[] = [
    { id: HOST, name: 'Moderator', role: 'moderator', bound_diarization_id: null },
    { id: CALLOWAY, name: 'Calloway', full_name: 'Rhea Calloway', role: 'participant', bound_diarization_id: null },
    { id: BRANDT, name: 'Brandt', full_name: 'Mateo Brandt', role: 'participant', bound_diarization_id: null },
  ];
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_CONFIRM', clock, onSubscriberError: (r) => { throw r.error; } });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const binder = new RosterSpeakerBinder();
  binder.setRoster(roster);
  binder.freeze();
  const cues = opts.cues === false ? null : new SpeakerCueEngine({ binder, matcher: new RosterNameMatcher(binder.roster), note: () => {} });
  const pipeline = new TranscriptionPipeline({
    bus, binder, ...(cues ? { cues } : {}), gate: createConfidenceGate({ onAlignmentFallback: () => {} }), onWarning: () => {}, onSuppression: () => {},
  });
  const say = (voice: number, text: string, at: number): Envelope<'utterance'> => {
    const tokens = text.split(' ');
    const u: AsrUtterance = {
      text, media_ts_start: at, media_ts_end: at + tokens.length * 0.3, confidence: 0.97, diarization_id: voice,
      words: tokens.map((word, i) => ({ word, start: at + i * 0.3, end: at + i * 0.3 + 0.25, confidence: 0.97, diarization_id: voice })),
    };
    clock.advanceTo(u.media_ts_end);
    return pipeline.handleUtterance(u)!;
  };
  const of = <T extends Envelope['type']>(type: T) => events.filter((e): e is Envelope<T> => e.type === type).map((e) => e.payload);
  return { bus, clock, binder, pipeline, events, say, of };
}

// ── speaker.confirmed from a cue ─────────────────────────────────────────────

test('a self-introduction that agrees with the order guess confirms it: no move, a speaker.confirmed', () => {
  const r = rig();
  r.say(0, 'Good evening and welcome.', 0);
  const before = r.say(1, 'Thank you for having me.', 10); // Calloway, by order
  assert.equal(before.payload.speaker.basis, 'order');
  const intro = r.say(1, 'My name is Rhea Calloway.', 14);

  assert.equal(r.of('speaker.reassigned').length, 0, 'nothing moved');
  assert.deepEqual(r.of('speaker.confirmed'), [
    { diarization_id: 1, roster_id: CALLOWAY, from_media_ts: 10, basis: 'self_introduction', evidence_text: 'My name is Rhea Calloway.' },
  ]);
  assert.equal(intro.payload.speaker.basis, 'self_introduction', 'the introduction itself is named');
});

test('a moderator presenting the candidates while already on the moderator entry confirms that binding', () => {
  const r = rig();
  r.say(0, 'Good evening.', 0);
  r.say(0, 'Please welcome Mayor Rhea Calloway and councillor Mateo Brandt.', 3);
  assert.deepEqual(r.of('speaker.confirmed').map((p) => [p.diarization_id, p.roster_id, p.basis, p.from_media_ts]), [[0, HOST, 'roster_introduction', 0]]);
});

test('a confirmation is said once: a second agreeing cue emits nothing', () => {
  const r = rig();
  r.say(0, 'Hello.', 0);
  r.say(1, 'My name is Rhea Calloway.', 5);
  r.say(1, 'I am Rhea Calloway, and I approve this message.', 8);
  assert.equal(r.of('speaker.confirmed').length, 1);
});

test('the displaced half of a system swap is marked: where it lands is a guess', () => {
  const r = rig();
  r.say(0, 'Hello.', 0);
  r.say(1, 'Thanks.', 3); // Calloway by order; it is Brandt
  r.say(2, 'Glad to be here.', 6); // Brandt by order; it is Calloway
  r.say(1, 'My name is Mateo Brandt.', 9);
  assert.deepEqual(r.of('speaker.reassigned').map((p) => [p.diarization_id, p.to_roster_id, p.displaced ?? false]), [
    [1, BRANDT, false],
    [2, CALLOWAY, true],
  ]);
});

// ── The producer ─────────────────────────────────────────────────────────────

test('the producer assigning a voice to the name it already has confirms it, as speaker.confirmed (basis operator)', () => {
  const r = rig();
  r.say(0, 'Hello.', 0);
  r.say(1, 'Thanks.', 3);
  r.pipeline.reassignSpeaker(1, CALLOWAY, 'stretch');
  assert.equal(r.of('speaker.reassigned').length, 0, 'a same-name reassignment would read as a changed target to the rhetoric track');
  assert.deepEqual(r.of('speaker.confirmed'), [{ diarization_id: 1, roster_id: CALLOWAY, basis: 'operator', from_media_ts: 3 }]);
  assert.equal(r.binder.basisFor(1), 'operator');
});

test('the producer\'s scope: "stretch" starts where the voice began speaking, "now" at the present media time', () => {
  const r = rig();
  r.say(0, 'Hello.', 0);
  r.say(1, 'Thanks.', 3);
  r.say(1, 'And another thing.', 6);
  r.pipeline.reassignSpeaker(1, BRANDT, 'stretch');
  assert.equal(r.of('speaker.reassigned').at(-1)!.from_media_ts, 3);

  r.clock.advanceTo(42);
  r.pipeline.reassignSpeaker(1, CALLOWAY, 'now');
  const last = r.of('speaker.reassigned').at(-1)!;
  assert.equal(last.from_media_ts, 42, 'only what it says from now on');
  const replay = new SpeakerCorrections();
  for (const p of r.of('speaker.reassigned')) replay.apply(p);
  assert.equal(replay.rosterOf(1, 6, CALLOWAY), BRANDT, 'the earlier lines keep the stretch assignment');
});

test('without the cue engine, "stretch" falls back to the span the binding covers (the whole voice)', () => {
  const r = rig({ cues: false });
  r.say(0, 'Hello.', 0);
  r.say(1, 'Thanks.', 3);
  r.pipeline.reassignSpeaker(1, BRANDT, 'stretch');
  assert.equal('from_media_ts' in r.of('speaker.reassigned').at(-1)!, false);
});

test('the interim ticker never carries a guessed name; a confirmed one it does', () => {
  const r = rig();
  r.say(0, 'Hello.', 0);
  r.say(1, 'Thanks.', 3);
  const labels: string[] = [];
  r.bus.onInterim((t) => labels.push(t.speaker_label));
  r.pipeline.handleInterim({ text: 'partial', diarization_id: 1 });
  r.pipeline.reassignSpeaker(1, CALLOWAY, 'stretch');
  r.pipeline.handleInterim({ text: 'partial', diarization_id: 1 });
  assert.deepEqual(labels, ['', 'Calloway']);
});

// ── The replay rule ──────────────────────────────────────────────────────────

test('replay: a line is named by its basis, a cue or operator correction, or a confirmation; never by a displaced landing', () => {
  assert.equal(basisNames('order'), false);
  assert.equal(basisNames('none'), false);
  assert.equal(basisNames('self_introduction'), true);
  assert.equal(basisNames(undefined), true, 'an older record was shown named, and is read that way');

  const c = new SpeakerCorrections();
  const guess = { roster_id: CALLOWAY, basis: 'order' };
  assert.deepEqual(c.line(1, 5, guess), { roster_id: CALLOWAY, named: false });
  c.confirm({ diarization_id: 1, roster_id: CALLOWAY, basis: 'operator', from_media_ts: 10 }, { seq: 20, media_ts: 30 });
  assert.deepEqual(c.line(1, 5, guess), { roster_id: CALLOWAY, named: false }, 'before the confirmation\'s start');
  assert.deepEqual(c.line(1, 12, guess), { roster_id: CALLOWAY, named: true });
  assert.deepEqual(c.line(1, 12, guess, 19), { roster_id: CALLOWAY, named: false }, 'as it stood before seq 20');
  assert.deepEqual(c.firstAfter(1, 12, 19), { seq: 20, media_ts: 30, basis: 'operator' });

  c.apply({ diarization_id: 2, from_roster_id: BRANDT, to_roster_id: CALLOWAY, basis: 'self_introduction', displaced: true });
  assert.deepEqual(c.line(2, 0, { roster_id: BRANDT, basis: 'self_introduction' }), { roster_id: CALLOWAY, named: false });
});

test('claimNamed: every source line credited to the person must be named', () => {
  assert.equal(claimNamed(CALLOWAY, [{ roster_id: CALLOWAY, named: true }]), true);
  assert.equal(claimNamed(CALLOWAY, [{ roster_id: CALLOWAY, named: true }, { roster_id: CALLOWAY, named: false }]), false);
  assert.equal(claimNamed(CALLOWAY, [{ roster_id: CALLOWAY, named: true }, { roster_id: BRANDT, named: false }]), true);
  assert.equal(claimNamed(null, []), false);
});
