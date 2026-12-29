// ── Roster spec ───────────────────────────────────────────────────────────────
//
// `Moderator:moderator,Avery=Jordan Avery,Cho=Riley Cho` — `Name[:role][=Full name]`, comma
// separated, in the order people are expected to first speak. That order is only the first
// guess at who is who (feed/speakers/cues.ts corrects it, and a guess never airs).
//
// Non-goal: no lookup of who anyone is. A name is whatever was typed.

import type { RosterEntry } from '../core/envelope.ts';

/** Who is speaking when nobody said: a moderator, and voices that air with no name. */
export const DEFAULT_ROSTER_SPEC = 'Moderator:moderator';

/** `spk_` plus the name's letters and digits. Any script: a Cyrillic or Arabic name keeps its own. */
function idFor(name: string): string {
  return `spk_${name.toUpperCase().replace(/[^\p{L}\p{N}]+/gu, '')}`;
}

export function parseRosterSpec(spec: string): RosterEntry[] {
  const out: RosterEntry[] = [];
  for (const raw of spec.split(',')) {
    const [head = '', full = ''] = raw.trim().split('=');
    const [rawName = '', role = 'participant'] = head.trim().split(':');
    const name = rawName.trim();
    if (name === '') throw new Error(`--roster entry has an empty name: "${raw}"`);
    if (role !== 'participant' && role !== 'moderator') {
      throw new Error(`--roster role must be participant or moderator, got "${role}"`);
    }
    // Two people must never share an id: every claim either made would be credited to both.
    const base = idFor(name) === 'spk_' ? 'spk_PERSON' : idFor(name);
    let id = base;
    for (let n = 2; out.some((e) => e.id === id); n++) id = `${base}_${n}`;
    out.push({
      id,
      name,
      ...(full.trim() === '' ? {} : { full_name: full.trim() }),
      role,
      bound_diarization_id: null,
    });
  }
  return out;
}

const TITLES = /^(?:(?:mr|mrs|ms|mx|dr|doctor|prof|professor|sen|senator|rep|representative|gov|governor|mayor|congress(?:man|woman)|president|vice president|judge|sir|dame|lord|lady)\.?\s+)+/i;
const SUFFIXES = /[\s]+(?:jr|sr|ii|iii|iv|md|phd|esq)\.?$/i;

/**
 * The spec for names typed into a form: "Dr. Jordan Avery" is shown as "Avery" and matched on
 * "Jordan Avery". Two people with one surname are both shown by full name.
 */
export function rosterSpecFor(people: { participants: readonly string[]; moderator?: string }): string {
  const clean = (s: string): string => s.replace(/[,:=\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const parse = (typed: string): { short: string; full: string } => {
    const full = clean(typed).replace(TITLES, '').replace(SUFFIXES, '').trim() || clean(typed);
    return { short: full.split(' ').at(-1)!, full };
  };
  const seen = new Set<string>();
  const persons = people.participants
    .map(clean)
    .filter((n) => n !== '')
    .map(parse)
    .filter((p) => !seen.has(p.full.toLowerCase()) && seen.add(p.full.toLowerCase()));
  const shared = (short: string): boolean =>
    persons.filter((p) => p.short.toLowerCase() === short.toLowerCase()).length > 1;
  const entry = (p: { short: string; full: string }, role: string): string => {
    const name = shared(p.short) ? p.full : p.short;
    return `${name}${role}${p.full === name ? '' : `=${p.full}`}`;
  };
  const moderator = clean(people.moderator ?? '');
  return [
    moderator === '' ? DEFAULT_ROSTER_SPEC : entry(parse(moderator), ':moderator'),
    ...persons.map((p) => entry(p, '')),
  ].join(',');
}
