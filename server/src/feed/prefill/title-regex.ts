// ── Roster pre-fill — regex path ────────────────────────────────────────────
//
// Ported from realtime-factcheck/src/background/service-worker-ex.js
// (parseSpeakersFromTitle, SPEAKER_PARSE_NOISE). PRD live-event-feed.md §4.7
// rules 26-27.
//
// CLAUDE.md: match the surrounding code, don't gratuitously restyle ported
// logic. The three match strategies below are kept in their original order and
// shape — only types and the `pop()` fallback (which relied on JS's implicit
// mutation of a soon-discarded array) have been made explicit for strict mode.
//
// Rationale from the PRD: the regex is free, instant, deterministic, and
// already debugged, and it handles the common two-person debate title. It
// cannot represent more than two speakers, carries no roles or full names, and
// returns bare last names — so on anything else (§4.7 rule 28), the caller
// falls through to the model path (model-prefill.ts).
//
// Non-goals: no normalization beyond what the original did, no full-name
// lookup, no role inference beyond the default in index.ts, no dedup against
// an existing roster.

/** Words that are never a speaker's name, even when capitalized in the title. */
export const SPEAKER_PARSE_NOISE: ReadonlySet<string> = new Set([
  'debate',
  'presidential',
  'vp',
  'vice',
  '2024',
  '2023',
  '2022',
  '2021',
  '2020',
  '2019',
  '2016',
  'surrounded',
  'tonight',
  'live',
  'full',
  'official',
]);

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function lastWord(words: string[]): string {
  const last = words[words.length - 1];
  if (last === undefined) {
    throw new Error('[title-regex] expected at least one word — regex capture group was empty');
  }
  return last;
}

/**
 * PRD §5: "Regex returns one name, not two → Treat as a miss. Fall through to
 * the model call." Only a count of two or more is a hit (rule 26 says "if it
 * returns two names" — this also covers a hypothetical >2, since the count
 * check, not an exact-equality check, is what rule 26 actually gates on).
 *
 * parseSpeakersFromTitle() below never returns an array of length 1 — each of
 * its three strategies produces either 0 or exactly 2 names — but this
 * predicate is the routing rule callers (index.ts) apply, and it is correct
 * regardless of that implementation detail.
 */
export function isRegexMiss(names: string[]): boolean {
  return names.length < 2;
}

/**
 * Extract up to two speaker names from an event page title. Three strategies,
 * tried in order; the first to match wins.
 *
 * Returns 0 or 2 names — this function never returns exactly 1. Callers must
 * still treat any result with fewer than 2 names as a miss (see
 * isRegexMiss()) rather than assuming this function's own shape guarantees it.
 */
export function parseSpeakersFromTitle(title: string | null | undefined): string[] {
  if (!title) return [];
  const clean = (title.split('|')[0] ?? '').trim();

  // 'N role vs N role' — e.g. '1 Liberal vs 20 Conservatives'
  const roleMatch = clean.match(
    /(\d+)\s+([a-z]+(?:\s+[a-z]+)?)\s+(?:vs?\.?|versus)\s+(\d+)\s+([a-z]+(?:\s+[a-z]+)?)/i,
  );
  if (roleMatch) {
    return [cap(roleMatch[2]!), cap(roleMatch[4]!)];
  }

  // 'Name vs N Description' — second side starts with digit, e.g. 'Dean Withers vs 20 MAGA Women'
  const nameVsGroupMatch = clean.match(
    /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:vs?\.?|versus)\s+(\d+)\s+(.+)/i,
  );
  if (nameVsGroupMatch) {
    const name = lastWord(nameVsGroupMatch[1]!.trim().split(' '));
    const groupWords = nameVsGroupMatch[3]!.trim().split(/\s+/);
    const nonNoiseWords = groupWords.filter((w) => !SPEAKER_PARSE_NOISE.has(w.toLowerCase()));
    const group = nonNoiseWords.length > 0 ? lastWord(nonNoiseWords) : lastWord(groupWords);
    return [name, group];
  }

  // split on vs/and — take last non-noise capitalized word from each side
  const vsSplit = clean.split(/\s+(?:vs?\.?|versus|and|&)\s+/i);
  if (vsSplit.length >= 2) {
    const lastCapitalizedName = (part: string): string | null => {
      const words = part.trim().split(/\s+/);
      for (let i = words.length - 1; i >= 0; i--) {
        const word = words[i]!;
        if (/^[A-Z]/.test(word) && !SPEAKER_PARSE_NOISE.has(word.toLowerCase())) return word;
      }
      return null;
    };
    const a = lastCapitalizedName(vsSplit[0]!);
    const b = lastCapitalizedName(vsSplit[1]!);
    if (a && b) return [a, b];
  }

  return [];
}
