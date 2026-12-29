// ── Live event feed — end-to-end acceptance ───────────────────────────────────
//
// Drives the real ASR fixture provider through the real binder, the real
// confidence gate, and the real bus. Nothing here is a stub except the clock and
// the scheduler, so a pass means the parts actually fit together.
//
// Each test names the acceptance criterion from prds/live-event-feed.md §8 that it
// discharges. Criteria requiring live RTMP (3, 4, 5) or a tuning measurement (8)
// cannot be satisfied here — see the note at the bottom of this file.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry } from '../core/envelope.ts';
import { rerunSessionId } from '../core/ids.ts';
import { FixtureAsrProvider, ManualScheduler } from './asr/index.ts';
import { createConfidenceGate } from './confidence/index.ts';
import { RosterSpeakerBinder } from './speakers/index.ts';
import { TranscriptionPipeline, type SuppressionLog } from './pipeline.ts';
import type { AsrUtterance } from './types.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/asr');

function roster(...entries: Array<[string, 'participant' | 'moderator']>): RosterEntry[] {
  return entries.map(([name, role], i) => ({
    id: `spk_TEST${i}`,
    name,
    role,
    bound_diarization_id: null,
  }));
}

interface Harness {
  bus: SessionBus;
  pipeline: TranscriptionPipeline;
  binder: RosterSpeakerBinder;
  events: Envelope[];
  suppressions: SuppressionLog[];
  run(fixture: string, opts?: { background?: boolean }): Promise<void>;
}

function harness(rosterEntries: RosterEntry[], sessionId = 'ses_E2E'): Harness {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId, clock, onSubscriberError: () => {} });
  const binder = new RosterSpeakerBinder();
  binder.setRoster(rosterEntries);
  binder.freeze(); // the session is running; the roster is pre-event only (PRD 3.5)
  const gate = createConfidenceGate({ onAlignmentFallback: () => {} });

  const events: Envelope[] = [];
  const suppressions: SuppressionLog[] = [];
  bus.onAll((e) => events.push(e));

  const pipeline = new TranscriptionPipeline({
    bus,
    binder,
    gate,
    onSuppression: (log) => suppressions.push(log),
    onWarning: () => {},
  });

  return {
    bus,
    pipeline,
    binder,
    events,
    suppressions,
    async run(fixture, opts = {}) {
      const scheduler = new ManualScheduler();
      const provider = new FixtureAsrProvider({
        fixturePath: join(FIXTURES, fixture),
        scheduler,
      });
      const seen: AsrUtterance[] = [];
      await provider.open(
        { language: 'en', sessionId, background: opts.background ?? false },
        {
          utterance: (u) => {
            seen.push(u);
            clock.advanceTo(u.media_ts_end);
            pipeline.handleUtterance(u);
          },
          interim: (i) => pipeline.handleInterim(i),
          degraded: (detail, retry) =>
            bus.emit('source.degraded', { component: 'asr', detail, retry_count: retry }),
          restored: (downtime) =>
            bus.emit('source.restored', { component: 'asr', downtime_s: downtime }),
          exhausted: () => {},
          error: () => {},
        },
      );
      // Virtual time well past the end of every fixture.
      scheduler.advance(600_000);
      await provider.close();
      assert.ok(seen.length > 0, 'fixture produced no utterances');
    },
  };
}

// ── Acceptance 1 · a recorded file emits a gapless seq sequence ──────────────

test('acceptance 1: a recorded debate processes end to end with gapless seq', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('debate-two-speaker.json');

  const utterances = h.events.filter((e) => e.type === 'utterance');
  assert.equal(utterances.length, 30);

  const seqs = h.events.map((e) => e.seq);
  assert.deepEqual(
    seqs,
    seqs.map((_, i) => i + 1),
    'a gap in seq is a defect, not a warning',
  );
});

// ── Acceptance 2 · media_ts matches audible position ────────────────────────

