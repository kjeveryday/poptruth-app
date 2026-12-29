// ── Speaker cue tests ─────────────────────────────────────────────────────────
//
// The regression shape: the roster lists two candidates in the order the operator guessed,
// the first candidate to speak is the other one, and the transcript says so — the moderator
// names him, then he names himself. All names here are fictional; the ASR spelling drift
// (Al Nour / Al Noor / Al Nur) is the pattern a real debate produced.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../../core/bus.ts';
import { ManualMediaClock } from '../../core/clock.ts';
import type { Envelope, RosterEntry } from '../../core/envelope.ts';
import { createConfidenceGate } from '../confidence/gate.ts';
import { RosterNameMatcher } from '../names.ts';
import { TranscriptionPipeline } from '../pipeline.ts';
import type { AsrUtterance, AsrWord } from '../types.ts';
import { RosterSpeakerBinder } from './binder.ts';
import {
  ADDRESS_MIN_ANSWER_S,
  ADDRESS_WINDOW_S,
  SELF_INTRO_MAX_UTTERANCES,
  SpeakerCueEngine,
  findSelfIntroduction,
  lastNamedParticipant,
} from './cues.ts';

const MOD = 'spk_MOD';
const KING = 'spk_KING';
const NOOR = 'spk_NOOR';

function makeRoster(): RosterEntry[] {
  return [
    { id: MOD, name: 'Moderator', role: 'moderator', bound_diarization_id: null },
    { id: KING, name: 'King', full_name: 'Rowan King', role: 'participant', bound_diarization_id: null },
    { id: NOOR, name: 'Al-Noor', full_name: 'Tariq Al-Noor', role: 'participant', bound_diarization_id: null },
  ];
}

function utt(voice: number, text: string, start: number, end: number, conf: number | Record<string, number> = 0.97): AsrUtterance {
  const tokens = text.split(/\s+/);
  const step = (end - start) / tokens.length;
  const words: AsrWord[] = tokens.map((w, i) => ({
    word: w,
    start: start + i * step,
    end: start + (i + 1) * step,
    confidence: typeof conf === 'number' ? conf : (conf[w.replace(/[^A-Za-z]/g, '')] ?? 0.97),
    diarization_id: voice,
  }));
  const mean = words.reduce((a, w) => a + w.confidence, 0) / words.length;
  return { text, words, media_ts_start: start, media_ts_end: end, confidence: mean, diarization_id: voice };
}

interface Rig {
  pipeline: TranscriptionPipeline;
  binder: RosterSpeakerBinder;
  engine: SpeakerCueEngine;
  events: Envelope[];
  notes: string[];
  feed(u: AsrUtterance): void;
  of<T extends Envelope['type']>(type: T): Array<Envelope<T>>;
}

function rig(opts: { withCues?: boolean; noorFirst?: boolean } = {}): Rig {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_CUES', clock, onSubscriberError: () => {} });
  const binder = new RosterSpeakerBinder();
  const entries = makeRoster();
  // The roster as the operator guessed it the second time: Moderator, Al-Noor, King.
  binder.setRoster(opts.noorFirst ? [entries[0]!, entries[2]!, entries[1]!] : entries);
  binder.freeze();
  const notes: string[] = [];
  const engine = new SpeakerCueEngine({ binder, matcher: new RosterNameMatcher(binder.roster), note: (m) => notes.push(m) });
  const pipeline = new TranscriptionPipeline({
    bus,
    binder,
    gate: createConfidenceGate({ onAlignmentFallback: () => {} }),
    ...(opts.withCues === false ? {} : { cues: engine }),
    onSuppression: () => {},
    onWarning: () => {},
  });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  return {
    pipeline,
    binder,
    engine,
    events,
    notes,
    feed(u) {
      clock.advanceTo(u.media_ts_end);
      pipeline.handleUtterance(u);
    },
    of: <T extends Envelope['type']>(type: T) => events.filter((e): e is Envelope<T> => e.type === type),
  };
}

function utteranceBy(r: Rig, text: string): Envelope<'utterance'> {
  const e = r.of('utterance').find((x) => x.payload.text === text);
  assert.ok(e, `no utterance "${text}"`);
  return e;
}

// ── The regression ────────────────────────────────────────────────────────────

