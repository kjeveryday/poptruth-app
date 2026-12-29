// ── Approved-sources mode: the mechanism ──────────────────────────────────────
//
// Mechanism tests use a small allowlist of FICTIONAL domains written to a temp file, so they
// say nothing about any real outlet. The last describe block checks the published DRAFT seed
// for integrity only (it loads, it contradicts the blocklist only where the blocklist says it
// will, and every outlet is held to the same rule); whether its contents are right is the
// owner's decision, not a test's.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BLOCKLIST_PATH, loadSourceBlocklist } from './blocklist.ts';
import { DEFAULT_ALLOWLIST_PATH, loadSourceAllowlist, parseDeclaredDomains, SourcePolicy } from './allowlist.ts';

const blocklist = loadSourceBlocklist();

const FICTIONAL = {
  version: '9.0.0',
  status: 'DRAFT',
  tiers: [
    { tier: 1, name: 'primary', criterion: 'A statistics office or legislature publishing its own record.' },
    { tier: 2, name: 'wire', criterion: 'A wire service or verified fact-checker.' },
    {
      tier: 3,
      name: 'news',
      criterion: 'Reported news with a corrections policy and a news/opinion separation.',
      excluded_path_segments: ['opinion', 'editorial', 'op-ed'],
    },
  ],
  excluded_classes: [
    { class: 'talk_channel', criterion: 'A channel of mostly hosted talk programming, as a class.', domains: ['talkchannel-one.example', 'talkchannel-two.example'] },
  ],
  domains: [
    { domain: 'statsoffice.example', tier: 1 },
    { domain: 'legislature.example', tier: 1 },
    { domain: 'wireservice.example', tier: 2 },
    { domain: 'dailyledger.example', tier: 3 },
    { domain: 'riverbendherald.example', tier: 3, excluded_path_segments: ['ride-along'] },
    // Listed in the blocklist as well (see the test "the blocklist always wins").
    { domain: 'reddit.com', tier: 3 },
  ],
};

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'allowlist-test-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, body: unknown): string {
  const p = join(dir, name);
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  return p;
}

function policy(declared: string[] = [], body: unknown = FICTIONAL): SourcePolicy {
  return new SourcePolicy(blocklist, loadSourceAllowlist(write(`al-${Math.random()}.json`, body)), declared);
}

describe('admission: on the allowlist AND not on the blocklist', () => {
  const p = policy();

  test('a listed domain is admitted with its tier; subdomains match, at the label boundary only', () => {
    assert.deepEqual(p.admit('https://statsoffice.example/table/1'), { admitted: true, tier: 1 });
    assert.deepEqual(p.admit('https://www.statsoffice.example/table/1'), { admitted: true, tier: 1 });
    assert.deepEqual(p.admit('https://data.statsoffice.example/x'), { admitted: true, tier: 1 });
    assert.deepEqual(p.admit('statsoffice.example/x'), { admitted: true, tier: 1 }, 'no scheme');
    assert.deepEqual(p.admit('https://STATSOFFICE.EXAMPLE/x'), { admitted: true, tier: 1 }, 'case');
    for (const lookalike of [
      'https://notstatsoffice.example/x',
      'https://statsoffice.example.evil.test/x',
      'https://evil.test/statsoffice.example',
      'https://statsoffice.example.com/x',
      'https://xstatsoffice.example/x',
    ]) {
      assert.deepEqual(p.admit(lookalike), { admitted: false, reason: 'off_list' }, lookalike);
    }
  });

  test('an unlisted domain is off-list', () => {
    assert.deepEqual(p.admit('https://some-other-paper.example/story'), { admitted: false, reason: 'off_list' });
    assert.deepEqual(p.admit('not a url at all %%'), { admitted: false, reason: 'off_list' });
  });

  test('the blocklist always wins, even over a listed domain', () => {
    assert.deepEqual(p.admit('https://www.reddit.com/r/politics'), { admitted: false, reason: 'blocked' });
    assert.equal(p.blocks('https://www.reddit.com/r/politics'), true, 'blocks() is still the blocklist\'s, unchanged');
    assert.equal(p.blocks('https://dailyledger.example/x'), false, 'blocks() says nothing about the allowlist');
  });

  test('the best tier wins when two entries match', () => {
    const both = policy([], {
      ...FICTIONAL,
      domains: [...FICTIONAL.domains, { domain: 'press.statsoffice.example', tier: 3 }],
    });
    assert.deepEqual(both.admit('https://press.statsoffice.example/x'), { admitted: true, tier: 1 });
  });

  test('versions are recorded: blocklist\'s and the allowlist\'s', () => {
    assert.equal(p.version, blocklist.version);
    assert.equal(p.allowlistVersion, '9.0.0');
    assert.equal(p.mode, 'allowlist');
    assert.equal(p.allowlist?.status, 'DRAFT');
  });
});

