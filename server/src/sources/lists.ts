// ── Source lists: read and amend the published artifacts ──────────────────────
//
// CLAUDE.md non-negotiable 3: the source lists are public, versioned artifacts with stated
// criteria. docs/source-blocklist.json + .md and docs/source-allowlist.json + .md stay the
// official record; this module is the Sources page's way of editing them without anyone
// hand-editing JSON. There is no database copy and no second source of truth.
//
// Every save follows each artifact's own "Amendment process":
//   - it names the domain and the category (blocklist) or tier (allowlist) it is made under,
//     which is the stated criterion the change cites;
//   - it carries a one-line reason, for removals as much as additions;
//   - it bumps the version and sets `effective` to today;
//   - it adds a changelog row to the .md, in the style of the rows already there.
// The new JSON is loaded with the pipeline's own loaders (verdict/blocklist.ts,
// verdict/allowlist.ts) BEFORE it replaces the file, so a save can never leave behind a list
// the next session would refuse to start with. The caller gets back the diff and the git
// command; nothing is committed here.
//
// A running session never sees a save: main.ts loads both lists once, at start. Saved
// changes take effect at the next session start, never mid-show.
//
// Version rule: every change (add, remove, move) is a MINOR bump (1.2.0 -> 1.3.0). The
// owner's rule is "minor for additions"; removals and moves follow it rather than inventing
// a second rule. `bump()` is the one place to change that.
//
// Non-goals: no editing of criteria, categories, tiers, class rules or prose (those are
// editorial writing, done by hand); no batch edits; no git operations.

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DEFAULT_ALLOWLIST_PATH, loadSourceAllowlist } from '../verdict/allowlist.ts';
import { DEFAULT_BLOCKLIST_PATH, matchesDomain, loadSourceBlocklist } from '../verdict/blocklist.ts';
import { unifiedDiff } from './diff.ts';

export interface SourceFiles {
  /** docs/source-blocklist.json. Its .md sits beside it with the same name. */
  blocklist: string;
  /** docs/source-allowlist.json. Its .md sits beside it with the same name. */
  allowlist: string;
}

export const DEFAULT_SOURCE_FILES: SourceFiles = {
  blocklist: DEFAULT_BLOCKLIST_PATH,
  allowlist: DEFAULT_ALLOWLIST_PATH,
};

/** The repo root the git command and diff paths are relative to (the default files' docs/..). */
export const DEFAULT_REPO_ROOT = resolve(dirname(DEFAULT_BLOCKLIST_PATH), '..');

export function mdPathFor(jsonPath: string): string {
  return jsonPath.replace(/\.json$/, '.md');
}

export type ListName = 'blocklist' | 'allowlist';
export type Tier = 1 | 2 | 3;

// ── Reading ───────────────────────────────────────────────────────────────────

export interface CategoryInfo {
  category: string;
  /** The criterion's number in the .md ("### 4. `hyperpartisan_commentary` — ..."), or null. */
  number: number | null;
  /** The criterion's heading in the .md ("opinion presented as reporting"), or null. */
  title: string | null;
}

export interface BlocklistView {
  version: string;
  effective: string | null;
  categories: CategoryInfo[];
  domains: { domain: string; category: string }[];
}

export interface AllowlistView {
  version: string;
  status: string;
  effective: string | null;
  tiers: { tier: Tier; name: string; criterion: string }[];
  domains: { domain: string; tier: Tier; note?: string }[];
  excluded_classes: { class: string; domains: string[] }[];
}

export interface ListsView {
  blocklist: BlocklistView;
  allowlist: AllowlistView;
}

type Json = Record<string, unknown>;

function readJson(path: string): { text: string; data: Json } {
  const text = readFileSync(path, 'utf8');
  return { text, data: JSON.parse(text) as Json };
}

