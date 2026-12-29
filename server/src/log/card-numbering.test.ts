// ── One card number: overlay card, log page, chat ─────────────────────────────
//
// A viewer reads "#2" off a card, types `!sources 2`, and an analyst finds "#2" on the log
// page. These three must agree, so this runs the real chain (bus → policy engine →
// overlay composer, chat claim index on the same numbering) and then computes the log
// projection from the events that chain produced, with no shared state between them.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { CardNumbering } from '../core/card-number.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, VerdictPayload } from '../core/envelope.ts';
import { createOverlayComposer } from '../overlay/composer.ts';
import type { ServerMessage } from '../overlay/types.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Scheduler } from '../record/ingest.ts';
import { AiredClaimIndexImpl } from '../twitch/claims-index.ts';
import { computeLog } from './projection.ts';
import type { LogItem, LogVerdictItem } from './types.ts';

/** Nothing here waits on a timer: cards never expire during the test. */
const idleScheduler: Scheduler = { after: () => ({ cancel() {} }) };

function payload(claim: string, confidence: number, utteranceId: string, over: Partial<VerdictPayload> = {}): VerdictPayload {
  return {
    claim,
    verdict: 'TRUE',
    explanation: 'because',
    speaker_roster_id: 'spk_A',
    source_utterance_ids: [utteranceId],
    sources: [{ url: 'https://example.com/a', publisher: 'Example Wire', snippet: 'a passage that supports it' }],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' } },
    confidence,
    confidence_label: 'HIGH',
    ...over,
  };
}

test('the number on the overlay card, in the log projection and in the chat index is the same', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_NUM', clock, onSubscriberError: (r) => { throw r.error; } });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));

  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const numbering = new CardNumbering();
  const composer = createOverlayComposer(bus, policy, { numbering, scheduler: idleScheduler });
  const messages: ServerMessage[] = [];
  composer.onMessage((m) => messages.push(m));
  const chat = new AiredClaimIndexImpl(numbering);

  bus.emit('session.created', {
    title: 't',
    source_type: 'file',
    language: 'en',
    roster: [{ id: 'spk_A', name: 'Alice', role: 'participant', bound_diarization_id: null }],
  });

  const utterance = (text: string, ts: number): string => {
    clock.advanceTo(ts);
    return bus.emit(
      'utterance',
      {
        text,
        speaker: { diarization_id: 1, roster_id: 'spk_A', label: 'Alice', binding: 'auto' },
        media_ts_start: ts,
        media_ts_end: ts + 2,
        asr_confidence: 0.95,
        low_confidence_spans: [],
        suppressed: false,
      },
      ts,
    ).id;
  };
  const u1 = utterance('First assertion.', 1);
  const u2 = utterance('Second assertion.', 4);
  const u3 = utterance('Third assertion.', 7);
  const u4 = utterance('Fourth assertion.', 10);

  const first = bus.emit('verdict', payload('first claim', 0.9, u1), 1);
  const suppressed = bus.emit('verdict', payload('suppressed claim', 0.1, u2), 4); // never aired
  const third = bus.emit('verdict', payload('third claim', 0.9, u3), 7);
  // Retracting the first AFTER it aired must not renumber the ones after it.
  policy.veto(first.id);
  const fourth = bus.emit('verdict', payload('fourth claim', 0.9, u4), 10);

  // Overlay: the cards that went out, in order.
  const cards = messages.flatMap((m) => (m.type === 'card' && m.card.kind === 'verdict' ? [m.card] : []));
  assert.deepEqual(
    cards.map((c) => [c.id, c.short_id]),
    [
      [first.id, 1],
      [third.id, 2],
      [fourth.id, 3],
    ],
  );

  // Log: recomputed from the events alone.
  const log = computeLog('ses_NUM', events, { audience: 'operator' });
  const items = log.turns.flatMap((t) => t.utterances.flatMap((u) => u.items));
  const numberOf = (id: string): number | null | undefined =>
    (items.find((i: LogItem): i is LogVerdictItem => i.kind === 'verdict' && i.id === id))?.card_number;
  assert.equal(numberOf(first.id), 1, 'a verdict vetoed after it aired keeps the number viewers saw');
  assert.equal(numberOf(third.id), 2);
  assert.equal(numberOf(fourth.id), 3);
  assert.equal(items.some((i) => i.id === suppressed.id && i.kind === 'verdict'), false, 'a suppressed verdict is not a card');

  // Chat: registering the aired claims on the same numbering gives the same numbers.
  assert.equal(chat.register(first.id, []), 1);
  assert.equal(chat.register(third.id, [{ url: 'https://example.com/a', publisher: 'P' }]), 2);
  assert.equal(chat.register(fourth.id, []), 3);
  assert.equal(chat.lookup(2)?.[0]?.url, 'https://example.com/a');
});

test('a correction card carries the number of the card it corrects', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_NUM2', clock, onSubscriberError: (r) => { throw r.error; } });
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const composer = createOverlayComposer(bus, policy, { scheduler: idleScheduler });
  const messages: ServerMessage[] = [];
  composer.onMessage((m) => messages.push(m));

  const a = bus.emit('verdict', payload('a', 0.9, 'evt_x'), 1);
  const b = bus.emit('verdict', payload('b', 0.9, 'evt_y'), 2);
  const never = bus.emit('verdict', payload('never aired', 0.1, 'evt_z'), 3);

  const correct = (target: string): void => {
    bus.emit('verdict.corrected', {
      target_id: target,
      from_verdict: 'TRUE',
      to_verdict: 'FALSE',
      explanation: 'new evidence',
      sources: [{ url: 'https://example.com/b', publisher: 'Example Wire' }],
      corrected_by: 'system',
      corrected_at_media_ts: 20,
      original_media_ts: 2,
    });
  };
  correct(b.id);
  correct(never.id);
  void a;

  const corrections = messages.flatMap((m) => (m.type === 'card' && m.card.kind === 'correction' ? [m.card] : []));
  assert.equal(corrections.length, 2);
  assert.equal(corrections[0]!.original_short_id, 2);
  assert.equal('original_short_id' in corrections[1]!, false, 'the original never aired, so it has no number to cite');
});