test('regression: the moderator names a candidate and he names himself; first-voice order had the wrong one', () => {
  const r = rig();
  r.feed(utt(0, 'Good evening and welcome to the debate.', 0, 4));
  r.feed(utt(0, 'Doctor Al Nour, you get the first opening statement tonight.', 5, 10));
  // The first candidate to speak. "Nour" is a low-confidence word, as it was on the real run.
  r.feed(utt(1, 'Thank you. I am so grateful to be here. My name is Tariq Al Nour.', 12, 18, { Nour: 0.55 }));

  // Order bound him to King (speaker.bound) and the self-introduction corrected it at once.
  assert.deepEqual(r.of('speaker.bound').map((e) => [e.payload.diarization_id, e.payload.roster_id]), [
    [0, MOD],
    [1, KING],
  ]);
  const reassigned = r.of('speaker.reassigned');
  assert.equal(reassigned.length, 1);
  assert.deepEqual(reassigned[0]!.payload, {
    diarization_id: 1,
    from_roster_id: KING,
    to_roster_id: NOOR,
    from_media_ts: 12, // the voice's first line: the whole voice
    basis: 'self_introduction',
    evidence_text: 'My name is Tariq Al Nour.',
  });

  // The utterance that contains the cue is already attributed correctly, and the
  // correction was emitted before it so a consumer sees them in causal order.
  const spoken = utteranceBy(r, 'Thank you. I am so grateful to be here. My name is Tariq Al Nour.');
  assert.equal(spoken.payload.speaker.roster_id, NOOR);
  assert.equal(spoken.payload.speaker.label, 'Al-Noor');
  assert.ok(reassigned[0]!.seq < spoken.seq);

  // The other candidate arrives later and takes the entry that was freed — no swap needed.
  r.feed(utt(0, 'Next up, Congressman King, you have one minute.', 30, 34));
  r.feed(utt(2, 'Well, thank you to everyone tuning in tonight.', 35, 39));
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 2)?.roster_id, KING);
  assert.equal(r.of('speaker.reassigned').length, 1, 'nothing else needed correcting');

  // And the moderator's words agree with where both ended up.
  assert.deepEqual(r.binder.bindings().map((b) => [b.diarization_id, b.roster_id, b.basis]), [
    [0, MOD, 'order'],
    [1, NOOR, 'self_introduction'],
    [2, KING, 'moderator_address'],
  ]);
});

test('without cues the same transcript keeps the wrong order-based binding (what ran on the first real debate)', () => {
  const r = rig({ withCues: false });
  r.feed(utt(0, 'Doctor Al Nour, you get the first opening statement tonight.', 5, 10));
  r.feed(utt(1, 'My name is Tariq Al Nour.', 12, 15));
  assert.equal(r.of('speaker.reassigned').length, 0);
  assert.equal(utteranceBy(r, 'My name is Tariq Al Nour.').payload.speaker.roster_id, KING);
});

test('a swap: both candidates were already bound in the wrong order, and a self-introduction exchanges them', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome to the debate.', 0, 3));
  r.feed(utt(1, 'Well, I will start with the economy.', 4, 8));
  r.feed(utt(2, 'And I have a different view of it entirely.', 9, 13));
  assert.deepEqual(r.binder.bindings().map((b) => b.roster_id), [MOD, KING, NOOR]);

  r.feed(utt(1, "Let me be clear. I'm Tariq Al-Noor and I have run a clinic for ten years.", 14, 20));
  const reassigned = r.of('speaker.reassigned');
  assert.deepEqual(reassigned.map((e) => [e.payload.diarization_id, e.payload.from_roster_id, e.payload.to_roster_id, e.payload.basis]), [
    [1, KING, NOOR, 'self_introduction'],
    [2, NOOR, KING, 'self_introduction'],
  ]);
  assert.deepEqual(r.binder.roster.map((e) => e.bound_diarization_id), [0, 2, 1], 'no roster entry holds two voices');
});

test('an operator binding is never overridden by a cue', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'Thank you for having me.', 3, 5));
  r.pipeline.reassignSpeaker(1, KING); // the operator says voice 1 is King, deliberately
  const before = r.of('speaker.reassigned').length;

  r.feed(utt(1, 'My name is Tariq Al-Noor.', 6, 9));
  assert.equal(r.of('speaker.reassigned').length, before, 'no automatic reassignment');
  assert.equal(r.binder.basisFor(1), 'operator');
  assert.match(r.notes.join('\n'), /operator/);
});

