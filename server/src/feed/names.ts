// ── Tolerant name matching ────────────────────────────────────────────────────
//
// ASR renders the same surname several ways ("Al-Noor" comes back as "Al Nour",
// "Al Nur" and "Alnoor" within five minutes), so anything that asks "does this text
// name a roster member?" cannot compare strings. This module is that question, answered
// once, for matching ONLY: it never rewrites a transcript, and nothing here binds a
// speaker. Its users are the speaker-cue engine (speakers/cues.ts) and the confidence
// gate (confidence/gate.ts), which uses it to recognise a roster name in a
// low-confidence span as expected rather than suspicious.
//
// How a match is decided, strictest first:
//   exact     the letters equal the roster name's letters ("King")
//   phonetic  a sound-alike fold equals it ("Nour" / "Nur" for "Noor"); if the
//             folded name is short (under 4 letters, where "said" and "seed" would also
//             fold to "sad") it needs context too — an Arabic article ("Al"/"El"), a
//             title ("Doctor"), or the given name before it
// Both need a capital letter: ASR capitalises the names it recognises, and "a king" is
// not a mention of a roster member called King.
//   alias     an operator-supplied or learned variant equals it
// A name can be matched as the full name (given + family), the family name alone, or the
// given name alone. If two roster members match a fragment equally well it matches
// NEITHER: a guess between two people is the failure this exists to prevent.
//
// Non-goals: no general fuzzy search, no nicknames, no handling of a name the roster does
// not contain. An unrecognised name is simply not matched.

import type { RosterEntry } from '../core/envelope.ts';

// ── Tokens ────────────────────────────────────────────────────────────────────

export interface NameToken {
  /** Lower-case letters only, possessive removed: "Noor's" -> "noor". */
  norm: string;
  /** As written. */
  raw: string;
  start: number;
  end: number;
  /** Written with a capital first letter — the only signal ASR gives that it is a name. */
  capitalized: boolean;
  /** A sentence ends between the previous token and this one; a name does not span it. */
  breakBefore: boolean;
}

