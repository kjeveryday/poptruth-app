// ── Clean receipts: a provider-cut excerpt never ends a card on a fragment ─────
//
// Fifth real run (2026-10-13): receipts such as "...held more than 500 events in o" and
// "...appointed <name> Health Officer and Executive Director o..." went on cards, cut mid-word where
// the search provider cut the excerpt. Shown: trimmed to a word boundary, ellipsis at the cut, the
// highlighted figure kept, the characters of the quote never altered. Stored: exactly as verified.
// Fictional names and reworded text; the shapes are the real ones.

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import type { SourceRef } from '../core/envelope.ts';
import { normalizeSource } from '../log/projection.ts';
import { cleanReceiptQuote, receiptFor } from './face.ts';

const src = (snippet: string, quote: string, over: Partial<SourceRef> = {}): SourceRef => ({
  url: 'https://paper.example/2026/10/11/profile',
  publisher: 'paper.example',
  published: '2026-10-11',
  snippet,
  quote,
  ...over,
});

describe('cleanReceiptQuote', () => {
  test('a quote cut mid-word where the provider cut the excerpt loses the fragment and its dangling connective', () => {
    const snippet = 'Visiting smaller towns has become central to the campaign, with her team recently saying she’s held more than 500 events in o...';
    const quote = 'she’s held more than 500 events in o';
    const keep = quote.indexOf('500') + 3;
    assert.equal(cleanReceiptQuote(quote, snippet, keep), 'she’s held more than 500 events…');
  });

  test('a quote that itself ends with the provider\'s marker has it replaced by a proper ellipsis', () => {
    const quote = 'In August 2015, Mayor Duggan appointed her Health Officer and Executive Director o...';
    assert.equal(cleanReceiptQuote(quote, undefined, 0), 'In August 2015, Mayor Duggan appointed her Health Officer and Executive Director…');
  });

  test('two dangling words go: "would be" after a dropped fragment', () => {
    const snippet = 'Reyes has voted repeatedly against negotiating drug prices, arguing a free market solution would be m...';
    const quote = 'Reyes has voted repeatedly against negotiating drug prices, arguing a free market solution would be m';
    assert.equal(cleanReceiptQuote(quote, snippet, 0), 'Reyes has voted repeatedly against negotiating drug prices, arguing a free market solution…');
  });

  test('a quote that stops inside a word of the excerpt is a fragment even with no marker', () => {
    const snippet = 'The county voted fourteen times to weaken Medicaid in the last term.';
    assert.equal(cleanReceiptQuote('The county voted fourteen times to weaken Medi', snippet, 0), 'The county voted fourteen times to weaken…');
  });

  test('a quote that is whole is returned unchanged: reaching the end of a short excerpt proves nothing', () => {
    const snippet = 'Annual ridership rose 8 percent over the prior year, to 4.2 million trips';
    assert.equal(cleanReceiptQuote(snippet, snippet, 0), snippet);
    const sentence = 'Lee Marsh has voted 14 times to weaken Medicaid.';
    assert.equal(cleanReceiptQuote(sentence, `${sentence} Throughout his career...`, 0), sentence);
  });

  test('a finished sentence before the marker is kept, minus the marker', () => {
    assert.equal(cleanReceiptQuote('The board voted 7-2 to restore the route.... ', undefined, 0), 'The board voted 7-2 to restore the route....'.replace(/\.{3}$/, ''));
  });

  test('the highlighted figure is never trimmed away', () => {
    const quote = 'the plant employs more than 4000 peo';
    const snippet = `${quote}...`;
    const keep = quote.indexOf('4000') + 4;
    // The fragment goes; "more than" is dangling but the figure behind it is protected, so the
    // trim stops at the figure rather than eating into it.
    assert.equal(cleanReceiptQuote(quote, snippet, keep), 'the plant employs more than 4000…');
    // Even if the figure were the last word and the cut fell right after it.
    assert.ok(cleanReceiptQuote('the plant employs more than 4000', '...the plant employs more than 4000...', keep).includes('4000'));
  });

  test('what is kept is the quote\'s own characters, in order, plus one ellipsis', () => {
    const quote = 'she’s held more than 500 events in o';
    const out = cleanReceiptQuote(quote, `${quote}...`, 0);
    assert.ok(out.endsWith('…'));
    assert.ok(quote.startsWith(out.slice(0, -1)), 'a prefix of the quote');
  });

  test('a result too short to say anything leaves the quote as it was', () => {
    assert.equal(cleanReceiptQuote('Up to the o', 'Up to the o...', 0), 'Up to the o');
  });
});

describe('the card face and the log show the tidied quote; the record keeps the verified one', () => {
  const snippet = 'Visiting smaller towns has become central to the campaign, with her team recently saying she’s held more than 500 events in o...';
  const verified = 'she’s held more than 500 events in o';

  test('receiptFor trims it, and the highlight stays on the figure the claim shares', () => {
    const r = receiptFor('Calloway attended 500 public events', [src(snippet, verified)]);
    assert.equal(r!.quote, 'she’s held more than 500 events…');
    assert.equal(r!.quote!.slice(r!.highlight!.start, r!.highlight!.end), '500');
  });

  test('the source in the payload is untouched', () => {
    const source = src(snippet, verified);
    receiptFor('Calloway attended 500 public events', [source]);
    assert.equal(source.quote, verified);
  });

  test('the log projection shows the tidied quote with its own highlight, and does not touch the snippet', () => {
    const l = normalizeSource(src(snippet, verified), 'Calloway attended 500 public events');
    assert.equal(l.quote, 'she’s held more than 500 events…');
    assert.equal(l.quote!.slice(l.quote_highlight!.start, l.quote_highlight!.end), '500');
    assert.equal(l.snippet, snippet);
  });

  test('a headline receipt is whole, is flagged, and is not trimmed', () => {
    const title = 'Fact check: Calloway overstates claim she erased $700M in medical debt';
    const source = src('The program bought and retired debt with a face value of $700 million...', title, { title, quote_is_title: true });
    const r = receiptFor('Calloway erased $700M in medical debt', [source]);
    assert.equal(r!.headline, true);
    assert.equal(r!.quote, title);
    assert.equal(normalizeSource(source, 'Calloway erased $700M in medical debt').quote_is_title, true);
    assert.equal(receiptFor('x 5', [src(snippet, verified)])!.headline, undefined);
  });
});
