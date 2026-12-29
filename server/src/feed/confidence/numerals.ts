// ── Numerals ──────────────────────────────────────────────────────────────────
//
// Pure, dependency-free detection of numeral-shaped substrings in an utterance's
// `text`. Rule 23 (prds/live-event-feed.md §4.6) suppresses an utterance when a
// low-confidence span overlaps a numeral — per CLAUDE.md, a misheard figure
// producing a confident FALSE is the worst failure mode this system has, and the
// ASR may render the same spoken number as either "9.1 percent" or "nine point
// one percent" depending on its smart-formatter. Both must be caught.
//
// Non-goals:
//   - Does not parse a numeral to its numeric value ("twelve hundred" -> 1200).
//     The gate only needs to know THAT a span is a numeral, not what it names.
//   - `kind` is a best-effort classification for logging/debugging only. The
//     gate's suppression logic treats every kind identically — do not branch on
//     it downstream.
//   - Spoken year phrasing ("twenty twenty-two") is not specially recognized; it
//     falls through to the generic spelled-number run detector below and is
//     still caught, just tagged `spelled` instead of `year`. Digit years
//     ("2022") ARE recognized as `year`.
//
// Detection bias: like proper-nouns.ts, this module prefers over-detection. A
// span wrongly flagged as a numeral costs one avoidable suppression check; a
// numeral missed entirely can let a misheard figure air un-suppressed.

export type NumeralKind = 'digit' | 'spelled' | 'ordinal' | 'percent' | 'currency' | 'year';

export interface NumeralSpan {
  start: number;
  end: number;
  text: string;
  kind: NumeralKind;
}

// ── Word lists for spelled-out numbers ──────────────────────────────────────────

const ONES = new Set([
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
  'eighteen', 'nineteen',
]);

const TENS = new Set([
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
]);

const SCALES = new Set(['hundred', 'thousand', 'million', 'billion', 'trillion']);

const ORDINAL_ONES = new Set([
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth',
  'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth',
  'seventeenth', 'eighteenth', 'nineteenth',
]);

const ORDINAL_TENS = new Set([
  'twentieth', 'thirtieth', 'fortieth', 'fiftieth', 'sixtieth', 'seventieth',
  'eightieth', 'ninetieth',
]);

/** "point" only counts inside a run already recognized as a number ("nine point one"). */
const CONNECTORS = new Set(['and', 'point']);

const CURRENCY_WORDS = new Set(['dollars', 'dollar', 'cents', 'cent', 'euros', 'pounds']);
const PERCENT_WORDS = new Set(['percent', 'pct']);

function isPlainNumberWord(lower: string): boolean {
  return ONES.has(lower) || TENS.has(lower) || SCALES.has(lower);
}

function isOrdinalNumberWord(lower: string): boolean {
  return ORDINAL_ONES.has(lower) || ORDINAL_TENS.has(lower);
}

/** "ninety-one", "twenty-first" — a hyphenated compound where each part is a number word. */
function isHyphenCompoundNumberWord(lower: string): boolean {
  if (!lower.includes('-')) return false;
  const parts = lower.split('-');
  return parts.every((p) => isPlainNumberWord(p) || isOrdinalNumberWord(p));
}

/** "twenty-first", "ninety-ninth" — a compound that is itself ordinal, unlike "ninety-one". */
function isHyphenCompoundOrdinalWord(lower: string): boolean {
  if (!lower.includes('-')) return false;
  const parts = lower.split('-');
  return (
    parts.every((p) => isPlainNumberWord(p) || isOrdinalNumberWord(p)) &&
    parts.some((p) => isOrdinalNumberWord(p))
  );
}

function isNumberWord(lower: string): boolean {
  return isPlainNumberWord(lower) || isOrdinalNumberWord(lower) || isHyphenCompoundNumberWord(lower);
}

function isOrdinalWord(lower: string): boolean {
  return isOrdinalNumberWord(lower) || isHyphenCompoundOrdinalWord(lower);
}

// ── Tokenizer (letters-only, hyphen-aware) ──────────────────────────────────────

interface Token {
  start: number;
  end: number;
  text: string;
}

const WORD_TOKEN_RE = /[A-Za-z]+(?:-[A-Za-z]+)*/g;

function tokenizeWords(text: string): Token[] {
  const tokens: Token[] = [];
  WORD_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD_TOKEN_RE.exec(text)) !== null) {
    tokens.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  return tokens;
}

// ── Digit-based numerals ─────────────────────────────────────────────────────────

