// Source-list amendments, on temporary copies of the real artifacts. The point of every test
// here: whatever the Sources page writes, the pipeline's own loaders still load it, and the
// version, effective date and changelog move with it.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadSourceAllowlist, SourcePolicy } from '../verdict/allowlist.ts';
import { DEFAULT_BLOCKLIST_PATH, loadSourceBlocklist } from '../verdict/blocklist.ts';
import { unifiedDiff } from './diff.ts';
import {
  addChangelogRow,
  applyListChange,
  bump,
  cleanReason,
  normaliseDomainInput,
  readLists,
  updateHeader,
  type ListChange,
  type SourceFiles,
} from './lists.ts';

const DOCS = dirname(DEFAULT_BLOCKLIST_PATH);
const TODAY = '2026-10-20';

function copyDocs(): { dir: string; files: SourceFiles; root: string } {
  // docs/ inside a temp root, so the diff and git paths read "docs/source-...".
  const root = mkdtempSync(join(tmpdir(), 'sources-lists-'));
  const dir = join(root, 'docs');
  mkdirSync(dir);
  for (const name of ['source-blocklist.json', 'source-blocklist.md', 'source-allowlist.json', 'source-allowlist.md']) {
    copyFileSync(join(DOCS, name), join(dir, name));
  }
  return { dir, root, files: { blocklist: join(dir, 'source-blocklist.json'), allowlist: join(dir, 'source-allowlist.json') } };
}

function withDocs(fn: (ctx: ReturnType<typeof copyDocs>) => void): void {
  const ctx = copyDocs();
  try {
    fn(ctx);
  } finally {
    rmSync(ctx.root, { recursive: true, force: true });
  }
}

function apply(ctx: ReturnType<typeof copyDocs>, change: ListChange, context = {}) {
  return applyListChange(change, context, { files: ctx.files, today: TODAY, repoRoot: ctx.root });
}

const read = (p: string): string => readFileSync(p, 'utf8');

