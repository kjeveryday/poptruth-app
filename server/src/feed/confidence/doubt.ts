// ── Doubt that follows an utterance into the tracks ───────────────────────────
//
// The gate no longer discards an utterance for one doubtful name; it labels the doubtful
// span instead (`LowConfidenceSpan.kind`). This is the small, pure piece a consumer uses to
// act on that label: given the text of a claim drawn from an utterance, does the claim rest
// on a word the ASR was unsure of?
//
// Only `numeral` and `proper_noun` spans count, and a `proper_noun` span that is only a party or
// nationality word ("Democratic", "American") does not: the gate sets those aside (gate.ts, #nameKind)
// but a log recorded before it did, or a gate that mislabels one, must not make a track refuse a topic
// (2026-10-13: "Democratic US senate", a doubtful "Democratic" inside a detected run, was classed by
// the run). `expected_name` (a roster member or supplied keyterm the ASR hesitated over) is not
// doubt about WHO is meant, and an ordinary word (no `kind`) is not something a verdict turns on.
//
// Non-goals: this decides nothing. What a track does with a claim that rests on doubt —
// drop it, never air it as certain — is that track's policy (see the report that introduced
// this file); the feed only supplies the question.

import type { LowConfidenceSpan } from '../../core/envelope.ts';
import { isCommonCapitalized } from './proper-nouns.ts';

export interface DoubtfulUtterance {
  text: string;
  low_confidence_spans: readonly LowConfidenceSpan[];
}

function words(s: string): string[] {
  return s.toLowerCase().match(/[a-z]+|\d+(?:[.,]\d+)*/g) ?? [];
}

/** The doubtful spans of an utterance that a claim could rest on: numerals and unexpected names. */
export function doubtfulSpans(u: DoubtfulUtterance): LowConfidenceSpan[] {
  return u.low_confidence_spans.filter(
    (s) =>
      (s.kind === 'numeral' || (s.kind === 'proper_noun' && !isCommonCapitalized(u.text.slice(s.start, s.end)))),
  );
}

/**
 * The first doubtful span whose words all appear in the claim, or null. Whole words only,
 * case-insensitive: a claim that says "Zelensky" rests on a doubtful "Zelensky"; a claim that
 * merely contains the letters inside another word does not.
 */
export function claimRestsOnDoubt(claim: string, u: DoubtfulUtterance): LowConfidenceSpan | null {
  const claimWords = new Set(words(claim));
  for (const span of doubtfulSpans(u)) {
    const spanWords = words(u.text.slice(span.start, span.end));
    if (spanWords.length > 0 && spanWords.every((w) => claimWords.has(w))) return span;
  }
  return null;
}
