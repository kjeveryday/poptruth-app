// ── Proper nouns ──────────────────────────────────────────────────────────────
//
// Pure, dependency-free detection of proper-noun spans in an utterance's `text`,
// deliberately without an NLP/NER dependency (CLAUDE.md: no runtime npm deps).
// Rule 23 (prds/live-event-feed.md §4.6) suppresses an utterance when a
// low-confidence span overlaps a proper noun — a misheard NAME is, per CLAUDE.md,
// exactly the failure mode this system is built to avoid.
//
// Signals used, in order of how they're combined below:
//   1. A curated list of common political/geographic/institutional proper nouns
//      (case-insensitive, longest-match-first).
//   2. A title ("Senator", "President", ...) immediately followed by a
//      capitalized token — the title is a strong signal that a name follows,
//      regardless of sentence position.
//   3. A run of two or more consecutive capitalized tokens — "Joe Biden" is a
//      proper noun run even when "Joe" opens the sentence.
//   4. A single capitalized token NOT at sentence start.
//   5. A bare 2-5 letter all-caps acronym ("FBI", "NATO") — institutional
//      shorthand is proper-noun-like independent of position.
//
// Detection bias — read this before changing any of the above: this module
// deliberately prefers OVER-detection. Per CLAUDE.md, "a false positive costs
// one suppressed utterance; a false negative can put a wrong name on air." Do
// not add filters that trade recall for precision without re-reading that line.
//
// Accepted false positives (by design, not bugs):
//   - Ordinary capitalized common nouns that read as proper nouns out of context
//     ("Congress", "Internet", "God"), and sentence-initial multi-word phrases
//     that happen to be Title Case for emphasis.
//   - A sentence boundary mis-detected after an abbreviation ("the U.S. Senate
//     voted...") can make the following capitalized word look like it starts a
//     new sentence and get excluded — or, symmetrically, make an ordinary word
//     after a false sentence break look like it's mid-sentence and get flagged.
//   - Common all-caps initialisms that aren't entities ("OK", "ATM", "CEO").
//
// Accepted false negatives (documented gaps, not coverage we claim to have):
//   - A proper noun the ASR failed to capitalize. Casing is our only positional
//     signal; there is no recovery for a name transcribed in lowercase. This is
//     the single biggest gap and is exactly the case a curated list or title
//     prefix can still catch — that's why those signals exist independent of
//     casing.
//   - A single capitalized word that opens the utterance and is not preceded by
//     a title and is not in the curated list ("Zelensky arrived today...") —
//     sentence-start capitalization alone is not proper-noun evidence (every
//     sentence-initial word is capitalized whether or not it's a name), so this
//     case is deliberately NOT flagged. This is the "sentence-start non-case."
//   - Any real-world name absent from the curated list, appearing only once,
//     with no title cue. The curated list is necessarily incomplete; it is not
//     a substitute for the positional signals above.

export type ProperNounReason =
  | 'curated_entity'
  | 'title_prefixed'
  | 'multi_word_run'
  | 'capitalized_mid_sentence'
  | 'acronym';

export interface ProperNounSpan {
  start: number;
  end: number;
  text: string;
  reason: ProperNounReason;
}

// ── Curated list ─────────────────────────────────────────────────────────────
//
// Common political/geographic/institutional proper nouns likely to appear in
// political speech. Deliberately small and unglamorous — it exists to catch
// multi-word and lowercase-tolerant institutional names the casing heuristics
// below can't, not to be an exhaustive gazetteer. Sorted longest-first at use
// site so "white house" doesn't get pre-empted by a shorter substring.

const CURATED_PHRASES = [
  'white house', 'supreme court', 'united states', 'united nations',
  'european union', 'new york', 'wall street', 'main street',
  'attorney general', 'prime minister', 'vice president',
  'congress', 'senate', 'pentagon', 'america', 'russia', 'china',
  'ukraine', 'israel', 'gaza', 'iran', 'mexico', 'canada', 'texas',
  'california', 'florida', 'ohio', 'pennsylvania', 'georgia',
  'michigan', 'arizona', 'wisconsin', 'iowa', 'nevada', 'washington',
  'harvard', 'yale', 'fbi', 'cia', 'nsa', 'irs', 'doj', 'epa', 'fda',
  'cdc', 'nato', 'gop', 'dnc', 'rnc', 'eu', 'un',
].sort((a, b) => b.length - a.length);

// ── Titles ────────────────────────────────────────────────────────────────────
//
// A title signals that whatever capitalized token(s) follow are a name, even at
// the very start of a sentence ("Senator Warren said...").

const TITLES = [
  'vice president', 'prime minister', 'attorney general',
  'president', 'senator', 'governor', 'congressman', 'congresswoman',
  'representative', 'secretary', 'justice', 'speaker', 'ambassador',
  'mayor', 'chairman', 'chairwoman', 'director', 'general', 'admiral',
  'judge', 'minister', 'king', 'queen', 'pope',
].sort((a, b) => b.length - a.length);

/** Common capitalized words that are not proper nouns even mid-sentence. */
const CAP_STOPWORDS = new Set(['i']);

/**
 * Party and nationality words. They are capitalised mid-sentence ("the Democratic senate
 * candidates") so the heuristics above flag them, but a doubtful "Democratic" is not a doubt
 * about WHO is being talked about. `isCommonCapitalized` lets a consumer that only cares about
 * names set them aside; the detector itself still reports them (it over-detects on purpose).
 */
const COMMON_CAPITALIZED = new Set([
  'democratic', 'republican', 'democrat', 'democrats', 'republicans', 'american', 'americans',
]);

