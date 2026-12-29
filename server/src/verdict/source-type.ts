// ── What KIND of source is this? — for ordering receipts only ──────────────────
//
// 2026-10-13, fifth run: a verdict's receipts were an encyclopedia article and an AI-written
// "fact" aggregator, while a fellowship's own page and two news pieces supported the same
// verdict. Blocklist mode admits both kinds, so they are not wrong to cite; they are just not
// the best thing to put on a card when something better supports the same verdict.
//
// This orders. It never removes a source, never changes a verdict, and never gates anything.
// When a source has an allowlist tier (approved-sources mode) that tier is used as it stands.
// Otherwise the source is placed by its TYPE, from its address and its URL path alone, by
// criteria that say nothing about political lean:
//
//   1  primary_record      an official or primary record: a government or military domain
//                          (.gov, .mil, .gov.xx), an international body or a court or
//                          legislature named in the address.
//   2  wire_or_factcheck   a wire service, or a professional fact-checking organisation.
//   3  news                an article on a news site: a dated path (/2026/10/11/…) or a
//                          news / story / article / politics path segment.
//   4  other               everything not placed above.
//   5  reference_or_aggregator
//                          an encyclopedia, a wiki, a content aggregator, an AI-written
//                          summary site: a tertiary page that restates what other sources say.
//
// WHAT THIS CAN AND CANNOT DO: it reads the address, not the page. An outlet with an undated,
// unlabelled path lands in "other" (4); a wire service not on the short list lands in "news"
// or "other"; an aggregator not on the list is invisible. The cost of any of those is a
// receipt ordered a place lower than it deserved, never a removed source.

import type { SourceRef } from '../core/envelope.ts';
import { extractHostname, matchesDomain } from './blocklist.ts';

export type SourceType = 'primary_record' | 'wire_or_factcheck' | 'news' | 'other' | 'reference_or_aggregator';

export const SOURCE_TYPE_RANK: Record<SourceType, number> = {
  primary_record: 1,
  wire_or_factcheck: 2,
  news: 3,
  other: 4,
  reference_or_aggregator: 5,
};

/** Wire services and professional fact-checking organisations. Short on purpose; extend with a reason. */
export const WIRE_AND_FACTCHECK_DOMAINS: readonly string[] = [
  'apnews.com', 'ap.org', 'reuters.com', 'afp.com', 'factcheck.afp.com',
  'politifact.com', 'factcheck.org', 'snopes.com', 'fullfact.org', 'leadstories.com',
  'checkyourfact.com', 'africacheck.org', 'factcheckni.org',
];

/** Encyclopedias, wikis, aggregators and AI-written summary sites: tertiary restatements. */
export const REFERENCE_AND_AGGREGATOR_DOMAINS: readonly string[] = [
  'wikipedia.org', 'wikimedia.org', 'wikiwand.com', 'britannica.com', 'ballotpedia.org',
  'everybodywiki.com', 'grokipedia.com', 'factually.co', 'newsbreak.com', 'msn.com',
  'news.google.com', 'flipboard.com', 'ground.news', 'quora.com',
];

/** International bodies and other primary publishers that do not sit under .gov. */
const PRIMARY_DOMAINS: readonly string[] = [
  'un.org', 'who.int', 'worldbank.org', 'imf.org', 'oecd.org', 'europa.eu', 'nato.int',
];

const PRIMARY_LABELS = new Set(['legislature', 'parliament', 'courts', 'uscourts']);
const NEWS_PATH_SEGMENTS = new Set(['news', 'story', 'stories', 'article', 'articles', 'politics', 'election', 'elections', 'world', 'local']);

function hostLabels(host: string): string[] {
  return host.toLowerCase().replace(/^www\./, '').split('.');
}

function isGovernmentHost(labels: readonly string[]): boolean {
  const tld = labels.at(-1) ?? '';
  const second = labels.at(-2) ?? '';
  if (tld === 'gov' || tld === 'mil') return true;
  // .gov.uk, .gov.au, .go.jp …
  return labels.length >= 2 && (second === 'gov' || second === 'go') && tld.length === 2;
}

export function classifySourceType(source: Pick<SourceRef, 'url'>): SourceType {
  const host = extractHostname(source.url);
  if (host === null) return 'other';
  const labels = hostLabels(host);

  if (REFERENCE_AND_AGGREGATOR_DOMAINS.some((d) => matchesDomain(host, d))) return 'reference_or_aggregator';
  // `wiki.*`, `*.wiki`, `en.wikipedia…`: a wiki is user-edited whoever hosts it.
  if (labels.some((l) => l === 'wiki' || l.endsWith('wiki') || l.startsWith('wiki'))) return 'reference_or_aggregator';

  if (isGovernmentHost(labels) || PRIMARY_DOMAINS.some((d) => matchesDomain(host, d))) return 'primary_record';
  if (labels.some((l) => PRIMARY_LABELS.has(l))) return 'primary_record';

  if (WIRE_AND_FACTCHECK_DOMAINS.some((d) => matchesDomain(host, d))) return 'wire_or_factcheck';
  if (labels.some((l) => l === 'factcheck' || l === 'factchecker')) return 'wire_or_factcheck';

  let path = '';
  try {
    path = new URL(source.url).pathname.toLowerCase();
  } catch {
    path = '';
  }
  if (/\/(?:19|20)\d{2}\/\d{1,2}(?:\/|$)/.test(path)) return 'news';
  if (path.split('/').some((seg) => NEWS_PATH_SEGMENTS.has(seg))) return 'news';
  return 'other';
}

/**
 * Lower is stronger. An allowlist tier is used as it stands (1 primary record, 2 wire or
 * fact-check, 3 news, 4 declared for this event); without one, the type's rank.
 */
export function sourceRank(source: Pick<SourceRef, 'url' | 'tier'>): number {
  if (source.tier !== undefined) return source.tier;
  return SOURCE_TYPE_RANK[classifySourceType(source)];
}
