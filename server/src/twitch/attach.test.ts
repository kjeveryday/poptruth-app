// ── Chat answers only for cards the audience has seen ──────────────────────────
//
// Real bus, policy engine and composer (45 s air delay), the real claim index and chat
// against FakeTwitchClient. Time is fake.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { CardNumbering } from '../core/card-number.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { VerdictPayload } from '../core/envelope.ts';
import { createOverlayComposer } from '../overlay/composer.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { attachClaimIndex } from './attach.ts';
import { TwitchChat } from './chat.ts';
import { FakeTwitchClient } from './client.ts';
import { AiredClaimIndexImpl } from './claims-index.ts';
import { DEFAULT_CHAT_THROTTLE } from './types.ts';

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

function verdictPayload(over: Partial<VerdictPayload> = {}): VerdictPayload {
  return {
    claim: 'unemployment is at 3 percent',
    verdict: 'FALSE',
    explanation: 'BLS says otherwise.',
    speaker_roster_id: 'spk_A',
    source_utterance_ids: [],
    sources: [
      { url: 'https://example.com/plain', publisher: 'Plain Times' },
      { url: 'https://bls.example.gov/table', publisher: 'BLS', quote: 'unemployment was 3.9 percent' },
    ],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
    ...over,
  };
}

function rig(opts: { publicLogUrl?: string | null } = {}) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TW', clock, onSubscriberError: () => {} });
  const scheduler = new FakeScheduler();
  const numbering = new CardNumbering();
  const holder: { composer?: ReturnType<typeof createOverlayComposer> } = {};
  const policy = createPolicyEngine(bus, {
    hold: { shouldHold: () => false },
    awaitingAir: (id) => holder.composer?.isWaiting(id) ?? false,
  });
  const composer = createOverlayComposer(bus, policy, { scheduler, numbering, airTiming: { delayS: 45 } });
  holder.composer = composer;
  const index = new AiredClaimIndexImpl(numbering);
  attachClaimIndex({ composer, policy, index });
  let wall = 0;
  const client = new FakeTwitchClient({ now: () => wall });
  const chat = new TwitchChat({
    client,
    claimIndex: index,
    getScore: () => null,
    publicLogUrl: opts.publicLogUrl ?? null,
    throttle: { ...DEFAULT_CHAT_THROTTLE, per_user_command_interval_ms: 0 },
    now: () => wall,
  });
  void chat;
  let user = 0;
  const ask = (text: string) => client.emitChatMessage({ userId: `u${user++}`, username: 'v', text });
  const advance = (s: number) => {
    clock.advanceTo(clock.now() + s);
    scheduler.advance(s * 1000);
    wall += s * 1000;
  };
  const replies = () => client.messages.map((m) => m.message);
  return { bus, policy, composer, ask, advance, replies, client };
}

