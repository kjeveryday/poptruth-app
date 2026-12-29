// ── Dossier validation ────────────────────────────────────────────────────────
//
// Hand-written (the server has no JSON-Schema dependency and this does not justify one).
// Collects EVERY problem rather than stopping at the first, each with its JSON path, so
// the owner fixes a dossier in one pass instead of one error per run.
//
// Unknown fields are errors, not ignored: a typo like "vetted_bye" or "topic" silently
// dropping a field is how a dossier ends up half-vetted.

import {
  BIAS_RATINGS,
  DETAIL_MAX_CHARS,
  DOSSIER_VERSION,
  EVENT_TYPES,
  HEADLINE_MAX_CHARS,
  MAX_SOURCES_PER_FACT,
  MAX_TOPICS_PER_FACT,
  PARTICIPANT_ROLES,
  QUOTE_MAX_CHARS,
  QUOTE_MIN_CHARS,
  type Dossier,
} from './types.ts';
import { VERDICTS } from '../core/envelope.ts';

export class DossierValidationError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[], source?: string) {
    const shown = issues.slice(0, 25);
    const more = issues.length > shown.length ? `\n  … and ${issues.length - shown.length} more` : '';
    super(
      `[dossier] ${source ? `"${source}" ` : ''}is not a valid dossier (${issues.length} problem${issues.length === 1 ? '' : 's'}):\n` +
        shown.map((i) => `  - ${i}`).join('\n') +
        more,
    );
    this.name = 'DossierValidationError';
    this.issues = issues;
  }
}

const ROSTER_ID_RE = /^spk_[A-Za-z0-9_]+$/;
const FACT_ID_RE = /^[A-Za-z0-9_-]+$/;
const TOPIC_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PARTIAL_DATE_RE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;
const FULL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Calendar-valid: rejects 2026-02-31 and month 13 that a regex alone would pass. */
export function isValidPartialDate(value: string): boolean {
  if (!PARTIAL_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number | undefined, number | undefined];
  if (m !== undefined && (m < 1 || m > 12)) return false;
  if (d !== undefined) {
    const dt = new Date(Date.UTC(y, (m ?? 1) - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === (m ?? 1) - 1 && dt.getUTCDate() === d;
  }
  return true;
}

class Issues {
  readonly list: string[] = [];
  add(path: string, message: string): void {
    this.list.push(`${path}: ${message}`);
  }
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkKeys(obj: Obj, allowed: readonly string[], path: string, issues: Issues): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) issues.add(path, `unknown field "${key}" (allowed: ${allowed.join(', ')})`);
  }
}

function reqString(obj: Obj, key: string, path: string, issues: Issues, max?: number): string | null {
  const v = obj[key];
  if (typeof v !== 'string' || v.trim() === '') {
    issues.add(`${path}.${key}`, 'is required and must be a non-empty string');
    return null;
  }
  if (max !== undefined && v.length > max) {
    issues.add(`${path}.${key}`, `must be at most ${max} characters (got ${v.length})`);
  }
  return v;
}

function optString(obj: Obj, key: string, path: string, issues: Issues): string | null {
  if (obj[key] === undefined) return null;
  const v = obj[key];
  if (typeof v !== 'string' || v.trim() === '') {
    issues.add(`${path}.${key}`, 'must be a non-empty string when present');
    return null;
  }
  return v;
}

function checkUrl(value: string | null, path: string, issues: Issues): void {
  if (value === null) return;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') issues.add(path, 'must be an http(s) URL');
  } catch {
    issues.add(path, `is not a valid URL: ${JSON.stringify(value)}`);
  }
}

function checkPartialDate(value: string | null, path: string, issues: Issues): void {
  if (value !== null && !isValidPartialDate(value)) {
    issues.add(path, `must be a real date as YYYY, YYYY-MM or YYYY-MM-DD (got ${JSON.stringify(value)})`);
  }
}

// ── Sections ──────────────────────────────────────────────────────────────────

function checkSource(s: unknown, path: string, issues: Issues): void {
  if (!isObj(s)) return void issues.add(path, 'must be an object');
  checkKeys(s, ['url', 'publisher', 'published', 'quote', 'title', 'bias_rating'], path, issues);
  checkUrl(reqString(s, 'url', path, issues), `${path}.url`, issues);
  reqString(s, 'publisher', path, issues);
  checkPartialDate(reqString(s, 'published', path, issues), `${path}.published`, issues);
  const quote = reqString(s, 'quote', path, issues, QUOTE_MAX_CHARS);
  if (quote !== null && quote.trim().length < QUOTE_MIN_CHARS) {
    issues.add(`${path}.quote`, `must be a verbatim passage of at least ${QUOTE_MIN_CHARS} characters (got ${quote.trim().length})`);
  }
  optString(s, 'title', path, issues);
  if (s['bias_rating'] !== undefined && !(BIAS_RATINGS as readonly unknown[]).includes(s['bias_rating'])) {
    issues.add(`${path}.bias_rating`, `must be one of ${BIAS_RATINGS.join(', ')}`);
  }
}

