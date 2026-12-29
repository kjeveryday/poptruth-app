// ── Source blocklist tests ────────────────────────────────────────────────────
//
// The over-blocking risk called out in the task is the load-bearing one here:
// getting subdomain matching wrong in the "too aggressive" direction would
// silently gut the evidence base (BLS, CBO, GAO, the Federal Register are the
// exact kind of non-partisan sources §5.4 and docs/source-blocklist.md both
// call out as ones that must survive). Most of this file is that case, plus
// the "fail loudly" requirement for a missing or malformed artifact.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_BLOCKLIST_PATH,
  extractHostname,
  loadSourceBlocklist,
  matchesDomain,
} from './blocklist.ts';

// ── Loading the real, published artifact ─────────────────────────────────────

describe('loadSourceBlocklist — the published artifact', () => {
  const blocklist = loadSourceBlocklist();

  test('loads from the default path (docs/source-blocklist.json)', () => {
    assert.equal(DEFAULT_BLOCKLIST_PATH.endsWith('docs/source-blocklist.json'), true);
  });

  test('reports the version recorded in the artifact', () => {
    // §5.4 rule 13 / the artifact's amendment process: a session records the
    // version in force so a past verdict is judgeable against the policy that
    // produced it. If this ever changes it should be because the artifact's
    // changelog gained an entry, not by accident.
    assert.equal(blocklist.version, '1.2.0');
  });

  test('loads all 117 domains published in the artifact', () => {
    assert.equal(blocklist.entries.length, 117);
  });

  test('every one of the 117 domains blocks a URL on that exact host', () => {
    for (const entry of blocklist.entries) {
      assert.equal(
        blocklist.blocks(`https://${entry.domain}/some/path?q=1`),
        true,
        `expected "${entry.domain}" to block`,
      );
    }
  });

  test('every one of the 117 domains reports its published category', () => {
    for (const entry of blocklist.entries) {
      assert.equal(blocklist.categoryOf(`https://${entry.domain}/x`), entry.category);
    }
  });

  // ── Over-blocking: non-partisan government sources must survive ───────────
  //
  // docs/source-blocklist.md §"Known asymmetries" #4: BLS, CBO, GAO, CRS, and
  // the Federal Register are explicitly *not* blocked and are preferred
  // evidence. Getting subdomain matching wrong here — e.g. blocking all of
  // `.gov`, or blocking `house.gov` outright instead of just the two listed
  // committee subdomains — would silently gut the evidence base.

  test('bls.gov, cbo.gov, gao.gov, federalregister.gov are not blocked', () => {
    for (const domain of ['bls.gov', 'cbo.gov', 'gao.gov', 'federalregister.gov']) {
      assert.equal(blocklist.blocks(`https://${domain}/report`), false, `${domain} must not block`);
      assert.equal(blocklist.categoryOf(`https://${domain}/report`), null);
    }
  });

  test('house.gov itself is not blocked', () => {
    assert.equal(blocklist.blocks('https://www.house.gov/'), false);
    assert.equal(blocklist.blocks('https://house.gov/representatives'), false);
  });

  test('unrelated house.gov subdomains are not blocked', () => {
    // Neither of these is one of the two listed committee subdomains — a
    // hostname -> domain match must never run in reverse (domain -> hostname).
    assert.equal(blocklist.blocks('https://energycommerce.house.gov/'), false);
    assert.equal(blocklist.blocks('https://docs.house.gov/'), false);
  });

  test('the two listed committee subdomains of house.gov ARE blocked', () => {
    assert.equal(blocklist.blocks('https://democrats-appropriations.house.gov/press'), true);
    assert.equal(blocklist.categoryOf('https://democrats-appropriations.house.gov/press'), 'party_or_campaign');
    assert.equal(blocklist.blocks('https://waysandmeans.house.gov/news'), true);
    assert.equal(blocklist.categoryOf('https://waysandmeans.house.gov/news'), 'party_or_campaign');
  });

  // ── 1.1.0: reference mirrors, party committees, the class rule ────────────

  test('reference mirrors are blocked and the original reference work is not ("prefer the original")', () => {
    for (const mirror of ['wikiwand.com', 'notablewiki.org', 'wikimili.com', 'alchetron.com', 'wiki2.org', 'wikizero.com', 'explained.today', 'thereaderwiki.com']) {
      assert.equal(blocklist.categoryOf(`https://www.${mirror}/en/Some_Page`), 'reference_mirror', mirror);
    }
    assert.equal(blocklist.categoryOf('https://everything.explained.today/Some_Page/'), 'reference_mirror', 'a subdomain of a mirror');
    assert.equal(blocklist.blocks('https://en.wikipedia.org/wiki/Some_Page'), false);
  });

  test('the party committees added in 1.1.0 are symmetric: two per side', () => {
    const left = ['dccc.org', 'dscc.org'];
    const right = ['nrcc.org', 'nrsc.org'];
    for (const d of [...left, ...right]) assert.equal(blocklist.categoryOf(`https://${d}/`), 'party_or_campaign', d);
  });

  // ── 1.2.0: cable news channels (stopgap), generated reference works ───────

  test('cable news channels are blocked as a class, of every lean, and their parent networks are not', () => {
    for (const d of ['foxnews.com', 'foxbusiness.com', 'cnn.com', 'msnbc.com', 'ms.now', 'cnbc.com', 'newsnationnow.com']) {
      assert.equal(blocklist.categoryOf(`https://www.${d}/politics/some-story`), 'cable_news_channel', d);
    }
    // The broadcast networks' news divisions are not cable channels.
    assert.equal(blocklist.blocks('https://www.nbcnews.com/politics/some-story'), false);
    assert.equal(blocklist.blocks('https://www.cbsnews.com/news/some-story/'), false);
  });

  test('a reference work written by a generative model is blocked; an edited one is not', () => {
    assert.equal(blocklist.categoryOf('https://grokipedia.com/page/Some_Page'), 'generated_reference');
    assert.equal(blocklist.blocks('https://en.wikipedia.org/wiki/Some_Page'), false);
  });

  test('the class rule for interested sources is published in the artifact, with its criterion', () => {
    const rules = blocklist.interestedClass;
    assert.ok(rules, 'interested_class is loaded');
    assert.match(rules.criterion, /advocate for a candidate, a party or a cause/);
    assert.match(rules.criterion, /every party and every cause alike/);
    assert.ok(rules.candidate_office_words.includes('senate') && rules.candidate_joiners.includes('for'));
    assert.ok(rules.min_prefix_letters >= 3);
  });

  test('a hostname that merely contains a blocked string as a substring is not blocked', () => {
    // Guards against porting service-worker-ex.js's `r.link.includes(d)`
    // substring bug forward. "gov.il" is a listed entry; a URL path that
    // happens to contain that substring must not block.
    assert.equal(blocklist.blocks('https://example.com/report/gov.illustration.pdf'), false);
    // "reddit.com" is listed; a lookalike host that merely starts with it must
    // not block, since it is not the registrable domain nor a subdomain of it.
    assert.equal(blocklist.blocks('https://reddit.com.evil-mirror.example/'), false);
  });

  // ── www. / protocol / case variants ────────────────────────────────────────

  test('www. prefix is treated as the same host', () => {
    assert.equal(blocklist.blocks('https://www.reddit.com/r/politics'), true);
  });

  test('bare domain with no protocol still blocks', () => {
    assert.equal(blocklist.blocks('reddit.com/r/politics'), true);
  });

  test('http (not just https) blocks', () => {
    assert.equal(blocklist.blocks('http://breitbart.com/politics/'), true);
  });

  test('domain casing does not evade the blocklist', () => {
    assert.equal(blocklist.blocks('https://WWW.REDDIT.COM/'), true);
  });

  test('a subdomain of a blocked platform domain also blocks', () => {
    assert.equal(blocklist.blocks('https://old.reddit.com/r/politics'), true);
  });

  test('an unlisted, unrelated domain is not blocked and has no category', () => {
    assert.equal(blocklist.blocks('https://reuters.com/world/'), false);
    assert.equal(blocklist.categoryOf('https://reuters.com/world/'), null);
  });
});