test('acceptance 2: media_ts on the first and last utterance matches the source within 1s', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('debate-two-speaker.json');

  const utterances = h.events.filter(
    (e): e is Envelope<'utterance'> => e.type === 'utterance',
  );
  const first = utterances[0]!;
  const last = utterances.at(-1)!;

  assert.ok(Math.abs(first.media_ts - 0.4) < 1, `first at ${first.media_ts}`);
  assert.ok(Math.abs(last.payload.media_ts_end - 171.88) < 1, `last at ${last.payload.media_ts_end}`);

  // The envelope anchors to the start of the utterance, from ASR word timings.
  for (const u of utterances) {
    assert.equal(u.media_ts, u.payload.media_ts_start);
    assert.ok(u.payload.media_ts_end >= u.payload.media_ts_start);
  }
});

test('utterances arrive in non-decreasing media_ts order', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('debate-two-speaker.json');

  const ts = h.events
    .filter((e) => e.type === 'utterance')
    .map((e) => e.media_ts);
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
});

// ── Acceptance 6 · auto-binding and operator reassignment ───────────────────

test('acceptance 6: speakers auto-bind in roster order', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('debate-two-speaker.json');

  const bound = h.events.filter(
    (e): e is Envelope<'speaker.bound'> => e.type === 'speaker.bound',
  );
  assert.equal(bound.length, 2, 'two voices, two bindings, each on first appearance');
  assert.equal(bound[0]?.payload.roster_id, 'spk_TEST0');
  assert.equal(bound[1]?.payload.roster_id, 'spk_TEST1');
  assert.ok(bound.every((b) => b.payload.method === 'auto'));

  const labels = new Set(
    h.events
      .filter((e): e is Envelope<'utterance'> => e.type === 'utterance')
      .map((e) => e.payload.speaker.label),
  );
  assert.deepEqual([...labels].sort(), ['Harris', 'Vance']);
});

test('acceptance 6: an operator reassignment reports every past utterance it affects', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('debate-two-speaker.json');

  const utterances = h.events.filter(
    (e): e is Envelope<'utterance'> => e.type === 'utterance',
  );
  const fromSpeakerA = utterances.filter((e) => e.payload.speaker.roster_id === 'spk_TEST0');
  const fromSpeakerB = utterances.filter((e) => e.payload.speaker.roster_id === 'spk_TEST1');
  assert.ok(fromSpeakerA.length > 0 && fromSpeakerB.length > 0);

  // §5: reassigning to an already-bound entry swaps the two bindings and emits two
  // speaker.reassigned events. A swap re-attributes BOTH sides, so the retroactive
  // update covers every utterance from either diarization id — not just the one named.
  const affected = h.pipeline.reassignSpeaker(0, 'spk_TEST1');

  const reassigned = h.events.filter((e) => e.type === 'speaker.reassigned');
  assert.equal(reassigned.length, 2, 'a swap emits two speaker.reassigned events');
  assert.equal(
    affected.length,
    fromSpeakerA.length + fromSpeakerB.length,
    'both sides of a swap are reported for retroactive update',
  );
  assert.equal(new Set(affected).size, affected.length, 'no event is reported twice');
});

test('a reassignment applies to subsequent utterances too, with operator provenance', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('debate-two-speaker.json');
  h.pipeline.reassignSpeaker(0, null);

  const next = h.pipeline.handleUtterance({
    text: 'one more point on the record',
    words: [
      { word: 'one', start: 200, end: 200.4, confidence: 0.97, diarization_id: 0 },
      { word: 'more', start: 200.4, end: 200.8, confidence: 0.96, diarization_id: 0 },
      { word: 'point', start: 200.8, end: 201.2, confidence: 0.97, diarization_id: 0 },
      { word: 'on', start: 201.2, end: 201.4, confidence: 0.98, diarization_id: 0 },
      { word: 'the', start: 201.4, end: 201.6, confidence: 0.98, diarization_id: 0 },
      { word: 'record', start: 201.6, end: 202.1, confidence: 0.96, diarization_id: 0 },
    ],
    media_ts_start: 200,
    media_ts_end: 202.1,
    confidence: 0.97,
    diarization_id: 0,
  });

  assert.equal(next?.payload.speaker.roster_id, null);
  assert.equal(next?.payload.speaker.binding, 'operator', 'operator provenance is never downgraded');
});

