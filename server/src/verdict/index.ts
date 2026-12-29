// ── Verdict track — public surface ────────────────────────────────────────────
//
// Two passes, one airing. The fast Haiku pass is an internal filter; only the
// three-lens Sonnet panel result reaches the policy engine. No pending cards
// exist — nothing airs before its panel completes.

export * from './window.ts';
export * from './pronouns.ts';
export * from './fast-pass.ts';
export * from './blocklist.ts';
export * from './allowlist.ts';
export * from './independence.ts';
export * from './retrieval.ts';
export * from './panel.ts';

export type {
  ClaimWindow,
  WindowedUtterance,
  CandidateClaim,
  FastPass,
  Retriever,
  RetrievalQuery,
  RetrievalResult,
  VerificationPanel,
  PanelResult,
  LensResult,
  LensReceipt,
  PanelLens,
  SourceBlocklist,
  SourceTier,
  Admission,
  InterestedClassRules,
  BlocklistEntry,
  BlocklistCategory,
  VerdictDefect,
  VerdictDefectKind,
  VerdictDefectSink,
} from './types.ts';

export {
  WINDOW_SIZE,
  WINDOW_KEEP,
  SOURCES_KEPT,
  SOURCE_CUTOFF_DAYS_AFTER_EVENT,
  PANEL_LENSES,
  PANEL_CONFIDENCE,
  NO_EVIDENCE_CONFIDENCE_CAP,
} from './types.ts';
