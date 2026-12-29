// ── Dossier loader and lookup ─────────────────────────────────────────────────
//
// Loads a dossier, applies the source blocklist and the vetting rule, and answers the
// two questions the rest of the server asks of it:
//
//   rosterFromDossier()  — the RosterEntry[] main.ts otherwise hard-codes.
//   factsFor(id, topic)  — vetted candidate facts about one participant, ranked by topic
//                          overlap, shaped so the context track can treat them as
//                          pre-vetted candidates AHEAD of live retrieval.
//
// Two rules fail closed and are not options:
//   - A blocked source is removed. A fact left with no source is removed (non-negotiable
//     4: no unsourced facts). Every removal is a warning, never silent.
//   - A blocklist is required. A dossier loaded without one would air whatever it holds.
//
// What the loader does NOT do: fetch any URL. It cannot check that a quote really is in
// its page; that is the owner's job when vetting, and docs/PREP.md says so.
//
// Non-goals: no synonym or semantic topic matching (lexical tag overlap only), no
// persistence, no reload while running.

import { readFileSync } from 'node:fs';
import type { RosterEntry, SourceRef } from '../core/envelope.ts';
import type { SourceBlocklist } from '../verdict/types.ts';
import { DossierValidationError, validateDossier } from './validate.ts';
import type { Dossier, DossierFact, DossierKnownClaim, DossierParticipant, DossierSource } from './types.ts';

// ── Loading ───────────────────────────────────────────────────────────────────

/**
 * What to do with facts whose `vetted` is false:
 *   refuse  — (default) throw, naming them. A fresh draft cannot reach air by accident.
 *   drop    — load without them, with a warning. For a half-reviewed dossier.
 *   include — load them as if vetted, with a warning. Rehearsal only.
 */
export type UnvettedPolicy = 'refuse' | 'drop' | 'include';

export interface LoadDossierOptions {
  /** Required — a dossier is never loaded with no source policy. */
  blocklist: SourceBlocklist;
  unvetted?: UnvettedPolicy;
}

export class UnvettedFactsError extends Error {
  readonly fact_ids: readonly string[];
  constructor(ids: readonly string[], source?: string) {
    super(
      `[dossier] ${source ? `"${source}" ` : ''}contains ${ids.length} unvetted fact${ids.length === 1 ? '' : 's'} ` +
        `(${ids.slice(0, 10).join(', ')}${ids.length > 10 ? ', …' : ''}). A draft is not air-ready: check each fact ` +
        `against its source and set "vetted": true, or load with unvetted: 'drop' to skip them. See docs/PREP.md.`,
    );
    this.name = 'UnvettedFactsError';
    this.fact_ids = ids;
  }
}