/** "### 4. `hyperpartisan_commentary` — opinion presented as reporting" -> number and title. */
export function parseCategoryHeadings(md: string): Map<string, { number: number; title: string }> {
  const out = new Map<string, { number: number; title: string }>();
  for (const m of md.matchAll(/^###\s+(\d+)\.\s+`([a-z_]+)`\s+—\s+(.+)$/gm)) {
    out.set(m[2]!, { number: Number(m[1]), title: m[3]!.trim() });
  }
  return out;
}

function categoriesOf(data: Json, md: string): CategoryInfo[] {
  const headings = parseCategoryHeadings(md);
  const listed = Array.isArray(data['categories']) ? (data['categories'] as unknown[]).filter((c): c is string => typeof c === 'string') : [];
  const names = listed.length > 0 ? listed : [...headings.keys()];
  return names
    .map((category) => ({ category, number: headings.get(category)?.number ?? null, title: headings.get(category)?.title ?? null }))
    .sort((x, y) => (x.number ?? 99) - (y.number ?? 99));
}

/**
 * Reads both artifacts. Each is also run through its loader first, so the page never shows a
 * list the pipeline would refuse; a broken file throws with the loader's own message.
 */
export function readLists(files: SourceFiles = DEFAULT_SOURCE_FILES): ListsView {
  loadSourceBlocklist(files.blocklist);
  const allow = loadSourceAllowlist(files.allowlist);

  const bl = readJson(files.blocklist).data;
  const blMd = readFileSync(mdPathFor(files.blocklist), 'utf8');
  const al = readJson(files.allowlist).data;

  return {
    blocklist: {
      version: String(bl['version']),
      effective: typeof bl['effective'] === 'string' ? bl['effective'] : null,
      categories: categoriesOf(bl, blMd),
      domains: (bl['domains'] as Json[]).map((d) => ({ domain: String(d['domain']), category: String(d['category']) })),
    },
    allowlist: {
      version: allow.version,
      status: allow.status,
      effective: typeof al['effective'] === 'string' ? al['effective'] : null,
      tiers: allow.tiers.map((t) => ({ tier: t.tier, name: t.name, criterion: t.criterion })),
      domains: allow.entries.map((e) => ({ domain: e.domain, tier: e.tier, ...(e.note !== undefined ? { note: e.note } : {}) })),
      excluded_classes: allow.excludedClasses.map((c) => ({ class: c.class, domains: [...c.domains] })),
    },
  };
}

// ── Changes ───────────────────────────────────────────────────────────────────

export type ListChange =
  | { list: 'blocklist'; op: 'add' | 'move'; domain: string; category: string; reason: string }
  | { list: 'blocklist'; op: 'remove'; domain: string; reason: string }
  | { list: 'allowlist'; op: 'add' | 'move'; domain: string; tier: Tier; reason: string }
  | { list: 'allowlist'; op: 'remove'; domain: string; reason: string };

export interface ChangeContext {
  /**
   * The version the owner was looking at. If the file has moved on since (another tab, a hand
   * edit, a pull), the save is refused rather than silently applied on top of something unseen.
   */
  base_version?: string | undefined;
  /** Appended to the changelog row, e.g. a live block this confirms. One line. */
  prompted_by?: string | undefined;
}

export interface ChangeOptions {
  files?: SourceFiles;
  /** YYYY-MM-DD. Injected so tests do not depend on the date. */
  today?: string;
  /** Paths in the diff and the git command are relative to this. */
  repoRoot?: string;
}

export type ChangeResult =
  | {
      ok: true;
      list: ListName;
      from_version: string;
      to_version: string;
      effective: string;
      /** The changelog row's text, as written. */
      summary: string;
      /** Repo-relative paths of the two files written. */
      files: [string, string];
      diff: string;
      commit_command: string;
    }
  | { ok: false; message: string };

const REASON_MIN = 8;
const REASON_MAX = 300;
const HOSTNAME = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Accepts what an operator pastes: a bare domain, a URL, "www." — and returns the domain, or null. */
export function normaliseDomainInput(raw: string): string | null {
  const d = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')
    .replace(/\.$/, '');
  return HOSTNAME.test(d) ? d : null;
}

/** One line, criterion-sized, safe inside a markdown table cell. Null when it is not acceptable. */
export function cleanReason(raw: string): string | null {
  if (/[\r\n]/.test(raw.trim())) return null;
  let r = raw.replace(/\s+/g, ' ').trim();
  if (r.length < REASON_MIN || r.length > REASON_MAX) return null;
  r = r.replace(/\|/g, '\\|');
  if (!/[.!?]$/.test(r)) r += '.';
  return r[0]!.toUpperCase() + r.slice(1);
}

export function bump(version: string): string | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!m) return null;
  return `${m[1]}.${Number(m[2]) + 1}.0`;
}

