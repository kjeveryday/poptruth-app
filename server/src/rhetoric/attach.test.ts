// ── Assembly tests — the join between trigger, lenses, meter and bus ──────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type {
  Envelope,
  RosterEntry,
  UtterancePayload,
  Verdict,
  VerdictPayload,
} from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import type { LlmCallOptions, LlmClient, StructuredCompleteResult } from '../llm/index.ts';
import { createPolicyEngine } from '../producer/policy-engine.ts';
import { attachRhetoricTrack } from './attach.ts';
import { RHETORIC_CONFIDENCE, type RhetoricDefect } from './types.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeBus(): SessionBus {
  const clock = new ManualMediaClock();
  clock.start();
  return new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
}

/** Alice is diarization voice 1, Bob is 2, Carol is 3 — what `speaker.reassigned` keys on. */
const DIARIZATION: Record<string, number> = { spk_alice: 1, spk_bob: 2, spk_carol: 3, spk_moderator: 9 };

function utterance(text: string, rosterId: string | null, ts: number): UtterancePayload {
  return {
    text,
    speaker: {
      diarization_id: rosterId === null ? 8 : (DIARIZATION[rosterId] ?? 0),
      roster_id: rosterId,
      label: rosterId === null ? 'Unknown' : rosterId.replace('spk_', '').toUpperCase(),
      binding: rosterId === null ? 'unbound' : 'auto',
    },
    media_ts_start: ts,
    media_ts_end: ts + 4,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed: false,
  };
}

function verdict(rosterId: string | null, value: Verdict, sourceIds: string[] = []): VerdictPayload {
  return {
    claim: 'a claim',
    verdict: value,
    explanation: 'because',
    speaker_roster_id: rosterId,
    source_utterance_ids: sourceIds,
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: {} },
    confidence: 0.92,
    confidence_label: 'HIGH',
  };
}

const ROSTER: RosterEntry[] = [
  { id: 'spk_moderator', name: 'Moderator', role: 'moderator', bound_diarization_id: 9 },
  { id: 'spk_alice', name: 'Alice', role: 'participant', bound_diarization_id: 1 },
  { id: 'spk_bob', name: 'Bob', role: 'participant', bound_diarization_id: 2 },
  { id: 'spk_carol', name: 'Carol', role: 'participant', bound_diarization_id: 3 },
];

const TWELVE_WORDS = 'one two three four five six seven eight nine ten eleven twelve';

function collectFindings(bus: SessionBus): Envelope<'rhetoric.finding'>[] {
  const findings: Envelope<'rhetoric.finding'>[] = [];
  bus.on('rhetoric.finding', (e) => findings.push(e));
  return findings;
}

/** Alice states a position, Bob mischaracterises it, and the turn closes. The
 *  detector's response has to cite real event ids, so it is scripted after the
 *  utterances exist and before the turn boundary that triggers the call. */
function playStrawMan(bus: SessionBus, client: FakeLlmClient) {
  const referent = bus.emit(
    'utterance',
    utterance('I would support restrictions above a threshold, but not a ban.', 'spk_alice', 100),
    100,
  );
  bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 105);
  const quoted = bus.emit(
    'utterance',
    utterance('So you want to ban it outright, which is frankly unbelievable to me.', 'spk_bob', 200),
    200,
  );

  client.push(
    // Alice's own turn is evaluated first and finds nothing.
    { type: 'success', data: { findings: [] } },
    { type: 'success', data: { findings: [strawManRaw(referent.id, quoted.id)] } },
    { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: 'none holds' } },
    { type: 'success', data: { spans_support_claim: true, reasoning: 'they differ' } },
  );
  return { quotedTs: 200, referent, quoted };
}

function strawManRaw(referentId: string, quotedId: string) {
  return {
    technique: 'straw_man',
    target_roster_id: 'spk_alice',
    summary: 'Characterised as a total ban — what was said was restrictions above a threshold.',
    quoted_event_id: quotedId,
    quoted_text: 'ban it outright',
    referent_event_id: referentId,
    referent_text: 'restrictions above a threshold',
    self_confidence: 'HIGH',
  };
}

