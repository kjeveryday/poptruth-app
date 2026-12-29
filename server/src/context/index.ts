// ── Context track — public surface ────────────────────────────────────────────
//
// Fills the stretches where nothing check-worthy is said. It runs on its own slow
// loop with no dependency on any claim being detected or any verdict landing.
//
// Two ordering requirements callers must honour, both load-bearing:
//
//   1. `BalanceLedger.noteAired()` is called ONLY after the bus records the bubble's
//      decision as `aired`/`aired_marked` — never at selection or emission time.
//      Calling it earlier lets a bubble that was later suppressed or vetoed consume
//      the subject's budget, punishing a participant for something nobody saw.
//
//   2. `BubbleThrottle` (the 90s minimum interval, §4.2 rule 6) composes with
//      `OccupancyMonitor` (the 20s quiet window, §4.3). Check both before airing.
//      Neither queues — a bubble that misses its window is dropped, because a stale
//      bubble is worse than no bubble.

export * from './detection.ts';
export * from './occupancy.ts';
export * from './selection.ts';
export * from './confidence.ts';
export * from './repetition.ts';
export * from './balance.ts';

export type {
  TopicDetector,
  TopicReading,
  OccupancyMonitor,
  CandidateFact,
  SelectionInput,
  SelectionResult,
  BubbleSelector,
  ConfidenceInput,
  ConfidenceScore,
  BalanceLedger,
  BalanceOutcome,
  BalanceFallback,
  RepetitionIndex,
  ContextDefect,
  ContextDefectKind,
  ContextDefectSink,
} from './types.ts';

export {
  TOPIC_DETECT_INTERVAL_S,
  TOPIC_LOOKBACK_S,
  MIN_BUBBLE_INTERVAL_S,
  QUIET_WINDOW_S,
  CONFIDENCE_WEIGHTS,
  BALANCE_WINDOW_S,
  BALANCE_MAX_DIFFERENCE,
  BALANCE_SESSION_MAX_DIFFERENCE,
} from './types.ts';
