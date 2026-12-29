// ── Naming people in a claim, the same way every time ─────────────────────────
//
// The claim text is what dedup compares, what the log records and what a card shows.
// Measured on a real run: one assertion came out as "Al-Noor rebuilt Harbor City's health
// department…", "The speaker rebuilt Harbor City's health department…" and "Doctor Tariq
// Al-Noor rebuilt Harbor City's health department…". Dedup is word overlap, so each variant
// is a slightly different bag of words, and the log reads as three claims.
//
// The prompt tells the model to name the speaker exactly as the transcript label does
// (fast-pass.ts). This file is the mechanical half, for when it does not:
//
//   1. a generic reference to the speaker — "the speaker", "this candidate" — becomes the
//      label of the speaker the claim was attributed to (never guessed: only when the
//      claim traced to a real roster voice);
//   2. any form of a rostered person's name — their full name, with or without a title —
//      becomes their roster `name`, which is what the label is.
//
// Non-goals: no pronoun resolution ("he", "she" are left alone: rewriting them needs
// grammar this file does not have), no names that are not on the roster, no change to a
// claim that already uses the roster name.

import type { RosterEntry } from '../core/envelope.ts';

const TITLES = 'Dr|Doctor|Mr|Mrs|Ms|Mx|Prof|Professor|Senator|Sen|Governor|Gov|Congresswoman|Congressman|Representative|Rep|Mayor|President';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Labels the binder gives voices that are not a person: they are not names to substitute. */
function isRealName(label: string): boolean {
  return label.trim() !== '' && !/^(unknown|moderator)$/i.test(label.trim());
}

const GENERIC_SUBJECT = /\b(?:the|this|that)\s+(?:current\s+)?(?:speaker|candidate|person|individual)\b/gi;

/**
 * Replaces generic references to the speaker with `label`. A label that is "Unknown" or
 * "Moderator" is left out: a claim from an unbound voice stays generic rather than being
 * credited to a role as if it were a person's name.
 */
export function nameGenericSpeaker(claim: string, label: string | null): string {
  if (label === null || !isRealName(label)) return claim;
  return claim.replace(GENERIC_SUBJECT, label);
}

/**
 * Rewrites every form of each rostered person's name to their roster `name`. Longest
 * form first, so "Doctor Tariq Al-Noor" is one replacement and not "Doctor Tariq" plus
 * a name. A title is absorbed with the name it precedes.
 */
export function canonicalizeRosterNames(claim: string, roster: readonly RosterEntry[]): string {
  let out = claim;
  for (const entry of roster) {
    // A role placeholder ("Moderator") is a word the claim may use in its ordinary sense.
    if (!isRealName(entry.name)) continue;
    const forms = [entry.full_name, entry.name].filter((f): f is string => f !== undefined && f.trim() !== '');
    if (forms.length === 0) continue;
    // Alternatives longest first so a full name wins over the surname it contains.
    const alternation = [...new Set(forms)].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
    const pattern = new RegExp(`(?<![\\w-])(?:(?:${TITLES})\\.?\\s+)?(?:${alternation})(?![\\w-])`, 'gi');
    out = out.replace(pattern, entry.name);
  }
  return out;
}

/** Both fixes, in the order that matters: the label is already canonical, so name first. */
export function normalizeClaimNaming(claim: string, speakerLabel: string | null, roster: readonly RosterEntry[]): string {
  return canonicalizeRosterNames(nameGenericSpeaker(claim, speakerLabel), roster);
}
