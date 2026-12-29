// ── Several quotes per lens ───────────────────────────────────────────────────
//
// A lens may cite up to three sources (its first citation plus MAX_MORE_EVIDENCE more), each gated
// exactly like the first. Without it, three lenses agreeing on one best source left a claim two
// outlets corroborate with one receipt, and the evidence bar left it unrated. Fictional outlets.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, SourceRef, Verdict } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import {
  computePanelOutcome,
  MAX_MORE_EVIDENCE,
  MAX_RECEIPTS,
  REFUTE_LENS_SYSTEM_PROMPT,
  SonnetVerificationPanel,
  verifyLensCitations,
} from './panel.ts';
import { VerdictTrack } from './track.ts';
import { PANEL_LENSES, type CandidateClaim, type ClaimWindow, type FastPass, type LensResult, type PanelLens, type VerdictDefect } from './types.ts';

const CLAIM = 'Brandt won a seat held by the other party in 2018';
const src = (url: string, snippet: string, over: Partial<SourceRef> = {}): SourceRef => ({ url, publisher: new URL(url).hostname, snippet, ...over });

const SOURCES: SourceRef[] = [
  src('https://citypaper.example/2026/a', 'Brandt won a seat held by the other party in 2018 and has held it since.'),
  src('https://statewire.example/b', 'The 2018 race flipped a district the other party had held for a decade.'),
  src('https://www.citypaper.example/2025/c', 'In 2018 Brandt took the suburban seat from the incumbent party.'),
  src('https://reprint.example/d', 'Brandt won a seat held by the other party in 2018 and has held it since.'),
  src('https://brandt2026.example/about', 'I flipped this seat in 2018 and never looked back.', { self_reported: true, interested: true }),
  src('https://almanac.example/e', 'The district changed hands in the 2018 midterm elections, the almanac records.'),
];

const cite = (n: number) => ({ source: n, quote: SOURCES[n - 1]!.snippet!.slice(0, 40).replace(/\s\S*$/, '') });

describe('verifyLensCitations: each citation gated like the first', () => {
  test('a first citation and two more become three receipts, in order', () => {
    const r = verifyLensCitations('sourcing', { evidence_source: 1, evidence_quote: cite(1).quote, more_evidence: [cite(2), cite(6)] }, SOURCES, CLAIM, () => {});
    assert.deepEqual(r.map((x) => x.source_index), [0, 1, 5]);
  });

  test(`at most ${MAX_MORE_EVIDENCE} further citations are read`, () => {
    const r = verifyLensCitations('sourcing', { evidence_source: 1, evidence_quote: cite(1).quote, more_evidence: [cite(2), cite(3), cite(6)] }, SOURCES, CLAIM, () => {});
    assert.equal(r.length, 1 + MAX_MORE_EVIDENCE);
    assert.deepEqual(r.map((x) => x.source_index), [0, 1, 2]);
  });

  test('a further citation that fails the gate is discarded and logged; the others stand', () => {
    const defects: VerdictDefect[] = [];
    const r = verifyLensCitations(
      'refute',
      {
        evidence_source: 1,
        evidence_quote: cite(1).quote,
        more_evidence: [
          { source: 5, quote: 'I flipped this seat in 2018' }, // self-reported
          { source: 2, quote: 'a paraphrase that is not in the excerpt' },
        ],
      },
      SOURCES,
      CLAIM,
      (d) => defects.push(d),
    );
    assert.deepEqual(r.map((x) => x.source_index), [0]);
    assert.equal(defects.length, 2);
    assert.ok(defects.every((d) => d.kind === 'quote_unverified'));
  });

  test('a second quote from a source already cited is not a second receipt', () => {
    const r = verifyLensCitations('sourcing', { evidence_source: 1, evidence_quote: cite(1).quote, more_evidence: [{ source: 1, quote: 'has held it since' }] }, SOURCES, CLAIM, () => {});
    assert.equal(r.length, 1);
  });

  test('odd items, or an odd field, are skipped without costing anything', () => {
    for (const more of [[{ source: '2', quote: 5 }, null, 'x'], 'not an array', undefined]) {
      const r = verifyLensCitations('sourcing', { evidence_source: 1, evidence_quote: cite(1).quote, more_evidence: more }, SOURCES, CLAIM, () => {});
      assert.equal(r.length, 1);
    }
  });

  test('only further citations, no first one: they still count', () => {
    const r = verifyLensCitations('sourcing', { evidence_source: 0, evidence_quote: '', more_evidence: [cite(2)] }, SOURCES, CLAIM, () => {});
    assert.deepEqual(r.map((x) => x.source_index), [1]);
  });
});

