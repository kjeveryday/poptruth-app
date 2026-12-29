// ── One voice id, two people ─────────────────────────────────────────────────
//
// The shape a real run produced: the broadcast's opening voice-over took diarization id 0
// and, by order, the moderator's entry; the real moderator became id 1 and was bound to a
// candidate; the moderator's introduction of both candidates swapped them; and a candidate
// came back under id 0 more than a minute later and introduced himself. A reassignment used
// to move the whole id, so the voice-over's line ended up under the candidate's name in the
// record, on the log page and on any card drawn from it.
//
// Every name here is fictional.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../../core/bus.ts';
import { ManualMediaClock } from '../../core/clock.ts';
import type { Envelope, RosterEntry, UtterancePayload, VerdictPayload } from '../../core/envelope.ts';
import { SpeakerCorrections } from '../../core/speaker-replay.ts';
import { computeLog } from '../../log/projection.ts';
import { createOverlayComposer } from '../../overlay/composer.ts';
import type { ServerMessage } from '../../overlay/types.ts';
import { createPolicyEngine } from '../../producer/policy-engine.ts';
import type { Scheduler, SchedulerHandle } from '../../record/ingest.ts';
import { computeRecap } from '../../record/views.ts';
import { createTranscriptMemory } from '../../rhetoric/transcript.ts';
import { createConfidenceGate } from '../confidence/gate.ts';
import { RosterNameMatcher } from '../names.ts';
import { TranscriptionPipeline } from '../pipeline.ts';
import type { AsrUtterance, AsrWord } from '../types.ts';
import { RosterSpeakerBinder } from './binder.ts';
import { SpeakerCueEngine } from './cues.ts';
import { UnconfirmedAttributionWatch } from './unconfirmed.ts';

const MOD = 'spk_MOD';
const NOOR = 'spk_NOOR';
const KING = 'spk_KING';
const SESSION = 'ses_SPLIT';

function makeRoster(): RosterEntry[] {
  return [
    { id: MOD, name: 'Moderator', role: 'moderator', bound_diarization_id: null },
    { id: NOOR, name: 'Al-Noor', full_name: 'Tariq Al-Noor', role: 'participant', bound_diarization_id: null },
    { id: KING, name: 'King', full_name: 'Rowan King', role: 'participant', bound_diarization_id: null },
  ];
}

function utt(voice: number, text: string, start: number, end: number): AsrUtterance {
  const tokens = text.split(/\s+/);
  const step = (end - start) / tokens.length;
  const words: AsrWord[] = tokens.map((w, i) => ({
    word: w,
    start: start + i * step,
    end: start + (i + 1) * step,
    confidence: 0.97,
    diarization_id: voice,
  }));
  return { text, words, media_ts_start: start, media_ts_end: end, confidence: 0.97, diarization_id: voice };
}

function rig() {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: SESSION, clock, onSubscriberError: (r) => { throw r.error; } });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  bus.emit('session.created', { title: 't', source_type: 'file', language: 'en', roster: makeRoster() });
  const binder = new RosterSpeakerBinder();
  binder.setRoster(makeRoster());
  binder.freeze();
  const engine = new SpeakerCueEngine({ binder, matcher: new RosterNameMatcher(binder.roster), note: () => {} });
  const pipeline = new TranscriptionPipeline({
    bus,
    binder,
    cues: engine,
    gate: createConfidenceGate({ onAlignmentFallback: () => {} }),
    onSuppression: () => {},
    onWarning: () => {},
  });
  const watch = new UnconfirmedAttributionWatch(binder);
  bus.on('utterance', (e) => watch.noteUtterance(e));
  const utterances = () => events.filter((x): x is Envelope<'utterance'> => x.type === 'utterance');
  const line = (text: string): Envelope<'utterance'> => {
    const e = utterances().find((x) => x.payload.text === text);
    assert.ok(e, `no utterance "${text}"`);
    return e;
  };
  /** A verdict drawn from `from`, credited as the fast pass would: to the line's attribution as it was emitted. */
  const verdict = (from: Envelope<'utterance'>): Envelope<'verdict'> => {
    const payload: VerdictPayload = {
      claim: `claim from ${from.payload.text}`,
      verdict: 'FALSE',
      explanation: 'x',
      speaker_roster_id: from.payload.speaker.roster_id,
      source_utterance_ids: [from.id],
      sources: [],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } },
      confidence: 0.9,
      confidence_label: 'HIGH',
    };
    const v = bus.emit('verdict', payload);
    bus.emit('decision', {
      target_id: v.id,
      track: 'verdict',
      outcome: 'aired',
      confidence: 0.9,
      thresholds: { air: 0.75, suppress: 0.45 },
      auto: true,
      decided_at_media_ts: clock.now(),
    });
    return v;
  };
  const feed = (u: AsrUtterance): void => {
    clock.advanceTo(u.media_ts_end);
    pipeline.handleUtterance(u);
  };
  const reassigned = () =>
    events.filter((e): e is Envelope<'speaker.reassigned'> => e.type === 'speaker.reassigned').map((e) => e.payload);
  return { bus, clock, binder, pipeline, events, watch, feed, utterances, line, verdict, reassigned };
}