describe('opinion pages inside an admitted outlet', () => {
  const p = policy();

  test('a tier-3 outlet is admitted for reporting; any opinion path segment is off-list, for every outlet alike', () => {
    assert.deepEqual(p.admit('https://dailyledger.example/2026/10/13/budget-vote.html'), { admitted: true, tier: 3 });
    for (const url of [
      'https://dailyledger.example/opinion/the-budget-is-a-mess',
      'https://dailyledger.example/2026/10/13/opinion/the-budget-is-a-mess.html',
      'https://dailyledger.example/news/Editorial/our-view',
      'https://riverbendherald.example/op-ed/someone',
    ]) {
      assert.deepEqual(p.admit(url), { admitted: false, reason: 'off_list' }, url);
    }
  });

  test('a segment is matched whole: "opinionated-ruling" and "editorials-desk-closed" are not "opinion" or "editorial"', () => {
    assert.equal(p.admit('https://dailyledger.example/news/opinionated-ruling').admitted, true);
    assert.equal(p.admit('https://dailyledger.example/news/editorial-board-meeting-notes').admitted, true);
  });

  test('a per-domain exclusion applies to that domain only', () => {
    assert.equal(p.admit('https://riverbendherald.example/ride-along/x').admitted, false);
    assert.equal(p.admit('https://dailyledger.example/ride-along/x').admitted, true);
  });

  test('tier 1 and 2 have no path exclusions: a record under /opinion/ (a court\'s "opinion") is a record', () => {
    assert.equal(p.admit('https://statsoffice.example/opinion/ruling-12').admitted, true);
  });
});

describe('tier 4: declared for the event', () => {
  test('a declared domain is admitted as tier 4, subdomains included, looks-alikes not', () => {
    const p = policy(['Riverbend-Courier.example', 'https://www.countyclerk.example/']);
    assert.deepEqual(p.admit('https://riverbend-courier.example/a'), { admitted: true, tier: 4 });
    assert.deepEqual(p.admit('https://news.riverbend-courier.example/a'), { admitted: true, tier: 4 });
    assert.deepEqual(p.admit('https://countyclerk.example/records'), { admitted: true, tier: 4 });
    assert.deepEqual(p.admit('https://notriverbend-courier.example/a'), { admitted: false, reason: 'off_list' });
  });

  test('declaring a domain the list already approves keeps the list\'s better tier', () => {
    assert.deepEqual(policy(['wireservice.example']).admit('https://wireservice.example/a'), { admitted: true, tier: 2 });
  });

  test('the blocklist still applies to a declared domain', () => {
    assert.deepEqual(policy(['reddit.com']).admit('https://reddit.com/r/x'), { admitted: false, reason: 'blocked' });
  });

  test('declared domains are parsed from a comma list, normalised and de-duplicated', () => {
    assert.deepEqual(parseDeclaredDomains(' A.example, https://www.b.example/path , a.example,,'), ['a.example', 'b.example']);
    assert.deepEqual(parseDeclaredDomains(undefined), []);
    assert.deepEqual(parseDeclaredDomains(['X.example', 'x.example']), ['x.example']);
  });

  test('declaring allowed domains without an allowlist is an error, not a silent no-op', () => {
    assert.throws(() => new SourcePolicy(blocklist, null, ['x.example']), /no allowlist is in force/);
  });
});

describe('the policy handed to a search provider', () => {
  test('allowedDomains() is the list plus the event\'s declared domains; empty in blocklist mode', () => {
    const p = policy(['riverbend-courier.example']);
    const domains = p.allowedDomains();
    assert.ok(domains.includes('statsoffice.example') && domains.includes('riverbend-courier.example'));
    assert.equal(new Set(domains).size, domains.length);
    assert.deepEqual(new SourcePolicy(blocklist).allowedDomains(), []);
  });

  test('blocklist mode is the blocklist alone: no tiers, nothing off-list', () => {
    const p = new SourcePolicy(blocklist);
    assert.equal(p.mode, 'blocklist');
    assert.equal(p.allowlistVersion, null);
    assert.deepEqual(p.admit('https://anything.example/x'), { admitted: true });
    assert.deepEqual(p.admit('https://reddit.com/x'), { admitted: false, reason: 'blocked' });
  });
});

