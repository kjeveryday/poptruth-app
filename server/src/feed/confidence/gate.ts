// ── Confidence gate ───────────────────────────────────────────────────────────
//
// Implements prds/live-event-feed.md §4.6, rules 21-25. Consumes an AsrUtterance
// (the seam is server/src/feed/types.ts) and decides which words are untrustworthy,
// whether the whole utterance should be marked `suppressed`, and why.
//
// What suppresses an utterance (rule 23 as changed after the first real debate; see
// TUNING.md for the measurement). Only the utterance AS A WHOLE being unreliable:
//   - its mean word confidence is below `utterance`, or
//   - at least `lowShare` of its words sit in low-confidence spans, or
//   - a numeral sits in a low span (a misheard figure is the worst error this system can
//     put on air, and a number cannot be checked "carefully").
// A low-confidence PROPER NOUN no longer suppresses. The first real run suppressed 8 of 76
// utterances, every one for that rule, at a mean confidence of 0.88-0.95 — including a
// checkable claim whose only doubtful word was "Democratic", and the moderator's
// introductions of both candidates. Suppression is invisible to every track, so the cost of
// that rule was the transcript, not a flag. The doubt is carried instead: each low span is
// labelled with what it is (`kind`: numeral / proper_noun / expected_name), so a consumer
// can refuse to treat a claim resting on a doubtful name as certain. A span that fuzzily
// matches a roster member or supplied keyterm is `expected_name`: the ASR struggling with a
// name it was told about, not a stranger.
//
// Non-goals:
//   - Does not drop anything. Rule 24: suppressed utterances are still emitted.
//     This module only ever produces advisory data on the payload.
//   - Does not choose the thresholds. 0.6 / 0.7 (INITIAL_GATE_THRESHOLDS in
//     types.ts) are initial values chosen without data — PRD acceptance
//     criterion 8 requires them to be tuned against a labelled fixture set
//     before first broadcast. See TUNING.md. Thresholds are always injectable
//     here; nothing in this file hardcodes 0.6 or 0.7.
//   - Does not detect claims or evaluate truth. That's every downstream track's
//     job, not the feed's (CLAUDE.md).
//
// ── The aligner, and why it's the hard part ─────────────────────────────────
//
// Rule 22 requires low_confidence_spans as CHARACTER OFFSETS into `text`, but
// the ASR gives us `words[]` — a list of spoken tokens with their own
// confidences. Naive whitespace-split alignment breaks the moment the ASR's
// smart formatter renders a word differently than it was spoken: "nine point
// one percent" (spoken, and possibly what `words[]` contains) can surface in
// `text` as "9.1 percent". There is no text-level fix for that case — "nine"
// literally does not appear as a substring of "9.1" under any normalization.
//
// `alignWords` below walks `words[]` and the tokenized `text` in lockstep with
// two pointers, matching each word to the next text token after normalizing
// case and punctuation. When a word doesn't match the token at the current
// position, it searches a bounded window ahead in BOTH streams for the
// nearest point where they resynchronize (smallest total skip). Everything
// between the last confirmed match and the resync point — words and text
// tokens alike — gets treated as a single unresolved unit: its span covers
// the ENTIRE unresynced run of text tokens (never a guessed sub-slice), and
// its confidence is the minimum confidence of all the unresynced words. That
// is the "widen conservatively" behavior the task calls for: we would rather
// flag a slightly larger span than assign a word's low confidence to
// whichever nearby token happens to look plausible. If no resync point exists
// before either stream runs out, the remaining text is widened to a single
// trailing unit for the same reason, and the failure is reported via
// `onAlignmentFallback` (default: a console.warn) so it's visible in logs —
// never silently mis-pointed. If ASR words have literally no corresponding
// text at all (e.g. filler words a formatter dropped), no span is emitted for
// them — inventing an offset into text that doesn't contain the word would be
// exactly the wrong-span failure mode this exists to avoid.

