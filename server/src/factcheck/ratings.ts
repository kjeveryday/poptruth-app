// ── Rating normalisation ──────────────────────────────────────────────────────
//
// Publishers rate in free text. This maps `textualRating` onto the project's five
// verdicts through an EXPLICIT TABLE and returns null for anything it cannot map
// confidently. There is no substring matching, no fuzzy matching and no model call:
// "Mostly False and misleading" is not in the table, so it is null. Guessing here
// would put a wrong word under a publisher's name.
//
// Two tables, because some ratings do not mean the same thing everywhere:
//
//   GENERIC_RATINGS    — wording whose meaning is the same at every publisher.
//   PUBLISHER_RATINGS  — wording that is only mappable when the publisher's own
//                        published definition is known. "Mostly False" is the case in
//                        point: PolitiFact defines it as true in part but ignoring
//                        critical facts (our MISLEADING); Snopes defines it as the
//                        primary elements being demonstrably false (our FALSE). An unknown
//                        publisher's "Mostly False" is therefore null.
//
// Both tables are BUILT from RATING_GLOSSARY below, which is also what the public
// methodology page shows ("Glossary"): every mapped phrase carries its publisher, the
// publisher's definition in our paraphrase, our verdict and a one-line reason, so the
// table viewers read and the table the code uses cannot drift apart. A row with
// `verdict: null` is a deliberate non-conversion, shown on the page and kept out of both
// tables.
//
// The original wording always travels alongside (KnownClaimMatch.rating_text); the
// normalised verdict is an aid for the panel, never a replacement for what the
// publisher said.
//
// Editorial positions worth a second pair of eyes (both are "closest verdict by the
// publisher's own definition", not certainties):
//   - PolitiFact "Half True" and "Mostly False" → MISLEADING.
//   - Washington Post "Two Pinocchios" → MISLEADING. "Three Pinocchios" and "One
//     Pinocchio" → null: Three covers both a significant factual error (our FALSE) and a
//     technically true statement taken badly out of context (our MISLEADING); One sits
//     between TRUE and MISLEADING. Neither is confidently one of ours.
//   - Snopes "Mixture" → null: true and false parts together, not confidently one of ours.

import type { Verdict } from '../core/envelope.ts';
import { extractHostname, matchesDomain } from '../verdict/blocklist.ts';

/** Lowercase, hyphen/punctuation → space, collapse whitespace. "Pants on Fire!" → "pants on fire". */
export function normaliseRatingText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/[^a-z0-9%]+/g, ' ')
    .trim();
}

// ── Glossary: the conversion table, as data ─────────────────────────────────────

/** A group on the glossary page. `note` says what of its scale the general wording covers. */
export interface RatingPublisher {
  name: string;
  note: string | null;
}

export interface RatingGlossaryRow {
  /** Display name of the group the row is shown under (a RATING_PUBLISHERS name). */
  publisher: string;
  /**
   * Set: the wording is converted ONLY for this publisher's site (PUBLISHER_RATINGS), because
   * it means different things elsewhere. Null: converted wherever it appears (GENERIC_RATINGS),
   * because the wording means one thing — even when, like "Pants on Fire", one publisher coined it.
   */
  only_for_site: string | null;
  /** The publisher's wording as they write it; spelling variants after the first. */
  phrases: readonly string[];
  /** What the publisher means by it, in our paraphrase (no long quotation). */
  definition: string;
  /** Our verdict, or null for a rating we deliberately do not convert. */
  verdict: Verdict | null;
  /** Why, in one line. */
  reason: string;
}

export const GENERAL_WORDING = 'Any publisher';

export const RATING_PUBLISHERS: readonly RatingPublisher[] = [
  { name: GENERAL_WORDING, note: 'Plain wording that means the same thing whoever uses it.' },
  { name: 'PolitiFact', note: 'PolitiFact’s True, Mostly True and False are converted by the general wording above.' },
  {
    name: 'Snopes',
    note: 'Snopes’s True, Mostly True, False, Unproven, Correct Attribution and Misattributed are converted by the general wording above. Its other labels are not converted.',
  },
  { name: 'The Washington Post', note: 'The Fact Checker’s Pinocchio scale. The wording is the Post’s own, so it is converted wherever it appears.' },
];