/** True when every word of a detected span is a party or nationality word. */
export function isCommonCapitalized(spanText: string): boolean {
  const words = spanText.toLowerCase().match(/[a-z]+/g);
  return words !== null && words.length > 0 && words.every((w) => COMMON_CAPITALIZED.has(w));
}

// ── Tokenizer ─────────────────────────────────────────────────────────────────

interface Token {
  start: number;
  end: number;
  text: string;
}

const WORD_TOKEN_RE = /[A-Za-z]+(?:['-][A-Za-z]+)*/g;

function tokenizeWords(text: string): Token[] {
  const tokens: Token[] = [];
  WORD_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD_TOKEN_RE.exec(text)) !== null) {
    tokens.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  return tokens;
}

const SENTENCE_END_RE = /[.!?]/;

/** True when nothing but whitespace separates `token` from the start of its sentence. */
function isSentenceStart(text: string, tokenStart: number): boolean {
  let i = tokenStart - 1;
  while (i >= 0 && /\s/.test(text[i]!)) i--;
  if (i < 0) return true;
  return SENTENCE_END_RE.test(text[i]!);
}

function isCapitalized(word: string): boolean {
  const first = word[0];
  return first !== undefined && first === first.toUpperCase() && first !== first.toLowerCase();
}

function isAllCapsAcronym(word: string): boolean {
  return /^[A-Z]{2,5}$/.test(word);
}

// ── Curated phrase matching ───────────────────────────────────────────────────

function detectCuratedEntities(text: string): ProperNounSpan[] {
  const lower = text.toLowerCase();
  const spans: ProperNounSpan[] = [];
  const claimed: Array<[number, number]> = [];

  const overlapsClaimed = (start: number, end: number): boolean =>
    claimed.some(([s, e]) => start < e && s < end);

  for (const phrase of CURATED_PHRASES) {
    const re = new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(lower)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!overlapsClaimed(start, end)) {
        spans.push({ start, end, text: text.slice(start, end), reason: 'curated_entity' });
        claimed.push([start, end]);
      }
    }
  }

  return spans;
}

// ── Title-prefixed and capitalization-based detection ────────────────────────

function detectTitlesAndCapitalization(text: string): ProperNounSpan[] {
  const tokens = tokenizeWords(text);
  const lowerTokens = tokens.map((t) => t.text.toLowerCase());
  const spans: ProperNounSpan[] = [];
  const consumed = new Set<number>();

  // Title prefixes (checked longest-first, may span multiple tokens).
  for (const title of TITLES) {
    const titleWords = title.split(' ');
    for (let i = 0; i + titleWords.length <= tokens.length; i++) {
      let matches = true;
      for (let k = 0; k < titleWords.length; k++) {
        if (lowerTokens[i + k] !== titleWords[k]) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;
      const nameStart = i + titleWords.length;
      if (nameStart >= tokens.length) continue;
      if (!isCapitalized(tokens[nameStart]!.text)) continue;

      // Consume the run of capitalized tokens following the title as the name.
      let end = nameStart;
      while (end < tokens.length && isCapitalized(tokens[end]!.text)) end++;
      const start = tokens[nameStart]!.start;
      const finish = tokens[end - 1]!.end;
      spans.push({ start, end: finish, text: text.slice(start, finish), reason: 'title_prefixed' });
      for (let k = nameStart; k < end; k++) consumed.add(k);
    }
  }

  // Multi-word capitalized runs and lone mid-sentence capitalized tokens.
  let i = 0;
  while (i < tokens.length) {
    if (consumed.has(i)) {
      i++;
      continue;
    }
    const word = tokens[i]!.text;
    const lower = lowerTokens[i]!;

    if (isAllCapsAcronym(word)) {
      spans.push({ start: tokens[i]!.start, end: tokens[i]!.end, text: word, reason: 'acronym' });
      i++;
      continue;
    }

    if (!isCapitalized(word) || CAP_STOPWORDS.has(lower)) {
      i++;
      continue;
    }

    let j = i;
    while (
      j + 1 < tokens.length &&
      !consumed.has(j + 1) &&
      isCapitalized(tokens[j + 1]!.text) &&
      !CAP_STOPWORDS.has(lowerTokens[j + 1]!)
    ) {
      j++;
    }

    if (j > i) {
      // Multi-word run: flagged regardless of sentence position.
      const start = tokens[i]!.start;
      const end = tokens[j]!.end;
      spans.push({ start, end, text: text.slice(start, end), reason: 'multi_word_run' });
    } else if (!isSentenceStart(text, tokens[i]!.start)) {
      // Lone capitalized token: only flagged mid-sentence. See "sentence-start
      // non-case" in the header comment for why a lone sentence-initial
      // capitalized word is deliberately NOT flagged here.
      spans.push({
        start: tokens[i]!.start,
        end: tokens[i]!.end,
        text: word,
        reason: 'capitalized_mid_sentence',
      });
    }

    i = j + 1;
  }

  return spans;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Detect proper-noun spans in `text`. Returns spans in reading order, character
 * offsets into `text`. See the header comment for the accepted false-positive
 * and false-negative modes — this module deliberately over-detects.
 */
export function detectProperNouns(text: string): ProperNounSpan[] {
  const curated = detectCuratedEntities(text);
  const heuristic = detectTitlesAndCapitalization(text);

  // Curated matches win on overlap (they're higher-precision); drop any
  // heuristic span that overlaps one already claimed by the curated pass.
  const filteredHeuristic = heuristic.filter(
    (h) => !curated.some((c) => h.start < c.end && c.start < h.end),
  );

  return [...curated, ...filteredHeuristic].sort((a, b) => a.start - b.start);
}
