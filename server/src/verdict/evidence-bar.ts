// ── The evidence bar: what a verdict needs before it can air ──────────────────
//
// The owner's rule, decided after grading the sixth run (2026-10-14), for every rating:
//
//   a verdict airs only if its receipts include EITHER
//     (a) at least two independent sources, each carrying a quote that supports the rating, OR
//     (b) at least one strong source carrying a supporting quote, where strong means a tier-1
//         official record or a tier-2 wire service / IFCN fact-checker as classified in
//         docs/source-allowlist.json.
//   Otherwise the claim ends `claim.unrated` with `thin_evidence`, and nothing airs.
//
// MEASURED, sixth run: five of the six verdicts aired on exactly one independent quoted source,
// all at 0.92; the two the owner graded "unsure" were both of those.
//
// It runs in code, after the panel, on the receipts the panel produced (panel.ts receiptsFor:
// only lenses that voted for the aired verdict, so every quote here supports the rating). It is
// deterministic and makes no model call. It is not a prompt instruction.
//
// What counts:
//   - A source counts only if it carries a verified `quote` (a passage or a headline, including a
//     headline that disputes the claimant) and is neither `self_reported` nor `interested`.
//   - Independent means a different registrable domain (news.example.com and example.com are one
//     source), and not syndication: the same quote text at two domains is one source.
//   - Strong is the allowlist's tier 1 or 2. The tier comes from the allowlist artifact whether or
//     not the allowlist is the session's policy: this classifies, it never admits or removes.
//
// Non-goals: no ranking of sources, no reading of pages, no change to which sources are admitted,
// no partial credit for a source without a quote.

import type { SourceRef } from '../core/envelope.ts';
import { normalizeForVerbatimCompare } from '../core/verbatim.ts';
import { allowlistTierOf, type SourceAllowlist } from './allowlist.ts';
import { extractHostname } from './blocklist.ts';
import type { SourceTier } from './types.ts';

/**
 * The bar's numbers, in one place. INITIAL VALUES: the owner's rule, not yet measured against
 * graded runs. `strong_tiers` names the allowlist tiers (docs/source-allowlist.json) that count
 * as strong.
 */
export const EVIDENCE_BAR = {
  /** Independent quoted sources that are enough when none of them is strong. */
  min_independent_sources: 2,
  /** Strong quoted sources that are enough on their own. */
  min_strong_sources: 1,
  strong_tiers: [1, 2] as readonly SourceTier[],
} as const;

/**
 * The bar in plain words, for the methodology page's glossary (log/methodology.ts). Built from
 * EVIDENCE_BAR so the page cannot say something the code does not do.
 */
export function evidenceBarText(): string {
  const n = EVIDENCE_BAR.min_independent_sources;
  const words = ['zero', 'one', 'two', 'three', 'four', 'five'];
  const count = words[n] ?? String(n);
  return (
    `A rating is shown only when its sources clear a minimum. Either at least ${count} independent sources each carry a passage or headline that supports the rating, ` +
    'or at least one strong source does: an official record (a statistics agency, legislature, court or government department) or a wire service or certified fact-checker, as listed in the approved-sources document. ' +
    'Independent means published on a different website, and not the same text republished elsewhere. ' +
    'Sources that only repeat what the speaker said, or that come from a side with a stake in the race, do not count. ' +
    'A claim that falls short is listed as checked, not rated.'
  );
}

export interface EvidenceBarResult {
  passes: boolean;
  /** Independent quoted sources counted (after merging domains and syndicated copies). */
  independent: number;
  /** Of those, how many are strong. */
  strong: number;
  /** One line for the pipeline log. */
  detail: string;
}

// ── Registrable domain ────────────────────────────────────────────────────────

/** Second-level labels under which registration happens one level down (bbc.co.uk, abc.net.au). */
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'ac', 'edu', 'go', 'ne', 'or', 'gob', 'gouv']);

/**
 * The domain someone registered: `news.example.com` → `example.com`, `www.bbc.co.uk` → `bbc.co.uk`.
 * Approximate on purpose: a short rule for two-letter country codes, not the public suffix list.
 * The cost of a miss is two subdomains of one publisher counted as two sources, so the rule errs
 * toward merging.
 */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, '').split('.').filter((l) => l !== '');
  if (labels.length <= 2) return labels.join('.');
  const tld = labels.at(-1)!;
  const second = labels.at(-2)!;
  const keep = tld.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

// ── The bar ───────────────────────────────────────────────────────────────────

interface Counted {
  domain: string;
  quotes: string[];
  strong: boolean;
}

export class EvidenceBar {
  readonly #allowlist: SourceAllowlist;

  constructor(allowlist: SourceAllowlist) {
    this.#allowlist = allowlist;
  }

  /** Tier 1 or 2 by the allowlist artifact. A tier the source already carries (allowlist mode) is used as it stands. */
  isStrong(source: Pick<SourceRef, 'url' | 'tier'>): boolean {
    const tier = source.tier ?? allowlistTierOf(this.#allowlist, source.url);
    return tier !== null && EVIDENCE_BAR.strong_tiers.includes(tier);
  }

  /** `sources` as the verdict will carry them: receipts attached (track.ts withReceipts). */
  check(sources: readonly SourceRef[]): EvidenceBarResult {
    const groups: Counted[] = [];
    for (const s of sources) {
      if (typeof s.quote !== 'string' || s.quote.trim() === '') continue;
      if (s.self_reported || s.interested) continue;
      const host = extractHostname(s.url);
      if (host === null) continue;
      const domain = registrableDomain(host);
      const quote = normalizeForVerbatimCompare(s.quote);
      const strong = this.isStrong(s);
      // One source per registrable domain, and one per quote text: a copy of the same words on
      // another site (syndication, a wire story reprinted) is the same source.
      const same = groups.find(
        (g) => g.domain === domain || g.quotes.some((q) => q.includes(quote) || quote.includes(q)),
      );
      if (same) {
        same.quotes.push(quote);
        same.strong ||= strong;
      } else {
        groups.push({ domain, quotes: [quote], strong });
      }
    }
    const independent = groups.length;
    const strong = groups.filter((g) => g.strong).length;
    const passes = strong >= EVIDENCE_BAR.min_strong_sources || independent >= EVIDENCE_BAR.min_independent_sources;
    return {
      passes,
      independent,
      strong,
      detail: `${independent} independent quoted source${independent === 1 ? '' : 's'}, ${strong} strong`,
    };
  }
}
