// ── Matches as evidence ───────────────────────────────────────────────────────
//
// How a KnownClaimMatch becomes something the verdict track can hand to the panel and
// the card can show. The panel consumes SourceRef[] (publisher, published, title) and
// nothing else, so the rating has to travel in the title or the panel never sees it.
//
//   panel line:  PolitiFact · 2024-03-01 · Fact-check, rated "Mostly False": <headline>
//   card line:   Previously fact-checked by PolitiFact — rated "Mostly False" (Mar 2024)
//
// The text the panel sees as a source's excerpt (`snippet`) is assembled ONLY from
// strings the publisher wrote verbatim — its headline and its rating — never from our
// paraphrase or the judge's reasoning, so a quote a lens copies from it is the
// publisher's own wording. The verdict track passes `toEvidenceSource()` (snippet, no
// `quote`) to the panel; `quote` on a SourceRef is reserved for a verified receipt.
//
// Nothing here picks an on-air verdict. A `same` match is strong evidence for the
// panel, not a replacement for it.

import type { PriorCheck, SourceRef, Verdict } from '../core/envelope.ts';
import type { KnownClaimMatch } from './types.ts';

export interface KnownClaimSource extends SourceRef {
  /** Verbatim publisher strings only. Equal to `snippet`: it is the evidence text. */
  quote: string;
  /** The excerpt the panel lenses see — the same verbatim publisher text as `quote`. The
   *  panel only issues a receipt for a quote found verbatim in a `snippet`, and the track
   *  drops a claim with no snippet, so without this a match could not count as evidence. */
  snippet: string;
  rating_text: string;
  rating_verdict: Verdict | null;
  stale: boolean;
}

/** `Fact-check, rated "Mostly False": headline` — the title the panel and card see. */
export function matchTitle(match: KnownClaimMatch): string {
  const head = `Fact-check, rated “${match.rating_text}”`;
  const stale = match.stale ? ' (older review — facts may have changed)' : '';
  return match.title !== null ? `${head}${stale}: ${match.title}` : `${head}${stale}`;
}

export function toKnownClaimSource(match: KnownClaimMatch): KnownClaimSource {
  const quote =
    match.title !== null
      ? `“${match.title}” — rated “${match.rating_text}” by ${match.publisher}`
      : `Rated “${match.rating_text}” by ${match.publisher}`;
  return {
    url: match.url,
    publisher: match.publisher,
    title: matchTitle(match),
    ...(match.review_date !== null ? { published: match.review_date } : {}),
    quote,
    snippet: quote,
    rating_text: match.rating_text,
    rating_verdict: match.rating_verdict,
    stale: match.stale,
  };
}

/**
 * What the verdict track hands the panel: the match as plain evidence. It carries a
 * `snippet` (verbatim publisher text) and deliberately NO `quote` — `quote` on a SourceRef
 * means "a lens cited this and it passed the verbatim gate" (panel.ts), and a match has
 * not been cited by anyone yet. A lens that leans on it earns the receipt like any source.
 */
export function toEvidenceSource(match: KnownClaimMatch): SourceRef {
  const { url, publisher, title, published, snippet } = toKnownClaimSource(match);
  return { url, publisher, ...(title !== undefined ? { title } : {}), ...(published !== undefined ? { published } : {}), snippet };
}

/** The payload field behind the card's "Previously fact-checked" line. */
export function toPriorCheck(match: KnownClaimMatch): PriorCheck {
  return {
    publisher: match.publisher,
    rating: match.rating_text,
    url: match.url,
    ...(match.review_date !== null ? { review_date: match.review_date } : {}),
    stale: match.stale,
  };
}

/** For a card: "Previously fact-checked by PolitiFact — rated “Mostly False”". */
export function previouslyFactCheckedLine(match: KnownClaimMatch): string {
  const stale = match.stale ? ' (older review)' : '';
  return `Previously fact-checked by ${match.publisher} — rated “${match.rating_text}”${stale}`;
}
