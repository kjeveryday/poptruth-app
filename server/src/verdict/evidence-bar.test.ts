// ── The evidence bar ──────────────────────────────────────────────────────────
//
// The owner's rule (2026-10-14): a verdict airs only with two independent quoted sources, or one
// strong one (tier 1 or 2 in docs/source-allowlist.json). Shaped like the sixth run, where five of
// six verdicts aired on one quoted source. Fictional outlets on `.example` domains; the tier
// lookups use the real allowlist artifact, read for classification only.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, SourceRef } from '../core/envelope.ts';
import { glossaryInfo } from '../log/methodology.ts';
import { CLAIM_UNRATED_TEXT } from '../log/projection.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import { loadSourceAllowlist } from './allowlist.ts';
import { EVIDENCE_BAR, EvidenceBar, evidenceBarText, registrableDomain } from './evidence-bar.ts';
import { SourceScreen } from './independence.ts';
import { VerdictTrack } from './track.ts';
import type { CandidateClaim, ClaimWindow, FastPass, PanelResult, Retriever, VerificationPanel } from './types.ts';

const bar = new EvidenceBar(loadSourceAllowlist());

const quoted = (url: string, quote: string, over: Partial<SourceRef> = {}): SourceRef => ({
  url,
  publisher: new URL(url).hostname,
  snippet: `${quote} and more text.`,
  quote,
  ...over,
});

describe('what counts', () => {
  test('the sixth run\'s shape: one independent quoted source is thin, however strong the agreement', () => {
    const r = bar.check([
      quoted('https://citypaper.example/2026/08/debt', 'the program sought to retire up to $700 million'),
      { url: 'https://other.example/a', publisher: 'other.example', snippet: 'no quote here' },
    ]);
    assert.equal(r.passes, false);
    assert.equal(r.independent, 1);
    assert.equal(r.strong, 0);
  });

  test('two independent quoted sources clear it', () => {
    const r = bar.check([
      quoted('https://citypaper.example/2026/07/endorse', 'appeared alongside Brandt at a campaign event'),
      quoted('https://statewire.example/endorse', 'now has the backing of every living former governor'),
    ]);
    assert.equal(r.passes, true);
    assert.equal(r.independent, 2);
  });

  test('one strong source clears it: tier 1 (official record) or tier 2 (wire, fact-checker) from the artifact', () => {
    assert.equal(bar.check([quoted('https://www.bls.gov/news.release/cpi.htm', 'rose 3.1 percent over the last 12 months')]).passes, true);
    assert.equal(bar.check([quoted('https://apnews.com/article/abc', 'the county retired debt worth far less than announced')]).passes, true);
  });

  test('a tier-3 news organisation on the list is not strong on its own', () => {
    assert.equal(bar.isStrong({ url: 'https://www.npr.org/2026/08/01/story' }), false);
    assert.equal(bar.check([quoted('https://www.npr.org/2026/08/01/story', 'the county retired debt worth far less')]).passes, false);
  });

  test('a tier the source already carries (allowlist mode) is used as it stands', () => {
    assert.equal(bar.isStrong({ url: 'https://statewire.example/a', tier: 2 }), true);
    assert.equal(bar.isStrong({ url: 'https://statewire.example/a', tier: 3 }), false);
    assert.equal(bar.isStrong({ url: 'https://county.example/a', tier: 4 }), false);
  });

  test('a strong source without a quote counts for nothing', () => {
    const r = bar.check([
      { url: 'https://www.bls.gov/cpi', publisher: 'bls.gov', snippet: 'unquoted' },
      quoted('https://citypaper.example/a', 'the program sought to retire up to $700 million'),
    ]);
    assert.equal(r.passes, false);
    assert.equal(r.strong, 0);
  });

  test('two pages of one publisher are one source (registrable domain)', () => {
    const r = bar.check([
      quoted('https://news.citypaper.example/a', 'appeared alongside Brandt at a campaign event'),
      quoted('https://www.citypaper.example/b', 'now has the backing of every living former governor'),
    ]);
    assert.equal(r.independent, 1);
    assert.equal(r.passes, false);
    assert.equal(registrableDomain('www.bbc.co.uk'), 'bbc.co.uk');
    assert.equal(registrableDomain('news.citypaper.example'), 'citypaper.example');
    assert.equal(registrableDomain('citypaper.example'), 'citypaper.example');
  });

  test('syndication: the same quote text at two domains is one source', () => {
    const words = 'Brandt was ranked the most effective member of the delegation';
    const r = bar.check([quoted('https://citypaper.example/a', words), quoted('https://reprint.example/b', `${words.toUpperCase()}`)]);
    assert.equal(r.independent, 1);
    assert.equal(r.passes, false);
    // A shorter cut of the same passage is the same text too.
    const cut = bar.check([quoted('https://citypaper.example/a', words), quoted('https://reprint.example/b', 'the most effective member of the delegation')]);
    assert.equal(cut.independent, 1);
  });

  test('self-reported and interested sources never count, even with a quote', () => {
    const r = bar.check([
      quoted('https://citypaper.example/a', 'appeared alongside Brandt at a campaign event'),
      quoted('https://brandtforsenate.example/a', 'the most effective member of the delegation', { interested: true }),
      quoted('https://magazine.example/interview', 'I was ranked the most effective member', { self_reported: true }),
    ]);
    assert.equal(r.independent, 1);
    assert.equal(r.passes, false);
  });

  test('a disputing headline counts as a quote', () => {
    const r = bar.check([
      quoted('https://citypaper.example/a', 'the county retired debt worth far less than announced'),
      quoted('https://desk.example/b', "Calloway Falsely Claims She 'Erased' $700 Million in Medical Debt", {
        title: "Calloway Falsely Claims She 'Erased' $700 Million in Medical Debt",
        quote_is_title: true,
        title_disputes_claimant: true,
      }),
    ]);
    assert.equal(r.independent, 2);
    assert.equal(r.passes, true);
  });
});

