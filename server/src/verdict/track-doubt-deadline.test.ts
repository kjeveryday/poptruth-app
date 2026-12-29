// ── Verdict track — doubtful transcript spans and the retrieval deadline ──────
//
// Real bus, real window assembler, real dedup index; the fast pass, retriever and panel
// are scripted. Names and lines are fictional.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, LowConfidenceSpan } from '../core/envelope.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import { DEFAULT_RETRIEVAL_DEADLINE_MS, DOUBT_MEMORY, VerdictTrack } from './track.ts';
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

const OKAFOR = 'spk_OKAFOR';
const SNIPPET = 'The county reported 4,200 permits issued in the year.';

/** Returns whatever claims the test queued, once per window, resolving ids from the window. */
class QueuedFastPass implements FastPass {
  #queue: Array<(window: ClaimWindow) => CandidateClaim[]> = [];
  queue(make: (window: ClaimWindow) => CandidateClaim[]): void {
    this.#queue.push(make);
  }
  async extract(window: ClaimWindow): Promise<CandidateClaim[]> {
    return this.#queue.shift()?.(window) ?? [];
  }
}

class CountingPanel implements VerificationPanel {
  runs: string[] = [];
  async run(claim: CandidateClaim): Promise<PanelResult> {
    this.runs.push(claim.claim);
    return {
      outcome: 'unanimous',
      verdict: 'TRUE',
      explanation: 'ok',
      lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' },
      confidence: 0.92,
      confidence_label: 'HIGH',
      dropped: false,
      receipts: [{ source_index: 0, quote: 'reported 4,200 permits' }],
    };
  }
}

function rig(retriever: Retriever, retrievalDeadlineMs?: number) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_DD', clock, onSubscriberError: () => {} });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const store = new DedupIndexStore(':memory:');
  const fastPass = new QueuedFastPass();
  const panel = new CountingPanel();
  const defects: VerdictDefect[] = [];
  const track = new VerdictTrack({
    evidenceBar: evidenceBarTreatingAsStrong(['county.example.gov']),
    bus,
    fastPass,
    retriever,
    panel,
    dedup: {
      checkDuplicate: (s, c, t) => store.check(s, c, t),
      record: (s, id, c, t) => store.record(s, id, c, t),
    },
    onDefect: (d) => defects.push(d),
    ...(retrievalDeadlineMs !== undefined ? { retrievalDeadlineMs } : {}),
  });
  track.start();

  let ts = 10;
  const say = (text: string, spans: LowConfidenceSpan[] = []): Envelope<'utterance'> => {
    ts += 5;
    clock.advanceTo(ts);
    return bus.emit(
      'utterance',
      {
        text,
        speaker: { diarization_id: 0, roster_id: OKAFOR, label: 'Okafor', binding: 'auto' },
        media_ts_start: ts,
        media_ts_end: ts + 3,
        asr_confidence: 0.9,
        low_confidence_spans: spans,
        suppressed: false,
      },
      ts,
    );
  };
  /** Three clear filler lines to finish a window of four around an utterance already said. */
  const fill = (n: number): void => {
    for (let i = 0; i < n; i++) say(`Clear filler line number ${i}.`);
  };

  return { bus, events, store, fastPass, panel, defects, track, say, fill };
}

const sourcedRetriever: Retriever & { calls: number } = {
  name: 'sourced',
  calls: 0,
  async retrieve() {
    this.calls++;
    return { sources: [{ url: 'https://county.example.gov/permits', publisher: 'county.example.gov', snippet: SNIPPET }], empty: false };
  },
};

function claimFrom(text: string, utteranceId: string): CandidateClaim {
  return {
    claim: text,
    provisional_verdict: 'UNVERIFIABLE',
    source_utterance_ids: [utteranceId],
    speaker_roster_id: OKAFOR,
    media_ts: 20,
  };
}

const unrated = (events: Envelope[]) => events.filter((e) => e.type === 'claim.unrated').map((e) => (e.payload as { reason: string; claim: string }));

// ── Doubtful words ────────────────────────────────────────────────────────────