describe('loading fails loudly', () => {
  const bad = (name: string, body: unknown, expected: RegExp) =>
    test(name, () => assert.throws(() => loadSourceAllowlist(write(`bad-${name.replace(/\W/g, '')}.json`, body)), expected));

  test('a missing file', () => assert.throws(() => loadSourceAllowlist(join(dir, 'nope.json')), /could not read/));
  test('malformed JSON', () => assert.throws(() => loadSourceAllowlist(write('junk.json', '{ nope')), /not valid JSON/));
  bad('no version', { ...FICTIONAL, version: undefined }, /version/);
  bad('no status', { ...FICTIONAL, status: undefined }, /status/);
  bad('a tier with no criterion', { ...FICTIONAL, tiers: [{ tier: 1, name: 'x' }] }, /criterion in words/);
  bad('tier 4 listed in the file', { ...FICTIONAL, tiers: [...FICTIONAL.tiers, { tier: 4, name: 'x', criterion: 'y' }] }, /tier 4 is declared per event/);
  bad('a domain in an undefined tier', { ...FICTIONAL, tiers: [FICTIONAL.tiers[0]], domains: [{ domain: 'a.example', tier: 2 }] }, /not a tier this artifact defines/);
  bad('a duplicate domain', { ...FICTIONAL, domains: [{ domain: 'a.example', tier: 1 }, { domain: 'A.example', tier: 2 }] }, /more than once/);
  bad('zero domains', { ...FICTIONAL, domains: [] }, /zero domains/);
  bad(
    'a listed domain its own class exclusion names',
    { ...FICTIONAL, domains: [...FICTIONAL.domains, { domain: 'www.talkchannel-one.example', tier: 3 }] },
    /its own excluded class "talk_channel" names/,
  );
  bad('a class with no criterion', { ...FICTIONAL, excluded_classes: [{ class: 'c', domains: ['x.example'] }] }, /criterion in words/);
});