// ── Acceptance 7 · the confidence gate ──────────────────────────────────────

test('acceptance 7: a garbled number is suppressed with the numeral in low_confidence_spans', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('garbled-number.json');

  const utterances = h.events.filter(
    (e): e is Envelope<'utterance'> => e.type === 'utterance',
  );
  const garbled = utterances[0]!;

  assert.equal(garbled.payload.suppressed, true);
  assert.ok(garbled.payload.low_confidence_spans.length > 0);

  const flagged = garbled.payload.low_confidence_spans.map((s) =>
    garbled.payload.text.slice(s.start, s.end),
  );
  assert.ok(
    flagged.some((t) => t.includes('4.1')),
    `expected the numeral in a low-confidence span, got ${JSON.stringify(flagged)}`,
  );

  // Rule 23: this one is suppressed by the numeral rule, not the mean — the mean
  // clears 0.7. That keeps the two suppression paths independently testable.
  assert.ok(garbled.payload.asr_confidence > 0.7);
  assert.ok(h.suppressions.some((s) => s.event_id === garbled.id));
});

test('rule 24: a suppressed utterance is still emitted, and a clean one is untouched', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('garbled-number.json');

  const utterances = h.events.filter(
    (e): e is Envelope<'utterance'> => e.type === 'utterance',
  );
  assert.equal(utterances.length, 2, 'suppression never drops an utterance');
  assert.equal(utterances[1]?.payload.suppressed, false);
  assert.deepEqual(utterances[1]?.payload.low_confidence_spans, []);
});

test('rule 25: every suppression is logged with its reason and triggering values', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('garbled-number.json');

  assert.equal(h.suppressions.length, 1);
  const log = h.suppressions[0]!;
  assert.ok(log.reasons.length > 0);
  assert.ok(log.reasons.some((r) => r.kind === 'numeral_in_low_span'));
  assert.equal(typeof log.mean_confidence, 'number');
});

// ── Acceptance 9 · off-roster voices ────────────────────────────────────────

test('acceptance 9: a moderator not on the roster is labeled and still flows downstream', async () => {
  // Four voices, two roster entries — the extras go off-roster (rule 16).
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('panel-four-speaker.json');

  const utterances = h.events.filter(
    (e): e is Envelope<'utterance'> => e.type === 'utterance',
  );
  const offRoster = utterances.filter((u) => u.payload.speaker.roster_id === null);

  assert.ok(offRoster.length > 0, 'more voices than roster entries must produce off-roster ones');
  assert.ok(
    offRoster.every((u) => ['Moderator', 'Unknown'].includes(u.payload.speaker.label)),
    'off-roster voices are labeled Moderator or Unknown',
  );
  assert.ok(
    offRoster.every((u) => u.payload.speaker.binding === 'unbound'),
    'off-roster is a labeling outcome, not a binding',
  );
  assert.ok(
    offRoster.every((u) => u.payload.text.length > 0),
    'their utterances flow downstream normally — moderators make checkable claims',
  );
  assert.equal(h.binder.roster.filter((r) => r.bound_diarization_id !== null).length, 2);
});

test('an empty roster is allowed — every voice is Unknown', async () => {
  const h = harness([]);
  await h.run('debate-two-speaker.json');

  const utterances = h.events.filter(
    (e): e is Envelope<'utterance'> => e.type === 'utterance',
  );
  assert.ok(utterances.length > 0);
  assert.ok(utterances.every((u) => u.payload.speaker.label === 'Unknown'));
  assert.equal(h.events.filter((e) => e.type === 'speaker.bound').length, 0);
});

