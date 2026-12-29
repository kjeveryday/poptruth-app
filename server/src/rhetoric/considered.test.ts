// ── Rhetoric track — every turn it acts on leaves a `rhetoric.considered` ──────
//
// Runs six and seven produced no rhetoric finding and no trace of one: an empty detector
// answer, a candidate the span gate refused, a turn the track never evaluated all looked
// the same from the record, which is to say like nothing at all. These tests run the
// whole track (real bus, real trigger, real span gate, scripted model) and check that each
// path leaves exactly one record saying what set it off and what came of it. Names and text
// are fictional.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RhetoricConsideredPayload, RosterEntry, UtterancePayload } from '../core/envelope.ts';
import { FakeLlmClient, type LlmCallOptions } from '../llm/index.ts';
import { attachRhetoricTrack, describeRhetoricConsidered } from './attach.ts';
import type { RhetoricDefect } from './types.ts';

const ROSTER: RosterEntry[] = [
  { id: 'spk_moderator', name: 'Moderator', role: 'moderator', bound_diarization_id: 9 },
  { id: 'spk_alice', name: 'Alice', role: 'participant', bound_diarization_id: 1 },
  { id: 'spk_bob', name: 'Bob', role: 'participant', bound_diarization_id: 2 },
];

const VOICE: Record<string, number> = { spk_moderator: 9, spk_alice: 1, spk_bob: 2 };
/** A voice the binder never matched to anyone: it speaks as `Unknown`, roster id null. */
const UNBOUND_VOICE = 3;

function utterance(text: string, rosterId: string | null, ts: number): UtterancePayload {
  return {
    text,
    speaker: {
      diarization_id: rosterId === null ? UNBOUND_VOICE : VOICE[rosterId]!,
      roster_id: rosterId,
      label: rosterId === null ? 'Unknown' : rosterId.replace('spk_', '').replace(/^./, (c) => c.toUpperCase()),
      binding: rosterId === null ? 'unbound' : 'auto',
    },
    media_ts_start: ts,
    media_ts_end: ts + 4,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed: false,
  };
}

const LONG = 'we have to look at what this plan actually costs the families in our district every year';

function harness(script: ConstructorParameters<typeof FakeLlmClient>[0] = [], minEvalIntervalS = 0) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: (r) => { throw r.error; } });
  const llm = new FakeLlmClient(script);
  const considered: Envelope<'rhetoric.considered'>[] = [];
  const findings: Envelope<'rhetoric.finding'>[] = [];
  const lines: string[] = [];
  const defects: RhetoricDefect[] = [];
  bus.on('rhetoric.considered', (e) => considered.push(e));
  bus.on('rhetoric.finding', (e) => findings.push(e));
  const track = attachRhetoricTrack({
    bus,
    llm,
    roster: ROSTER,
    minEvalIntervalS,
    onDefect: (d) => defects.push(d),
    log: (l) => lines.push(l),
  });

  let speaker: string | null | undefined;
  /** `rosterId` says `text` at `ts`; a change of speaker closes the previous turn first. */
  function say(rosterId: string | null, text: string, ts: number): Envelope<'utterance'> {
    if (speaker !== undefined && rosterId !== speaker) {
      bus.emit('turn.changed', { from_roster_id: speaker, to_roster_id: rosterId }, ts);
    }
    speaker = rosterId;
    clock.advanceTo(ts);
    return bus.emit('utterance', utterance(text, rosterId, ts), ts);
  }

  /** Closes the open turn and waits for every evaluation. */
  async function close(ts: number): Promise<void> {
    bus.emit('turn.changed', { from_roster_id: speaker ?? null, to_roster_id: 'spk_moderator' }, ts);
    speaker = 'spk_moderator';
    await track.settle();
  }

  const only = (): RhetoricConsideredPayload => {
    assert.equal(considered.length, 1, `exactly one record (got ${considered.length})`);
    return considered[0]!.payload;
  };
  return { bus, llm, considered, findings, lines, defects, track, say, close, only };
}

function strawMan(referentId: string, quotedId: string, overrides: Record<string, unknown> = {}) {
  return {
    technique: 'straw_man',
    target_roster_id: 'spk_bob',
    summary: 'Characterised as a total ban — what was said was limits above a threshold.',
    quoted_event_id: quotedId,
    quoted_text: 'ban it outright',
    referent_event_id: referentId,
    referent_text: 'limits above a threshold',
    self_confidence: 'HIGH',
    ...overrides,
  };
}