describe('combining the lenses', () => {
  const lens = (l: PanelLens, verdict: Verdict, cites: number[]): LensResult => ({
    lens: l,
    verdict,
    reasoning: l,
    errored: false,
    receipts: cites.map((n) => ({ source_index: n - 1, quote: cite(n).quote })),
  });
  const combine = (results: LensResult[]) =>
    computePanelOutcome({ provisionalVerdict: 'TRUE', lensResults: results, sourcesEmpty: false, claim: CLAIM, sources: SOURCES }).receipts!.map((r) => r.source_index + 1);

  test('the sixth run\'s shape: all three lenses lead with one source, one adds a second outlet', () => {
    assert.deepEqual(combine([lens('refute', 'TRUE', [1]), lens('sourcing', 'TRUE', [1, 2]), lens('framing', 'TRUE', [1])]), [1, 2]);
  });

  test('every lens\'s first citation comes before anyone\'s further ones', () => {
    assert.deepEqual(combine([lens('refute', 'TRUE', [2, 6]), lens('sourcing', 'TRUE', [1, 6]), lens('framing', 'TRUE', [6])]), [1, 2, 6]);
  });

  test('one publisher counts once: a second page of the same registrable domain is dropped', () => {
    // Sourcing leads, so its www.citypaper page is kept and refute's citypaper page is the duplicate.
    assert.deepEqual(combine([lens('refute', 'TRUE', [1]), lens('sourcing', 'TRUE', [3, 2]), lens('framing', 'TRUE', [1])]), [3, 2]);
  });

  test('the same passage at another site (syndication) is dropped', () => {
    assert.deepEqual(combine([lens('refute', 'TRUE', [4]), lens('sourcing', 'TRUE', [1]), lens('framing', 'TRUE', [1])]), [1]);
  });

  test('a dissenting lens\'s citations are not receipts for the aired verdict', () => {
    assert.deepEqual(combine([lens('refute', 'FALSE', [2, 6]), lens('sourcing', 'TRUE', [1]), lens('framing', 'TRUE', [1])]), [1]);
  });

  test(`at most ${MAX_RECEIPTS} receipts`, () => {
    const many: SourceRef[] = Array.from({ length: 9 }, (_, i) => src(`https://outlet${i}.example/a`, `Outlet ${i} reports that the seat changed hands in the 2018 election.`));
    const l = (name: PanelLens, ns: number[]): LensResult => ({ lens: name, verdict: 'TRUE', reasoning: name, errored: false, receipts: ns.map((n) => ({ source_index: n, quote: many[n]!.snippet! })) });
    const r = computePanelOutcome({ provisionalVerdict: 'TRUE', lensResults: [l('refute', [0, 1, 2]), l('sourcing', [3, 4, 5]), l('framing', [6, 7, 8])], sourcesEmpty: false, sources: many });
    assert.equal(r.receipts!.length, MAX_RECEIPTS);
    // First citations first (sourcing, refute, framing), then the next round.
    assert.deepEqual(r.receipts!.map((x) => x.source_index), [3, 0, 6, 4]);
  });
});

