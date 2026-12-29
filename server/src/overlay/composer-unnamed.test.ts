// ── Composer: a guessed name never airs ───────────────────────────────────────
//
// Owner, 2026-10-14: "Air with no name, but the producer can assign on the backend." A card
// whose speaker is known only by speaking order airs ON TIME with no name (`unnamed`), the
// tally credits no one, and the card on screen is named in place when a cue or the producer
// confirms the voice. Real pipeline, real cue engine, real policy engine; fictional names.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { ContextBubblePayload, Envelope, RosterEntry, VerdictPayload } from '../core/envelope.ts';
import { createConfidenceGate } from '../feed/confidence/gate.ts';
import { RosterNameMatcher } from '../feed/names.ts';
import { TranscriptionPipeline } from '../feed/pipeline.ts';
import { RosterSpeakerBinder } from '../feed/speakers/binder.ts';
import { SpeakerCueEngine } from '../feed/speakers/cues.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { computeScoreboard } from '../record/views.ts';
import { createOverlayComposer } from './composer.ts';
import type { OverlayCard, ServerMessage } from './types.ts';

const HOST = 'spk_HOST';
const CALLOWAY = 'spk_CALLOWAY';
const BRANDT = 'spk_BRANDT';
const ROSTER: RosterEntry[] = [
  { id: HOST, name: 'Moderator', role: 'moderator', bound_diarization_id: null },
  { id: CALLOWAY, name: 'Calloway', full_name: 'Rhea Calloway', role: 'participant', bound_diarization_id: null },
  { id: BRANDT, name: 'Brandt', full_name: 'Mateo Brandt', role: 'participant', bound_diarization_id: null },
];

class NoScheduler implements Scheduler {
  after(_ms: number, _fn: () => void): SchedulerHandle {
    return { cancel: () => {} };
  }
}

function rig() {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_UNNAMED', clock, onSubscriberError: (r) => { throw r.error; } });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const composer = createOverlayComposer(bus, policy, { scheduler: new NoScheduler(), scoreboardSettleMs: 10 });
  const messages: ServerMessage[] = [];
  composer.onMessage((m) => messages.push(m));
  bus.emit('session.created', { title: 't', source_type: 'file', language: 'en', roster: ROSTER.map((r) => ({ ...r })) });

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
  const verdict = (line: Envelope<'utterance'>): Envelope<'verdict'> => {
    const payload: VerdictPayload = {
      claim: `claim from ${line.payload.text}`,
      verdict: 'FALSE',
      explanation: 'x',
      speaker_roster_id: line.payload.speaker.roster_id,
      source_utterance_ids: [line.id],
      sources: [],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } },
      confidence: 0.92,
      confidence_label: 'HIGH',
    };
    return bus.emit('verdict', payload);
  };
  const cardOf = (id: string): OverlayCard | undefined => {
    const m = messages.find((x): x is Extract<ServerMessage, { type: 'card' }> => x.type === 'card' && x.card.id === id);
    return m?.card;
  };
  const relabels = () => messages.filter((m): m is Extract<ServerMessage, { type: 'relabel_card' }> => m.type === 'relabel_card');
  const tickers = () => messages.filter((m): m is Extract<ServerMessage, { type: 'ticker' }> => m.type === 'ticker');
  const reconciled = (id: string) => composer.getReconcileState().cards.find((c) => c.id === id);
  return { bus, clock, events, composer, messages, pipeline, say, verdict, cardOf, relabels, tickers, reconciled };
}

/** Moderator confirmed by presenting the candidates; voice 1 bound to Calloway by order only. */
function guessedVoice(r: ReturnType<typeof rig>): Envelope<'utterance'> {
  r.say(0, 'Good evening and welcome to the debate.', 0);
  r.say(0, 'Please welcome Mayor Rhea Calloway and councillor Mateo Brandt.', 4);
  return r.say(1, 'Ask anyone who rides the bus. It costs half again what it did in 2023.', 20);
}

test('a verdict whose speaker is a guess airs on time, with no name', () => {
  const r = rig();
  const line = guessedVoice(r);
  assert.equal(line.payload.speaker.roster_id, CALLOWAY, 'order did bind a name');
  const v = r.verdict(line);

  const card = r.cardOf(v.id);
  assert.ok(card, 'the card aired at once: nothing waits for a name');
  assert.equal(card.kind, 'verdict');
  if (card.kind !== 'verdict') return;
  assert.deepEqual(card.unnamed, ['speaker']);
  assert.equal(card.payload.speaker_roster_id, null, 'the guessed id is not on the wire');
  assert.ok(!JSON.stringify(card).includes(CALLOWAY));
  // The ticker line for it carries no name either.
  assert.equal(r.tickers().find((t) => t.text === line.payload.text)?.speaker_label, '');
});