test('a cue never takes an entry from a voice the operator bound', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'Thank you.', 3, 4));
  r.feed(utt(2, 'And thank you.', 5, 6));
  r.pipeline.reassignSpeaker(2, NOOR); // operator: voice 2 is Al-Noor
  const before = r.of('speaker.reassigned').length;

  r.feed(utt(1, 'My name is Tariq Al-Noor.', 7, 9)); // voice 1 claims the same name
  assert.equal(r.of('speaker.reassigned').length, before);
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 2)?.roster_id, NOOR);
});

test('two voices cannot both claim one name: the second self-introduction does not displace the first', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'My name is Tariq Al-Noor.', 3, 5));
  r.feed(utt(2, "I'm Tariq Al Noor too, apparently.", 6, 9));
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 1)?.roster_id, NOOR);
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 2)?.roster_id, KING, 'it keeps what order gave it');
  assert.deepEqual(r.binder.roster.map((e) => e.bound_diarization_id), [0, 2, 1], 'one voice per entry');
  assert.match(r.notes.join('\n'), /occupant_stronger/);
});

test('how late: a self-introduction counts only among a voice\'s first utterances', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  for (let i = 0; i < SELF_INTRO_MAX_UTTERANCES; i++) r.feed(utt(1, `Point number ${i + 1} about the budget.`, 3 + i * 3, 5 + i * 3));
  r.feed(utt(1, 'My name is Tariq Al-Noor.', 30, 32));
  assert.equal(r.of('speaker.reassigned').length, 0, 'the sixth utterance is too late');
  assert.equal(r.binder.basisFor(1), 'order');
});

test('the fifth utterance is still in time', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  for (let i = 0; i < SELF_INTRO_MAX_UTTERANCES - 1; i++) r.feed(utt(1, `Point number ${i + 1} about the budget.`, 3 + i * 3, 5 + i * 3));
  r.feed(utt(1, 'My name is Tariq Al-Noor.', 30, 32));
  assert.equal(r.of('speaker.reassigned').length, 1);
});

test('a suppressed (unreliable) utterance is still read for cues: names are what the gate distrusts', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'My name is Tariq Al Nour.', 3, 6, 0.4));
  const u = utteranceBy(r, 'My name is Tariq Al Nour.');
  assert.equal(u.payload.suppressed, true, 'the mean confidence is far below the threshold');
  assert.equal(u.payload.speaker.roster_id, NOOR, 'and the cue still fired');
});

// ── Moderator address ─────────────────────────────────────────────────────────

test('moderator address: contradicting an order binding raises a suggestion and changes nothing', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome to the debate.', 0, 3));
  r.feed(utt(0, 'Doctor Al Noor, you have the floor.', 4, 7));
  r.feed(utt(1, 'Thank you, Moderator. The economy is the issue.', 9, 13)); // no self-introduction

  assert.equal(r.of('speaker.reassigned').length, 0, 'a moderator address alone moves nothing');
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 1)?.roster_id, KING);
  const suggestions = r.engine.suggestions();
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0]!.diarization_id, 1);
  assert.equal(suggestions[0]!.roster_id, NOOR);
  assert.equal(suggestions[0]!.evidence_text, 'Doctor Al Noor, you have the floor.');
});

test('moderator address: accepting is an ordinary operator reassignment (swap included), and the suggestion goes away', () => {
  const r = rig();
  r.feed(utt(0, 'Doctor Al Noor, you have the floor.', 0, 3));
  r.feed(utt(1, 'Thank you.', 5, 6));
  r.feed(utt(2, 'And thank you too.', 7, 8));
  const [s] = r.engine.suggestions();
  assert.ok(s);

  r.pipeline.reassignSpeaker(s.diarization_id, s.roster_id);
  assert.deepEqual(r.binder.roster.map((e) => e.bound_diarization_id), [0, 2, 1]);
  assert.equal(r.binder.basisFor(1), 'operator');
  assert.deepEqual(r.engine.suggestions(), [], 'it no longer applies');
  assert.equal(r.of('speaker.reassigned').every((e) => e.payload.basis === undefined), true, 'an operator correction carries no cue basis');
});

