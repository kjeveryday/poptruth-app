// ── Allowlist mode through the retrievers and the track ───────────────────────
//
// Fictional domains. What is pinned: the provider is told the right thing, and, whatever
// the provider returns, nothing off-policy reaches the panel; the tier travels with the
// source; the cost of the list is counted and surfaces as `off_allowlist`.

import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, SourceRef } from '../core/envelope.ts';
import { FakeLlmClient, type ScriptedSearchResponse } from '../llm/index.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import type { KnownClaimMatch, KnownClaimMatcher } from '../factcheck/types.ts';
import { loadSourceAllowlist, SourcePolicy } from './allowlist.ts';
import { loadSourceBlocklist } from './blocklist.ts';
import {
  ALLOWED_DOMAINS_API_LIMIT,
  buildNativeSearchResult,
  buildRetrievalResult,
  NativeSearchRetriever,
  searchDomainScope,
  SerperRetriever,
  type RawSerperResponse,
} from './retrieval.ts';
import { VerdictTrack, withReceipts } from './track.ts';
import type { CandidateClaim, ClaimWindow, FastPass, PanelResult, Retriever, VerificationPanel } from './types.ts';

const blocklist = loadSourceBlocklist();

const LIST = {
  version: '9.0.0',
  status: 'DRAFT',
  tiers: [
    { tier: 1, name: 'primary', criterion: 'A statistics office publishing its own record, any government.' },
    { tier: 2, name: 'wire', criterion: 'A wire service or a verified fact-checker.' },
    { tier: 3, name: 'news', criterion: 'Reported news with corrections and a news/opinion separation.', excluded_path_segments: ['opinion'] },
  ],
  domains: [
    { domain: 'statsoffice.example', tier: 1 },
    { domain: 'wireservice.example', tier: 2 },
    { domain: 'dailyledger.example', tier: 3 },
  ],
};

function allowlistPolicy(declared: string[] = [], list: unknown = LIST): SourcePolicy {
  const dir = mkdtempSync(join(tmpdir(), 'allowlist-retrieval-'));
  const path = join(dir, 'list.json');
  writeFileSync(path, JSON.stringify(list));
  return new SourcePolicy(blocklist, loadSourceAllowlist(path), declared);
}

const query = { claim: 'Unemployment fell to 3.1 percent last month.' };

describe('Serper results under an allowlist', () => {
  const raw: RawSerperResponse = {
    answerBox: { answer: '3.1', snippet: 'Rate was 3.1.', link: 'https://offlist-answers.example/a' },
    knowledgeGraph: { title: 'Rate', description: 'A rate.', descriptionLink: 'https://www.statsoffice.example/kg' },
    organic: [
      { link: 'https://forum-site.example/t/1', title: 'a', snippet: 'off list' },
      { link: 'https://www.statsoffice.example/table/1', title: 'b', snippet: 'The rate was 4.1 percent.' },
      { link: 'https://reddit.com/r/x', title: 'c', snippet: 'blocked' },
      { link: 'https://dailyledger.example/opinion/x', title: 'd', snippet: 'opinion page' },
      { link: 'https://dailyledger.example/news/y', title: 'e', snippet: 'A news report.' },
      { link: 'https://another-offlist.example/z', title: 'f', snippet: 'off list too' },
    ],
  };

  test('only listed sources survive, each carries its tier, and the off-list ones are counted', () => {
    const r = buildRetrievalResult(raw, query, allowlistPolicy());
    assert.deepEqual(r.sources.map((s) => [new URL(s.url).host, s.tier]), [
      ['www.statsoffice.example', 1], // knowledge graph
      ['www.statsoffice.example', 1],
      ['dailyledger.example', 3],
    ]);
    // answer box + forum + opinion page + another = 4 off-list; reddit is blocked, not off-list
    assert.equal(r.off_list_discarded, 4);
    assert.equal(r.empty, false);
  });

  test('the blocklist is not counted as the list\'s cost', () => {
    const r = buildRetrievalResult({ organic: [{ link: 'https://reddit.com/r/x', snippet: 's' }] }, query, allowlistPolicy());
    assert.equal(r.off_list_discarded, 0);
    assert.equal(r.empty, true);
  });

  test('blocklist mode is unchanged: no tier on a source, no off-list count', () => {
    const r = buildRetrievalResult(raw, query, new SourcePolicy(blocklist));
    assert.ok(r.sources.length > 0);
    assert.equal(r.sources.some((s) => s.tier !== undefined), false);
    assert.equal('off_list_discarded' in r, false);
    const plain = buildRetrievalResult(raw, query, blocklist);
    assert.deepEqual(plain.sources, r.sources, 'a bare blocklist and a policy without an allowlist agree');
  });

  test('SOURCES_KEPT applies AFTER the list: four listed sources survive even if ten off-list ones came first', () => {
    const many: RawSerperResponse = {
      organic: [
        ...Array.from({ length: 10 }, (_, i) => ({ link: `https://offlist-${i}.example/x`, snippet: 's' })),
        ...Array.from({ length: 6 }, (_, i) => ({ link: `https://statsoffice.example/t/${i}`, snippet: `row ${i}` })),
      ],
    };
    const r = buildRetrievalResult(many, query, allowlistPolicy());
    assert.equal(r.sources.length, 4);
    assert.equal(r.off_list_discarded, 10);
  });

  test('SerperRetriever asks for numResults, defaults to 10, and applies the list to what comes back', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(raw), { status: 200 });
    }) as typeof fetch;
    const policy = allowlistPolicy();
    const wide = await new SerperRetriever({ apiKey: 'k', blocklist: policy, fetchImpl, numResults: 20 }).retrieve(query);
    await new SerperRetriever({ apiKey: 'k', blocklist: policy, fetchImpl }).retrieve(query);
    assert.deepEqual(bodies.map((b) => b['num']), [20, 10]);
    assert.ok(!('site' in bodies[0]!) && !String(bodies[0]!['q']).includes('site:'), 'the list is not sent as site: terms');
    assert.equal(wide.sources.length, 3);
  });
});