// ── Matching helpers in isolation ─────────────────────────────────────────────

describe('matchesDomain / extractHostname', () => {
  test('matchesDomain: exact host matches', () => {
    assert.equal(matchesDomain('reddit.com', 'reddit.com'), true);
  });

  test('matchesDomain: subdomain matches', () => {
    assert.equal(matchesDomain('old.reddit.com', 'reddit.com'), true);
  });

  test('matchesDomain: does not match in reverse', () => {
    assert.equal(matchesDomain('house.gov', 'waysandmeans.house.gov'), false);
  });

  test('matchesDomain: does not do substring matching', () => {
    assert.equal(matchesDomain('notreddit.com', 'reddit.com'), false);
  });

  test('extractHostname strips www and lowercases', () => {
    assert.equal(extractHostname('https://WWW.Example.COM/path'), 'example.com');
  });

  test('extractHostname tolerates a missing protocol', () => {
    assert.equal(extractHostname('example.com/path'), 'example.com');
  });

  test('extractHostname returns null for unparseable input', () => {
    assert.equal(extractHostname('::not a url::'), null);
  });
});

// ── Fail loudly on a missing or malformed file ────────────────────────────────

describe('loadSourceBlocklist — failure modes', () => {
  let dir: string;

  const write = (name: string, contents: string): string => {
    const path = join(dir, name);
    writeFileSync(path, contents, 'utf8');
    return path;
  };

  test('setup', () => {
    dir = mkdtempSync(join(tmpdir(), 'blocklist-test-'));
  });

  test('missing file throws', () => {
    assert.throws(() => loadSourceBlocklist(join(dir, 'does-not-exist.json')), /could not read/);
  });

  test('malformed JSON throws', () => {
    const path = write('malformed.json', '{ not valid json');
    assert.throws(() => loadSourceBlocklist(path), /not valid JSON/);
  });

  test('an artifact without the class rule loads without one; a malformed rule fails loudly', () => {
    const base = { version: '2.0.0', domains: [{ domain: 'example.com', category: 'seo_artifact' }] };
    assert.equal(loadSourceBlocklist(write('no-class.json', JSON.stringify(base))).interestedClass, undefined);
    const bad = { ...base, interested_class: { criterion: 'c', candidate_office_words: [], candidate_joiners: ['for'], committee_tokens: ['pac'], min_prefix_letters: 4 } };
    assert.throws(() => loadSourceBlocklist(write('bad-class.json', JSON.stringify(bad))), /candidate_office_words/);
    const noCriterion = { ...base, interested_class: { candidate_office_words: ['senate'], candidate_joiners: ['for'], committee_tokens: ['pac'], min_prefix_letters: 4 } };
    assert.throws(() => loadSourceBlocklist(write('no-criterion.json', JSON.stringify(noCriterion))), /criterion/);
  });

  test('missing version field throws', () => {
    const path = write('no-version.json', JSON.stringify({ domains: [] }));
    assert.throws(() => loadSourceBlocklist(path), /"version"/);
  });

  test('missing domains array throws', () => {
    const path = write('no-domains.json', JSON.stringify({ version: '1.0.0' }));
    assert.throws(() => loadSourceBlocklist(path), /"domains"/);
  });

  test('empty domains array throws — a silently empty blocklist is the exact failure this must prevent', () => {
    const path = write('empty-domains.json', JSON.stringify({ version: '1.0.0', domains: [] }));
    assert.throws(() => loadSourceBlocklist(path), /zero domains/);
  });

  test('an entry with an unknown category throws', () => {
    const path = write(
      'bad-category.json',
      JSON.stringify({ version: '1.0.0', domains: [{ domain: 'example.com', category: 'not_a_real_category' }] }),
    );
    assert.throws(() => loadSourceBlocklist(path), /unknown category/);
  });

  test('an entry missing a domain string throws', () => {
    const path = write(
      'bad-domain.json',
      JSON.stringify({ version: '1.0.0', domains: [{ category: 'seo_artifact' }] }),
    );
    assert.throws(() => loadSourceBlocklist(path), /invalid "domain"/);
  });

  test('a duplicate domain throws', () => {
    const path = write(
      'duplicate.json',
      JSON.stringify({
        version: '1.0.0',
        domains: [
          { domain: 'example.com', category: 'seo_artifact' },
          { domain: 'example.com', category: 'advocacy' },
        ],
      }),
    );
    assert.throws(() => loadSourceBlocklist(path), /more than once/);
  });

  test('a well-formed minimal file loads successfully', () => {
    const path = write(
      'good.json',
      JSON.stringify({
        version: '9.9.9',
        domains: [{ domain: 'example.com', category: 'seo_artifact' }],
      }),
    );
    const blocklist = loadSourceBlocklist(path);
    assert.equal(blocklist.version, '9.9.9');
    assert.equal(blocklist.blocks('https://example.com'), true);
  });

  test('teardown', () => {
    rmSync(dir, { recursive: true, force: true });
  });
});
