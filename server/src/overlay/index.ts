// ── Broadcast overlay — public surface ────────────────────────────────────────
//
// Re-exports this component's seams for other callers (session wiring in a
// future entrypoint, tests). Import from here rather than reaching into
// individual files.
//
// Non-goals: no derived views, no judgment, no model calls — see composer.ts
// and server.ts's headers for the full list.

// ── Wire protocol (owned by the seam — server/src/overlay/types.ts) ───────────

export type {
  ContextCard,
  CorrectionCard,
  LayoutMode,
  OverlayCard,
  OverlayRegion,
  PollWire,
  RhetoricCard,
  ScoreboardWire,
  ServerMessage,
  VerdictCard,
} from './types.ts';

export { CARD_BASE_LIFETIME_S, CARD_MAX_LIFETIME_S, CARD_READING_WORDS_PER_S, REGION_CAPACITY, cardLifetimeS } from './types.ts';

// ── Composer (bus + policy engine → ServerMessage) ─────────────────────────────

export { createOverlayComposer } from './composer.ts';

export type {
  ComposerBusSource,
  ComposerPolicySource,
  ComposerRecordSource,
  OverlayComposer,
  OverlayComposerOptions,
  OverlayReconcileState,
  QueuedCard,
} from './composer.ts';

// ── Transport (SSE over node:http) ─────────────────────────────────────────────

export { createOverlayServer } from './server.ts';

export type { OverlayServer, OverlayServerOptions, ServerComposerSource } from './server.ts';

// ── Air timing (hold until the delayed audience reaches the moment) ────────────

export { createAirTiming } from './air-timing.ts';

export type { AirEntry, AirTiming, PendingView, AirTimingOptions, AirTimingStats, LateInfo } from './air-timing.ts';