/** A client whose calls can be held open, and which records how many ran at once. */
class GatedClient implements LlmClient {
  readonly calls: LlmCallOptions[] = [];
  inFlight = 0;
  maxInFlight = 0;
  readonly #script: Array<() => unknown>;
  readonly #gates: Array<Promise<void> | undefined>;
  #index = 0;

  constructor(script: Array<() => unknown>, gates: Array<Promise<void> | undefined> = []) {
    this.#script = script;
    this.#gates = gates;
  }

  async structuredComplete<T>(options: LlmCallOptions): Promise<StructuredCompleteResult<T>> {
    const i = this.#index++;
    this.calls.push(options);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await this.#gates[i];
      await new Promise<void>((resolve) => setImmediate(resolve));
      const data = (this.#script[i] ?? (() => ({ findings: [] })))();
      return { data: data as T, usage: { input_tokens: 0, output_tokens: 0 }, model: options.model, stopReason: 'end_turn' };
    } finally {
      this.inFlight--;
    }
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function requestText(call: LlmCallOptions): string {
  const system = (call.system ?? []).map((b) => b.text).join('\n');
  const messages = call.messages
    .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text).join('\n')))
    .join('\n');
  return `${system}\n${messages}`;
}

// ── Span findings ─────────────────────────────────────────────────────────────

describe('attachRhetoricTrack — span findings reach the bus', () => {
  test('a finding that clears the lenses is emitted, anchored at its quoted span', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    const track = attachRhetoricTrack({ bus, llm: client });

    const { quotedTs } = playStrawMan(bus, client);
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 205);

    assert.equal(findings.length, 0, 'nothing is emitted before the lens calls resolve');
    await track.settle();

    assert.equal(findings.length, 1);
    const [event] = findings;
    assert.equal(event!.payload.technique, 'straw_man');
    assert.equal(event!.payload.speaker_roster_id, 'spk_bob');
    assert.equal(event!.payload.confidence, RHETORIC_CONFIDENCE.survives_steelman);
    assert.equal(event!.media_ts, quotedTs, 'anchored where the technique was spoken, not when the lenses finished');
  });

  test('a detector failure is a defect, not a crash, and settle() still resolves', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient([{ type: 'error', error: new Error('boom') }]);
    const defects: RhetoricDefect[] = [];
    const findings = collectFindings(bus);
    const track = attachRhetoricTrack({ bus, llm: client, onDefect: (d) => defects.push(d) });

    bus.emit('utterance', utterance('one two three four five six seven eight nine ten eleven', 'spk_alice', 0), 0);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 5);
    await track.settle();

    assert.equal(findings.length, 0);
    assert.equal(defects.length, 1);
    assert.equal(defects[0]!.kind, 'lens_error');
  });

  test('stop() detaches: later turns make no model call', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const track = attachRhetoricTrack({ bus, llm: client });
    track.stop();

    bus.emit('utterance', utterance('one two three four five six seven eight nine ten eleven', 'spk_alice', 0), 0);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 5);
    await track.settle();

    assert.equal(client.callCount, 0);
  });
});

// ── Item 3: bounded concurrency ───────────────────────────────────────────────

