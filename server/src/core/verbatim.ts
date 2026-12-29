// ── Verbatim comparison ───────────────────────────────────────────────────────
//
// The mechanical "is this quote really in that text" check. A quote either
// appears in the source or it does not — the one place in the pipeline with an
// objective, cheap truth check, so it is used as a gate, not as a vote.
//
// One comparison for every quote gate: the verdict track's receipts (panel.ts), the
// rhetoric track's transcript spans (rhetoric/spans.ts re-exports this) and the context
// track's bubble-support check (context/selection.ts). prep/draft.ts keeps its own, on
// purpose: it also folds the horizontal bar and refuses ellipses and short quotes.
//
// Normalised, and nothing more: Unicode NFKC, smart quotes -> straight,
// en/em dash and Unicode minus -> hyphen, whitespace runs -> one space,
// case-folded. Everything normalised is a different encoding of the identical
// character sequence. Punctuation is otherwise left alone, and there is no
// fuzzy or edit-distance matching: "close enough" is exactly what this refuses.
// An empty quote never verifies.

const SMART_SINGLE_QUOTES = /[‘’‚‛′]/g;
const SMART_DOUBLE_QUOTES = /[“”„‟″]/g;
const DASHES = /[‐‑‒–—−]/g;
const WHITESPACE_RUN = /\s+/g;

export function normalizeForVerbatimCompare(input: string): string {
  return input
    .normalize('NFKC')
    .replace(SMART_SINGLE_QUOTES, "'")
    .replace(SMART_DOUBLE_QUOTES, '"')
    .replace(DASHES, '-')
    .replace(WHITESPACE_RUN, ' ')
    .trim()
    .toLowerCase();
}

export function isVerbatimSubstring(candidate: string, sourceText: string): boolean {
  if (candidate.trim().length === 0) return false;
  return normalizeForVerbatimCompare(sourceText).includes(normalizeForVerbatimCompare(candidate));
}