test('when he introduces himself the card on screen is named in place, and the snapshot follows', () => {
  const r = rig();
  const v = r.verdict(guessedVoice(r));
  r.say(1, 'Thank you. My name is Mateo Brandt.', 30); // order said Calloway: a move, from 20

  assert.deepEqual(
    r.relabels().map((m) => [m.card_id, m.slot, m.roster_id, m.label, m.unnamed ?? false]),
    [[v.id, 'speaker', BRANDT, 'Brandt', false]],
  );
  const now = r.reconciled(v.id);
  assert.ok(now && now.kind === 'verdict');
  if (now.kind !== 'verdict') return;
  assert.equal(now.payload.speaker_roster_id, BRANDT);
  assert.equal(now.unnamed, undefined);
});

test('a cue that confirms the guess names the card with the same person', () => {
  const r = rig();
  const v = r.verdict(guessedVoice(r));
  r.say(1, 'I am Rhea Calloway.', 30);
  assert.deepEqual(r.relabels().map((m) => [m.card_id, m.roster_id, m.label]), [[v.id, CALLOWAY, 'Calloway']]);
});

test('the producer assigning the voice names the card, never blocking anything', () => {
  const r = rig();
  const v = r.verdict(guessedVoice(r));
  r.pipeline.reassignSpeaker(1, BRANDT, 'stretch');
  assert.deepEqual(r.relabels().map((m) => [m.card_id, m.roster_id]), [[v.id, BRANDT]]);

  // "From now" leaves what was already said, and its card, as it was.
  const r2 = rig();
  const v2 = r2.verdict(guessedVoice(r2));
  r2.clock.advanceTo(60);
  r2.pipeline.reassignSpeaker(1, BRANDT, 'now');
  assert.equal(r2.relabels().length, 0);
  const still = r2.reconciled(v2.id);
  assert.deepEqual(still?.kind === 'verdict' ? still.unnamed : null, ['speaker']);
});

test('a history bubble about a person whose voice is a guess hides the subject until confirmed', () => {
  const r = rig();
  guessedVoice(r);
  const payload: ContextBubblePayload = {
    kind: 'record_context', subject_roster_id: CALLOWAY, topic: 'Harbor Board', headline: 'Chaired the Harbor Board',
    detail: 'x', source: { url: 'https://alder-civic-review.example/a', publisher: 'Alder Civic Review', published: '2019' },
    confidence: 0.95, relevance: 0.9,
  };
  const b = r.bus.emit('context.bubble', payload);
  const card = r.cardOf(b.id);
  assert.ok(card && card.kind === 'context');
  if (card.kind !== 'context') return;
  assert.deepEqual(card.unnamed, ['subject']);
  assert.equal(card.payload.subject_roster_id, null);

  r.pipeline.reassignSpeaker(1, CALLOWAY, 'stretch'); // the producer confirms the voice
  assert.deepEqual(r.relabels().filter((m) => m.card_id === b.id).map((m) => [m.slot, m.roster_id]), [['subject', CALLOWAY]]);
});

test('a card from a voice that was always named is untouched (no unnamed, no relabel)', () => {
  const r = rig();
  r.say(0, 'Good evening and welcome to the debate.', 0);
  const line = r.say(0, 'Please welcome Mayor Rhea Calloway and councillor Mateo Brandt.', 4);
  const v = r.verdict(line);
  const card = r.cardOf(v.id);
  assert.equal(card?.kind === 'verdict' ? card.unnamed : 'x', undefined);
  assert.equal(r.relabels().length, 0);
});

test('the tally credits no one for a guessed name, and takes the mark once the voice is named', () => {
  const r = rig();
  const v = r.verdict(guessedVoice(r));
  const decided = (events: Envelope[]) => events.some((e) => e.type === 'decision' && (e as Envelope<'decision'>).payload.target_id === v.id);
  assert.ok(decided(r.events));
  const before = computeScoreboard('ses_UNNAMED', r.events);
  assert.deepEqual(before.tallies.map((t) => [t.roster_id, t.checked]), [[CALLOWAY, 0], [BRANDT, 0]]);

  r.say(1, 'Thank you. My name is Mateo Brandt.', 30);
  const after = computeScoreboard('ses_UNNAMED', r.events);
  assert.deepEqual(after.tallies.map((t) => [t.roster_id, t.checked]), [[CALLOWAY, 0], [BRANDT, 1]]);
});
