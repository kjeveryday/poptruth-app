// The figure backstop: a FALSE or MISLEADING that rests only on a rounded or understated number
// is not aired as such. Shaped like the fifth run's wrong FALSE (a speaker's tally of 475 events
// against a source's "more than 500"), with fictional people. It must never make a false claim
// true, so most of these tests are cases where it must do nothing.

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, SourceRef } from '../core/envelope.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import { extractFigures, figureBackstop } from './figures.ts';
import { VerdictTrack } from './track.ts';
import type { CandidateClaim, ClaimWindow, FastPass, PanelResult, Retriever, VerificationPanel } from './types.ts';
import { evidenceBarTreatingAsStrong } from './test-evidence-bar.ts';

const CLAIM = 'Calloway has visited one hundred different cities and attended four hundred and seventy five public events';
const QUOTE = 'with her team recently saying she’s held more than 500 events in o';
const EXPLANATION =
  "Panel split 2-1: refute and sourcing found FALSE (All sources report 'more than 500 events,' not 475 events, and none mention a specific count of 100 cities.)";

describe('extractFigures', () => {
  test('reads digits, spelled-out numbers, scales and qualifiers', () => {
    const f = extractFigures(CLAIM);
    assert.deepEqual(f.map((x) => x.value), [100, 475]);
    assert.ok(f[1]!.units.has('event'));
    const q = extractFigures(QUOTE);
    assert.equal(q[0]!.value, 500);
    assert.equal(q[0]!.qualifier, 'lower');
    assert.equal(extractFigures('She raised $700M for the fund')[0]!.value, 700e6);
    assert.equal(extractFigures('about 1,200 jobs')[0]!.value, 1200);
    assert.equal(extractFigures('twelve million people')[0]!.value, 12e6);
    assert.equal(extractFigures('seventy-five events')[0]!.value, 75);
  });

  test('years are not figures', () => {
    assert.deepEqual(extractFigures('She won in 2018 and again in 2022'), []);
  });

  test('a figure counts what follows it, up to the next figure or clause', () => {
    const f = extractFigures('visited one hundred different cities and attended 475 public events');
    assert.deepEqual([...f[0]!.units], ['city']);
    assert.deepEqual([...f[1]!.units], ['event']);
  });
});

describe('figureBackstop fires only on a difference that cannot make the claim false', () => {
  test('the fifth-run case: an understated tally against "more than 500"', () => {
    const r = figureBackstop({ claim: CLAIM, verdict: 'FALSE', explanation: EXPLANATION, quotes: [QUOTE] });
    assert.equal(r.fire, true);
    assert.match(r.detail, /understatement/);
  });

  test('MISLEADING resting on the same difference is held back too', () => {
    assert.equal(figureBackstop({ claim: CLAIM, verdict: 'MISLEADING', explanation: EXPLANATION, quotes: [QUOTE] }).fire, true);
  });

  test('a difference within rounding fires, for either direction, when the magnitude is large enough', () => {
    const claim = 'Hart says the plant employs 1,030 workers';
    const explanation = 'The source says 1,000 workers, not 1,030.';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation, quotes: ['the plant employs 1,000 workers'] }).fire, true);
    assert.equal(figureBackstop({ claim: 'Hart says the plant employs 970 workers', verdict: 'FALSE', explanation: 'The source says 1,000 workers, not 970.', quotes: ['the plant employs 1,000 workers'] }).fire, true);
  });

  test('a TRUE or SUBSTANTIALLY TRUE verdict is never touched', () => {
    for (const verdict of ['TRUE', 'SUBSTANTIALLY TRUE'] as const) {
      assert.equal(figureBackstop({ claim: CLAIM, verdict, explanation: EXPLANATION, quotes: [QUOTE] }).fire, false);
    }
  });
});

describe('figureBackstop does nothing when direction or basis cannot be determined', () => {
  test('an OVERSTATEMENT of an achievement is a real discrepancy', () => {
    const claim = 'Calloway attended 600 public events';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation: 'The source says 500 events, not 600.', quotes: ['she has held 500 events in total'] }).fire, false);
  });

  test('an understatement of something UNFAVOURABLE to the speaker is not forgiven: understating it would help them', () => {
    const claim = 'Calloway missed 420 votes';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation: 'The record shows more than 500 votes missed, not 420.', quotes: ['she has missed more than 500 votes'] }).fire, false);
  });

  test('an understatement with no credit verb has no known direction', () => {
    const claim = 'There are 430 events on the register';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation: 'The register shows more than 500 events, not 430.', quotes: ['more than 500 events are on the register'] }).fire, false);
  });

  test('a large gap is a different quantity, not an understatement', () => {
    const claim = 'Calloway attended 100 public events';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation: 'The source says 500 events, not 100.', quotes: ['she has held more than 500 events'] }).fire, false);
  });

  test('a small count off by one is a wrong count, not rounding', () => {
    const claim = 'Calloway voted against the flood bill 20 times';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation: 'The record shows 21 votes, not 20.', quotes: ['voted against the flood bill 21 times'] }).fire, false);
  });

  test('identical figures leave nothing to excuse: the verdict rests on something else (cut against raised)', () => {
    const claim = 'Reyes cut the county tax by 500 dollars a household';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation: 'Taxes rose by 500 dollars a household.', quotes: ['Reyes raised the county tax by 500 dollars a household'] }).fire, false);
  });

  test('a quote with no figure to compare may be what the verdict rests on', () => {
    assert.equal(figureBackstop({ claim: CLAIM, verdict: 'FALSE', explanation: EXPLANATION, quotes: [QUOTE, 'her campaign office was closed on those dates'] }).fire, false);
  });

  test('one adverse pair among benign ones means it does nothing', () => {
    const claim = 'Calloway attended 475 public events and knocked on 90000 doors';
    const quote = 'she has held more than 500 events and knocked on 20000 doors';
    assert.equal(figureBackstop({ claim, verdict: 'FALSE', explanation: 'Sources say 500 events and 20000 doors.', quotes: [quote] }).fire, false);
  });

  test('an explanation that does not talk about the figures means the verdict rests on something else', () => {
    assert.equal(figureBackstop({ claim: CLAIM, verdict: 'MISLEADING', explanation: 'The events were mostly small gatherings with no public notice.', quotes: [QUOTE] }).fire, false);
  });

  test('years and percentages never pair', () => {
    assert.equal(figureBackstop({ claim: 'Calloway attended events in 2018', verdict: 'FALSE', explanation: 'The source says 2019.', quotes: ['she attended events in 2019'] }).fire, false);
    assert.equal(figureBackstop({ claim: 'Unemployment is 3.1 percent', verdict: 'FALSE', explanation: 'It is 4.1 percent.', quotes: ['unemployment is 4.1 percent'] }).fire, false);
  });

  test('no quotes, no figures in the claim: nothing to do', () => {
    assert.equal(figureBackstop({ claim: CLAIM, verdict: 'FALSE', explanation: EXPLANATION, quotes: [] }).fire, false);
    assert.equal(figureBackstop({ claim: 'Calloway attended many events', verdict: 'FALSE', explanation: 'x 500', quotes: [QUOTE] }).fire, false);
  });
});

