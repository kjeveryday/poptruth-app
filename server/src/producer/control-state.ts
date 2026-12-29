// ── Operator page — read model ────────────────────────────────────────────────
//
// What the control page shows, assembled from things that already exist: the policy
// engine's `onScreen()` / `heldItems()`, the overlay composer's own record of which
// cards are really still up, the binder's bindings, and the bus. It decides nothing
// and writes nothing — every mutation lives in control-actions.ts.
//
// WHY THIS IS NOT JUST `policy.onScreen()`. The engine has no concept of visual
// expiry (policy-engine.ts, AiredMemory): an item stays in `onScreen()` until it is
// vetoed or killed, long after the audience has stopped seeing it. A streamer glancing
// at "on screen" needs what is on screen, so items the composer no longer holds are
// shown separately as "recent" — still pullable (a veto after expiry removes the item
// from the scoreboard) and still correctable, but not mistaken for live.
//
// THE FOUR STAGES. An item the engine has cleared is, from the operator's side, in one
// of these, in this order of travel:
//
//   held      the pre-air hold (pre-air.ts): a 5 s wall-clock timer, high-risk items only.
//             The overlay has not been told the item exists. A pull here costs nothing.
//   queued    cleared by the engine, but the overlay composer is holding the card until
//             the DELAYED video reaches the claim it is about (overlay/air-timing.ts,
//             `--delay`, default 45 s on a live source). Nobody has seen it. A pull here
//             also means the audience never sees it, which makes these the most valuable
//             items to act on. Only exists with a delay.
//   on_screen the composer has sent it and it has not expired, been evicted or killed.
//   recent    cleared long ago and gone from the screen (see the paragraph above).
//
// HOW THE 5 s HOLD AND THE DELAY COMBINE. They do not stack; they overlap. The hold
// starts when the track emits the item (wall clock, ~now). The delay is measured from
// the CLAIM (the event's media_ts), not from when analysis finished, so by the time
// anything is emitted the delay has already been running for the analysis latency L:
//
//     audience sees it at   claim_ts + delay                         (if hold ends first)
//                           claim_ts + L + hold   (= emitted + hold)  (if analysis is slow)
//
// i.e. an item airs at max(claim_ts + delay, claim_ts + L + hold). With the defaults
// (delay 45, hold 5) the hold is absorbed whenever L < 40 s, and the verdict track's
// documented latency is ~21 s (rhetoric ~13 s), so a held item is released at ~26 s,
// sits "queued" for the remaining ~19 s, and airs exactly on time. It costs nothing, and
// the operator gets the hold plus the queue as two stacked veto windows.
//
// The engine clamps the hold to the time left: hold = clamp(claim_ts + delay + lead_in - now,
// 0, 5 s). Past L > delay - hold (40 s with the defaults) the hold shrinks, and once the
// moment has gone the item gets no hold at all, so the hold is never what makes a card late.
// (policy-engine.ts `holdWindowMs`.)
//
// WHAT "NEWEST" MEANS FOR THE SHORTCUTS. `pull_order` is the page's lists read top to
// bottom: held (newest first), then queued (soonest to air first), then on screen
// (newest first). `X` pulls the first, `1`-`9` pull that position, `Shift+X` pulls all of
// them. The rule is "least-seen first": the further an item is from the audience, the
// more a pull saves. `P` pins the newest item that is actually on screen, and only that:
// a pin keeps a card up, and a card the audience has not reached yet is not up.
//
// NOTHING HERE MAY SLOW OR BREAK AIRING. Several of the hooks below run synchronously
// inside the bus's delivery or the engine's onAir fan-out. Each one therefore does a
// constant amount of bookkeeping, never throws (`guard`), and only raises a change
// notification; the HTTP layer debounces that and does the real work off the live
// path, and only while a page is actually connected.

import type { SessionBus } from '../core/bus.ts';
import {
  TRACKS,
  type Envelope,
  type RosterEntry,
  type Scene,
  type Track,
  type Verdict,
  VETO_REASON_CODES,
  type VetoReasonCode,
  type BindingProvenance,
} from '../core/envelope.ts';
import type { AirTimingStats } from '../overlay/air-timing.ts';
import type { BindingBasis } from '../feed/speakers/binder.ts';
import type { AirInstruction, PolicyEngine } from './types.ts';