export function localToday(now: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Rebuilds `obj` with `key` set, keeping key order; a new key goes right after `after`. */
function withKey(obj: Json, key: string, value: unknown, after: string): Json {
  if (key in obj) return { ...obj, [key]: value };
  const out: Json = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = v;
    if (k === after) out[key] = value;
  }
  if (!(key in out)) out[key] = value;
  return out;
}

/** Inserts `item` after the last element matching `group`, or at the end. Keeps groups together. */
function insertGrouped<T>(items: T[], item: T, group: (x: T) => boolean): T[] {
  let at = -1;
  items.forEach((x, i) => {
    if (group(x)) at = i;
  });
  const out = [...items];
  out.splice(at === -1 ? out.length : at + 1, 0, item);
  return out;
}

// ── The .md edits ─────────────────────────────────────────────────────────────

/** "**Version:** 1.2.0 · **Effective:** 2026-10-14" — both replaced; Effective added if absent. */
export function updateHeader(md: string, version: string, effective: string): string {
  const lines = md.split('\n');
  const i = lines.findIndex((l) => /\*\*Version:\*\*\s*\S+/.test(l));
  if (i === -1) throw new Error('no "**Version:**" line in the header');
  let line = lines[i]!.replace(/(\*\*Version:\*\*\s*)\S+/, `$1${version}`);
  if (/\*\*Effective:\*\*/.test(line)) line = line.replace(/(\*\*Effective:\*\*\s*)\S+/, `$1${effective}`);
  else line = line.replace(/(\*\*Version:\*\*\s*\S+)/, `$1 · **Effective:** ${effective}`);
  lines[i] = line;
  return lines.join('\n');
}