describe('native web search under an allowlist', () => {
  const cite = (url: string, text: string) => ({ url, cited_text: text });
  const search = (...citations: Array<{ url: string; cited_text: string }>): ScriptedSearchResponse => ({
    type: 'success',
    evidence: { results: citations.map((c) => ({ url: c.url })), citations },
  });

  test('allowlist mode sends allowed_domains ONLY (the tool takes one or the other)', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch(search());
    await new NativeSearchRetriever({ llm: fake, blocklist: allowlistPolicy(['riverbend-courier.example']) }).retrieve(query);
    const web = fake.searchCalls[0]!.webSearch;
    assert.equal(web.blockedDomains, undefined, 'no blocked_domains alongside allowed_domains');
    assert.deepEqual([...web.allowedDomains!].sort(), ['dailyledger.example', 'riverbend-courier.example', 'statsoffice.example', 'wireservice.example']);
  });

  test('blocklist mode still sends blocked_domains only', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch(search());
    await new NativeSearchRetriever({ llm: fake, blocklist: new SourcePolicy(blocklist) }).retrieve(query);
    const web = fake.searchCalls[0]!.webSearch;
    assert.equal(web.allowedDomains, undefined);
    assert.equal(web.blockedDomains!.length, blocklist.entries.length);
  });

  test('whatever the API returns, the post-filter drops what is off the list and counts it', async () => {
    const fake = new FakeLlmClient();
    fake.pushSearch(
      search(
        cite('https://sneaked-in.example/a', 'The rate was 3.1 percent.'),
        cite('https://statsoffice.example/t', 'The rate was 4.1 percent.'),
        cite('https://reddit.com/r/x', 'blocked, and not on the list either way'),
        cite('https://dailyledger.example/opinion/p', 'An opinion.'),
      ),
    );
    const r = await new NativeSearchRetriever({ llm: fake, blocklist: allowlistPolicy() }).retrieve(query);
    assert.deepEqual(r.sources.map((s) => [new URL(s.url).host, s.tier]), [['statsoffice.example', 1]]);
    assert.equal(r.off_list_discarded, 2);
  });

  test('buildNativeSearchResult with no evidence says zero were discarded in allowlist mode', () => {
    assert.deepEqual(buildNativeSearchResult(undefined, query, allowlistPolicy()), { sources: [], empty: true, off_list_discarded: 0 });
    assert.deepEqual(buildNativeSearchResult(undefined, query, blocklist), { sources: [], empty: true });
  });

  test('a list longer than the assumed API limit goes out unscoped, with a warning, and is still enforced afterwards', () => {
    const long = {
      ...LIST,
      domains: Array.from({ length: ALLOWED_DOMAINS_API_LIMIT + 1 }, (_, i) => ({ domain: `agency-${i}.example`, tier: 1 })),
    };
    const warn = mock.method(console, 'warn', () => {});
    try {
      const p = allowlistPolicy([], long);
      assert.deepEqual(searchDomainScope(p), {});
      assert.deepEqual(searchDomainScope(p), {});
      assert.ok(warn.mock.callCount() <= 1, 'one warning, not one per claim');
      assert.equal(p.admit('https://other.example/x').admitted, false, 'the post-filter still applies');
      assert.equal(p.admit('https://agency-7.example/x').admitted, true);
    } finally {
      warn.mock.restore();
    }
    assert.ok(Array.isArray(searchDomainScope(allowlistPolicy()).allowedDomains));
  });
});

