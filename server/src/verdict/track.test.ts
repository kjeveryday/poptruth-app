// ── Verdict track — pipeline integration ──────────────────────────────────────
//
// The whole §5.2 pipeline against the real window assembler, real pronoun
// resolution, real dedup index and real bus, with the two model-calling stages
// faked. Proves the pieces fit, and proves the two properties the PRD cares most
// about: nothing airs before its panel completes, and no dedup state lives here.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope } from '../core/envelope.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import { VerdictTrack, withReceipts, type DuplicateChecker } from './track.ts';
import type {
  CandidateClaim,
  ClaimWindow,
  FastPass,
  PanelResult,
  Retriever,
  VerificationPanel,
} from './types.ts';

const HARRIS = 'spk_HARRIS';
const VANCE = 'spk_VANCE';

// ── Doubles for the two model-calling stages ────────────────────────────────

class ScriptedFastPass implements FastPass {
  calls = 0;
  readonly byWindow: CandidateClaim[][];
  constructor(byWindow: CandidateClaim[][]) {
    this.byWindow = byWindow;
  }
  async extract(_window: ClaimWindow): Promise<CandidateClaim[]> {
    return this.byWindow[this.calls++] ?? [];
  }
}

class ScriptedPanel implements VerificationPanel {
  calls: string[] = [];
  /** Set by a test to observe whether anything aired mid-panel. */
  onEnter?: () => void;
  readonly byClaim: Map<string, PanelResult>;
  constructor(byClaim: Map<string, PanelResult>) {
    this.byClaim = byClaim;
  }
  async run(claim: CandidateClaim): Promise<PanelResult> {
    this.calls.push(claim.claim);
    this.onEnter?.();
    await new Promise((r) => setTimeout(r, 0));
    return (
      this.byClaim.get(claim.claim) ?? {
        outcome: 'unanimous',
        verdict: 'TRUE',
        explanation: 'default',
        lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' },
        confidence: 0.92,
        confidence_label: 'HIGH',
        dropped: false,
        receipts: [{ source_index: 0, quote: QUOTE }],
      }
    );
  }
}

const SNIPPET = 'The Consumer Price Index rose 9.1 percent over the 12 months ending June 2022.';
const QUOTE = 'rose 9.1 percent over the 12 months';

const emptyRetriever: Retriever = {
  name: 'empty',
  async retrieve() {
    return { sources: [], empty: true };
  },
};

function sourcedRetriever(): Retriever {
  return {
    name: 'sourced',
    async retrieve() {
      return {
        sources: [
          { url: 'https://bls.gov/cpi', title: 'CPI', publisher: 'bls.gov', snippet: SNIPPET },
        ],
        empty: false,
      };
    },
  };
}

function claim(text: string, roster: string | null, ts: number): CandidateClaim {
  return {
    claim: text,
    provisional_verdict: 'TRUE',
    source_utterance_ids: [`evt_SRC_${ts}`],
    speaker_roster_id: roster,
    media_ts: ts,
  };
}

interface Rig {
  bus: SessionBus;
  clock: ManualMediaClock;
  track: VerdictTrack;
  events: Envelope[];
  dedup: DuplicateChecker & { close(): void };
  panel: ScriptedPanel;
  fastPass: ScriptedFastPass;
  say(text: string, roster: string, label: string, ts: number, suppressed?: boolean): void;
}

function rig(opts: {
  windows?: CandidateClaim[][];
  panels?: Map<string, PanelResult>;
  retriever?: Retriever;
}): Rig {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_VT', clock, onSubscriberError: () => {} });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));

  const store = new DedupIndexStore(':memory:');
  const dedup: DuplicateChecker & { close(): void } = {
    checkDuplicate: (s, c, t) => store.check(s, c, t),
    record: (s, id, c, t) => store.record(s, id, c, t),
    close: () => store.close(),
  };

  const fastPass = new ScriptedFastPass(opts.windows ?? []);
  const panel = new ScriptedPanel(opts.panels ?? new Map());

  const track = new VerdictTrack({
    bus,
    fastPass,
    retriever: opts.retriever ?? sourcedRetriever(),
    panel,
    dedup,
  });
  track.start();

  return {
    bus,
    clock,
    track,
    events,
    dedup,
    panel,
    fastPass,
    say(text, roster, label, ts, suppressed = false) {
      clock.advanceTo(ts);
      bus.emit(
        'utterance',
        {
          text,
          speaker: { diarization_id: roster === HARRIS ? 0 : 1, roster_id: roster, label, binding: 'auto' },
          media_ts_start: ts,
          media_ts_end: ts + 3,
          asr_confidence: 0.95,
          low_confidence_spans: [],
          suppressed,
        },
        ts,
      );
    },
  };
}

