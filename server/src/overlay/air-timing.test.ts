import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { createAirTiming, type AirEntry, type LateInfo } from './air-timing.ts';

// ── Doubles ───────────────────────────────────────────────────────────────────

/** Fake scheduler and media clock that move together, like a real session. */
class Rig implements Scheduler {
  media = 0;
  #now = 0;
  #pending: Array<{ dueAt: number; fn: () => void }> = [];
  /** Every wait requested, in ms. */
  readonly requested: number[] = [];

  after(ms: number, fn: () => void): SchedulerHandle {
    const entry = { dueAt: this.#now + ms, fn };
    this.requested.push(ms);
    this.#pending.push(entry);
    return {
      cancel: () => {
        const i = this.#pending.indexOf(entry);
        if (i >= 0) this.#pending.splice(i, 1);
      },
    };
  }

  get pending(): number {
    return this.#pending.length;
  }

  advance(seconds: number): void {
    this.media += seconds;
    this.#now += seconds * 1000;
    for (;;) {
      const i = this.#pending.findIndex((e) => e.dueAt <= this.#now);
      if (i === -1) return;
      const [entry] = this.#pending.splice(i, 1);
      entry?.fn();
    }
  }
}

function setup(opts: { delayS: number; leadInS?: number }) {
  const rig = new Rig();
  const late: LateInfo[] = [];
  const air = createAirTiming({
    delayS: opts.delayS,
    ...(opts.leadInS !== undefined ? { leadInS: opts.leadInS } : {}),
    mediaNow: () => rig.media,
    scheduler: rig,
    onLate: (i) => late.push(i),
  });
  const ran: string[] = [];
  const entry = (key: string, anchorMediaTs: number, extra: Partial<AirEntry> = {}): AirEntry => ({
    key,
    kind: 'card',
    anchorMediaTs,
    run: () => ran.push(key),
    ...extra,
  });
  return { rig, air, late, ran, entry };
}

describe('createAirTiming', () => {
  test('with no delay everything runs inline and nothing is held', () => {
    const { air, ran, entry } = setup({ delayS: 0 });
    assert.equal(air.enabled, false);
    air.schedule(entry('a', 100));
    assert.deepEqual(ran, ['a']);
    assert.equal(air.stats().cards_held, 0);
  });

  test('holds an item until media time reaches anchor + delay', () => {
    const { rig, air, ran, entry } = setup({ delayS: 45 });
    rig.media = 100; // the claim was spoken at 100 s; analysis finished at 108 s
    rig.advance(8);
    air.schedule(entry('verdict', 100));

    assert.deepEqual(ran, []);
    rig.advance(36.9); // 144.9 s: the audience has not reached 100 s yet
    assert.deepEqual(ran, []);
    rig.advance(0.2); // 145.1 s
    assert.deepEqual(ran, ['verdict']);

    const s = air.stats();
    assert.deepEqual([s.cards_held, s.cards_on_time, s.cards_late, s.pending_cards], [1, 1, 0, 0]);
  });

  test('an item whose moment has already passed airs at once and is counted late', () => {
    const { rig, air, ran, late, entry } = setup({ delayS: 45 });
    rig.media = 200;
    air.schedule(entry('slow', 100)); // moment was at 145 s; it is 200 s

    assert.deepEqual(ran, ['slow'], 'not dropped, not waited on');
    assert.equal(late.length, 1);
    assert.equal(late[0]!.key, 'slow');
    assert.ok(Math.abs(late[0]!.late_by_s - 55) < 1e-9);
    assert.equal(late[0]!.delay_s, 45);
    const s = air.stats();
    assert.deepEqual([s.cards_late, s.cards_on_time, s.cards_held], [1, 0, 0]);
    assert.ok(Math.abs(s.max_late_s - 55) < 1e-9);
  });

  test('lateness of ticker / research items is counted separately and never reported as a late card', () => {
    const { rig, air, late, entry } = setup({ delayS: 45 });
    rig.media = 500;
    air.schedule(entry('t', 100, { kind: 'ticker' }));
    assert.equal(late.length, 0);
    assert.equal(air.stats().cards_late, 0);
    assert.equal(air.stats().other_late, 1);
  });

  test('the wait is computed from the media clock (anchor + delay - now), not from when the item arrived', () => {
    const { rig, air, entry } = setup({ delayS: 45 });
    rig.media = 40; // analysis of a claim spoken at media 0 finished at media 40
    air.schedule(entry('a', 0)); // due at 45 -> 5 s to wait
    assert.deepEqual(rig.requested, [5000]);
  });

  test('leadInS shifts every release, forward or back', () => {
    const later = setup({ delayS: 10, leadInS: 2 });
    later.air.schedule(later.entry('a', 0));
    later.rig.advance(11.9);
    assert.deepEqual(later.ran, []);
    later.rig.advance(0.2);
    assert.deepEqual(later.ran, ['a']);

    const earlier = setup({ delayS: 10, leadInS: -3 });
    earlier.air.schedule(earlier.entry('a', 0));
    earlier.rig.advance(7.1);
    assert.deepEqual(earlier.ran, ['a']);
  });

  test('a veto/kill while waiting cancels the item: it never runs and is counted', () => {
    const { rig, air, ran, entry } = setup({ delayS: 45 });
    air.schedule(entry('vetoed', 10));
    air.schedule(entry('kept', 10));
    assert.equal(air.isPending('vetoed'), true);

    assert.equal(air.cancel('vetoed'), true);
    assert.equal(air.cancel('vetoed'), false, 'already gone');
    rig.advance(100);
    assert.deepEqual(ran, ['kept']);
    assert.equal(air.stats().cancelled, 1);
    assert.equal(rig.pending, 0, 'its timer was cancelled, not left to fire');
  });

  test('cancelWhere removes by predicate (a region kill)', () => {
    const { rig, air, ran, entry } = setup({ delayS: 45 });
    air.schedule(entry('v1', 10, { region: 'verdict' }));
    air.schedule(entry('r1', 10, { region: 'rhetoric' }));
    air.schedule(entry('v2', 10, { region: 'verdict' }));
    assert.equal(air.cancelWhere((e) => e.region === 'verdict'), 2);
    rig.advance(100);
    assert.deepEqual(ran, ['r1']);
  });

  test('items in a lane never overtake each other, even if a later one has an earlier anchor', () => {
    const { rig, air, ran, entry } = setup({ delayS: 10 });
    rig.media = 20; // the clock is at 20 s: both anchors are in the past, which is the normal case
    air.schedule(entry('final', 20, { kind: 'ticker', lane: 'tick' })); // due 30
    air.schedule(entry('interim', 5, { kind: 'ticker', lane: 'tick' })); // would be due 15, but is behind 'final'
    rig.advance(9);
    assert.deepEqual(ran, []);
    rig.advance(2);
    assert.deepEqual(ran, ['final', 'interim'], 'scheduling order is release order');
  });

  test('an anchor in the future (a timestamp bug upstream) is treated as now, not held for decades', () => {
    const defects: string[] = [];
    const rig = new Rig();
    const air = createAirTiming({ delayS: 45, mediaNow: () => rig.media, scheduler: rig, onDefect: (d) => defects.push(d) });
    rig.media = 100;
    const ran: string[] = [];
    // Epoch seconds: what an ASR result with no word timings used to be stamped with.
    air.schedule({ key: 'epoch', kind: 'ticker', anchorMediaTs: 1_760_000_000, run: () => ran.push('epoch') });
    assert.deepEqual(rig.requested, [45_000], 'waits delay seconds from now');
    assert.equal(air.stats().future_anchors, 1);
    assert.equal(defects.length, 1);
    rig.advance(45.1);
    assert.deepEqual(ran, ['epoch']);

    // A hair ahead is ordinary jitter between audio position and the wall clock: clamped, not reported.
    air.schedule({ key: 'jitter', kind: 'ticker', anchorMediaTs: rig.media + 0.4, run: () => ran.push('jitter') });
    assert.equal(air.stats().future_anchors, 1);
    assert.equal(defects.length, 1);
  });

  test('separate lanes and lane-less cards do not constrain each other', () => {
    const { rig, air, ran, entry } = setup({ delayS: 10 });
    rig.media = 20;
    air.schedule(entry('lane-item', 20, { kind: 'ticker', lane: 'tick' })); // due 30
    air.schedule(entry('card', 15)); // due 25 — earlier, and in no lane
    rig.advance(6);
    assert.deepEqual(ran, ['card']);
  });

  test('forEachPending sees tags of what is still waiting, and nothing after release', () => {
    const { rig, air, entry } = setup({ delayS: 10 });
    air.schedule(entry('a', 0, { tag: 'evt_A' }));
    const seen: string[] = [];
    air.forEachPending((e) => seen.push(e.tag ?? ''));
    assert.deepEqual(seen, ['evt_A']);
    rig.advance(11);
    air.forEachPending((e) => seen.push(e.tag ?? ''));
    assert.deepEqual(seen, ['evt_A']);
  });

  test('drain() resolves when the last waiting item has been released or cancelled', async () => {
    const { rig, air, entry } = setup({ delayS: 10 });
    await air.drain(); // nothing waiting: immediate

    rig.media = 5;
    air.schedule(entry('a', 0)); // due 10
    air.schedule(entry('b', 5)); // due 15
    let done = false;
    void air.drain().then(() => (done = true));
    rig.advance(7); // media 12: a has gone, b has not
    await Promise.resolve();
    assert.equal(done, false, 'b is still waiting');
    air.cancel('b');
    await Promise.resolve();
    assert.equal(done, true);
  });

  test('dispose() cancels every timer', () => {
    const { rig, air, ran, entry } = setup({ delayS: 10 });
    air.schedule(entry('a', 0));
    air.dispose();
    rig.advance(100);
    assert.deepEqual(ran, []);
    assert.equal(rig.pending, 0);
  });

  test('rejects a negative or non-finite delay', () => {
    const rig = new Rig();
    for (const delayS of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createAirTiming({ delayS, mediaNow: () => 0, scheduler: rig }));
    }
  });
});
