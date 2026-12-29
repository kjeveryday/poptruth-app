// ── What is waiting for its moment — the read-only view the operator page uses ─────
//
// `AirTiming.pending()` and `OverlayComposer.queuedCards()` change nothing: they only
// report. The behaviour of the wait itself is covered by air-timing.test.ts and
// composer-air.test.ts; this covers the two accessors added for the control page.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { VerdictPayload } from '../core/envelope.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { createAirTiming } from './air-timing.ts';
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

function verdictPayload(overrides: Partial<VerdictPayload> = {}): VerdictPayload {
  return {
    claim: 'test claim',
    verdict: 'TRUE',
    explanation: 'test explanation',
    speaker_roster_id: 'spk_A',
    source_utterance_ids: [],
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'TRUE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
    ...overrides,
  };
}

describe('AirTiming.pending()', () => {
  function timing() {
    let now = 100;
    const scheduler = new FakeScheduler();
    const air = createAirTiming({ delayS: 45, leadInS: 2, mediaNow: () => now, scheduler });
    const advance = (s: number) => {
      now += s;
      scheduler.advance(s * 1000);
    };
    return { air, advance };
  }

  test('lists what is waiting, soonest release first, with the media time each is released at (delay + lead-in)', () => {
    const { air } = timing();
    air.schedule({ key: 'b', kind: 'card', region: 'verdict', tag: 'evt_b', anchorMediaTs: 95, run: () => {} });
    air.schedule({ key: 'a', kind: 'card', region: 'rhetoric', tag: 'evt_a', anchorMediaTs: 90, run: () => {} });
    air.schedule({ key: 'tick:1', kind: 'ticker', lane: 'ticker', anchorMediaTs: 99, run: () => {} });

    assert.deepEqual(
      air.pending().map((p) => [p.key, p.kind, p.region, p.tag, p.anchorMediaTs, p.releaseAtMediaTs]),
      [
        ['a', 'card', 'rhetoric', 'evt_a', 90, 137],
        ['b', 'card', 'verdict', 'evt_b', 95, 142],
        ['tick:1', 'ticker', null, undefined, 99, 146],
      ],
    );
  });

  test('an item leaves the list when it is released or cancelled, and one that was never held is never listed', () => {
    const { air, advance } = timing();
    air.schedule({ key: 'a', kind: 'card', anchorMediaTs: 100, run: () => {} }); // released at 147
    air.schedule({ key: 'b', kind: 'card', anchorMediaTs: 101, run: () => {} }); // 148
    air.schedule({ key: 'old', kind: 'card', anchorMediaTs: 10, run: () => {} }); // moment long past: runs at once
    assert.deepEqual(air.pending().map((p) => p.key), ['a', 'b']);

    assert.equal(air.cancel('b'), true);
    assert.deepEqual(air.pending().map((p) => p.key), ['a']);
    advance(47);
    assert.deepEqual(air.pending(), []);
  });

  test('the returned list is a copy: changing it cannot change what is waiting', () => {
    const { air } = timing();
    air.schedule({ key: 'a', kind: 'card', anchorMediaTs: 100, run: () => {} });
    air.pending().length = 0;
    assert.equal(air.pending().length, 1);
    assert.equal(air.isPending('a'), true);
  });
});

describe('OverlayComposer.queuedCards()', () => {
  function rig(opts: { delayS: number }) {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_Q', clock, onSubscriberError: (r) => { throw r.error; } });
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const scheduler = new FakeScheduler();
    const composer = createOverlayComposer(bus, policy, {
      scheduler,
      airTiming: { delayS: opts.delayS },
    });
    const advance = (s: number) => {
      clock.advanceTo(clock.now() + s);
      scheduler.advance(s * 1000);
    };
    return { bus, clock, composer, advance };
  }

  test('lists policy-cleared cards in air order with seconds to go, never negative', () => {
    const r = rig({ delayS: 45 });
    r.advance(30);
    const later = r.bus.emit('verdict', verdictPayload({ claim: 'later' }), 25); // airs at 70
    const sooner = r.bus.emit('verdict', verdictPayload({ claim: 'sooner' }), 20); // airs at 65

    assert.deepEqual(r.composer.queuedCards(), [
      { id: sooner.id, airs_in_s: 35 },
      { id: later.id, airs_in_s: 40 },
    ]);
    r.advance(10);
    assert.deepEqual(r.composer.queuedCards().map((q) => q.airs_in_s), [25, 30]);

    r.advance(25); // 65: the sooner one airs
    assert.deepEqual(r.composer.queuedCards().map((q) => q.id), [later.id]);
    assert.equal(r.composer.isActive(sooner.id), true);
    r.advance(30);
    assert.deepEqual(r.composer.queuedCards(), []);
  });

  test('a kill cancels what was waiting, and it leaves the list at once', () => {
    const r = rig({ delayS: 45 });
    const v = r.bus.emit('verdict', verdictPayload());
    assert.equal(r.composer.queuedCards().length, 1);
    r.bus.emit('producer.killed_all', {});
    assert.deepEqual(r.composer.queuedCards(), [], 'a kill cancels what was waiting');
    assert.equal(r.composer.isActive(v.id), false);
  });

  test('a correction waiting for its moment is not listed: it is the operator\'s own restatement, not an item the engine can pull', () => {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_QC', clock, onSubscriberError: (r) => { throw r.error; } });
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const scheduler = new FakeScheduler();
    // The record is only read for the claim text a correction card quotes.
    const record = { getEvents: () => [] };
    const composer = createOverlayComposer(bus, policy, { scheduler, record, airTiming: { delayS: 45 } });

    const v = bus.emit('verdict', verdictPayload());
    clock.advanceTo(50);
    scheduler.advance(50_000); // the verdict has aired
    bus.emit('verdict.corrected', {
      target_id: v.id,
      from_verdict: 'TRUE',
      to_verdict: 'FALSE',
      explanation: 'misread',
      sources: [{ url: 'https://example.com/a', publisher: 'example.com' }],
      corrected_by: 'producer',
      operator_id: 'operator',
      corrected_at_media_ts: 50,
      original_media_ts: 0,
    });
    assert.equal(composer.airTimingStats().pending_cards, 1, 'the correction is waiting');
    assert.deepEqual(composer.queuedCards(), []);

    composer.dispose();
  });

  test('with no delay nothing ever queues', () => {
    const r = rig({ delayS: 0 });
    r.bus.emit('verdict', verdictPayload());
    assert.deepEqual(r.composer.queuedCards(), []);
  });
});
