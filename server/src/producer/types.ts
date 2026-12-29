// ── Producer controls — internal seams ────────────────────────────────────────
//
// Decides what airs, and gives the operator an eject button.
//
// There is no approval queue and no human in the flow. Two parts that must not be
// conflated (prds/producer-controls.md §1):
//
//   Policy engine   — in the live path, no human, synchronous arithmetic
//   Operator console — a control plane, human, rarely used, NEVER in the live path
//
// Nothing in the live path ever waits on the console. The system runs correctly
// with the console closed.

import type {
  Envelope,
  MediaTs,
  Thresholds,
  Track,
  VetoReasonCode,
} from '../core/envelope.ts';
import type { HeldItem, PreAirGateOptions } from './pre-air.ts';

// ── Track policy ──────────────────────────────────────────────────────────────

export interface TrackPolicy {
  track: Track;
  air_threshold: number;
  suppress_threshold: number;
  enabled: boolean;
}

/**
 * §3.2 defaults. Every one is an initial value requiring tuning — the fixture replay
 * in §8 is what they get tuned against.
 *
 * Verdict  0.75 / 0.45 — highest risk: a wrong FALSE about a named person
 * Rhetoric 0.85 / 0.60 — highest risk of being contested; a bad-faith accusation
 *                        needs a higher bar
 * Context  0.60 / 0.35 — background facts about a topic carry far less risk
 */
export const DEFAULT_TRACK_POLICIES: Record<Track, TrackPolicy> = {
  verdict: { track: 'verdict', air_threshold: 0.75, suppress_threshold: 0.45, enabled: true },
  rhetoric: { track: 'rhetoric', air_threshold: 0.85, suppress_threshold: 0.6, enabled: true },
  context: { track: 'context', air_threshold: 0.6, suppress_threshold: 0.35, enabled: true },
};

// ── Airable items ─────────────────────────────────────────────────────────────

/** The three track output event types the engine evaluates. */
export type AirableEventType = 'verdict' | 'rhetoric.finding' | 'context.bubble';

export const AIRABLE_EVENT_TYPES = [
  'verdict',
  'rhetoric.finding',
  'context.bubble',
] as const satisfies readonly AirableEventType[];

export const TRACK_OF_EVENT: Record<AirableEventType, Track> = {
  verdict: 'verdict',
  'rhetoric.finding': 'rhetoric',
  'context.bubble': 'context',
};

/** What the overlay receives. The engine sets `marked`; the overlay renders it. */
export interface AirInstruction {
  event: Envelope<AirableEventType>;
  track: Track;
  /** True for items in the uncertainty band. They still count toward the scoreboard. */
  marked: boolean;
  thresholds: Thresholds;
  confidence: number;
}

export interface RetractInstruction {
  target_id: string;
  track: Track;
  reason: 'vetoed' | 'killed';
}

// ── Policy engine ─────────────────────────────────────────────────────────────

export interface PolicyEngineOptions {
  policies?: Partial<Record<Track, TrackPolicy>>;
  /** Fires when a track emits an item with no confidence or one outside 0-1. */
  onDefect?: (detail: string) => void;
  /**
   * Pre-air hold window (pre-air.ts) — CLAUDE.md non-negotiable 2, as amended: an
   * optional veto window on high-risk items only, spent out of the 45s broadcast
   * delay's slack. Omit for the default risk profile and duration; see pre-air.ts's
   * header for what "default" means and why it cannot make airing depend on a
   * console.
   */
  hold?: PreAirGateOptions;
  /**
   * The broadcast delay and lead-in the overlay airs by (the same two numbers handed to the
   * composer's `airTiming`). The pre-air hold predates the delay and is spent out of it; with
   * these the engine shortens a hold to the time actually left before the item's moment, so
   * the hold can never be the reason a card is late. Omit, or `delayS: 0`, for a flat hold.
   */
  airTiming?: { delayS: number; leadInS?: number };
  /**
   * True while an item the engine has cleared is still waiting for the delayed audience to
   * reach it (the overlay composer's `isWaiting`). Pulling or killing such an item is
   * recorded as what it was — the audience never saw it: `aired_duration_s: 0` and
   * `seen_by_audience: false` on the decision. Omit and every cleared item counts as seen.
   * Read-only and synchronous; nothing about airing depends on it.
   */
  awaitingAir?: (targetId: string) => boolean;
}

export interface PolicyEngine {
  policyFor(track: Track): TrackPolicy;
  /** Subscribe the overlay. Called synchronously as items clear the engine. */
  onAir(fn: (instruction: AirInstruction) => void): () => void;
  onRetract(fn: (instruction: RetractInstruction) => void): () => void;

  veto(targetId: string, reason?: VetoReasonCode | null, note?: string | null): boolean;
  /**
   * The system withdrawing something it aired (or was holding) because it found out the
   * item was wrong — not a person's call, and not logged as one. Same effect on screen as
   * a post-air veto; recorded as a `vetoed` decision with `auto: true` and `reason`, and
   * NO `producer.vetoed` event (that one means a human acted). Returns false when the
   * item is not on screen or held. `unseen` says the audience never saw it even though it
   * had been released to the overlay (a slate was up when it was due). Optional on the interface for the same reason
   * `heldItems` is: a double written before this existed keeps type-checking.
   */
  retractAutomatic?(targetId: string, reason: string, unseen?: boolean): boolean;
  killTrack(track: Track): void;
  reviveTrack(track: Track): void;
  killAll(): void;
  setThreshold(track: Track, air: number, suppress: number): boolean;

  /** Items currently on screen, for the console and for veto validation. */
  onScreen(): readonly AirInstruction[];

  /**
   * Items currently inside a pre-air hold, read-only, for the console to display
   * (pre-air.ts's PreAirGate.list()). Optional on the interface — not because a real
   * engine ever omits it, but so a fake/mock PolicyEngine written before this field
   * existed (e.g. a test double implementing this interface) keeps type-checking
   * without updating: this is an additive capability, never a required one to
   * observe. Nothing about airing depends on this ever being called.
   */
  heldItems?(): readonly HeldItem[];
}

// ── Console ───────────────────────────────────────────────────────────────────

export type AlertSeverity = 'info' | 'warning' | 'critical';

export type AlertKind =
  | 'source_degraded'
  | 'record_gap'
  | 'track_silent'
  | 'model_failure'
  | 'suppression_spike';

export interface OperatorAlert {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  detail: string;
  raised_at_media_ts: MediaTs;
  /** Set when the condition resolved. Alerts clear automatically (4.6 rule 26). */
  cleared_at_media_ts: MediaTs | null;
}

/** §4.7 rule 29: every flip is written with media AND wall-clock time, so a takedown
 *  can be mapped back to a specific stream and window. */
export interface FeedSegment {
  visible: boolean;
  from_media_ts: MediaTs;
  to_media_ts: MediaTs | null;
  from_wall_clock: string;
  to_wall_clock: string | null;
}

export interface ConsoleSnapshot {
  policies: Record<Track, TrackPolicy>;
  killed_tracks: Track[];
  all_killed: boolean;
  feed_visible: boolean;
  active_alerts: OperatorAlert[];
  on_screen: readonly AirInstruction[];
  /** Events the console missed while disconnected (§5, console disconnect row). */
  missed_since_seq: number | null;
}
