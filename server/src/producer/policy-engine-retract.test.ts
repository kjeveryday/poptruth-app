// ── Policy engine — automatic retraction ─────────────────────────────────────
//
// A track withdrawing its own output must not be logged as an operator's veto.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { ContextBubblePayload, DecisionPayload, Envelope, ProducerVetoedPayload, RhetoricSpanFinding } from '../core/envelope.ts';
import { createManualHoldTimer } from './pre-air.ts';
import { createPolicyEngine } from './policy-engine.ts';
import type { RetractInstruction } from './types.ts';

function setup(options: Parameters<typeof createPolicyEngine>[1] = {}) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
  const decisions: DecisionPayload[] = [];
  const vetoes: ProducerVetoedPayload[] = [];
  const retractions: RetractInstruction[] = [];
  bus.on('decision', (e) => decisions.push(e.payload));
  bus.on('producer.vetoed', (e) => vetoes.push(e.payload));
  const engine = createPolicyEngine(bus, options);
  engine.onRetract((r) => retractions.push(r));
  return { bus, engine, decisions, vetoes, retractions };
}

function finding(confidence = 0.9): RhetoricSpanFinding {
  return {
    technique: 'straw_man',
    speaker_roster_id: 'spk_bob',
    target_roster_id: 'spk_alice',
    source_utterance_ids: ['evt_Q', 'evt_R'],
    summary: 'Characterised as a total ban.',
    quoted_span: { event_id: 'evt_Q', text: 'ban', media_ts: 10 },
    referent_span: { event_id: 'evt_R', text: 'restrictions', media_ts: 5 },
    confidence,
    confidence_label: 'HIGH',
    lens_votes: { detector: true, steelman: true, receipts: true },
  };
}

test('retractAutomatic pulls an aired item: retract listener fires, decision is vetoed with auto: true and a reason', () => {
  const { bus, engine, decisions, vetoes, retractions } = setup({ hold: { shouldHold: () => false } });
  const event: Envelope<'rhetoric.finding'> = bus.emit('rhetoric.finding', finding());
  assert.equal(engine.onScreen().length, 1);

  const pulled = engine.retractAutomatic!(event.id, 'target speaker was reassigned');

  assert.equal(pulled, true);
  assert.equal(engine.onScreen().length, 0, 'same on-screen effect as a veto');
  assert.deepEqual(retractions, [{ target_id: event.id, track: 'rhetoric', reason: 'vetoed' }]);

  const last = decisions.at(-1)!;
  assert.equal(last.outcome, 'vetoed');
  assert.equal(last.auto, true, 'the old path logged auto: false — a person — for a decision no person made');
  assert.equal(last.reason, 'target speaker was reassigned');
  assert.equal(vetoes.length, 0, 'producer.vetoed means a human acted; none did');
});

test('the operator\'s veto is unchanged: auto: false, a producer.vetoed event, no reason on the decision', () => {
  const { bus, engine, decisions, vetoes } = setup({ hold: { shouldHold: () => false } });
  const event = bus.emit('rhetoric.finding', finding());

  assert.equal(engine.veto(event.id, 'wrong_speaker'), true);

  assert.equal(decisions.at(-1)!.auto, false);
  assert.equal('reason' in decisions.at(-1)!, false);
  assert.equal(vetoes.length, 1);
});

test('an item still inside its pre-air hold is withdrawn before it ever airs', () => {
  const timer = createManualHoldTimer();
  const { bus, engine, decisions, retractions } = setup({ hold: { timer } });
  const event = bus.emit('rhetoric.finding', finding());
  assert.equal(engine.heldItems!().length, 1);

  assert.equal(engine.retractAutomatic!(event.id, 'speaker reassigned'), true);
  timer.fireAll();

  assert.equal(engine.onScreen().length, 0, 'the hold was cancelled, so nothing aired');
  assert.deepEqual(retractions, [], 'the overlay was never told it existed');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.outcome, 'vetoed');
  assert.equal(decisions[0]!.auto, true);
});

test('an unknown, never-aired, or already-withdrawn target returns false and records nothing', () => {
  const { bus, engine, decisions } = setup({ hold: { shouldHold: () => false } });
  assert.equal(engine.retractAutomatic!('evt_nope', 'x'), false);

  const suppressed = bus.emit('rhetoric.finding', finding(0.1));
  assert.equal(engine.retractAutomatic!(suppressed.id, 'x'), false, 'suppressed items never aired');

  const aired = bus.emit('rhetoric.finding', finding());
  assert.equal(engine.retractAutomatic!(aired.id, 'x'), true);
  const before = decisions.length;
  assert.equal(engine.retractAutomatic!(aired.id, 'x'), false, 'second retraction is a no-op');
  assert.equal(decisions.length, before);
});

test('after an automatic retraction an operator veto of the same item is a no-op, not a second removal', () => {
  const { bus, engine, decisions, vetoes } = setup({ hold: { shouldHold: () => false } });
  const event = bus.emit('rhetoric.finding', finding());
  engine.retractAutomatic!(event.id, 'x');
  const before = decisions.length;

  assert.equal(engine.veto(event.id, 'other'), false);

  assert.equal(decisions.length, before);
  assert.equal(vetoes.length, 0);
});

test('it works for any track and with no listener at all (the console-closed case)', () => {
  const { bus, engine } = setup({ hold: { shouldHold: () => false } });
  const bubble: ContextBubblePayload = {
    kind: 'topic_context',
    subject_roster_id: null,
    topic: 't',
    headline: 'h',
    detail: 'd',
    source: { url: 'https://example.com', publisher: 'Example' },
    confidence: 0.9,
    relevance: 0.9,
  };
  const event = bus.emit('context.bubble', bubble);
  assert.equal(engine.retractAutomatic!(event.id, 'x'), true);
});