// ── Turn boundaries ─────────────────────────────────────────────────────────

test('rules 19-20: turn.changed fires on speaker change only, immediately before the utterance', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  await h.run('debate-two-speaker.json');

  const turns = h.events.filter((e) => e.type === 'turn.changed');
  assert.ok(turns.length > 0);

  // Every turn.changed is immediately followed by an utterance.
  for (const turn of turns) {
    const next = h.events.find((e) => e.seq === turn.seq + 1);
    assert.equal(next?.type, 'utterance', `seq ${turn.seq + 1} should be the new speaker's first`);
  }

  // No two consecutive utterances from the same speaker have a turn between them.
  const stream = h.events.filter((e) => e.type === 'utterance' || e.type === 'turn.changed');
  let previousLabel: string | null = null;
  let sawTurn = false;
  for (const e of stream) {
    if (e.type === 'turn.changed') {
      sawTurn = true;
      continue;
    }
    const label = (e as Envelope<'utterance'>).payload.speaker.label;
    if (previousLabel !== null && label === previousLabel) {
      assert.equal(sawTurn, false, 'a repeat speaker must not produce a turn change');
    }
    previousLabel = label;
    sawTurn = false;
  }
});

// ── Interim channel ─────────────────────────────────────────────────────────

test('interim results reach the ticker and never the durable bus', async () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  const ticker: string[] = [];
  h.bus.onInterim((t) => ticker.push(t.text));

  h.pipeline.handleInterim({ text: 'inflation peaked at nine', diarization_id: 0 });
  h.pipeline.handleInterim({ text: 'inflation peaked at nine point one', diarization_id: 0 });

  assert.equal(ticker.length, 2);
  assert.equal(h.events.length, 0, 'analysis tracks must never see unstable text');
  assert.equal(h.bus.seq, 0);
});

test('a swap refreshes the ticker label of BOTH voices, not just the one the operator named', () => {
  const h = harness(roster(['Harris', 'participant'], ['Vance', 'participant']));
  const say = (diarizationId: number, text: string, t: number) =>
    h.pipeline.handleUtterance({
      text,
      words: [{ word: text, start: t, end: t + 0.5, confidence: 0.98, diarization_id: diarizationId }],
      media_ts_start: t,
      media_ts_end: t + 0.5,
      confidence: 0.98,
      diarization_id: diarizationId,
    });
  say(0, 'first', 1);
  say(1, 'second', 3);
  const ticker: string[] = [];
  h.bus.onInterim((t) => ticker.push(t.speaker_label));
  const interim = () => {
    ticker.length = 0;
    h.pipeline.handleInterim({ text: 'partial', diarization_id: 0 });
    h.pipeline.handleInterim({ text: 'partial', diarization_id: 1 });
    return [...ticker];
  };
  // Both names are first-voice-heard guesses, and a guessed name never reaches the ticker.
  assert.deepEqual(interim(), ['', '']);

  // Naming voice 0 as Vance's entry swaps the pair (binder: occupied entry => swap). The
  // operator vouches for both voices of a swap, so both names now show.
  h.pipeline.reassignSpeaker(0, 'spk_TEST1');

  assert.deepEqual(interim(), ['Vance', 'Harris'], 'the displaced voice is relabelled at once, before it speaks again');
});