describe('interview pieces are the claimant\'s platform', () => {
  const ROSTER: RosterEntry[] = [
    { id: 'spk_BRA', name: 'Brandt', full_name: 'Ellis Brandt', role: 'participant', bound_diarization_id: 1 },
    { id: 'spk_CAL', name: 'Calloway', full_name: 'Dana Calloway', role: 'participant', bound_diarization_id: 2 },
  ];
  const screen = new SourceScreen({ roster: ROSTER });
  const claim = 'Brandt was named the most effective lawmaker in the state delegation';
  const mark = (title: string, url = 'https://weekly.example/2026/07/brandt') =>
    screen.screen({ claim, speaker_roster_id: 'spk_BRA' }, [
      {
        url,
        publisher: 'weekly.example',
        title,
        // Third person, no reporting verb: what the sixth run's interview excerpt looked like.
        snippet: 'Brandt was ranked by a university lawmaking project as the most effective member of the state delegation.',
      },
    ]).sources[0]!;

  test('the sixth run\'s shape: "Exclusive: <Name> on <topic>" with a third-person excerpt is self-reported', () => {
    assert.equal(mark('Exclusive: Ellis Brandt on standing up to the chaos in Washington').self_reported, true);
  });

  test('other interview headlines and addresses', () => {
    for (const title of [
      'Interview: Ellis Brandt on trade and jobs',
      'Q&A with Ellis Brandt',
      'Ellis Brandt, the state\'s senior House member, discusses the race',
      'In conversation with Ellis Brandt',
    ]) {
      assert.equal(mark(title).self_reported, true, title);
    }
    assert.equal(mark('Midterm notes', 'https://weekly.example/interviews/ellis-brandt').self_reported, true);
  });

  test('a report about the claimant is not an interview', () => {
    for (const title of [
      'Brandt ranked most effective in delegation, study finds',
      'Why Brandt keeps winning in the suburbs',
      'Calloway on the attack against Brandt', // an interview with someone else, if anything
      'An interview with Calloway about Brandt\'s record',
    ]) {
      assert.equal(mark(title).self_reported, undefined, title);
    }
  });
});