describe('the published DRAFT seed (integrity only)', () => {
  const list = loadSourceAllowlist(DEFAULT_ALLOWLIST_PATH);

  test('it loads, is marked DRAFT, and every tier states its criterion', () => {
    assert.equal(list.status, 'DRAFT');
    assert.equal(list.tiers.length, 3);
    for (const t of list.tiers) assert.ok(t.criterion.length > 80, `tier ${t.tier} criterion`);
  });

  test('no listed domain is on the blocklist, except the cable channels its 1.2.0 stopgap blocks', () => {
    for (const e of list.entries) {
      if (!blocklist.blocks(`https://${e.domain}/`)) continue;
      // Blocklist category 11 is temporary: it is removed in the release that makes this list
      // the default, and until then the blocklist wins, as it always does.
      assert.equal(blocklist.categoryOf(`https://${e.domain}/`), 'cable_news_channel', `${e.domain} is on both lists`);
    }
  });

  describe('cable news channels: admitted for reporting only, under the tier-3 rule', () => {
    const CABLE = ['foxnews.com', 'foxbusiness.com', 'cnn.com', 'msnbc.com', 'ms.now', 'cnbc.com', 'newsnationnow.com'];
    // The policy once blocklist category 11 is gone: the same blocklist without that category.
    const raw = JSON.parse(readFileSync(DEFAULT_BLOCKLIST_PATH, 'utf8')) as { domains: { category: string }[] };
    const without = { ...raw, domains: raw.domains.filter((d) => d.category !== 'cable_news_channel') };
    const after = () => new SourcePolicy(loadSourceBlocklist(write('blocklist-without-cable.json', without)), list);

    test('every channel, of either lean, is a tier-3 entry with its own show and video exclusions, and no class excludes them', () => {
      assert.deepEqual(list.excludedClasses, []);
      for (const d of CABLE) {
        const e = list.entries.find((x) => x.domain === d);
        assert.equal(e?.tier, 3, d);
        assert.ok((e?.excluded_path_segments ?? []).length > 0, `${d} has per-domain exclusions`);
      }
    });

    test('while blocklist 1.2.0 is in force, the blocklist still refuses them first', () => {
      const p = new SourcePolicy(blocklist, list);
      for (const d of CABLE) assert.deepEqual(p.admit(`https://www.${d}/politics/story`), { admitted: false, reason: 'blocked' }, d);
    });

    test('once the stopgap is removed: reporting is admitted, and opinion, shows, video and transcripts are not', () => {
      const p = after();
      const cases: [string, string[]][] = [
        ['https://www.foxnews.com/politics/atf-suspends-federal-registration-approval-rules-certain-firearms', [
          'https://www.foxnews.com/opinion/some-piece',
          'https://www.foxnews.com/shows/hannity',
          'https://www.foxnews.com/transcript/hannity-interview-former-president-donald-trump',
          'https://video.foxnews.com/v/6300000000001',
          'https://www.foxnews.com/media/dana-perino-shares-how-she-secretly-pushed-back-reporters-during-white-house-briefings',
        ]],
        ['https://www.foxbusiness.com/economy/some-report', [
          'https://www.foxbusiness.com/fox-news-opinion/trumps-tariff-critics-trading-overblown-unfounded-fears',
          'https://www.foxbusiness.com/shows/varney-co',
          'https://www.foxbusiness.com/video/6300000000001',
        ]],
        ['https://www.cnn.com/2026/10/14/politics/some-report', [
          'https://transcripts.cnn.com/show/cnr/date/2026-10-14/segment/01',
          'https://www.cnn.com/2026/10/14/politics/video/some-clip',
          'https://www.cnn.com/audio/podcasts/all-there-is-with-anderson-cooper',
        ]],
        ['https://www.ms.now/news/some-report', [
          'https://www.ms.now/opinion/some-piece',
          'https://www.ms.now/rachel-maddow-show/maddowblog/guilfoyle-resigns-ambassador-greece-trump',
          'https://www.ms.now/morning-joe/watch/some-clip-2517285955752',
          'https://www.ms.now/transcript/2010-05-27-msna748861',
        ]],
        ['https://www.msnbc.com/news/some-report', ['https://www.msnbc.com/rachel-maddow-show/maddowblog/some-post']],
        ['https://www.cnbc.com/2026/10/14/cpi-inflation-breakdown-september-2026.html', [
          'https://www.cnbc.com/video/2026/10/14/michael-dell-on-ai-safety.html',
          'https://www.cnbc.com/investingclub/2026/10/13/some-column.html',
          'https://www.cnbc.com/mad-money/',
        ]],
        ['https://www.newsnationnow.com/politics/some-report/', [
          'https://www.newsnationnow.com/opinion/some-piece/',
          'https://www.newsnationnow.com/cuomo-show/some-segment/',
          'https://www.newsnationnow.com/latest-video/some-clip/',
        ]],
      ];
      for (const [news, out] of cases) {
        assert.deepEqual(p.admit(news), { admitted: true, tier: 3 }, news);
        for (const url of out) assert.deepEqual(p.admit(url), { admitted: false, reason: 'off_list' }, url);
      }
    });

    test('Newsmax and OAN are not on the list; the blocklist keeps them under category 4 in any case', () => {
      for (const d of ['newsmax.com', 'oann.com']) {
        assert.equal(list.entries.some((e) => e.domain === d), false, d);
        assert.equal(blocklist.categoryOf(`https://www.${d}/`), 'hyperpartisan_commentary', d);
        assert.deepEqual(after().admit(`https://www.${d}/politics/story`), { admitted: false, reason: 'blocked' }, d);
      }
    });
  });

  test('the same opinion rule applies to every tier-3 outlet', () => {
    const p = new SourcePolicy(blocklist, list);
    const tier3 = list.entries.filter((e) => e.tier === 3).map((e) => e.domain);
    assert.ok(tier3.length >= 10);
    for (const d of tier3) {
      assert.equal(p.admit(`https://${d}/2026/10/13/opinion/some-piece`).admitted, false, `${d} /opinion/`);
      assert.equal(p.admit(`https://${d}/commentary/some-piece`).admitted, false, `${d} /commentary/`);
    }
  });

  test('a record agency is admitted at tier 1 with subdomains and a look-alike is not', () => {
    const p = new SourcePolicy(blocklist, list);
    assert.deepEqual(p.admit('https://www.bls.gov/news.release/empsit.nr0.htm'), { admitted: true, tier: 1 });
    assert.deepEqual(p.admit('https://data.bls.gov/timeseries/LNS14000000'), { admitted: true, tier: 1 });
    assert.deepEqual(p.admit('https://notbls.gov/'), { admitted: false, reason: 'off_list' });
  });

  test('members\' own pages are not admitted (house.gov, senate.gov), but the clerk\'s vote records are', () => {
    const p = new SourcePolicy(blocklist, list);
    assert.equal(p.admit('https://someone.house.gov/media/press-releases/x').admitted, false);
    assert.equal(p.admit('https://someone.senate.gov/news/x').admitted, false);
    assert.deepEqual(p.admit('https://clerk.house.gov/Votes/2026123'), { admitted: true, tier: 1 });
  });
});
