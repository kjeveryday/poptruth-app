// ── Figure backstop — an understated or rounded number is not a falsehood ─────
//
// MEASURED 2026-10-13 (fifth run): a candidate said he had "attended four hundred and seventy
// five public events". The only receipt was a local outlet saying his team had "held more than
// 500 events". Two lenses rated it FALSE. He understated his own tally; the figures are
// campaign self-counts in any case. The lenses treated any numeric mismatch as falsity, with no
// sense of direction or materiality. The lens rules now say so (definitions.ts, principle 5);
// this is the mechanical half, for when a model applies them badly.
//
// WHAT IT DOES. After the panel, for a FALSE or MISLEADING verdict, it looks at the verified
// quotes and the claim. If the only figures the quotes can be compared with the claim's are
// differences that cannot make the claim false, the verdict does not air: the claim ends
// `claim.unrated` with `number_not_contradicted`.
//
// WHY NOT-RATED AND NOT "CAP AT SUBSTANTIALLY TRUE". A cap is an affirmative verdict, and this
// check has no standing to give one: it reads numbers and nothing else, so it cannot see that
// "Reyes cut taxes by 5%" is contradicted by "Reyes raised taxes by 5.1%". Capping would turn a
// genuinely false claim into one that airs as substantially true. Not rating it can only cost a
// rating, never invent one, which is the conservative failure for a mechanical rule. The lens
// rules (prompt) are what produce SUBSTANTIALLY TRUE.
//
// WHEN IT FIRES. All of these must hold, or it does nothing:
//   1. The verdict is FALSE or MISLEADING.
//   2. Every verified quote contains at least one figure that pairs with a figure in the claim
//      (same thing counted: they share a unit word such as "events", "jobs", "dollars").
//   3. Every such pair is benign, and at least one differs:
//        - within FIGURE_TOLERANCE of each other (rounding or approximation), and both at least
//          MIN_TOLERANCE_MAGNITUDE (so 20 against 21 is a wrong count, not rounding); or
//        - the quote's figure is LARGER and the claim is an understatement of an
//          achievement the speaker is crediting themselves with (the claim says "visited",
//          "attended", "created"...), at least UNDERSTATEMENT_FLOOR of it, and the claim has no
//          word that makes more of it unfavourable ("missed", "debt", "cost"...).
//   4. The aired explanation talks about those figures. A verdict that rests on something else
//      (a context the figures do not touch) is left alone.
// Percentages and years never pair (a rounded percentage is the lenses' call, and 2018 against
// 2019 is 0.05% apart and entirely wrong). A figure with no counterpart in the quotes is
// ignored: a receipt that is silent about it cannot be what makes the claim false.
// "Direction cannot be determined mechanically" is every case not listed: do nothing.

import type { Verdict } from '../core/envelope.ts';

/** Initial values. Tuning them against real claims is part of the next run. */
export const FIGURE_TOLERANCE = 0.05;
/** Below this magnitude a relative tolerance is not rounding: "20" against "21" is a wrong count. */
export const MIN_TOLERANCE_MAGNITUDE = 100;
/** An understatement this far below the receipt's figure is a different quantity, not an understatement. */
export const UNDERSTATEMENT_FLOOR = 0.8;

type Qualifier = 'exact' | 'lower' | 'upper' | 'approx';

export interface Figure {
  value: number;
  qualifier: Qualifier;
  /** Stemmed words naming what is counted; empty when nothing identifies it. */
  units: Set<string>;
  percent: boolean;
  start: number;
  end: number;
}

// ── Reading numbers ───────────────────────────────────────────────────────────

const ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES: Record<string, number> = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };
const DIGIT_SCALE: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };

/** Words that say nothing about WHAT is counted. */
const GENERIC = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'with', 'and', 'or', 'from', 'as', 'is', 'are', 'was', 'were',
  'public', 'different', 'separate', 'total', 'new', 'more', 'other', 'various', 'major', 'individual', 'additional',
  'overall', 'last', 'this', 'that', 'his', 'her', 'their', 'our', 'my', 'over', 'per', 'across', 'so', 'far', 'since',
  'about', 'around', 'than', 'at', 'least', 'official', 'campaign', 'own', 'have', 'has', 'had', 'been', 'he', 'she', 'they',
  'it', 'who', 'which', 'there', 'now', 'also', 'only', 'just', 'some', 'many', 'such', 'these', 'those',
]);

function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('es') && /(?:ch|sh|x|s|z)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