describe('blocklist changes', () => {
  test('an addition loads, blocks, bumps the minor version, dates it and adds a changelog row', () => {
    withDocs((ctx) => {
      const before = loadSourceBlocklist(ctx.files.blocklist);
      const r = apply(ctx, { list: 'blocklist', op: 'add', domain: 'https://www.Partisan-Example.test/story/1', category: 'hyperpartisan_commentary', reason: 'Opinion framing is not separated from its reporting on any section' });
      assert.ok(r.ok, r.ok ? '' : r.message);

      const after = loadSourceBlocklist(ctx.files.blocklist);
      const next = bump(before.version)!;
      const n = before.entries.length;
      assert.equal(after.version, next);
      assert.equal(after.entries.length, before.entries.length + 1);
      assert.ok(after.blocks('https://news.partisan-example.test/a'), 'subdomains of the new entry block too');
      assert.equal(after.categoryOf('https://partisan-example.test/'), 'hyperpartisan_commentary');

      const json = JSON.parse(read(ctx.files.blocklist));
      assert.equal(json.effective, TODAY);
      // Grouped with its category, not appended at the end.
      const idx = json.domains.findIndex((d: { domain: string }) => d.domain === 'partisan-example.test');
      assert.equal(json.domains[idx - 1].category, 'hyperpartisan_commentary');

      const md = read(join(ctx.dir, 'source-blocklist.md'));
      assert.ok(md.includes(`**Version:** ${next} · **Effective:** 2026-10-20`));
      const rows = md.slice(md.indexOf('## Changelog')).split('\n').filter((l) => /^\| \d/.test(l));
      assert.equal(rows[0], `| ${next} | ${TODAY} | Added \`partisan-example.test\` to category 4 \`hyperpartisan_commentary\` (opinion presented as reporting). Opinion framing is not separated from its reporting on any section. Domain count ${n} → ${n + 1}. No domain removed. |`);
      assert.ok(rows[1]!.startsWith(`| ${before.version} |`), 'older rows stay below, newest first');

      assert.equal(r.ok && r.to_version, next);
      assert.ok(
        r.ok && r.diff.includes('+    {\n+      "domain": "partisan-example.test",\n+      "category": "hyperpartisan_commentary"\n+    },\n'),
        'the added entry reads as one block',
      );
      assert.ok(r.ok && r.diff.includes('--- a/docs/source-blocklist.json'));
      assert.ok(r.ok && r.diff.includes('+++ b/docs/source-blocklist.md'));
      assert.equal(
        r.ok && r.commit_command,
        `git add 'docs/source-blocklist.json' 'docs/source-blocklist.md' && git commit -m 'Blocklist ${next}: add partisan-example.test (hyperpartisan_commentary)'`,
      );
    });
  });

  test('the JSON keeps its exact formatting: only the changed lines differ', () => {
    withDocs((ctx) => {
      const before = JSON.parse(read(ctx.files.blocklist));
      const r = apply(ctx, { list: 'blocklist', op: 'remove', domain: 'yelp.com', reason: 'Not user-generated in the sense of the criterion any more' });
      assert.ok(r.ok);
      const jsonDiff = r.ok ? r.diff.slice(0, r.diff.indexOf('--- a/docs/source-blocklist.md')) : '';
      const changed = jsonDiff.split('\n').filter((l) => /^[+-]\s/.test(l)).sort();
      assert.deepEqual(changed, [
        `-  "version": "${before.version}",`,
        `-  "effective": "${before.effective}",`,
        `+  "version": "${bump(before.version)}",`,
        '+  "effective": "2026-10-20",',
        '-    {',
        '-      "domain": "yelp.com",',
        '-      "category": "user_generated"',
        '-    },',
      ].sort());
    });
  });

  test('a removal names the criterion it no longer meets, and needs its reason', () => {
    withDocs((ctx) => {
      const original = read(ctx.files.blocklist);
      const refused = apply(ctx, { list: 'blocklist', op: 'remove', domain: 'yelp.com', reason: 'meh' });
      assert.equal(refused.ok, false);
      assert.equal(read(ctx.files.blocklist), original, 'a refusal writes nothing');

      const r = apply(ctx, { list: 'blocklist', op: 'remove', domain: 'yelp.com', reason: 'Reviews site retired its user review section' });
      assert.ok(r.ok);
      assert.equal(loadSourceBlocklist(ctx.files.blocklist).blocks('https://yelp.com/x'), false);
      assert.match(r.ok ? r.summary : '', /^Removed `yelp.com` from category 1 `user_generated`: it no longer meets that criterion\. Reviews site retired its user review section\. Domain count (\d+) → \d+\. No domain added\.$/);
    });
  });

  test('a move changes the category and keeps the count', () => {
    withDocs((ctx) => {
      const r = apply(ctx, { list: 'blocklist', op: 'move', domain: 'reddit.com', category: 'seo_artifact', reason: 'Testing that a move is recorded as one' });
      assert.ok(r.ok);
      assert.equal(loadSourceBlocklist(ctx.files.blocklist).categoryOf('https://reddit.com/'), 'seo_artifact');
      assert.match(r.ok ? r.summary : '', /^Moved `reddit.com` from category 1 `user_generated` to category 9 `seo_artifact` .* Domain count unchanged \(\d+\)\.$/);
    });
  });

  test('refusals: duplicates, covered subdomains, unknown categories, a stale page, junk input', () => {
    withDocs((ctx) => {
      const original = read(ctx.files.blocklist);
      const cases: [ListChange, RegExp, object?][] = [
        [{ list: 'blocklist', op: 'add', domain: 'reddit.com', category: 'advocacy', reason: 'Already there, should refuse' }, /already on the blocklist under category 1/],
        [{ list: 'blocklist', op: 'add', domain: 'old.reddit.com', category: 'advocacy', reason: 'Covered by its parent entry' }, /already blocked through reddit\.com/],
        [{ list: 'blocklist', op: 'add', domain: 'new.test', category: 'not_a_category', reason: 'Category does not exist' }, /not a category this blocklist states/],
        [{ list: 'blocklist', op: 'remove', domain: 'not-listed.test', reason: 'It is not on the list at all' }, /not on the blocklist/],
        [{ list: 'blocklist', op: 'move', domain: 'reddit.com', category: 'user_generated', reason: 'Same category as now' }, /already under category 1/],
        [{ list: 'blocklist', op: 'add', domain: 'not a domain', category: 'advocacy', reason: 'Junk in the domain box' }, /not a domain name/],
        [{ list: 'blocklist', op: 'add', domain: 'new.test', category: 'advocacy', reason: 'two\nlines of reason text' }, /one line/],
        [{ list: 'blocklist', op: 'add', domain: 'new.test', category: 'advocacy', reason: 'A good reason that fits' }, /not the v0\.0\.1 this page loaded/, { base_version: '0.0.1' }],
      ];
      for (const [change, message, context] of cases) {
        const r = apply(ctx, change, context ?? {});
        assert.equal(r.ok, false, JSON.stringify(change));
        assert.match(r.ok ? '' : r.message, message);
      }
      assert.equal(read(ctx.files.blocklist), original);
      assert.deepEqual(readdirSync(ctx.dir).sort(), ['source-allowlist.json', 'source-allowlist.md', 'source-blocklist.json', 'source-blocklist.md'], 'no temp files left');
    });
  });

  test('a confirmed live block says what prompted it', () => {
    withDocs((ctx) => {
      const r = apply(
        ctx,
        { list: 'blocklist', op: 'add', domain: 'spun.test', category: 'advocacy', reason: 'Campaigns for one side of the measure on the ballot' },
        { prompted_by: "Prompted by an operator's live block during session `ses_X` at media time 12:04" },
      );
      assert.ok(r.ok);
      assert.match(r.ok ? r.summary : '', /No domain removed\. Prompted by an operator's live block during session `ses_X` at media time 12:04\.$/);
    });
  });

  test('two saves in a row bump twice and leave two rows', () => {
    withDocs((ctx) => {
      const v0 = loadSourceBlocklist(ctx.files.blocklist).version;
      const v1 = bump(v0)!;
      const v2 = bump(v1)!;
      assert.ok(apply(ctx, { list: 'blocklist', op: 'add', domain: 'one.test', category: 'advocacy', reason: 'First addition of the day' }).ok);
      const r = apply(ctx, { list: 'blocklist', op: 'add', domain: 'two.test', category: 'advocacy', reason: 'Second addition of the day' }, { base_version: v1 });
      assert.ok(r.ok);
      assert.equal(loadSourceBlocklist(ctx.files.blocklist).version, v2);
      const md = read(join(ctx.dir, 'source-blocklist.md'));
      assert.ok(md.indexOf(`| ${v2} |`) < md.indexOf(`| ${v1} |`));
    });
  });
});

describe('allowlist changes', () => {
  test('an addition loads, admits in its tier, gains an effective date, and records the tier count', () => {
    withDocs((ctx) => {
      const before = loadSourceAllowlist(ctx.files.allowlist);
      const n = before.entries.length;
      const n3 = before.entries.filter((e) => e.tier === 3).length;
      const r = apply(ctx, { list: 'allowlist', op: 'add', domain: 'riverbend-courier.test', tier: 3, reason: 'Local paper of record with a published corrections policy' });
      assert.ok(r.ok, r.ok ? '' : r.message);
      const list = loadSourceAllowlist(ctx.files.allowlist);
      assert.equal(list.version, bump(before.version));
      const policy = new SourcePolicy(loadSourceBlocklist(ctx.files.blocklist), list);
      assert.deepEqual(policy.admit('https://riverbend-courier.test/news/a'), { admitted: true, tier: 3 });
      assert.deepEqual(policy.admit('https://riverbend-courier.test/opinion/a'), { admitted: false, reason: 'off_list' }, 'the tier rules still apply');

      const json = JSON.parse(read(ctx.files.allowlist));
      assert.deepEqual(Object.keys(json).slice(0, 4), ['version', 'status', 'effective', 'criteria_doc']);
      assert.equal(json.status, before.status, 'a save never changes the status');
      const md = read(join(ctx.dir, 'source-allowlist.md'));
      assert.ok(md.includes(`**Version:** ${bump(before.version)} · **Effective:** 2026-10-20 · **Machine-readable:**`));
      assert.ok(
        r.ok && r.summary.endsWith(`Domain count ${n} → ${n + 1} (tier 3: ${n3} → ${n3 + 1}). No domain removed.`),
        r.ok ? r.summary : '',
      );
      assert.match(r.ok ? r.summary : '', /^Added `riverbend-courier.test` to tier 3 \(`news_organisation`\)\. Local paper/);
    });
  });

  test('refuses what the list cannot hold: its own excluded class, a blocklisted domain, tier 4', () => {
    withDocs((ctx) => {
      const original = read(ctx.files.allowlist);
      const cls = loadSourceAllowlist(ctx.files.allowlist).excludedClasses[0];
      if (cls) {
        const excluded = apply(ctx, { list: 'allowlist', op: 'add', domain: cls.domains[0]!, tier: 3, reason: 'Trying to add an excluded class member' });
        assert.ok(!excluded.ok && excluded.message.includes(`excluded class "${cls.class}"`));
      }
      const reddit = apply(ctx, { list: 'allowlist', op: 'add', domain: 'reddit.com', tier: 3, reason: 'Trying to add a blocklisted domain' });
      assert.match(reddit.ok ? '' : reddit.message, /blocklist always wins/);
      const t4 = apply(ctx, { list: 'allowlist', op: 'add', domain: 'x.test', tier: 4 as never, reason: 'Tier four is declared per event' });
      assert.match(t4.ok ? '' : t4.message, /not a tier this allowlist defines/);
      assert.equal(read(ctx.files.allowlist), original);
    });
  });

  test('remove and move', () => {
    withDocs((ctx) => {
      const before = loadSourceAllowlist(ctx.files.allowlist);
      const domain = before.entries.find((e) => e.tier === 3)!.domain;
      const moved = apply(ctx, { list: 'allowlist', op: 'move', domain, tier: 2, reason: 'Testing a tier change is recorded' });
      assert.ok(moved.ok, moved.ok ? '' : moved.message);
      assert.equal(loadSourceAllowlist(ctx.files.allowlist).entries.find((e) => e.domain === domain)?.tier, 2);
      const removed = apply(ctx, { list: 'allowlist', op: 'remove', domain, reason: 'Testing that a removal is recorded' }, { base_version: bump(before.version)! });
      assert.ok(removed.ok);
      assert.equal(loadSourceAllowlist(ctx.files.allowlist).entries.some((e) => e.domain === domain), false);
      assert.equal(loadSourceAllowlist(ctx.files.allowlist).version, bump(bump(before.version)!));
    });
  });
});

describe('reading', () => {
  test('categories carry the criterion number and heading from the .md', () => {
    withDocs((ctx) => {
      const lists = readLists(ctx.files);
      const cable = lists.blocklist.categories.find((c) => c.category === 'cable_news_channel');
      assert.deepEqual(cable, { category: 'cable_news_channel', number: 11, title: 'reporting and hosted opinion at indistinguishable URLs' });
      assert.equal(lists.blocklist.categories[0]?.number, 1);
      assert.ok(lists.allowlist.tiers.length > 0);
    });
  });
});

describe('helpers', () => {
  test('domain input', () => {
    assert.equal(normaliseDomainInput('https://www.Example.com/a/b?c#d'), 'example.com');
    assert.equal(normaliseDomainInput('news.example.co.uk'), 'news.example.co.uk');
    assert.equal(normaliseDomainInput('example.com:8080'), 'example.com');
    assert.equal(normaliseDomainInput('localhost'), null);
    assert.equal(normaliseDomainInput('ex ample.com'), null);
    assert.equal(normaliseDomainInput(''), null);
  });

  test('reason: one line, table-safe, sentence-shaped', () => {
    assert.equal(cleanReason('  publishes a | in text  '), 'Publishes a \\| in text.');
    assert.equal(cleanReason('short'), null);
    assert.equal(cleanReason('line one\nline two'), null);
  });

  test('bump is minor', () => {
    assert.equal(bump('1.2.0'), '1.3.0');
    assert.equal(bump('0.1.9'), '0.2.0');
    assert.equal(bump('v1'), null);
  });

  test('header and changelog edits', () => {
    assert.equal(updateHeader('**Version:** 0.1.0 · **Machine-readable:** x', '0.2.0', '2026-01-02'), '**Version:** 0.2.0 · **Effective:** 2026-01-02 · **Machine-readable:** x');
    const md = '# T\n\n## Changelog\n\n| Version | Date | Change |\n|---|---|---|\n| 1.0.0 | d | first |\n';
    assert.equal(addChangelogRow(md, '1.1.0', 'D', 'second'), '# T\n\n## Changelog\n\n| Version | Date | Change |\n|---|---|---|\n| 1.1.0 | D | second |\n| 1.0.0 | d | first |\n');
    assert.throws(() => addChangelogRow('# no changelog', '1', 'd', 'x'), /Changelog/);
  });

  test('unified diff', () => {
    assert.equal(unifiedDiff('f', 'a\nb\nc\n', 'a\nb\nc\n'), '');
    assert.equal(unifiedDiff('f', 'a\nb\nc\n', 'a\nB\nc\n'), '--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n');
    const long = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n') + '\n';
    const edited = long.replace('l2\n', 'X\n').replace('l25\n', 'Y\n');
    const d = unifiedDiff('f', long, edited);
    assert.equal(d.match(/^@@/gm)?.length, 2, 'distant changes are separate hunks');
    assert.match(d, /@@ -23,7 \+23,7 @@/);
  });
});
