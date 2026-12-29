// ── Verdict track — known-claim matching ──────────────────────────────────────
//
// The track calls a KnownClaimMatcher for every claim that survives dedup, IN PARALLEL
// with retrieval, and hands the matches to the panel as evidence ahead of the retrieved
// sources. A match is evidence and a "previously fact-checked" line; it never sets the
// verdict. Everything here runs offline: the fixture matcher, scripted fast pass, and
// either a recording panel or the real panel over a FakeLlmClient.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, SourceRef } from '../core/envelope.ts';
import { FixtureKnownClaimMatcher } from '../factcheck/fixture.ts';
import type { KnownClaimMatcher, KnownClaimQuery } from '../factcheck/types.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import { loadSourceBlocklist } from './blocklist.ts';
import { SonnetVerificationPanel } from './panel.ts';
import { VerdictTrack } from './track.ts';
import type {
  CandidateClaim,
  ClaimWindow,
  FastPass,
  PanelResult,
  Retriever,
  VerdictDefect,
  VerificationPanel,
} from './types.ts';
import { evidenceBarTreatingAsStrong } from './test-evidence-bar.ts';

const WHITMORE = 'spk_WHITMORE';
const MOD = 'spk_PATLEE';
const CLAIM = 'Our state has added 200,000 manufacturing jobs since 2022.';
const EVENT_DATE = '2026-10-06';

const ROSTER: RosterEntry[] = [
  { id: MOD, name: 'Pat Lee', role: 'moderator', bound_diarization_id: null },
  { id: WHITMORE, name: 'Whitmore', full_name: 'Dana Whitmore', role: 'participant', bound_diarization_id: null },
];

const RETRIEVED_SNIPPET = 'State payroll data show manufacturing employment up by 61,000 jobs between 2022 and 2026.';

function retriever(onCall?: () => void): Retriever {
  return {
    name: 'stub',
    async retrieve() {
      onCall?.();
      return {
        sources: [{ url: 'https://stats.example/payroll', title: 'Payroll data', publisher: 'stats.example', snippet: RETRIEVED_SNIPPET }],
        empty: false,
      };
    },
  };
}

const noEvidenceRetriever: Retriever = {
  name: 'none',
  async retrieve() {
    return { sources: [], empty: true };
  },
};

class FirstFastPass implements FastPass {
  #claims: CandidateClaim[];
  constructor(claims: CandidateClaim[]) {
    this.#claims = claims;
  }
  async extract(_w: ClaimWindow): Promise<CandidateClaim[]> {
    const out = this.#claims;
    this.#claims = [];
    return out;
  }
}

/** Records the sources it was given and answers with a fixed result. */
class RecordingPanel implements VerificationPanel {
  seen: SourceRef[][] = [];
  result: PanelResult = {
    outcome: 'unanimous',
    verdict: 'FALSE',
    explanation: 'x',
    lens_verdicts: { refute: 'FALSE', sourcing: 'FALSE', framing: 'FALSE' },
    confidence: 0.92,
    confidence_label: 'HIGH',
    dropped: false,
    receipts: [{ source_index: 0, quote: 'placeholder' }],
  };
  async run(_c: CandidateClaim, sources: SourceRef[]): Promise<PanelResult> {
    this.seen.push(sources);
    return this.result;
  }
}

function whitmoreClaim(): CandidateClaim {
  return {
    claim: CLAIM,
    claim_label: 'Manufacturing jobs since 2022',
    provisional_verdict: 'UNVERIFIABLE',
    source_utterance_ids: ['evt_SRC'],
    speaker_roster_id: WHITMORE,
    media_ts: 12,
  };
}