// Order matters: more specific alternatives must be tried before the bare `\d+`
// fallback, since regex alternation picks the first alternative that matches at
// a given start position, not the longest.
const DIGIT_NUMBER_RE =
  /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\d+(?:st|nd|rd|th)\b|\d+/gi;

function isYearLike(digits: string): boolean {
  return /^\d{4}$/.test(digits) && Number(digits) >= 1000 && Number(digits) <= 2999;
}

function detectDigitNumerals(text: string): NumeralSpan[] {
  const spans: NumeralSpan[] = [];
  DIGIT_NUMBER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DIGIT_NUMBER_RE.exec(text)) !== null) {
    const raw = m[0];
    let start = m.index;
    let end = m.index + raw.length;

    // Currency: a $/£/€ symbol immediately (whitespace-tolerant) before the match.
    let before = start - 1;
    while (before >= 0 && /\s/.test(text[before]!)) before--;
    const currencySymbol = before >= 0 && /[$£€]/.test(text[before]!);
    if (currencySymbol) start = before;

    // Percent or currency word immediately (whitespace-tolerant) after the match.
    let after = end;
    while (after < text.length && /\s/.test(text[after]!)) after++;
    const trailingWordMatch = /^[A-Za-z]+/.exec(text.slice(after));
    const trailingWord = trailingWordMatch?.[0]?.toLowerCase();
    const trailingIsPercentSign = text[end] === '%';

    let kind: NumeralKind = /(st|nd|rd|th)$/i.test(raw) ? 'ordinal' : 'digit';

    if (currencySymbol || (trailingWord && CURRENCY_WORDS.has(trailingWord))) {
      kind = 'currency';
      if (trailingWord && CURRENCY_WORDS.has(trailingWord)) {
        end = after + trailingWordMatch![0].length;
      }
    } else if (trailingIsPercentSign) {
      kind = 'percent';
      end = end + 1;
    } else if (trailingWord && PERCENT_WORDS.has(trailingWord)) {
      kind = 'percent';
      end = after + trailingWordMatch![0].length;
    } else if (kind === 'digit' && isYearLike(raw)) {
      kind = 'year';
    }

    spans.push({ start, end, text: text.slice(start, end), kind });
  }
  return spans;
}

// ── Spelled-out numerals ─────────────────────────────────────────────────────────

function detectSpelledNumerals(text: string): NumeralSpan[] {
  const tokens = tokenizeWords(text);
  const spans: NumeralSpan[] = [];
  let i = 0;

  while (i < tokens.length) {
    const lower = tokens[i]!.text.toLowerCase();
    if (!isNumberWord(lower)) {
      i++;
      continue;
    }

    // Extend the run through subsequent number words, and through a connector
    // ("and" / "point") only when a number word immediately follows it — this
    // stops "nine and cheese" from swallowing "cheese".
    let j = i;
    let sawOrdinal = isOrdinalWord(lower);
    while (j + 1 < tokens.length) {
      const nextLower = tokens[j + 1]!.text.toLowerCase();
      if (isNumberWord(nextLower)) {
        j++;
        if (isOrdinalWord(nextLower)) {
          sawOrdinal = true;
        }
        continue;
      }
      if (CONNECTORS.has(nextLower) && j + 2 < tokens.length) {
        const afterConnector = tokens[j + 2]!.text.toLowerCase();
        if (isNumberWord(afterConnector)) {
          j += 2;
          continue;
        }
      }
      break;
    }

    let start = tokens[i]!.start;
    let end = tokens[j]!.end;
    let kind: NumeralKind = sawOrdinal ? 'ordinal' : 'spelled';

    // Look one token past the run for a percent/currency word.
    if (j + 1 < tokens.length) {
      const trailing = tokens[j + 1]!.text.toLowerCase();
      if (PERCENT_WORDS.has(trailing)) {
        kind = 'percent';
        end = tokens[j + 1]!.end;
      } else if (CURRENCY_WORDS.has(trailing)) {
        kind = 'currency';
        end = tokens[j + 1]!.end;
      }
    }

    spans.push({ start, end, text: text.slice(start, end), kind });
    i = j + 1;
  }

  return spans;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Detect numeral-shaped spans in `text`: digits, spelled-out numbers, ordinals,
 * percentages, currency amounts, and years. Returns spans in reading order,
 * character offsets into `text`.
 */
export function detectNumerals(text: string): NumeralSpan[] {
  const digitSpans = detectDigitNumerals(text);
  const spelledSpans = detectSpelledNumerals(text);
  return [...digitSpans, ...spelledSpans].sort((a, b) => a.start - b.start);
}