describe('!sources respects the broadcast delay', () => {
  test('a card cleared by policy but not yet on the overlay is not answerable; once it airs, it is', () => {
    const r = rig();
    r.advance(20);
    r.bus.emit('verdict', verdictPayload(), 0); // cleared at 20 s, the audience reaches it at 45 s
    assert.equal(r.composer.activeCardCount(), 0);

    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /card 1 not found/, 'the audience has not seen card 1 yet');

    r.advance(25); // 45 s: the card goes up
    assert.equal(r.composer.activeCardCount(), 1);
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /claim 1 sources:/);
  });

  test('the reply names the publisher of the verified quote and gives the link, then the other sources', () => {
    const r = rig();
    r.bus.emit('verdict', verdictPayload());
    r.advance(45);
    r.ask('!sources 1');
    assert.equal(
      r.replies()[0],
      'claim 1 sources: quote verified by BLS https://bls.example.gov/table | Plain Times https://example.com/plain',
    );
  });

  test('a card pulled while still queued is never answerable', () => {
    const r = rig();
    r.advance(20);
    const v = r.bus.emit('verdict', verdictPayload(), 0);
    r.policy.veto(v.id);
    r.advance(30);
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /not found/);
  });

  test('a veto removes an aired card from the index', () => {
    const r = rig();
    const v = r.bus.emit('verdict', verdictPayload());
    r.advance(45);
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /sources/);
    r.policy.veto(v.id);
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /not found/);
  });

  test('killing the track removes the cards it cleared', () => {
    const r = rig();
    r.bus.emit('verdict', verdictPayload());
    r.advance(45);
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /sources/);
    r.policy.killTrack('verdict');
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /not found/);
  });

  test('a correction updates the entry once it airs, and says it was corrected', () => {
    const r = rig();
    const v = r.bus.emit('verdict', verdictPayload());
    r.advance(45);
    r.bus.emit('verdict.corrected', {
      target_id: v.id,
      from_verdict: 'FALSE',
      to_verdict: 'TRUE',
      explanation: 'misread table',
      sources: [{ url: 'https://corr.example.org/x', publisher: 'Correct Source' }],
      corrected_by: 'producer',
      corrected_at_media_ts: 1,
      original_media_ts: 0,
    });
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /^claim 1 sources:/, 'the correction has not reached the audience yet');
    r.advance(45);
    r.ask('!sources 1');
    assert.equal(r.replies().at(-1), 'claim 1 (corrected to TRUE) sources: Correct Source https://corr.example.org/x');
  });

  test('a correction for a card chat cannot see does not bring it back', () => {
    const r = rig();
    const v = r.bus.emit('verdict', verdictPayload());
    r.policy.veto(v.id);
    r.bus.emit('verdict.corrected', {
      target_id: v.id,
      from_verdict: 'FALSE',
      to_verdict: 'TRUE',
      explanation: 'x',
      sources: [{ url: 'https://corr.example.org/x', publisher: 'C' }],
      corrected_by: 'producer',
      corrected_at_media_ts: 1,
      original_media_ts: 0,
    });
    r.ask('!sources 1');
    assert.match(r.replies().at(-1)!, /not found/);
  });

  test('the number in chat is the number on the card', () => {
    const r = rig();
    const cards: number[] = [];
    r.composer.onMessage((m) => {
      if (m.type === 'card' && m.card.kind === 'verdict') cards.push(m.card.short_id);
    });
    r.bus.emit('verdict', verdictPayload({ claim: 'one' }));
    r.bus.emit('verdict', verdictPayload({ claim: 'two' }));
    r.advance(45);
    assert.deepEqual(cards, [1, 2]);
    r.ask('!sources 2');
    assert.match(r.replies().at(-1)!, /claim 2 sources/);
  });
});

describe('!log and rate limits', () => {
  test('!log gives the public log URL, or says it is not public yet', () => {
    const a = rig({ publicLogUrl: 'https://example.org/log/public/' });
    a.ask('!log');
    assert.match(a.replies()[0]!, /https:\/\/example\.org\/log\/public\//);

    const b = rig();
    b.ask('!log');
    assert.equal(b.replies()[0], 'the fact-check log is not public yet');
  });

  test('fifty viewers asking the same thing get one answer', () => {
    const r = rig({ publicLogUrl: 'https://example.org/log/public/' });
    for (let i = 0; i < 50; i++) r.ask('!log');
    assert.equal(r.replies().length, 1);
    r.advance(16);
    r.ask('!log');
    assert.equal(r.replies().length, 2, 'asked again after the window: answered again');
  });

  test('a different question is still answered inside the window, up to the outbound cap', () => {
    const r = rig();
    for (let i = 0; i < 40; i++) r.ask(`!sources ${i}`);
    assert.equal(r.replies().length, DEFAULT_CHAT_THROTTLE.max_per_window);
  });

  test('a non-numeric argument is not echoed back', () => {
    const r = rig();
    r.ask('!sources /ban everyone');
    assert.equal(r.replies()[0], 'card not found — use !sources <card number>');
  });
});
