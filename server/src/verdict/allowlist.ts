// ── Source allowlist — the approved-sources mode ──────────────────────────────
//
// The owner's question: "maybe we should have a set of approved locations where the claims
// can be checked against?" This is the MECHANISM. The list itself is an editorial decision
// and lives in a public, versioned artifact next to the blocklist:
//
//     docs/source-allowlist.json   (machine-readable, versioned, DRAFT seed)
//     docs/source-allowlist.md     (criteria per tier, asymmetries, amendment process)
//
// Policy and code stay separable: nothing in this file names an outlet. Changing what is
// approved is an edit to the JSON and its changelog, not to code.
//
// In allowlist mode a source is admitted only if it matches the allowlist AND is not on the
// blocklist (the blocklist always applies). The tier of the match travels with the source
// (SourceRef.tier) so a card and the log can show and prefer primary records.
//
// Tiers (criteria are in the .md; they are written to apply identically to any outlet):
//   1  primary and official records
//   2  wire services, and fact-checkers that are verified IFCN signatories
//   3  news organisations with a corrections policy and a news/opinion separation
//   4  per-event additions the operator declared at session start (`--allow-domains`, or a
//      dossier's `source_policy.allowed_domains`): local papers of record, state and local
//      agencies, which a national list will always miss
//
// Class exclusions. The artifact can state a CLASS that is out as a whole (the seed names
// cable news channels), with the criterion in words. The loader refuses an artifact that lists
// a domain its own class exclusions name, so the list cannot contradict its stated rule.
//
// Opinion. A tier-3 outlet is admitted for its reporting, not its opinion pages: any URL with
// a path segment in the tier's `excluded_path_segments` (opinion, editorial, commentary ...)
// is off-list, for every outlet alike. A path rule cannot be sent to a search provider, so
// that part is always enforced in code, after retrieval.
//
// Non-goals: no fetching a page to decide what it is, no scoring of outlets, no per-outlet
// special cases in code, no merging with the blocklist's categories.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractHostname, matchesDomain } from './blocklist.ts';
import type { Admission, BlocklistCategory, BlocklistEntry, InterestedClassRules, SourceBlocklist, SourceTier } from './types.ts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_ALLOWLIST_PATH = resolve(THIS_DIR, '../../../docs/source-allowlist.json');

export type SourcePolicyMode = 'blocklist' | 'allowlist';

export interface AllowlistTier {
  tier: 1 | 2 | 3;
  name: string;
  /** The criterion in words, as written in the artifact. */
  criterion: string;
  /** A URL with a path segment equal to one of these (case-insensitive) is off-list in this tier. */
  excluded_path_segments: readonly string[];
}

export interface AllowlistEntry {
  domain: string;
  tier: 1 | 2 | 3;
  /** Extra path segments excluded for this domain only. Prefer a tier-wide rule. */
  excluded_path_segments?: readonly string[];
  note?: string;
}

export interface ExcludedClass {
  class: string;
  criterion: string;
  /** Domains the class names. None of them may appear in `domains`. */
  domains: readonly string[];
}

export interface SourceAllowlist {
  readonly version: string;
  /** "DRAFT" until the owner approves the list. Recorded and shown in the banner. */
  readonly status: string;
  readonly tiers: readonly AllowlistTier[];
  readonly entries: readonly AllowlistEntry[];
  readonly excludedClasses: readonly ExcludedClass[];
}

// ── Loading ───────────────────────────────────────────────────────────────────

function fail(filePath: string, what: string): never {
  throw new Error(`[allowlist] "${filePath}" ${what}`);
}

function stringArray(value: unknown, where: string, filePath: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || !value.every((v) => typeof v === 'string' && v.trim() !== '')) {
    fail(filePath, `${where} must be ${allowEmpty ? 'an' : 'a non-empty'} array of strings.`);
  }
  return (value as string[]).map((v) => v.trim().toLowerCase());
}

function normaliseDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
}

/**
 * Reads the allowlist artifact. Like the blocklist loader, it fails loudly: an allowlist
 * that loads empty would admit nothing and every claim would end unrated, which is
 * indistinguishable from a quiet night.
 */