describe('attachRhetoricTrack — evaluations are bounded', () => {
  test('a burst of turns never runs two evaluations at once, and is coalesced into far fewer calls', async () => {
    const bus = makeBus();
    const client = new GatedClient([]);
    const track = attachRhetoricTrack({ bus, llm: client });

    // Diarization flicker: A, B, A, B … each a qualifying "turn" a few seconds long.
    let ts = 100;
    for (let i = 0; i < 12; i++) {
      const who = i % 2 === 0 ? 'spk_alice' : 'spk_bob';
      const next = i % 2 === 0 ? 'spk_bob' : 'spk_alice';
      bus.emit('utterance', utterance(`${TWELVE_WORDS} number ${i}`, who, ts), ts);
      bus.emit('turn.changed', { from_roster_id: who, to_roster_id: next }, ts + 3);
      ts += 4;
    }
    await track.settle();

    assert.equal(client.maxInFlight, 1, 'the old code launched one full-transcript call per qualifying turn, all at once');
    assert.ok(client.calls.length < 12, `${client.calls.length} detector calls for 12 turns`);
    assert.ok(client.calls.length >= 1);
  });

  test('every queued turn is evaluated eventually — a long turn is never silently dropped', async () => {
    const bus = makeBus();
    const client = new GatedClient([]);
    const track = attachRhetoricTrack({ bus, llm: client, maxBatchWords: 40 });

    // Three turns of ~25 words each: over the 40-word batch budget together, so they
    // cannot all ride in one evaluation — but none may be dropped for that.
    const long = (n: number) => `${TWELVE_WORDS} ${TWELVE_WORDS} marker${n}`;
    for (let i = 0; i < 3; i++) {
      const ts = 100 + i * 10;
      bus.emit('utterance', utterance(long(i), i % 2 === 0 ? 'spk_alice' : 'spk_bob', ts), ts);
      bus.emit('turn.changed', { from_roster_id: i % 2 === 0 ? 'spk_alice' : 'spk_bob', to_roster_id: 'spk_carol' }, ts + 3);
    }
    await track.settle();

    const seen = client.calls.map(requestText).join('\n');
    for (let i = 0; i < 3; i++) {
      assert.ok(seen.includes(`marker${i}`), `turn ${i} must reach the detector`);
    }
    assert.ok(client.calls.length >= 2, 'over the batch budget: more than one evaluation');
  });

  test('a single turn longer than the whole batch budget is still evaluated', async () => {
    const bus = makeBus();
    const client = new GatedClient([]);
    const track = attachRhetoricTrack({ bus, llm: client, maxBatchWords: 5 });

    bus.emit('utterance', utterance(`${TWELVE_WORDS} ${TWELVE_WORDS} solo`, 'spk_alice', 10), 10);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 14);
    await track.settle();

    assert.equal(client.calls.length, 1);
    assert.ok(requestText(client.calls[0]!).includes('solo'));
  });

  test('evaluations start at least the minimum interval apart in MEDIA time; a turn that is too soon waits', async () => {
    const bus = makeBus();
    const client = new GatedClient([]);
    const track = attachRhetoricTrack({ bus, llm: client, minEvalIntervalS: 20 });

    bus.emit('utterance', utterance(`${TWELVE_WORDS} first`, 'spk_alice', 100), 100);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 104);
    await new Promise((r) => setTimeout(r, 20)); // let it run and finish
    assert.equal(client.calls.length, 1);

    // 8s of media later: too soon. It queues; finishing the first call changes nothing.
    bus.emit('utterance', utterance(`${TWELVE_WORDS} second`, 'spk_bob', 108), 108);
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 112);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(client.calls.length, 1, 'not yet: only 12s of media since the last start');

    // The conversation moves on; the next utterance carries media time past the interval.
    bus.emit('utterance', utterance('Third thing being said while the queue waits patiently.', 'spk_alice', 130), 130);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(client.calls.length, 2, 'released by the clock moving, not dropped');
    assert.ok(requestText(client.calls[1]!).includes('second'));

    await track.settle();
  });
});

// ── Item 4: the final turn ────────────────────────────────────────────────────