/**
 * Four utterances from ONE speaker trigger exactly one window via the every-fourth
 * rule. Deliberately not alternating speakers: the assembler also flushes on speaker
 * change with two or more buffered (§4.2 rule 4), so an alternating sequence produces
 * three windows, not one. That is correct behavior, and it makes alternating speech a
 * poor fixture for isolating the every-fourth path.
 */
function fourUtterances(r: Rig, base = 10): void {
  r.say('Inflation peaked at 9.1 percent in 2022.', HARRIS, 'Harris', base);
  r.say('The BLS published that figure in June of that year.', HARRIS, 'Harris', base + 5);
  r.say('It has come down substantially since then.', HARRIS, 'Harris', base + 10);
  r.say('We should look at the underlying series.', HARRIS, 'Harris', base + 15);
}

// ── Two passes, one airing ──────────────────────────────────────────────────

test('only the panel result airs — the fast pass never reaches the bus', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const r = rig({ windows: [[c]] });

  // §5.1: the fast pass assigns a provisional verdict. If it ever aired, we would
  // see a verdict event while the panel is still running.
  let airedDuringPanel = 0;
  r.panel.onEnter = () => {
    airedDuringPanel = r.events.filter((e) => e.type === 'verdict').length;
  };

  fourUtterances(r);
  await r.track.settle();

  assert.equal(airedDuringPanel, 0, 'no pending cards — nothing airs before its panel completes');
  assert.equal(r.events.filter((e) => e.type === 'verdict').length, 1);
  r.dedup.close();
});

test('a dropped panel result emits no verdict at all', async () => {
  const c = claim('unknowable assertion', HARRIS, 12);
  const panels = new Map<string, PanelResult>([
    [
      c.claim,
      {
        outcome: 'split',
        verdict: 'UNVERIFIABLE',
        explanation: '',
        lens_verdicts: {},
        confidence: 0,
        confidence_label: 'LOW',
        dropped: true,
        drop_reason: 'unverifiable',
      },
    ],
  ]);
  const r = rig({ windows: [[c]], panels });

  fourUtterances(r);
  await r.track.settle();

  assert.equal(r.events.filter((e) => e.type === 'verdict').length, 0);
  assert.equal(r.track.stats.dropped, 1);
  r.dedup.close();
});

// ── Dedup lives in the record, not here (§3.7) ──────────────────────────────

test('a repeated claim is suppressed by the record index, not by local state', async () => {
  const c1 = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const c2 = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 40);
  const r = rig({ windows: [[c1], [c2]] });

  fourUtterances(r, 10);
  await r.track.settle();
  fourUtterances(r, 40);
  await r.track.settle();

  assert.equal(r.track.stats.emitted, 1, 'the repeat never reaches the panel');
  assert.equal(r.track.stats.duplicates, 1);
  assert.equal(r.panel.calls.length, 1, 'dedup runs before the expensive stage');
  r.dedup.close();
});

