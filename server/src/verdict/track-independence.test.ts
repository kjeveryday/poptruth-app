// ── Verdict track — evidence independent of the speaker ───────────────────────
//
// The track marks retrieved sources (independence.ts), refuses to pay for a panel when every
// source with text is the speaker's own word or a side's, and never lets the fast pass's
// provisional verdict stand in for the missing evidence. Fictional people and publishers.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, SourceRef } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import { loadSourceBlocklist } from './blocklist.ts';
import { SourceScreen } from './independence.ts';
import { SonnetVerificationPanel } from './panel.ts';
import { VerdictTrack } from './track.ts';
import type { CandidateClaim, ClaimWindow, FastPass, PanelResult, Retriever, VerdictDefect, VerificationPanel } from './types.ts';
import { evidenceBarTreatingAsStrong } from './test-evidence-bar.ts';

const CAL = 'spk_CAL';
const ROSTER: RosterEntry[] = [
  { id: 'spk_MOD', name: 'Pat Lee', role: 'moderator', bound_diarization_id: null },
  { id: CAL, name: 'Calloway', full_name: 'Dana Calloway', role: 'participant', bound_diarization_id: null },
  { id: 'spk_BRA', name: 'Brandt', full_name: 'Ellis Brandt', role: 'participant', bound_diarization_id: null },
];

const OWN: SourceRef = {
  url: 'https://paper.example/profile',
  publisher: 'paper.example',
  snippet: 'Calloway said she visited 110 cities and hosted more than 500 events.',
};
const SIDE: SourceRef = {
  url: 'https://calloway-first-pac.example/news',
  publisher: 'calloway-first-pac.example',
  snippet: 'Calloway has held more than 500 events in 110 cities.',
};
const INDEPENDENT: SourceRef = {
  url: 'https://records.example/events',
  publisher: 'records.example',
  snippet: 'The public events register lists 480 events in 104 cities for the campaign year.',
};

const stubRetriever = (sources: SourceRef[]): Retriever => ({ name: 'stub', retrieve: async () => ({ sources, empty: sources.length === 0 }) });

class OneClaim implements FastPass {
  #claims: CandidateClaim[];
  constructor(claim: string) {
    this.#claims = [{ claim, provisional_verdict: 'TRUE', source_utterance_ids: ['evt_SRC'], speaker_roster_id: CAL, media_ts: 12 }];
  }
  async extract(_w: ClaimWindow): Promise<CandidateClaim[]> {
    const out = this.#claims;
    this.#claims = [];
    return out;
  }
}

class RecordingPanel implements VerificationPanel {
  claims: CandidateClaim[] = [];
  seen: SourceRef[][] = [];
  async run(c: CandidateClaim, sources: SourceRef[]): Promise<PanelResult> {
    this.claims.push(c);
    this.seen.push(sources);
    return {
      outcome: 'unanimous',
      verdict: 'TRUE',
      explanation: 'x',
      lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' },
      confidence: 0.92,
      confidence_label: 'HIGH',
      dropped: false,
      receipts: [{ source_index: 2, quote: 'lists 480 events in 104 cities' }],
    };
  }
}

function build(opts: { claim: string; sources: SourceRef[]; panel: VerificationPanel; screen?: SourceScreen | null }) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_IND', clock, onSubscriberError: () => {} });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const store = new DedupIndexStore(':memory:');
  const defects: VerdictDefect[] = [];
  const screen = opts.screen === undefined ? new SourceScreen({ roster: ROSTER, rules: loadSourceBlocklist().interestedClass }) : opts.screen;
  const track = new VerdictTrack({
    evidenceBar: evidenceBarTreatingAsStrong(['records.example']),
    bus,
    fastPass: new OneClaim(opts.claim),
    retriever: stubRetriever(opts.sources),
    panel: opts.panel,
    dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
    roster: ROSTER,
    ...(screen ? { sourceScreen: screen } : {}),
    onDefect: (d) => defects.push(d),
  });
  track.start();
  return {
    track,
    events,
    defects,
    close: () => store.close(),
    speak() {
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
    },
  };
}

const unrated = (events: Envelope[]) => events.filter((e): e is Envelope<'claim.unrated'> => e.type === 'claim.unrated');
const verdicts = (events: Envelope[]) => events.filter((e): e is Envelope<'verdict'> => e.type === 'verdict');
const CLAIM = 'Calloway has visited a hundred cities and held 475 events.';