test('unbinding a voice relabels another off-roster voice that the moderator rule now names', () => {
  const h = harness(roster(['Moderator', 'moderator'], ['Harris', 'participant']));
  const say = (diarizationId: number, t: number) =>
    h.pipeline.handleUtterance({
      text: 'x',
      words: [{ word: 'x', start: t, end: t + 0.5, confidence: 0.98, diarization_id: diarizationId }],
      media_ts_start: t,
      media_ts_end: t + 0.5,
      confidence: 0.98,
      diarization_id: diarizationId,
    });
  say(0, 1); // Moderator
  say(1, 2); // Harris
  say(2, 3); // roster exhausted: off-roster, "Unknown"
  const labels: string[] = [];
  h.bus.onInterim((t) => labels.push(t.speaker_label));
  h.pipeline.handleInterim({ text: 'p', diarization_id: 2 });
  assert.equal(h.pipeline.peekLabel(2), 'Unknown');

  h.pipeline.reassignSpeaker(0, null); // frees the moderator entry (binder rule 18)
  h.pipeline.handleInterim({ text: 'p', diarization_id: 2 });
  assert.equal(h.pipeline.peekLabel(2), 'Moderator', 'the operator display follows the rule');
  // A voice bound to nobody has no name to show on air, whatever the label rule calls it.
  assert.deepEqual(labels, ['', '']);
});

// ── Post-stop behavior ──────────────────────────────────────────────────────

test('§5: an utterance arriving after stop is dropped', async () => {
  const h = harness(roster(['Harris', 'participant']));
  h.pipeline.stop();

  const result = h.pipeline.handleUtterance({
    text: 'too late',
    words: [{ word: 'too', start: 1, end: 1.2, confidence: 0.99, diarization_id: 0 }],
    media_ts_start: 1,
    media_ts_end: 1.2,
    confidence: 0.99,
    diarization_id: 0,
  });

  assert.equal(result, null);
  assert.equal(h.events.length, 0);
});

test('§5: an empty transcript is dropped and emits nothing', () => {
  const h = harness(roster(['Harris', 'participant']));
  const result = h.pipeline.handleUtterance({
    text: '   ',
    words: [],
    media_ts_start: 1,
    media_ts_end: 1,
    confidence: 0,
    diarization_id: 0,
  });

  assert.equal(result, null);
  assert.equal(h.events.length, 0);
});

// ── Acceptance 13 · re-run determinism and isolation ────────────────────────

test('acceptance 13: a re-run produces an identical transcript on an isolated bus', async () => {
  const live = harness(roster(['Harris', 'participant'], ['Vance', 'participant']), 'ses_ORIG');
  await live.run('debate-two-speaker.json');

  const rerun = harness(
    roster(['Harris', 'participant'], ['Vance', 'participant']),
    rerunSessionId('ses_ORIG', 1),
  );
  // Rule 11: a re-run may process faster than real time.
  await rerun.run('debate-two-speaker.json', { background: true });

  const strip = (h: Harness) =>
    h.events
      .filter((e): e is Envelope<'utterance'> => e.type === 'utterance')
      .map((e) => ({
        seq: e.seq,
        text: e.payload.text,
        start: e.payload.media_ts_start,
        end: e.payload.media_ts_end,
        label: e.payload.speaker.label,
        suppressed: e.payload.suppressed,
        spans: e.payload.low_confidence_spans,
      }));

  assert.deepEqual(strip(rerun), strip(live), 'a re-run must reproduce the original transcript');
  assert.ok(rerun.bus.isRerun);
  assert.ok(!live.bus.isRerun);
});

// ── Not covered here ────────────────────────────────────────────────────────
//
// Acceptance 3, 4 and 5 need a live RTMP publisher and therefore ffmpeg, which is
// not installed in this environment. The reconnect state machine behind them is
// covered by feed/ingest/rtmp-source.test.ts through FakeRtmpSource, but the real
// ffmpeg listener path has no test coverage at all.
//
// Acceptance 8 is a measurement, not a behavior: the 0.6 / 0.7 gate thresholds are
// initial values chosen without data and must be tuned against a labelled fixture
// set. feed/confidence/TUNING.md states the procedure and sweepGateThresholds()
// implements the mechanical half. No tuning has been performed.
//
// Acceptance 10, 11, 12 and 14 belong to prefill, session lifecycle and retention,
// and are covered in those components' own test files.
