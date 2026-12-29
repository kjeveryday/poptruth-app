// Receipts are ordered by the KIND of source, by stated criteria that say nothing about lean.
// Shaped like the fifth run: an encyclopedia article and an aggregator were the receipts while a
// primary page and a report supported the same verdict. Ordering only; nothing is removed.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { SourceRef } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { SonnetVerificationPanel } from './panel.ts';
import { PANEL_LENSES } from './types.ts';
import { classifySourceType, sourceRank } from './source-type.ts';
import { withReceipts } from './track.ts';

const src = (url: string, over: Partial<SourceRef> = {}): SourceRef => ({ url, publisher: new URL(url).hostname, snippet: 'text', ...over });

test('classification criteria, one case each', () => {
  assert.equal(classifySourceType({ url: 'https://data.census.gov/table' }), 'primary_record');
  assert.equal(classifySourceType({ url: 'https://www.gov.uk/stats' }), 'primary_record');
  assert.equal(classifySourceType({ url: 'https://www.who.int/data' }), 'primary_record');
  assert.equal(classifySourceType({ url: 'https://legislature.example.org/votes/1' }), 'primary_record');
  assert.equal(classifySourceType({ url: 'https://apnews.com/article/x' }), 'wire_or_factcheck');
  assert.equal(classifySourceType({ url: 'https://www.politifact.com/factchecks/x' }), 'wire_or_factcheck');
  assert.equal(classifySourceType({ url: 'https://paper.example/2026/10/11/story' }), 'news');
  assert.equal(classifySourceType({ url: 'https://paper.example/politics/budget' }), 'news');
  assert.equal(classifySourceType({ url: 'https://paper.example/about-us' }), 'other');
  assert.equal(classifySourceType({ url: 'https://en.wikipedia.org/wiki/Someone' }), 'reference_or_aggregator');
  assert.equal(classifySourceType({ url: 'https://facts.example.wiki/Someone' }), 'reference_or_aggregator');
  assert.equal(classifySourceType({ url: 'https://factually.co/fact-checks/x' }), 'reference_or_aggregator');
  assert.equal(classifySourceType({ url: 'not a url' }), 'other');
});

test('an allowlist tier is used as it stands; otherwise the type decides', () => {
  assert.equal(sourceRank({ url: 'https://en.wikipedia.org/wiki/X', tier: 2 }), 2);
  assert.equal(sourceRank({ url: 'https://en.wikipedia.org/wiki/X' }), 5);
  assert.equal(sourceRank({ url: 'https://data.census.gov/x' }), 1);
});

test('receipts are ordered primary, then wire or fact-check, then news, then other, then reference or aggregator', () => {
  const sources = [
    src('https://en.wikipedia.org/wiki/Someone'),
    src('https://factually.co/fact-checks/x'),
    src('https://paper.example/about-us'),
    src('https://paper.example/2026/10/11/story'),
    src('https://apnews.com/article/x'),
    src('https://data.census.gov/table'),
  ];
  const receipts = sources.map((_, i) => ({ source_index: i, quote: `quote number ${i} for the card` }));
  const out = withReceipts(sources, receipts);
  assert.deepEqual(
    out.map((s) => new URL(s.url).hostname),
    ['data.census.gov', 'apnews.com', 'paper.example', 'paper.example', 'en.wikipedia.org', 'factually.co'],
  );
  assert.equal(out.length, sources.length, 'ordering never removes a source');
  assert.ok(out.every((s) => typeof s.quote === 'string'));
});

test('within a kind the order the lenses gave is kept (stable)', () => {
  const sources = [src('https://a.example/2026/01/02/x'), src('https://b.example/2026/01/02/y')];
  const out = withReceipts(sources, [
    { source_index: 1, quote: 'first lens quote here' },
    { source_index: 0, quote: 'second lens quote here' },
  ]);
  assert.deepEqual(out.map((s) => s.publisher), ['b.example', 'a.example']);
});

test('a source with no receipt stays after the quoted ones, whatever its type', () => {
  const sources = [src('https://data.census.gov/table'), src('https://en.wikipedia.org/wiki/Someone')];
  const out = withReceipts(sources, [{ source_index: 1, quote: 'the quoted encyclopedia text' }]);
  assert.equal(out[0]!.publisher, 'en.wikipedia.org');
  assert.equal(out[1]!.quote, undefined);
});

test('the lens is told the ends of the scale, and a marked source is not also called a primary record', async () => {
  const sources = [
    src('https://data.census.gov/table'),
    src('https://en.wikipedia.org/wiki/Someone'),
    src('https://paper.example/about-us'),
    src('https://member.house.gov/news/stevens', { self_reported: true, interested: true }),
  ];
  const fake = new FakeLlmClient(PANEL_LENSES.map(() => ({ type: 'success' as const, data: { verdict: 'UNVERIFIABLE', reasoning: 'x', evidence_source: 0, evidence_quote: '' } })));
  await new SonnetVerificationPanel(fake).run(
    { claim: 'The county added 400 jobs', provisional_verdict: 'TRUE', source_utterance_ids: [], speaker_roster_id: null, media_ts: 1 },
    sources,
  );
  const m = fake.calls[0]!.messages[0]!.content;
  const text = typeof m === 'string' ? m : JSON.stringify(m);
  const block = (n: number): string => text.split(new RegExp(`\\n\\[${n}\\] `))[1]!.split(/\n\[\d\] /)[0]!;
  assert.match(block(1), /NOTE: PRIMARY RECORD/);
  assert.match(block(2), /NOTE: REFERENCE OR AGGREGATOR/);
  assert.doesNotMatch(block(3), /NOTE:/);
  assert.doesNotMatch(block(4), /PRIMARY RECORD/);
  assert.match(block(4), /SELF-REPORTED/);
});
