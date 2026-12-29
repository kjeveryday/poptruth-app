import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RetrievalReturnedPayload } from '../core/envelope.ts';
import { loadSourceAllowlist, SourcePolicy } from '../verdict/allowlist.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { buildRetrievalResult } from '../verdict/retrieval.ts';
import type { Retriever, SourceBlocklist } from '../verdict/types.ts';
import { LiveBlocks, recordRetrievals, withLiveBlocks } from './live-blocks.ts';
import { writeTestLists } from './test-lists.ts';

function setup() {
  const lists = writeTestLists();
  const file = loadSourceBlocklist(lists.files.blocklist);
  const clock = new ManualMediaClock();
  clock.start();
  clock.advanceTo(754.5);
  const bus = new SessionBus({ sessionId: 'ses_LIVE', clock });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));
  const live = new LiveBlocks(file, (payload) => bus.emit('producer.source_blocked', payload));
  const blocklist = withLiveBlocks(file, live);
  return { lists, file, bus, events, live, blocklist };
}

describe('live blocks', () => {
  test('a block applies to the domain and its subdomains from that moment, and is recorded', () => {
    const { lists, events, live, blocklist } = setup();
    try {
      const policy = new SourcePolicy(blocklist);
      assert.deepEqual(policy.admit('https://www.spin-site.test/a'), { admitted: true });

      const r = live.block('https://www.Spin-Site.test/story?x=1', '  used as a receipt\n on card 4 ');
      assert.equal(r.ok, true);

      assert.deepEqual(policy.admit('https://www.spin-site.test/a'), { admitted: false, reason: 'blocked' });
      assert.deepEqual(policy.admit('https://news.spin-site.test/b'), { admitted: false, reason: 'blocked' });
      assert.deepEqual(policy.admit('https://notspin-site.test/'), { admitted: true }, 'label boundary, not substring');
      assert.equal(blocklist.categoryOf('https://spin-site.test/'), null, 'a live block has no category until the owner gives it one');
      assert.equal(blocklist.version, '2.0.0', 'the version stays the artifact\'s');

      const recorded = events.filter((e) => e.type === 'producer.source_blocked');
      assert.equal(recorded.length, 1);
      assert.deepEqual(recorded[0]!.payload, { domain: 'spin-site.test', note: 'used as a receipt on card 4', blocklist_version: '2.0.0' });
      assert.equal(recorded[0]!.media_ts, 754.5);
      assert.deepEqual(live.list().map((b) => [b.domain, b.event_id, b.media_ts]), [['spin-site.test', recorded[0]!.id, 754.5]]);
    } finally {
      lists.cleanup();
    }
  });

  test('refuses junk, what the file already blocks, and repeats, and records none of them', () => {
    const { lists, events, live } = setup();
    try {
      assert.equal(live.block('not a domain').status, 400);
      assert.match(live.block('forum.test').message, /already on the blocklist \(v2\.0\.0, user_generated\)/);
      assert.equal(live.block('sub.forum.test').status, 409);
      assert.equal(live.block('spin-site.test').ok, true);
      assert.match(live.block('spin-site.test').message, /already blocked for this session/);
      assert.equal(live.block('a.spin-site.test').status, 409);
      assert.equal(events.filter((e) => e.type === 'producer.source_blocked').length, 1);
    } finally {
      lists.cleanup();
    }
  });
});

describe('recording what retrieval returned', () => {
  const query = { claim: 'the clinic closed in its first year' };

  function fixedRetriever(policy: SourceBlocklist, links: string[]): Retriever {
    return {
      name: 'fixture',
      retrieve: async () => buildRetrievalResult({ organic: links.map((link) => ({ link, title: 't', snippet: 's' })) }, query, policy),
    };
  }

  test('every result, with what the policy did to it', async () => {
    const { lists, live, blocklist } = setup();
    try {
      live.block('spin-site.test');
      const policy = new SourcePolicy(blocklist);
      const emitted: RetrievalReturnedPayload[] = [];
      const links = [
        'https://daily-paper.test/a',
        'https://forum.test/thread/1',
        'https://spin-site.test/x',
        'https://www.cable-news.test/politics/1',
        'https://b.test/1',
        'https://c.test/1',
        'https://d.test/1',
        'https://e.test/1',
      ];
      const inner = fixedRetriever(policy, links);
      const wrapped = recordRetrievals(inner, { track: 'verdict', policy, live, emit: (p) => emitted.push(p) });
      const result = await wrapped.retrieve(query);

      assert.equal(result.sources.length, 4);
      assert.equal(wrapped.name, 'fixture');
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0]!.query, query.claim);
      assert.equal(emitted[0]!.retriever, 'fixture');
      assert.deepEqual(
        emitted[0]!.results.map((r) => [r.domain, r.outcome, r.category ?? null, r.live_block ?? false]),
        [
          ['daily-paper.test', 'kept', null, false],
          ['forum.test', 'blocked', 'user_generated', false],
          ['spin-site.test', 'blocked', null, true],
          ['cable-news.test', 'blocked', 'cable_news_channel', false],
          ['b.test', 'kept', null, false],
          ['c.test', 'kept', null, false],
          ['d.test', 'kept', null, false],
          ['e.test', 'not_kept', null, false],
        ],
      );
    } finally {
      lists.cleanup();
    }
  });

  test('allowlist mode records off-list results', async () => {
    const { lists, blocklist } = setup();
    try {
      const policy = new SourcePolicy(blocklist, loadSourceAllowlist(lists.files.allowlist));
      const emitted: RetrievalReturnedPayload[] = [];
      const wrapped = recordRetrievals(fixedRetriever(policy, ['https://stats.test/t', 'https://daily-paper.test/opinion/x', 'https://b.test/1']), {
        track: 'context',
        policy,
        emit: (p) => emitted.push(p),
      });
      await wrapped.retrieve(query);
      assert.equal(emitted[0]!.track, 'context');
      assert.deepEqual(
        emitted[0]!.results.map((r) => [r.domain, r.outcome]),
        [
          ['stats.test', 'kept'],
          ['daily-paper.test', 'off_list'],
          ['b.test', 'off_list'],
        ],
      );
    } finally {
      lists.cleanup();
    }
  });

  test('recording can never change or fail the result', async () => {
    const { lists, blocklist } = setup();
    try {
      const policy = new SourcePolicy(blocklist);
      const inner = fixedRetriever(policy, ['https://daily-paper.test/a']);
      const direct = await inner.retrieve(query);
      const wrapped = recordRetrievals(inner, {
        track: 'verdict',
        policy,
        emit: () => {
          throw new Error('bus is gone');
        },
      });
      assert.deepEqual(await wrapped.retrieve(query), direct);
    } finally {
      lists.cleanup();
    }
  });

  test('a retriever that does not report what it checked records its sources as kept', async () => {
    const { lists, blocklist } = setup();
    try {
      const emitted: RetrievalReturnedPayload[] = [];
      const inner: Retriever = { name: 'bare', retrieve: async () => ({ sources: [{ url: 'https://x.test/1', publisher: 'x.test' }], empty: false }) };
      await recordRetrievals(inner, { track: 'verdict', policy: blocklist, emit: (p) => emitted.push(p) }).retrieve(query);
      assert.deepEqual(emitted[0]!.results, [{ url: 'https://x.test/1', domain: 'x.test', outcome: 'kept' }]);
    } finally {
      lists.cleanup();
    }
  });
});
