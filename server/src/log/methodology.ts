// ── Public log — methodology page data ────────────────────────────────────────
//
// The methodology page is static prose (public/log/methodology.html). The parts of
// it that are not prose are generated here so they cannot drift from the facts:
//
//   - the corrections list     — from `verdict.corrected` and veto/kill events;
//   - the rating definitions   — verdict/definitions.ts, as the lenses are given them;
//   - the glossary             — other publishers' ratings read against ours
//                                (factcheck/ratings.ts, the table the code uses) and the
//                                reasons a claim is not rated, as the log words them;
//   - the source blocklist     — the versioned public artifact, not a summary of it;
//   - the source allowlist     — its version and status (a DRAFT, off by default), and
//                                whether this session ran under it;
//   - the measured accuracy    — from the grading store, or an explicit "not yet
//                                measured" when there are no grades.
//
// It never states an accuracy that was not measured. `accuracy: null` is the
// not-measured state and the page renders it as such.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RATING_GLOSSARY, RATING_PUBLISHERS } from '../factcheck/ratings.ts';
import { evidenceBarText } from '../verdict/evidence-bar.ts';
import { RATING_DEFINITIONS, RATING_PRINCIPLES } from '../verdict/definitions.ts';
import { CLAIM_UNRATED_TEXT, UNRATED_TEXT, WITHDRAWN_BEFORE_AIR_TEXT } from './projection.ts';
import type { AccuracySummary, LogCorrectionEntry, LogProjection } from './types.ts';

export interface BlocklistInfo {
  version: string;
  effective: string | null;
  domain_count: number;
  by_category: { category: string; count: number }[];
  domains: { domain: string; category: string }[];
  /** `docs/source-blocklist.md`, verbatim, for the page to show or link. */
  criteria_markdown: string | null;
}

/** docs/source-allowlist.json, summarised. The page links the files for the full list and criteria. */
export interface AllowlistInfo {
  version: string;
  /** "DRAFT" until the owner approves the list. */
  status: string;
  domain_count: number;
  tiers: { tier: number; name: string; count: number }[];
}

/** What the five ratings mean and the principles they are applied with (verdict/definitions.ts, the one source). */
export interface RatingDefinitionsInfo {
  definitions: { verdict: string; definition: string; never_aired: boolean }[];
  principles: { name: string; instruction: string; example: string }[];
}

export function ratingDefinitionsInfo(): RatingDefinitionsInfo {
  return {
    definitions: RATING_DEFINITIONS.map((d) => ({ verdict: d.verdict, definition: d.definition, never_aired: d.never_aired === true })),
    principles: RATING_PRINCIPLES.map((p) => ({ name: p.name, instruction: p.instruction, example: p.example })),
  };
}

/** The glossary's generated parts. Our five ratings come from `ratings`. */
export interface GlossaryInfo {
  /** Other publishers' ratings, grouped as the page shows them. `verdict: null` = deliberately not converted. */
  publishers: {
    name: string;
    note: string | null;
    rows: { phrases: string[]; only_for_site: string | null; definition: string; verdict: string | null; reason: string }[];
  }[];
  /** Every reason the log gives for a claim that was not rated, worded as the log words it, once each. */
  unrated_reasons: string[];
  /** What a rating needs before it is shown, in plain words, built from the bar's own numbers (verdict/evidence-bar.ts). */
  evidence_bar: string;
}

export function glossaryInfo(): GlossaryInfo {
  const reasons = [
    ...Object.values(CLAIM_UNRATED_TEXT),
    UNRATED_TEXT.low_confidence,
    UNRATED_TEXT.rating_off,
    WITHDRAWN_BEFORE_AIR_TEXT,
  ];
  return {
    publishers: RATING_PUBLISHERS.map((p) => ({
      name: p.name,
      note: p.note,
      rows: RATING_GLOSSARY.filter((r) => r.publisher === p.name).map((r) => ({
        phrases: [...r.phrases],
        only_for_site: r.only_for_site,
        definition: r.definition,
        verdict: r.verdict,
        reason: r.reason,
      })),
    })),
    unrated_reasons: [...new Set(reasons)],
    evidence_bar: evidenceBarText(),
  };
}