// ── The track ─────────────────────────────────────────────────────────────────

const CAL = 'spk_CAL';
class OneClaim implements FastPass {
  #done = false;
  async extract(_w: ClaimWindow): Promise<CandidateClaim[]> {
    if (this.#done) return [];
    this.#done = true;
    return [{ claim: 'The rate fell to 3.1 percent.', provisional_verdict: 'TRUE', source_utterance_ids: ['e'], speaker_roster_id: CAL, media_ts: 5 }];
  }
}

function build(retriever: Retriever, panel: VerificationPanel, extra: Partial<ConstructorParameters<typeof VerdictTrack>[0]> = {}) {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_AL', clock, onSubscriberError: () => {} });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const store = new DedupIndexStore(':memory:');
  const track = new VerdictTrack({
    bus,
    fastPass: new OneClaim(),
    retriever,
    panel,
    dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
    windowMaxWaitMs: 0,
    ...extra,
  });
  track.start();
  for (let i = 0; i < 4; i++) {
    clock.advanceTo(10 + i * 5);
    bus.emit(
      'utterance',
      {
        text: `Line ${i}.`,
        speaker: { diarization_id: 1, roster_id: CAL, label: 'Cal', binding: 'auto' },
        media_ts_start: 10 + i * 5,
        media_ts_end: 13 + i * 5,
        asr_confidence: 0.95,
        low_confidence_spans: [],
        suppressed: false,
      },
      10 + i * 5,
    );
  }
  return { track, events, close: () => store.close() };
}

const unrated = (events: Envelope[]) => events.filter((e): e is Envelope<'claim.unrated'> => e.type === 'claim.unrated');

const panelNeverRuns: VerificationPanel = {
  run: async () => {
    throw new Error('the panel must not run');
  },
};

describe('coverage is visible', () => {
  test('nothing usable ONLY because of the list: unrated off_allowlist, counted', async () => {
    const retriever: Retriever = { name: 'stub', retrieve: async () => ({ sources: [], empty: true, off_list_discarded: 3 }) };
    const rig = build(retriever, panelNeverRuns);
    await rig.track.settle();
    assert.deepEqual(unrated(rig.events).map((e) => e.payload.reason), ['off_allowlist']);
    assert.equal(rig.track.stats.off_list_discarded, 3);
    assert.equal(rig.track.stats.off_allowlist_unrated, 1);
    assert.ok(rig.events.some((e) => e.type === 'pipeline.stage' && /nothing on the allowlist \(3 results off-list\)/.test((e.payload as { detail: string }).detail)));
    rig.close();
  });

  test('the web simply having nothing stays no_evidence, even in allowlist mode', async () => {
    const retriever: Retriever = { name: 'stub', retrieve: async () => ({ sources: [], empty: true, off_list_discarded: 0 }) };
    const rig = build(retriever, panelNeverRuns);
    await rig.track.settle();
    assert.deepEqual(unrated(rig.events).map((e) => e.payload.reason), ['no_evidence']);
    assert.equal(rig.track.stats.off_allowlist_unrated, 0);
    rig.close();
  });

  test('some results kept, some discarded: the panel runs and the discards are still counted', async () => {
    const kept: SourceRef = { url: 'https://statsoffice.example/t', publisher: 'p', snippet: 'The rate was 3.1 percent.', tier: 1 };
    const retriever: Retriever = { name: 'stub', retrieve: async () => ({ sources: [kept], empty: false, off_list_discarded: 5 }) };
    let ran = 0;
    const panel: VerificationPanel = {
      run: async (): Promise<PanelResult> => {
        ran++;
        return {
          outcome: 'unanimous',
          verdict: 'TRUE',
          explanation: 'x',
          lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' },
          confidence: 0.92,
          confidence_label: 'HIGH',
          dropped: false,
          receipts: [{ source_index: 0, quote: 'The rate was 3.1 percent.' }],
        };
      },
    };
    const rig = build(retriever, panel);
    await rig.track.settle();
    assert.equal(ran, 1);
    assert.equal(rig.track.stats.off_list_discarded, 5);
    assert.equal(rig.track.stats.off_allowlist_unrated, 0);
    const v = rig.events.find((e): e is Envelope<'verdict'> => e.type === 'verdict')!;
    assert.equal(v.payload.sources[0]!.tier, 1, 'the tier is on the aired source');
    rig.close();
  });
});

describe('receipts are ranked by tier', () => {
  const s = (name: string, tier?: 1 | 2 | 3 | 4): SourceRef => ({ url: `https://${name}.example/`, publisher: name, snippet: name, ...(tier ? { tier } : {}) });

  test('primary record before wire/fact-check before news before declared; the lens order only breaks ties', () => {
    const sources = [s('news', 3), s('declared', 4), s('wire', 2), s('record', 1), s('news2', 3)];
    // Lens priority order handed in: news, declared, wire, record, news2.
    const out = withReceipts(sources, sources.map((_, i) => ({ source_index: i, quote: `q${i}` })));
    assert.deepEqual(out.map((x) => x.publisher), ['record', 'wire', 'news', 'news2', 'declared']);
    assert.ok(out.every((x) => x.quote !== undefined));
  });

  test('without tiers (blocklist mode) the lens order is untouched', () => {
    const sources = [s('b'), s('a'), s('c')];
    const out = withReceipts(sources, [{ source_index: 2, quote: 'qq' }, { source_index: 0, quote: 'qq' }]);
    assert.deepEqual(out.map((x) => x.publisher), ['c', 'b', 'a']);
  });

  test('an untiered receipt sorts after a tiered one; unquoted sources keep the retriever order after the receipts', () => {
    const sources = [s('plain'), s('record', 1), s('other', 3)];
    const out = withReceipts(sources, [{ source_index: 0, quote: 'qq' }, { source_index: 1, quote: 'qq' }]);
    assert.deepEqual(out.map((x) => x.publisher), ['record', 'plain', 'other']);
  });
});

describe('existing fact-checks go through the same list', () => {
  const match = (url: string): KnownClaimMatch => ({
    classification: 'same',
    evidence: 'same claim',
    publisher: 'A Fact-Checker',
    publisher_site: null,
    url,
    title: 'Check',
    review_date: '2026-01-01',
    rating_text: 'False',
    rating_verdict: 'FALSE',
    checked_claim_text: 'The rate fell to 3.1 percent.',
    claimant: null,
    claim_date: null,
    speaker_match: 'match' as KnownClaimMatch['speaker_match'],
    stale: false,
  } as KnownClaimMatch);

  const matcher = (...urls: string[]): KnownClaimMatcher => ({ name: 'stub', match: async () => urls.map(match) });

  async function run(policy: SourcePolicy | undefined, urls: string[]) {
    const seen: SourceRef[][] = [];
    const panel: VerificationPanel = {
      run: async (_c, sources): Promise<PanelResult> => {
        seen.push(sources);
        return { outcome: 'unanimous', verdict: 'TRUE', explanation: 'x', lens_verdicts: {}, confidence: 0.9, confidence_label: 'HIGH', dropped: false, receipts: [{ source_index: 0, quote: 'qq' }] };
      },
    };
    const retriever: Retriever = { name: 'r', retrieve: async () => ({ sources: [], empty: true }) };
    const rig = build(retriever, panel, { knownClaims: matcher(...urls), ...(policy ? { sourcePolicy: policy } : {}) });
    await rig.track.settle();
    rig.close();
    return { seen, events: rig.events, stats: rig.track.stats };
  }

  test('an off-list fact-check is dropped and counted; a listed one keeps its tier', async () => {
    const r = await run(allowlistPolicy(), ['https://offlist-checker.example/c', 'https://wireservice.example/check/1']);
    assert.equal(r.seen[0]!.length, 1);
    assert.equal(r.seen[0]![0]!.tier, 2);
    assert.equal(r.stats.off_list_discarded, 1);
  });

  test('with no allowlist in force, fact-checks are untouched', async () => {
    const r = await run(new SourcePolicy(blocklist), ['https://offlist-checker.example/c']);
    assert.equal(r.seen[0]!.length, 1);
    assert.equal(r.seen[0]![0]!.tier, undefined);
    assert.equal((await run(undefined, ['https://offlist-checker.example/c'])).seen[0]!.length, 1);
  });
});
