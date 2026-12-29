// ── Test support: an evidence bar over fictional domains ──────────────────────
//
// Track tests that are about something else (doubt, deadlines, independence, known claims) use
// fictional `.example` sources, which the real allowlist does not list, so every one of their
// single-receipt verdicts would now end `thin_evidence`. They pass this bar instead, which treats
// the named fictional domains as strong (tier 1). The bar's own rules are tested against the real
// artifact in evidence-bar.test.ts.

import type { SourceAllowlist } from './allowlist.ts';
import { EvidenceBar } from './evidence-bar.ts';

export function evidenceBarTreatingAsStrong(domains: readonly string[]): EvidenceBar {
  const list: SourceAllowlist = {
    version: 'test',
    status: 'TEST',
    tiers: [{ tier: 1, name: 'primary_official', criterion: 'test fixture', excluded_path_segments: [] }],
    entries: domains.map((domain) => ({ domain, tier: 1 as const })),
    excludedClasses: [],
  };
  return new EvidenceBar(list);
}