const VOICE_OVER = 'This is a special edition of the debate. Live from our studios.';
const CANDIDATE_CLAIM = 'I cut the county budget deficit in half in two years.';

/** The voice-over, a moderator bound to a candidate by order, the presentation, and a candidate back on id 0 after 107 s. */
function voiceOverThenCandidate(r: ReturnType<typeof rig>): void {
  r.feed(utt(0, VOICE_OVER, 0, 8));
  presentationThenCandidate(r);
}

/** Everything after the voice-over's line. */
function presentationThenCandidate(r: ReturnType<typeof rig>): void {
  r.feed(utt(1, 'And good evening, and welcome to the studio for tonight.', 9, 13));
  r.feed(utt(1, 'Unemployment in this state fell to three percent last year.', 14, 19));
  for (let i = 0; i < 6; i++) r.feed(utt(1, `Rule number ${i + 1} of the evening is about time.`, 20 + i * 8, 26 + i * 8));
  r.feed(utt(1, 'I want to welcome the two candidates, doctor Tariq Al Nour,', 78, 84));
  r.feed(utt(1, 'and congresswoman Rowan King. To both of you, a warm welcome.', 84.5, 90));
  r.feed(utt(1, 'Congresswoman, you get the first opening statement tonight.', 95, 100));
  r.feed(utt(0, 'Studio audience, folks watching at home, I am so', 115, 118));
  r.feed(utt(0, 'grateful to be here. My name is Rowan King.', 118.5, 121));
  r.feed(utt(0, CANDIDATE_CLAIM, 122, 128));
}

// ── The feed: what the events say ─────────────────────────────────────────────

test('voice-over then candidate on one id: each correction says where it starts', () => {
  const r = rig();
  voiceOverThenCandidate(r);

  assert.deepEqual(
    r.reassigned().map((p) => [p.diarization_id, p.from_roster_id, p.to_roster_id, p.from_media_ts, p.basis]),
    [
      // The presenter is the moderator for everything it has said.
      [1, NOOR, MOD, 9, 'roster_introduction'],
      // The voice-over, pushed off the moderator's entry, moves only from now: nothing heard
      // says its line was a candidate's.
      [0, MOD, NOOR, 84.5, 'roster_introduction'],
      // Back after 107 s of silence: the introduction covers this stretch, not the voice-over.
      [0, NOOR, KING, 115, 'self_introduction'],
    ],
  );
  // Live attribution is unchanged by the split: the candidate's lines carry his name.
  assert.equal(r.line(CANDIDATE_CLAIM).payload.speaker.roster_id, KING);
});