test('every source with text is the claimant\'s own word: unrated only_self_reported, and the panel is not paid for', async () => {
  const panel = new RecordingPanel();
  const rig = build({ claim: CLAIM, sources: [OWN], panel });
  rig.speak();
  await rig.track.settle();

  assert.equal(panel.seen.length, 0, 'no panel call was made');
  assert.deepEqual(unrated(rig.events).map((e) => e.payload.reason), ['only_self_reported']);
  assert.equal(verdicts(rig.events).length, 0, 'the provisional TRUE does not stand in for the evidence');
  assert.ok(rig.events.some((e) => e.type === 'pipeline.stage' && (e.payload as { detail: string }).detail === 'dropped: only self-reported sources'));
  assert.equal(rig.track.stats.dropped, 1);
  rig.close();
});

test('every source with text has a stake in the race: unrated only_interested', async () => {
  const panel = new RecordingPanel();
  const rig = build({ claim: CLAIM, sources: [SIDE], panel });
  rig.speak();
  await rig.track.settle();
  assert.equal(panel.seen.length, 0);
  assert.deepEqual(unrated(rig.events).map((e) => e.payload.reason), ['only_interested']);
  rig.close();
});

test('one independent source is enough to run the panel; the marks travel with the sources it is given', async () => {
  const panel = new RecordingPanel();
  const rig = build({ claim: CLAIM, sources: [OWN, SIDE, INDEPENDENT], panel });
  rig.speak();
  await rig.track.settle();

  assert.equal(panel.seen.length, 1);
  const [own, side, independent] = panel.seen[0]!;
  assert.equal(own!.self_reported, true);
  assert.equal(side!.interested, true);
  assert.equal(independent!.self_reported, undefined);
  assert.equal(independent!.interested, undefined);

  const v = verdicts(rig.events)[0]!;
  assert.equal(v.payload.sources[0]!.url, INDEPENDENT.url, 'the receipt is the independent one');
  assert.equal(v.payload.sources.find((s) => s.url === OWN.url)!.self_reported, true, 'the marked sources stay on the card\'s list, marked');
  rig.close();
});

test('a claim about the speaker\'s own earlier words reaches the panel flagged, and her own account is not marked', async () => {
  const panel = new RecordingPanel();
  const rig = build({ claim: 'Calloway said in 2019 that she would visit every county.', sources: [OWN, INDEPENDENT, INDEPENDENT], panel });
  rig.speak();
  await rig.track.settle();
  assert.equal(panel.claims[0]!.about_own_statement, true);
  assert.equal(panel.seen[0]![0]!.self_reported, undefined);
  rig.close();
});

test('with no screen configured the track behaves as before: nothing is marked, nothing is dropped for it', async () => {
  const panel = new RecordingPanel();
  const rig = build({ claim: CLAIM, sources: [OWN], panel, screen: null });
  rig.speak();
  await rig.track.settle();
  assert.equal(panel.seen.length, 1);
  assert.equal(panel.seen[0]![0]!.self_reported, undefined);
  rig.close();
});

test('end to end through the real panel: lenses that cite the claimant\'s own words earn no receipt, so nothing airs', async () => {
  // The lenses see two sources, the claimant's own and one that does not bear on the claim,
  // and all three vote TRUE citing the claimant's. The gate discards every quote.
  const cite = {
    type: 'success' as const,
    data: {
      verdict: 'TRUE',
      reasoning: 'The source says it.',
      evidence_source: 1,
      evidence_quote: 'she visited 110 cities and hosted more than 500 events',
    },
  };
  const fake = new FakeLlmClient([cite, cite, cite]);
  const defects: VerdictDefect[] = [];
  const unrelated: SourceRef = { url: 'https://records.example/other', publisher: 'records.example', snippet: 'The county library is open on Saturdays.' };
  const rig = build({
    claim: CLAIM,
    sources: [OWN, unrelated],
    panel: new SonnetVerificationPanel(fake, { defectSink: (d) => defects.push(d) }),
  });
  rig.speak();
  await rig.track.settle();

  assert.equal(verdicts(rig.events).length, 0, 'a unanimous TRUE with no receipt does not air');
  assert.deepEqual(unrated(rig.events).map((e) => e.payload.reason), ['no_evidence']);
  assert.equal(defects.filter((d) => d.kind === 'quote_unverified' && /self-reported/.test(d.detail)).length, 3);
  rig.close();
});
