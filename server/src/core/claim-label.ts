// ── Claim label ───────────────────────────────────────────────────────────────
//
// A 3-6 word name for a claim, for the header of a verdict card ("Manufacturing jobs
// since 2022"). The fast pass writes it alongside the full claim. This is the code
// side: tidy what the model returned, and make one when it returned nothing usable, so
// a card never has to show a blank header.
//
// Non-goals: no summarising. The fallback only truncates the claim at a word boundary.

/** Longest label kept, in characters. A card header holds roughly this much. */
export const CLAIM_LABEL_MAX_CHARS = 48;

/** Cut `text` to at most `max` characters at a word boundary, with an ellipsis if cut. */
export function truncateAtWord(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  // A single word longer than the budget has no boundary to cut at; hard-cut it.
  const kept = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
  return `${kept.replace(/[\s,;:.\-–—]+$/, '')}…`;
}

/** The fallback: the claim itself, cut at a word boundary. Never empty for a non-empty claim. */
export function fallbackClaimLabel(claim: string): string {
  return truncateAtWord(claim, CLAIM_LABEL_MAX_CHARS);
}

/**
 * The label to show: the model's, tidied, when it is usable; else the fallback.
 * Usable means non-empty after trimming. A label that runs long is truncated the same
 * way the fallback is, rather than discarded, because a slightly long label is still
 * better than the claim's first words.
 */
export function claimLabelFor(claim: string, label: string | undefined | null): string {
  const tidy = typeof label === 'string' ? label.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '') : '';
  return tidy === '' ? fallbackClaimLabel(claim) : truncateAtWord(tidy, CLAIM_LABEL_MAX_CHARS);
}
