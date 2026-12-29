// ── Gate 1: lexical screening ─────────────────────────────────────────────────
//
// Cheap, deterministic, no model. A fact-checked claim reaches the Haiku judge only if
// it survives every check below. Each check is a VETO on positive evidence of a
// difference — numbers that disagree, a negation on one side only, a direction word
// flipped, a named entity that appears on one side only, a claimant who is somebody
// else. Overlap is only a floor to keep obviously unrelated claims away from the judge.
//
// Built on the same primitives as server/src/record/dedup.ts (extractContentWords,
// DISCRIMINATOR_GROUPS — imported read-only), but the question differs. Dedup asks
// "have we already checked this?" and fails open toward re-checking; this asks "may we
// cite someone else's fact-check as evidence for this?" and must fail toward NO MATCH.
// That is why numbers and entities use a SUBSET rule rather than an overlap score: a
// claim may add context ("since 2019") but may not contradict or omit a key figure.
//
// Known cost of failing closed: a legitimate paraphrase that swaps "voted against" for
// "did not vote for" is vetoed on negation. That is the intended trade — a missed match
// costs one fresh lookup, a wrong match puts the wrong fact-check under a candidate's
// name.

import { DISCRIMINATOR_GROUPS, extractContentWords } from '../record/dedup.ts';
import { MIN_CLAIM_SUBSTANCE, MIN_CONTENT_OVERLAP } from './types.ts';

// ── Numbers ───────────────────────────────────────────────────────────────────

const SCALES: Record<string, number> = {
  hundred: 1e2,
  thousand: 1e3,
  million: 1e6,
  billion: 1e9,
  trillion: 1e12,
};

// "one" is excluded: it is far more often a pronoun ("no one", "one of the") than a figure.
const WORD_NUMBERS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40,
  fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

const SCALE_WORDS = Object.keys(SCALES).join('|');
const NUMBER_WORDS = Object.keys(WORD_NUMBERS).join('|');

// Digits: $1.2 trillion · 1,200,000 · 50% · 3.5 percent · 12 million
const DIGIT_NUMBER_RE = new RegExp(
  `\\$?(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${SCALE_WORDS})?\\s*(%|percent\\b)?`,
  'gi',
);
// Words: "three million" · "a hundred thousand" · "twenty" (never bare "one")
const WORD_NUMBER_RE = new RegExp(
  `\\b(?:(${NUMBER_WORDS})|(?:a|one))\\b(?:\\s+(${SCALE_WORDS}))?(?:\\s+(${SCALE_WORDS}))?`,
  'gi',
);

export interface NumberFacts {
  /** Non-year figures, canonical: "200000", "3.5%". */
  numbers: Set<string>;
  /** Bare four-digit years 1900–2100. Context, compared more loosely. */
  years: Set<string>;
}

function canonical(value: number, percent: boolean): string {
  // Rounded to kill float noise from 1.2 * 1e12 style products.
  const rounded = Number(value.toPrecision(12));
  return percent ? `${rounded}%` : String(rounded);
}

export function extractNumbers(text: string): NumberFacts {
  const numbers = new Set<string>();
  const years = new Set<string>();
  const lowered = text.toLowerCase();

  for (const m of lowered.matchAll(DIGIT_NUMBER_RE)) {
    const raw = (m[1] ?? '').replace(/,/g, '');
    const base = Number(raw);
    if (!Number.isFinite(base)) continue;
    const scale = m[2] ? (SCALES[m[2]] ?? 1) : 1;
    const percent = m[3] !== undefined && m[3] !== '';
    const bareInteger = !/[,.]/.test(m[1] ?? '') && !m[2] && !percent && !m[0].startsWith('$');
    if (bareInteger && base >= 1900 && base <= 2100) {
      years.add(String(base));
      continue;
    }
    numbers.add(canonical(base * scale, percent));
  }

  for (const m of lowered.matchAll(WORD_NUMBER_RE)) {
    // "a" / "one" only count when followed by a scale word ("a hundred", "one million").
    const base = m[1] !== undefined ? WORD_NUMBERS[m[1]] : undefined;
    const scales = [m[2], m[3]].filter((s): s is string => s !== undefined);
    if (base === undefined && scales.length === 0) continue;
    let value = base ?? 1;
    for (const s of scales) value *= SCALES[s] ?? 1;
    numbers.add(canonical(value, false));
  }

  return { numbers, years };
}

