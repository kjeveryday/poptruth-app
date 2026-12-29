// ── What the composer puts on the face of a card ───────────────────────────────
//
// claim label, receipt (quote, mechanical highlight, mark host), the history face, and the
// scoreboard's per-claim marks. Real bus, real policy engine, fake time.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, VerdictPayload } from '../core/envelope.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { computeLog } from '../log/projection.ts';
import { createOverlayComposer, type ComposerRecordSource } from './composer.ts';
import type { ContextCard, CorrectionCard, ScoreboardWire, ServerMessage, VerdictCard } from './types.ts';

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
      this.#pending.splice(idx, 1)[0]?.fn();
    }
  }
}

function payload(over: Partial<VerdictPayload> = {}): VerdictPayload {
  return {
    claim: 'The permit backlog is now 905 applications',
    verdict: 'TRUE',
    explanation: 'MODEL SENTENCE THAT MUST NOT BE ON THE FACE',
    speaker_roster_id: 'spk_A',
    source_utterance_ids: [],
    sources: [
      { url: 'https://harbor-data.example/permits', publisher: 'Harbor Municipal Data Office', published: '2026-01-12', quote: 'Open applications stood at 905 at year-end 2025.' },
      { url: 'https://blocked-site.example/x', publisher: 'Blocked', quote: 'nothing' },
    ],
    panel: { outcome: 'unanimous', lens_verdicts: { evidence: 'TRUE', sources: 'TRUE', framing: 'TRUE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
    ...over,
  };
}

function rig() {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_FACE', clock, onSubscriberError: () => {} });
  const scheduler = new FakeScheduler();
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
  const record: ComposerRecordSource = { getEvents: (_s, q) => events.filter((e) => !q?.type || e.type === q.type) };
  const warmed: string[] = [];
  const composer = createOverlayComposer(bus, policy, {
    scheduler,
    record,
    marks: {
      hostOf: (u) => (u.includes('blocked-site') ? null : new URL(/^https?:/.test(u) ? u : `https://${u}`).hostname),
      warm: (h) => void warmed.push(h),
    },
  });
  const messages: ServerMessage[] = [];
  composer.onMessage((m) => messages.push(m));
  bus.emit('session.created', {
    title: 't',
    source_type: 'file',
    language: 'en',
    roster: [
      { id: 'spk_A', name: 'Calloway', role: 'participant', bound_diarization_id: 0 },
      { id: 'spk_B', name: 'Brandt', role: 'participant', bound_diarization_id: 1 },
    ],
  });
  return { bus, composer, policy, scheduler, messages, events, warmed };
}

const cardOf = <T>(messages: ServerMessage[]): T => (messages.filter((m) => m.type === 'card').at(-1) as unknown as { card: T }).card;

describe('verdict card face', () => {
  test('carries the claim label (model label tidied, or cut from the claim)', () => {
    const r = rig();
    r.bus.emit('verdict', payload({ claim_label: 'Permit backlog cut in half.' }));
    assert.equal(cardOf<VerdictCard>(r.messages).claim_label, 'Permit backlog cut in half');
    r.bus.emit('verdict', payload({ claim: 'Crime is down in every single district over the last five years under this mayor' }));
    const b = cardOf<VerdictCard>(r.messages);
    assert.ok(b.claim_label && b.claim_label.length <= 48 && b.claim_label.endsWith('…'));
  });

  test('the receipt is the first quoted source, with the shared figure marked and the mark host named', () => {
    const r = rig();
    r.bus.emit('verdict', payload());
    const c = cardOf<VerdictCard>(r.messages);
    assert.equal(c.receipt?.publisher, 'Harbor Municipal Data Office');
    assert.equal(c.receipt?.date, 'Jan 2026');
    assert.equal(c.receipt?.host, 'harbor-data.example');
    assert.equal(c.receipt!.quote!.slice(c.receipt!.highlight!.start, c.receipt!.highlight!.end), '905');
  });

  test('the favicon fetch starts when the card clears, in the background; a blocked host is never named or warmed', () => {
    const r = rig();
    r.bus.emit('verdict', payload());
    assert.deepEqual(r.warmed, ['harbor-data.example']);
    r.bus.emit('verdict', payload({ sources: [{ url: 'https://blocked-site.example/x', publisher: 'Blocked', quote: 'a 905' }] }));
    assert.equal(cardOf<VerdictCard>(r.messages).receipt?.host, null);
    assert.deepEqual(r.warmed, ['harbor-data.example']);
  });

  test('a prior check names its own mark host', () => {
    const r = rig();
    r.bus.emit('verdict', payload({ prior_check: { publisher: 'Lantern Check', rating: 'Mostly true', url: 'https://lantern-check.example/c/1', stale: false } }));
    assert.equal(cardOf<VerdictCard>(r.messages).prior_check_host, 'lantern-check.example');
  });
});

describe('history face', () => {
  test('the number leads, taken from the bubble’s own text', () => {
    const r = rig();
    r.bus.emit('context.bubble', {
      kind: 'record_context',
      subject_roster_id: 'spk_B',
      topic: 'Northshore bus co-op',
      headline: 'Ran the Northshore Bus Co-op, 2014–2020',
      detail: 'During the route consolidation.',
      source: { url: 'https://ledger.example/a', publisher: 'Port Alder Ledger', published: '2018' },
      confidence: 0.9,
      relevance: 0.9,
    });
    const c = cardOf<ContextCard>(r.messages);
    assert.equal(c.face?.big, '2014–2020');
    assert.equal(c.face?.label, 'Northshore bus co-op');
    assert.equal(c.face?.icon, 'bus');
    assert.equal(c.face?.date, '2018');
    assert.equal(c.face?.host, 'ledger.example');
  });
});

describe('correction card face', () => {
  test('carries the original claim label and the receipt that changed the answer', () => {
    const r = rig();
    const v = r.bus.emit('verdict', payload({ claim_label: 'Permit backlog cut in half' }));
    r.bus.emit('verdict.corrected', {
      target_id: v.id,
      from_verdict: 'TRUE',
      to_verdict: 'FALSE',
      explanation: 'x',
      sources: [{ url: 'https://transit-board.example/f', publisher: 'Transit Board', quote: 'rises to $2.25 in January', published: '2023-12' }],
      corrected_by: 'system',
      corrected_at_media_ts: 2,
      original_media_ts: 0,
    });
    const c = cardOf<CorrectionCard>(r.messages);
    assert.equal(c.claim_label, 'Permit backlog cut in half');
    assert.equal(c.receipt?.publisher, 'Transit Board');
    assert.equal(c.receipt?.date, 'Dec 2023');
  });
});

describe('scoreboard marks', () => {
  const board = (r: ReturnType<typeof rig>): ScoreboardWire[] => {
    r.scheduler.advance(1000);
    return (r.messages.filter((m) => m.type === 'scoreboard').at(-1) as { tallies: ScoreboardWire[] }).tallies;
  };

  test('one mark per standing claim, in air order, with the card number; provisional and split are kept apart', () => {
    const r = rig();
    r.bus.emit('verdict', payload({ speaker_roster_id: 'spk_A' }));
    r.bus.emit('verdict', payload({ speaker_roster_id: 'spk_A', verdict: 'FALSE' }));
    r.bus.emit('verdict', payload({
      speaker_roster_id: 'spk_B',
      verdict: 'MISLEADING',
      panel: { outcome: 'split', lens_verdicts: { a: 'TRUE', b: 'FALSE', c: 'MISLEADING' } },
    }));
    const t = board(r);
    const a = t.find((x) => x.roster_id === 'spk_A')!;
    const b = t.find((x) => x.roster_id === 'spk_B')!;
    assert.deepEqual(a.marks, [
      { card_number: 1, state: 'held', verdict: 'TRUE', split: false },
      { card_number: 2, state: 'miss', verdict: 'FALSE', split: false },
    ]);
    assert.deepEqual(b.marks, [{ card_number: 3, state: 'provisional', verdict: 'MISLEADING', split: true }]);
    assert.equal(a.held_up, 1);
    assert.equal(a.did_not_hold_up, 1);
    assert.equal(b.provisional, 1);
    assert.equal(b.held_up! + b.did_not_hold_up!, 0, 'a split is in neither bucket of the denominator');
  });

  test('a producer pull after air is a retraction and takes the mark off; a correction flips the mark and counts', () => {
    const r = rig();
    const v1 = r.bus.emit('verdict', payload({ speaker_roster_id: 'spk_A' }));
    const v2 = r.bus.emit('verdict', payload({ speaker_roster_id: 'spk_A', verdict: 'FALSE' }));
    r.bus.emit('decision', { target_id: v2.id, track: 'verdict', outcome: 'vetoed', confidence: 0.9, thresholds: { air: 0.75, suppress: 0.45 }, auto: false, decided_at_media_ts: 3 });
    r.bus.emit('producer.vetoed', { target_id: v2.id, reason_code: null, note: null, aired_duration_s: 4, vetoed_at_media_ts: 3 });
    r.bus.emit('verdict.corrected', {
      target_id: v1.id,
      from_verdict: 'TRUE',
      to_verdict: 'FALSE',
      explanation: 'x',
      sources: [{ url: 'https://x-site.example/a', publisher: 'X' }],
      corrected_by: 'producer',
      corrected_at_media_ts: 5,
      original_media_ts: 0,
    });
    const a = board(r).find((x) => x.roster_id === 'spk_A')!;
    assert.deepEqual(a.marks, [{ card_number: 1, state: 'miss', verdict: 'FALSE', split: false }]);
    assert.equal(a.retractions, 1);
    assert.equal(a.corrections, 1);
  });

  test('a pull inside the pre-air hold (nothing was shown) is not a retraction', () => {
    const r = rig();
    const v = r.bus.emit('verdict', payload({ speaker_roster_id: 'spk_A' }));
    r.bus.emit('decision', { target_id: v.id, track: 'verdict', outcome: 'vetoed', confidence: 0.9, thresholds: { air: 0.75, suppress: 0.45 }, auto: false, decided_at_media_ts: 3 });
    r.bus.emit('producer.vetoed', { target_id: v.id, reason_code: null, note: null, aired_duration_s: 0, vetoed_at_media_ts: 3 });
    const a = board(r).find((x) => x.roster_id === 'spk_A')!;
    assert.equal(a.retractions, 0);
    assert.deepEqual(a.marks, []);
  });
});

// One tally rule. The overlay scoreboard and the log's per-speaker summary were two
// calculations, and on a session of mostly-split panels they disagreed (the log showed 4 of
// 5 where the scoreboard showed the split ones apart). Both now read a tally through
// record/views.ts tallyHeadline(); this fails if either goes back to its own arithmetic.
describe('the scoreboard and the log summary tell the same story', () => {
  test('on a session where most panels split, every speaker reads the same on both', () => {
    const r = rig();
    const split = (verdict: VerdictPayload['verdict'], speaker: string) =>
      payload({
        speaker_roster_id: speaker,
        verdict,
        panel: { outcome: 'split', lens_verdicts: { a: verdict, b: verdict, c: 'FALSE' } },
        confidence: 0.7,
        confidence_label: 'MEDIUM',
      });
    // spk_A: two settled (one held, one not) and six split, four of them TRUE and two MISLEADING.
    r.bus.emit('verdict', payload({ speaker_roster_id: 'spk_A' }));
    r.bus.emit('verdict', payload({ speaker_roster_id: 'spk_A', verdict: 'FALSE' }));
    for (let i = 0; i < 4; i++) r.bus.emit('verdict', split('TRUE', 'spk_A'));
    for (let i = 0; i < 2; i++) r.bus.emit('verdict', split('MISLEADING', 'spk_A'));
    // spk_B: a single split and nothing settled.
    r.bus.emit('verdict', split('TRUE', 'spk_B'));
    r.scheduler.advance(1000);

    const wire = (r.messages.filter((m) => m.type === 'scoreboard').at(-1) as { tallies: ScoreboardWire[] }).tallies;
    const summary = computeLog('ses_FACE', r.events).summary;

    for (const id of ['spk_A', 'spk_B']) {
      const w = wire.find((t) => t.roster_id === id)!;
      const s = summary.find((x) => x.roster_id === id)!;
      assert.deepEqual(
        { held_up: s.held_up, did_not_hold_up: s.did_not_hold_up, provisional: s.provisional, settled: s.settled },
        {
          held_up: w.held_up,
          did_not_hold_up: w.did_not_hold_up,
          provisional: w.provisional,
          settled: w.held_up! + w.did_not_hold_up!,
        },
        `${id}: log summary and scoreboard disagree`,
      );
    }

    const a = summary.find((x) => x.roster_id === 'spk_A')!;
    assert.deepEqual(
      { held_up: a.held_up, settled: a.settled, provisional: a.provisional, total: a.total },
      { held_up: 1, settled: 2, provisional: 6, total: 8 },
      'one of two settled claims held up; the six splits are shown apart, not as 4 TRUE',
    );
    assert.equal(a.counts.TRUE, 5, 'counts by final verdict are still there for anyone who wants them');
  });
});