test('replayed, the voice-over keeps its own attribution and the candidate gets his', () => {
  const r = rig();
  voiceOverThenCandidate(r);
  const corrections = new SpeakerCorrections();
  for (const p of r.reassigned()) corrections.apply(p);
  const final = (text: string): string | null => {
    const u = r.line(text).payload;
    return corrections.rosterOf(u.speaker.diarization_id, u.media_ts_start, u.speaker.roster_id);
  };

  assert.equal(final(VOICE_OVER), MOD, 'never a candidate');
  assert.equal(final('And good evening, and welcome to the studio for tonight.'), MOD);
  assert.equal(final('Studio audience, folks watching at home, I am so'), KING, 'the line before the introduction, same stretch');
  assert.equal(final(CANDIDATE_CLAIM), KING);
});

test('the same shape with a short silence: a voice pushed off the moderator entry still keeps its earlier line', () => {
  // The voice-over was quiet only 18 s when the moderator presented the candidates, well
  // inside the 60 s reuse window. It is the moderator exception, not the gap, that keeps it.
  const r = rig();
  r.feed(utt(0, VOICE_OVER, 0, 8));
  r.feed(utt(1, 'And good evening, and welcome to the studio for tonight.', 9, 13));
  r.feed(utt(1, 'I want to welcome the two candidates, doctor Tariq Al Nour,', 20, 25));
  r.feed(utt(1, 'and congresswoman Rowan King. To both of you, a warm welcome.', 26, 31));

  const voiceOverMove = r.reassigned().find((p) => p.diarization_id === 0)!;
  assert.equal(voiceOverMove.from_media_ts, 26);
  const corrections = new SpeakerCorrections();
  for (const p of r.reassigned()) corrections.apply(p);
  assert.equal(corrections.rosterOf(0, 0, MOD), MOD);
});

test('two candidates swapped by order: the displaced candidate\'s earlier lines still move with him', () => {
  // Not a voice-over: both voices are candidates, both still talking. The name a
  // self-introduction takes must not stay on the other voice's earlier lines.
  const r = rig();
  r.feed(utt(0, 'Good evening and welcome to the debate.', 0, 4)); // moderator, by order
  r.feed(utt(1, 'Thank you for having me tonight, it is good to be here.', 5, 10)); // King, bound Al-Noor
  r.feed(utt(2, 'Thanks. I have three things to say tonight.', 12, 16)); // Al-Noor, bound King
  r.feed(utt(2, 'My name is Tariq Al Nour.', 17, 19));

  assert.deepEqual(r.reassigned().map((p) => [p.diarization_id, p.from_roster_id, p.to_roster_id, p.from_media_ts]), [
    [2, KING, NOOR, 12],
    [1, NOOR, KING, 5],
  ]);
});

test('an operator correction after a split covers the current binding only, and says so', () => {
  const r = rig();
  voiceOverThenCandidate(r);
  const before = r.utterances().filter((e) => e.payload.speaker.diarization_id === 0);
  const affected = r.pipeline.reassignSpeaker(0, NOOR); // the operator: "that is Al-Noor, not King"

  const last = r.reassigned().at(-1)!;
  assert.equal(last.from_media_ts, 115, 'from where the cue split the voice');
  const voiceOverId = r.line(VOICE_OVER).id;
  assert.ok(!affected.includes(voiceOverId), 'the voice-over line is not among the rewritten ones');
  assert.equal(affected.length, before.length - 1);
});

test('an operator correction on a voice never split still covers the whole voice, with no from_media_ts', () => {
  const r = rig();
  r.feed(utt(0, 'Good evening.', 0, 2));
  r.feed(utt(1, 'Thank you.', 3, 4));
  r.pipeline.reassignSpeaker(1, KING);
  const last = r.reassigned().at(-1)!;
  assert.equal('from_media_ts' in last, false);
});

// ── Downstream: the record, the log page, the overlay, the rhetoric track ─────