function isSubset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** The smaller set must sit inside the larger: extra context is fine, a contradiction or
 *  omission is not. One side empty and the other not is a disagreement. */
function subsetAgrees(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 && b.size === 0) return true;
  if (a.size === 0 || b.size === 0) return false;
  return a.size <= b.size ? isSubset(a, b) : isSubset(b, a);
}

// ── Negation ──────────────────────────────────────────────────────────────────

const NEGATION_RE =
  /\b(?:not|no|never|none|nobody|nothing|neither|nor|nowhere|without|cannot|cant|wont|dont|doesnt|didnt|isnt|arent|wasnt|werent|hasnt|havent|hadnt|wouldnt|shouldnt|couldnt)\b/;

export function hasNegation(text: string): boolean {
  return NEGATION_RE.test(text.toLowerCase().replace(/[’'`]/g, ''));
}

// ── Direction / outcome words ─────────────────────────────────────────────────
//
// dedup.ts's DISCRIMINATOR_GROUPS (chamber, passed/rejected, rose/fell, …) plus
// comparatives, which matter here and not there: "more than 200,000 jobs" and "fewer
// than 200,000 jobs" are opposite assertions about the same number. Terms inside one
// side are synonyms and never veto each other.

type Axis = ReadonlyArray<ReadonlySet<string>>;

const COMPARATIVE_AXES: ReadonlyArray<Axis> = [
  [
    new Set(['more', 'higher', 'greater', 'above', 'raised']),
    new Set(['less', 'fewer', 'lower', 'below', 'cut', 'cuts', 'reduced']),
  ],
];

const AXES: ReadonlyArray<Axis> = [...DISCRIMINATOR_GROUPS, ...COMPARATIVE_AXES];

function rawWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(/\s+/)
      .filter(Boolean),
  );
}

function sidesHit(axis: Axis, words: ReadonlySet<string>): Set<number> {
  const hit = new Set<number>();
  axis.forEach((side, i) => {
    for (const term of side) {
      if (words.has(term)) {
        hit.add(i);
        break;
      }
    }
  });
  return hit;
}

export function hasDirectionConflict(a: string, b: string): boolean {
  const wa = rawWords(a);
  const wb = rawWords(b);
  for (const axis of AXES) {
    const ha = sidesHit(axis, wa);
    const hb = sidesHit(axis, wb);
    if (ha.size === 0 || hb.size === 0) continue;
    if (![...ha].some((i) => hb.has(i))) return true;
  }
  return false;
}

// ── Entities ──────────────────────────────────────────────────────────────────

const HONORIFICS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'sen', 'senator', 'rep', 'representative', 'congressman',
  'congresswoman', 'gov', 'governor', 'president', 'vice', 'mayor', 'former', 'sec',
  'secretary', 'speaker', 'judge', 'candidate', 'lt', 'attorney', 'general',
]);

const NOT_ENTITIES = new Set(['i', 'the', 'a', 'an', 'and', 'but', 'says', 'said', 'our', 'my', 'we', 'he', 'she', 'it', 'they']);