/** Puts a row at the top of the "## Changelog" table (rows are newest first). */
export function addChangelogRow(md: string, version: string, date: string, text: string): string {
  const lines = md.split('\n');
  const heading = lines.findIndex((l) => /^##\s+Changelog\s*$/.test(l));
  if (heading === -1) throw new Error('no "## Changelog" section');
  const rule = lines.findIndex((l, i) => i > heading && /^\|\s*-{3,}/.test(l));
  if (rule === -1) throw new Error('no table under "## Changelog"');
  lines.splice(rule + 1, 0, `| ${version} | ${date} | ${text} |`);
  return lines.join('\n');
}

// ── Applying a change ─────────────────────────────────────────────────────────

function categoryLabel(cats: Map<string, { number: number; title: string }>, category: string): string {
  const h = cats.get(category);
  return h ? `category ${h.number} \`${category}\`` : `category \`${category}\``;
}

function tierLabel(tiers: { tier: number; name: string }[], tier: number): string {
  const t = tiers.find((x) => x.tier === tier);
  return t ? `tier ${tier} (\`${t.name}\`)` : `tier ${tier}`;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function writeAtomically(path: string, text: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

interface Planned {
  json: Json;
  row: string;
  commitSubject: string;
}

function planBlocklist(change: Extract<ListChange, { list: 'blocklist' }>, data: Json, md: string, reason: string): Planned | string {
  const domains = data['domains'] as Json[];
  const cats = parseCategoryHeadings(md);
  const known = Array.isArray(data['categories']) ? (data['categories'] as string[]) : [...cats.keys()];
  const exact = domains.find((d) => d['domain'] === change.domain);
  const covering = domains.find((d) => d['domain'] !== change.domain && matchesDomain(change.domain, String(d['domain'])));
  const n = domains.length;

  if (change.op === 'add' || change.op === 'move') {
    if (!known.includes(change.category)) return `"${change.category}" is not a category this blocklist states. Categories: ${known.join(', ')}.`;
  }

  if (change.op === 'add') {
    if (exact) return `${change.domain} is already on the blocklist under ${categoryLabel(cats, String(exact['category']))}. Use "move" to change its category.`;
    if (covering) return `${change.domain} is already blocked through ${String(covering['domain'])} (${categoryLabel(cats, String(covering['category']))}).`;
    const entry = { domain: change.domain, category: change.category };
    return {
      json: { ...data, domains: insertGrouped(domains, entry, (d) => d['category'] === change.category) },
      row: `Added \`${change.domain}\` to ${categoryLabel(cats, change.category)}${cats.get(change.category) ? ` (${cats.get(change.category)!.title})` : ''}. ${reason} Domain count ${n} → ${n + 1}. No domain removed.`,
      commitSubject: `add ${change.domain} (${change.category})`,
    };
  }

  if (!exact) {
    return covering
      ? `${change.domain} is not listed itself; it is blocked through ${String(covering['domain'])}. Change that entry instead.`
      : `${change.domain} is not on the blocklist.`;
  }
  const from = String(exact['category']);

  if (change.op === 'remove') {
    return {
      json: { ...data, domains: domains.filter((d) => d !== exact) },
      row: `Removed \`${change.domain}\` from ${categoryLabel(cats, from)}: it no longer meets that criterion. ${reason} Domain count ${n} → ${n - 1}. No domain added.`,
      commitSubject: `remove ${change.domain} (was ${from})`,
    };
  }

  if (from === change.category) return `${change.domain} is already under ${categoryLabel(cats, from)}.`;
  const moved = { ...exact, category: change.category };
  return {
    json: { ...data, domains: insertGrouped(domains.filter((d) => d !== exact), moved, (d) => d['category'] === change.category) },
    row: `Moved \`${change.domain}\` from ${categoryLabel(cats, from)} to ${categoryLabel(cats, change.category)}${cats.get(change.category) ? ` (${cats.get(change.category)!.title})` : ''}. ${reason} Domain count unchanged (${n}).`,
    commitSubject: `move ${change.domain} to ${change.category}`,
  };
}

function planAllowlist(change: Extract<ListChange, { list: 'allowlist' }>, data: Json, reason: string, blocklistPath: string): Planned | string {
  const domains = data['domains'] as Json[];
  const tiers = (data['tiers'] as Json[]).map((t) => ({ tier: Number(t['tier']), name: String(t['name']) }));
  const exact = domains.find((d) => d['domain'] === change.domain);
  const n = domains.length;
  const inTier = (t: number): number => domains.filter((d) => d['tier'] === t).length;

  if (change.op === 'add' || change.op === 'move') {
    if (!tiers.some((t) => t.tier === change.tier)) return `Tier ${change.tier} is not a tier this allowlist defines (tier 4 is declared per event, never listed).`;
  }

  if (change.op === 'add') {
    if (exact) return `${change.domain} is already on the allowlist in ${tierLabel(tiers, Number(exact['tier']))}. Use "move" to change its tier.`;
    const classes = Array.isArray(data['excluded_classes']) ? (data['excluded_classes'] as Json[]) : [];
    const cls = classes.find((c) => (c['domains'] as string[]).some((d) => matchesDomain(change.domain, d)));
    if (cls) return `${change.domain} is named by the allowlist's excluded class "${String(cls['class'])}". The list cannot contradict its own stated rule.`;
    const blocklist = loadSourceBlocklist(blocklistPath);
    const blockedAs = blocklist.categoryOf(`https://${change.domain}/`);
    if (blockedAs !== null) return `${change.domain} is on the blocklist (${blockedAs}), and the blocklist always wins. Remove it there first if it should be admitted.`;
    const entry = { domain: change.domain, tier: change.tier };
    return {
      json: { ...data, domains: insertGrouped(domains, entry, (d) => d['tier'] === change.tier) },
      row: `Added \`${change.domain}\` to ${tierLabel(tiers, change.tier)}. ${reason} Domain count ${n} → ${n + 1} (tier ${change.tier}: ${inTier(change.tier)} → ${inTier(change.tier) + 1}). No domain removed.`,
      commitSubject: `add ${change.domain} (tier ${change.tier})`,
    };
  }

  if (!exact) return `${change.domain} is not on the allowlist.`;
  const from = Number(exact['tier']);

  if (change.op === 'remove') {
    return {
      json: { ...data, domains: domains.filter((d) => d !== exact) },
      row: `Removed \`${change.domain}\` from ${tierLabel(tiers, from)}: it no longer meets that tier's criterion. ${reason} Domain count ${n} → ${n - 1}. No domain added.`,
      commitSubject: `remove ${change.domain} (was tier ${from})`,
    };
  }

  if (from === change.tier) return `${change.domain} is already in ${tierLabel(tiers, from)}.`;
  const moved = { ...exact, tier: change.tier };
  return {
    json: { ...data, domains: insertGrouped(domains.filter((d) => d !== exact), moved, (d) => d['tier'] === change.tier) },
    row: `Moved \`${change.domain}\` from ${tierLabel(tiers, from)} to ${tierLabel(tiers, change.tier)}. ${reason} Domain count unchanged (${n}).`,
    commitSubject: `move ${change.domain} to tier ${change.tier}`,
  };
}

/**
 * Validates, writes both files of one list, and returns the diff and the commit command. On any
 * refusal nothing is written.
 */
export function applyListChange(change: ListChange, context: ChangeContext = {}, opts: ChangeOptions = {}): ChangeResult {
  const files = opts.files ?? DEFAULT_SOURCE_FILES;
  const today = opts.today ?? localToday();
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;

  const domain = normaliseDomainInput(change.domain);
  if (domain === null) return { ok: false, message: `"${change.domain}" is not a domain name (example: example.com).` };
  const reason = cleanReason(change.reason);
  if (reason === null) {
    return { ok: false, message: `The reason must be one line of ${REASON_MIN}–${REASON_MAX} characters saying how the entry meets (or no longer meets) the criterion.` };
  }
  let prompted = '';
  if (context.prompted_by !== undefined && context.prompted_by.trim() !== '') {
    const p = context.prompted_by.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
    prompted = ` ${/[.!?]$/.test(p) ? p : `${p}.`}`;
  }

  const jsonPath = change.list === 'blocklist' ? files.blocklist : files.allowlist;
  const mdPath = mdPathFor(jsonPath);
  let before: { text: string; data: Json };
  let mdBefore: string;
  try {
    before = readJson(jsonPath);
    mdBefore = readFileSync(mdPath, 'utf8');
  } catch (err) {
    return { ok: false, message: `Could not read the ${change.list}: ${(err as Error).message}` };
  }

  const fromVersion = String(before.data['version']);
  if (context.base_version !== undefined && context.base_version !== fromVersion) {
    return {
      ok: false,
      message: `The ${change.list} file is now v${fromVersion}, not the v${context.base_version} this page loaded. Reload and make the change again.`,
    };
  }
  const toVersion = bump(fromVersion);
  if (toVersion === null) return { ok: false, message: `The ${change.list} version "${fromVersion}" is not MAJOR.MINOR.PATCH.` };

  const normalised = { ...change, domain } as ListChange;
  let planned: Planned | string;
  try {
    planned =
      normalised.list === 'blocklist'
        ? planBlocklist(normalised, before.data, mdBefore, reason)
        : planAllowlist(normalised, before.data, reason, files.blocklist);
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  if (typeof planned === 'string') return { ok: false, message: planned };

  let json = withKey(planned.json, 'version', toVersion, 'version');
  json = withKey(json, 'effective', today, change.list === 'blocklist' ? 'version' : 'status');
  const jsonText = `${JSON.stringify(json, null, 2)}\n`;
  const rowText = `${planned.row}${prompted}`;
  let mdText: string;
  try {
    mdText = addChangelogRow(updateHeader(mdBefore, toVersion, today), toVersion, today, rowText);
  } catch (err) {
    return { ok: false, message: `The ${change.list} .md could not be updated: ${(err as Error).message}. Nothing was written.` };
  }

  // Load the new JSON with the pipeline's own loader before it replaces anything.
  const probe = join(dirname(jsonPath), `.${basename(jsonPath)}.check-${process.pid}.json`);
  try {
    writeFileSync(probe, jsonText);
    if (change.list === 'blocklist') loadSourceBlocklist(probe);
    else loadSourceAllowlist(probe);
  } catch (err) {
    return { ok: false, message: `The changed ${change.list} would not load, so nothing was written: ${(err as Error).message}` };
  } finally {
    try {
      unlinkSync(probe);
    } catch {
      // already gone
    }
  }

  writeAtomically(jsonPath, jsonText);
  writeAtomically(mdPath, mdText);

  const relJson = relative(repoRoot, jsonPath);
  const relMd = relative(repoRoot, mdPath);
  const title = change.list === 'blocklist' ? 'Blocklist' : 'Allowlist';
  return {
    ok: true,
    list: change.list,
    from_version: fromVersion,
    to_version: toVersion,
    effective: today,
    summary: rowText,
    files: [relJson, relMd],
    diff: unifiedDiff(relJson, before.text, jsonText) + unifiedDiff(relMd, mdBefore, mdText),
    commit_command: `git add ${shellQuote(relJson)} ${shellQuote(relMd)} && git commit -m ${shellQuote(`${title} ${toVersion}: ${planned.commitSubject}`)}`,
  };
}