function build(opts: {
  claim?: CandidateClaim;
  retriever: Retriever;
  panel: VerificationPanel;
  knownClaims?: KnownClaimMatcher;
  roster?: readonly RosterEntry[];
}) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_KC', clock, onSubscriberError: () => {} });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const store = new DedupIndexStore(':memory:');
  const defects: VerdictDefect[] = [];
  const track = new VerdictTrack({
    evidenceBar: evidenceBarTreatingAsStrong(['stats.example', 'factdesk.example', 'seconddesk.example']),
    bus,
    fastPass: new FirstFastPass([opts.claim ?? whitmoreClaim()]),
    retriever: opts.retriever,
    panel: opts.panel,
    dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
    eventDate: EVENT_DATE,
    ...(opts.knownClaims ? { knownClaims: opts.knownClaims } : {}),
    ...(opts.roster ? { roster: opts.roster } : {}),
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
            speaker: { diarization_id: 1, roster_id: WHITMORE, label: 'Whitmore', binding: 'auto' },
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

const verdicts = (events: Envelope[]) => events.filter((e): e is Envelope<'verdict'> => e.type === 'verdict');

function fixtureMatcher(): FixtureKnownClaimMatcher {
  return new FixtureKnownClaimMatcher({ blocklist: loadSourceBlocklist(), now: () => new Date('2026-10-13T00:00:00Z') });
}

// ── Evidence ahead of retrieval ───────────────────────────────────────────────

test('known-claim matches reach the panel ahead of the retrieved sources, as evidence with a snippet', async () => {
  const panel = new RecordingPanel();
  const rig = build({ retriever: retriever(), panel, knownClaims: fixtureMatcher(), roster: ROSTER });

  rig.speak();
  await rig.track.settle();

  const sources = panel.seen[0]!;
  assert.equal(sources.length, 3, 'two matches (one fresh, one stale) plus the retrieved source');
  assert.match(sources[0]!.title ?? '', /rated “Mostly False”/);
  assert.match(sources[1]!.title ?? '', /rated “False”/);
  assert.equal(sources[2]!.url, 'https://stats.example/payroll', 'retrieved sources follow');
  for (const s of sources.slice(0, 2)) {
    assert.ok(s.snippet, 'every match is quotable evidence');
    assert.equal('quote' in s, false, 'no receipt is pre-made: only a lens that cites it earns one');
  }
  rig.close();
});

test('a match alone is enough evidence to check a claim when retrieval finds nothing', async () => {
  const panel = new RecordingPanel();
  const rig = build({ retriever: noEvidenceRetriever, panel, knownClaims: fixtureMatcher(), roster: ROSTER });

  rig.speak();
  await rig.track.settle();

  assert.equal(panel.seen.length, 1, 'the panel ran: a snippet-bearing source exists');
  assert.equal(rig.track.stats.dropped, 0);
  rig.close();
});

test('a retrieved result for the same page as a match is dropped in favour of the match', async () => {
  const panel = new RecordingPanel();
  const dupRetriever: Retriever = {
    name: 'dup',
    async retrieve() {
      return {
        sources: [
          { url: 'https://factdesk.example/checks/whitmore-manufacturing-jobs', publisher: 'factdesk.example', snippet: 'search snippet' },
        ],
        empty: false,
      };
    },
  };
  const rig = build({ retriever: dupRetriever, panel, knownClaims: fixtureMatcher(), roster: ROSTER });
  rig.speak();
  await rig.track.settle();

  const urls = panel.seen[0]!.map((s) => s.url);
  assert.equal(urls.filter((u) => u === 'https://factdesk.example/checks/whitmore-manufacturing-jobs').length, 1);
  rig.close();
});

// ── Parallel, never in front ──────────────────────────────────────────────────

test('the lookup runs alongside retrieval: a lookup that waits for retrieval does not deadlock the track', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let lookupCalls = 0;
  const slow: KnownClaimMatcher = {
    name: 'slow',
    async match() {
      lookupCalls++;
      await gate; // only released when retrieval has been entered
      return [];
    },
  };
  const rig = build({
    retriever: retriever(() => {
      assert.equal(lookupCalls, 1, 'the lookup had already started when retrieval started');
      release();
    }),
    panel: new RecordingPanel(),
    knownClaims: slow,
    roster: ROSTER,
  });

  rig.speak();
  await rig.track.settle(); // would hang if the lookup were awaited in front of retrieval

  assert.equal(verdicts(rig.events).length, 1);
  rig.close();
});

test('the lookup gets the speaker full name and the event date', async () => {
  const queries: KnownClaimQuery[] = [];
  const spy: KnownClaimMatcher = {
    name: 'spy',
    async match(q) {
      queries.push(q);
      return [];
    },
  };
  const rig = build({ retriever: retriever(), panel: new RecordingPanel(), knownClaims: spy, roster: ROSTER });
  rig.speak();
  await rig.track.settle();

  assert.deepEqual(queries, [{ claim: CLAIM, speaker_name: 'Dana Whitmore', event_date: EVENT_DATE }]);
  rig.close();
});

test('no matcher: no lookup, no prior_check, same behaviour as before', async () => {
  const panel = new RecordingPanel();
  const rig = build({ retriever: retriever(), panel });
  rig.speak();
  await rig.track.settle();

  assert.equal(panel.seen[0]!.length, 1);
  assert.equal('prior_check' in verdicts(rig.events)[0]!.payload, false);
  rig.close();
});

test('a matcher that throws (it must not) is a logged defect and the claim is still checked', async () => {
  const broken: KnownClaimMatcher = {
    name: 'broken',
    async match() {
      throw new Error('boom');
    },
  };
  const panel = new RecordingPanel();
  const rig = build({ retriever: retriever(), panel, knownClaims: broken, roster: ROSTER });
  rig.speak();
  await rig.track.settle();

  assert.equal(verdicts(rig.events).length, 1);
  assert.ok(rig.defects.some((d) => /known-claim lookup threw: Error: boom/.test(d.detail)));
  rig.close();
});

// ── A match never decides the verdict ─────────────────────────────────────────

test('the verdict is the panel’s even when it disagrees with the existing fact-check; the card says so', async () => {
  // Source 1 is the first match (Example Fact Desk, "Mostly False"). All three lenses
  // read it, find the quoted rating does not settle the claim as stated, and vote TRUE.
  const quote = 'rated “Mostly False” by Example Fact Desk';
  const lens = { verdict: 'TRUE', reasoning: 'the evidence supports it', evidence_source: 1, evidence_quote: quote };
  const llm = new FakeLlmClient([
    { type: 'success', data: lens },
    { type: 'success', data: lens },
    { type: 'success', data: lens },
  ]);
  const rig = build({
    retriever: noEvidenceRetriever,
    panel: new SonnetVerificationPanel(llm),
    knownClaims: fixtureMatcher(),
    roster: ROSTER,
  });

  rig.speak();
  await rig.track.settle();

  const [v] = verdicts(rig.events);
  assert.ok(v, 'the claim aired: the match was quotable evidence');
  assert.equal(v.payload.verdict, 'TRUE', 'not “Mostly False”: the match did not decide');
  assert.deepEqual(v.payload.prior_check, {
    publisher: 'Example Fact Desk',
    rating: 'Mostly False',
    url: 'https://factdesk.example/checks/whitmore-manufacturing-jobs',
    review_date: '2026-04-12T00:00:00Z',
    stale: false,
  });
  // The receipt is the lens's verified quote, sitting on the match's source.
  assert.equal(v.payload.sources[0]!.quote, quote);
  assert.equal(v.payload.sources[0]!.url, 'https://factdesk.example/checks/whitmore-manufacturing-jobs');
  assert.equal(llm.calls.length, 3, 'all three lenses still ran');
  rig.close();
});

test('no match: no prior_check on the verdict', async () => {
  const unmatched = { ...whitmoreClaim(), claim: 'Our county has the lowest property taxes in the region.' };
  const rig = build({ claim: unmatched, retriever: retriever(), panel: new RecordingPanel(), knownClaims: fixtureMatcher(), roster: ROSTER });
  rig.speak();
  await rig.track.settle();

  const [v] = verdicts(rig.events);
  assert.ok(v);
  assert.equal('prior_check' in v.payload, false);
  rig.close();
});

test('the best match sets prior_check; a stale one is marked stale', async () => {
  // Only the stale review survives when the fresh one is blocklisted: use a matcher
  // that returns just the old review.
  const matcher = fixtureMatcher();
  const [, stale] = await matcher.match({ claim: CLAIM, speaker_name: 'Dana Whitmore', event_date: EVENT_DATE });
  assert.ok(stale?.stale);
  const onlyStale: KnownClaimMatcher = { name: 'stale-only', match: async () => [stale!] };

  const rig = build({ retriever: retriever(), panel: new RecordingPanel(), knownClaims: onlyStale, roster: ROSTER });
  rig.speak();
  await rig.track.settle();

  assert.equal(verdicts(rig.events)[0]!.payload.prior_check?.stale, true);
  assert.equal(verdicts(rig.events)[0]!.payload.prior_check?.publisher, 'Second Desk');
  rig.close();
});

// ── claim_label ───────────────────────────────────────────────────────────────

test('the verdict carries the fast pass’s claim_label, or a word-boundary fallback', async () => {
  const withLabel = build({ retriever: retriever(), panel: new RecordingPanel() });
  withLabel.speak();
  await withLabel.track.settle();
  assert.equal(verdicts(withLabel.events)[0]!.payload.claim_label, 'Manufacturing jobs since 2022');
  withLabel.close();

  const { claim_label: _gone, ...noLabel } = whitmoreClaim();
  const fallback = build({
    claim: { ...noLabel, claim: 'The county executive balanced the budget for eight consecutive years without raising property taxes once.' },
    retriever: retriever(),
    panel: new RecordingPanel(),
  });
  fallback.speak();
  await fallback.track.settle();
  const label = verdicts(fallback.events)[0]!.payload.claim_label!;
  assert.ok(label.length <= 48 && label.endsWith('…'), label);
  fallback.close();
});

// ── Moderators by role, through the track ─────────────────────────────────────

test('the track gives the assembler the roster’s moderator ids: a moderator named Pat Lee is never the opponent', async () => {
  const roster: RosterEntry[] = [...ROSTER, { id: 'spk_OPP', name: 'Opp', role: 'participant', bound_diarization_id: null }];
  const windows: ClaimWindow[] = [];
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_MOD', clock, onSubscriberError: () => {} });
  const store = new DedupIndexStore(':memory:');
  const track = new VerdictTrack({
    evidenceBar: evidenceBarTreatingAsStrong(['stats.example', 'factdesk.example', 'seconddesk.example']),
    bus,
    fastPass: {
      async extract(w) {
        windows.push(w);
        return [];
      },
    },
    retriever: noEvidenceRetriever,
    panel: new RecordingPanel(),
    dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
    roster,
  });
  track.start();

  const say = (rosterId: string, label: string, ts: number): void => {
    clock.advanceTo(ts);
    bus.emit(
      'utterance',
      {
        text: `Line at ${ts}.`,
        speaker: { diarization_id: 1, roster_id: rosterId, label, binding: 'auto' },
        media_ts_start: ts,
        media_ts_end: ts + 1,
        asr_confidence: 0.95,
        low_confidence_spans: [],
        suppressed: false,
      },
      ts,
    );
  };
  say(MOD, 'Pat Lee', 1);
  say('spk_OPP', 'Opp', 2);
  say(WHITMORE, 'Whitmore', 3);
  say(WHITMORE, 'Whitmore', 4);
  await track.settle();

  const last = windows[windows.length - 1]!;
  assert.equal(last.dominant_label, 'Whitmore');
  assert.equal(last.opponent_label, 'Opp');
  assert.deepEqual(last.moderator_roster_ids, [MOD]);
  store.close();
});

test('a fact-check that does not name the claimant is evidence, never a "previously fact-checked" of this speaker', async () => {
  const matcher = fixtureMatcher();
  const [best] = await matcher.match({ claim: CLAIM, speaker_name: 'Dana Whitmore', event_date: EVENT_DATE });
  assert.ok(best);
  const unnamed: KnownClaimMatcher = { name: 'unnamed', match: async () => [{ ...best, claimant: null, speaker_match: 'unknown' as const }] };

  const rig = build({ retriever: retriever(), panel: new RecordingPanel(), knownClaims: unnamed, roster: ROSTER });
  rig.speak();
  await rig.track.settle();

  const [v] = verdicts(rig.events);
  assert.ok(v, 'the claim still aired');
  assert.equal('prior_check' in v.payload, false, 'no pill for an unnamed claimant');
  assert.ok(v.payload.sources.some((s) => s.url === best.url), 'the review is still among the sources');
  rig.close();
});