function entityKey(token: string): string {
  return token.replace(/['’]s$/i, '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/**
 * Proper nouns and acronyms: capitalised tokens that are not the first word of a
 * sentence, plus ALL-CAPS tokens anywhere. Lowercase text (some ASR configurations)
 * yields none, in which case this check simply has nothing to say and the judge decides.
 */
export function extractEntities(text: string): Set<string> {
  const entities = new Set<string>();
  const tokens = text.split(/\s+/).filter(Boolean);
  tokens.forEach((token, i) => {
    const stripped = token.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (stripped === '') return;
    const prev = tokens[i - 1];
    const sentenceStart = prev === undefined || (ENDS_SENTENCE_RE.test(prev) && !ABBREVIATION_RE.test(prev));
    const acronym = /^[A-Z]{2,}$/.test(stripped);
    const capitalised = /^[A-Z]/.test(stripped);
    if (!acronym && !(capitalised && !sentenceStart)) return;
    const key = entityKey(stripped);
    if (key.length < 2 || HONORIFICS.has(key) || NOT_ENTITIES.has(key)) return;
    entities.add(key);
  });
  return entities;
}

const ENDS_SENTENCE_RE = /[.!?]["')\]]*$/;
/** "Sen." "U.S." "Dr." end in a period without ending a sentence. */
const ABBREVIATION_RE = /^(?:[A-Za-z]\.){2,}$|^(?:mr|mrs|ms|dr|sen|rep|gov|st|jr|sr|lt|col|gen|no)\.$/i;

// ── Claimant ──────────────────────────────────────────────────────────────────

function nameTokens(name: string): Set<string> {
  return new Set(
    name
      .split(/\s+/)
      .map(entityKey)
      .filter((t) => t.length >= 2 && !HONORIFICS.has(t)),
  );
}

export type ClaimantCheck = 'confirmed' | 'unknown' | 'mismatch';

/**
 * Is the review about THIS speaker's claim?
 *
 * Fail-closed on a named claimant who is not the speaker: a fact-check of the other
 * candidate's version of a claim is exactly the "worse than no match" case. That also
 * drops reviews whose claimant is a party, an organisation, or "Viral image" — a real
 * loss of recall, accepted. A review with NO claimant is `unknown`, not a mismatch: the
 * publisher did not say, so we cannot confirm and cannot refute.
 *
 * Surnames collide ("Ron Johnson" / "Mike Johnson"), so when both sides carry two or
 * more name tokens, two must agree; a single-token side ("Cho") needs one.
 */
export function checkClaimant(
  speakerName: string | null | undefined,
  claimant: string | null | undefined,
): ClaimantCheck {
  const speaker = speakerName?.trim() ?? '';
  const named = claimant?.trim() ?? '';
  if (speaker === '' || named === '') return 'unknown';

  const a = nameTokens(speaker);
  const b = nameTokens(named);
  if (a.size === 0 || b.size === 0) return 'unknown';

  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  const needed = Math.min(2, a.size, b.size);
  return shared >= needed ? 'confirmed' : 'mismatch';
}

// ── Overlap ───────────────────────────────────────────────────────────────────

function dice(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return (2 * shared) / (a.size + b.size);
}

// ── Screen ────────────────────────────────────────────────────────────────────

export type ScreenReason =
  | 'claim_too_thin'
  | 'negation_mismatch'
  | 'number_mismatch'
  | 'year_mismatch'
  | 'direction_conflict'
  | 'entity_mismatch'
  | 'low_overlap';

export interface ScreenResult {
  pass: boolean;
  reason?: ScreenReason;
  /** Dice overlap of content words; computed even on a veto so the trace can show it. */
  content_overlap: number;
}

/**
 * Can `checked` (a fact-checker's claim text) be the same assertion as `claim` (what the
 * speaker said)? Passing means "worth one Haiku call", never "it matches".
 */
export function screenPair(claim: string, checked: string): ScreenResult {
  const contentA = extractContentWords(claim);
  const contentB = extractContentWords(checked);
  const content_overlap = dice(contentA, contentB);

  const numA = extractNumbers(claim);
  const numB = extractNumbers(checked);

  const veto = (reason: ScreenReason): ScreenResult => ({ pass: false, reason, content_overlap });

  if (contentA.size + numA.numbers.size < MIN_CLAIM_SUBSTANCE) return veto('claim_too_thin');
  // First among the vetoes so an unrelated claim is reported as unrelated, not as
  // whichever incidental difference (a number, a name) happened to be checked first.
  if (content_overlap < MIN_CONTENT_OVERLAP) return veto('low_overlap');
  if (hasNegation(claim) !== hasNegation(checked)) return veto('negation_mismatch');
  if (!subsetAgrees(numA.numbers, numB.numbers)) return veto('number_mismatch');
  if (numA.years.size > 0 && numB.years.size > 0 && !isSubset(numA.years, numB.years) && !isSubset(numB.years, numA.years)) {
    return veto('year_mismatch');
  }
  if (hasDirectionConflict(claim, checked)) return veto('direction_conflict');

  const entA = extractEntities(claim);
  const entB = extractEntities(checked);
  if (entA.size > 0 && entB.size > 0 && !subsetAgrees(entA, entB)) return veto('entity_mismatch');

  return { pass: true, content_overlap };
}