test('windows in flight at the same time yield one verdict, not one each', async () => {
  // The regression this guards. #keepAfterDedup consulted the index, but the
  // claim was only written to it after retrieval AND the panel had finished —
  // seconds later. Every window that flushed inside that gap checked, found
  // nothing recorded, and proceeded. The test above does not catch it because it
  // awaits settle() between windows, which is exactly the serialisation a live
  // session never performs: the rolling WINDOW_KEEP buffer re-presents the same
  // sentences to consecutive windows a few seconds apart, so the same claim is
  // extracted while its own first evaluation is still in flight.
  //
  // Measured against the real models on a two-speaker fixture, one claim aired
  // five times, each copy attributed to whichever speaker dominated its window —
  // so a single assertion appeared on screen credited to both candidates.
  const text = 'inflation peaked at 9.1 percent in 2022';
  const r = rig({
    windows: [[claim(text, HARRIS, 12)], [claim(text, VANCE, 14)], [claim(text, HARRIS, 16)]],
  });

  // Deliberately no settle() between these: three windows are in flight at once.
  fourUtterances(r, 10);
  fourUtterances(r, 40);
  fourUtterances(r, 70);
  await r.track.settle();

  assert.equal(r.events.filter((e) => e.type === 'verdict').length, 1, 'one claim, one card');
  assert.equal(r.track.stats.emitted, 1);
  assert.equal(r.track.stats.duplicates, 2);
  assert.equal(r.panel.calls.length, 1, 'the duplicates never reach the expensive stage');
  r.dedup.close();
});

test('the same claim from the other speaker is not a duplicate', async () => {
  // §6: dedup is per session but attribution differs — evaluate it.
  const c1 = claim('the deficit rose by 400 billion dollars', HARRIS, 12);
  const c2 = claim('the deficit fell by 400 billion dollars', VANCE, 40);
  const r = rig({ windows: [[c1], [c2]] });

  fourUtterances(r, 10);
  await r.track.settle();
  fourUtterances(r, 40);
  await r.track.settle();

  assert.equal(r.track.stats.emitted, 2, 'opposite claims must both be checked');
  r.dedup.close();
});

// ── Suppressed utterances never build a claim (§3.1 rule 2) ─────────────────

test('suppressed utterances are excluded from the window entirely', async () => {
  const r = rig({ windows: [[claim('x', HARRIS, 12)]] });

  r.say('Inflation peaked at NINE POINT ONE percent.', HARRIS, 'Harris', 10, true);
  r.say('That figure comes from the BLS series.', HARRIS, 'Harris', 15);
  r.say('It was published in June of that year.', HARRIS, 'Harris', 20);
  r.say('We should look at the underlying series.', HARRIS, 'Harris', 25);
  await r.track.settle();

  // Four utterances arrived but one was suppressed, so only three reached the
  // buffer and the every-fourth trigger has not fired.
  assert.equal(r.track.stats.windows, 0);
  assert.equal(r.events.filter((e) => e.type === 'verdict').length, 0);
  r.dedup.close();
});

// ── No unsourced verdicts (CLAUDE.md non-negotiable 4) ──────────────────────

function stageDetails(r: Rig): string[] {
  return r.events
    .filter((e): e is Envelope<'pipeline.stage'> => e.type === 'pipeline.stage')
    .map((e) => e.payload.detail);
}

function verdictsOf(r: Rig): Envelope<'verdict'>[] {
  return r.events.filter((e): e is Envelope<'verdict'> => e.type === 'verdict');
}

test('a retrieval failure drops the claim: no panel run, no verdict, a defect logged', async () => {
  const failing: Retriever = {
    name: 'failing',
    async retrieve() {
      throw new Error('serper timeout');
    },
  };
  const c = claim('the unemployment rate fell to 4.1 percent', HARRIS, 12);
  const defects: string[] = [];
  const r = rig({ windows: [[c]], retriever: failing });
  // Rebuild with a defect sink — the rig does not expose one.
  const track = new VerdictTrack({
    bus: r.bus,
    fastPass: new ScriptedFastPass([[c]]),
    retriever: failing,
    panel: r.panel,
    dedup: r.dedup,
    onDefect: (d) => defects.push(d.kind),
  });
  r.track.stop();
  track.start();

  fourUtterances(r);
  await track.settle();

  assert.ok(defects.includes('retrieval_error'));
  assert.equal(verdictsOf(r).length, 0, 'a verdict with zero sources never airs');
  assert.equal(r.panel.calls.length, 0, 'the panel is not paid for when there is nothing to judge from');
  assert.ok(stageDetails(r).includes('dropped: no evidence'));
  assert.equal(track.stats.dropped, 1);
  r.dedup.close();
});