test('the recap credits a verdict on the voice-over line to the moderator, and one on the candidate\'s line to him', () => {
  const r = rig();
  r.feed(utt(0, VOICE_OVER, 0, 8));
  const onVoiceOver = r.verdict(r.line(VOICE_OVER)); // emitted while the voice-over was still on Moderator
  presentationThenCandidate(r);
  const onCandidate = r.verdict(r.line(CANDIDATE_CLAIM));

  const recap = computeRecap(SESSION, r.events);
  const sectionOf = (id: string) => recap.by_speaker.find((s) => s.verdicts.some((v) => v.event_id === id))?.roster_id;
  // The voice-over's name was only ever order's guess, and no correction covers its line: the
  // claim is unnamed, never credited to the moderator or to the candidate.
  assert.equal(sectionOf(onVoiceOver.id), null);
  assert.equal(recap.by_speaker.find((s) => s.verdicts.some((v) => v.event_id === onVoiceOver.id))?.label, 'Unnamed');
  assert.equal(sectionOf(onCandidate.id), KING);
});

test('the log page names each line by its own stretch', () => {
  const r = rig();
  voiceOverThenCandidate(r);
  const log = computeLog(SESSION, r.events);
  const speakerOf = (text: string) => log.turns.find((t) => t.utterances.some((u) => u.text === text))?.speaker;
  // Never confirmed (order put it on the moderator): shown unnamed, never as a candidate.
  assert.equal(speakerOf(VOICE_OVER)?.unnamed, true);
  assert.equal(speakerOf(VOICE_OVER)?.roster_id, null);
  assert.equal(speakerOf('And good evening, and welcome to the studio for tonight.')?.roster_id, MOD);
  assert.equal(speakerOf(CANDIDATE_CLAIM)?.roster_id, KING);
});

test('the overlay relabels only cards drawn from lines a correction covers', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: SESSION, clock, onSubscriberError: (r) => { throw r.error; } });
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const composer = createOverlayComposer(bus, policy, { scheduler: new NoScheduler(), scoreboardSettleMs: 10 });
  const messages: ServerMessage[] = [];
  composer.onMessage((m) => messages.push(m));
  bus.emit('session.created', { title: 't', source_type: 'file', language: 'en', roster: makeRoster() });

  const say = (rosterId: string, ts: number): Envelope<'utterance'> => {
    const payload: UtterancePayload = {
      text: `line at ${ts}`,
      speaker: { diarization_id: 0, roster_id: rosterId, label: rosterId, binding: 'auto' },
      media_ts_start: ts,
      media_ts_end: ts + 2,
      asr_confidence: 0.95,
      low_confidence_spans: [],
      suppressed: false,
    };
    return bus.emit('utterance', payload, ts);
  };
  const card = (u: Envelope<'utterance'>): Envelope<'verdict'> =>
    bus.emit('verdict', {
      claim: `claim ${u.id}`,
      verdict: 'FALSE',
      explanation: 'x',
      speaker_roster_id: u.payload.speaker.roster_id,
      source_utterance_ids: [u.id],
      sources: [],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } },
      confidence: 0.9,
      confidence_label: 'HIGH',
    });
  const early = card(say(NOOR, 0));
  const late = card(say(NOOR, 115));
  bus.emit('speaker.reassigned', { diarization_id: 0, from_roster_id: NOOR, to_roster_id: KING, from_media_ts: 115 });

  const relabelled = messages.filter((m): m is Extract<ServerMessage, { type: 'relabel_card' }> => m.type === 'relabel_card');
  assert.deepEqual(relabelled.map((m) => [m.card_id, m.roster_id]), [[late.id, KING]]);
  assert.ok(!relabelled.some((m) => m.card_id === early.id));

  // A correction with no from_media_ts is the old whole-voice kind, and reaches both.
  bus.emit('speaker.reassigned', { diarization_id: 0, from_roster_id: KING, to_roster_id: MOD });
  assert.ok(messages.some((m) => m.type === 'relabel_card' && m.card_id === early.id && m.roster_id === MOD));
});

test('the rhetoric transcript rebinds only entries from from_media_ts on', () => {
  const memory = createTranscriptMemory();
  memory.append({ event_id: 'evt_vo', media_ts: 0, speaker_roster_id: MOD, speaker_label: 'Moderator', text: 'a', diarization_id: 0 });
  memory.append({ event_id: 'evt_c', media_ts: 115, speaker_roster_id: NOOR, speaker_label: 'Al-Noor', text: 'b', diarization_id: 0 });
  assert.deepEqual(memory.reassign(0, NOOR, KING, 115), ['evt_c']);
  assert.equal(memory.speakerOf('evt_vo'), MOD);
});

