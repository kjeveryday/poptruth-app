// ── Composer: card speaker labels follow the VOICE, not the vacated roster id ─
//
// The old `relabel` message said "everything under roster id X is now Y", keyed by the
// entry a voice had just left. After a swap emitted as two events, or a move that frees an
// entry another voice then takes, cards of different voices shared a roster id and the
// message relabelled the wrong set. The composer now traces each card to the voice that
// spoke its source utterances and recomputes its speaker from the bindings as they stand.
//
// A small model of the page (`Page`) applies the messages the way overlay.js does, so these
// tests assert what a viewer would READ, not just which messages were sent.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RhetoricSpanFinding, UtterancePayload, VerdictPayload } from '../core/envelope.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import { RecordIngest } from '../record/ingest.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { SqliteEventLogStore } from '../record/log-store.ts';
import { createOverlayComposer } from './composer.ts';
import type { OverlayCard, ServerMessage } from './types.ts';

class FakeScheduler implements Scheduler {
  #now = 0;
  #pending: { dueAt: number; fn: () => void }[] = [];
  after(ms: number, fn: () => void): SchedulerHandle {
    const entry = { dueAt: this.#now + ms, fn };
    this.#pending.push(entry);
    return { cancel: () => void this.#pending.splice(this.#pending.indexOf(entry), 1) };
  }
  advance(ms: number): void {
    this.#now += ms;
    for (;;) {
      const idx = this.#pending.findIndex((e) => e.dueAt <= this.#now);
      if (idx === -1) return;
      this.#pending.splice(idx, 1)[0]?.fn();
    }
  }
}

const ROSTER = [
  { id: 'spk_A', name: 'Alice', role: 'participant' as const, bound_diarization_id: 1 },
  { id: 'spk_B', name: 'Bob', role: 'participant' as const, bound_diarization_id: 2 },
  { id: 'spk_C', name: 'Carol', role: 'participant' as const, bound_diarization_id: null },
];
const NAME: Record<string, string> = { spk_A: 'Alice', spk_B: 'Bob', spk_C: 'Carol' };

/** What the page shows for each card's speaker (and target) slot, built from card and relabel_card messages. */
class Page {
  readonly shown = new Map<string, { speaker?: string; target?: string; subject?: string }>();
  /** The number printed on each verdict card ("#14"). */
  readonly number = new Map<string, number>();
  readonly #idNames: Record<string, string> = { ...NAME };
  apply(msg: ServerMessage): void {
    if (msg.type === 'scoreboard') {
      for (const t of msg.tallies) if (t.roster_id) this.#idNames[t.roster_id] = t.label;
    } else if (msg.type === 'card') {
      if (msg.card.kind === 'verdict') this.number.set(msg.card.id, msg.card.short_id);
      this.shown.set(msg.card.id, slotsOf(msg.card, (id) => (id === null ? 'Unknown' : (this.#idNames[id] ?? 'Unknown'))));
    } else if (msg.type === 'relabel_card') {
      const card = this.shown.get(msg.card_id);
      if (card) card[msg.slot] = msg.label;
    }
  }
}

function slotsOf(card: OverlayCard, name: (id: string | null) => string): { speaker?: string; target?: string } {
  if (card.kind === 'verdict') return { speaker: name(card.payload.speaker_roster_id) };
  if (card.kind === 'rhetoric' && card.payload.technique !== 'gish_gallop') {
    return { speaker: name(card.payload.speaker_roster_id), target: name(card.payload.target_roster_id) };
  }
  return {};
}

function rig(opts: { record?: SqliteEventLogStore; delayS?: number } = {}) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_RL', clock, onSubscriberError: (r) => { throw r.error; } });
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const scheduler = new FakeScheduler();
  const messages: ServerMessage[] = [];
  const composer = createOverlayComposer(bus, policy, {
    scheduler,
    scoreboardSettleMs: 10,
    ...(opts.record ? { record: opts.record } : {}),
    ...(opts.delayS ? { airTiming: { delayS: opts.delayS } } : {}),
  });
  const page = new Page();
  composer.onMessage((m) => {
    messages.push(m);
    page.apply(m);
  });
  // Subscribed before the first event, or the record sees a gap.
  const ingest = opts.record ? new RecordIngest(bus, opts.record) : null;
  ingest?.start();
  bus.emit('session.created', { title: 't', source_type: 'file', language: 'en', roster: ROSTER });

  /** A line spoken by `voice`, attributed as the binder had it then. */
  const say = (voice: number, rosterId: string | null, ts = 10): Envelope<'utterance'> => {
    const payload: UtterancePayload = {
      text: 'a line of speech',
      speaker: { diarization_id: voice, roster_id: rosterId, label: rosterId ? NAME[rosterId]! : 'Unknown', binding: rosterId ? 'auto' : 'unbound' },
      media_ts_start: ts,
      media_ts_end: ts + 2,
      asr_confidence: 0.95,
      low_confidence_spans: [],
      suppressed: false,
    };
    return bus.emit('utterance', payload, ts);
  };
  const verdict = (from: Envelope<'utterance'>, speaker: string | null, ts = 10): Envelope<'verdict'> => {
    const payload: VerdictPayload = {
      claim: `claim ${from.id}`,
      verdict: 'FALSE',
      explanation: 'x',
      speaker_roster_id: speaker,
      source_utterance_ids: [from.id],
      sources: [],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } },
      confidence: 0.9,
      confidence_label: 'HIGH',
    };
    return bus.emit('verdict', payload, ts);
  };
  const move = (voice: number, from: string | null, to: string | null): void => {
    bus.emit('speaker.reassigned', { diarization_id: voice, from_roster_id: from, to_roster_id: to });
  };
  const relabels = (): Extract<ServerMessage, { type: 'relabel_card' }>[] =>
    messages.filter((m): m is Extract<ServerMessage, { type: 'relabel_card' }> => m.type === 'relabel_card');
  return { bus, clock, composer, scheduler, messages, page, say, verdict, move, relabels, ingest };
}

describe('relabel by voice', () => {
  test('a voice moved to another entry relabels the cards it spoke, by card', () => {
    const r = rig();
    const u = r.say(1, 'spk_A');
    const v = r.verdict(u, 'spk_A');
    r.move(1, 'spk_A', 'spk_C');

    assert.deepEqual(r.relabels().map((m) => ({ card: m.card_id, slot: m.slot, id: m.roster_id, label: m.label })), [
      { card: v.id, slot: 'speaker', id: 'spk_C', label: 'Carol' },
    ]);
    assert.equal(r.page.shown.get(v.id)?.speaker, 'Carol');
    assert.equal(r.messages.filter((m) => m.type === 'relabel').length, 0, 'the roster-id-keyed message is no longer sent');
  });

  test('a swap emitted as two back-to-back events relabels each card to the other person, once', () => {
    const r = rig();
    const a = r.verdict(r.say(1, 'spk_A'), 'spk_A');
    const b = r.verdict(r.say(2, 'spk_B'), 'spk_B');
    r.move(1, 'spk_A', 'spk_B');
    r.move(2, 'spk_B', 'spk_A');

    assert.equal(r.page.shown.get(a.id)?.speaker, 'Bob', 'the card voice 1 spoke now reads Bob');
    assert.equal(r.page.shown.get(b.id)?.speaker, 'Alice', 'and voice 2\'s reads Alice');
    assert.equal(r.relabels().length, 2, 'one message per card, not a rewrite of every card carrying the old id');
  });

  test('swapping and swapping back leaves every card with the name it started with', () => {
    // The shape that broke the old message: after the first swap the page's elements still
    // carried their ORIGINAL roster ids, so the second swap relabelled both sets backwards.
    const r = rig();
    const a = r.verdict(r.say(1, 'spk_A'), 'spk_A');
    const b = r.verdict(r.say(2, 'spk_B'), 'spk_B');
    r.move(1, 'spk_A', 'spk_B');
    r.move(2, 'spk_B', 'spk_A');
    r.move(1, 'spk_B', 'spk_A');
    r.move(2, 'spk_A', 'spk_B');

    assert.equal(r.page.shown.get(a.id)?.speaker, 'Alice');
    assert.equal(r.page.shown.get(b.id)?.speaker, 'Bob');
  });

  test('a move that frees an entry a different voice then takes labels each card by its own voice', () => {
    const r = rig();
    const a = r.verdict(r.say(1, 'spk_A'), 'spk_A'); // voice 1 was Alice
    const x = r.verdict(r.say(5, null), null); // voice 5 was unbound: "Unknown"
    assert.equal(r.page.shown.get(x.id)?.speaker, 'Unknown');

    r.move(1, 'spk_A', 'spk_C'); // voice 1 → Carol, which frees Alice
    r.move(5, null, 'spk_A'); // voice 5 takes Alice

    assert.equal(r.page.shown.get(a.id)?.speaker, 'Carol');
    assert.equal(r.page.shown.get(x.id)?.speaker, 'Alice', 'a change from null still reaches the cards of that voice');
  });

  test('a voice unbound reads as the generic label, never a raw diarization id', () => {
    const r = rig();
    const a = r.verdict(r.say(1, 'spk_A'), 'spk_A');
    r.move(1, 'spk_A', null);
    assert.equal(r.page.shown.get(a.id)?.speaker, 'Unknown');
    assert.doesNotMatch(r.relabels()[0]!.label, /^\d+$/);
  });

  test('cards of an unrelated voice are not touched', () => {
    const r = rig();
    r.verdict(r.say(1, 'spk_A'), 'spk_A');
    const b = r.verdict(r.say(2, 'spk_B'), 'spk_B');
    r.move(1, 'spk_A', 'spk_C');
    assert.equal(r.relabels().some((m) => m.card_id === b.id), false);
  });

  test('a card with no traceable source utterance keeps the attribution it was cleared with', () => {
    const r = rig();
    const payload: VerdictPayload = {
      claim: 'untraceable',
      verdict: 'FALSE',
      explanation: 'x',
      speaker_roster_id: 'spk_A',
      source_utterance_ids: [],
      sources: [],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: 'FALSE' } },
      confidence: 0.9,
      confidence_label: 'HIGH',
    };
    r.bus.emit('verdict', payload);
    r.move(1, 'spk_A', 'spk_B');
    assert.equal(r.relabels().length, 0, 'the scoreboard also keeps the snapshot for a claim with no sources');
  });

  test('a rhetoric card relabels its speaker and its target independently', () => {
    const r = rig();
    const referent = r.say(1, 'spk_A', 10); // Alice's earlier statement
    const quoted = r.say(2, 'spk_B', 20); // Bob mischaracterises it
    const finding: RhetoricSpanFinding = {
      technique: 'straw_man',
      speaker_roster_id: 'spk_B',
      target_roster_id: 'spk_A',
      source_utterance_ids: [quoted.id, referent.id],
      summary: 'Characterised as a ban; what was said was a limit.',
      quoted_span: { event_id: quoted.id, text: 'ban it', media_ts: 20 },
      referent_span: { event_id: referent.id, text: 'a limit', media_ts: 10 },
      confidence: 0.95,
      confidence_label: 'HIGH',
      lens_votes: { detector: true, steelman: true, receipts: true },
    };
    const f = r.bus.emit('rhetoric.finding', finding, 20);
    assert.deepEqual(r.page.shown.get(f.id), { speaker: 'Bob', target: 'Alice' });

    r.move(1, 'spk_A', 'spk_B');
    r.move(2, 'spk_B', 'spk_A');
    assert.deepEqual(r.page.shown.get(f.id), { speaker: 'Alice', target: 'Bob' }, 'both people on the card swapped');
  });

  test('a context bubble names who it is about and does not follow a voice', () => {
    const r = rig();
    r.bus.emit('context.bubble', {
      kind: 'record_context',
      subject_roster_id: 'spk_A',
      topic: 'budget',
      headline: 'A headline',
      detail: 'Detail',
      source: { url: 'https://example.com/a', publisher: 'Example' },
      confidence: 0.95,
      relevance: 0.9,
    });
    r.move(1, 'spk_A', 'spk_B');
    assert.equal(r.relabels().length, 0);
  });

  test('the snapshot a reconnecting page gets carries the current speaker', () => {
    const r = rig();
    const a = r.verdict(r.say(1, 'spk_A'), 'spk_A');
    r.move(1, 'spk_A', 'spk_C');
    const card = r.composer.getReconcileState().cards.find((c) => c.id === a.id);
    assert.equal(card?.kind === 'verdict' && card.payload.speaker_roster_id, 'spk_C');
  });

  test('the event on the bus is not rewritten', () => {
    const r = rig();
    const u = r.say(1, 'spk_A');
    const v = r.verdict(u, 'spk_A');
    r.move(1, 'spk_A', 'spk_C');
    assert.equal(v.payload.speaker_roster_id, 'spk_A');
  });
});

describe('a card that waits for the delayed audience', () => {
  test('is released naming the voice\'s current speaker, with no separate relabel after it', () => {
    const r = rig({ delayS: 45 });
    r.clock.advanceTo(108);
    const u = r.say(1, 'spk_A', 100);
    const v = r.verdict(u, 'spk_A', 100);
    r.move(1, 'spk_A', 'spk_C'); // while the card waits

    assert.equal(r.page.shown.has(v.id), false, 'not on screen yet');
    r.clock.advanceTo(146);
    r.scheduler.advance(38_000);

    assert.equal(r.page.shown.get(v.id)?.speaker, 'Carol');
    const shown = r.messages.find((m) => m.type === 'card' && m.card.id === v.id);
    assert.equal(shown?.type === 'card' && shown.card.kind === 'verdict' && shown.card.payload.speaker_roster_id, 'spk_C');
    assert.equal(r.relabels().length, 0);
  });
});

describe('cards and the scoreboard agree after a swap', () => {
  test('each card reads the name of the tally row its claim was counted under', async () => {
    const store = new SqliteEventLogStore();
    const r = rig({ record: store });
    const a = r.verdict(r.say(1, 'spk_A'), 'spk_A');
    // The verdict region shows two cards at once; both are on screen.
    const b = r.verdict(r.say(2, 'spk_B', 20), 'spk_B', 20);
    r.move(1, 'spk_A', 'spk_B');
    r.move(2, 'spk_B', 'spk_A');
    await r.ingest!.flush();
    r.scheduler.advance(10);

    const boards = r.messages.filter((m) => m.type === 'scoreboard');
    const board = boards[boards.length - 1];
    assert.equal(board?.type, 'scoreboard');
    if (board?.type !== 'scoreboard') return;
    const countedUnder = (eventId: string): string | undefined =>
      board.tallies.find((t) => (t.marks ?? []).some((m) => m.card_number === r.page.number.get(eventId)))?.label;

    // The tallies follow the voice: voice 1's claim is now Bob's, voice 2's is Alice's.
    assert.equal(board.tallies.find((t) => t.label === 'Bob')?.total, 1);
    assert.equal(board.tallies.find((t) => t.label === 'Alice')?.total, 1);
    assert.equal(r.page.shown.get(a.id)?.speaker, 'Bob');
    assert.equal(r.page.shown.get(b.id)?.speaker, 'Alice');
    // And the card numbers on each row are those of the cards that now read that name.
    assert.equal(countedUnder(a.id), 'Bob');
    assert.equal(countedUnder(b.id), 'Alice');

    r.ingest!.stop();
    r.composer.dispose();
    store.close();
  });
});