test('moderator address: dismissing stays dismissed', () => {
  const r = rig();
  r.feed(utt(0, 'Doctor Al Noor, you have the floor.', 0, 3));
  r.feed(utt(1, 'Thank you.', 5, 6));
  const [s] = r.engine.suggestions();
  assert.equal(r.engine.dismiss(s!.id), true);
  assert.equal(r.engine.dismiss(s!.id), false);
  assert.deepEqual(r.engine.suggestions(), []);
  // The same contradiction later does not bring it back.
  r.feed(utt(0, 'Doctor Al Noor, again.', 20, 22));
  r.feed(utt(2, 'Hm.', 23, 24));
  r.feed(utt(1, 'Yes.', 25, 26));
  assert.equal(r.engine.suggestions().filter((x) => x.id === s!.id).length, 0);
});

test('moderator address: agreeing with the binding corroborates it', () => {
  const r = rig();
  r.feed(utt(0, 'Congressman King, you have one minute.', 0, 3));
  r.feed(utt(1, 'Thank you. I will be brief.', 4, 7));
  assert.equal(r.binder.basisFor(1), 'moderator_address');
  assert.deepEqual(r.engine.suggestions(), []);
});

test('moderator address: the last name in the moderator\'s words is the one who is next', () => {
  const m = new RosterNameMatcher(makeRoster());
  const isParticipant = (id: string): boolean => id !== MOD;
  const cue = lastNamedParticipant('Thank you, Doctor Al Noor. Next up, Congressman King, you have one minute.', m, isParticipant);
  assert.equal(cue?.match.roster_id, KING);
  assert.equal(cue?.quote, 'Next up, Congressman King, you have one minute.');
});

test('moderator address: stale after the window, and a pending name is used once', () => {
  const r = rig();
  r.feed(utt(0, 'Doctor Al Noor, you have the floor.', 0, 3));
  r.feed(utt(1, 'Eventually, thank you.', 3 + ADDRESS_WINDOW_S + 1, 3 + ADDRESS_WINDOW_S + 4));
  assert.deepEqual(r.engine.suggestions(), [], 'too long after the moderator spoke');
});

test('moderator address: only a moderator-bound voice can address; a candidate naming the other does not count', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'My opponent, Tariq Al-Noor, has never held office.', 3, 6)); // voice 1 is bound King, naming Noor
  r.feed(utt(2, 'That is simply untrue.', 7, 9));
  assert.deepEqual(r.engine.suggestions(), []);
});

test('moderator address does not outweigh a self-introduction, and does not suggest against a voice the operator set', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'My name is Tariq Al-Noor.', 3, 5));
  r.feed(utt(0, 'Congressman King, your response.', 6, 8));
  r.feed(utt(1, 'Well, I disagree.', 9, 11)); // mis-diarized: the moderator named King but voice 1 answered
  assert.deepEqual(r.engine.suggestions(), []);
  assert.equal(r.binder.basisFor(1), 'self_introduction');
});

// ── Repeated address: naming a voice that lost its slot to a voice-over ───────
//
// Roster order Moderator, King, Al-Noor. Voice 0 moderates, voice 1 is King, and a one-line
// voice-over (voice 2) takes Al-Noor's slot by order, so Al-Noor himself (voice 3) has none.

function slotLostToVoiceOver(): Rig {
  const r = rig();
  r.feed(utt(0, 'Good evening.', 0, 2));
  r.feed(utt(1, 'Good evening to you.', 3, 5));
  r.feed(utt(2, 'Live from our studios.', 6, 8));
  return r;
}

const holds = (r: Rig, voice: number): string | null =>
  r.binder.bindings().find((b) => b.diarization_id === voice)?.roster_id ?? null;

const ANSWER_S = ADDRESS_MIN_ANSWER_S + 5;

test('repeated address: a voice with no name is named on the second hand-over, from its current stretch', () => {
  const r = slotLostToVoiceOver();
  r.feed(utt(0, 'We begin with Doctor Al Noor.', 10, 12));
  r.feed(utt(3, 'The plant closed because nobody fought for it.', 13, 13 + ANSWER_S));
  assert.equal(holds(r, 3), null, 'once is a suggestion');
  assert.equal(r.engine.suggestions().length, 1);

  r.feed(utt(0, 'Doctor Al Noor, a question from a viewer.', 200, 203));
  r.feed(utt(3, 'It starts with the schools.', 204, 210));
  assert.equal(holds(r, 3), NOOR);
  assert.equal(holds(r, 2), null, 'the voice-over loses the slot order gave it');
  assert.deepEqual(r.of('speaker.reassigned').map((e) => [e.payload.diarization_id, e.payload.to_roster_id, e.payload.basis, e.payload.from_media_ts]), [
    [3, NOOR, 'moderator_address', 204],
    [2, null, 'moderator_address', 204],
  ]);
  assert.equal(utteranceBy(r, 'It starts with the schools.').payload.speaker.roster_id, NOOR);
  assert.deepEqual(r.engine.suggestions(), []);
});

