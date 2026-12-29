// ── Card face — what the overlay may show, computed once, here ────────────────
//
// The owner's rule for the overlay: show, don't tell. The face of a card carries the
// speaker, a short claim label, the verdict sticker, a source's OWN words with its
// publisher's mark, numbers, dates and glyphs. Model-written sentences stay in the payload
// (the log page shows them behind a "?") and never reach the face. This file turns a cleared
// payload into exactly the fields the face needs, so the page has nothing to decide.
//
// Non-goals: no model calls, no judgment. The highlighted figure is mechanical
// (core/quote-highlight.ts); the excerpt only cuts a verbatim string shorter.

import type { ContextBubblePayload, SourceRef } from '../core/envelope.ts';
import { highlightRange, type TextRange } from '../core/quote-highlight.ts';
import { normalizeForVerbatimCompare } from '../core/verbatim.ts';
import type { MarkService } from '../marks/mark-service.ts';
import type { HistoryFace, ReceiptWire } from './types.ts';

/** About two lines of the receipt at the face's type size (24 px serif italic in a 582 px slot):
 *  the page clamps at two lines, so anything longer is cut here, around the figure, never by the page. */
export const RECEIPT_MAX_CHARS = 84;

const ELLIPSIS = '…';

/**
 * The quote cut to at most `max` characters around `range`, on word boundaries, with an
 * ellipsis at each cut. The highlight is returned in the new string's offsets. A quote that
 * already fits is returned as it is.
 */
export function excerptQuote(
  quote: string,
  range: TextRange | null,
  max: number = RECEIPT_MAX_CHARS,
): { text: string; highlight: TextRange | null } {
  if (quote.length <= max) return { text: quote, highlight: range };

  let from: number;
  let to: number;
  if (range === null) {
    from = 0;
    to = max;
  } else {
    const span = range.end - range.start;
    const room = Math.max(0, max - span);
    from = Math.max(0, range.start - Math.floor(room / 2));
    to = Math.min(quote.length, from + max);
    from = Math.max(0, to - max);
  }
  // Snap inward to word boundaries, but never into the highlight.
  if (from > 0) {
    const space = quote.indexOf(' ', from);
    if (space !== -1 && (range === null || space < range.start)) from = space + 1;
  }
  if (to < quote.length) {
    const space = quote.lastIndexOf(' ', to);
    if (space > from && (range === null || space >= range.end)) to = space;
  }
  const lead = from > 0 ? ELLIPSIS : '';
  const tail = to < quote.length ? ELLIPSIS : '';
  const body = quote.slice(from, to).replace(/[\s,;:–—-]+$/, '');
  const text = `${lead}${body}${tail}`;
  const highlight = range === null ? null : { start: range.start - from + lead.length, end: range.end - from + lead.length };
  return { text, highlight };
}

// ── A quote the provider cut ──────────────────────────────────────────────────
//
// Search excerpts are ~150 characters and end wherever the provider cut them, usually with "..."
// and often in the middle of a word ("...held more than 500 events in o...", "...Executive Director
// o..."). A lens quotes from them verbatim, so the verified quote can end on a fragment, and a
// fragment on a card reads as a mistake. What is STORED stays exactly as verified (the record, the
// payload, the quote gate); this is only what is SHOWN.
//
// The quote counts as cut when it ends with the provider's marker, when the excerpt continues with
// one right after it, or when it stops inside a word of the excerpt. Reaching the end of an excerpt
// proves nothing (many are short and complete). A cut quote loses its last word (which may be a
// fragment), then any dangling connective ("in", "would be"), and gets an ellipsis. It is only ever
// shortened at the end, on a word boundary, and the part kept is the quote's own characters; the
// highlighted figure is never cut off.

const PROVIDER_MARKER = /(?:\.{3}|…)\s*$/;
const MARKER_AT_START = /^\s*(?:\.{3}|…)/;
const SENTENCE_END = /[.!?]["'”’)\]]*$/;
const DANGLING = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'with', 'and', 'or', 'but', 'nor', 'from', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'would', 'will', 'shall', 'could', 'should', 'may', 'might',
  'that', 'which', 'who', 'whom', 'than', 'has', 'have', 'had', 'its', 'his', 'her', 'their', 'our', 'my', 'your',
  'this', 'these', 'those', 'into', 'over', 'under', 'about', 'after', 'before', 'between', 'per', 'via', 'not',
]);
/** Below this a trimmed quote says too little to be worth showing; the quote is left as it was. */
const MIN_CLEAN_CHARS = 12;

function endsMidWord(quote: string, excerpt: string): boolean {
  const q = normalizeForVerbatimCompare(quote);
  const e = normalizeForVerbatimCompare(excerpt);
  const at = e.indexOf(q);
  if (at === -1) return false;
  const next = e[at + q.length];
  return next !== undefined && /[\p{L}\p{N}]/u.test(next) && /[\p{L}\p{N}]$/u.test(q);
}

function continuesWithMarker(quote: string, excerpt: string): boolean {
  const q = normalizeForVerbatimCompare(quote);
  const e = normalizeForVerbatimCompare(excerpt);
  const at = e.indexOf(q);
  return at !== -1 && MARKER_AT_START.test(e.slice(at + q.length));
}

/**
 * The quote as it should be shown: never ending on a fragment. `excerpt` is the text the quote was
 * taken from (omit it for a title, which is not cut). `keepThrough` is the end offset of the
 * highlighted figure, which is never trimmed away. Returns the quote unchanged when it was not cut.
 */