const WORD_RE = /\p{L}+(?:['’]\p{L}+)*/gu;

function stripMarks(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '');
}

export function tokenizeNames(text: string): NameToken[] {
  const tokens: NameToken[] = [];
  WORD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD_RE.exec(text)) !== null) {
    const raw = m[0];
    const norm = stripMarks(raw)
      .toLowerCase()
      .replace(/['’]s$/, '')
      .replace(/['’]/g, '')
      .replace(/[^a-z]/g, '');
    if (norm === '') continue;
    const first = raw[0]!;
    const prevEnd = tokens.length > 0 ? tokens[tokens.length - 1]!.end : 0;
    tokens.push({
      norm,
      raw,
      start: m.index,
      end: m.index + raw.length,
      capitalized: first !== first.toLowerCase() && first === first.toUpperCase(),
      breakBefore: tokens.length > 0 && /[.!?;]/.test(text.slice(prevEnd, m.index)),
    });
  }
  return tokens;
}

/** Words that precede a name without being part of it. */
export const NAME_TITLES: ReadonlySet<string> = new Set([
  'doctor', 'dr', 'mr', 'mrs', 'ms', 'miss', 'mister', 'senator', 'sen', 'congressman',
  'congresswoman', 'representative', 'rep', 'governor', 'gov', 'mayor', 'president',
  'secretary', 'judge', 'justice', 'candidate', 'commissioner', 'councilman', 'councilwoman',
  'attorney', 'general', 'professor', 'sheriff',
]);

/** The Arabic definite article, as ASR splits it off a name: "Al Noor", "El-Noor". */
const ARTICLES: ReadonlySet<string> = new Set(['al', 'el']);

/** A glued article ("Elnoor") is only stripped when a real name is left behind. */
const GLUED_MIN_REMAINDER = 5;

// ── Folding ───────────────────────────────────────────────────────────────────

function stripGluedArticle(t: string): string {
  for (const a of ARTICLES) {
    if (t.startsWith(a) && t.length - a.length >= GLUED_MIN_REMAINDER) return t.slice(a.length);
  }
  return t;
}

/**
 * A sound-alike key. Vowel runs (y counts) collapse to one "a", doubled letters collapse,
 * and a few spelling pairs are folded: noor / nour / nur all become "nar";
 * stevens becomes "stavans".
 */
export function foldName(token: string): string {
  let s = token
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/z/g, 's')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/(.)\1+/g, '$1');
  s = s.replace(/[aeiouy]+/g, 'a');
  return s.replace(/(.)\1+/g, '$1');
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

type Closeness = 'exact' | 'phonetic' | null;

/** Whether two name tokens are the same name: spelled alike, or sounding alike. */
function closeness(a: string, b: string): Closeness {
  if (a === b) return 'exact';
  const fa = foldName(a);
  const fb = foldName(b);
  if (fa === fb) return 'phonetic';
  if (Math.min(fa.length, fb.length) >= 6 && levenshtein(fa, fb) <= 1) return 'phonetic';
  return null;
}

/** Drops a standalone article that sits in front of another word, and a glued one. */
function stripArticles(tokens: readonly string[]): { core: string[]; article: boolean } {
  const core: string[] = [];
  let article = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (ARTICLES.has(t) && i < tokens.length - 1) {
      article = true;
      continue;
    }
    const glued = stripGluedArticle(t);
    if (glued !== t) article = true;
    core.push(glued);
  }
  return { core, article };
}

// ── Roster keys ───────────────────────────────────────────────────────────────

/** Names that are a role, not a person: there is nothing to hear in "Moderator". */
const GENERIC_NAMES: ReadonlySet<string> = new Set(['moderator', 'host', 'unknown', 'speaker', 'anchor', 'panelist']);

interface EntryKeys {
  roster_id: string;
  role: RosterEntry['role'];
  given: string | null;
  family: string | null;
  /** The family name with its article glued on, when it has one ("alnoor" for "Al-Noor"). */
  familyGlued: string[];
}

function keysFor(entry: RosterEntry): EntryKeys | null {
  const nameToks = tokenizeNames(entry.name).map((t) => t.norm);
  if (nameToks.length > 0 && nameToks.every((t) => GENERIC_NAMES.has(t))) return null;

  const full = tokenizeNames(entry.full_name ?? '').map((t) => t.norm);
  let given: string | null = null;
  let family: string | null = null;

  if (full.length >= 2) {
    given = full[0]!;
    family = stripArticles(full.slice(1)).core.join('') || null;
  } else if (nameToks.length >= 2 && !ARTICLES.has(nameToks[0]!)) {
    given = nameToks[0]!;
    family = stripArticles(nameToks.slice(1)).core.join('') || null;
  } else if (nameToks.length >= 1) {
    family = stripArticles(nameToks).core.join('') || null;
  }
  if (family === null && given === null) return null;
  const familySource = full.length >= 2 ? full.slice(1) : nameToks;
  const familyGlued =
    family !== null && stripArticles(familySource).article && familySource.length > 1
      ? [...ARTICLES].map((a) => a + family!)
      : [];
  return { roster_id: entry.id, role: entry.role, given, family, familyGlued };
}

/** The roster's display name when it is one token and differs from the family name ("Tariq"). */
function extraKey(entry: RosterEntry, keys: EntryKeys): string | null {
  const toks = tokenizeNames(entry.name).map((t) => t.norm);
  if (toks.length !== 1) return null;
  const only = stripArticles(toks).core.join('');
  return only === keys.family || only === keys.given ? null : only;
}

// ── Matching ──────────────────────────────────────────────────────────────────

export type NameMatchKind = 'full' | 'family' | 'given' | 'alias';

export interface RosterNameMatch {
  roster_id: string;
  kind: NameMatchKind;
  /** True when only a sound-alike (not the exact letters) matched. */
  phonetic: boolean;
  /** Character offsets into the text that was searched. */
  start: number;
  end: number;
  text: string;
}

interface Alias {
  tokens: string[];
  roster_id: string;
}

interface Candidate {
  roster_id: string;
  kind: NameMatchKind;
  phonetic: boolean;
}

const MAX_NAME_TOKENS = 3;

export class RosterNameMatcher {
  readonly #keys: EntryKeys[] = [];
  readonly #extra = new Map<string, string>();
  readonly #aliases: Alias[] = [];

  constructor(roster: readonly RosterEntry[], aliases: ReadonlyArray<{ variant: string; roster_id: string }> = []) {
    for (const entry of roster) {
      const keys = keysFor(entry);
      if (!keys) continue;
      this.#keys.push(keys);
      const extra = extraKey(entry, keys);
      if (extra !== null) this.#extra.set(extra, entry.id);
    }
    for (const a of aliases) this.addAlias(a.variant, a.roster_id);
  }

  /** A variant of a roster name, for matching only. Unknown roster ids are ignored. */
  addAlias(variant: string, rosterId: string): void {
    if (!this.#keys.some((k) => k.roster_id === rosterId)) return;
    const tokens = stripArticles(tokenizeNames(variant).map((t) => t.norm).filter((t) => !NAME_TITLES.has(t))).core;
    if (tokens.length === 0) return;
    if (this.#aliases.some((a) => a.roster_id === rosterId && a.tokens.join(' ') === tokens.join(' '))) return;
    this.#aliases.push({ tokens, roster_id: rosterId });
  }

  /** Every roster member the text names, left to right, longest fragment first. */
  findAll(text: string): RosterNameMatch[] {
    const tokens = tokenizeNames(text);
    const out: RosterNameMatch[] = [];
    let i = 0;
    while (i < tokens.length) {
      const hit = this.#matchAt(tokens, i);
      if (hit) {
        out.push(hit.match);
        i += hit.length;
      } else {
        i++;
      }
    }
    return out;
  }

  /**
   * The roster member named by the words starting exactly at `charOffset` (after any
   * title), or null. For "my name is X": X must start right there, not somewhere later.
   */
  matchAt(text: string, charOffset: number): RosterNameMatch | null {
    const tokens = tokenizeNames(text);
    let i = tokens.findIndex((t) => t.start >= charOffset);
    if (i < 0) return null;
    while (i < tokens.length && NAME_TITLES.has(tokens[i]!.norm)) i++;
    return this.#matchAt(tokens, i)?.match ?? null;
  }

  /** The roster ids a fragment names; more than one means the fragment is ambiguous. */
  #candidates(window: readonly NameToken[], prev: NameToken | undefined): Candidate[] {
    const raw = window.map((t) => t.norm);
    const { core, article } = stripArticles(raw);
    if (core.length === 0) return [];
    const capitalized = window.some((t) => t.capitalized);
    const titled = prev !== undefined && NAME_TITLES.has(prev.norm);
    const found: Candidate[] = [];

    const consider = (rosterId: string, kind: NameMatchKind, level: Closeness, folded: string, withContext: boolean): void => {
      if (level === null) return;
      // ASR capitalises names it recognises; "a king" is not a mention of a roster member called King.
      if (!capitalized) return;
      if (level === 'phonetic' && folded.length < 4 && !(article || titled || withContext)) return;
      found.push({ roster_id: rosterId, kind, phonetic: level === 'phonetic' });
    };

    for (const k of this.#keys) {
      if (core.length === 2 && k.given !== null && k.family !== null) {
        const g = givenCloseness(core[0]!, k.given);
        const f = familyCloseness(core[1]!, k);
        if (g !== null && f !== null) {
          consider(k.roster_id, 'full', g === 'exact' && f === 'exact' ? 'exact' : 'phonetic', foldName(core[1]!), true);
        }
      } else if (core.length === 1) {
        if (k.family !== null) consider(k.roster_id, 'family', familyCloseness(core[0]!, k), foldName(core[0]!), false);
        if (k.given !== null && core[0]!.length >= 3) {
          // A bare given name has to be written exactly, or sound alike and long enough to mean it.
          const g = closeness(core[0]!, k.given);
          consider(k.roster_id, 'given', g, foldName(core[0]!), false);
        }
      }
    }
    if (core.length === 1) {
      for (const [extra, rosterId] of this.#extra) {
        consider(rosterId, 'family', closeness(core[0]!, extra), foldName(core[0]!), false);
      }
    }
    const joined = core.join(' ');
    for (const a of this.#aliases) {
      if (a.tokens.join(' ') === joined) found.push({ roster_id: a.roster_id, kind: 'alias', phonetic: false });
    }
    return found;
  }

  #matchAt(tokens: readonly NameToken[], i: number): { match: RosterNameMatch; length: number } | null {
    if (NAME_TITLES.has(tokens[i]!.norm)) return null;
    let room = 1;
    while (room < MAX_NAME_TOKENS && i + room < tokens.length && !tokens[i + room]!.breakBefore) room++;
    for (let len = room; len >= 1; len--) {
      const window = tokens.slice(i, i + len);
      const cands = this.#candidates(window, tokens[i - 1]);
      if (cands.length === 0) continue;

      // Exact beats sound-alike; a tie at the best level is ambiguous and matches nobody.
      const best = cands.some((c) => !c.phonetic) ? cands.filter((c) => !c.phonetic) : cands;
      const ids = new Set(best.map((c) => c.roster_id));
      if (ids.size !== 1) return null;
      const pick = best.find((c) => c.kind === 'full') ?? best[0]!;
      const start = window[0]!.start;
      const end = window[window.length - 1]!.end;
      return {
        length: len,
        match: { roster_id: pick.roster_id, kind: pick.kind, phonetic: pick.phonetic, start, end, text: tokensText(window) },
      };
    }
    return null;
  }
}

function tokensText(window: readonly NameToken[]): string {
  return window.map((t) => t.raw).join(' ');
}

function familyCloseness(token: string, k: EntryKeys): Closeness {
  const direct = closeness(token, k.family!);
  if (direct === 'exact') return direct;
  for (const glued of k.familyGlued) {
    const c = closeness(token, glued);
    if (c !== null) return direct ?? c;
  }
  return direct;
}

/** Given names drift more than family names (Tariq / Tarik), so a prefix counts too. */
function givenCloseness(a: string, b: string): Closeness {
  const c = closeness(a, b);
  if (c !== null) return c;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short) ? 'phonetic' : null;
}