export function loadDossier(filePath: string, opts: LoadDossierOptions): PreppedDossier {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`[dossier] could not read "${filePath}": ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new DossierValidationError([`(root): not valid JSON — ${(err as Error).message}`], filePath);
  }
  return parseDossier(raw, opts, filePath);
}

export function parseDossier(raw: unknown, opts: LoadDossierOptions, source?: string): PreppedDossier {
  const dossier = validateDossier(raw, source);
  const policy = opts.unvetted ?? 'refuse';
  const warnings: string[] = [];

  const unvetted = dossier.participants.flatMap((p) => (p.facts ?? []).filter((f) => !f.vetted).map((f) => f.id));
  if (unvetted.length > 0) {
    if (policy === 'refuse') throw new UnvettedFactsError(unvetted, source);
    warnings.push(
      policy === 'drop'
        ? `${unvetted.length} unvetted fact(s) skipped: ${unvetted.join(', ')}`
        : `${unvetted.length} UNVETTED fact(s) INCLUDED because unvetted: 'include' was set: ${unvetted.join(', ')}`,
    );
  }

  const first = dossier.participants[0];
  if (first !== undefined && first.role !== 'moderator' && dossier.participants.some((p) => p.role === 'moderator')) {
    warnings.push(
      'the first roster entry is not the moderator; speakers bind to the roster in order, so a debate that opens ' +
        'with the moderator will bind that voice to a candidate',
    );
  }

  const participants = dossier.participants.map((p) => cleanParticipant(p, opts.blocklist, policy, dossier.event.date, warnings));
  return new PreppedDossier({ ...dossier, participants }, warnings, opts.blocklist.version);
}

function cleanParticipant(
  p: DossierParticipant,
  blocklist: SourceBlocklist,
  policy: UnvettedPolicy,
  eventDate: string,
  warnings: string[],
): DossierParticipant {
  const facts: DossierFact[] = [];
  for (const fact of p.facts ?? []) {
    if (!fact.vetted && policy === 'drop') continue;

    const sources: DossierSource[] = [];
    for (const s of fact.sources) {
      const category = blocklist.categoryOf(s.url);
      if (category !== null) {
        warnings.push(`fact ${fact.id}: source ${s.url} removed (blocklist ${blocklist.version}: ${category})`);
        continue;
      }
      if (s.published > eventDate.slice(0, s.published.length)) {
        warnings.push(`fact ${fact.id}: source ${s.url} is dated ${s.published}, after the event (${eventDate})`);
      }
      sources.push(s);
    }
    if (sources.length === 0) {
      warnings.push(`fact ${fact.id} removed: every source is blocked, and a fact with no source cannot air`);
      continue;
    }
    if (fact.date > eventDate.slice(0, fact.date.length)) {
      warnings.push(`fact ${fact.id}: refers to ${fact.date}, after the event (${eventDate})`);
    }
    facts.push({ ...fact, sources });
  }

  const known_claims: DossierKnownClaim[] = [];
  for (const claim of p.known_claims ?? []) {
    let next: DossierKnownClaim = claim;
    if (claim.source_url !== undefined && blocklist.blocks(claim.source_url)) {
      const { source_url: _dropped, ...rest } = claim;
      warnings.push(`known claim "${claim.claim.slice(0, 40)}…": source_url ${claim.source_url} removed (blocklisted)`);
      next = rest;
    }
    if (next.fact_checks !== undefined) {
      const kept = next.fact_checks.filter((fc) => {
        const blocked = blocklist.blocks(fc.url);
        if (blocked) warnings.push(`known claim "${claim.claim.slice(0, 40)}…": fact-check ${fc.url} removed (blocklisted)`);
        return !blocked;
      });
      next = { ...next, fact_checks: kept };
    }
    known_claims.push(next);
  }

  return { ...p, facts, known_claims };
}

// ── Roster ────────────────────────────────────────────────────────────────────

/**
 * The RosterEntry[] main.ts passes to the session. Same order as the dossier, because
 * speaker binding is by roster order and nothing else. `bound_diarization_id` starts
 * null; the binder fills it.
 */
export function rosterFromDossier(dossier: Dossier): RosterEntry[] {
  return dossier.participants.map((p) => ({
    id: p.roster_id,
    name: p.name,
    ...(p.full_name !== undefined ? { full_name: p.full_name } : {}),
    role: p.role,
    bound_diarization_id: null,
  }));
}

// ── Topic matching ────────────────────────────────────────────────────────────

const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'about', 'from', 'that', 'this', 'are', 'was', 'its', 'our', 'their', 'over', 'into']);

function foldPlural(w: string): string {
  if (w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (/(?:x|ch|sh|z|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** Lowercase words of 3+ letters, light plural folding ("jobs" → "job", "policies" → "policy"). */
export function topicTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length < 3 || STOPWORDS.has(w)) continue;
    out.add(foldPlural(w));
  }
  return out;
}

/**
 * 1 for a tag fully present in the topic, 0.5 for at least half of a multi-word tag
 * ("health-care-costs" against "health costs"), else 0. A tag also matches when its
 * words run together in the topic: "health-care" ↔ "healthcare".
 */
function tagScore(tag: string, topic: ReadonlySet<string>): number {
  const parts = [...topicTokens(tag.replace(/-/g, ' '))];
  if (parts.length === 0) return 0;
  const present = parts.filter((p) => topic.has(p)).length;
  if (present === parts.length) return 1;
  if (topic.has([...topicTokens(tag.replace(/-/g, ''))][0] ?? '\u0000')) return 1;
  if (parts.length > 1 && present / parts.length >= 0.5) return 0.5;
  return 0;
}

/** Partial dates padded so "2021" sorts before "2021-06". */
function dateSortKey(date: string): string {
  const [y = '0000', m = '00', d = '00'] = date.split('-');
  return `${y}-${m}-${d}`;
}

// ── Candidate shape ───────────────────────────────────────────────────────────

/**
 * Structurally a context-track CandidateFact (headline, detail, source) plus what makes
 * it pre-vetted. A context-track consumer that only knows CandidateFact can use it
 * unchanged; one that knows `prevetted` can skip checks that exist to vet live results.
 */
export interface PrevettedCandidate {
  headline: string;
  detail: string;
  source: SourceRef;
  prevetted: true;
  fact_id: string;
  subject_roster_id: string;
  /** Verbatim passage from `source` that supports the fact. */
  quote: string;
  /** The date the fact refers to. */
  date: string;
  topics: string[];
  matched_topics: string[];
  score: number;
  /** Any further vetted sources for the same fact. */
  extra_sources: SourceRef[];
}

function toSourceRef(s: DossierSource): SourceRef {
  return {
    url: s.url,
    publisher: s.publisher,
    published: s.published,
    ...(s.title !== undefined ? { title: s.title } : {}),
    ...(s.bias_rating !== undefined ? { bias_rating: s.bias_rating } : {}),
  };
}

export const DEFAULT_FACTS_LIMIT = 5;

// ── PreppedDossier ────────────────────────────────────────────────────────────

export class PreppedDossier {
  /** After the blocklist and vetting rules were applied. */
  readonly dossier: Dossier;
  /** Everything the loader removed or flagged. Print these at startup. */
  readonly warnings: readonly string[];
  /** Blocklist version in force when the dossier was loaded; worth recording with the session. */
  readonly blocklist_version: string;

  constructor(dossier: Dossier, warnings: readonly string[], blocklistVersion: string) {
    this.dossier = dossier;
    this.warnings = warnings;
    this.blocklist_version = blocklistVersion;
  }

  roster(): RosterEntry[] {
    return rosterFromDossier(this.dossier);
  }

  participant(rosterId: string): DossierParticipant | undefined {
    return this.dossier.participants.find((p) => p.roster_id === rosterId);
  }

  knownClaimsFor(rosterId: string): DossierKnownClaim[] {
    return [...(this.participant(rosterId)?.known_claims ?? [])];
  }

  /**
   * Vetted facts about one participant that bear on `topic`, best first. Ranked by topic
   * -tag overlap (see tagScore), ties broken by the more recent fact, then id. A fact
   * with no overlapping tag is not returned: silence is better than an off-topic bubble.
   * Unknown roster ids return [] — the dossier knows only its own participants.
   */
  factsFor(rosterId: string, topic: string, limit: number = DEFAULT_FACTS_LIMIT): PrevettedCandidate[] {
    const p = this.participant(rosterId);
    if (p === undefined) return [];
    const topicWords = topicTokens(topic);
    if (topicWords.size === 0) return [];

    const ranked: Array<{ fact: DossierFact; score: number; matched: string[] }> = [];
    for (const fact of p.facts ?? []) {
      let score = 0;
      const matched: string[] = [];
      for (const tag of fact.topics) {
        const s = tagScore(tag, topicWords);
        if (s > 0) {
          score += s;
          matched.push(tag);
        }
      }
      if (score > 0) ranked.push({ fact, score, matched });
    }

    ranked.sort(
      (a, b) =>
        b.score - a.score ||
        dateSortKey(b.fact.date).localeCompare(dateSortKey(a.fact.date)) ||
        a.fact.id.localeCompare(b.fact.id),
    );

    return ranked.slice(0, limit).map(({ fact, score, matched }) => {
      const [primary, ...rest] = fact.sources;
      return {
        headline: fact.headline,
        detail: fact.detail,
        source: toSourceRef(primary as DossierSource),
        prevetted: true as const,
        fact_id: fact.id,
        subject_roster_id: rosterId,
        quote: (primary as DossierSource).quote,
        date: fact.date,
        topics: fact.topics,
        matched_topics: matched,
        score,
        extra_sources: rest.map(toSourceRef),
      };
    });
  }
}