describe('through the track', () => {
  const claimText = 'Brandt won a seat held by the other party in 2018';
  class OneClaim implements FastPass {
    #done = false;
    async extract(_w: ClaimWindow): Promise<CandidateClaim[]> {
      if (this.#done) return [];
      this.#done = true;
      return [{ claim: claimText, provisional_verdict: 'TRUE', source_utterance_ids: ['evt_SRC'], speaker_roster_id: 'spk_BRA', media_ts: 12 }];
    }
  }
  const panelCiting = (indexes: number[]): VerificationPanel => ({
    async run(_c, sources): Promise<PanelResult> {
      return {
        outcome: 'unanimous',
        verdict: 'SUBSTANTIALLY TRUE',
        explanation: 'holds',
        lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' },
        confidence: 0.92,
        confidence_label: 'HIGH',
        dropped: false,
        receipts: indexes.map((i) => ({ source_index: i, quote: sources[i]!.snippet!.slice(0, 40) })),
      };
    },
  });
  const retriever: Retriever = {
    name: 'two',
    async retrieve() {
      return {
        sources: [
          { url: 'https://citypaper.example/2026/a', publisher: 'citypaper.example', snippet: 'Brandt won a seat held by the other party in 2018 and kept it.' },
          { url: 'https://statewire.example/b', publisher: 'statewire.example', snippet: 'The 2018 race flipped a district the other party had held for years.' },
        ],
        empty: false,
      };
    },
  };

  async function run(panel: VerificationPanel) {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_EB', clock, onSubscriberError: () => {} });
    const events: Envelope[] = [];
    bus.onAll((e) => events.push(e));
    const store = new DedupIndexStore(':memory:');
    // No evidenceBar given: the track builds the real one from docs/source-allowlist.json.
    const track = new VerdictTrack({
      bus,
      fastPass: new OneClaim(),
      retriever,
      panel,
      dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
    });
    track.start();
    for (let i = 0; i < 4; i++) {
      clock.advanceTo(10 + i * 5);
      bus.emit(
        'utterance',
        {
          text: `${claimText}, line ${i}.`,
          speaker: { diarization_id: 1, roster_id: 'spk_BRA', label: 'Brandt', binding: 'auto' },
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
    return { events, stats: track.stats };
  }

  test('one quoted source: claim.unrated thin_evidence, and no verdict', async () => {
    const { events, stats } = await run(panelCiting([0]));
    assert.equal(events.filter((e) => e.type === 'verdict').length, 0);
    const unrated = events.find((e) => e.type === 'claim.unrated');
    assert.equal((unrated?.payload as { reason: string }).reason, 'thin_evidence');
    assert.equal(stats.thin_evidence, 1);
    const stage = events.filter((e) => e.type === 'pipeline.stage').map((e) => (e.payload as { detail: string }).detail);
    assert.ok(stage.some((d) => /thin evidence \(1 independent quoted source, 0 strong\)/.test(d)), stage.join(' | '));
  });

  test('two independent quoted sources: the verdict airs', async () => {
    const { events, stats } = await run(panelCiting([0, 1]));
    assert.equal(events.filter((e) => e.type === 'verdict').length, 1);
    assert.equal(stats.thin_evidence, 0);
  });
});

describe('the bar is published where viewers can read it', () => {
  test('the log has a reason for it', () => {
    assert.match(CLAIM_UNRATED_TEXT.thin_evidence, /independent sources/);
    assert.ok(glossaryInfo().unrated_reasons.includes(CLAIM_UNRATED_TEXT.thin_evidence));
  });

  test('the methodology glossary states the bar from the same numbers the code uses', () => {
    const text = glossaryInfo().evidence_bar;
    assert.equal(text, evidenceBarText());
    assert.equal(EVIDENCE_BAR.min_independent_sources, 2);
    assert.match(text, /at least two independent sources/);
    assert.match(text, /at least one strong source/);
    assert.match(text, /official record/);
    assert.match(text, /wire service or certified fact-checker/);
  });
});