export const RATING_GLOSSARY: readonly RatingGlossaryRow[] = [
  // ── Any publisher ──
  {
    publisher: GENERAL_WORDING,
    only_for_site: null,
    phrases: ['True', 'Correct', 'Accurate'],
    definition: 'The statement is accurate.',
    verdict: 'TRUE',
    reason: 'The same as our True.',
  },
  {
    publisher: GENERAL_WORDING,
    only_for_site: null,
    phrases: ['Correct attribution'],
    definition: 'The quote really was said or written by the person it is credited to.',
    verdict: 'TRUE',
    reason: 'A claim about who said something, and it holds.',
  },
  {
    publisher: GENERAL_WORDING,
    only_for_site: null,
    phrases: ['Mostly true', 'Mostly accurate', 'Mostly correct', 'Largely true', 'Largely accurate'],
    definition: 'Accurate in substance, with a minor detail off or in need of clarification.',
    verdict: 'SUBSTANTIALLY TRUE',
    reason: 'The same as our Substantially true.',
  },
  {
    publisher: GENERAL_WORDING,
    only_for_site: null,
    phrases: ['False', 'Not true', 'Incorrect', 'Inaccurate', 'Wrong', 'Fake', 'Fabricated'],
    definition: 'The statement is not accurate.',
    verdict: 'FALSE',
    reason: 'The same as our False.',
  },
  {
    publisher: GENERAL_WORDING,
    only_for_site: null,
    phrases: ['Misattributed'],
    definition: 'The quote is credited to someone who did not say or write it.',
    verdict: 'FALSE',
    reason: 'A claim about who said something, and it does not hold.',
  },
  {
    publisher: GENERAL_WORDING,
    only_for_site: null,
    phrases: ['Misleading', 'Missing context', 'Lacks context', 'Lacking context', 'Needs context', 'Out of context'],
    definition: 'Facts that may hold on their own, presented so that they leave a false impression.',
    verdict: 'MISLEADING',
    reason: 'Omitted or distorted context is our Misleading, not False.',
  },
  {
    publisher: GENERAL_WORDING,
    only_for_site: null,
    phrases: [
      'Unproven',
      'Unverified',
      'Unsupported',
      'Unsubstantiated',
      'No evidence',
      'Not enough evidence',
      'Cannot be verified',
      'Undetermined',
      'Research in progress',
    ],
    definition: 'The publisher could not establish whether it is true.',
    verdict: 'UNVERIFIABLE',
    reason: 'The evidence does not settle it. Never shown as a rating; the claim is listed as checked, not rated.',
  },
  // ── PolitiFact ──
  {
    publisher: 'PolitiFact',
    only_for_site: 'politifact.com',
    phrases: ['Half True'],
    definition: 'Partly accurate, but leaves out important details or takes things out of context.',
    verdict: 'MISLEADING',
    reason: 'Accurate in part with context missing is our definition of Misleading.',
  },
  {
    publisher: 'PolitiFact',
    only_for_site: 'politifact.com',
    phrases: ['Mostly False'],
    definition: 'Has an element of truth, but ignores critical facts that would give a different impression.',
    verdict: 'MISLEADING',
    reason: 'Ignoring facts that change the impression is our Misleading. Snopes uses the same words for something else.',
  },
  {
    publisher: 'PolitiFact',
    only_for_site: null,
    phrases: ['Pants on Fire'],
    definition: 'Not accurate, and makes a ridiculous claim.',
    verdict: 'FALSE',
    reason: 'Inaccurate is our False; we have no stronger rating.',
  },
  // ── Snopes ──
  {
    publisher: 'Snopes',
    only_for_site: 'snopes.com',
    phrases: ['Mostly False'],
    definition: 'Some details are accurate, but the primary elements of the claim are demonstrably false.',
    verdict: 'FALSE',
    reason: 'Primary elements demonstrably inaccurate is our definition of False. PolitiFact uses the same words for something else.',
  },
  {
    publisher: 'Snopes',
    only_for_site: 'snopes.com',
    phrases: ['Mixture'],
    definition: 'Significant parts of the claim are true and significant parts are false.',
    verdict: null,
    reason: 'A false primary element would be our False; true parts in a misleading whole would be our Misleading. It could be either, so it is not converted: Snopes’s own wording is shown and our checks decide.',
  },
  // ── The Washington Post ──
  {
    publisher: 'The Washington Post',
    only_for_site: null,
    phrases: ['Geppetto Checkmark'],
    definition: 'Entirely accurate, with nothing left out.',
    verdict: 'TRUE',
    reason: 'The same as our True.',
  },
  {
    publisher: 'The Washington Post',
    only_for_site: null,
    phrases: ['Four Pinocchios', '4 Pinocchios'],
    definition: 'A plain falsehood.',
    verdict: 'FALSE',
    reason: 'The same as our False.',
  },
  {
    publisher: 'The Washington Post',
    only_for_site: null,
    phrases: ['Three Pinocchios', '3 Pinocchios'],
    definition: 'A significant factual error, or a technically true statement taken badly out of context.',
    verdict: null,
    reason: 'The first half is our False, the second our Misleading. It could be either, so it is not converted: the Post’s own wording is shown and our checks decide.',
  },
  {
    publisher: 'The Washington Post',
    only_for_site: null,
    phrases: ['Two Pinocchios', '2 Pinocchios'],
    definition: 'Significant omissions or exaggerations, which can leave a false impression.',
    verdict: 'MISLEADING',
    reason: 'Omissions that leave a false impression are our Misleading.',
  },
  {
    publisher: 'The Washington Post',
    only_for_site: null,
    phrases: ['One Pinocchio'],
    definition: 'Some shading of the facts: a selective telling, or an omission.',
    verdict: null,
    reason: 'Between True and Misleading and not clearly either, so it is not converted: the Post’s own wording is shown and our checks decide.',
  },
];