describe('a claim that rests on a doubtful transcript span', () => {
  const TEXT = 'Okafor said the county issued 4,200 permits last year.';
  const numeralSpan = (): LowConfidenceSpan => {
    const start = TEXT.indexOf('4,200');
    return { start, end: start + 5, confidence: 0.41, kind: 'numeral' };
  };

  test('is dropped before retrieval: defect, claim.unrated doubtful_transcript, no search, no panel', async () => {
    sourcedRetriever.calls = 0;
    const r = rig(sourcedRetriever);
    const u = r.say(TEXT, [numeralSpan()]);
    r.fastPass.queue(() => [claimFrom('Okafor says the county issued 4,200 permits last year', u.id)]);
    r.fill(3);
    await r.track.settle();

    assert.deepEqual(unrated(r.events).map((x) => x.reason), ['doubtful_transcript']);
    assert.equal(r.events.filter((e) => e.type === 'verdict').length, 0);
    assert.equal(sourcedRetriever.calls, 0, 'nothing was searched for');
    assert.deepEqual(r.panel.runs, []);
    assert.equal(r.defects.length, 1);
    assert.equal(r.defects[0]?.kind, 'doubtful_transcript');
    assert.match(r.defects[0]!.detail, /"4,200", a numeral span/);
    assert.equal(r.track.stats.doubtful, 1);
    assert.equal(r.track.stats.dropped, 0, 'it is counted apart from claims dropped for lack of evidence');
  });

  test('does not reserve a dedup slot, so a clearer repeat of the claim is still checked', async () => {
    sourcedRetriever.calls = 0;
    const r = rig(sourcedRetriever);
    const doubtful = r.say(TEXT, [numeralSpan()]);
    r.fastPass.queue(() => [claimFrom('Okafor says the county issued 4,200 permits last year', doubtful.id)]);
    r.fill(3);
    await r.track.settle();

    const clear = r.say(TEXT); // said again, heard cleanly
    r.fastPass.queue(() => [claimFrom('Okafor says the county issued 4,200 permits last year', clear.id)]);
    r.fill(3);
    await r.track.settle();

    assert.equal(r.events.filter((e) => e.type === 'verdict').length, 1);
    assert.equal(sourcedRetriever.calls, 1);
  });

  test('a claim that does not contain the doubtful words proceeds, and so does an expected-name span', async () => {
    sourcedRetriever.calls = 0;
    const r = rig(sourcedRetriever);
    const u = r.say(TEXT, [numeralSpan(), { start: 0, end: 6, confidence: 0.5, kind: 'expected_name' }]);
    r.fastPass.queue(() => [claimFrom('Okafor said the county issued permits last year', u.id)]);
    r.fill(3);
    await r.track.settle();

    assert.equal(r.defects.length, 0);
    assert.equal(r.events.filter((e) => e.type === 'verdict').length, 1);

    const v = r.say(TEXT, [{ start: 0, end: 6, confidence: 0.5, kind: 'expected_name' }]);
    r.fastPass.queue(() => [claimFrom('Okafor says the county issued 4,200 permits in a year', v.id)]);
    r.fill(3);
    await r.track.settle();
    assert.equal(r.defects.length, 0, 'a doubtful roster name is not doubt about the figure');
  });

  test('only utterances with a doubtful span are remembered, and the memory is bounded', async () => {
    sourcedRetriever.calls = 0;
    const r = rig(sourcedRetriever);
    const first = r.say(TEXT, [numeralSpan()]);
    let last = first;
    for (let i = 0; i < DOUBT_MEMORY + 20; i++) last = r.say(TEXT, [numeralSpan()]);
    await r.track.settle();

    // The oldest doubtful utterance has been forgotten: its claim is no longer held back.
    // (A claim is checked seconds after its window, long before 200 newer doubtful lines.)
    r.fastPass.queue(() => [claimFrom('Okafor says the county issued 4,200 permits last year', first.id)]);
    r.fill(4);
    await r.track.settle();
    assert.equal(r.defects.length, 0, 'forgotten after DOUBT_MEMORY newer doubtful utterances');
    assert.equal(sourcedRetriever.calls, 1);

    // The newest is still remembered.
    r.fastPass.queue(() => [claimFrom('Okafor says the county issued 4,200 permits in the year', last.id)]);
    r.fill(4);
    await r.track.settle();
    assert.equal(r.defects.length, 1);
    assert.equal(r.defects[0]?.kind, 'doubtful_transcript');
  });
});

