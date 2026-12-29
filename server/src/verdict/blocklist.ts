// ── Source blocklist loader ───────────────────────────────────────────────────
//
// CLAUDE.md non-negotiable 3: "The source blocklist is a public, versioned
// artifact with stated inclusion criteria — not a buried constant." §5.4 rule
// 12 says the same about prds/verdict-track.md. docs/source-blocklist.json is
// that artifact — 97 domains, categorised, versioned, with an amendment
// process documented in docs/source-blocklist.md.
//
// This file does exactly one thing: read that JSON at runtime and expose it
// through the SourceBlocklist seam (server/src/verdict/types.ts). It never
// hardcodes a domain — that is precisely the defect this PRD exists to fix
// (service-worker-ex.js's BLOCKED_DOMAINS array, ported to the artifact by
// docs/source-blocklist.md's 1.0.0 changelog entry).
//
// Non-goals: no amendment tooling (the changelog in source-blocklist.md is
// edited by hand, per its own "Amendment process" section), no remote fetch
// (the artifact ships alongside the pipeline and is versioned with it — §5.4
// rule 13 / the artifact's "Amendment process" §4), no fuzzy/typo matching.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BlocklistCategory, BlocklistEntry, InterestedClassRules, SourceBlocklist } from './types.ts';

// ── Location of the published artifact ───────────────────────────────────────
//
// server/src/verdict/blocklist.ts -> server/src -> server -> repo root ->
// docs/source-blocklist.json. Resolved from this module's own location (not
// process.cwd()) so it works regardless of where the process is launched from.

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_BLOCKLIST_PATH = resolve(THIS_DIR, '../../../docs/source-blocklist.json');

// ── Category validation ──────────────────────────────────────────────────────
//
// BlocklistCategory (types.ts) is a compile-time-only union — it disappears at
// runtime. This mirrors its members so a category read from JSON can actually
// be checked against something. `satisfies` keeps the two in sync: if
// types.ts's union gains or loses a member without this list changing, tsc
// fails the build rather than silently accepting or rejecting the new value.

const KNOWN_CATEGORIES = [
  'user_generated',
  'party_or_campaign',
  'advocacy',
  'hyperpartisan_commentary',
  'state_controlled',
  'conspiracy_or_fabrication',
  'health_misinformation',
  'document_scraper',
  'seo_artifact',
  'reference_mirror',
  'cable_news_channel',
  'generated_reference',
] as const satisfies readonly BlocklistCategory[];

function isKnownCategory(value: unknown): value is BlocklistCategory {
  return typeof value === 'string' && (KNOWN_CATEGORIES as readonly string[]).includes(value);
}

// ── Domain matching ───────────────────────────────────────────────────────────
//
// A URL blocks if its hostname either *equals* a listed domain or is a
// *subdomain* of one — `hostname === domain || hostname.endsWith('.' + domain)`.
// This is the whole rule, and it is deliberately not substring matching on the
// raw URL (service-worker-ex.js used `r.link.includes(d)`, which false-positives
// on any URL that happens to contain a blocked string anywhere — e.g. a path
// segment `/gov.illustration.pdf` contains "gov.il").
//
// It gets the two documented cases right for the reason stated in the task:
//   - "democrats-appropriations.house.gov" is its own listed entry, so URLs on
//     that exact host block. "house.gov" is not listed, so URLs on the bare
//     host, or on any *other* house.gov subdomain (e.g. "bls.gov" is not even
//     under house.gov, but consider "energycommerce.house.gov"), do not block —
//     the match only runs domain -> hostname, never hostname -> domain.
//   - "bls.gov" is never checked against "gov.il" or any other entry as a
//     substring, because we only ever compare whole hostname labels.
//
// When several entries could match the same hostname (not the case in the
// current 97-domain artifact, but not assumed away either), the most specific
// (longest) matching domain wins — a listed subdomain should never be shadowed
// by some hypothetical broader entry.

export function extractHostname(url: string): string | null {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
  try {
    return new URL(withScheme).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return null;
  }
}

export function matchesDomain(hostname: string, domain: string): boolean {
  const d = domain.toLowerCase();
  return hostname === d || hostname.endsWith(`.${d}`);
}

function findMatch(url: string, entries: readonly BlocklistEntry[]): BlocklistEntry | null {
  const hostname = extractHostname(url);
  if (hostname === null) return null;

  let best: BlocklistEntry | null = null;
  for (const entry of entries) {
    if (!matchesDomain(hostname, entry.domain)) continue;
    if (best === null || entry.domain.length > best.domain.length) best = entry;
  }
  return best;
}

// ── SourceBlocklist implementation ───────────────────────────────────────────

class LoadedSourceBlocklist implements SourceBlocklist {
  readonly version: string;
  readonly entries: readonly BlocklistEntry[];
  readonly interestedClass?: InterestedClassRules;