test('repeated address: a co-moderator is not named after the candidate they speak after', () => {
  // Interjections only: never an answer's worth of speech.
  const short = slotLostToVoiceOver();
  for (const t of [10, 40, 70]) {
    short.feed(utt(0, 'That was Doctor Al Noor.', t, t + 2));
    short.feed(utt(3, 'And time.', t + 3, t + 4));
  }
  assert.equal(holds(short, 3), null, 'too little speech');

  // Speaks at length, but names the candidate.
  const names = slotLostToVoiceOver();
  names.feed(utt(0, 'That was Doctor Al Noor.', 10, 12));
  names.feed(utt(3, 'I have a long question for Doctor Al Noor about the plant.', 13, 13 + ANSWER_S));
  names.feed(utt(0, 'Doctor Al Noor, go on.', 60, 62));
  names.feed(utt(3, 'Before that, one more thing.', 63, 66));
  assert.equal(holds(names, 3), null, 'nobody hands themselves the floor by name');

  // Speaks after both candidates are named.
  const both = slotLostToVoiceOver();
  both.feed(utt(0, 'We begin with Doctor Al Noor.', 10, 12));
  both.feed(utt(3, 'A long question from the audience tonight.', 13, 13 + ANSWER_S));
  both.feed(utt(0, 'Congressman King, you next.', 60, 62));
  both.feed(utt(3, 'Another long question from the audience.', 63, 63 + ANSWER_S));
  both.feed(utt(0, 'Doctor Al Noor, go on.', 120, 122));
  both.feed(utt(3, 'And one more.', 123, 126));
  assert.equal(holds(both, 3), null, 'handed the floor under two names');
});

test('repeated address: thanks do not count, and a dismissed suggestion is never overruled', () => {
  const thanks = slotLostToVoiceOver();
  thanks.feed(utt(0, 'Thank you, Doctor Al Noor.', 10, 12));
  thanks.feed(utt(3, 'Now to a long question on roads.', 13, 13 + ANSWER_S));
  thanks.feed(utt(0, 'Thank you, Doctor Al Noor.', 60, 62));
  thanks.feed(utt(3, 'Now to schools.', 63, 66));
  assert.equal(holds(thanks, 3), null);

  const no = slotLostToVoiceOver();
  no.feed(utt(0, 'We begin with Doctor Al Noor.', 10, 12));
  no.feed(utt(3, 'The plant closed because nobody fought for it.', 13, 13 + ANSWER_S));
  assert.equal(no.engine.dismiss(no.engine.suggestions()[0]!.id), true);
  no.feed(utt(0, 'Doctor Al Noor, a question.', 60, 62));
  no.feed(utt(3, 'It starts with the schools.', 63, 66));
  assert.equal(holds(no, 3), null, 'the producer said no');
});

test('repeated address: a voice that already has a slot by order is still only suggested', () => {
  const r = rig();
  r.feed(utt(0, 'Good evening.', 0, 2));
  for (const t of [10, 60]) {
    r.feed(utt(0, 'What do you make of that, from Doctor Al Noor?', t, t + 2));
    r.feed(utt(1, 'I disagree with all of it, and here is why.', t + 3, t + 3 + ANSWER_S)); // King, by order
  }
  assert.equal(holds(r, 1), KING);
  assert.equal(r.engine.suggestions().length, 1);
});

// ── Detection details ─────────────────────────────────────────────────────────