test('an empty source set is dropped before the panel, with a visible stage', async () => {
  const c = claim('a claim with no evidence found', HARRIS, 12);
  const r = rig({ windows: [[c]], retriever: emptyRetriever });

  fourUtterances(r);
  await r.track.settle();

  assert.equal(verdictsOf(r).length, 0);
  assert.equal(r.panel.calls.length, 0);
  assert.ok(stageDetails(r).includes('dropped: no evidence'));
  assert.equal(r.track.stats.dropped, 1);
  r.dedup.close();
});

test('sources that carry no snippet are not evidence: dropped before the panel', async () => {
  const headlinesOnly: Retriever = {
    name: 'headlines-only',
    async retrieve() {
      return { sources: [{ url: 'https://bls.gov/cpi', title: 'CPI', publisher: 'bls.gov' }], empty: false };
    },
  };
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const r = rig({ windows: [[c]], retriever: headlinesOnly });

  fourUtterances(r);
  await r.track.settle();

  assert.equal(verdictsOf(r).length, 0);
  assert.equal(r.panel.calls.length, 0);
  assert.ok(stageDetails(r).includes('dropped: no evidence'));
  r.dedup.close();
});

test('a panel verdict with no verified quote does not air, even though sources exist', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const panels = new Map<string, PanelResult>([
    [
      c.claim,
      {
        outcome: 'unanimous',
        verdict: 'FALSE',
        explanation: 'e',
        lens_verdicts: { refute: 'FALSE', sourcing: 'FALSE', framing: 'FALSE' },
        confidence: 0.92,
        confidence_label: 'HIGH',
        dropped: false,
        receipts: [],
      },
    ],
  ]);
  const r = rig({ windows: [[c]], panels });

  fourUtterances(r);
  await r.track.settle();

  assert.equal(r.panel.calls.length, 1, 'the panel did run');
  assert.equal(verdictsOf(r).length, 0, 'but nothing airs without a receipt');
  assert.ok(stageDetails(r).includes('dropped: no evidence (no verified quote)'));
  assert.equal(r.track.stats.emitted, 0);
  assert.equal(r.track.stats.dropped, 1);
  r.dedup.close();
});

test('a panel result that omits receipts altogether does not air either', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const panels = new Map<string, PanelResult>([
    [
      c.claim,
      {
        outcome: 'unanimous',
        verdict: 'TRUE',
        explanation: 'e',
        lens_verdicts: {},
        confidence: 0.92,
        confidence_label: 'HIGH',
        dropped: false,
      },
    ],
  ]);
  const r = rig({ windows: [[c]], panels });

  fourUtterances(r);
  await r.track.settle();

  assert.equal(verdictsOf(r).length, 0);
  r.dedup.close();
});

test('the aired verdict carries the verified quote on its source, and the quoted source comes first', async () => {
  const twoSources: Retriever = {
    name: 'two',
    async retrieve() {
      return {
        sources: [
          { url: 'https://a.example/1', publisher: 'a.example', snippet: 'Unrelated first excerpt text here.' },
          { url: 'https://bls.gov/cpi', title: 'CPI', publisher: 'bls.gov', snippet: SNIPPET },
        ],
        empty: false,
      };
    },
  };
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const panels = new Map<string, PanelResult>([
    [
      c.claim,
      {
        outcome: 'unanimous',
        verdict: 'TRUE',
        explanation: 'e',
        lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' },
        confidence: 0.92,
        confidence_label: 'HIGH',
        dropped: false,
        receipts: [{ source_index: 1, quote: QUOTE }],
      },
    ],
  ]);
  const r = rig({ windows: [[c]], panels, retriever: twoSources });

  fourUtterances(r);
  await r.track.settle();

  const [verdict] = verdictsOf(r);
  assert.ok(verdict);
  assert.deepEqual(
    verdict.payload.sources.map((s) => s.url),
    ['https://bls.gov/cpi', 'https://a.example/1'],
  );
  assert.equal(verdict.payload.sources[0]?.quote, QUOTE);
  assert.equal(verdict.payload.sources[0]?.snippet, SNIPPET, 'the evidence text travels with the verdict');
  assert.equal('quote' in (verdict.payload.sources[1] ?? {}), false, 'only the source a lens leaned on has a receipt');
  r.dedup.close();
});

