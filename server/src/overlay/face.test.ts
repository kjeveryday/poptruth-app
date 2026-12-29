import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { excerptQuote, formatSourceDate, historyBig, historyFace, receiptFor } from './face.ts';
import { highlightRange } from '../core/quote-highlight.ts';
import type { ContextBubblePayload } from '../core/envelope.ts';

describe('excerptQuote', () => {
  test('a short quote is returned untouched', () => {
    const r = highlightRange('905', 'Open applications stood at 905.');
    assert.deepEqual(excerptQuote('Open applications stood at 905.', r), { text: 'Open applications stood at 905.', highlight: r });
  });

  test('a long quote is cut around the highlight, on word boundaries, and the highlight stays correct', () => {
    const quote =
      'Following a multi-year review of the permitting process and a staffing increase in the planning office, open applications stood at 905 at year-end 2025, down from 1,840 three years earlier, according to the annual report.';
    const range = highlightRange('the backlog is 905', quote)!;
    const out = excerptQuote(quote, range, 100);
    assert.ok(out.text.length <= 102, `length ${out.text.length}`);
    assert.ok(out.text.startsWith('…') && out.text.endsWith('…'));
    assert.equal(out.text.slice(out.highlight!.start, out.highlight!.end), '905');
    // Every piece between the ellipses is verbatim.
    const inner = out.text.replace(/^…/, '').replace(/…$/, '');
    assert.ok(quote.includes(inner));
  });

  test('no highlight: the start is kept, with a trailing ellipsis', () => {
    const out = excerptQuote('word '.repeat(60).trim(), null, 50);
    assert.ok(out.text.endsWith('…'));
    assert.ok(!out.text.startsWith('…'));
    assert.equal(out.highlight, null);
    assert.ok(out.text.length <= 51);
  });

  test('a highlight at the very start or end keeps a one-sided cut', () => {
    const quote = '905 applications were open, and the office said it expected that number to fall again through the following year as staffing recovered fully';
    const out = excerptQuote(quote, highlightRange('905', quote), 60);
    assert.ok(!out.text.startsWith('…'));
    assert.equal(out.text.slice(out.highlight!.start, out.highlight!.end), '905');
    const tailQuote = 'staffing recovered fully through the following year as the office said it expected that number to fall to 905';
    const out2 = excerptQuote(tailQuote, highlightRange('905', tailQuote), 60);
    assert.ok(!out2.text.endsWith('…'));
    assert.equal(out2.text.slice(out2.highlight!.start, out2.highlight!.end), '905');
  });
});

describe('formatSourceDate', () => {
  test('ISO dates become "Mon YYYY"; a bare year stays; free text is bounded; nothing is null', () => {
    assert.equal(formatSourceDate('2026-01-15'), 'Jan 2026');
    assert.equal(formatSourceDate('2025-11'), 'Nov 2025');
    assert.equal(formatSourceDate('2019'), '2019');
    assert.equal(formatSourceDate('Spring 2021'), 'Spring 2021');
    assert.equal(formatSourceDate('a very long free text published date string'), 'a very long free text p…');
    assert.equal(formatSourceDate(undefined), null);
    assert.equal(formatSourceDate('  '), null);
  });
});

describe('receiptFor', () => {
  const sources = [
    { url: 'https://a-site.example/x', publisher: 'A Site', published: '2026-01-10' },
    { url: 'https://harbor-data.example/p', publisher: 'Harbor Data', published: '2026-01-10', quote: 'Open applications stood at 905 at year-end.' },
  ];

  test('takes the first source with a verified quote, marks the shared figure, and names the mark host', () => {
    const r = receiptFor('the backlog is now 905', sources)!;
    assert.equal(r.publisher, 'Harbor Data');
    assert.equal(r.date, 'Jan 2026');
    assert.equal(r.host, 'harbor-data.example');
    assert.equal(r.quote!.slice(r.highlight!.start, r.highlight!.end), '905');
  });

  test('no quoted source: the first source, with no quote and no highlight', () => {
    const r = receiptFor('x 5', [sources[0]!])!;
    assert.equal(r.quote, null);
    assert.equal(r.highlight, null);
    assert.equal(r.publisher, 'A Site');
  });

  test('no sources: no receipt. A blocked or non-public host has no mark host.', () => {
    assert.equal(receiptFor('x', []), null);
    const r = receiptFor('x', [sources[0]!], { hostOf: () => null })!;
    assert.equal(r.host, null);
    assert.equal(receiptFor('x', [{ url: 'file:///etc/passwd', publisher: 'P' }])!.host, null);
  });
});

describe('history face', () => {
  const base: ContextBubblePayload = {
    kind: 'record_context',
    subject_roster_id: 'r1',
    topic: 'Northshore transit co-op, general manager',
    headline: 'Ran the Northshore Bus Co-op, 2014–2020',
    detail: 'General manager during the 2018 route consolidation.',
    source: { url: 'https://ledger.example/a', publisher: 'Ledger', published: '2018-05-01' },
    confidence: 0.9,
    relevance: 0.9,
  };

  test('the number is taken from the bubble’s own text, a range first', () => {
    assert.equal(historyBig(base), '2014–2020');
    assert.equal(historyBig({ headline: 'Raised $4.2 million in fees', detail: '' }), '$4.2 million');
    assert.equal(historyBig({ headline: 'Turnout of 61.5% in the last cycle', detail: '' }), '61.5%');
    assert.equal(historyBig({ headline: 'Elected in 2019', detail: '' }), '2019');
    assert.equal(historyBig({ headline: 'Served on the harbor board', detail: 'for six years' }), null);
  });

  test('falls back to the detail when the headline has no figure', () => {
    assert.equal(historyBig({ headline: 'Chaired the board', detail: 'The levy was introduced in 2019.' }), '2019');
  });

  test('label is the topic cut to four words; icon from a keyword; date and host from the source', () => {
    const f = historyFace(base);
    assert.equal(f.label, 'Northshore transit co-op, general');
    assert.equal(f.icon, 'bus');
    assert.equal(f.date, 'May 2018');
    assert.equal(f.host, 'ledger.example');
    assert.equal(historyFace({ ...base, topic: 'Budget', headline: 'x' }).icon, null);
  });
});
