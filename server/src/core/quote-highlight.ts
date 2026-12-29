// ── Quote highlight ───────────────────────────────────────────────────────────
//
// The receipt on a card is a source's own words, and one figure in it is marked like
// a highlighter pen. That emphasis is editorial, so it is MECHANICAL and never a
// model's choice: only a number that appears in both the claim and the quote is
// marked, matched as an exact digit string after thousands separators are removed.
// No match, no highlight.
//
// Offsets are UTF-16 code-unit indices into the quote exactly as sent, so a page
// does `quote.slice(0, start)`, `quote.slice(start, end)`, `quote.slice(end)`.
//
// Non-goals: no spelled-out numbers ("nineteen hundred"), no unit conversion
// ("1.5" is not "1.50"), no fuzzy matching, no choosing the figure that "decides"
// the rating. Several matches are resolved by a fixed tie-break (below).

export interface TextRange {
  start: number;
  end: number;
}

interface NumberToken {
  /** Digits as written, thousands separators removed. Decimal point kept. */
  digits: string;
  start: number;
  end: number;
}

// "1,840" / "1 840" (thin or no-break space) / "1'840" / "905" / "3.9". A plain space is
// not a separator: "in 2022 905" is two numbers.
const NUMBER_RE = /\d{1,3}(?:[,   ']\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
const SEPARATORS_RE = /[,   ']/g;

function numbersIn(text: string): NumberToken[] {
  const out: NumberToken[] = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const start = m.index ?? 0;
    // A digit run glued to a letter ("A4", "B52") is a name, not a figure.
    const before = text[start - 1];
    if (before !== undefined && /[A-Za-z]/.test(before)) continue;
    out.push({ digits: m[0].replace(SEPARATORS_RE, ''), start, end: start + m[0].length });
  }
  return out;
}

/** A bare four-digit integer that reads as a calendar year. A year is still marked when it
 *  is the only shared number, but never in preference to another figure. */
function looksLikeYear(digits: string): boolean {
  return /^(?:19|20)\d{2}$/.test(digits);
}

const SCALE_WORD_RE = /^\s?(?:million|billion|trillion|thousand|percent|per cent)\b/i;
const SCALE_LETTER_RE = /^\s?[MBK]\b/;
const CURRENCY_RE = /[$£€¥]/;

/** Widens a number to the currency sign before it and the % or scale word after it. */
function widen(text: string, token: NumberToken): TextRange {
  let start = token.start;
  let end = token.end;
  const before = text[start - 1];
  if (before !== undefined && CURRENCY_RE.test(before)) start -= 1;
  const rest = text.slice(end);
  if (rest.startsWith('%')) end += 1;
  else {
    const word = SCALE_WORD_RE.exec(rest) ?? SCALE_LETTER_RE.exec(rest);
    if (word) end += word[0].length;
  }
  return { start, end };
}

/**
 * The figure to mark in `quote`, or null. A candidate is a number in the quote whose
 * digit string also appears in the claim. With several, the first rule that separates
 * them wins: a figure that is not a bare year, then the longer digit string, then the
 * earlier position.
 */
export function highlightRange(claim: string, quote: string): TextRange | null {
  if (!claim || !quote) return null;
  const wanted = new Set(numbersIn(claim).map((n) => n.digits));
  if (wanted.size === 0) return null;

  let best: NumberToken | null = null;
  for (const token of numbersIn(quote)) {
    if (!wanted.has(token.digits)) continue;
    if (best === null) {
      best = token;
      continue;
    }
    const yearNow = looksLikeYear(token.digits);
    const yearBest = looksLikeYear(best.digits);
    if (yearNow !== yearBest) {
      if (!yearNow) best = token;
    } else if (token.digits.length > best.digits.length) {
      best = token;
    }
  }
  return best === null ? null : widen(quote, best);
}