/**
 * How long after a veto the engine still accepts a reason (policy-engine.ts,
 * VETO_REASON_WINDOW_MS — a module-private constant, mirrored here because exporting
 * it would mean editing the engine). Only drives the countdown on the reason chips; if
 * the two ever drift the worst case is a chip that stays visible a little too long or
 * disappears a little early, and the engine remains the authority on whether a late
 * reason is recorded.
 */
export const REASON_WINDOW_MS = 60_000;

/** The component name the feed raises while speaker labels may be stale (main.ts). */
const DIARIZATION_COMPONENT = 'asr.diarization';

const SEEN_CAP = 120;
const PULLED_CAP = 8;
const RECENT_CAP = 10;
const SAMPLE_CHARS = 160;

// ── Dependencies (structural, so tests can fake each) ────────────────────────

export type ControlBus = Pick<SessionBus, 'sessionId' | 'clock' | 'on' | 'onAny'>;

/** The slice of OverlayComposer the page reads and drives. */
export interface OverlayView {
  pin(cardId: string): boolean;
  unpin(cardId: string): boolean;
  pinnedIds(): readonly string[];
  isActive(cardId: string): boolean;
  /** Cleared items still waiting for their moment, soonest first. Optional so a double
   *  written before air timing existed still type-checks; absent means nothing queues. */
  queuedCards?(): ReadonlyArray<{ id: string; airs_in_s: number }>;
  /** Air-timing counters, for the health strip. */
  airTimingStats?(): AirTimingStats;
}

/** The slice of RosterSpeakerBinder the page reads. */
export interface SpeakerView {
  roster(): readonly RosterEntry[];
  bindings(): ReadonlyArray<{
    diarization_id: number;
    roster_id: string | null;
    provenance: BindingProvenance;
    /** How the binding is justified. Absent on a view that predates cue binding: read as order. */
    basis?: BindingBasis;
  }>;
  /** Proposals from the speaker-cue engine, e.g. "voice 1 may be X". Absent: none are made. */
  suggestions?(): ReadonlyArray<{
    id: string;
    diarization_id: number;
    roster_id: string;
    evidence_text: string;
    media_ts: number;
  }>;
  /** The operator said no to a proposal. */
  dismissSuggestion?(id: string): boolean;
  /** When the voice began its current stretch (speaker-cue engine). Absent: not tracked. */
  stretchStart?(diarizationId: number): number | null;
}

export interface ControlStateDeps {
  bus: ControlBus;
  policy: PolicyEngine;
  overlay: OverlayView;
  speakers: SpeakerView;
  /** Tracks currently killed (producer/console.ts snapshot().killed_tracks). */
  killedTracks: () => readonly Track[];
  /**
   * Model token spend against the cap (main.ts hands in the metered client's counters).
   * Absent when there is no meter; the page then shows no budget.
   */
  tokens?: () => TokenMeter | null;
  now?: () => number;
}

/** Weighted tokens used so far against `--max-tokens`. */
export interface TokenMeter {
  used: number;
  cap: number;
  calls: number;
}

// ── Snapshot shapes (what crosses the wire to the page) ──────────────────────

export type ItemStage = 'held' | 'queued' | 'on_screen' | 'recent';

export interface ControlItem {
  id: string;
  /** Envelope seq of the item's own event; larger is newer. */
  seq: number;
  track: Track;
  stage: ItemStage;
  /** Short label for the badge: the verdict, the rhetoric technique, or "Context". */
  headline: string;
  text: string;
  detail: string | null;
  speaker: string | null;
  speaker_roster_id: string | null;
  /** The verdict as it stands now (a producer correction replaces the aired one). */
  verdict: Verdict | null;
  corrected_to: Verdict | null;
  confidence: number;
  confidence_label: string | null;
  marked: boolean;
  media_ts: number;
  hold_ms: number | null;
  hold_remaining_ms: number | null;
  /** Queued items only: ms until the delayed audience reaches the item. */
  airs_in_ms: number | null;
  pinned: boolean;
  /** An aired, not-pulled verdict the audience has seen — the only thing a correction can target. */
  correctable: boolean;
  /** Something the operator should know before leaving this item up; null when nothing. */
  warning: string | null;
}

export interface PulledItem {
  id: string;
  track: Track | null;
  text: string;
  speaker: string | null;
  reason_code: VetoReasonCode | null;
  /** The audience never saw it: caught inside the pre-air hold, or while it was queued. */
  pre_air: boolean;
  /** Where it was when pulled. */
  stopped_at: 'hold' | 'queue' | 'screen';
  /** Remaining window in which the engine still accepts a reason. */
  reason_window_ms: number;
}