  constructor(version: string, entries: readonly BlocklistEntry[], interestedClass?: InterestedClassRules) {
    this.version = version;
    this.entries = entries;
    if (interestedClass !== undefined) this.interestedClass = interestedClass;
  }

  blocks(url: string): boolean {
    return findMatch(url, this.entries) !== null;
  }

  categoryOf(url: string): BlocklistCategory | null {
    return findMatch(url, this.entries)?.category ?? null;
  }
}

// ── Loading + validation ──────────────────────────────────────────────────────
//
// "Fail loudly if the file is missing or malformed. A silently empty blocklist
// means every blocked source starts airing." Every failure mode below throws
// with enough detail to fix it — none of them fall back to an empty list.

interface RawBlocklistFile {
  version?: unknown;
  domains?: unknown;
  interested_class?: unknown;
}

function stringList(value: unknown, field: string, filePath: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === 'string' && v.trim() !== '')) {
    throw new Error(`[blocklist] "${filePath}" interested_class.${field} must be a non-empty array of strings.`);
  }
  return value.map((v: string) => v.trim().toLowerCase());
}

/** Optional: an artifact without the section loads with no class rule. A malformed one fails loudly. */
function parseInterestedClass(raw: unknown, filePath: string): InterestedClassRules | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`[blocklist] "${filePath}" interested_class is not an object.`);
  }
  const r = raw as Record<string, unknown>;
  if (typeof r['criterion'] !== 'string' || r['criterion'].trim() === '') {
    throw new Error(`[blocklist] "${filePath}" interested_class.criterion must state the criterion in words.`);
  }
  const minPrefix = r['min_prefix_letters'];
  if (typeof minPrefix !== 'number' || !Number.isInteger(minPrefix) || minPrefix < 1) {
    throw new Error(`[blocklist] "${filePath}" interested_class.min_prefix_letters must be a positive integer.`);
  }
  return {
    criterion: r['criterion'],
    candidate_office_words: stringList(r['candidate_office_words'], 'candidate_office_words', filePath),
    candidate_joiners: stringList(r['candidate_joiners'], 'candidate_joiners', filePath),
    committee_tokens: stringList(r['committee_tokens'], 'committee_tokens', filePath),
    min_prefix_letters: minPrefix,
  };
}

export function loadSourceBlocklist(filePath: string = DEFAULT_BLOCKLIST_PATH): SourceBlocklist {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(
      `[blocklist] could not read source blocklist at "${filePath}" — CLAUDE.md non-negotiable 3 ` +
        `requires the blocklist to be a readable, versioned public artifact. Refusing to start with ` +
        `no blocklist rather than silently running with none. Original error: ${(err as Error).message}`,
    );
  }

  let parsed: RawBlocklistFile;
  try {
    parsed = JSON.parse(raw) as RawBlocklistFile;
  } catch (err) {
    throw new Error(
      `[blocklist] "${filePath}" is not valid JSON. A malformed blocklist file must fail loudly, ` +
        `never silently load empty. Original error: ${(err as Error).message}`,
    );
  }

  if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
    throw new Error(`[blocklist] "${filePath}" is missing a non-empty string "version" field.`);
  }

  if (!Array.isArray(parsed.domains)) {
    throw new Error(`[blocklist] "${filePath}" is missing a "domains" array.`);
  }

  const seen = new Set<string>();
  const entries: BlocklistEntry[] = parsed.domains.map((item, i) => {
    if (typeof item !== 'object' || item === null) {
      throw new Error(`[blocklist] "${filePath}" domains[${i}] is not an object.`);
    }
    const record = item as Record<string, unknown>;
    const domain = record['domain'];
    const category = record['category'];

    if (typeof domain !== 'string' || domain.trim().length === 0) {
      throw new Error(`[blocklist] "${filePath}" domains[${i}] has an invalid "domain".`);
    }
    if (!isKnownCategory(category)) {
      throw new Error(
        `[blocklist] "${filePath}" domains[${i}] ("${domain}") has an unknown category ` +
          `${JSON.stringify(category)}. Known categories: ${KNOWN_CATEGORIES.join(', ')}.`,
      );
    }

    const normalized = domain.trim().toLowerCase();
    if (seen.has(normalized)) {
      throw new Error(`[blocklist] "${filePath}" lists "${normalized}" more than once.`);
    }
    seen.add(normalized);

    return { domain: normalized, category };
  });

  if (entries.length === 0) {
    throw new Error(
      `[blocklist] "${filePath}" loaded with zero domains — a silently empty blocklist means every ` +
        `blocked source starts airing (CLAUDE.md non-negotiable 3). Refusing to proceed.`,
    );
  }

  return new LoadedSourceBlocklist(parsed.version, entries, parseInterestedClass(parsed.interested_class, filePath));
}