function checkFact(f: unknown, path: string, issues: Issues, ids: Set<string>): void {
  if (!isObj(f)) return void issues.add(path, 'must be an object');
  checkKeys(f, ['id', 'headline', 'detail', 'topics', 'date', 'sources', 'vetted', 'vetted_by'], path, issues);

  const id = reqString(f, 'id', path, issues);
  if (id !== null) {
    if (!FACT_ID_RE.test(id)) issues.add(`${path}.id`, 'may contain only letters, digits, "_" and "-"');
    if (ids.has(id)) issues.add(`${path}.id`, `duplicate fact id "${id}"`);
    ids.add(id);
  }
  reqString(f, 'headline', path, issues, HEADLINE_MAX_CHARS);
  reqString(f, 'detail', path, issues, DETAIL_MAX_CHARS);
  checkPartialDate(reqString(f, 'date', path, issues), `${path}.date`, issues);

  const topics = f['topics'];
  if (!Array.isArray(topics) || topics.length === 0) {
    issues.add(`${path}.topics`, 'is required and must be a non-empty array of topic slugs');
  } else {
    if (topics.length > MAX_TOPICS_PER_FACT) issues.add(`${path}.topics`, `at most ${MAX_TOPICS_PER_FACT} topics`);
    topics.forEach((t, i) => {
      if (typeof t !== 'string' || !TOPIC_RE.test(t)) {
        issues.add(`${path}.topics[${i}]`, `must be a lowercase slug like "health-care" (got ${JSON.stringify(t)})`);
      }
    });
  }

  const sources = f['sources'];
  if (!Array.isArray(sources) || sources.length === 0) {
    issues.add(`${path}.sources`, 'at least one source is required — no unsourced facts');
  } else {
    if (sources.length > MAX_SOURCES_PER_FACT) issues.add(`${path}.sources`, `at most ${MAX_SOURCES_PER_FACT} sources`);
    sources.forEach((s, i) => checkSource(s, `${path}.sources[${i}]`, issues));
  }

  if (typeof f['vetted'] !== 'boolean') issues.add(`${path}.vetted`, 'is required and must be true or false');
  optString(f, 'vetted_by', path, issues);
}

function checkKnownClaim(c: unknown, path: string, issues: Issues): void {
  if (!isObj(c)) return void issues.add(path, 'must be an object');
  checkKeys(c, ['claim', 'said_on', 'said_at', 'source_url', 'fact_checks'], path, issues);
  reqString(c, 'claim', path, issues);
  checkPartialDate(optString(c, 'said_on', path, issues), `${path}.said_on`, issues);
  optString(c, 'said_at', path, issues);
  checkUrl(optString(c, 'source_url', path, issues), `${path}.source_url`, issues);

  const checks = c['fact_checks'];
  if (checks === undefined) return;
  if (!Array.isArray(checks)) return void issues.add(`${path}.fact_checks`, 'must be an array');
  checks.forEach((fc, i) => {
    const p = `${path}.fact_checks[${i}]`;
    if (!isObj(fc)) return void issues.add(p, 'must be an object');
    checkKeys(fc, ['publisher', 'url', 'title', 'review_date', 'rating_text', 'verdict'], p, issues);
    reqString(fc, 'publisher', p, issues);
    checkUrl(reqString(fc, 'url', p, issues), `${p}.url`, issues);
    optString(fc, 'title', p, issues);
    checkPartialDate(reqString(fc, 'review_date', p, issues), `${p}.review_date`, issues);
    reqString(fc, 'rating_text', p, issues);
    if (fc['verdict'] !== undefined && !(VERDICTS as readonly unknown[]).includes(fc['verdict'])) {
      issues.add(`${p}.verdict`, `must be one of ${VERDICTS.join(', ')}`);
    }
  });
}

