// ── Confidence gate — public barrel ──────────────────────────────────────────
//
// The confidence gate (prds/live-event-feed.md §4.6) and its two detectors.
// Consumers outside this directory should import from here rather than reaching
// into gate.ts / numerals.ts / proper-nouns.ts directly.

export {
  createConfidenceGate,
  sweepGateThresholds,
  type ConfidenceGateOptions,
  type AlignmentFallbackDetail,
  type AlignmentFallbackHandler,
  type LabeledGateFixture,
  type ThresholdSweepResult,
} from './gate.ts';

export { claimRestsOnDoubt, doubtfulSpans, type DoubtfulUtterance } from './doubt.ts';

export { detectNumerals, type NumeralKind, type NumeralSpan } from './numerals.ts';

export {
  detectProperNouns,
  type ProperNounReason,
  type ProperNounSpan,
} from './proper-nouns.ts';

// Re-exported for convenience — these are the seam types from ../types.ts that
// callers of createConfidenceGate() need but don't own.
export type {
  ConfidenceGate,
  GateReason,
  GateResult,
  GateThresholds,
} from '../types.ts';
export { INITIAL_GATE_THRESHOLDS, INITIAL_LOW_SHARE, MIN_LOW_WORDS_FOR_SHARE } from '../types.ts';