const LOWER = ['more than', 'over', 'at least', 'upwards of', 'upward of', 'in excess of', 'exceeding', 'north of', 'beyond'];
const UPPER = ['less than', 'fewer than', 'under', 'at most', 'up to', 'below', 'no more than'];
const APPROX = ['about', 'around', 'roughly', 'approximately', 'nearly', 'almost', 'some', 'close to', 'circa'];

function qualifierBefore(text: string, start: number): Qualifier {
  const before = text.slice(Math.max(0, start - 20), start).toLowerCase().replace(/\s+/g, ' ').trimEnd();
  const endsWith = (list: readonly string[]): boolean => list.some((p) => before.endsWith(p) && (before.length === p.length || !/[a-z]/.test(before[before.length - p.length - 1] ?? ' ')));
  if (endsWith(UPPER)) return 'upper';
  if (endsWith(LOWER)) return 'lower';
  if (endsWith(APPROX)) return 'approx';
  return 'exact';
}

function unitsAfter(text: string, end: number): Set<string> {
  const out = new Set<string>();
  const rest = text.slice(end);
  // Up to three words, stopping at the end of the clause.
  const clause = rest.split(/[.;:!?()—]|,\s/)[0] ?? '';
  const words = clause.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  for (const w of words.slice(0, 4)) {
    // The next figure, or the next clause, ends what this one is counting.
    if (w in ONES || w in TENS || w === 'hundred' || w in SCALES || w === 'and' || w === 'but' || w === 'while') break;
    if (GENERIC.has(w) || w.length < 3) continue;
    out.add(stem(w));
    if (out.size >= 3) break;
  }
  return out;
}

function isYear(value: number, raw: string): boolean {
  return Number.isInteger(value) && value >= 1800 && value <= 2100 && !raw.includes(',');
}

/** The figures in a text, in reading order. Years and unparseable runs are skipped. */
export function extractFigures(text: string): Figure[] {
  const found: Figure[] = [];

  // Digits: "500", "1,200", "$700M", "3.1 percent", "500+".
  const digit = /(\$)?(\d[\d,]*(?:\.\d+)?)(\s?(?:%|percent\b|thousand\b|million\b|billion\b|trillion\b|[kmb]\b))?(\+)?/gi;
  for (const m of text.matchAll(digit)) {
    const raw = m[2]!;
    const base = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(base)) continue;
    const suffix = (m[3] ?? '').trim().toLowerCase();
    const percent = suffix === '%' || suffix === 'percent';
    const scale = percent ? 1 : (DIGIT_SCALE[suffix] ?? 1);
    const value = base * scale;
    if (!percent && suffix === '' && isYear(base, raw)) continue;
    const start = m.index!;
    const end = start + m[0].length;
    const qualifier = m[4] === '+' ? 'lower' : qualifierBefore(text, start);
    found.push({ value, qualifier, units: unitsAfter(text, end), percent, start, end });
  }

  // Spelled-out runs: "four hundred and seventy five", "one hundred", "twelve million".
  const wordRe = /[a-z]+/gi;
  const tokens = [...text.matchAll(wordRe)].map((m) => ({ w: m[0].toLowerCase(), start: m.index!, end: m.index! + m[0].length }));
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    const isNum = (w: string): boolean => w in ONES || w in TENS || w === 'hundred' || w in SCALES;
    if (!isNum(t.w)) {
      i++;
      continue;
    }
    let j = i;
    let total = 0;
    let current = 0;
    let any = false;
    while (j < tokens.length) {
      const w = tokens[j]!.w;
      const gapOk = j === i || /^[\s-]+$/.test(text.slice(tokens[j - 1]!.end, tokens[j]!.start));
      if (!gapOk) break;
      if (w in ONES) current += ONES[w]!;
      else if (w in TENS) current += TENS[w]!;
      else if (w === 'hundred') current = (current === 0 ? 1 : current) * 100;
      else if (w in SCALES) {
        total += (current === 0 ? 1 : current) * SCALES[w]!;
        current = 0;
      } else if (w === 'and' && j + 1 < tokens.length && isNum(tokens[j + 1]!.w) && (total > 0 || current >= 100)) {
        // "four hundred AND seventy five"
      } else break;
      if (w !== 'and') any = true;
      j++;
    }
    if (any) {
      const start = tokens[i]!.start;
      const end = tokens[j - 1]!.end;
      const value = total + current;
      // A lone "one" ("one of the", "no one") names nothing.
      if (!(j - i === 1 && t.w === 'one')) {
        found.push({ value, qualifier: qualifierBefore(text, start), units: unitsAfter(text, end), percent: false, start, end });
      }
    }
    i = Math.max(j, i + 1);
  }

  // A spelled run may sit inside a digit match's span ("3 million"): keep the first of any overlap.
  found.sort((a, b) => a.start - b.start);
  const out: Figure[] = [];
  for (const f of found) {
    const last = out[out.length - 1];
    if (last && f.start < last.end) continue;
    out.push(f);
  }
  return out;
}