describe('attachRhetoricTrack — shutdown', () => {
  test('stop() evaluates the turn still open, and the finding it produces is emitted before settle() returns', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    const track = attachRhetoricTrack({ bus, llm: client });

    const referent = bus.emit('utterance', utterance('I would support restrictions above a threshold, but not a ban.', 'spk_alice', 100), 100);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 105);
    const quoted = bus.emit('utterance', utterance('So you want to ban it outright, which is frankly unbelievable to me.', 'spk_bob', 200), 200);
    // Bob never yields: the session ends mid-turn. (Alice's turn was evaluated on its way past.)
    client.push(
      { type: 'success', data: { findings: [] } },
      { type: 'success', data: { findings: [strawManRaw(referent.id, quoted.id)] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' } },
      { type: 'success', data: { spans_support_claim: true, reasoning: '' } },
    );

    track.stop();
    await track.settle();

    assert.equal(findings.length, 1, 'the old stop() only detached — the last turn was never evaluated');
    assert.equal(findings[0]!.payload.speaker_roster_id, 'spk_bob');
  });

  test('stop() lifts the interval gate: queued turns drain rather than waiting for an utterance that never comes', async () => {
    const bus = makeBus();
    const client = new GatedClient([]);
    const track = attachRhetoricTrack({ bus, llm: client, minEvalIntervalS: 1000 });

    bus.emit('utterance', utterance(`${TWELVE_WORDS} first`, 'spk_alice', 100), 100);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 104);
    bus.emit('utterance', utterance(`${TWELVE_WORDS} second`, 'spk_bob', 110), 110);
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 114);

    track.stop();
    await track.settle();

    const seen = client.calls.map(requestText).join('\n');
    assert.ok(seen.includes('second'));
    assert.equal(client.maxInFlight, 1);
  });

  test('a finding emitted while settling, with the real policy engine on the bus, reaches a subscriber as a held item', async () => {
    const bus = makeBus();
    const decisions: Envelope<'decision'>[] = [];
    bus.on('decision', (e) => decisions.push(e));
    const policy = createPolicyEngine(bus);
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    const track = attachRhetoricTrack({ bus, llm: client, roster: ROSTER });

    const referent = bus.emit('utterance', utterance('I would support restrictions above a threshold, but not a ban.', 'spk_alice', 100), 100);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 105);
    const quoted = bus.emit('utterance', utterance('So you want to ban it outright, which is frankly unbelievable to me.', 'spk_bob', 200), 200);
    client.push(
      { type: 'success', data: { findings: [] } },
      { type: 'success', data: { findings: [strawManRaw(referent.id, quoted.id)] } },
      { type: 'success', data: { refuted: false, charitable_reading: '', reasoning: '' } },
      { type: 'success', data: { spans_support_claim: true, reasoning: '' } },
    );

    track.stop();
    await track.settle();

    assert.equal(findings.length, 1);
    // Rhetoric findings sit in the pre-air hold; main.ts waits for it before closing the bus.
    assert.equal(policy.heldItems?.().length, 1, 'the finding is inside the hold, which is what shutdown must wait out');
    assert.equal(decisions.length, 0, 'its decision is written only when the hold releases');
  });
});

// ── §4.8: reassignment ────────────────────────────────────────────────────────

