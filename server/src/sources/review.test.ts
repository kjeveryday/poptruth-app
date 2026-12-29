import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadSourceAllowlist } from '../verdict/allowlist.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { buildReviewQueue } from './review.ts';
import { runEvents, writeTestLists } from './test-lists.ts';

describe('review queue', () => {
  test('lists every returned domain with what happened then and what each mode would do now', () => {
    const lists = writeTestLists();
    try {
      const q = buildReviewQueue(runEvents({ withRetrievalLog: true }), {
        blocklist: loadSourceBlocklist(lists.files.blocklist),
        allowlist: loadSourceAllowlist(lists.files.allowlist),
      });
      assert.equal(q.session_id, 'ses_REVIEW');
      assert.equal(q.title, 'Riverbend county debate');
      assert.deepEqual(q.recorded_policy, { blocklist_version: '1.9.0', mode: 'blocklist', allowlist_version: null });
      assert.equal(q.has_retrieval_log, true);
      assert.equal(q.retrievals, 2);
      assert.deepEqual(q.rows.map((r) => r.domain), ['daily-paper.test', 'cable-news.test', 'calloway2026.test', 'e.test'], 'most returned first; ties by appearances on verdicts');

      const byDomain = new Map(q.rows.map((r) => [r.domain, r]));
      const cable = byDomain.get('cable-news.test')!;
      assert.equal(cable.returned, 2);
      assert.deepEqual(cable.outcomes, { kept: 0, not_kept: 0, blocked: 2, off_list: 0 });
      assert.deepEqual(cable.rejected_why, ['blocklist: cable_news_channel']);
      assert.equal(cable.blocklist_category, 'cable_news_channel');
      assert.equal(cable.excluded_class, 'cable_news_channel');
      assert.deepEqual(cable.blocklist_mode, { admitted: 0, total: 2, rejected: ['blocklist: cable_news_channel'] });

      const paper = byDomain.get('daily-paper.test')!;
      assert.equal(paper.on_verdicts, 1);
      assert.equal(paper.receipts, 1);
      assert.equal(paper.allowlist_tier, 3);
      assert.deepEqual(paper.blocklist_mode, { admitted: 2, total: 2, rejected: [] });
      // The opinion URL is off-list under the tier's path rule: per URL, not per domain.
      assert.deepEqual(paper.allowlist_mode, { admitted: 1, total: 2, rejected: ['off the allowlist'], tier: 3 });

      const own = byDomain.get('calloway2026.test')!;
      assert.equal(own.marked_interested, 1);
      assert.deepEqual(own.rejected_why, ['interested source']);
      assert.equal(own.interested_now, true, "a participant's own site, by the roster recorded in the run");

      const cut = byDomain.get('e.test')!;
      assert.deepEqual(cut.outcomes, { kept: 0, not_kept: 1, blocked: 0, off_list: 0 });
      assert.equal(cut.live_blocked, true);
      assert.deepEqual(cut.allowlist_mode.rejected, ['off the allowlist']);
    } finally {
      lists.cleanup();
    }
  });

  test('a record from before retrieval logging says so, and still lists verdict sources', () => {
    const lists = writeTestLists();
    try {
      const q = buildReviewQueue(runEvents({ withRetrievalLog: false }), {
        blocklist: loadSourceBlocklist(lists.files.blocklist),
        allowlist: loadSourceAllowlist(lists.files.allowlist),
      });
      assert.equal(q.has_retrieval_log, false);
      assert.deepEqual(q.rows.map((r) => [r.domain, r.returned, r.on_verdicts]), [
        ['calloway2026.test', 0, 1],
        ['daily-paper.test', 0, 1],
      ]);
    } finally {
      lists.cleanup();
    }
  });
});