// ── The check ─────────────────────────────────────────────────────────────────

/**
 * Verbs by which a speaker credits themselves with an accumulated amount. Understating one of
 * these does not help the speaker. Closed on purpose: a verb not listed means the direction is
 * unknown and the understatement rule does nothing.
 */
const CREDIT_VERB = /\b(?:visited|attended|held|hosted|created|added|built|opened|raised|secured|delivered|passed|signed|earned|won|served|answered|knocked|met|helped|funded|hired|appointed|launched|completed|registered)\b/i;

/** Words that make MORE of the quantity unfavourable to the speaker, where understating would help them. */
const UNFAVOURABLE = /\b(?:missed|lost|cost|costs|owes?|owed|debt|deficit|spent|wasted|closed|fired|laid|killed|taxes?|failed|skipped|absent|against|unemployed|deaths?|crimes?|cuts?|cut)\b/i;

type PairVerdict = 'identical' | 'benign' | 'adverse';

function sharesUnit(a: Figure, b: Figure): boolean {
  for (const u of a.units) if (b.units.has(u)) return true;
  return false;
}

function judgePair(claimFigure: Figure, quoteFigure: Figure, understatementAllowed: boolean): PairVerdict {
  const c = claimFigure.value;
  const q = quoteFigure.value;
  if (c === q) return 'identical';
  const larger = Math.max(c, q);
  const withinTolerance = Math.abs(c - q) / larger <= FIGURE_TOLERANCE && larger >= MIN_TOLERANCE_MAGNITUDE;
  if (withinTolerance) return 'benign';
  // The receipt's figure is the larger one (and not an upper bound): the claim is the smaller.
  if (understatementAllowed && c < q && quoteFigure.qualifier !== 'upper' && c / q >= UNDERSTATEMENT_FLOOR) return 'benign';
  return 'adverse';
}

export interface FigureBackstopInput {
  claim: string;
  verdict: Verdict;
  /** The explanation that airs with the verdict. */
  explanation: string;
  /** The verified quotes of the receipts. */
  quotes: readonly string[];
}

export interface FigureBackstopResult {
  /** True: the verdict rests only on a difference that cannot make the claim false; do not air it. */
  fire: boolean;
  /** Why, for the pipeline stage detail. Empty when it did not fire. */
  detail: string;
}

const NO_FIRE: FigureBackstopResult = { fire: false, detail: '' };

export function figureBackstop(input: FigureBackstopInput): FigureBackstopResult {
  if (input.verdict !== 'FALSE' && input.verdict !== 'MISLEADING') return NO_FIRE;
  if (input.quotes.length === 0) return NO_FIRE;

  const claimFigures = extractFigures(input.claim).filter((f) => !f.percent && f.units.size > 0);
  if (claimFigures.length === 0) return NO_FIRE;

  const understatementAllowed = CREDIT_VERB.test(input.claim) && !UNFAVOURABLE.test(input.claim);

  let anyDifference = false;
  const talkedAbout = new Set<number>();
  for (const quote of input.quotes) {
    const quoteFigures = extractFigures(quote).filter((f) => !f.percent);
    let paired = false;
    for (const q of quoteFigures) {
      for (const c of claimFigures) {
        if (!sharesUnit(c, q)) continue;
        paired = true;
        const verdict = judgePair(c, q, understatementAllowed);
        if (verdict === 'adverse') return NO_FIRE;
        if (verdict === 'benign') {
          anyDifference = true;
          talkedAbout.add(c.value);
          talkedAbout.add(q.value);
        }
      }
    }
    // A quote with nothing to compare may be what the verdict rests on.
    if (!paired) return NO_FIRE;
  }
  if (!anyDifference) return NO_FIRE;

  // The verdict has to be about these figures.
  const explained = extractFigures(input.explanation).some((f) => talkedAbout.has(f.value));
  if (!explained) return NO_FIRE;

  return {
    fire: true,
    detail:
      'the only figures the receipts can be compared with the claim differ by rounding or by an understatement of what the speaker credits themselves with, which does not make the claim false',
  };
}