test('what counts as an introduction', () => {
  const m = new RosterNameMatcher(makeRoster());
  const hit = (t: string): string | undefined => findSelfIntroduction(t, m)?.match.roster_id;

  assert.equal(hit('My name is Tariq Al Noor.'), NOOR);
  assert.equal(hit("I'm Rowan King and I approve this message."), KING);
  assert.equal(hit('I am Doctor Tariq Al-Noor.'), NOOR);
  assert.equal(hit('My name’s Tariq Al Nur'), NOOR);

  assert.equal(hit("I'm a doctor."), undefined);
  assert.equal(hit('I am so grateful to be here.'), undefined);
  assert.equal(hit("I'm King's opponent in this race."), undefined, 'possessive is not an introduction');
  assert.equal(hit('I am not Rowan King.'), undefined, 'the name must follow the introducer directly');
  assert.equal(hit('Rowan King is running for senate.'), undefined);
  assert.equal(hit('I am. Rowan King is my opponent.'), undefined, 'a name in the next sentence is not the speaker');
  assert.equal(hit("I'm Pat Quill."), undefined, 'a name outside the roster is not matched');
});

test('reset: a reconnect renumbers voices, so earlier evidence and counts are forgotten', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'My name is Tariq Al-Noor.', 3, 5));
  assert.equal(r.binder.basisFor(1), 'self_introduction');
  r.engine.reset();
  assert.equal(r.binder.basisFor(1), 'order', 'a guess again');
  // Voice 1 is a fresh voice again: its introduction counts afresh.
  r.feed(utt(1, 'My name is Rowan King.', 10, 12));
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 1)?.roster_id, KING);
});

test('turn.changed and the ticker label use the corrected attribution', () => {
  const r = rig();
  r.feed(utt(0, 'Doctor Al Noor, you have the floor.', 0, 3));
  r.feed(utt(1, 'My name is Tariq Al-Noor.', 5, 8));
  const turn = r.of('turn.changed').at(-1)!;
  assert.deepEqual(turn.payload, { from_roster_id: MOD, to_roster_id: NOOR });
  assert.equal(r.pipeline.peekLabel(1), 'Al-Noor');
});

// ── The second shape: a voice-over takes the first slot, one id covers two people ──────
//
// The same audio, numbered differently on a second run: the broadcast's opening voice-over
// became id 0 and bound to Moderator by order; the real moderator became id 1 and was bound
// to the first candidate; and the first candidate came back under id 0, the voice-over's id.
// Roster order: Moderator, Al-Noor, King.

function announcerThenModerator(r: Rig): void {
  r.feed(utt(0, 'This is a special edition of the debate. Live from our studios.', 0, 8));
  r.feed(utt(1, 'And good evening, and welcome to the studio for tonight.', 9, 13));
  r.feed(utt(1, 'Candidates will get a minute for an opening statement.', 14, 18));
  r.feed(utt(1, 'I want to welcome the two candidates, former county health director, doctor Tariq Al Nour,', 20, 25));
  r.feed(utt(1, 'and congresswoman Rowan King. To both of you, a warm welcome.', 26, 31));
}

test('second shape: a voice presenting both candidates is the moderator, not the candidate it was bound to', () => {
  const r = rig({ noorFirst: true });
  announcerThenModerator(r);

  // Order had given the announcer the moderator slot and the moderator the first candidate.
  assert.deepEqual(r.of('speaker.bound').map((e) => [e.payload.diarization_id, e.payload.roster_id]), [
    [0, MOD],
    [1, NOOR],
  ]);
  // Naming Al-Noor then King, in the third person, while bound to Al-Noor: that is the presenter.
  const reassigned = r.of('speaker.reassigned');
  assert.deepEqual(reassigned.map((e) => [e.payload.diarization_id, e.payload.from_roster_id, e.payload.to_roster_id, e.payload.basis]), [
    [1, NOOR, MOD, 'roster_introduction'],
    [0, MOD, NOOR, 'roster_introduction'],
  ]);
  assert.equal(reassigned[0]!.payload.evidence_text, 'and congresswoman Rowan King.');
  // And the swap fired at the sentence that completed the introduction, not after.
  assert.equal(reassigned[0]!.media_ts, 26);
});

test('second shape: the first candidate returns under the voice-over id and is confirmed, with no further changes', () => {
  const r = rig({ noorFirst: true });
  announcerThenModerator(r);
  r.feed(utt(1, 'Doctor Al Nour, you get the first opening statement tonight.', 100, 104));
  r.feed(utt(0, 'Thank you. I am so grateful to be here. My name is Tariq Al Nur.', 106, 112));

  assert.equal(r.of('speaker.reassigned').length, 2, 'only the roster introduction changed anything');
  const spoken = utteranceBy(r, 'Thank you. I am so grateful to be here. My name is Tariq Al Nur.');
  assert.equal(spoken.payload.speaker.roster_id, NOOR);
  assert.deepEqual(r.binder.bindings().map((b) => [b.diarization_id, b.roster_id, b.basis]), [
    [0, NOOR, 'self_introduction'],
    [1, MOD, 'roster_introduction'],
  ]);
});