export function loadSourceAllowlist(filePath: string = DEFAULT_ALLOWLIST_PATH): SourceAllowlist {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`[allowlist] could not read source allowlist at "${filePath}": ${(err as Error).message}`);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`[allowlist] "${filePath}" is not valid JSON: ${(err as Error).message}`);
  }

  if (typeof parsed['version'] !== 'string' || parsed['version'].trim() === '') fail(filePath, 'is missing a non-empty string "version".');
  if (typeof parsed['status'] !== 'string' || parsed['status'].trim() === '') fail(filePath, 'is missing a "status" (DRAFT or APPROVED).');

  const rawTiers = parsed['tiers'];
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) fail(filePath, 'is missing its "tiers".');
  const tiers: AllowlistTier[] = rawTiers.map((t: unknown, i: number) => {
    const r = (t ?? {}) as Record<string, unknown>;
    if (r['tier'] !== 1 && r['tier'] !== 2 && r['tier'] !== 3) fail(filePath, `tiers[${i}].tier must be 1, 2 or 3 (tier 4 is declared per event, never listed).`);
    if (typeof r['name'] !== 'string' || typeof r['criterion'] !== 'string' || r['criterion'].trim() === '') {
      fail(filePath, `tiers[${i}] needs a name and a criterion in words: every tier states why it is on the list.`);
    }
    return {
      tier: r['tier'] as 1 | 2 | 3,
      name: r['name'] as string,
      criterion: r['criterion'] as string,
      excluded_path_segments: r['excluded_path_segments'] === undefined ? [] : stringArray(r['excluded_path_segments'], `tiers[${i}].excluded_path_segments`, filePath, true),
    };
  });
  if (new Set(tiers.map((t) => t.tier)).size !== tiers.length) fail(filePath, 'lists a tier twice.');

  if (!Array.isArray(parsed['domains'])) fail(filePath, 'is missing its "domains" array.');
  const seen = new Set<string>();
  const entries: AllowlistEntry[] = (parsed['domains'] as unknown[]).map((d: unknown, i: number) => {
    const r = (d ?? {}) as Record<string, unknown>;
    if (typeof r['domain'] !== 'string' || r['domain'].trim() === '') fail(filePath, `domains[${i}] has an invalid "domain".`);
    const tier = r['tier'];
    if ((tier !== 1 && tier !== 2 && tier !== 3) || !tiers.some((t) => t.tier === tier)) {
      fail(filePath, `domains[${i}] ("${String(r['domain'])}") has tier ${JSON.stringify(tier)}, which is not a tier this artifact defines.`);
    }
    const domain = normaliseDomain(r['domain'] as string);
    if (seen.has(domain)) fail(filePath, `lists "${domain}" more than once.`);
    seen.add(domain);
    return {
      domain,
      tier: tier as 1 | 2 | 3,
      ...(r['excluded_path_segments'] !== undefined ? { excluded_path_segments: stringArray(r['excluded_path_segments'], `domains[${i}].excluded_path_segments`, filePath, true) } : {}),
      ...(typeof r['note'] === 'string' ? { note: r['note'] } : {}),
    };
  });
  if (entries.length === 0) fail(filePath, 'loaded with zero domains: an allowlist that admits nothing would end every claim unrated.');

  const excludedClasses: ExcludedClass[] = (Array.isArray(parsed['excluded_classes']) ? (parsed['excluded_classes'] as unknown[]) : []).map((c: unknown, i: number) => {
    const r = (c ?? {}) as Record<string, unknown>;
    if (typeof r['class'] !== 'string' || typeof r['criterion'] !== 'string' || r['criterion'].trim() === '') {
      fail(filePath, `excluded_classes[${i}] needs a class name and its criterion in words.`);
    }
    return {
      class: r['class'] as string,
      criterion: r['criterion'] as string,
      domains: stringArray(r['domains'], `excluded_classes[${i}].domains`, filePath).map(normaliseDomain),
    };
  });
  // The artifact cannot contradict its own stated rule.
  for (const cls of excludedClasses) {
    for (const entry of entries) {
      if (cls.domains.some((d) => matchesDomain(entry.domain, d))) {
        fail(filePath, `lists "${entry.domain}", which its own excluded class "${cls.class}" names. Remove it from one or the other.`);
      }
    }
  }

  return { version: parsed['version'], status: parsed['status'], tiers, entries, excludedClasses };
}

// ── Matching ──────────────────────────────────────────────────────────────────

function pathSegments(url: string): string[] {
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
    return new URL(withScheme).pathname.toLowerCase().split('/').filter((s) => s !== '');
  } catch {
    return [];
  }
}

/**
 * The tier the artifact gives a URL (best match, path exclusions applied), or null when it lists
 * nothing that approves it. The artifact alone: no declared domains, no blocklist. Also used in
 * blocklist mode, to CLASSIFY a source for the evidence bar (evidence-bar.ts) without admitting
 * or removing anything.
 */