export interface VoiceView {
  diarization_id: number;
  roster_id: string | null;
  label: string;
  provenance: BindingProvenance;
  /** How this voice came to be this person: the operator, something it said, or only who spoke first. */
  basis: BindingBasis;
  /**
   * True while the voice is matched to a name by order alone, with nothing in the transcript
   * agreeing: the guess that failed on the first real debate. The page shows it as a warning.
   */
  unconfirmed: boolean;
  /** "This voice may be X": a moderator's words that contradict the order-based name. */
  suggestion: { id: string; roster_id: string; roster_name: string; evidence_text: string; media_ts: number } | null;
  sample: { text: string; media_ts: number; suppressed: boolean } | null;
  /** When this voice began its current stretch; what "this voice's stretch" assigns from. Null: not tracked. */
  stretch_start: number | null;
}

export type TrackState = 'live' | 'killed' | 'disabled';

export interface SourceHealth {
  component: string;
  state: 'degraded' | 'restored';
  detail: string;
  retry_count: number;
  /** Media time of the last change. */
  since_media_ts: number;
  /** Set once restored. */
  downtime_s: number | null;
}

export interface HealthView {
  /** Air timing. Null when the composer does not report it. */
  air: {
    enabled: boolean;
    delay_s: number;
    lead_in_s: number;
    waiting: number;
    on_time: number;
    late: number;
    max_late_s: number;
    cancelled: number;
    /** Seconds since the late count last went up, as seen by this page's snapshots; null if it never has. */
    late_rose_s_ago: number | null;
  } | null;
  /** Everything that has reported degraded/restored except the diarization alert, below. */
  sources: SourceHealth[];
  /** The feed's "speaker labels may be stale after a reconnect" alert, open until a binding is touched. */
  speaker_labels_stale: { since_media_ts: number; detail: string } | null;
  tokens: (TokenMeter & { fraction: number; exceeded: boolean }) | null;
}

export interface ControlSnapshot {
  session_id: string;
  /** Server wall clock when this was built, so the page can run countdowns locally. */
  server_now_ms: number;
  media_ts: number;
  held: ControlItem[];
  /** Cleared, waiting for the delayed audience to reach them, soonest first. */
  queued: ControlItem[];
  on_screen: ControlItem[];
  recent: ControlItem[];
  /** Ids in the order X and 1-9 take them; see the header. */
  pull_order: string[];
  pulled: PulledItem[];
  health: HealthView;
  tracks: Array<{ track: Track; state: TrackState }>;
  speakers: { roster: RosterEntry[]; voices: VoiceView[] };
  reason_codes: readonly VetoReasonCode[];
  /** The scene last requested (producer.scene_changed); `live` until one is. */
  scene: Scene;
}

export interface ControlState {
  snapshot(): ControlSnapshot;
  /** Every item the page can list, newest first. */
  items(): ControlItem[];
  /** The items a pull can take, in the order X and 1-9 take them (see the header). */
  pullable(): ControlItem[];
  find(id: string): ControlItem | null;
  /** Fired synchronously on any observed change. Must be cheap; see this file's header. */
  onChange(fn: () => void): () => void;
  dispose(): void;
}

// ── Describing an item ───────────────────────────────────────────────────────

const TECHNIQUE_LABEL: Record<string, string> = {
  straw_man: 'Straw man',
  whataboutism: 'Whataboutism',
  gish_gallop: 'Gish gallop',
};

interface Described {
  headline: string;
  text: string;
  detail: string | null;
  speakerRosterId: string | null;
  verdict: Verdict | null;
  confidenceLabel: string | null;
  confidence: number;
}

