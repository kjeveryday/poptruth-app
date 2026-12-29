// ── Claim attribution — who said this claim ───────────────────────────────────
//
// ONE rule, used by the fast pass when it emits a claim and by the session
// record's views when they tally it, so a card and the scoreboard cannot name
// different people for the same claim.
//
// The rule: a claim's speaker is the speaker of the utterance(s) it was drawn
// from (`source_utterance_ids`). Not the speaker holding the floor elsewhere in
// the window — the extension's "dominant speaker of the last four lines" is
// correct for pronoun context and wrong for blame: a claim lifted from a line
// the opponent spoke would be credited to whoever happened to talk most.
//
// Never guessed. When the sources cannot be traced, or the evidence is a tie,
// the answer is `null` (unattributed), which the scoreboard shows as unattributed
// and the pre-air hold treats as "no named person".
//
// Non-goals: no model calls, no roster knowledge (roles are the caller's
// business — views.ts drops moderators from the tally, this file only names
// whoever spoke), no reassignment replay (the views feed it already-corrected
// roster ids).

import type { WindowedUtterance } from './types.ts';

/**
 * True for the label the speaker binder gives a moderator ("Moderator"). A label
 * heuristic only: a moderator listed under a personal name is not recognised by it, which
 * is why isModeratorSpeaker() below prefers the roster's roles.
 */
export function isModeratorLabel(label: string): boolean {
  return /^moderator$/i.test(label.trim());
}

/**
 * Is this speaker a moderator? The roster decides when the roster is known:
 *   - `moderatorIds` given and the voice is bound to a roster entry → is that entry a
 *     moderator (by role, whatever the entry is called);
 *   - the voice is off-roster (`rosterId` null), or no roster was given → the label
 *     heuristic, the only signal left.
 */
export function isModeratorSpeaker(
  rosterId: string | null,
  label: string,
  moderatorIds: ReadonlySet<string> | readonly string[] | undefined,
): boolean {
  if (moderatorIds !== undefined && rosterId !== null) {
    return moderatorIds instanceof Set ? moderatorIds.has(rosterId) : (moderatorIds as readonly string[]).includes(rosterId);
  }
  return isModeratorLabel(label);
}

// ── The rule ──────────────────────────────────────────────────────────────────

/**
 * Who said a claim, given the roster id of each source utterance (`null` = a
 * voice not bound to the roster) in any order.
 *
 * Votes are one per source utterance. The winner must hold STRICTLY more votes
 * than every other bucket, where "unbound" is a bucket of its own:
 *
 *   [A]          → A        [A, A, B]    → A
 *   [A, B]       → null     (two speakers, no basis to choose)
 *   [A, null]    → null     (an unidentified voice is as likely as A)
 *   [A, A, null] → A        []           → null
 *
 * Two speakers can legitimately appear in one claim's sources (a claim and the
 * line that quotes it back). The fast pass is told to list only the lines where
 * the claim's own words were spoken, so this is the exception — and when it
 * happens and the lines are balanced, saying nobody is better than saying the
 * wrong person.
 */
export function claimSpeaker(sourceRosterIds: readonly (string | null)[]): string | null {
  const votes = new Map<string | null, number>();
  for (const id of sourceRosterIds) votes.set(id, (votes.get(id) ?? 0) + 1);

  let winner: string | null = null;
  let best = 0;
  let tied = false;
  for (const [id, n] of votes) {
    if (n > best) {
      best = n;
      winner = id;
      tied = false;
    } else if (n === best) {
      tied = true;
    }
  }
  return tied ? null : winner;
}

// ── Validating the model's source indices ─────────────────────────────────────

/**
 * Zero-based indices into the numbered transcript lines the model was shown.
 * Returns the deduplicated, ascending list — or `null` when ANY entry is not a
 * valid index into `length` lines, or the list is empty/absent. One bad index
 * means the model's numbering is not to be trusted, so the whole list is
 * rejected rather than salvaged (the caller falls back to text matching).
 */
export function validateSourceIndices(raw: unknown, length: number): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seen = new Set<number>();
  for (const i of raw) {
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= length) return null;
    seen.add(i);
  }
  return [...seen].sort((a, b) => a - b);
}

// ── Recovering sources by matching the claim's words ──────────────────────────

/** Share of an utterance's content words that must appear in the claim — or of
 *  the claim's that appear in the utterance — before the line counts as a source. */