export function allowlistTierOf(list: SourceAllowlist, url: string): 1 | 2 | 3 | null {
  const host = extractHostname(url);
  if (host === null) return null;
  const segments = pathSegments(url);

  let best: 1 | 2 | 3 | null = null;
  for (const entry of list.entries) {
    if (!matchesDomain(host, entry.domain)) continue;
    const tier = list.tiers.find((t) => t.tier === entry.tier);
    const excluded = [...(tier?.excluded_path_segments ?? []), ...(entry.excluded_path_segments ?? [])];
    if (segments.some((s) => excluded.includes(s))) continue;
    if (best === null || entry.tier < best) best = entry.tier;
  }
  return best;
}

/** Per-event additions: tier 4. Normalised once; subdomains match. */
export function parseDeclaredDomains(list: readonly string[] | string | undefined): string[] {
  if (list === undefined) return [];
  const items = typeof list === 'string' ? list.split(',') : list;
  return [...new Set(items.map(normaliseDomain).filter((d) => d !== ''))];
}

// ── The policy a session runs under ───────────────────────────────────────────

/**
 * The blocklist, optionally narrowed by an allowlist. It IS a SourceBlocklist (`blocks()` is
 * the blocklist's, unchanged, so everything that already asks "is this blocked?" keeps
 * asking the same question), plus the three things allowlist mode adds: `tierOf()`,
 * `allowedDomains()` for a search provider that can scope by domain, and the versions in force.
 *
 * Retrievers call admit(), which is the whole rule in one place: blocklist first, then the
 * allowlist.
 */
export class SourcePolicy implements SourceBlocklist {
  readonly mode: SourcePolicyMode;
  readonly allowlist: SourceAllowlist | null;
  /** Tier-4 domains declared for this event. */
  readonly declared: readonly string[];
  readonly #blocklist: SourceBlocklist;

  constructor(blocklist: SourceBlocklist, allowlist: SourceAllowlist | null = null, declared: readonly string[] = []) {
    this.#blocklist = blocklist;
    if (blocklist.interestedClass !== undefined) this.interestedClass = blocklist.interestedClass;
    this.allowlist = allowlist;
    this.declared = parseDeclaredDomains(declared);
    this.mode = allowlist === null ? 'blocklist' : 'allowlist';
    if (allowlist === null && this.declared.length > 0) {
      throw new Error('[policy] per-event allowed domains were declared but no allowlist is in force; use --source-policy allowlist.');
    }
  }

  // SourceBlocklist, delegated.
  get version(): string {
    return this.#blocklist.version;
  }
  get entries(): readonly BlocklistEntry[] {
    return this.#blocklist.entries;
  }
  readonly interestedClass?: InterestedClassRules;
  blocks(url: string): boolean {
    return this.#blocklist.blocks(url);
  }
  categoryOf(url: string): BlocklistCategory | null {
    return this.#blocklist.categoryOf(url);
  }

  get allowlistVersion(): string | null {
    return this.allowlist?.version ?? null;
  }

  /**
   * The tier of the best match, or null if nothing approves the URL. Undefined behaviour is
   * avoided by construction: in blocklist mode there is no tier to speak of, and `admit()`
   * says so by leaving it out.
   */
  tierOf(url: string): SourceTier | null {
    const list = this.allowlist;
    if (list === null) return null;
    const best = allowlistTierOf(list, url);
    // A declared domain that the list does not already approve is tier 4. Declaring one the
    // list approves changes nothing: the list's own (better) tier stands.
    if (best !== null) return best;
    const host = extractHostname(url);
    return host !== null && this.declared.some((d) => matchesDomain(host, d)) ? 4 : null;
  }

  admit(url: string): Admission {
    if (this.#blocklist.blocks(url)) return { admitted: false, reason: 'blocked' };
    if (this.allowlist === null) return { admitted: true };
    const tier = this.tierOf(url);
    return tier === null ? { admitted: false, reason: 'off_list' } : { admitted: true, tier };
  }

  /**
   * Domains to hand a search provider that scopes by `allowed_domains`: every listed domain
   * and every declared one. Path exclusions cannot be expressed to a provider, so admit()
   * still runs on whatever comes back.
   */
  allowedDomains(): string[] {
    if (this.allowlist === null) return [];
    return [...new Set([...this.allowlist.entries.map((e) => e.domain), ...this.declared])];
  }
}