describe('attachRhetoricTrack — speaker.reassigned (§4.8)', () => {
  test('reassigning the TARGET retracts the finding by its event id (rule 27)', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    const retracted: string[] = [];
    const defects: RhetoricDefect[] = [];
    const track = attachRhetoricTrack({
      bus,
      llm: client,
      retract: (id) => retracted.push(id),
      onDefect: (d) => defects.push(d),
    });

    playStrawMan(bus, client);
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 205);
    await track.settle();

    bus.emit('speaker.reassigned', { diarization_id: 1, from_roster_id: 'spk_alice', to_roster_id: 'spk_carol' }, 300);

    assert.deepEqual(retracted, [findings[0]!.id]);
    assert.equal(defects.at(-1)!.kind, 'finding_retracted');
  });

  test('reassigning the SPEAKER does not retract (rule 26) — and never rewrites the emitted payload', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    const retracted: string[] = [];
    const track = attachRhetoricTrack({ bus, llm: client, retract: (id) => retracted.push(id) });

    playStrawMan(bus, client);
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 205);
    await track.settle();

    bus.emit('speaker.reassigned', { diarization_id: 2, from_roster_id: 'spk_bob', to_roster_id: 'spk_carol' }, 300);

    assert.deepEqual(retracted, []);
    assert.equal(
      findings[0]!.payload.speaker_roster_id,
      'spk_bob',
      'the bus event is history; the old registry rewrote this payload in place, under the log and every other subscriber',
    );
  });

  test('a swap — A→B then B→A, the binder\'s two events — does not collapse the speakers, and retracts the finding between them', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    const retracted: string[] = [];
    const track = attachRhetoricTrack({ bus, llm: client, retract: (id) => retracted.push(id) });

    playStrawMan(bus, client);
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 205);
    await track.settle();

    bus.emit('speaker.reassigned', { diarization_id: 1, from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' }, 300);
    bus.emit('speaker.reassigned', { diarization_id: 2, from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 300);

    assert.deepEqual(retracted, [findings[0]!.id], 'Bob-about-Alice is now Alice-about-Bob: a different claim, withdrawn once');

    // And the transcript the next evaluation sees has the two voices swapped, not merged.
    client.push({ type: 'success', data: { findings: [] } });
    bus.emit('utterance', utterance(`${TWELVE_WORDS} afterwards`, 'spk_carol', 400), 400);
    bus.emit('turn.changed', { from_roster_id: 'spk_carol', to_roster_id: 'spk_bob' }, 410);
    await track.settle();
    const text = requestText(client.calls.at(-1)!);
    assert.match(text, /\(spk_bob\): I would support restrictions/);
    assert.match(text, /\(spk_alice\): So you want to ban it outright/);
  });

  test('the same swap as ONE event carrying `reassignments` is handled the same way', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    const retracted: string[] = [];
    const track = attachRhetoricTrack({ bus, llm: client, retract: (id) => retracted.push(id) });

    playStrawMan(bus, client);
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 205);
    await track.settle();

    const swap = {
      diarization_id: 1,
      from_roster_id: 'spk_alice',
      to_roster_id: 'spk_bob',
      reassignments: [
        { diarization_id: 1, from_roster_id: 'spk_alice', to_roster_id: 'spk_bob' },
        { diarization_id: 2, from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' },
      ],
    };
    bus.emit('speaker.reassigned', swap, 300);

    assert.deepEqual(retracted, [findings[0]!.id]);
  });

  test('an evaluation in flight when the QUOTED speaker is reassigned emits under the NEW speaker', async () => {
    const bus = makeBus();
    const gate = deferred();
    const findings = collectFindings(bus);
    let referentId = '';
    let quotedId = '';
    const client = new GatedClient(
      [
        () => ({ findings: [strawManRaw(referentId, quotedId)] }),
        () => ({ refuted: false, charitable_reading: '', reasoning: '' }),
        () => ({ spans_support_claim: true, reasoning: '' }),
      ],
      [undefined, gate.promise],
    );
    const track = attachRhetoricTrack({ bus, llm: client });

    referentId = bus.emit('utterance', utterance('I would support restrictions above a threshold, but not a ban.', 'spk_alice', 100), 100).id;
    quotedId = bus.emit('utterance', utterance('So you want to ban it outright, which is frankly unbelievable to me.', 'spk_bob', 200), 200).id;
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 205);
    // (turn.changed above closes a turn that spans both lines: one speaker label, two voices.)

    // The detector has answered and the span gate has passed; the steelman call is open.
    // A correction lands: voice 2 is Carol, not Bob.
    await new Promise((r) => setTimeout(r, 30));
    bus.emit('speaker.reassigned', { diarization_id: 2, from_roster_id: 'spk_bob', to_roster_id: 'spk_carol' }, 206);
    gate.resolve();
    await track.settle();

    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.payload.speaker_roster_id, 'spk_carol', 'the stale turn.speaker_roster_id would have said spk_bob / spk_alice');
  });

  test('an evaluation in flight when the REFERENT speaker is reassigned is dropped, not aired', async () => {
    const bus = makeBus();
    const gate = deferred();
    const findings = collectFindings(bus);
    const defects: RhetoricDefect[] = [];
    let referentId = '';
    let quotedId = '';
    const client = new GatedClient(
      [
        () => ({ findings: [strawManRaw(referentId, quotedId)] }),
        () => ({ refuted: false, charitable_reading: '', reasoning: '' }),
        () => ({ spans_support_claim: true, reasoning: '' }),
      ],
      [undefined, gate.promise],
    );
    const track = attachRhetoricTrack({ bus, llm: client, onDefect: (d) => defects.push(d) });

    referentId = bus.emit('utterance', utterance('I would support restrictions above a threshold, but not a ban.', 'spk_alice', 100), 100).id;
    quotedId = bus.emit('utterance', utterance('So you want to ban it outright, which is frankly unbelievable to me.', 'spk_bob', 200), 200).id;
    bus.emit('turn.changed', { from_roster_id: 'spk_bob', to_roster_id: 'spk_alice' }, 205);

    // Past the span gate, inside the steelman call.
    await new Promise((r) => setTimeout(r, 30));
    bus.emit('speaker.reassigned', { diarization_id: 1, from_roster_id: 'spk_alice', to_roster_id: 'spk_carol' }, 206);
    gate.resolve();
    await track.settle();

    assert.equal(findings.length, 0);
    assert.ok(defects.some((d) => d.kind === 'stale_attribution'));
  });
});

