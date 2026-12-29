// ── Session record — public surface ──────────────────────────────────────────
//
// Re-exports this component's seams for other callers. Import from here rather than
// reaching into individual files.
//
// Non-goals of this file (see log-store.ts / ingest.ts headers for the full list):
// no derived views, no dedup index, no judgment, no model calls.

// ── Log + ingestion (this agent's surface) ────────────────────────────────────

// log-store.ts already re-exports EventQuery / SessionSummary / SessionListQuery /
// MediaTs from types.ts, so only the seams not otherwise reachable are listed here.
export * from './log-store.ts';
export * from './ingest.ts';
export type { EventLogStore, RecordAlert, RecordAlertKind, RecordAlertSink } from './types.ts';

// ── Views ─────────────────────────────────────────────────────────────────────
//
// Caches, never sources of truth. Everything here is rebuildable from the log.

export {
  computeScoreboard,
  getScoreboard,
  computeRecap,
  getRecap,
  rebuildViews,
} from './views.ts';

export type {
  ScoreboardState,
  ScoreboardTally,
  RecapProjection,
  RecapSpeakerSection,
  RecapVerdict,
  RecapRhetoricFinding,
} from './types.ts';

// ── Dedup index ───────────────────────────────────────────────────────────────

export { normalizeClaimKey, DedupIndexStore } from './dedup.ts';

export type { DedupIndex, DuplicateMatch, DuplicateReason } from './types.ts';
export { CLAIM_DEDUP_MS, DEDUP_OVERLAP_RATIO } from './types.ts';