function describe(event: Envelope): Described | null {
  switch (event.type) {
    case 'verdict': {
      const p = (event as Envelope<'verdict'>).payload;
      return {
        headline: p.verdict,
        text: p.claim,
        detail: p.explanation,
        speakerRosterId: p.speaker_roster_id,
        verdict: p.verdict,
        confidenceLabel: p.confidence_label,
        confidence: p.confidence,
      };
    }
    case 'rhetoric.finding': {
      const p = (event as Envelope<'rhetoric.finding'>).payload;
      const text =
        p.technique === 'gish_gallop'
          ? `${p.claims_per_minute.toFixed(1)} claims a minute, ${Math.round(p.unsupported_ratio * 100)}% unsupported`
          : p.summary;
      return {
        headline: TECHNIQUE_LABEL[p.technique] ?? p.technique,
        text,
        detail: null,
        speakerRosterId: p.speaker_roster_id,
        verdict: null,
        confidenceLabel: p.confidence_label,
        confidence: p.confidence,
      };
    }
    case 'context.bubble': {
      const p = (event as Envelope<'context.bubble'>).payload;
      return {
        headline: 'Context',
        text: p.headline,
        detail: p.detail,
        speakerRosterId: p.subject_roster_id,
        verdict: null,
        confidenceLabel: null,
        confidence: p.confidence,
      };
    }
    default:
      return null;
  }
}

// ── The read model ───────────────────────────────────────────────────────────