// ── Item 10: the moderator ────────────────────────────────────────────────────

describe('attachRhetoricTrack — participants only', () => {
  test('a moderator\'s turn makes no model call at all', async () => {
    const bus = makeBus();
    const client = new FakeLlmClient();
    const track = attachRhetoricTrack({ bus, llm: client, roster: ROSTER });

    bus.emit('utterance', utterance(`${TWELVE_WORDS} and the question is`, 'spk_moderator', 50), 50);
    bus.emit('turn.changed', { from_roster_id: 'spk_moderator', to_roster_id: 'spk_alice' }, 55);
    await track.settle();

    assert.equal(client.callCount, 0);
  });

  test('a merged batch evaluates the participants\' lines and leaves the moderator\'s out of the highlighted turn', async () => {
    const bus = makeBus();
    const client = new GatedClient([]);
    const track = attachRhetoricTrack({ bus, llm: client, roster: ROSTER });

    bus.emit('utterance', utterance(`${TWELVE_WORDS} modline`, 'spk_moderator', 50), 50);
    bus.emit('turn.changed', { from_roster_id: 'spk_moderator', to_roster_id: 'spk_alice' }, 55);
    bus.emit('utterance', utterance(`${TWELVE_WORDS} alline`, 'spk_alice', 60), 60);
    bus.emit('turn.changed', { from_roster_id: 'spk_alice', to_roster_id: 'spk_moderator' }, 65);
    await track.settle();

    assert.equal(client.calls.length, 1);
    const highlight = client.calls[0]!.messages.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text).join('')))[0]!;
    assert.ok(highlight.includes('alline'));
    assert.equal(highlight.includes('modline'), false, 'but it stays in the transcript above for context');
    assert.ok(requestText(client.calls[0]!).includes('modline'));
  });
});

// ── Items 5: gish gallop counts only what aired, from participants ───────────