/**
 * Bob states a position, then Alice characterises it. Bob's turn is evaluated as Alice
 * starts, and finds nothing; the caller scripts Alice's evaluation, which needs these ids.
 */
function exchange(h: ReturnType<typeof harness>) {
  h.llm.push({ type: 'success', data: { findings: [] } });
  const referent = h.say('spk_bob', 'I would support limits above a threshold, but not a ban of any kind.', 10);
  const quoted = h.say('spk_alice', 'So you want to ban it outright, which families here simply cannot afford.', 30);
  return { referent, quoted };
}

describe('rhetoric.considered — a record for every turn, naming what held it', () => {
  test('a detector that finds nothing is recorded as `none`, with the turn that set it off', async () => {
    const h = harness([{ type: 'success', data: { findings: [] } }]);
    h.say('spk_alice', LONG, 10);
    await h.close(20);

    const p = h.only();
    assert.equal(p.outcome, 'none');
    assert.equal(p.detector_called, true);
    assert.equal(p.candidates, 0);
    assert.deepEqual(p.triggers, ['turn_changed']);
    assert.equal(p.turns, 1);
    assert.equal(p.speaker_roster_id, 'spk_alice');
    assert.equal(p.words, LONG.split(' ').length);
    assert.equal(p.media_ts_start, 10);
    assert.equal(p.media_ts_end, 20);
    assert.equal(h.considered[0]!.media_ts, 20, 'anchored where the evaluated speech ended');
    assert.match(h.lines[0]!, /^\[rhetoric:none\] Alice \(spk_alice\) 10\.0–20\.0s · 17 words · turn_changed — 0 candidates$/);
  });

  test('a moderator turn is skipped before the detector: no call, one record', async () => {
    const h = harness();
    h.say('spk_moderator', 'Thank you both. The next question is about housing costs in the region tonight.', 5);
    await h.close(12);

    const p = h.only();
    assert.equal(p.outcome, 'skipped');
    assert.equal(p.skip_reason, 'no_eligible_speaker');
    assert.equal(p.detector_called, false);
    assert.equal(p.candidates, null);
    assert.equal(h.llm.callCount, 0);
    assert.match(h.lines[0]!, /^\[rhetoric:skipped\] no_eligible_speaker · Moderator \(spk_moderator\)/);
  });

  test('a turn under ten words is skipped by the trigger, and says so', async () => {
    const h = harness();
    h.say('spk_alice', 'That is simply not true.', 5);
    await h.close(8);

    const p = h.only();
    assert.equal(p.outcome, 'skipped');
    assert.equal(p.skip_reason, 'too_short');
    assert.equal(p.words, 5);
    assert.equal(h.llm.callCount, 0);
  });

  test('a mixed turn with too few participant words once the moderator is set aside is `too_short`', async () => {
    const h = harness();
    // One turn as the trigger saw it: the moderator's voice and three of Alice's words.
    h.bus.emit('utterance', utterance('Let us move on to the next question about transit funding please.', 'spk_moderator', 1), 1);
    h.bus.emit('utterance', utterance('Yes, thank you.', 'spk_alice', 6), 6);
    h.bus.emit('turn.changed', { from_roster_id: 'spk_moderator', to_roster_id: 'spk_bob' }, 9);
    await h.track.settle();

    const p = h.only();
    assert.equal(p.skip_reason, 'too_short');
    assert.equal(p.words, 3, 'the words that remained, not the whole turn');
    assert.match(p.detail, /once the moderator's and unbound voices' lines are set aside/);
  });

  test('a span-gate refusal is recorded as `held`, with the failure code', async () => {
    const h = harness();
    const { referent, quoted } = exchange(h);
    h.llm.push({
      type: 'success',
      data: { findings: [strawMan(referent.id, quoted.id, { quoted_text: 'ban it completely' })] },
    });
    await h.close(40);

    const alice = h.considered.find((e) => e.payload.speaker_roster_id === 'spk_alice')!.payload;
    assert.equal(alice.outcome, 'held');
    assert.equal(alice.candidates, 1);
    assert.deepEqual(
      alice.dropped.map((d) => [d.gate, d.reason, d.technique]),
      [['span', 'quoted_not_verbatim', 'straw_man']],
    );
    assert.equal(h.llm.callCount, 2, 'no steelman or receipts call for a refused candidate');
    assert.ok(h.defects.some((d) => d.kind === 'span_verification_failed'), 'the defect is still reported');
    assert.match(h.lines.at(-1)!, /^\[rhetoric:held\] .* — 1 candidate · dropped: span \(quoted_not_verbatim\)$/);
  });

  test('shape, scope and display-language refusals are each recorded', async () => {
    const h = harness();
    const { referent, quoted } = exchange(h);
    h.llm.push({
      type: 'success',
      data: {
        findings: [
          { technique: 'straw_man', summary: 'missing every span field' },
          strawMan(referent.id, quoted.id, { technique: 'ad_hominem' }),
          strawMan(referent.id, quoted.id, { summary: 'Alice straw-manned Bob on the ban.' }),
        ],
      },
    });
    await h.close(40);

    const alice = h.considered.at(-1)!.payload;
    assert.equal(alice.outcome, 'held');
    assert.equal(alice.candidates, 3);
    assert.deepEqual(alice.dropped.map((d) => d.gate).sort(), ['display_language', 'shape', 'technique_out_of_scope']);
  });

  test('a candidate the receipts lens rejects — silent before — is recorded as `receipts_rejected`', async () => {
    const h = harness();
    const { referent, quoted } = exchange(h);
    h.llm.push(
      { type: 'success', data: { findings: [strawMan(referent.id, quoted.id)] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: 'no fair reading' } },
      { type: 'success', data: { spans_support_claim: false, reasoning: 'a fair summary' } },
    );
    await h.close(40);

    const alice = h.considered.at(-1)!.payload;
    assert.equal(alice.outcome, 'held');
    assert.deepEqual(alice.dropped.map((d) => d.gate), ['receipts_rejected']);
    assert.equal(h.findings.length, 0);
  });

  test('a finding that is emitted is recorded as `found`, pointing at the finding', async () => {
    const h = harness();
    const { referent, quoted } = exchange(h);
    h.llm.push(
      { type: 'success', data: { findings: [strawMan(referent.id, quoted.id)] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: 'no fair reading' } },
      { type: 'success', data: { spans_support_claim: true, reasoning: 'they differ' } },
    );
    await h.close(40);

    assert.equal(h.findings.length, 1);
    const alice = h.considered.at(-1)!.payload;
    assert.equal(alice.outcome, 'found');
    assert.deepEqual(alice.finding_refs, [h.findings[0]!.id]);
    assert.deepEqual(alice.dropped, []);
    assert.ok(h.considered.at(-1)!.seq > h.findings[0]!.seq, 'recorded after the finding it points at');
    assert.match(h.lines.at(-1)!, new RegExp(`— 1 candidate · → ${h.findings[0]!.id}$`));
  });

  test('a finding dropped because a speaker was reassigned mid-evaluation is `stale_attribution`', async () => {
    const h = harness();
    const { referent, quoted } = exchange(h);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const steelman = { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' } } as const;
    h.llm.push(
      { type: 'success', data: { findings: [strawMan(referent.id, quoted.id)] } },
      steelman,
      { type: 'success', data: { spans_support_claim: true, reasoning: 'they differ' } },
    );
    // Hold the receipts call (past the span gate) open until the referent's voice is reassigned.
    const inner = h.llm.structuredComplete.bind(h.llm);
    let calls = 0;
    h.llm.structuredComplete = async <T,>(options: LlmCallOptions) => {
      const result = inner<T>(options);
      if (++calls === 3) await held;
      return result;
    };
    h.bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_moderator' }, 40);
    await new Promise((r) => setTimeout(r, 10));
    h.bus.emit('speaker.reassigned', { diarization_id: VOICE.spk_bob!, from_roster_id: 'spk_bob', to_roster_id: 'spk_moderator' }, 41);
    release();
    await h.track.settle();

    const alice = h.considered.at(-1)!.payload;
    assert.equal(h.findings.length, 0);
    assert.equal(alice.outcome, 'held');
    assert.deepEqual(alice.dropped.map((d) => d.gate), ['stale_attribution']);
  });

  test('a detector call that throws is recorded as `failed`, and the defect is still reported', async () => {
    const h = harness([{ type: 'error', error: new Error('overloaded') }]);
    h.say('spk_alice', LONG, 10);
    await h.close(20);

    const p = h.only();
    assert.equal(p.outcome, 'failed');
    assert.equal(p.detector_called, true);
    assert.equal(p.candidates, null);
    assert.match(p.detail, /overloaded/);
    assert.ok(h.defects.some((d) => d.kind === 'lens_error'));
    assert.match(h.lines[0]!, /^\[rhetoric:failed\] /);
  });

  test('a detector answer with no findings array is `failed`, not `none`', async () => {
    const h = harness([{ type: 'success', data: { refuted: true } }]);
    h.say('spk_alice', LONG, 10);
    await h.close(20);

    const p = h.only();
    assert.equal(p.outcome, 'failed');
    assert.equal(p.candidates, null);
    assert.match(p.detail, /no findings array/);
  });

  test('turns queued behind the interval are evaluated together, and the record says how many', async () => {
    const h = harness([], 20);
    h.llm.push({ type: 'success', data: { findings: [] } }, { type: 'success', data: { findings: [] } });
    h.say('spk_alice', LONG, 10);
    h.say('spk_bob', LONG, 15); // closes Alice's turn at 15: evaluation starts
    h.say('spk_alice', LONG, 20); // closes Bob's: too soon, queued
    h.say('spk_bob', LONG, 25); // closes Alice's second: queued
    await new Promise((r) => setImmediate(r));
    h.say('spk_bob', LONG, 40); // carries media time past the interval
    await h.track.settle();

    const evaluated = h.considered.filter((e) => e.payload.detector_called);
    assert.equal(evaluated.length, 2);
    assert.equal(evaluated[0]!.payload.turns, 1);
    assert.equal(evaluated[1]!.payload.turns, 2);
    assert.equal(evaluated[1]!.payload.speaker_label, 'multiple speakers');
    assert.match(h.lines.at(-1)!, /\(2 turns\)/);
  });
});

// ── Run seven, reworded ───────────────────────────────────────────────────────
//
// The seventh real run: one participant's voice was never bound to the roster, so every
// one of his turns arrived as `Unknown`, and the track — correctly, it cannot attribute a
// technique to nobody — never evaluated them. The other participant's turns were evaluated
// and the detector answered with nothing. The record kept neither fact. The run's shape:
// moderator question, unbound answer, bound answer, repeated.

describe('rhetoric.considered — the run-seven shape', () => {
  test('every closed turn leaves one record: the unbound voice skipped, the bound one evaluated', async () => {
    const h = harness([], 20);
    h.llm.push({ type: 'success', data: { findings: [] } }, { type: 'success', data: { findings: [] } });

    let ts = 0;
    for (let round = 0; round < 2; round++) {
      h.say('spk_moderator', 'What is the one thing your party is getting wrong right now on manufacturing?', (ts += 5));
      h.say(null, `${LONG}, and my opponent voted for the trade deal that cost us those plants`, (ts += 10));
      h.say(null, LONG, (ts += 30));
      h.say('spk_alice', `${LONG}, and I have the endorsements and the record to show for it`, (ts += 30));
      ts += 30;
    }
    h.track.stop();
    await h.track.settle();

    const rows = h.considered.map((e) => [e.payload.speaker_roster_id, e.payload.outcome, e.payload.skip_reason]);
    assert.deepEqual(rows, [
      ['spk_moderator', 'skipped', 'no_eligible_speaker'],
      [null, 'skipped', 'no_eligible_speaker'],
      ['spk_alice', 'none', null],
      ['spk_moderator', 'skipped', 'no_eligible_speaker'],
      [null, 'skipped', 'no_eligible_speaker'],
      ['spk_alice', 'none', null],
    ]);
    assert.equal(h.llm.callCount, 2, 'the detector ran once per bound participant turn, and only then');
    assert.equal(h.lines.length, h.considered.length, 'one console line per record');
    assert.ok(h.lines.some((l) => l.startsWith('[rhetoric:skipped] no_eligible_speaker · Unknown (unbound)')));
  });

  test('describeRhetoricConsidered names the skip reason first, like [context:held]', () => {
    const line = describeRhetoricConsidered({
      triggers: ['turn_changed'],
      turns: 1,
      speaker_roster_id: null,
      speaker_label: 'Unknown',
      media_ts_start: 197.8,
      media_ts_end: 313.6,
      words: 390,
      outcome: 'skipped',
      skip_reason: 'no_eligible_speaker',
      detector_called: false,
      candidates: null,
      dropped: [],
      finding_refs: [],
      detail: 'every line is from the moderator or a voice not bound to a participant',
    });
    assert.equal(
      line,
      '[rhetoric:skipped] no_eligible_speaker · Unknown (unbound) 197.8–313.6s · 390 words · turn_changed — ' +
        'every line is from the moderator or a voice not bound to a participant',
    );
  });
});