// ── The retrieval deadline ───────────────────────────────────────────────────

describe('the per-claim retrieval deadline', () => {
  test('the default is 8 s', () => {
    assert.equal(DEFAULT_RETRIEVAL_DEADLINE_MS, 8_000);
  });

  test('a retrieval that never returns is dropped no_evidence with a retrieval_error defect, and the track settles', async () => {
    const hung: Retriever = { name: 'hung', retrieve: () => new Promise(() => {}) };
    const r = rig(hung, 30);
    const u = r.say('Okafor says the county issued permits.');
    r.fastPass.queue(() => [claimFrom('The county issued permits', u.id)]);
    r.fill(3);

    await r.track.settle();

    assert.deepEqual(unrated(r.events).map((x) => x.reason), ['no_evidence']);
    assert.equal(r.events.filter((e) => e.type === 'verdict').length, 0);
    assert.deepEqual(r.panel.runs, []);
    const defect = r.defects.find((d) => d.kind === 'retrieval_error');
    assert.ok(defect, 'the timeout is a named defect, not a silent empty');
    assert.match(defect!.detail, /hung retrieval exceeded its 30 ms retrieval deadline/);
    assert.equal(r.track.stats.dropped, 1);
  });

  test('a result that arrives after the deadline is discarded', async () => {
    const late: Retriever = {
      name: 'late',
      retrieve: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ sources: [{ url: 'https://county.example.gov/p', publisher: 'p', snippet: SNIPPET }], empty: false }), 80),
        ),
    };
    const r = rig(late, 20);
    const u = r.say('Okafor says the county issued permits.');
    r.fastPass.queue(() => [claimFrom('The county issued permits', u.id)]);
    r.fill(3);
    await r.track.settle();
    await new Promise((resolve) => setTimeout(resolve, 100)); // let the late result land

    assert.deepEqual(unrated(r.events).map((x) => x.reason), ['no_evidence']);
    assert.deepEqual(r.panel.runs, [], 'the late sources were never used');
    assert.equal(r.events.filter((e) => e.type === 'verdict').length, 0);
  });

  test('one slow claim does not delay another: the fast claim airs while the slow one is still waiting', async () => {
    const mixed: Retriever = {
      name: 'mixed',
      retrieve: (query) =>
        query.claim.includes('slow')
          ? new Promise(() => {})
          : Promise.resolve({ sources: [{ url: 'https://county.example.gov/p', publisher: 'p', snippet: SNIPPET }], empty: false }),
    };
    const r = rig(mixed, 150);
    const u = r.say('Okafor says the county issued permits and also cut a backlog.');
    r.fastPass.queue(() => [claimFrom('The slow claim about a backlog', u.id), claimFrom('The fast claim about permits', u.id)]);
    r.fill(3);

    await r.track.settle();

    const order = r.events
      .filter((e) => e.type === 'verdict' || e.type === 'claim.unrated')
      .map((e) => (e.type === 'verdict' ? 'verdict:fast' : `unrated:${(e.payload as { reason: string }).reason}`));
    assert.deepEqual(order, ['verdict:fast', 'unrated:no_evidence'], 'the fast verdict came out first, ahead of the slow claim\'s deadline');
  });

  test('a retrieval inside the deadline is unaffected', async () => {
    sourcedRetriever.calls = 0;
    const r = rig(sourcedRetriever, 1_000);
    const u = r.say('Okafor says the county issued permits.');
    r.fastPass.queue(() => [claimFrom('The county issued permits', u.id)]);
    r.fill(3);
    await r.track.settle();
    assert.equal(r.events.filter((e) => e.type === 'verdict').length, 1);
    assert.equal(r.defects.length, 0);
  });
});