test('replay: a correction without from_media_ts (every older record) covers the whole voice; the last covering one wins', () => {
  const c = new SpeakerCorrections();
  c.apply({ diarization_id: 0, from_roster_id: MOD, to_roster_id: NOOR });
  assert.equal(c.rosterOf(0, 0, MOD), NOOR);
  c.apply({ diarization_id: 0, from_roster_id: NOOR, to_roster_id: KING, from_media_ts: 100 });
  assert.equal(c.rosterOf(0, 0, MOD), NOOR);
  assert.equal(c.rosterOf(0, 100, NOOR), KING);
  assert.equal(c.resolve(1, 0), undefined, 'another voice is untouched');
});

// ── Item 4: claims named on speaking order alone are marked ──────────────────

test('basis: every line records what its name rested on', () => {
  const r = rig();
  voiceOverThenCandidate(r);
  assert.equal(r.line(VOICE_OVER).payload.speaker.basis, 'order');
  assert.equal(r.line('And good evening, and welcome to the studio for tonight.').payload.speaker.basis, 'order');
  assert.equal(r.line('and congresswoman Rowan King. To both of you, a warm welcome.').payload.speaker.basis, 'roster_introduction');
  // The introduction's own line already rests on it.
  assert.equal(r.line('grateful to be here. My name is Rowan King.').payload.speaker.basis, 'self_introduction');
  assert.equal(r.line(CANDIDATE_CLAIM).payload.speaker.basis, 'self_introduction');
});

test('a claim credited to a voice no cue has confirmed is marked; one after the cue is not', () => {
  const r = rig();
  r.feed(utt(0, 'Good evening and welcome to the debate.', 0, 4));
  r.feed(utt(1, 'Unemployment in this state fell to three percent last year.', 5, 10)); // Al-Noor, by order
  const guessed = r.line('Unemployment in this state fell to three percent last year.');
  assert.deepEqual(r.watch.check('evt_v1', 'verdict', { speaker_roster_id: NOOR, source_utterance_ids: [guessed.id] }), {
    target_id: 'evt_v1',
    target_type: 'verdict',
    speaker_roster_id: NOOR,
    diarization_ids: [1],
  });

  // He introduces himself as the name order gave him: nothing moves, but the name is now confirmed —
  // for the earlier line too, since the binding covers it.
  r.feed(utt(1, 'My name is Tariq Al Nour.', 11, 13));
  assert.equal(r.watch.check('evt_v2', 'verdict', { speaker_roster_id: NOOR, source_utterance_ids: [guessed.id] }), null);
});

test('a claim that names nobody, or whose source the watch never saw, is not marked', () => {
  const r = rig();
  r.feed(utt(0, 'Good evening.', 0, 2));
  const u = r.line('Good evening.');
  assert.equal(r.watch.check('evt_v', 'claim.unrated', { speaker_roster_id: null, source_utterance_ids: [u.id] }), null);
  assert.equal(r.watch.check('evt_v', 'claim.unrated', { speaker_roster_id: MOD, source_utterance_ids: ['evt_unknown'] }), null);
});

test('after a split, a claim from the voice-over line is judged by what that line recorded, not the new binding', () => {
  const r = rig();
  voiceOverThenCandidate(r);
  const vo = r.line(VOICE_OVER);
  // The voice's current binding (King, by introduction, since 115) does not cover the line at 0.
  assert.deepEqual(r.watch.check('evt_v', 'verdict', { speaker_roster_id: MOD, source_utterance_ids: [vo.id] })?.diarization_ids, [0]);
  assert.equal(r.watch.check('evt_c', 'verdict', { speaker_roster_id: KING, source_utterance_ids: [r.line(CANDIDATE_CLAIM).id] }), null);
});

// ── Helpers ───────────────────────────────────────────────────────────────────

class NoScheduler implements Scheduler {
  after(_ms: number, _fn: () => void): SchedulerHandle {
    return { cancel: () => {} };
  }
}
