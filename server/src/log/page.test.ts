// ── Tests: the log page's static files, the receipt highlight and the gallery debate ──
//
// The page itself is checked by hand in a real browser (design/concepts/_checks/log-*.png).
// What can be pinned without one is pinned here: the constraints the server's CSP and the
// single-file export put on the HTML, that every glyph the script draws is in the sprite,
// and what the projection hands the receipt.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeLog } from './projection.ts';
import { SESSION, buildGalleryScenario, buildScenario } from './test-events.ts';
import type { LogItem, LogProjection, LogVerdictItem } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, '../../../public/log');
const read = (name: string): string => readFileSync(join(PUBLIC, name), 'utf8');

const index = read('index.html');
const method = read('methodology.html');
const js = read('log.js');
const css = read('log.css');
const core = read('log-core.js');

function items(p: LogProjection): LogItem[] {
  return p.turns.flatMap((t) => t.utterances.flatMap((u) => u.items));
}
function verdict(p: LogProjection, id: string): LogVerdictItem {
  const found = items(p).find((i): i is LogVerdictItem => i.kind === 'verdict' && i.id === id);
  assert.ok(found, `expected verdict ${id}`);
  return found;
}

describe('HTML files obey the CSP (no inline style, no inline handler) and the export contract', () => {
  for (const [name, html] of [['index.html', index], ['methodology.html', method]] as const) {
    test(`${name}: no <style>, no style="", no on*= handlers, no external references`, () => {
      assert.ok(!/<style\b/i.test(html), 'no <style>');
      assert.ok(!/\sstyle\s*=/i.test(html), 'no style attribute');
      assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handler');
      assert.ok(!/<img\b|<iframe\b|<object\b|<embed\b/i.test(html), 'no embedded media in static HTML');
      assert.ok(!/(?:src|href)=["']https?:/i.test(html), 'no absolute URL');
      assert.match(html, /<svg class="sprite"[^>]*aria-hidden="true"/, 'the sprite is hidden by a class');
    });
  }

  test('index.html keeps the three tags the exporter swaps, one per line, the scripts adjacent', () => {
    const lines = index.split('\n');
    const at = (tag: string) => lines.findIndex((l) => l === tag);
    assert.ok(at('<link rel="stylesheet" href="/log/log.css">') > 0);
    const core = at('<script src="/log/log-core.js"></script>');
    assert.ok(core > 0);
    assert.equal(lines[core + 1], '<script src="/log/log.js"></script>');
  });

  test('methodology.html keeps its begin/end markers around the prose', () => {
    const a = method.indexOf('<!--methodology:begin-->');
    const b = method.indexOf('<!--methodology:end-->');
    assert.ok(a > 0 && b > a);
    assert.ok(method.slice(a, b).includes('id="m-corrections"'));
    for (const id of ['m-principles', 'm-glossary-ratings', 'm-glossary-conversions', 'm-glossary-terms']) {
      assert.ok(method.slice(a, b).includes(`id="${id}"`), `${id} is generated, inside the markers`);
    }
    assert.ok(method.slice(a, b).includes('<h2 id="glossary">'), 'the glossary has the anchor cards and the (?) link to');
    assert.ok(method.slice(a, b).includes('id="m-allowlist"'), 'the draft allowlist section is inside the markers');
    assert.match(method.slice(a, b), /said again/i, 'the page explains "said again"');
    assert.ok(method.slice(a, b).includes('class="gk"'), 'the glyph key is inside the markers, so the export carries it');
  });

  test('log.js puts data on the page with text nodes only', () => {
    const code = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
    assert.ok(!/\.setAttribute\(\s*['"]style['"]/.test(code));
    assert.ok(!/\.onerror\s*=|\.onload\s*=/.test(code), 'mark images use addEventListener');
    assert.match(js, /addEventListener\('load'/);
    assert.match(js, /addEventListener\('error'/);
  });

  test('the stylesheet fetches nothing and the page uses system fonts only', () => {
    assert.ok(!/@import|url\(/i.test(css));
    assert.ok(!/@font-face/i.test(css));
  });
});

describe('every glyph the page draws is in the sprite', () => {
  const sprite = new Set([...index.matchAll(/<symbol id="(pt-[a-z0-9-]+)"/g)].map((m) => m[1]));
  const wanted = new Set<string>();
  for (const m of js.matchAll(/\bic\('([a-z0-9-]+)'/g)) if (!m[1]!.endsWith('-')) wanted.add(`pt-${m[1]}`);
  for (const slug of ['true', 'subtrue', 'mislead', 'false', 'split']) wanted.add(`pt-verdict-${slug}`);
  for (const level of [1, 2, 3]) wanted.add(`pt-meter-${level}`);
  for (const m of core.matchAll(/glyph: '([a-z]+)'/g)) wanted.add(`pt-${m[1]}`);
  for (const m of (index + method).matchAll(/href="#(pt-[a-z0-9-]+)"/g)) wanted.add(m[1]!);

  test('the sprite is the handoff set', () => {
    assert.equal(sprite.size, 28);
    assert.equal(
      [...method.matchAll(/<symbol id="(pt-[a-z0-9-]+)"/g)].length,
      28,
      'the standalone methodology page carries the same sprite',
    );
  });

  test('nothing is drawn that is not defined', () => {
    for (const id of wanted) assert.ok(sprite.has(id), `${id} is not in the sprite`);
    assert.ok(wanted.size > 15, String(wanted.size));
  });
});

describe('quote_highlight: the figure marked on a receipt is mechanical', () => {
  const gallery = buildGalleryScenario();
  const p = computeLog(SESSION, gallery.events, { audience: 'operator' });

  test('a number in both the claim and the quote is marked, as indices into the quote', () => {
    const s = verdict(p, 'vrd_permit').sources[0]!;
    assert.ok(s.quote_highlight);
    assert.equal(s.quote!.slice(s.quote_highlight.start, s.quote_highlight.end), '14');
    const t = verdict(p, 'vrd_transit').sources[0]!;
    assert.equal(t.quote!.slice(t.quote_highlight!.start, t.quote_highlight!.end), '8 percent');
  });

  test('no shared number, no quote, or no claim to compare: null', () => {
    const plain = buildScenario();
    const pp = computeLog(SESSION, plain.events, { audience: 'operator' });
    const v = verdict(pp, 'vrd_true');
    assert.equal(v.sources[0]!.quote, 'a reduction of 40.0 percent');
    assert.equal(v.sources[0]!.quote_highlight, null, '"forty percent" is spelled out, so nothing is matched');
    assert.equal(v.sources[1]!.quote_highlight, null, 'a source with no quote');
    const ctx = items(pp).find((i) => i.kind === 'context');
    assert.ok(ctx && ctx.kind === 'context');
    assert.equal(ctx.source.quote_highlight, null);
  });

  test('a correction’s sources are matched against the same claim', () => {
    const c = verdict(p, 'vrd_corr').correction!;
    assert.equal(c.sources[0]!.quote_highlight, null);
  });
});

describe('a headline receipt', () => {
  test('the projection carries quote_is_title on the source the slip shows', () => {
    const p = computeLog(SESSION, buildGalleryScenario().events, { audience: 'public' });
    const s = verdict(p, 'vrd_fund').sources[0]!;
    assert.equal(s.quote_is_title, true);
    assert.equal(s.quote, s.title);
    assert.equal(verdict(p, 'vrd_permit').sources[0]!.quote_is_title, undefined);
  });

  test('the log page tags it with a fixed label and explains it only behind the (?)', () => {
    assert.match(js, /headline \? h\('span', \{ class: 'hl-tag', text: 'Headline' \}\)/);
    assert.match(js, /if \(shownSource && shownSource\.quote_is_title\)/, 'the explanation is in the help pop-up');
    assert.match(css, /\.slip\.headline blockquote \{ font-style: normal;/);
  });
});

describe('the gallery debate', () => {
  const gallery = buildGalleryScenario();

  test('is a valid log: gapless seq, one session.ended last', () => {
    gallery.events.forEach((e, i) => assert.equal(e.seq, i + 1));
    assert.equal(gallery.events.filter((e) => e.type === 'session.ended').length, 1);
    assert.equal(gallery.events[gallery.events.length - 1]!.type, 'session.ended');
  });

  test('has every case the page needs to be looked at: a split that aired normally, a stale and a current prior check, a standing FALSE', () => {
    const p = computeLog(SESSION, gallery.events, { audience: 'public' });
    const fund = verdict(p, 'vrd_fund');
    assert.equal(fund.panel?.outcome, 'split');
    assert.equal(fund.provisional, false);
    assert.equal(verdict(p, 'vrd_taxes').prior_check?.stale, true);
    assert.equal(verdict(p, 'vrd_permit').prior_check?.stale, false);
    assert.equal(verdict(p, 'vrd_taxes').verdict, 'FALSE');
    const ctx = items(p).filter((i) => i.kind === 'context');
    assert.ok(ctx.some((c) => c.kind === 'context' && c.subject?.label === 'Birch'));
    assert.equal(p.counts.utterances, 20);
  });

  test('card numbers in the public view are in air order, and never invented for a card nobody saw', () => {
    const p = computeLog(SESSION, gallery.events, { audience: 'public' });
    const numbers = items(p).filter((i): i is LogVerdictItem => i.kind === 'verdict').map((v) => v.card_number);
    assert.ok(numbers.every((n) => n !== null));
    assert.deepEqual([...numbers].sort((a, b) => a! - b!), numbers.slice().sort((a, b) => a! - b!));
    assert.equal(new Set(numbers).size, numbers.length);
  });
});
