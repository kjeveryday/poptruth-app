// ── Rhetoric track — public surface ───────────────────────────────────────────
//
// Detects patterns, never intent. A finding says "this characterisation does not
// match what was actually said" — checkable. It never says "this person is arguing
// dishonestly" — mind-reading.
//
// The span gate is the load-bearing safety property: a finding whose quotes do not
// verify verbatim is discarded outright, not scored low, so airing an accusation
// supported by a fabricated quote is structurally impossible.

export * from './transcript.ts';
export * from './trigger.ts';
export * from './spans.ts';
export * from './lenses.ts';
export * from './gish-gallop.ts';
export * from './attach.ts';

export type {
  TranscriptMemory,
  TranscriptEntry,
  TriggeredTurn,
  RhetoricLens,
  DetectableTechnique,
  CandidateFinding,
  SteelmanResult,
  ReceiptsResult,
  SpanVerifier,
  SpanVerification,
  SpanFailure,
  GishGallopMeter,
  GishSample,
  GishReading,
  RhetoricDefect,
  RhetoricDefectKind,
  RhetoricDefectSink,
} from './types.ts';

export {
  RHETORIC_LENSES,
  RHETORIC_CONFIDENCE,
  TURN_MAX_SECONDS,
  TURN_MIN_WORDS,
  GISH_WINDOW_S,
  GISH_CLAIMS_PER_MINUTE,
  GISH_UNSUPPORTED_RATIO,
  GISH_SUPPRESS_S,
  GISH_MIN_CLAIMS,
  GISH_MAX_CONFIDENCE,
  DISPLAY_LANGUAGE_RULE,
  labelForConfidence,
} from './types.ts';