// ── Through the track ─────────────────────────────────────────────────────────

const CAL = 'spk_CAL';
const ROSTER: RosterEntry[] = [
  { id: 'spk_MOD', name: 'Pat Lee', role: 'moderator', bound_diarization_id: null },
  { id: CAL, name: 'Calloway', full_name: 'Dana Calloway', role: 'participant', bound_diarization_id: null },
];

const SOURCE: SourceRef = {
  url: 'https://paper.example/2026/10/11/calloway-campaign',
  publisher: 'paper.example',
  title: 'Calloway takes her campaign to the small towns',
  snippet: 'Visiting smaller towns has become central to the campaign, with her team recently saying she’s held more than 500 events in o...',
};

class OneClaim implements FastPass {
  #done = false;
  async extract(_w: ClaimWindow): Promise<CandidateClaim[]> {
    if (this.#done) return [];
    this.#done = true;
    return [{ claim: CLAIM, provisional_verdict: 'TRUE', source_utterance_ids: ['evt_SRC'], speaker_roster_id: CAL, media_ts: 12 }];
  }
}

function panelReturning(verdict: PanelResult['verdict'], quote: string): VerificationPanel {
  return {
    async run(): Promise<PanelResult> {
      return {
        outcome: 'split',
        verdict,
        explanation: EXPLANATION,
        lens_verdicts: { refute: verdict, sourcing: verdict, framing: 'UNVERIFIABLE' },
        confidence: 0.7,
        confidence_label: 'MEDIUM',
        dropped: false,
        receipts: [{ source_index: 0, quote }],
      };
    },
  };
}

async function runTrack(panel: VerificationPanel) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_FIG', clock, onSubscriberError: () => {} });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const store = new DedupIndexStore(':memory:');
  const retriever: Retriever = { name: 'stub', retrieve: async () => ({ sources: [SOURCE], empty: false }) };
  const track = new VerdictTrack({
    evidenceBar: evidenceBarTreatingAsStrong(['paper.example']),
    bus,
    fastPass: new OneClaim(),
    retriever,
    panel,
    dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
    roster: ROSTER,
    onDefect: () => {},
  });
  track.start();
  for (let i = 0; i < 4; i++) {
    clock.advanceTo(10 + i * 5);
    bus.emit(
      'utterance',
      {
        text: `Line ${i}.`,
        speaker: { diarization_id: 1, roster_id: CAL, label: 'Calloway', binding: 'auto' },
        media_ts_start: 10 + i * 5,
        media_ts_end: 13 + i * 5,
        asr_confidence: 0.95,
        low_confidence_spans: [],
        suppressed: false,
      },
      10 + i * 5,
    );
  }
  await track.settle();
  store.close();
  return { events, track };
}

test('through the track: the wrong FALSE on an understated tally ends as number_not_contradicted, with no verdict on the bus', async () => {
  const { events, track } = await runTrack(panelReturning('FALSE', 'she’s held more than 500 events in o'));
  assert.equal(events.filter((e) => e.type === 'verdict').length, 0);
  const unrated = events.filter((e): e is Envelope<'claim.unrated'> => e.type === 'claim.unrated');
  assert.deepEqual(unrated.map((e) => e.payload.reason), ['number_not_contradicted']);
  assert.equal(track.stats.figure_backstop, 1);
  assert.equal(track.stats.emitted, 0);
});

test('through the track: the same receipt under a TRUE verdict airs normally', async () => {
  const { events } = await runTrack(panelReturning('TRUE', 'she’s held more than 500 events in o'));
  assert.equal(events.filter((e) => e.type === 'verdict').length, 1);
});

test('through the track: a FALSE whose receipt contradicts the figure still airs', async () => {
  const { events } = await runTrack(panelReturning('FALSE', 'she has held 120 events in o'));
  assert.equal(events.filter((e) => e.type === 'verdict').length, 1);
});