export function createControlState(deps: ControlStateDeps): ControlState {
  const { bus, policy, overlay, speakers } = deps;
  const nowMs = deps.now ?? Date.now;

  /** Item events by id — the content for anything the page lists or lists as pulled. */
  const seen = new Map<string, Envelope>();
  /** Wall-clock ms when a held item was first observed, to count its hold down. */
  const heldFirstSeen = new Map<string, number>();
  const correctedTo = new Map<string, Verdict>();
  let scene: Scene = 'live';
  /** Ids the engine actually aired (including after a hold). Distinguishes "stopped in
   *  the hold" from "pulled the instant it aired": both report aired_duration_s 0. */
  const airedIds = new Set<string>();
  const pulled = new Map<
    string,
    {
      reason: VetoReasonCode | null;
      stoppedAt: 'hold' | 'queue' | 'screen';
      firstSeenMs: number;
      /** Envelope seq of the veto, to tell "pulled before X was computed" from "after". */
      seq: number;
    }
  >();
  /** Last utterance per diarization id, for the "is this the right person" sample. */
  const samples = new Map<number, { text: string; media_ts: number; suppressed: boolean }>();

  /** Components that have reported degraded/restored, by name. */
  const sources = new Map<string, SourceHealth>();
  /** For "the late count just went up": the last count seen and when it last rose. */
  let lateSeen: number | null = null;
  let lateRoseAtMs: number | null = null;

  const listeners = new Set<() => void>();
  const unsubscribes: Array<() => void> = [];

  function changed(): void {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // A page-side failure must never reach the path that called us.
      }
    }
  }

  /** Wraps every hook that runs inside the bus or the engine's fan-out. */
  function guard<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      try {
        fn(...args);
      } catch {
        // Bookkeeping for a display. Dropping a beat is always better than throwing
        // into the live path.
      }
    };
  }

  function remember(event: Envelope): void {
    seen.set(event.id, event);
    while (seen.size > SEEN_CAP) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  /**
   * Starts a held item's countdown at the moment it entered the hold, not at the first
   * time a page happened to ask. Called from the item-event hook below — the engine
   * subscribed first, so by then the item is already in `heldItems()` — and again
   * from `items()` for anything that slipped past.
   */
  function noteHeld(): void {
    const now = nowMs();
    for (const h of policy.heldItems?.() ?? []) {
      if (!heldFirstSeen.has(h.target_id)) heldFirstSeen.set(h.target_id, now);
    }
  }

  // ── Subscriptions ────────────────────────────────────────────────────────

  unsubscribes.push(
    bus.onAny(
      ['verdict', 'rhetoric.finding', 'context.bubble'],
      guard((event: Envelope) => {
        remember(event);
        noteHeld();
        changed();
      }),
    ),
    bus.on(
      'utterance',
      guard((event) => {
        const p = event.payload;
        samples.set(p.speaker.diarization_id, {
          text: p.text.length > SAMPLE_CHARS ? `${p.text.slice(0, SAMPLE_CHARS - 1)}…` : p.text,
          media_ts: p.media_ts_start,
          suppressed: p.suppressed,
        });
        changed();
      }),
    ),
    bus.on(
      'producer.vetoed',
      guard((event) => {
        const p = event.payload;
        const prior = pulled.get(p.target_id);
        // Where the item was when the pull landed. This handler runs inside the engine's
        // emit, before it tells the composer to retract, so the composer still lists a
        // card that was waiting for its moment. A reason chip arrives as a second veto
        // event for the same id: the first one's answer stands.
        const stoppedAt: 'hold' | 'queue' | 'screen' =
          prior?.stoppedAt ??
          (p.aired_duration_s === 0 && !airedIds.has(p.target_id)
            ? 'hold'
            : (overlay.queuedCards?.() ?? []).some((q) => q.id === p.target_id)
              ? 'queue'
              : 'screen');
        pulled.set(p.target_id, {
          reason: p.reason_code ?? prior?.reason ?? null,
          stoppedAt,
          firstSeenMs: prior?.firstSeenMs ?? nowMs(),
          seq: prior?.seq ?? event.seq,
        });
        while (pulled.size > PULLED_CAP * 3) {
          const oldest = pulled.keys().next().value;
          if (oldest === undefined) break;
          pulled.delete(oldest);
        }
        changed();
      }),
    ),
    bus.on(
      'source.degraded',
      guard((event) => {
        const p = event.payload;
        sources.set(p.component, {
          component: p.component,
          state: 'degraded',
          detail: p.detail,
          retry_count: p.retry_count,
          since_media_ts: event.media_ts,
          downtime_s: null,
        });
        changed();
      }),
    ),
    bus.on(
      'source.restored',
      guard((event) => {
        const prior = sources.get(event.payload.component);
        sources.set(event.payload.component, {
          component: event.payload.component,
          state: 'restored',
          detail: prior?.detail ?? '',
          retry_count: prior?.retry_count ?? 0,
          since_media_ts: event.media_ts,
          downtime_s: event.payload.downtime_s,
        });
        changed();
      }),
    ),
    bus.on(
      'producer.scene_changed',
      guard((event) => {
        scene = event.payload.scene;
        changed();
      }),
    ),
    bus.on(
      'verdict.corrected',
      guard((event) => {
        correctedTo.set(event.payload.target_id, event.payload.to_verdict);
        changed();
      }),
    ),
    bus.onAny(
      [
        'decision',
        'speaker.bound',
        'speaker.reassigned',
        'producer.track_killed',
        'producer.killed_all',
        'producer.track_revived',
      ],
      guard(() => changed()),
    ),
    policy.onAir(
      guard((instruction) => {
        airedIds.add(instruction.event.id);
        while (airedIds.size > SEEN_CAP * 4) {
          const oldest = airedIds.values().next().value;
          if (oldest === undefined) break;
          airedIds.delete(oldest);
        }
        changed();
      }),
    ),
    policy.onRetract(guard(() => changed())),
  );

  // ── Building the lists ───────────────────────────────────────────────────

  function labelFor(rosterId: string | null): string | null {
    if (rosterId === null) return null;
    return speakers.roster().find((r) => r.id === rosterId)?.name ?? null;
  }

  function toItem(
    event: Envelope,
    stage: ItemStage,
    extra: {
      marked: boolean;
      confidence: number;
      holdMs: number | null;
      holdRemainingMs: number | null;
      airsInMs?: number | null;
    },
  ): ControlItem | null {
    const d = describe(event);
    if (d === null) return null;
    const track = event.type === 'verdict' ? 'verdict' : event.type === 'rhetoric.finding' ? 'rhetoric' : 'context';
    const corrected = correctedTo.get(event.id) ?? null;
    return {
      id: event.id,
      seq: event.seq,
      track,
      stage,
      headline: corrected ?? d.headline,
      text: d.text,
      detail: d.detail,
      speaker: labelFor(d.speakerRosterId),
      speaker_roster_id: d.speakerRosterId,
      verdict: corrected ?? d.verdict,
      corrected_to: corrected,
      confidence: extra.confidence,
      confidence_label: d.confidenceLabel,
      marked: extra.marked,
      media_ts: event.media_ts,
      hold_ms: extra.holdMs,
      hold_remaining_ms: extra.holdRemainingMs,
      airs_in_ms: extra.airsInMs ?? null,
      pinned: false,
      // Only what the audience has seen: a verdict still held or queued is pulled, not corrected.
      correctable: track === 'verdict' && (stage === 'on_screen' || stage === 'recent'),
      warning: warningFor(event),
    };
  }

  /**
   * A gish-gallop finding is arithmetic over the verdicts that aired for one speaker in the
   * window ending at the finding. The rhetoric track forgets a pulled verdict from its meter
   * (so a LATER finding does not count it) but cannot withdraw a finding already computed.
   * So when the operator pulls a verdict by the same speaker inside that window AFTER the
   * finding was emitted, the finding still rests on it. Nothing here pulls anything; it just
   * tells the person who is about to leave the finding up that it is now built on a claim
   * they took down. A verdict stopped in the hold never reached the meter and is ignored.
   */
  function warningFor(event: Envelope): string | null {
    if (event.type !== 'rhetoric.finding') return null;
    const f = (event as Envelope<'rhetoric.finding'>).payload;
    if (f.technique !== 'gish_gallop' || f.speaker_roster_id === null) return null;
    const windowStart = event.media_ts - f.window_s;
    let n = 0;
    for (const [id, p] of pulled) {
      if (p.stoppedAt === 'hold' || p.seq <= event.seq) continue;
      const v = seen.get(id);
      if (!v || v.type !== 'verdict') continue;
      if ((v as Envelope<'verdict'>).payload.speaker_roster_id !== f.speaker_roster_id) continue;
      if (v.media_ts > windowStart && v.media_ts <= event.media_ts) n++;
    }
    if (n === 0) return null;
    return `Counts ${n} verdict${n === 1 ? '' : 's'} you pulled — the claim rate is no longer fair. Pull this too if it should go.`;
  }

  function items(): ControlItem[] {
    const out: ControlItem[] = [];
    const now = nowMs();
    const pins = new Set(overlay.pinnedIds());

    // Held: still inside the pre-air hold, not yet on the overlay.
    const held = policy.heldItems?.() ?? [];
    noteHeld();
    const heldIds = new Set<string>();
    for (const h of held) {
      heldIds.add(h.target_id);
      remember(h.event);
      const firstSeen = heldFirstSeen.get(h.target_id) ?? now;
      heldFirstSeen.set(h.target_id, firstSeen);
      const item = toItem(h.event, 'held', {
        marked: h.marked,
        confidence: h.confidence,
        holdMs: h.hold_ms,
        holdRemainingMs: Math.max(0, h.hold_ms - (now - firstSeen)),
      });
      if (item) out.push(item);
    }
    for (const id of [...heldFirstSeen.keys()]) if (!heldIds.has(id)) heldFirstSeen.delete(id);

    // Aired and not since pulled/killed: queued if the composer is still holding the card
    // for the delayed audience, on screen if it has sent it and still shows it, otherwise
    // "recent".
    const queuedAirsIn = new Map((overlay.queuedCards?.() ?? []).map((q) => [q.id, Math.round(q.airs_in_s * 1000)]));
    let recentCount = 0;
    const aired: AirInstruction[] = [...policy.onScreen()].sort((a, b) => b.event.seq - a.event.seq);
    for (const a of aired) {
      const waitingMs = queuedAirsIn.get(a.event.id);
      const stage: ItemStage = waitingMs !== undefined ? 'queued' : overlay.isActive(a.event.id) ? 'on_screen' : 'recent';
      if (stage === 'recent' && recentCount >= RECENT_CAP) continue;
      const item = toItem(a.event, stage, {
        marked: a.marked,
        confidence: a.confidence,
        holdMs: null,
        holdRemainingMs: null,
        airsInMs: waitingMs ?? null,
      });
      if (!item) continue;
      item.pinned = pins.has(a.event.id);
      if (stage === 'recent') recentCount++;
      out.push(item);
    }

    return out.sort((x, y) => y.seq - x.seq);
  }

  function pulledList(): PulledItem[] {
    const now = nowMs();
    const out: PulledItem[] = [];
    for (const [id, p] of [...pulled].reverse()) {
      const event = seen.get(id) ?? null;
      const d = event ? describe(event) : null;
      out.push({
        id,
        track: event
          ? event.type === 'verdict'
            ? 'verdict'
            : event.type === 'rhetoric.finding'
              ? 'rhetoric'
              : 'context'
          : null,
        text: d?.text ?? id,
        speaker: d ? labelFor(d.speakerRosterId) : null,
        reason_code: p.reason,
        pre_air: p.stoppedAt !== 'screen',
        stopped_at: p.stoppedAt,
        reason_window_ms: Math.max(0, REASON_WINDOW_MS - (now - p.firstSeenMs)),
      });
      if (out.length >= PULLED_CAP) break;
    }
    return out;
  }

  function voices(): VoiceView[] {
    const roster = speakers.roster();
    const proposals = speakers.suggestions?.() ?? [];
    return speakers.bindings().map((b) => {
      const basis: BindingBasis =
        b.basis ?? (b.provenance === 'operator' ? 'operator' : b.roster_id === null ? 'none' : 'order');
      const proposal = proposals.find((s) => s.diarization_id === b.diarization_id);
      return {
        diarization_id: b.diarization_id,
        roster_id: b.roster_id,
        label: roster.find((r) => r.id === b.roster_id)?.name ?? 'Unbound',
        provenance: b.provenance,
        basis,
        unconfirmed: basis === 'order',
        suggestion: proposal
          ? {
              id: proposal.id,
              roster_id: proposal.roster_id,
              roster_name: roster.find((r) => r.id === proposal.roster_id)?.name ?? proposal.roster_id,
              evidence_text: proposal.evidence_text,
              media_ts: proposal.media_ts,
            }
          : null,
        sample: samples.get(b.diarization_id) ?? null,
        stretch_start: speakers.stretchStart?.(b.diarization_id) ?? null,
      };
    });
  }

  const STAGE_RANK: Record<ItemStage, number> = { held: 0, queued: 1, on_screen: 2, recent: 3 };

  /** The lists top to bottom: hold (newest first), queued (soonest to air first), on screen (newest first). */
  function inPullOrder(all: ControlItem[]): ControlItem[] {
    return all
      .filter((i) => i.stage !== 'recent')
      .sort((a, b) =>
        a.stage !== b.stage
          ? STAGE_RANK[a.stage] - STAGE_RANK[b.stage]
          : a.stage === 'queued'
            ? (a.airs_in_ms ?? 0) - (b.airs_in_ms ?? 0) || b.seq - a.seq
            : b.seq - a.seq,
      );
  }

  function health(): HealthView {
    let air: HealthView['air'] = null;
    const stats = overlay.airTimingStats?.();
    if (stats) {
      const now = nowMs();
      if (lateSeen !== null && stats.cards_late > lateSeen) lateRoseAtMs = now;
      lateSeen = stats.cards_late;
      air = {
        enabled: stats.delay_s > 0,
        delay_s: stats.delay_s,
        lead_in_s: stats.lead_in_s,
        waiting: stats.pending_cards,
        on_time: stats.cards_on_time,
        late: stats.cards_late,
        max_late_s: stats.max_late_s,
        cancelled: stats.cancelled,
        late_rose_s_ago: lateRoseAtMs === null ? null : Math.round((now - lateRoseAtMs) / 1000),
      };
    }
    const stale = sources.get(DIARIZATION_COMPONENT);
    const meter = deps.tokens?.() ?? null;
    return {
      air,
      sources: [...sources.values()].filter((x) => x.component !== DIARIZATION_COMPONENT),
      speaker_labels_stale:
        stale?.state === 'degraded' ? { since_media_ts: stale.since_media_ts, detail: stale.detail } : null,
      tokens: meter
        ? { ...meter, fraction: meter.cap > 0 ? meter.used / meter.cap : 0, exceeded: meter.used >= meter.cap }
        : null,
    };
  }

  function snapshot(): ControlSnapshot {
    const all = items();
    const killed = new Set(deps.killedTracks());
    return {
      session_id: bus.sessionId,
      server_now_ms: nowMs(),
      media_ts: bus.clock.now(),
      held: all.filter((i) => i.stage === 'held'),
      queued: all.filter((i) => i.stage === 'queued').sort((a, b) => (a.airs_in_ms ?? 0) - (b.airs_in_ms ?? 0) || b.seq - a.seq),
      on_screen: all.filter((i) => i.stage === 'on_screen'),
      recent: all.filter((i) => i.stage === 'recent'),
      pull_order: inPullOrder(all).map((i) => i.id),
      pulled: pulledList(),
      health: health(),
      tracks: TRACKS.map((track) => ({
        track,
        state: !policy.policyFor(track).enabled ? 'disabled' : killed.has(track) ? 'killed' : 'live',
      })),
      speakers: { roster: speakers.roster().map((r) => ({ ...r })), voices: voices() },
      reason_codes: VETO_REASON_CODES,
      scene,
    };
  }

  return {
    snapshot,
    items,
    pullable: () => inPullOrder(items()),
    find: (id) => items().find((i) => i.id === id) ?? null,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose() {
      for (const off of unsubscribes.splice(0)) off();
      listeners.clear();
    },
  };
}
