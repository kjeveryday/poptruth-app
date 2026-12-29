// ── Producer controls — public surface ────────────────────────────────────────
//
// Two halves that must not be conflated (prds/producer-controls.md §1):
//
//   policy-engine.ts  — the live path. Synchronous arithmetic, no human, no I/O.
//   console.ts        — a control plane. Human, rare, and NEVER in the live path.
//
// The engine is fully functional with no console in existence. If you find yourself
// wiring a console reference into the airing path, stop — that is the approval queue
// this PRD rules out by definition.

// ── Policy engine (live path) ─────────────────────────────────────────────────

export { createPolicyEngine } from './policy-engine.ts';

export type {
  PolicyEngine,
  PolicyEngineOptions,
  TrackPolicy,
  AirInstruction,
  RetractInstruction,
  AirableEventType,
} from './types.ts';

export {
  DEFAULT_TRACK_POLICIES,
  AIRABLE_EVENT_TYPES,
  TRACK_OF_EVENT,
} from './types.ts';

// ── Pre-air hold window (CLAUDE.md non-negotiable 2, amended) ────────────────
//
// A short, optional veto window on high-risk items only, spent out of the 45s
// broadcast delay's slack. See pre-air.ts's header for why arming it can never
// make airing depend on a console — that guarantee is the point of this module.

export {
  createPreAirGate,
  createRealHoldTimer,
  createManualHoldTimer,
  defaultShouldHold,
  DEFAULT_HOLD_MS,
} from './pre-air.ts';

export type {
  PreAirGate,
  PreAirGateOptions,
  PreAirGateInput,
  HeldItem,
  HoldTimer,
  HoldTimerHandle,
  ManualHoldTimer,
} from './pre-air.ts';

// ── Operator console (control plane) ──────────────────────────────────────────

export { createOperatorConsole } from './console.ts';

export type {
  OperatorConsole,
  OperatorConsoleOptions,
  ObsController,
  ConsoleOp,
  ConsoleActionRecord,
  ConsoleBusSource,
  FeedSegmentReader,
} from './console.ts';

export {
  createAlertManager,
  DEFAULT_SILENCE_THRESHOLD_S,
  DEFAULT_SUPPRESSION_SPIKE,
  DEFAULT_TRACK_ERROR_RAISE_COUNT,
} from './alerts.ts';

export type { AlertManager, AlertManagerOptions, SuppressionSpikeConfig } from './alerts.ts';

export type {
  OperatorAlert,
  AlertKind,
  AlertSeverity,
  FeedSegment,
  ConsoleSnapshot,
} from './types.ts';

// ── Track event reporter (durable track.error / model.degraded / model.restored) ──
//
// Callable by track pipelines directly — no AlertManager, no console, required.
// See track-events.ts's header for why this is a separate module from alerts.ts.

export { createTrackEventReporter } from './track-events.ts';

export type {
  TrackEventReporter,
  TrackEventReporterOptions,
  TrackEventBusSink,
  TrackErrorReport,
} from './track-events.ts';
