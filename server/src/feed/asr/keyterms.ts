// ── ASR vocabulary ────────────────────────────────────────────────────────────
//
// The names a session is about, handed to the ASR up front so it spells them the way the
// roster does. Deepgram Nova-3 takes these as repeated `keyterm` query parameters
// ("keyterm prompting"); older models used `keywords`, which Nova-3 does not accept. The
// provider (deepgram.ts) states which it sends and why.
//
// Limits (Deepgram's documented keyterm limits as best known; see KEYTERM_* below): the
// API caps the number of keyterms and their total size, and a request over the cap is
// rejected outright — which would end a live session before it began. So the list is
// trimmed here, deterministically and in priority order, rather than left to the API.
//
// Non-goals: no pronunciation hints, no boosting weights (Nova-3 keyterms have none), and
// no attempt to anticipate how the ASR will mis-spell a name — that is names.ts's job, on
// the way back.

import type { RosterEntry } from '../../core/envelope.ts';

/** Deepgram documents up to 100 keyterms per request. */
export const KEYTERM_MAX_COUNT = 100;
/**
 * Deepgram documents a 500-token budget across all keyterms. Tokens are not counted
 * client-side; characters stand in at a deliberately cautious ~4 chars/token minus
 * headroom, so a long dossier cannot push the request over.
 */
export const KEYTERM_MAX_TOTAL_CHARS = 1_200;
/** A single term longer than this is a sentence, not a vocabulary item. */
export const KEYTERM_MAX_TERM_CHARS = 60;

/** The slice of a dossier participant the vocabulary reads. Structural, so this file imports nothing from prep/. */
export interface KeytermPerson {
  name: string;
  full_name?: string;
  office_held?: string;
  office_sought?: string;
}

export interface KeytermSources {
  roster: readonly RosterEntry[];
  /** `--keyterms`, in the operator's order. */
  extra?: readonly string[];
  /** A loaded dossier's participants: names, and the offices they hold or seek. */
  people?: readonly KeytermPerson[];
}

/** A roster name that is a role, not something anyone says. */
const GENERIC = new Set(['moderator', 'host', 'unknown', 'speaker', 'anchor', 'panelist']);

function clean(term: string): string {
  return term.replace(/\s+/g, ' ').trim();
}

/**
 * Priority order, highest first, so a cut drops the least valuable terms:
 *   1. full names, then short names, of roster members (what the audience must see right)
 *   2. the operator's `--keyterms`
 *   3. the dossier's names, then offices
 * Case-insensitive duplicates are dropped, first spelling wins.
 */
export function buildKeyterms(src: KeytermSources): string[] {
  const candidates: string[] = [];
  for (const r of src.roster) if (r.full_name) candidates.push(r.full_name);
  for (const r of src.roster) candidates.push(r.name);
  for (const t of src.extra ?? []) candidates.push(t);
  for (const p of src.people ?? []) {
    if (p.full_name) candidates.push(p.full_name);
    candidates.push(p.name);
  }
  for (const p of src.people ?? []) {
    if (p.office_held) candidates.push(p.office_held);
    if (p.office_sought) candidates.push(p.office_sought);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  let chars = 0;
  for (const raw of candidates) {
    const term = clean(raw);
    if (term === '' || term.length > KEYTERM_MAX_TERM_CHARS) continue;
    const key = term.toLowerCase();
    if (seen.has(key) || GENERIC.has(key)) continue;
    if (out.length >= KEYTERM_MAX_COUNT || chars + term.length > KEYTERM_MAX_TOTAL_CHARS) continue;
    seen.add(key);
    out.push(term);
    chars += term.length;
  }
  return out;
}

/** `--keyterms "Harbor County, Clean Water Act"`: comma-separated, trimmed, blanks dropped. */
export function parseKeytermsFlag(spec: string): string[] {
  return spec.split(',').map(clean).filter((t) => t !== '');
}