test('second shape, moderator never presents both candidates: the candidate\'s own introduction still swaps him off the Moderator slot', () => {
  const r = rig({ noorFirst: true });
  r.feed(utt(0, 'This is a special edition of the debate.', 0, 4));
  for (let i = 0; i < 8; i++) r.feed(utt(1, `Rule number ${i + 1} of the evening is about time.`, 6 + i * 4, 9 + i * 4));
  r.feed(utt(1, 'Doctor Al Nour, you get the first opening statement tonight.', 40, 44));
  // Voice 0 was last heard 36 seconds earlier, bound to Moderator by order. Now a candidate.
  r.feed(utt(0, 'Thank you. My name is Tariq Al Nour.', 46, 50));

  assert.deepEqual(r.of('speaker.reassigned').map((e) => [e.payload.diarization_id, e.payload.from_roster_id, e.payload.to_roster_id, e.payload.basis]), [
    [0, MOD, NOOR, 'self_introduction'],
    [1, NOOR, MOD, 'self_introduction'],
  ]);
});

test('second shape: an id that went quiet for a long time counts as a new voice, so its introduction is still in time', () => {
  const r = rig({ noorFirst: true });
  // The announcer id speaks more than the self-introduction window allows...
  for (let i = 0; i < SELF_INTRO_MAX_UTTERANCES + 2; i++) r.feed(utt(0, `Tonight on the program, item ${i + 1}.`, i * 3, i * 3 + 2));
  r.feed(utt(1, 'Welcome, everyone.', 30, 32));
  // ...then, after a long silence, the same id is a candidate.
  r.feed(utt(0, 'My name is Tariq Al Nour.', 200, 203));
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 0)?.roster_id, NOOR);
});

test('roster introduction: naming only one participant is not a presentation', () => {
  const r = rig();
  r.feed(utt(0, 'Welcome.', 0, 2));
  r.feed(utt(1, 'Tariq Al Noor wants to raise taxes, and I will not.', 3, 8)); // bound King by order
  assert.equal(r.binder.bindings().find((b) => b.diarization_id === 1)?.roster_id, KING);
  assert.equal(r.of('speaker.reassigned').length, 0);
});

test('roster introduction never overrides the operator, and is outranked by self-introduction', () => {
  const op = rig({ noorFirst: true });
  op.feed(utt(0, 'Opening voice-over.', 0, 3));
  op.feed(utt(1, 'Welcome.', 4, 6));
  op.pipeline.reassignSpeaker(1, NOOR); // operator: voice 1 is Al-Noor
  const before = op.of('speaker.reassigned').length;
  op.feed(utt(1, 'Please welcome doctor Tariq Al Nour and congresswoman Rowan King.', 8, 13));
  assert.equal(op.of('speaker.reassigned').length, before);

  const self = rig({ noorFirst: true });
  self.feed(utt(0, 'Opening voice-over.', 0, 3));
  self.feed(utt(1, 'My name is Tariq Al Nour.', 4, 6));
  const n = self.of('speaker.reassigned').length;
  self.feed(utt(1, 'And I will say a word about Rowan King and Tariq Al Nour.', 8, 13));
  assert.equal(self.of('speaker.reassigned').length, n, 'a self-introduction outranks a roster introduction');
});

test('roster introduction needs exactly one moderator entry to move the voice onto', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_NOMOD', clock, onSubscriberError: () => {} });
  const binder = new RosterSpeakerBinder();
  binder.setRoster(makeRoster().filter((e) => e.role === 'participant'));
  binder.freeze();
  const engine = new SpeakerCueEngine({ binder, matcher: new RosterNameMatcher(binder.roster), note: () => {} });
  const pipeline = new TranscriptionPipeline({
    bus, binder, cues: engine, gate: createConfidenceGate({ onAlignmentFallback: () => {} }), onSuppression: () => {}, onWarning: () => {},
  });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  pipeline.handleUtterance(utt(0, 'Welcome doctor Tariq Al Nour and congresswoman Rowan King.', 0, 5));
  assert.equal(events.filter((e) => e.type === 'speaker.reassigned').length, 0);
});
