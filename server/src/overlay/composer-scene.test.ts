// ── Scenes in the composer ─────────────────────────────────────────────────────
//
// Real bus, real policy engine, real composer, wired the way main.ts wires them:
// `onWithheld` hands a card that came due under a slate back to the engine as an
// automatic, unseen withdrawal. Time is fake.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { DecisionPayload, Envelope, VerdictPayload } from '../core/envelope.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import { createSceneControl } from '../producer/scene.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { createOverlayComposer, type ComposerRecordSource } from './composer.ts';
import type { ServerMessage } from './types.ts';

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

function verdictPayload(claim = 'a claim'): VerdictPayload {
  return {
    claim,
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

function rig(delayS = 0) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_SC', clock, onSubscriberError: () => {} });
  const scheduler = new FakeScheduler();
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const holder: { composer?: ReturnType<typeof createOverlayComposer> } = {};
  const policy = createPolicyEngine(bus, {
    hold: { shouldHold: () => false },
    awaitingAir: (id) => holder.composer?.isWaiting(id) ?? false,
  });
  const record: ComposerRecordSource = { getEvents: (_s, q) => events.filter((e) => !q?.type || e.type === q.type) };
  const withheld: Array<{ id: string; scene: string }> = [];
  const composer = createOverlayComposer(bus, policy, {
    scheduler,
    record,
    airTiming: { delayS },
    onWithheld: (info) => {
      withheld.push(info);
      policy.retractAutomatic?.(info.id, `withheld: ${info.scene}`, true);
    },
  });
  holder.composer = composer;
  const scene = createSceneControl(bus);
  const messages: ServerMessage[] = [];
  composer.onMessage((m) => messages.push(m));
  const advance = (s: number) => {
    clock.advanceTo(clock.now() + s);
    scheduler.advance(s * 1000);
  };
  const decisions = () => events.filter((e): e is Envelope<'decision'> => e.type === 'decision').map((e) => e.payload);
  const cards = () => messages.filter((m) => m.type === 'card');
  return { bus, clock, composer, policy, scene, messages, advance, events, withheld, decisions, cards };
}

describe('scene messages', () => {
  test('the default scene is live and sends nothing', () => {
    const r = rig();
    assert.equal(r.composer.scene(), 'live');
    assert.deepEqual(r.messages, []);
  });

  test('an operator change goes out at once, with the previous scene, even with a delay', () => {
    const r = rig(45);
    r.advance(10);
    r.scene.set('brb');
    assert.deepEqual(r.messages, [{ type: 'scene', scene: 'brb', previous: 'live' }]);
    r.scene.set('live');
    assert.deepEqual(r.messages.at(-1), { type: 'scene', scene: 'live', previous: 'brb' });
  });

  test('the scene change is a durable event', () => {
    const r = rig();
    r.scene.set('starting');
    r.scene.set('live');
    assert.deepEqual(
      r.events.filter((e) => e.type === 'producer.scene_changed').map((e) => e.payload),
      [
        { scene: 'starting', previous: 'live', auto: false },
        { scene: 'live', previous: 'starting', auto: false },
      ],
    );
    assert.equal(r.scene.set('live'), false, 'no event for a no-op');
  });

  test('going to a slate clears the cards on screen, pins included', () => {
    const r = rig();
    const v = r.bus.emit('verdict', verdictPayload());
    r.composer.pin(v.id);
    assert.equal(r.composer.activeCardCount(), 1);
    r.scene.set('brb');
    assert.equal(r.composer.activeCardCount(), 0);
    assert.deepEqual(r.composer.pinnedIds(), []);
    assert.equal(r.composer.regionLimits().unpinned_limit.verdict, 2, 'the pin went with the card');
  });

  test('a reconnecting page learns the scene; recap carries the scoreboard', () => {
    const r = rig();
    assert.equal(r.composer.getReconcileState().scene, 'live');
    r.scene.set('brb');
    const s = r.composer.getReconcileState();
    assert.equal(s.scene, 'brb');
    assert.equal(s.recap, null);
    r.scene.set('recap');
    assert.equal(r.composer.getReconcileState().recap?.tallies.length, 0);
  });
});

describe('cards while a slate is up', () => {
  test('a card that comes due under a slate is not sent; the record says the audience never saw it', () => {
    const r = rig();
    r.scene.set('brb');
    const v = r.bus.emit('verdict', verdictPayload('under the slate'));
    assert.equal(r.cards().length, 0);
    assert.deepEqual(r.withheld, [{ id: v.id, scene: 'brb' }]);
    const ds = r.decisions();
    assert.deepEqual(
      ds.map((d: DecisionPayload) => [d.outcome, d.auto, d.seen_by_audience ?? true]),
      [
        ['aired', true, true],
        ['vetoed', true, false],
      ],
    );
    assert.match(ds[1]!.reason ?? '', /withheld/);
    assert.equal(r.events.filter((e) => e.type === 'producer.vetoed').length, 0, 'no human acted');
  });

  test('the verdict and its decisions are still in the record: analysis ran, nothing was lost', () => {
    const r = rig();
    r.scene.set('brb');
    r.bus.emit('verdict', verdictPayload());
    assert.equal(r.events.filter((e) => e.type === 'verdict').length, 1);
  });

  test('a card cleared before the slate but due under it is withheld too (the delay)', () => {
    const r = rig(45);
    r.advance(20);
    const v = r.bus.emit('verdict', verdictPayload(), 0); // airs at 45 s
    r.advance(10);
    r.scene.set('brb');
    r.advance(20); // 50 s → its moment passes under the slate
    assert.equal(r.cards().length, 0);
    assert.deepEqual(r.withheld.map((w) => w.id), [v.id]);
  });

  test('cards after the slate lifts show normally; nothing withheld earlier is replayed', () => {
    const r = rig();
    r.scene.set('brb');
    r.bus.emit('verdict', verdictPayload('missed'));
    r.scene.set('live');
    assert.equal(r.cards().length, 0, 'not replayed');
    r.bus.emit('verdict', verdictPayload('seen'));
    assert.equal(r.cards().length, 1);
  });

  test('starting and recap are slates too', () => {
    for (const s of ['starting', 'recap'] as const) {
      const r = rig();
      r.scene.set(s);
      r.bus.emit('verdict', verdictPayload());
      assert.equal(r.cards().length, 0, s);
    }
  });

  test('a correction that comes due under a slate waits for it to lift', () => {
    const r = rig();
    const v = r.bus.emit('verdict', verdictPayload());
    r.scene.set('brb');
    r.bus.emit('verdict.corrected', {
      target_id: v.id,
      from_verdict: 'TRUE',
      to_verdict: 'FALSE',
      explanation: 'new evidence',
      sources: [{ url: 'https://example.org/a', publisher: 'example.org' }],
      corrected_by: 'producer',
      corrected_at_media_ts: 1,
      original_media_ts: 0,
    });
    assert.equal(r.cards().filter((m) => m.type === 'card' && m.card.kind === 'correction').length, 0);
    assert.deepEqual(r.withheld, [], 'a correction is not withdrawn from the engine');
    r.scene.set('live');
    const cards = r.cards();
    assert.equal(cards.at(-1)?.type === 'card' && cards.at(-1)!.type === 'card' && (cards.at(-1) as { card: { kind: string } }).card.kind, 'correction');
  });

  test('without onWithheld a withheld card is simply dropped', () => {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_X', clock, onSubscriberError: () => {} });
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const composer = createOverlayComposer(bus, policy, { scheduler: new FakeScheduler() });
    const messages: ServerMessage[] = [];
    composer.onMessage((m) => messages.push(m));
    createSceneControl(bus).set('brb');
    bus.emit('verdict', verdictPayload());
    assert.equal(messages.filter((m) => m.type === 'card').length, 0);
  });
});

describe('the recap at session end', () => {
  test('it is air-timed: cards still waiting for their moment show first, then the slate rises', () => {
    const r = rig(45);
    r.advance(20);
    const v = r.bus.emit('verdict', verdictPayload('last claim'), 10); // airs at 55 s
    r.advance(10); // 30 s: the session ends
    r.scene.set('recap', { auto: true });
    assert.equal(r.composer.scene(), 'live', 'the slate has not risen: the audience is 45 s behind');
    assert.equal(r.messages.filter((m) => m.type === 'scene').length, 0);

    r.advance(25); // 55 s: the last claim reaches the audience
    assert.equal(r.cards().length, 1);
    assert.deepEqual(r.withheld, []);
    r.advance(20); // 75 s = end (30) + delay (45): the recap rises
    const sceneMsg = r.messages.find((m) => m.type === 'scene');
    assert.ok(sceneMsg && sceneMsg.type === 'scene' && sceneMsg.scene === 'recap' && sceneMsg.previous === 'live');
    assert.equal(r.composer.scene(), 'recap');
    void v;
  });

  test('the recap message carries the title and the per-speaker scoreboard', () => {
    const r = rig();
    r.bus.emit('session.created', {
      title: 'Riverbend debate',
      source_type: 'file',
      language: 'en',
      roster: [{ id: 'spk_A', name: 'Alder', role: 'participant', bound_diarization_id: null }],
      blocklist_version: '1',
    });
    r.bus.emit('verdict', verdictPayload());
    r.advance(1); // the scoreboard view reads the settled record
    r.scene.set('recap');
    const m = r.messages.find((x) => x.type === 'scene');
    assert.ok(m && m.type === 'scene' && m.recap);
    assert.equal(m.recap.title, 'Riverbend debate');
    assert.equal(m.recap.audience_score, null);
    assert.ok(Array.isArray(m.recap.tallies));
    assert.equal(m.recap.tallies[0]?.roster_id, 'spk_A');
    assert.equal(m.recap.tallies[0]?.total, 1);
  });
});

test('disposing the composer cancels a scoreboard refresh still waiting (the record may be closed by then)', () => {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_D', clock, onSubscriberError: () => {} });
  const scheduler = new FakeScheduler();
  let closed = false;
  const record: ComposerRecordSource = {
    getEvents: () => {
      if (closed) throw new Error('database is not open');
      return [];
    },
  };
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const composer = createOverlayComposer(bus, policy, { scheduler, record });
  createSceneControl(bus).set('recap', { auto: true }); // schedules a refresh
  composer.dispose();
  closed = true;
  assert.doesNotThrow(() => scheduler.advance(10_000));
});