import type { AsrUtterance, AsrWord, ConfidenceGate, GateReason, GateResult, GateThresholds } from '../types.ts';
import { INITIAL_GATE_THRESHOLDS, INITIAL_LOW_SHARE, MIN_LOW_WORDS_FOR_SHARE } from '../types.ts';
import type { LowConfidenceKind, LowConfidenceSpan } from '../../core/envelope.ts';
import type { ExpectedTerms } from '../names.ts';
import { detectNumerals, type NumeralSpan } from './numerals.ts';
import { detectProperNouns, isCommonCapitalized, type ProperNounSpan } from './proper-nouns.ts';

// ── Text tokenizer ────────────────────────────────────────────────────────────
//
// Distinct from the word-list tokenizers in numerals.ts / proper-nouns.ts: this
// one captures anything alphanumeric with internal punctuation (decimals,
// thousands separators, contractions, hyphenated compounds) as a single token,
// because that's the unit an ASR word needs to line up against. Trailing
// sentence punctuation is naturally excluded since it isn't followed by another
// alphanumeric character.

interface TextToken {
  start: number;
  end: number;
  text: string;
}

const TEXT_TOKEN_RE = /[A-Za-z0-9]+(?:[.,'’-][A-Za-z0-9]+)*/g;

function tokenizeText(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  TEXT_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TEXT_TOKEN_RE.exec(text)) !== null) {
    tokens.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  return tokens;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// ── Alignment fallback reporting ─────────────────────────────────────────────

export interface AlignmentFallbackDetail {
  reason: 'widened' | 'dropped' | 'unresynced_tail';
  /** Index into the utterance's words[] where the fallback started. */
  wordIndex: number;
  /** How many consecutive ASR words this fallback covers. */
  wordCount: number;
  words: string[];
  /** The text region the fallback span was widened to, if any. */
  textRegion: string | null;
}

export type AlignmentFallbackHandler = (detail: AlignmentFallbackDetail) => void;

function defaultAlignmentFallbackHandler(detail: AlignmentFallbackDetail): void {
  console.warn(
    `[confidence-gate] alignment fallback (${detail.reason}) at word ${detail.wordIndex} ` +
      `covering [${detail.words.join(' ')}]` +
      (detail.textRegion !== null ? ` -> widened to "${detail.textRegion}"` : ' -> no text to point at, dropped'),
  );
}

// ── Aligner ───────────────────────────────────────────────────────────────────

/** One ASR word, or a merged run of them when individual alignment wasn't possible. */
interface AlignedUnit {
  start: number;
  end: number;
  /** Minimum confidence across the words this unit represents. */
  confidence: number;
}

const RESYNC_WINDOW = 8;

/** Find the smallest (dw, dt) skip that resynchronizes words[wIdx+dw] with tokens[tIdx+dt]. */
function findResync(
  words: readonly AsrWord[],
  wIdx: number,
  tokens: readonly TextToken[],
  tIdx: number,
): { dw: number; dt: number } | null {
  for (let sum = 1; sum <= RESYNC_WINDOW * 2; sum++) {
    for (let dw = 0; dw <= sum && dw <= RESYNC_WINDOW; dw++) {
      const dt = sum - dw;
      if (dt > RESYNC_WINDOW) continue;
      const w = words[wIdx + dw];
      const t = tokens[tIdx + dt];
      if (!w || !t) continue;
      if (normalize(w.word) === normalize(t.text)) {
        return { dw, dt };
      }
    }
  }
  return null;
}

function alignWords(
  text: string,
  words: readonly AsrWord[],
  onFallback: AlignmentFallbackHandler,
): AlignedUnit[] {
  const tokens = tokenizeText(text);
  const units: AlignedUnit[] = [];
  let wIdx = 0;
  let tIdx = 0;

  while (wIdx < words.length) {
    const word = words[wIdx]!;

    if (tIdx < tokens.length && normalize(word.word) === normalize(tokens[tIdx]!.text)) {
      units.push({ start: tokens[tIdx]!.start, end: tokens[tIdx]!.end, confidence: word.confidence });
      wIdx++;
      tIdx++;
      continue;
    }

    const resync = findResync(words, wIdx, tokens, tIdx);
    if (resync) {
      const { dw, dt } = resync;
      if (dw > 0 && dt > 0) {
        const first = tokens[tIdx]!;
        const last = tokens[tIdx + dt - 1]!;
        let minConf = Infinity;
        for (let k = 0; k < dw; k++) minConf = Math.min(minConf, words[wIdx + k]!.confidence);
        const region = text.slice(first.start, last.end);
        onFallback({
          reason: 'widened',
          wordIndex: wIdx,
          wordCount: dw,
          words: words.slice(wIdx, wIdx + dw).map((w) => w.word),
          textRegion: region,
        });
        units.push({ start: first.start, end: last.end, confidence: minConf });
      } else if (dw > 0 && dt === 0) {
        onFallback({
          reason: 'dropped',
          wordIndex: wIdx,
          wordCount: dw,
          words: words.slice(wIdx, wIdx + dw).map((w) => w.word),
          textRegion: null,
        });
      }
      // dw === 0 && dt > 0: pure stray text tokens with no corresponding word —
      // just skip past them, nothing to attach to any word.
      wIdx += dw;
      tIdx += dt;
      continue;
    }

    // No resync within the window before a stream runs out. Widen to whatever
    // text remains rather than guessing a per-word split, and stop.
    if (tIdx < tokens.length) {
      const first = tokens[tIdx]!;
      const last = tokens[tokens.length - 1]!;
      let minConf = Infinity;
      for (let k = wIdx; k < words.length; k++) minConf = Math.min(minConf, words[k]!.confidence);
      const region = text.slice(first.start, last.end);
      onFallback({
        reason: 'unresynced_tail',
        wordIndex: wIdx,
        wordCount: words.length - wIdx,
        words: words.slice(wIdx).map((w) => w.word),
        textRegion: region,
      });
      units.push({ start: first.start, end: last.end, confidence: minConf });
    } else {
      onFallback({
        reason: 'dropped',
        wordIndex: wIdx,
        wordCount: words.length - wIdx,
        words: words.slice(wIdx).map((w) => w.word),
        textRegion: null,
      });
    }
    break;
  }

  return units;
}

// ── Low-confidence span construction ─────────────────────────────────────────
//
// Rule 22: merge adjacent low-confidence words/units into a single span,
// carrying the minimum confidence of the merged run.

function buildLowConfidenceSpans(units: readonly AlignedUnit[], wordThreshold: number): LowConfidenceSpan[] {
  const spans: LowConfidenceSpan[] = [];
  let i = 0;
  while (i < units.length) {
    if (units[i]!.confidence < wordThreshold) {
      let j = i;
      let minConf = units[i]!.confidence;
      while (j + 1 < units.length && units[j + 1]!.confidence < wordThreshold) {
        j++;
        minConf = Math.min(minConf, units[j]!.confidence);
      }
      spans.push({ start: units[i]!.start, end: units[j]!.end, confidence: minConf });
      i = j + 1;
    } else {
      i++;
    }
  }
  return spans;
}

function spansOverlap(
  a: { start: number; end: number },
  b: { start: number; end: number },
): boolean {
  return a.start < b.end && b.start < a.end;
}

// ── Mean confidence ───────────────────────────────────────────────────────────
//
// Computed directly from words[] rather than trusting AsrUtterance.confidence,
// because:
//   1. It's the same data low_confidence_spans is built from, so the two are
//      guaranteed consistent — a provider aggregate computed with unknown
//      weighting (e.g. duration-weighted, or excluding certain word classes)
//      could disagree with what the span list implies, which would make
//      `mean_below_threshold` reasons unauditable.
//   2. It keeps the gate a pure function of AsrUtterance for the sweep harness
//      (below) and for tests — provider aggregation logic is opaque and cannot
//      be reproduced offline against a labelled fixture.
function computeMeanConfidence(utterance: AsrUtterance): number {
  if (utterance.words.length === 0) {
    // No word-level data to compute from — the only case we fall back to the
    // provider's own number, since there is nothing else to trust.
    return utterance.confidence;
  }
  let sum = 0;
  for (const w of utterance.words) sum += w.confidence;
  return sum / utterance.words.length;
}

// ── Gate ──────────────────────────────────────────────────────────────────────

export interface ConfidenceGateOptions {
  thresholds?: GateThresholds;
  onAlignmentFallback?: AlignmentFallbackHandler;
  /** Roster names and keyterms the ASR was told to expect. Without it every doubtful name is a stranger. */
  expected?: ExpectedTerms;
}

class ConfidenceGateImpl implements ConfidenceGate {
  readonly thresholds: GateThresholds;
  readonly #onFallback: AlignmentFallbackHandler;
  readonly #expected: ExpectedTerms | null;

  constructor(options?: ConfidenceGateOptions) {
    this.thresholds = options?.thresholds ?? INITIAL_GATE_THRESHOLDS;
    this.#onFallback = options?.onAlignmentFallback ?? defaultAlignmentFallbackHandler;
    this.#expected = options?.expected ?? null;
  }

  /**
   * What a doubtful span is when it touches a name. The proper-noun detector over-detects
   * on purpose, so two things are set aside here: party and nationality words ("Democratic"),
   * and names the ASR was told to expect. Everything else that touches a detected name is a
   * stranger a claim should not quietly rest on.
   */
  #nameKind(span: LowConfidenceSpan, properNouns: readonly ProperNounSpan[], text: string): LowConfidenceKind | undefined {
    let kind: LowConfidenceKind | undefined;
    for (const p of properNouns) {
      if (!spansOverlap(span, p)) continue;
      // Judge the part of the name the doubtful span actually covers, not the whole detected run.
      // The detector joins consecutive capitalised words ("Democratic US"), so a doubtful
      // "Democratic" used to be classed by the run it sat in and read as a stranger's name
      // (2026-10-13: the context track refused two topics over it).
      const covered = text.slice(Math.max(span.start, p.start), Math.min(span.end, p.end));
      if (isCommonCapitalized(covered)) continue;
      if (this.#expected?.matches(p.text)) {
        kind ??= 'expected_name';
      } else {
        return 'proper_noun';
      }
    }
    return kind;
  }

  evaluate(utterance: AsrUtterance): GateResult {
    const mean_confidence = computeMeanConfidence(utterance);
    const units = alignWords(utterance.text, utterance.words, this.#onFallback);
    const low_confidence_spans = buildLowConfidenceSpans(units, this.thresholds.word);

    const numerals: NumeralSpan[] = detectNumerals(utterance.text);
    const properNouns: ProperNounSpan[] = detectProperNouns(utterance.text);

    // Rule 25: log every reason that fired, not just the first.
    const reasons: GateReason[] = [];

    if (mean_confidence < this.thresholds.utterance) {
      reasons.push({
        kind: 'mean_below_threshold',
        mean: mean_confidence,
        threshold: this.thresholds.utterance,
      });
    }

    const shareLimit = this.thresholds.lowShare ?? INITIAL_LOW_SHARE;
    const textTokens = tokenizeText(utterance.text);
    const lowTokens = textTokens.filter((t) => low_confidence_spans.some((span) => spansOverlap(span, t))).length;
    if (textTokens.length > 0 && lowTokens >= MIN_LOW_WORDS_FOR_SHARE && lowTokens / textTokens.length >= shareLimit) {
      reasons.push({
        kind: 'low_share',
        low_words: lowTokens,
        total_words: textTokens.length,
        share: lowTokens / textTokens.length,
        threshold: shareLimit,
      });
    }

    const spans: LowConfidenceSpan[] = [];
    for (const span of low_confidence_spans) {
      let kind: LowConfidenceKind | undefined;
      for (const n of numerals) {
        if (spansOverlap(span, n)) {
          reasons.push({ kind: 'numeral_in_low_span', text: n.text, confidence: span.confidence });
          kind = 'numeral';
        }
      }
      kind ??= this.#nameKind(span, properNouns, utterance.text);
      spans.push(kind === undefined ? span : { ...span, kind });
    }

    return {
      low_confidence_spans: spans,
      suppressed: reasons.length > 0,
      reasons,
      mean_confidence,
    };
  }
}

/** Create a confidence gate. Thresholds default to INITIAL_GATE_THRESHOLDS (unvalidated — see TUNING.md). */
export function createConfidenceGate(options?: ConfidenceGateOptions): ConfidenceGate {
  return new ConfidenceGateImpl(options);
}

// ── Threshold sweep harness ───────────────────────────────────────────────────
//
// PRD acceptance criterion 8: false-suppression rate must be measured against a
// labelled fixture set and both thresholds tuned from that measurement before
// first broadcast. See TUNING.md for the full procedure. This harness is the
// mechanical half of that procedure — it does not pick thresholds for you, it
// reports the two error rates for every (word, utterance) threshold pair so a
// human can choose the tradeoff.

export interface LabeledGateFixture {
  id: string;
  utterance: AsrUtterance;
  /**
   * Ground truth from a human who has listened to the source audio: was this
   * utterance's transcription actually unreliable enough that suppressing it
   * was correct? Requires a fixture set where the true words are known — see
   * TUNING.md §3.
   */
  shouldSuppress: boolean;
}

export interface ThresholdSweepResult {
  thresholds: GateThresholds;
  total: number;
  /** Gate suppressed, but ground truth says it shouldn't have. */
  falseSuppressions: number;
  /** Gate did not suppress, but ground truth says it should have. */
  missedSuppressions: number;
  falseSuppressionRate: number;
  missedSuppressionRate: number;
}

/**
 * Evaluate every (word, utterance) threshold pair in the cartesian product of
 * `wordThresholds` x `utteranceThresholds` against `fixtures`, and report the
 * false-suppression and missed-suppression rate for each pair.
 */
export function sweepGateThresholds(
  fixtures: readonly LabeledGateFixture[],
  wordThresholds: readonly number[],
  utteranceThresholds: readonly number[],
  lowShares: readonly number[] = [INITIAL_LOW_SHARE],
  expected?: ExpectedTerms,
): ThresholdSweepResult[] {
  const results: ThresholdSweepResult[] = [];
  const total = fixtures.length;

  for (const word of wordThresholds) {
    for (const utteranceThreshold of utteranceThresholds) {
      for (const lowShare of lowShares) {
        const gate = createConfidenceGate({
          thresholds: { word, utterance: utteranceThreshold, lowShare },
          ...(expected ? { expected } : {}),
          onAlignmentFallback: () => {
            // Silent during a sweep — fallback logging would drown the sweep
            // output across a large fixture set x threshold grid. Individual
            // gate.evaluate() calls outside the sweep still log by default.
          },
        });

        let falseSuppressions = 0;
        let missedSuppressions = 0;
        for (const fixture of fixtures) {
          const result = gate.evaluate(fixture.utterance);
          if (result.suppressed && !fixture.shouldSuppress) falseSuppressions++;
          if (!result.suppressed && fixture.shouldSuppress) missedSuppressions++;
        }

        results.push({
          thresholds: { word, utterance: utteranceThreshold, lowShare },
          total,
          falseSuppressions,
          missedSuppressions,
          falseSuppressionRate: total > 0 ? falseSuppressions / total : 0,
          missedSuppressionRate: total > 0 ? missedSuppressions / total : 0,
        });
      }
    }
  }

  return results;
}