describe('the lens is asked for it, and told not to pad', () => {
  test('schema and prompt', async () => {
    const fake = new FakeLlmClient(PANEL_LENSES.map(() => ({ type: 'success' as const, data: { verdict: 'TRUE', reasoning: 'r', evidence_source: 1, evidence_quote: cite(1).quote, more_evidence: [cite(2)], unsupported_part: '' } })));
    const result = await new SonnetVerificationPanel(fake).run(
      { claim: CLAIM, provisional_verdict: 'TRUE', source_utterance_ids: ['evt_1'], speaker_roster_id: 'spk_BRA', media_ts: 1 },
      SOURCES,
    );
    assert.deepEqual(result.receipts!.map((r) => r.source_index), [0, 1]);
    const schema = fake.calls[0]!.outputSchema.schema as { required: string[]; properties: Record<string, Record<string, unknown>> };
    assert.ok(schema.required.includes('more_evidence'));
    assert.equal(schema.properties['more_evidence']!['type'], 'array');
    assert.equal('maxItems' in schema.properties['more_evidence']!, false, 'structured outputs reject maxItems on arrays');
    assert.match(REFUTE_LENS_SYSTEM_PROMPT, /"more_evidence"/);
    assert.match(REFUTE_LENS_SYSTEM_PROMPT, /Never pad/);
    assert.match(REFUTE_LENS_SYSTEM_PROMPT, /different publisher/);
    assert.ok(fake.calls.every((c) => c.maxTokens === 1536));
  });
});

describe('through the track, with the real evidence bar', () => {
  class OneClaim implements FastPass {
    #done = false;
    async extract(_w: ClaimWindow): Promise<CandidateClaim[]> {
      if (this.#done) return [];
      this.#done = true;
      return [{ claim: CLAIM, provisional_verdict: 'TRUE', source_utterance_ids: ['evt_SRC'], speaker_roster_id: 'spk_BRA', media_ts: 12 }];
    }
  }

  async function run(sourcingMore: Array<{ source: number; quote: string }>) {
    const lensData = (l: PanelLens) => ({
      verdict: 'SUBSTANTIALLY TRUE',
      reasoning: 'holds',
      evidence_source: 1,
      evidence_quote: cite(1).quote,
      more_evidence: l === 'sourcing' ? sourcingMore : [],
      unsupported_part: '',
    });
    const fake = new FakeLlmClient(PANEL_LENSES.map((l) => ({ type: 'success' as const, data: lensData(l) })));
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_ME', clock, onSubscriberError: () => {} });
    const events: Envelope[] = [];
    bus.onAll((e) => events.push(e));
    const store = new DedupIndexStore(':memory:');
    const track = new VerdictTrack({
      bus,
      fastPass: new OneClaim(),
      retriever: { name: 'fixed', retrieve: async () => ({ sources: SOURCES, empty: false }) },
      panel: new SonnetVerificationPanel(fake),
      dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
    });
    track.start();
    for (let i = 0; i < 4; i++) {
      clock.advanceTo(10 + i * 5);
      bus.emit(
        'utterance',
        {
          text: `${CLAIM}, line ${i}.`,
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
    return events;
  }

  test('a second outlet cited by one lens lets the claim clear the bar and air', async () => {
    const events = await run([cite(2)]);
    const v = events.find((e) => e.type === 'verdict');
    assert.ok(v, 'aired');
    const quoted = (v.payload as { sources: SourceRef[] }).sources.filter((s) => s.quote);
    assert.deepEqual(quoted.map((s) => new URL(s.url).hostname).sort(), ['citypaper.example', 'statewire.example']);
  });

  test('the same claim with only the shared source stays unrated', async () => {
    const events = await run([]);
    assert.equal(events.filter((e) => e.type === 'verdict').length, 0);
    assert.equal((events.find((e) => e.type === 'claim.unrated')!.payload as { reason: string }).reason, 'thin_evidence');
  });

  test('padding with a syndicated copy or a second page of the same paper does not clear it', async () => {
    for (const more of [[cite(4)], [cite(3)]]) {
      const events = await run(more);
      assert.equal(events.filter((e) => e.type === 'verdict').length, 0, JSON.stringify(more));
    }
  });
});