test('withReceipts: ignores out-of-range indexes and repeated sources', () => {
  const sources = [
    { url: 'https://a.example', publisher: 'a', snippet: 'aaa' },
    { url: 'https://b.example', publisher: 'b', snippet: 'bbb' },
  ];
  const out = withReceipts(sources, [
    { source_index: 1, quote: 'q1' },
    { source_index: 1, quote: 'q2' },
    { source_index: 9, quote: 'q3' },
  ]);
  assert.deepEqual(out.map((s) => s.url), ['https://b.example', 'https://a.example']);
  assert.equal(out[0]?.quote, 'q1');
  assert.equal(sources[1] && 'quote' in sources[1], false, 'input sources are not mutated');
});

// ── The tail of a session is evaluated (stop() flushes the assembler) ───────

test('stop() evaluates utterances buffered after the last window', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const r = rig({ windows: [[c]] });

  // Three utterances: no periodic window has fired, so without a flush the claim is never checked.
  r.say('Inflation peaked at 9.1 percent in 2022.', HARRIS, 'Harris', 10);
  r.say('The BLS published that figure in June of that year.', HARRIS, 'Harris', 15);
  r.say('It has come down substantially since then.', HARRIS, 'Harris', 20);
  assert.equal(r.fastPass.calls, 0);

  r.track.stop();
  await r.track.settle();

  assert.equal(r.fastPass.calls, 1, 'the tail went through the fast pass');
  assert.equal(r.track.stats.windows, 1);
  assert.equal(verdictsOf(r).length, 1);
  r.dedup.close();
});

test('stop() evaluates the tail after a speaker-change window too', async () => {
  const r = rig({ windows: [[], []] });

  r.say('First point from Harris.', HARRIS, 'Harris', 10);
  r.say('Second point from Harris.', HARRIS, 'Harris', 15);
  r.say('Vance responds with a number.', VANCE, 'Vance', 20); // speaker change flushes the first two; this one is buffered
  await r.track.settle();
  assert.equal(r.fastPass.calls, 1);

  r.track.stop();
  await r.track.settle();

  assert.equal(r.fastPass.calls, 2, "Vance's closing utterance was evaluated on stop");
  r.dedup.close();
});

test('stop() does not re-evaluate when the last window already ended on the last utterance', async () => {
  const r = rig({ windows: [[], []] });

  fourUtterances(r); // fourth utterance fires the periodic window
  await r.track.settle();
  assert.equal(r.fastPass.calls, 1);

  r.track.stop();
  await r.track.settle();

  assert.equal(r.fastPass.calls, 1, 'nothing new to evaluate');
  r.dedup.close();
});

test('a suppressed final utterance does not trigger a tail flush', async () => {
  const r = rig({ windows: [[], []] });

  fourUtterances(r);
  r.say('Garbled NINE POINT ONE.', HARRIS, 'Harris', 40, true);
  await r.track.settle();

  r.track.stop();
  await r.track.settle();

  assert.equal(r.fastPass.calls, 1);
  r.dedup.close();
});

test('stop() is idempotent and a stopped track ignores further utterances', async () => {
  const r = rig({ windows: [[], [], []] });

  r.say('One.', HARRIS, 'Harris', 10);
  r.say('Two.', HARRIS, 'Harris', 15);
  r.track.stop();
  r.track.stop();
  await r.track.settle();
  assert.equal(r.fastPass.calls, 1, 'flushed once, not twice');

  r.say('Three.', HARRIS, 'Harris', 20);
  r.say('Four.', HARRIS, 'Harris', 25);
  await r.track.settle();
  assert.equal(r.fastPass.calls, 1);
  r.dedup.close();
});

// ── Pipeline stage events (§ overlay research feed) ─────────────────────────

test('pipeline stages narrate the work so the overlay can fill the gap', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const r = rig({ windows: [[c]] });

  fourUtterances(r);
  await r.track.settle();

  const stages = r.events
    .filter((e): e is Envelope<'pipeline.stage'> => e.type === 'pipeline.stage')
    .map((e) => e.payload.stage);

  assert.deepEqual(stages, ['detecting', 'searching', 'judging', 'done']);
  r.dedup.close();
});

// ── Attribution comes from the roster (§3.6) ────────────────────────────────

