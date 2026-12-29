// ── Record honesty for items pulled before the audience saw them ───────────────
//
// Real bus, real policy engine, real composer with a 45 s air delay. The engine asks the
// composer (`awaitingAir`) whether a cleared item is still waiting for its moment, and
// records what happened: zero seconds on screen, and `seen_by_audience: false` on the
// withdrawing decision. An item that WAS on screen keeps its real duration and no flag.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { DecisionPayload, Envelope, ProducerVetoedPayload, VerdictPayload } from '../core/envelope.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import { createManualHoldTimer } from '../producer/pre-air.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { createOverlayComposer } from './composer.ts';

class FakeScheduler implements Scheduler {
  #now = 0;
  #pending: { dueAt: number; fn: () => void }[] = [];
  after(ms: number, fn: () => void): SchedulerHandle {
    const entry = { dueAt: this.#now + ms, fn };
    this.#pending.push(entry);
    return {
      cancel: () => {
        const i = this.#pending.indexOf(entry);
        if (i >= 0) this.#pending.splice(i, 1);
      },
    };
  }
  advance(ms: number): void {
    this.#now += ms;
    for (;;) {
      const idx = this.#pending.findIndex((e) => e.dueAt <= this.#now);
      if (idx === -1) return;
      const [entry] = this.#pending.splice(idx, 1);
      entry?.fn();
    }
  }
}

function verdictPayload(): VerdictPayload {
  return {
    claim: 'a claim',
    verdict: 'TRUE',
    explanation: 'e',
    speaker_roster_id: 'spk_A',
    source_utterance_ids: [],
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'TRUE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
  };
}

function rig() {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_Q', clock, onSubscriberError: () => {} });
  const scheduler = new FakeScheduler();
  const holder: { composer?: ReturnType<typeof createOverlayComposer> } = {};
  const policy = createPolicyEngine(bus, {
    hold: { shouldHold: () => false },
    airTiming: { delayS: 45 }, // as main.ts wires it: the same delay the composer airs by
    awaitingAir: (id) => holder.composer?.isWaiting(id) ?? false,
  });
  const composer = createOverlayComposer(bus, policy, { scheduler, airTiming: { delayS: 45 } });
  holder.composer = composer;
  const decisions: DecisionPayload[] = [];
  const vetoes: ProducerVetoedPayload[] = [];
  bus.on('decision', (e: Envelope<'decision'>) => decisions.push(e.payload));
  bus.on('producer.vetoed', (e: Envelope<'producer.vetoed'>) => vetoes.push(e.payload));
  const advance = (s: number) => {
    clock.advanceTo(clock.now() + s);
    scheduler.advance(s * 1000);
  };
  return { bus, policy, composer, decisions, vetoes, advance };
}

test('pulling a card still waiting for its moment records zero seconds on screen and seen_by_audience: false', () => {
  const r = rig();
  r.advance(20);
  const v = r.bus.emit('verdict', verdictPayload(), 0); // claim at 0 s, cleared at 20 s, airs at 45 s
  assert.equal(r.composer.isWaiting(v.id), true);

  assert.equal(r.policy.veto(v.id, 'other'), true);
  assert.equal(r.vetoes[0]!.aired_duration_s, 0);
  const last = r.decisions.at(-1)!;
  assert.equal(last.outcome, 'vetoed');
  assert.equal(last.seen_by_audience, false);
  assert.equal(r.decisions[0]!.outcome, 'aired', 'the earlier decision is policy; it is not rewritten');
  assert.equal('seen_by_audience' in r.decisions[0]!, false);
});

test('a card that had reached the audience keeps its real duration and carries no flag', () => {
  const r = rig();
  r.advance(20);
  const v = r.bus.emit('verdict', verdictPayload(), 0);
  r.advance(25); // 45 s: the audience reaches the claim
  assert.equal(r.composer.isWaiting(v.id), false);
  r.advance(3);
  assert.equal(r.policy.veto(v.id), true);
  assert.equal(r.vetoes[0]!.aired_duration_s, 3, 'from 45 s, when it appeared — not 28 s since it cleared policy at 20 s');
  assert.equal('seen_by_audience' in r.decisions.at(-1)!, false);
});

test('the reason correction after a queued pull repeats the zero', () => {
  const r = rig();
  r.advance(20);
  const v = r.bus.emit('verdict', verdictPayload(), 0);
  r.policy.veto(v.id);
  r.advance(2);
  assert.equal(r.policy.veto(v.id, 'evidence_weak'), true);
  assert.deepEqual(
    r.vetoes.map((x) => [x.reason_code, x.aired_duration_s]),
    [
      [null, 0],
      ['evidence_weak', 0],
    ],
  );
});

test('killing a track marks only the cards that were still queued as unseen', () => {
  const r = rig();
  r.advance(20);
  const shown = r.bus.emit('verdict', verdictPayload(), 0); // airs at 45 s
  r.advance(30); // 50 s: the first is on screen
  const waiting = r.bus.emit('verdict', verdictPayload(), 10); // airs at 55 s
  r.policy.killTrack('verdict');
  const killed = new Map(r.decisions.filter((d) => d.outcome === 'killed').map((d) => [d.target_id, d]));
  assert.equal('seen_by_audience' in killed.get(shown.id)!, false);
  assert.equal(killed.get(waiting.id)!.seen_by_audience, false);
});

test('automatic retraction can say the audience never saw it, and detects a queued one by itself', () => {
  const r = rig();
  r.advance(20);
  const queued = r.bus.emit('verdict', verdictPayload(), 0);
  assert.equal(r.policy.retractAutomatic!(queued.id, 'why'), true);
  assert.equal(r.decisions.at(-1)!.seen_by_audience, false);

  const other = r.bus.emit('verdict', verdictPayload(), 0);
  r.advance(30); // airs at 45 s
  assert.equal(r.composer.isWaiting(other.id), false);
  assert.equal(r.policy.retractAutomatic!(other.id, 'why', true), true);
  assert.equal(r.decisions.at(-1)!.seen_by_audience, false, 'the caller knows better (a slate was up)');
});

// ── Time on screen with a 45 s delay ──────────────────────────────────────────
//
// aired_duration_s is seconds in front of the audience. With a delay the card appears when
// the audience reaches its claim (anchor + 45 s), not when policy cleared it, so the count
// starts there. All media time; emitted_at is never read.

test('with a 45 s delay, time on screen counts from when the card appeared, not from clearance', () => {
  const r = rig();
  r.advance(12);
  const v = r.bus.emit('verdict', verdictPayload(), 5); // claim at 5 s, cleared at 12 s, airs at 50 s
  r.advance(38); // 50 s: on screen
  assert.equal(r.composer.isWaiting(v.id), false);
  r.advance(4.5);
  assert.equal(r.policy.veto(v.id, 'verdict_wrong'), true);
  assert.equal(r.vetoes[0]!.aired_duration_s, 4.5);
  r.advance(1);
  assert.equal(r.policy.veto(v.id, 'evidence_weak'), true, 'reason correction');
  assert.equal(r.vetoes[1]!.aired_duration_s, 4.5, 'the correction repeats the real figure');
});

test('a card that cleared after its moment had passed counts from clearance', () => {
  const r = rig();
  r.advance(60);
  const v = r.bus.emit('verdict', verdictPayload(), 5); // its moment (50 s) is past: airs on clearance at 60 s
  assert.equal(r.composer.isWaiting(v.id), false);
  r.advance(2);
  assert.equal(r.policy.veto(v.id), true);
  assert.equal(r.vetoes[0]!.aired_duration_s, 2);
});

test('a held card with a 45 s delay counts from its moment, not from the hold release', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_H', clock, onSubscriberError: () => {} });
  const timer = createManualHoldTimer();
  const policy = createPolicyEngine(bus, { hold: { timer, shouldHold: () => true }, airTiming: { delayS: 45 } });
  const vetoes: ProducerVetoedPayload[] = [];
  bus.on('producer.vetoed', (e: Envelope<'producer.vetoed'>) => vetoes.push(e.payload));
  clock.advanceTo(10);
  const v = bus.emit('verdict', verdictPayload(), 0); // held 5 s, released at 15 s, airs at 45 s
  clock.advanceTo(15);
  timer.fireAll();
  clock.advanceTo(47);
  assert.equal(policy.veto(v.id), true);
  assert.equal(vetoes[0]!.aired_duration_s, 2);
});
