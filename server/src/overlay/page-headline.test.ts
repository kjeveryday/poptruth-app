// ── The overlay page: a headline receipt looks like a headline ─────────────────
//
// A receipt whose words are the article's title (`receipt.headline`, from
// `source.quote_is_title`) is set as a headline: upright, no quote marks, and a fixed
// HEADLINE tag. Show, don't tell: nothing written about it reaches the face. The page's
// own slip functions are lifted out of overlay.js and run here, so this checks the markup
// the page really builds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../public/overlay');
const js = readFileSync(join(DIR, 'overlay.js'), 'utf8');
const css = readFileSync(join(DIR, 'overlay.css'), 'utf8');

/** A top-level `function name(` … `\n}\n` from overlay.js. */
function fn(name: string): string {
  const start = js.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `overlay.js defines ${name}`);
  const end = js.indexOf('\n}\n', start);
  return js.slice(start, end + 3);
}

type Receipt = { publisher: string; date: string | null; quote: string | null; highlight: { start: number; end: number } | null; host: string | null; headline?: true };
const page = runInNewContext(
  ['escapeHtml', 'monogram', 'quoteHtml', 'pmark', 'receiptOf', 'slipHtml'].map(fn).join('\n') +
    '\n({ slipHtml, receiptOf })',
  { MARK_OVERRIDES: {}, MARK_BASE: '/marks/' },
) as { slipHtml: (r: Receipt | null) => string; receiptOf: (card: unknown) => Receipt | null };

const base: Receipt = {
  publisher: 'Port Alder Ledger',
  date: 'Jun 2023',
  quote: 'Transit board raises base fare to $2.00',
  highlight: { start: 34, end: 39 },
  host: null,
};

test('a headline receipt is tagged, upright and unquoted; the figure is still marked', () => {
  const html = page.slipHtml({ ...base, headline: true });
  assert.match(html, /<figure class="slip headline">/);
  assert.match(html, /<span class="hl-tag">Headline<\/span><time>Jun 2023<\/time>/, 'a fixed tag, before the date');
  assert.ok(!html.includes('class="qm"'), 'no quote marks round a headline');
  assert.match(html, /<blockquote>Transit board raises base fare to <mark>\$2\.00<\/mark><\/blockquote>/);
});

test('a quoted passage is unchanged: quote marks, no tag', () => {
  const html = page.slipHtml(base);
  assert.match(html, /<figure class="slip">/);
  assert.ok(!html.includes('hl-tag'));
  assert.equal((html.match(/class="qm"/g) ?? []).length, 2);
});

test('a slip with no quote carries no tag, whatever the flag says', () => {
  const html = page.slipHtml({ ...base, quote: null, highlight: null, headline: true });
  assert.match(html, /<figure class="slip bare">/);
  assert.ok(!html.includes('hl-tag'));
});

test('an older sender with no face fields: quote_is_title on the source still marks the headline', () => {
  const card = { payload: { sources: [{ publisher: 'P', published: '2023', quote: 'A title', quote_is_title: true }] } };
  assert.equal(page.receiptOf(card)!.headline, true);
  const plain = { payload: { sources: [{ publisher: 'P', published: '2023', quote: 'A passage' }] } };
  assert.equal(page.receiptOf(plain)!.headline, undefined);
});

test('the headline is still set in the receipt serif, not our own type', () => {
  const rule = /\.slip\.headline blockquote \{([^}]*)\}/.exec(css);
  assert.ok(rule, 'a rule for the headline slip');
  assert.match(rule[1]!, /font-style: normal/);
  assert.ok(!/font-family|font:/.test(rule[1]!), 'it keeps the slip blockquote family (--serif) and only changes style and weight');
});