export const RECOVERY_MIN_SCORE = 0.6;
/** And at least this many content words in common, so one shared noun never counts. */
export const RECOVERY_MIN_SHARED = 2;
/** Of the lines that qualify, keep only those scoring within this of the best:
 *  a rebuttal that repeats the figure must not outvote the line that asserted it. */
export const RECOVERY_BEST_MARGIN = 0.15;

const STOPWORDS: ReadonlySet<string> = new Set(
  (
    'a an the and or but if so as at by for from in into of on to with is are was were be been being am ' +
    'do does did has have had it its this that these those there their they them he she his her you your ' +
    'we our us i me my not no yes than then too very can could would should will just about over also ' +
    'who whom which what when where while how any all some more most such own said says say claim claims'
  ).split(' '),
);

function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  const cleaned = text.toLowerCase().replace(/['’]/g, '');
  for (const m of cleaned.matchAll(/[a-z0-9]+(?:[.,][0-9]+)*/g)) {
    let word = m[0];
    if (STOPWORDS.has(word)) continue;
    // Crude plural fold so "jobs"/"job" and "created"/"creates"-style rewrites meet.
    if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !/\d/.test(word)) word = word.slice(0, -1);
    if (word.length < 2 && !/\d/.test(word)) continue;
    out.add(word);
  }
  return out;
}

/**
 * When the model's indices are missing or invalid: find the lines the claim's
 * words came from. A line qualifies on overlap with the claim in either
 * direction (a padded claim still covers a short line; a long line still
 * contains a short claim), then only the best-scoring lines are kept.
 * Returns ascending indices, `[]` when nothing matches well enough — which the
 * caller turns into an unattributed claim.
 */
export function recoverSourceIndices(claim: string, utterances: readonly WindowedUtterance[]): number[] {
  const claimWords = contentWords(claim);
  if (claimWords.size === 0) return [];

  const scored: { index: number; score: number }[] = [];
  utterances.forEach((u, index) => {
    const lineWords = contentWords(u.text);
    if (lineWords.size === 0) return;
    let shared = 0;
    for (const w of lineWords) if (claimWords.has(w)) shared++;
    if (shared < RECOVERY_MIN_SHARED) return;
    const score = Math.max(shared / lineWords.size, shared / claimWords.size);
    if (score >= RECOVERY_MIN_SCORE) scored.push({ index, score });
  });
  if (scored.length === 0) return [];

  const best = Math.max(...scored.map((s) => s.score));
  return scored
    .filter((s) => s.score >= best - RECOVERY_BEST_MARGIN)
    .map((s) => s.index)
    .sort((a, b) => a - b);
}

// ── Putting it together for the fast pass ─────────────────────────────────────

export type AttributionBasis = 'model_indices' | 'text_match' | 'none';

export interface ResolvedClaimSource {
  /** Source utterances, in window order. Empty when `basis` is 'none' or `context_only`. */
  utterances: WindowedUtterance[];
  /** `claimSpeaker` over those utterances' roster ids. */
  speaker_roster_id: string | null;
  basis: AttributionBasis;
  /**
   * Every line the claim traced to is earlier CONTEXT (index below `newFrom`): the claim
   * was lifted from a line a previous window already evaluated. The caller drops it —
   * it is a re-extraction, which is exactly what telling the model which lines are new
   * is meant to stop, and what dedup would otherwise have to absorb.
   */
  context_only: boolean;
}

/**
 * Model indices if valid; otherwise text matching; otherwise nothing. An
 * unattributed claim has NO sources — never the whole window, which would let
 * the views' vote re-attribute it to whoever spoke most.
 *
 * `newFrom` is the first NEW line of the window: sources are restricted to new lines
 * (a claim that cites both a context line and a new one keeps the new one; one that cites
 * only context lines is `context_only`). Omitted: every line is new.
 */
export function resolveClaimSource(
  claim: string,
  rawIndices: unknown,
  utterances: readonly WindowedUtterance[],
  newFrom = 0,
): ResolvedClaimSource {
  const fromModel = validateSourceIndices(rawIndices, utterances.length);
  const traced = fromModel ?? recoverSourceIndices(claim, utterances);
  const basis: AttributionBasis = fromModel ? 'model_indices' : traced.length > 0 ? 'text_match' : 'none';

  const indices = traced.filter((i) => i >= newFrom);
  const picked = indices
    .map((i) => utterances[i])
    .filter((u): u is WindowedUtterance => u !== undefined);
  return {
    utterances: picked,
    speaker_roster_id: claimSpeaker(picked.map((u) => u.speaker_roster_id)),
    basis,
    context_only: traced.length > 0 && indices.length === 0,
  };
}