export function cleanReceiptQuote(quote: string, excerpt?: string, keepThrough: number = 0): string {
  const trimmed = quote.trim();
  const hasMarker = PROVIDER_MARKER.test(trimmed);
  const cut =
    hasMarker || (excerpt !== undefined && (continuesWithMarker(trimmed, excerpt) || endsMidWord(trimmed, excerpt)));
  if (!cut) return quote;

  let body = trimmed.replace(PROVIDER_MARKER, '').trimEnd();
  // A finished sentence is not a fragment, whatever follows it.
  if (SENTENCE_END.test(body)) return hasMarker ? `${body}` : quote;

  const dropLastWord = (): void => {
    const next = body.replace(/\s*\S+$/, '').replace(/[\s,;:–—-]+$/, '');
    if (next.length >= keepThrough) body = next;
  };
  dropLastWord(); // the last word may be the fragment
  // Then any dangling connective: "...500 events in" reads as unfinished.
  for (;;) {
    const last = /(\S+)$/.exec(body)?.[1]?.toLowerCase().replace(/[^\p{L}']/gu, '') ?? '';
    if (!DANGLING.has(last) || body.length - last.length < keepThrough) break;
    const before = body.length;
    dropLastWord();
    if (body.length === before) break;
  }
  body = body.replace(/[\s,;:–—-]+$/, '');
  if (body.length < MIN_CLEAN_CHARS) return quote;
  return `${body}${ELLIPSIS}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-01-15" and "2026-01" become "Jan 2026"; a bare year stays; anything else is cut short. */
export function formatSourceDate(published: string | undefined | null): string | null {
  if (typeof published !== 'string') return null;
  const text = published.trim();
  if (text === '') return null;
  const iso = /^(\d{4})-(\d{2})(?:-\d{2})?/.exec(text);
  if (iso) {
    const month = Number(iso[2]);
    return month >= 1 && month <= 12 ? `${MONTHS[month - 1]} ${iso[1]}` : iso[1]!;
  }
  return text.length > 24 ? text.slice(0, 23) + ELLIPSIS : text;
}

/** The mark host for a URL: null when it cannot have one. Without a service, any http(s) host. */
export function markHostOf(url: string | undefined, marks: Pick<MarkService, 'hostOf'> | undefined): string | null {
  if (!url) return null;
  if (marks) return marks.hostOf(url);
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The receipt for a card: the first source with a verified quote, else the first source. */
export function receiptFor(
  claim: string,
  sources: readonly SourceRef[] | undefined,
  marks?: Pick<MarkService, 'hostOf'>,
): ReceiptWire | null {
  const list = sources ?? [];
  const source = list.find((s) => s && typeof s.quote === 'string' && s.quote.trim() !== '') ?? list[0];
  if (!source) return null;
  const quote = typeof source.quote === 'string' && source.quote.trim() !== '' ? source.quote.trim() : null;
  let cut: { text: string; highlight: TextRange | null } | null = null;
  if (quote !== null) {
    // The words shown are the verified quote with a provider-cut ending tidied (a title is whole).
    const shown = cleanReceiptQuote(quote, source.quote_is_title === true ? undefined : source.snippet, highlightRange(claim, quote)?.end ?? 0);
    cut = excerptQuote(shown, highlightRange(claim, shown));
  }
  return {
    publisher: source.publisher,
    date: formatSourceDate(source.published),
    quote: cut === null ? null : cut.text,
    highlight: cut === null ? null : cut.highlight,
    host: markHostOf(source.url, marks),
    ...(quote !== null && source.quote_is_title === true ? { headline: true as const } : {}),
  };
}

// ── History bubble ────────────────────────────────────────────────────────────

const YEAR_RANGE = /\b(?:1[89]|20)\d{2}\s?[–—-]\s?(?:(?:1[89]|20)\d{2}|\d{2})\b/;
const AMOUNT = /[$£€¥]\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:million|billion|trillion|thousand|[MBK])\b)?/;
const PERCENT = /\b\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b)/;
const YEAR = /\b(?:1[89]|20)\d{2}\b/;
const COUNT = /\b\d[\d,]*(?:\.\d+)?\s?(?:million|billion|trillion|thousand)\b/;

/**
 * The number that leads a history bubble, or null. Looked for in the bubble's own headline
 * and then its detail, never invented: in order of how much it says, a year range, an
 * amount, a percentage, a scaled count, a year. What is returned is the matched text.
 */
export function historyBig(payload: Pick<ContextBubblePayload, 'headline' | 'detail'>): string | null {
  for (const text of [payload.headline, payload.detail]) {
    if (!text) continue;
    for (const re of [YEAR_RANGE, AMOUNT, PERCENT, COUNT, YEAR]) {
      const m = re.exec(text);
      if (m) return m[0].trim();
    }
  }
  return null;
}

const ICONS: ReadonlyArray<[RegExp, string]> = [
  [/\b(transit|bus|buses|rail|train|route|fare)\b/i, 'bus'],
  [/\b(harbou?r|port|ferry|ship|marine|dock|coast)\b/i, 'anchor'],
];

function firstWords(text: string, n: number): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  return words.slice(0, n).join(' ');
}

export function historyFace(payload: ContextBubblePayload, marks?: Pick<MarkService, 'hostOf'>): HistoryFace {
  const label = firstWords(payload.topic || payload.headline, 4);
  const icon = ICONS.find(([re]) => re.test(`${payload.topic} ${payload.headline}`))?.[1] ?? null;
  return {
    big: historyBig(payload),
    label,
    icon,
    date: formatSourceDate(payload.source?.published),
    host: markHostOf(payload.source?.url, marks),
  };
}