describe('attachRhetoricTrack — gish gallop (§4.6)', () => {
  /** 12 claims in 165s: 4.0/min, 8 unsupported. Over both lines with a real margin. */
  function emitGallop(bus: SessionBus, rosterId: string | null, base = 2000): Envelope<'verdict'>[] {
    const out: Envelope<'verdict'>[] = [];
    for (let i = 0; i < 12; i++) out.push(bus.emit('verdict', verdict(rosterId, i < 8 ? 'FALSE' : 'TRUE'), base + i * 15));
    return out;
  }

  test('fires once for aired verdicts, with no model call', () => {
    const bus = makeBus();
    createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const client = new FakeLlmClient();
    const findings = collectFindings(bus);
    attachRhetoricTrack({ bus, llm: client, roster: ROSTER });

    emitGallop(bus, 'spk_alice');

    assert.equal(findings.length, 1, 'suppressed for 300s after firing (rule 21)');
    assert.equal(findings[0]!.payload.technique, 'gish_gallop');
    assert.equal(findings[0]!.payload.speaker_roster_id, 'spk_alice');
    assert.equal(client.callCount, 0);
  });

  test('the finding carries every other participant’s counts for the same window, aired verdicts only', () => {
    const bus = makeBus();
    createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const findings = collectFindings(bus);
    attachRhetoricTrack({ bus, llm: new FakeLlmClient(), roster: ROSTER });

    // Bob: 3 aired in the window (1 unsupported). The moderator and Carol (no claims) around him.
    bus.emit('verdict', verdict('spk_bob', 'FALSE'), 2010);
    bus.emit('verdict', verdict('spk_bob', 'TRUE'), 2020);
    bus.emit('verdict', verdict('spk_bob', 'TRUE'), 2030);
    // Bob also has one that was suppressed: never counted.
    bus.emit('verdict', { ...verdict('spk_bob', 'FALSE'), confidence: 0.2, confidence_label: 'LOW' }, 2040);
    emitGallop(bus, 'spk_alice');

    assert.equal(findings.length, 1);
    const f = findings[0]!.payload;
    assert.equal(f.technique, 'gish_gallop');
    if (f.technique !== 'gish_gallop') return;
    assert.deepEqual(f.others, [
      { speaker_roster_id: 'spk_bob', claims: 3, unsupported: 1 },
      { speaker_roster_id: 'spk_carol', claims: 0, unsupported: 0 },
    ]);
  });

  test('verdicts that never got a decision are not counted — the old code counted every raw verdict event', () => {
    const bus = makeBus();
    const findings = collectFindings(bus);
    attachRhetoricTrack({ bus, llm: new FakeLlmClient(), roster: ROSTER });

    emitGallop(bus, 'spk_alice'); // no policy engine: nothing ever aired

    assert.equal(findings.length, 0);
  });

  test('verdicts the policy engine suppressed are not counted', () => {
    const bus = makeBus();
    createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const findings = collectFindings(bus);
    attachRhetoricTrack({ bus, llm: new FakeLlmClient(), roster: ROSTER });

    for (let i = 0; i < 12; i++) {
      bus.emit('verdict', { ...verdict('spk_alice', i < 8 ? 'FALSE' : 'TRUE'), confidence: 0.2, confidence_label: 'LOW' }, 2000 + i * 15);
    }

    assert.equal(findings.length, 0, 'every one fell under the suppress threshold');
  });

  test('after the operator kills the verdict track, new verdicts stop counting', () => {
    const bus = makeBus();
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const findings = collectFindings(bus);
    attachRhetoricTrack({ bus, llm: new FakeLlmClient(), roster: ROSTER });

    for (let i = 0; i < 2; i++) bus.emit('verdict', verdict('spk_alice', 'FALSE'), 2000 + i * 15);
    policy.killTrack('verdict');
    for (let i = 2; i < 12; i++) bus.emit('verdict', verdict('spk_alice', 'FALSE'), 2000 + i * 15);

    assert.equal(findings.length, 0, 'ten killed verdicts must not complete a gallop that two aired ones started');
  });

  test('a verdict vetoed after it aired is taken back out of the count', () => {
    const bus = makeBus();
    const policy = createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const findings = collectFindings(bus);
    attachRhetoricTrack({ bus, llm: new FakeLlmClient(), roster: ROSTER });

    // Ten aired claims is still under the line (3.33/min at a thin margin)...
    const verdicts: Envelope<'verdict'>[] = [];
    for (let i = 0; i < 10; i++) verdicts.push(bus.emit('verdict', verdict('spk_alice', 'FALSE'), 2000 + i * 15));
    assert.equal(findings.length, 0);
    // ...four are then pulled, and two more airing cannot make up the difference.
    for (let i = 0; i < 4; i++) assert.equal(policy.veto(verdicts[i]!.id), true);
    for (let i = 10; i < 12; i++) bus.emit('verdict', verdict('spk_alice', 'FALSE'), 2000 + i * 15);

    assert.equal(findings.length, 0, 'eight counted claims: 2.67/min. The raw-event count saw twelve and fired.');
  });

  test('the moderator and an unbound voice are never counted', () => {
    const bus = makeBus();
    createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const findings = collectFindings(bus);
    attachRhetoricTrack({ bus, llm: new FakeLlmClient(), roster: ROSTER });

    emitGallop(bus, 'spk_moderator', 2000);
    emitGallop(bus, null, 4000);

    assert.equal(findings.length, 0);
  });

  test('its finding is registered: reassigning its speaker away retracts it', () => {
    const bus = makeBus();
    createPolicyEngine(bus, { hold: { shouldHold: () => false } });
    const findings = collectFindings(bus);
    const retracted: string[] = [];
    attachRhetoricTrack({ bus, llm: new FakeLlmClient(), roster: ROSTER, retract: (id) => retracted.push(id) });

    const verdicts = emitGallop(bus, 'spk_alice');
    // The verdicts' source utterances are Alice's voice; she turns out to be someone else.
    bus.emit('utterance', utterance('Alice speaking here, one more line.', 'spk_alice', 2200), 2200);
    assert.equal(findings.length, 1);
    bus.emit('speaker.reassigned', { diarization_id: 1, from_roster_id: 'spk_alice', to_roster_id: 'spk_carol' }, 2300);

    assert.deepEqual(retracted, [findings[0]!.id], 'the old code never registered gish findings, so they could never be retracted');
    assert.equal(verdicts.length, 12);
  });
});
