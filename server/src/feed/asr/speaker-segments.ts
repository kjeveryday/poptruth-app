// ── Speaker segmentation ──────────────────────────────────────────────────────
//
// A Deepgram final result is a time-slice, not a speaker turn: one message can carry
// words from two speakers when the speakers change inside it. The provider used to
// give the whole result the speaker of its FIRST word, which attributes a rebuttal
// to whoever it interrupted — and every downstream claim to the wrong candidate.
//
// Two pure rules, kept apart from the socket code so they can be tested on word lists:
//
//   1. Majority: a stretch of words that is one speaker's turn takes the speaker who
//      said most of its words. A single mislabelled word does not flip it.
//
//   2. Split only when it is CLEAN. Diarization flickers: a lone word briefly tagged
//      as the other speaker is far more often a labelling blip than an interjection.
//      Runs shorter than MIN_RUN_WORDS are folded into their neighbour first; only if
//      two or more substantial runs remain is the result split into separate
//      utterances. Splitting on every flicker would shred sentences into fragments
//      the verdict track cannot use; never splitting would attribute a whole rebuttal
//      to the wrong person.
//
// Non-goal: this does not decide who a speaker IS. It never touches roster binding.

import type { AsrWord } from '../types.ts';

/** A run must be at least this many words to stand as its own utterance. Initial value. */
export const MIN_RUN_WORDS = 3;

/**
 * Speaker with the most words; ties broken by total spoken duration, then by who
 * spoke first. Empty input yields 0 (callers never pass it; the provider has its own
 * no-timings path).
 */
export function majoritySpeaker(words: readonly AsrWord[]): number {
  const tally = new Map<number, { count: number; duration: number; first: number }>();
  words.forEach((w, i) => {
    const t = tally.get(w.diarization_id) ?? { count: 0, duration: 0, first: i };
    t.count++;
    t.duration += Math.max(0, w.end - w.start);
    tally.set(w.diarization_id, t);
  });
  let best: number | null = null;
  let bestT: { count: number; duration: number; first: number } | null = null;
  for (const [id, t] of tally) {
    if (
      bestT === null ||
      t.count > bestT.count ||
      (t.count === bestT.count && t.duration > bestT.duration) ||
      (t.count === bestT.count && t.duration === bestT.duration && t.first < bestT.first)
    ) {
      best = id;
      bestT = t;
    }
  }
  return best ?? 0;
}

interface Run {
  speaker: number;
  words: AsrWord[];
}

function toRuns(words: readonly AsrWord[]): Run[] {
  const runs: Run[] = [];
  for (const w of words) {
    const last = runs[runs.length - 1];
    if (last && last.speaker === w.diarization_id) last.words.push(w);
    else runs.push({ speaker: w.diarization_id, words: [w] });
  }
  return runs;
}

/** Folds the shortest sub-minimum run into a neighbour until none is left (or one run remains). */
function absorbFlicker(runs: Run[], minWords: number): Run[] {
  const out = runs.map((r) => ({ speaker: r.speaker, words: [...r.words] }));
  for (;;) {
    if (out.length <= 1) return out;
    let shortest = -1;
    for (let i = 0; i < out.length; i++) {
      if (out[i]!.words.length < minWords && (shortest === -1 || out[i]!.words.length < out[shortest]!.words.length)) {
        shortest = i;
      }
    }
    if (shortest === -1) return out;

    const prev = out[shortest - 1];
    const next = out[shortest + 1];
    const run = out[shortest]!;
    if (prev && next && prev.speaker === next.speaker) {
      // A-b-A: the blip sits inside one speaker's turn. Collapse all three.
      prev.words.push(...run.words, ...next.words);
      out.splice(shortest, 2);
    } else if (prev && (!next || prev.words.length >= next.words.length)) {
      prev.words.push(...run.words);
      out.splice(shortest, 1);
    } else if (next) {
      next.words.unshift(...run.words);
      out.splice(shortest, 1);
    }
  }
}

export interface SpeakerSegment {
  diarization_id: number;
  words: AsrWord[];
}

/**
 * Splits `words` into one segment per clean speaker turn, each assigned its majority
 * speaker. A single-speaker result (the overwhelmingly common case) returns one
 * segment holding every word.
 */
export function segmentBySpeaker(words: readonly AsrWord[], minRunWords = MIN_RUN_WORDS): SpeakerSegment[] {
  if (words.length === 0) return [];
  const runs = absorbFlicker(toRuns(words), minRunWords);
  const segments: SpeakerSegment[] = [];
  for (const r of runs) {
    const speaker = majoritySpeaker(r.words);
    const last = segments[segments.length - 1];
    // Folding can leave two neighbours whose majority is the same person: one turn.
    if (last && last.diarization_id === speaker) last.words.push(...r.words);
    else segments.push({ diarization_id: speaker, words: [...r.words] });
  }
  return segments;
}