test('the emitted verdict carries the roster id from the utterance, not a model guess', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const r = rig({ windows: [[c]] });

  fourUtterances(r);
  await r.track.settle();

  const verdict = r.events.find((e): e is Envelope<'verdict'> => e.type === 'verdict');
  assert.equal(verdict?.payload.speaker_roster_id, HARRIS);
  assert.deepEqual(verdict?.payload.source_utterance_ids, ['evt_SRC_12']);
  r.dedup.close();
});

test('an unbound speaker emits a null roster id rather than blocking', async () => {
  // §6: emit with a null roster id; a later speaker.reassigned attributes it.
  const c = claim('an unattributed claim', null, 12);
  const r = rig({ windows: [[c]] });

  fourUtterances(r);
  await r.track.settle();

  const verdict = r.events.find((e): e is Envelope<'verdict'> => e.type === 'verdict');
  assert.equal(verdict?.payload.speaker_roster_id, null);
  r.dedup.close();
});

// ── No claims is normal ─────────────────────────────────────────────────────

test('a window yielding no claims emits nothing and is not a defect', async () => {
  const r = rig({ windows: [[]] });

  fourUtterances(r);
  await r.track.settle();

  assert.equal(r.track.stats.windows, 1);
  assert.equal(r.track.stats.candidates, 0);
  assert.equal(r.events.filter((e) => e.type === 'verdict').length, 0);
  r.dedup.close();
});

// ── claim.unrated — the log can say what was not checked, and why ─────────────

function unratedOf(r: Rig): Envelope<'claim.unrated'>[] {
  return r.events.filter((e): e is Envelope<'claim.unrated'> => e.type === 'claim.unrated');
}

test('a claim dropped for lack of evidence is recorded as unrated, attributed and anchored like a verdict', async () => {
  const c = claim('a claim with no evidence found', HARRIS, 12);
  const r = rig({ windows: [[c]], retriever: emptyRetriever });

  fourUtterances(r);
  await r.track.settle();

  const unrated = unratedOf(r);
  assert.equal(unrated.length, 1);
  assert.equal(unrated[0]!.payload.reason, 'no_evidence');
  assert.equal(unrated[0]!.payload.claim, c.claim);
  assert.equal(unrated[0]!.payload.speaker_roster_id, c.speaker_roster_id);
  assert.equal(unrated[0]!.media_ts, c.media_ts);
  assert.equal(verdictsOf(r).length, 0, 'an unrated claim never also produces a verdict');
  r.dedup.close();
});

// ── An unsupported part reaches the record (sixth run, HANDOVER §9 2c) ──────────

test('a panel result naming an unsupported part airs with its capped confidence and the part recorded', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022 and fell by half since', HARRIS, 12);
  const panels = new Map<string, PanelResult>([
    [
      c.claim,
      {
        outcome: 'unanimous',
        verdict: 'SUBSTANTIALLY TRUE',
        explanation: 'The peak checks out; nothing confirms the halving.',
        lens_verdicts: { refute: 'SUBSTANTIALLY TRUE', sourcing: 'SUBSTANTIALLY TRUE', framing: 'SUBSTANTIALLY TRUE' },
        confidence: 0.7,
        confidence_label: 'MEDIUM',
        dropped: false,
        receipts: [{ source_index: 0, quote: QUOTE }],
        unsupported_part: 'fell by half since',
      },
    ],
  ]);
  const r = rig({ windows: [[c]], panels });

  fourUtterances(r);
  await r.track.settle();

  const verdict = r.events.find((e) => e.type === 'verdict')!.payload as { confidence: number; unsupported_part?: string };
  assert.equal(verdict.confidence, 0.7);
  assert.equal(verdict.unsupported_part, 'fell by half since');
  assert.equal(r.events.filter((e) => e.type === 'verdict').length, 1);
  r.dedup.close();
});

test('a panel result with no unsupported part carries no such field', async () => {
  const c = claim('inflation peaked at 9.1 percent in 2022', HARRIS, 12);
  const r = rig({ windows: [[c]] });
  fourUtterances(r);
  await r.track.settle();
  const verdict = r.events.find((e) => e.type === 'verdict')!.payload as Record<string, unknown>;
  assert.equal('unsupported_part' in verdict, false);
  r.dedup.close();
});