function checkParticipant(p: unknown, path: string, issues: Issues, rosterIds: Set<string>, factIds: Set<string>): void {
  if (!isObj(p)) return void issues.add(path, 'must be an object');
  checkKeys(
    p,
    ['roster_id', 'name', 'full_name', 'role', 'party', 'office_held', 'office_sought', 'facts', 'known_claims'],
    path,
    issues,
  );

  const rid = reqString(p, 'roster_id', path, issues);
  if (rid !== null) {
    if (!ROSTER_ID_RE.test(rid)) issues.add(`${path}.roster_id`, 'must look like "spk_STEVENS"');
    if (rosterIds.has(rid)) issues.add(`${path}.roster_id`, `duplicate roster id "${rid}"`);
    rosterIds.add(rid);
  }
  reqString(p, 'name', path, issues);

  const role = p['role'];
  if (!(PARTICIPANT_ROLES as readonly unknown[]).includes(role)) {
    issues.add(`${path}.role`, `must be one of ${PARTICIPANT_ROLES.join(', ')}`);
  }
  if (role === 'participant') reqString(p, 'full_name', path, issues);
  else optString(p, 'full_name', path, issues);
  optString(p, 'party', path, issues);
  optString(p, 'office_held', path, issues);
  optString(p, 'office_sought', path, issues);

  const facts = p['facts'];
  if (facts !== undefined) {
    if (!Array.isArray(facts)) issues.add(`${path}.facts`, 'must be an array');
    else {
      if (role === 'moderator' && facts.length > 0) {
        issues.add(`${path}.facts`, 'a moderator is not the subject of record context; remove these facts');
      }
      facts.forEach((f, i) => checkFact(f, `${path}.facts[${i}]`, issues, factIds));
    }
  }
  const claims = p['known_claims'];
  if (claims !== undefined) {
    if (!Array.isArray(claims)) issues.add(`${path}.known_claims`, 'must be an array');
    else claims.forEach((c, i) => checkKnownClaim(c, `${path}.known_claims[${i}]`, issues));
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────

/** Validates parsed JSON. Returns it typed, or throws a DossierValidationError listing everything wrong. */
export function validateDossier(raw: unknown, source?: string): Dossier {
  const issues = new Issues();
  if (!isObj(raw)) throw new DossierValidationError(['(root): must be a JSON object'], source);

  checkKeys(raw, ['dossier_version', 'event', 'participants', 'source_policy', 'draft'], '(root)', issues);

  if (raw['dossier_version'] !== DOSSIER_VERSION) {
    issues.add(
      'dossier_version',
      `must be ${DOSSIER_VERSION} (got ${JSON.stringify(raw['dossier_version'])}) — this loader reads version ${DOSSIER_VERSION} only`,
    );
  }

  const event = raw['event'];
  if (!isObj(event)) issues.add('event', 'is required and must be an object');
  else {
    checkKeys(event, ['title', 'date', 'type'], 'event', issues);
    reqString(event, 'title', 'event', issues);
    const date = reqString(event, 'date', 'event', issues);
    if (date !== null && !(FULL_DATE_RE.test(date) && isValidPartialDate(date))) {
      issues.add('event.date', `must be a real date as YYYY-MM-DD (got ${JSON.stringify(date)})`);
    }
    if (!(EVENT_TYPES as readonly unknown[]).includes(event['type'])) {
      issues.add('event.type', `must be one of ${EVENT_TYPES.join(', ')}`);
    }
  }

  const participants = raw['participants'];
  if (!Array.isArray(participants) || participants.length === 0) {
    issues.add('participants', 'is required and must be a non-empty array');
  } else {
    const rosterIds = new Set<string>();
    const factIds = new Set<string>();
    participants.forEach((p, i) => checkParticipant(p, `participants[${i}]`, issues, rosterIds, factIds));
    if (!participants.some((p) => isObj(p) && p['role'] === 'participant')) {
      issues.add('participants', 'at least one participant with role "participant" is required');
    }
  }

  if (raw['source_policy'] !== undefined) {
    const sp = raw['source_policy'];
    if (!isObj(sp)) issues.add('source_policy', 'must be an object');
    else {
      checkKeys(sp, ['allowed_domains', 'interested_domains'], 'source_policy', issues);
      for (const key of ['allowed_domains', 'interested_domains']) {
        const list = sp[key];
        if (list === undefined) continue;
        if (!Array.isArray(list) || !list.every((v) => typeof v === 'string' && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(v.trim()))) {
          issues.add(`source_policy.${key}`, 'must be an array of bare domain names such as "example.org" (no scheme, no path)');
        }
      }
    }
  }

  if (raw['draft'] !== undefined) {
    const d = raw['draft'];
    if (!isObj(d)) issues.add('draft', 'must be an object');
    else {
      checkKeys(d, ['generated_at', 'tool', 'live', 'model'], 'draft', issues);
      reqString(d, 'generated_at', 'draft', issues);
      reqString(d, 'tool', 'draft', issues);
      if (typeof d['live'] !== 'boolean') issues.add('draft.live', 'is required and must be true or false');
      optString(d, 'model', 'draft', issues);
    }
  }

  if (issues.list.length > 0) throw new DossierValidationError(issues.list, source);
  return raw as unknown as Dossier;
}
