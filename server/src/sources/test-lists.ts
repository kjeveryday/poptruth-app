// Fictional source lists for tests: the same shape as docs/source-*.json + .md, small, with
// `.test` domains only, so tests do not depend on the editorial contents of the real lists.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RetrievalReturnedResult, RosterEntry, SourceRef, VerdictPayload } from '../core/envelope.ts';
import type { SourceFiles } from './lists.ts';

const BLOCKLIST = {
  version: '2.0.0',
  effective: '2026-01-01',
  criteria_doc: 'docs/source-blocklist.md',
  categories: ['advocacy', 'cable_news_channel', 'user_generated'],
  domains: [
    { domain: 'forum.test', category: 'user_generated' },
    { domain: 'cause-group.test', category: 'advocacy' },
    { domain: 'cable-news.test', category: 'cable_news_channel' },
  ],
  interested_class: {
    criterion: 'A site that exists to advocate for a candidate in the race being covered.',
    candidate_office_words: ['senate', 'governor'],
    candidate_joiners: ['for'],
    committee_tokens: ['pac'],
    min_prefix_letters: 4,
  },
};

const BLOCKLIST_MD = `# Source Blocklist

**Version:** 2.0.0 · **Effective:** 2026-01-01 · **Machine-readable:** [\`source-blocklist.json\`](source-blocklist.json)

## Inclusion criteria

### 1. \`user_generated\` — the platform is not the author

### 3. \`advocacy\` — organised around a policy position

### 11. \`cable_news_channel\` — reporting and hosted opinion at indistinguishable URLs

## Changelog

| Version | Date | Change |
|---|---|---|
| 2.0.0 | 2026-01-01 | Test seed. |
`;

const ALLOWLIST = {
  version: '0.5.0',
  status: 'DRAFT',
  criteria_doc: 'docs/source-allowlist.md',
  tiers: [
    { tier: 1, name: 'primary_official', criterion: 'The record itself.', excluded_path_segments: [] },
    { tier: 3, name: 'news_organisation', criterion: 'Reported news with a corrections policy.', excluded_path_segments: ['opinion'] },
  ],
  excluded_classes: [{ class: 'cable_news_channel', criterion: 'Format, not lean.', domains: ['cable-news.test'] }],
  domains: [
    { domain: 'stats.test', tier: 1 },
    { domain: 'daily-paper.test', tier: 3 },
  ],
};

const ALLOWLIST_MD = `# Source Allowlist

**Status: DRAFT SEED, not approved.** · **Version:** 0.5.0 · **Machine-readable:** [\`source-allowlist.json\`](source-allowlist.json)

## Changelog

| Version | Date | Change |
|---|---|---|
| 0.5.0 | 2026-01-01 | Test seed. |
`;

export interface TestLists {
  root: string;
  files: SourceFiles;
  records: string;
  cleanup(): void;
}

/** root/docs/source-*.{json,md} and an empty root/records/. */
export function writeTestLists(): TestLists {
  const root = mkdtempSync(join(tmpdir(), 'sources-'));
  const docs = join(root, 'docs');
  const records = join(root, 'records');
  mkdirSync(docs);
  mkdirSync(records);
  writeFileSync(join(docs, 'source-blocklist.json'), `${JSON.stringify(BLOCKLIST, null, 2)}\n`);
  writeFileSync(join(docs, 'source-blocklist.md'), BLOCKLIST_MD);
  writeFileSync(join(docs, 'source-allowlist.json'), `${JSON.stringify(ALLOWLIST, null, 2)}\n`);
  writeFileSync(join(docs, 'source-allowlist.md'), ALLOWLIST_MD);
  return {
    root,
    records,
    files: { blocklist: join(docs, 'source-blocklist.json'), allowlist: join(docs, 'source-allowlist.json') },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// Fictional people and places.
const ROSTER: RosterEntry[] = [
  { id: 'spk_A', name: 'Dana Calloway', role: 'participant', bound_diarization_id: null },
  { id: 'spk_B', name: 'Sam Roe', role: 'participant', bound_diarization_id: null },
];

/** One recorded run: a blocked cable site, a kept paper, a participant's own site, a live block at 5:00. */
export function runEvents(opts: { withRetrievalLog: boolean }): Envelope[] {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_REVIEW', clock });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));

  bus.emit('session.created', {
    title: 'Riverbend county debate',
    source_type: 'file',
    language: 'en',
    roster: ROSTER,
    blocklist_version: '1.9.0',
    source_policy: { mode: 'blocklist', interested_domains: ['declared-stake.test'] },
  });
  const ret = (results: [string, RetrievalReturnedResult['outcome'], string?][]) =>
    bus.emit('retrieval.returned', {
      track: 'verdict',
      retriever: 'fixture',
      query: 'q',
      results: results.map(([url, outcome, category]) => ({
        url,
        domain: new URL(url).hostname.replace(/^www\./, ''),
        outcome,
        ...(category ? { category } : {}),
      })),
    });
  if (opts.withRetrievalLog) {
    ret([
      ['https://daily-paper.test/a', 'kept'],
      ['https://www.cable-news.test/politics/1', 'blocked', 'cable_news_channel'],
      ['https://calloway2026.test/about', 'kept'],
      ['https://e.test/1', 'not_kept'],
    ]);
    ret([
      ['https://daily-paper.test/opinion/b', 'kept'],
      ['https://cable-news.test/show/2', 'blocked', 'cable_news_channel'],
    ]);
  }
  const sources: SourceRef[] = [
    { url: 'https://daily-paper.test/a', publisher: 'daily-paper.test', snippet: 'x', quote: 'x' },
    { url: 'https://calloway2026.test/about', publisher: 'calloway2026.test', snippet: 'y', interested: true },
  ];
  bus.emit('verdict', { claim: 'c', verdict: 'TRUE', sources, speaker_roster_id: 'spk_B', source_utterance_ids: [] } as unknown as VerdictPayload);
  clock.advanceTo(300);
  bus.emit('producer.source_blocked', { domain: 'e.test', note: null, blocklist_version: '1.9.0' });
  return events;
}