/** Every (normalised phrase, verdict) of the rows matching `site` (null = the general table). */
function tableFor(site: string | null): Array<[string, Verdict]> {
  return RATING_GLOSSARY.filter((r) => r.only_for_site === site && r.verdict !== null).flatMap((r) =>
    r.phrases.map((p): [string, Verdict] => [normaliseRatingText(p), r.verdict!]),
  );
}

/** Wording that means the same thing wherever it appears. Built from RATING_GLOSSARY. */
export const GENERIC_RATINGS: ReadonlyMap<string, Verdict> = new Map<string, Verdict>(tableFor(null));

/**
 * Wording that is only mappable with the publisher's published definition. Keyed by the
 * publisher's registrable site. A publisher not listed here gets GENERIC_RATINGS only.
 * Built from RATING_GLOSSARY.
 */
export const PUBLISHER_RATINGS: ReadonlyMap<string, ReadonlyMap<string, Verdict>> = new Map(
  [...new Set(RATING_GLOSSARY.map((r) => r.only_for_site).filter((s): s is string => s !== null))].map(
    (site): [string, ReadonlyMap<string, Verdict>] => [site, new Map<string, Verdict>(tableFor(site))],
  ),
);

/**
 * Maps one publisher rating onto a verdict, or null. `publisherSite` may be a bare
 * domain, a URL, or null; the publisher-specific table is only consulted when it
 * resolves to a listed publisher.
 */
export function normaliseRating(textualRating: string, publisherSite?: string | null): Verdict | null {
  const key = normaliseRatingText(textualRating);
  if (key === '') return null;

  const host = publisherSite ? extractHostname(publisherSite) : null;
  if (host !== null) {
    for (const [site, ratings] of PUBLISHER_RATINGS) {
      if (!matchesDomain(host, site)) continue;
      const specific = ratings.get(key);
      if (specific !== undefined) return specific;
    }
  }

  return GENERIC_RATINGS.get(key) ?? null;
}