// ── Expected terms (for the confidence gate) ──────────────────────────────────

/**
 * Whether a span of text is a name the pipeline was told to expect: a roster member
 * (under any of their variants) or one of the supplied keyterms. A low-confidence span
 * that is expected is the ASR struggling with a name we gave it, not a stranger.
 */
export class ExpectedTerms {
  readonly #matcher: RosterNameMatcher;
  readonly #terms: Array<{ tokens: string[]; folded: string }> = [];

  constructor(matcher: RosterNameMatcher, terms: readonly string[] = []) {
    this.#matcher = matcher;
    for (const t of terms) {
      const tokens = stripArticles(tokenizeNames(t).map((x) => x.norm)).core;
      if (tokens.length > 0) this.#terms.push({ tokens, folded: tokens.map(foldName).join('') });
    }
  }

  matches(spanText: string): boolean {
    if (this.#matcher.findAll(spanText).length > 0) return true;
    const spanTokens = stripArticles(tokenizeNames(spanText).map((x) => x.norm)).core.filter((t) => !NAME_TITLES.has(t));
    if (spanTokens.length === 0) return false;
    const folded = spanTokens.map(foldName).join('');
    for (const term of this.#terms) {
      if (term.folded === folded) return true;
      // A fragment of a longer term: every word of the span is a word of the term.
      if (spanTokens.every((s) => s.length >= 3 && term.tokens.some((t) => closeness(s, t) !== null))) return true;
    }
    return false;
  }
}

// ── Operator aliases ──────────────────────────────────────────────────────────

/**
 * `--alias "Al Nour=Al-Noor"`: a spelling the ASR was seen to produce, and the roster
 * member it means (named by id, display name or full name, case-insensitively). For
 * matching only — the transcript keeps whatever the ASR wrote. Throws on a target that
 * is not in the roster, so a typo fails at startup rather than matching nothing all night.
 */
export function parseAliasSpecs(
  specs: readonly string[],
  roster: readonly RosterEntry[],
): Array<{ variant: string; roster_id: string }> {
  return specs.map((spec) => {
    const eq = spec.lastIndexOf('=');
    const variant = eq < 0 ? '' : spec.slice(0, eq).trim();
    const targetRaw = eq < 0 ? '' : spec.slice(eq + 1).trim();
    if (variant === '' || targetRaw === '') {
      throw new Error(`--alias expects "variant=roster name", got "${spec}"`);
    }
    const target = targetRaw.toLowerCase();
    const entry = roster.find(
      (r) => r.id.toLowerCase() === target || r.name.toLowerCase() === target || r.full_name?.toLowerCase() === target,
    );
    if (!entry) throw new Error(`--alias "${spec}": no roster entry is called "${targetRaw}"`);
    return { variant, roster_id: entry.id };
  });
}