export interface MethodologyData {
  title: string;
  /** Broadcast delay in seconds, or null for a static export. */
  delay_s: number | null;
  blocklist: BlocklistInfo | null;
  /** The blocklist version in force for the session, from `session.created`. */
  session_blocklist_version: string | null;
  allowlist: AllowlistInfo | null;
  /** The source policy this session ran under, from `session.created`. Null when not recorded (before allowlist mode existed: the blocklist). */
  session_source_policy: LogProjection['source_policy'];
  corrections: LogCorrectionEntry[];
  /** The rating definitions and principles, as the lenses are given them. */
  ratings: RatingDefinitionsInfo;
  glossary: GlossaryInfo;
  /** null = not yet measured. */
  accuracy: AccuracySummary | null;
  counts: LogProjection['counts'];
}

/** Reads docs/source-blocklist.{json,md}. Null if the JSON is missing or unreadable. */
export function loadBlocklistInfo(docsDir: string): BlocklistInfo | null {
  const jsonPath = join(docsDir, 'source-blocklist.json');
  if (!existsSync(jsonPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
      version?: string;
      effective?: string;
      domains?: { domain: string; category: string }[];
    };
    const domains = Array.isArray(raw.domains) ? raw.domains : [];
    const counts = new Map<string, number>();
    for (const d of domains) counts.set(d.category, (counts.get(d.category) ?? 0) + 1);
    const mdPath = join(docsDir, 'source-blocklist.md');
    return {
      version: raw.version ?? 'unknown',
      effective: raw.effective ?? null,
      domain_count: domains.length,
      by_category: [...counts.entries()].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count),
      domains: domains.map((d) => ({ domain: d.domain, category: d.category })),
      criteria_markdown: existsSync(mdPath) ? readFileSync(mdPath, 'utf8') : null,
    };
  } catch {
    return null;
  }
}

/** Reads docs/source-allowlist.json. Null if it is missing or unreadable. */
export function loadAllowlistInfo(docsDir: string): AllowlistInfo | null {
  const jsonPath = join(docsDir, 'source-allowlist.json');
  if (!existsSync(jsonPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
      version?: string;
      status?: string;
      tiers?: { tier: number; name: string }[];
      domains?: { domain: string; tier: number }[];
    };
    const domains = Array.isArray(raw.domains) ? raw.domains : [];
    const tiers = Array.isArray(raw.tiers) ? raw.tiers : [];
    return {
      version: raw.version ?? 'unknown',
      status: raw.status ?? 'unknown',
      domain_count: domains.length,
      tiers: tiers.map((t) => ({ tier: t.tier, name: t.name, count: domains.filter((d) => d.tier === t.tier).length })),
    };
  } catch {
    return null;
  }
}

/**
 * `accuracy` is passed through only when something has been graded. A grading store
 * with rows for a different session, or none, is "not yet measured" for this one.
 */
export function buildMethodology(
  projection: LogProjection,
  options: {
    delayS: number | null;
    blocklist: BlocklistInfo | null;
    allowlist: AllowlistInfo | null;
    accuracy: AccuracySummary | null;
  },
): MethodologyData {
  const measured = options.accuracy !== null && options.accuracy.overall.claims_graded > 0 ? options.accuracy : null;
  return {
    title: projection.title,
    delay_s: options.delayS,
    blocklist: options.blocklist,
    session_blocklist_version: projection.blocklist_version,
    allowlist: options.allowlist,
    session_source_policy: projection.source_policy,
    corrections: projection.corrections,
    ratings: ratingDefinitionsInfo(),
    glossary: glossaryInfo(),
    accuracy: measured,
    counts: projection.counts,
  };
}
