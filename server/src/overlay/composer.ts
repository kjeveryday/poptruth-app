// ── Overlay composer — bus + policy engine → ServerMessage ────────────────────
//
// prds/broadcast-overlay.md (modification). Turns cleared decisions into the wire
// protocol server.ts pushes to clients. This file renders nothing itself, decides
// nothing itself, and makes no model calls — see the non-goals block at the
// bottom.
//
// THE CENTRAL RULE (CLAUDE.md non-negotiable 2, PRD §6 rule 3): "Render only what
// the policy engine cleared." Every card this module ever emits originates from
// `PolicyEngine.onAir` (verdicts/rhetoric/context) or the durable `verdict.corrected`
// event (corrections, which are not policy-engine-gated — see §CorrectionCard
// below). There is no other path from an event to a `card` message, so there is no
// path from a suppressed item to the screen.
//
// Depends on the *minimal structural surface* of the bus, the policy engine, and
// the record, rather than their concrete classes — same convention as
// record/ingest.ts's `BusLike` — so tests can fake all three without constructing
// a real session.

import {
  type ContextBubblePayload,
  type Envelope,
  type EventType,
  type InterimTranscript,
  type RhetoricFindingPayload,
  type RosterEntry,
  type Scene,
  type Track,
  type VerdictPayload,
} from '../core/envelope.ts';
import type { Unsubscribe } from '../core/bus.ts';
import type { AirInstruction, RetractInstruction } from '../producer/types.ts';
import { computeScoreboard, tallyHeadline } from '../record/views.ts';
import { claimSpeaker } from '../verdict/attribution.ts';
import { realScheduler, type Scheduler, type SchedulerHandle } from '../record/ingest.ts';
import { newId } from '../core/ids.ts';
import { SpeakerCorrections, basisNames, claimNamed, type LineSpeaker } from '../core/speaker-replay.ts';
import { CardNumbering } from '../core/card-number.ts';
import { claimLabelFor } from '../core/claim-label.ts';
import type { MarkService } from '../marks/mark-service.ts';
import { historyFace, receiptFor } from './face.ts';
import { createAirTiming, type AirTimingStats, type LateInfo } from './air-timing.ts';
import {
  CARD_REGIONS,
  CARD_UNPIN_LINGER_S,
  cardLifetimeS,
  REGION_CAPACITY,
  POPUP_CAPACITY,
  MAX_PINS,
  unpinnedLimit,
  type CardRegion,
  type ContextCard,
  type CorrectionCard,
  type LayoutMode,
  type CardSlot,
  type OverlayCard,
  type OverlayRegion,
  type PollWire,
  type RecapWire,
  type RhetoricCard,
  type ScoreboardWire,
  type ServerMessage,
  type VerdictCard,
} from './types.ts';

// ── Dependency seams ────────────────────────────────────────────────────────
//
// A real SessionBus / PolicyEngine / EventLogStore each satisfy these
// structurally. Composer never calls anything beyond what is listed here — in
// particular it never calls `veto`/`killTrack`/`killAll` on the policy engine
// (that is the console's job) and never `append`s to the record.

export interface ComposerBusSource {
  readonly sessionId: string;
  /** The session media clock — only needed when air timing is on (see `airTiming`). A
   *  real SessionBus has it; a test double that never delays can omit it. */
  readonly clock?: { now(): number };
  on<T extends EventType>(type: T, fn: (event: Envelope<T>) => void): Unsubscribe;
  onInterim(fn: (t: InterimTranscript) => void): Unsubscribe;
}

export interface ComposerPolicySource {
  onAir(fn: (instruction: AirInstruction) => void): Unsubscribe;
  onRetract(fn: (instruction: RetractInstruction) => void): Unsubscribe;
}

/** Only the read surface of `EventLogStore` (session-record/types.ts) that this
 *  file actually uses — claim-text lookups for corrections/polls, and the raw
 *  event list `computeScoreboard` needs. Deliberately narrower than the full
 *  `EventLogStore` so a fake in tests needs to implement one method. */
export interface ComposerRecordSource {
  getEvents(sessionId: string, query?: { type?: EventType }): Envelope[];
}

export interface OverlayComposerOptions {
  /** Absent in a deployment with no record wired up yet — corrections/polls fall
   *  back to an empty claim text and the scoreboard never pushes (defensive, not
   *  an error: this module has no record dependency of its own per §9). */
  record?: ComposerRecordSource;
  /** Injectable so tests never wait on a real timer. Reused verbatim from
   *  record/ingest.ts rather than reinventing the same {after, cancel} shape. */
  scheduler?: Scheduler;
  /**
   * Debounce window before re-reading the scoreboard view after a triggering
   * event. record/ingest.ts writes asynchronously (`queueMicrotask` + a
   * possibly-retried store write — see its header) with a 300ms reorder
   * window (`DEFAULT_REORDER_WINDOW_MS`), so a synchronous read immediately
   * after `bus.emit('decision', ...)` can race the write and observe a stale
   * view. This waits slightly longer than that window so the just-emitted
   * change has almost certainly landed; multiple triggers inside the window
   * coalesce into one re-read (see `scheduleScoreboardRefresh`). Not a hard
   * guarantee — see this file's header non-goals — but it is a large
   * improvement over reading with no delay at all.
   */
  scoreboardSettleMs?: number;
  /**
   * The process-wide card numbering (core/card-number.ts). Pass the same instance to the
   * chat bot's claim index so "#14" on a card and `!sources 14` in chat are one number.
   * Omitted, the composer numbers on its own.
   */
  numbering?: CardNumbering;
  /**
   * Publisher marks. Used for two things only: the host a card names for `/marks/<host>`
   * (null for a blocked or non-public host), and `warm()`, which starts the favicon fetch
   * the moment a card clears the policy engine, so it is cached long before the delayed
   * audience reaches it. Nothing waits on it.
   */
  marks?: Pick<MarkService, 'hostOf' | 'warm'>;
  /** Non-fatal defects: a track emitting an event type this module has no
   *  mapping for, a dangling correction, etc. Never thrown — see §6 rule 6. */
  onDefect?: (detail: string) => void;
  /**
   * A cleared card's moment came while a slate (any scene but `live`) covered the frame, so it
   * was NOT shown. The composition root withdraws it from the engine so the record says the
   * audience never saw it (main.ts → `retractAutomatic(id, reason, true)`). Corrections are
   * not withheld this way — they wait for the slate to lift. Omitted, withheld cards are
   * simply dropped.
   */
  onWithheld?: (info: { id: string; scene: Scene }) => void;
  /**
   * Hold everything until the (delayed) audience reaches its moment — see
   * air-timing.ts. Omit, or `delayS: 0`, for the original behaviour: send the instant
   * the policy engine clears an item. Times are media_ts, never emitted_at.
   */
  airTiming?: {
    delayS: number;
    /** Added to every release time; see AirTimingOptions.leadInS. Default 0. */
    leadInS?: number;
    /** Defaults to the bus's media clock. */
    mediaNow?: () => number;
    /** A card cleared after its moment: the delay is shorter than the pipeline's latency. */
    onLate?: (info: LateInfo) => void;
  };
}

const DEFAULT_SCOREBOARD_SETTLE_MS = 400;
const GENERIC_SPEAKER_LABEL = 'Unknown';

// ── Reconciliation snapshot ─────────────────────────────────────────────────
//
// §6 rule 2 / acceptance 9: what a (re)connecting client gets instead of a
// replay. No historical cards — only what is still legitimately on screen.

/** A cleared item still waiting for the delayed audience to reach its moment. */
export interface QueuedCard {
  /** The envelope event id of the item (what the policy engine and a veto call it). */
  id: string;
  /** Seconds until the audience reaches it, by the composer's media clock. Never negative. */
  airs_in_s: number;
}

export interface OverlayReconcileState {
  session_id: string;
  layout: LayoutMode;
  /** Currently active cards, oldest first within each region. */
  cards: OverlayCard[];
  /** Regions currently killed, so a reconnecting client shows the blocked
   *  state rather than an empty region indistinguishable from "nothing has
   *  aired yet". Not itself part of `ServerMessage`'s `hello` (that type has
   *  no such field — see types.ts) — server.ts replays a `kill` message per
   *  entry instead. */
  killed_regions: OverlayRegion[];
  scoreboard: ScoreboardWire[] | null;
  poll: PollWire;
  /** The scene in force. Optional only so a double written before scenes existed still type-checks. */
  scene?: Scene;
  /** Present when `scene` is `recap`. */
  recap?: RecapWire | null;
  /** Per-region unpinned limits and pins, replayed as a `limits` message. */
  limits?: LimitsState;
}

export interface LimitsState {
  unpinned_limit: Record<CardRegion, number>;
  pinned: Record<CardRegion, string | null>;
  /** Unpinned pop-ups the whole band may show (types.ts POPUP_CAPACITY). */
  popup_limit: number;
}

export interface OverlayComposer {
  /** Subscribe the transport. Called synchronously as messages are produced —
   *  server.ts fans each one out to every connected client. */
  onMessage(fn: (msg: ServerMessage) => void): Unsubscribe;
  getReconcileState(): OverlayReconcileState;
  /** No `layout.*` event exists in the envelope vocabulary yet (grepped —
   *  nothing emits one). Exposed as a direct call so a future producer-console
   *  wiring (or server.ts itself, from a query param / config) can drive it.
   *  Defaults to 'solo'. */
  setLayoutMode(mode: LayoutMode): void;
  /** Diagnostic only — total cards currently tracked, for the bounded-memory
   *  test. Never exceeds the sum of REGION_CAPACITY entries (plus any pinned). */
  activeCardCount(): number;
  /**
   * Operator pin: keep one on-screen card past its normal expiry. Returns false when
   * there is nothing to pin (unknown id, already expired, or a correction card).
   * Idempotent. At most one card is pinned per region: pinning another releases the
   * earlier pin. While a card is pinned the region shows `max(1, capacity - 1)` unpinned
   * cards (types.ts `unpinnedLimit`), so a pin neither overflows the frame nor stops a
   * newly cleared item from appearing. Veto and kill still remove it. Nothing on the live
   * path calls this — it is an operator affordance.
   */
  pin(cardId: string): boolean;
  /** The scene in force (`live` until the operator or the session end changes it). */
  scene(): Scene;
  /** Unpinned limit and pinned card per region, as last sent in a `limits` message. */
  regionLimits(): LimitsState;
  /** Releases a pin. The card lingers CARD_UNPIN_LINGER_S, then leaves like any
   *  other. Returns false when the card is not pinned. */
  unpin(cardId: string): boolean;
  pinnedIds(): string[];
  /** True while the card is still on screen (not expired, retracted or killed). */
  isActive(cardId: string): boolean;
  /** Air-timing counters: what is waiting, and how many cards cleared late. */
  airTimingStats(): AirTimingStats;
  /**
   * Policy-cleared items that are waiting for their moment, in air order (soonest first).
   * Read-only, for the operator page. Corrections are left out: they are the operator's own
   * restatements, not items the engine can veto. Empty when there is no delay.
   */
  queuedCards(): QueuedCard[];
  /** True while a cleared item is still waiting for the delayed audience to reach it. */
  isWaiting(id: string): boolean;
  /** Resolves when nothing is waiting for its moment. Call before dispose() at session end. */
  drainHeld(): Promise<void>;
  dispose(): void;
}

// ── Region ↔ track mapping ───────────────────────────────────────────────────

function regionForTrack(track: Track): OverlayRegion {
  switch (track) {
    case 'verdict':
      return 'verdict';
    case 'rhetoric':
      return 'rhetoric';
    case 'context':
      return 'context';
    default: {
      // Unreachable under the current closed `Track` union (envelope.ts
      // TRACKS). Defensive per §6 rule 6 — a future track must not throw its
      // way onto the broadcast; it just has nowhere to render yet.
      const _exhaustive: never = track;
      return 'verdict';
    }
  }
}

// ── Card text (for lifetime only — see cardLifetimeS in types.ts) ───────────

function rhetoricText(payload: RhetoricFindingPayload): string {
  if (payload.technique === 'gish_gallop') {
    return `Gish gallop: ${payload.claims_per_minute.toFixed(1)} claims per minute, ${Math.round(payload.unsupported_ratio * 100)}% unsupported.`;
  }
  return payload.summary;
}

function textForLifetime(card: OverlayCard): string {
  // What the face shows is what has to be read: the label and the receipt's quote. The page
  // computes its own timer from the same text (public/overlay/overlay.js lifetimeS).
  switch (card.kind) {
    case 'verdict':
      return `${card.claim_label ?? card.payload.claim} ${card.receipt?.quote ?? ''}`;
    case 'rhetoric':
      return card.payload.technique === 'gish_gallop'
        ? rhetoricText(card.payload)
        : `${card.payload.quoted_span.text} ${card.payload.referent_span.text}`;
    case 'context':
      return `${card.face?.label ?? card.payload.topic} ${card.face?.big ?? ''}`;
    case 'correction':
      return `${card.claim_label ?? card.claim} ${card.receipt?.quote ?? ''}`;
  }
}

// ── Composer ──────────────────────────────────────────────────────────────────

export function createOverlayComposer(
  bus: ComposerBusSource,
  policy: ComposerPolicySource,
  options: OverlayComposerOptions = {},
): OverlayComposer {
  const record = options.record ?? null;
  const scheduler: Scheduler = options.scheduler ?? realScheduler;
  const scoreboardSettleMs = options.scoreboardSettleMs ?? DEFAULT_SCOREBOARD_SETTLE_MS;
  const onDefect = options.onDefect ?? (() => {});

  const messageListeners = new Set<(msg: ServerMessage) => void>();
  const unsubscribes: Unsubscribe[] = [];

  // ── Air timing (air-timing.ts) ────────────────────────────────────────────
  //
  // Everything a viewer sees is scheduled through `air`, so a card cleared at media
  // 100 s is not shown until the delayed audience reaches 100 s. With no delay it
  // runs inline, which is why none of the code below needs a "delay off" branch.

  const airOptions = options.airTiming;
  const mediaNow = airOptions?.mediaNow ?? (() => bus.clock?.now() ?? 0);
  if ((airOptions?.delayS ?? 0) > 0 && airOptions?.mediaNow === undefined && bus.clock === undefined) {
    throw new Error('[overlay/composer] airTiming.delayS > 0 needs a media clock (bus.clock or airTiming.mediaNow)');
  }
  const air = createAirTiming({
    delayS: airOptions?.delayS ?? 0,
    ...(airOptions?.leadInS !== undefined ? { leadInS: airOptions.leadInS } : {}),
    mediaNow,
    scheduler,
    ...(airOptions?.onLate ? { onLate: airOptions.onLate } : {}),
    onDefect: (detail) => onDefect(detail),
  });
  let nextTickKey = 1;

  function emit(msg: ServerMessage): void {
    for (const fn of [...messageListeners]) {
      try {
        fn(msg);
      } catch (error) {
        onDefect(`[overlay/composer] message listener threw: ${String(error)}`);
      }
    }
  }

  // ── Card state (bounded — §8) ─────────────────────────────────────────────
  //
  // Every region composer ever writes into (verdict/rhetoric/context — never
  // more than REGION_CAPACITY[region] entries, enforced on every insert) plus
  // one lifetime timer per card. Corrections share the 'verdict' region (see
  // header note by CorrectionCard's mapping below). Nothing else in this file
  // accumulates without bound: scoreboard/poll/layout hold only their latest
  // snapshot, never history.

  interface CardMeta {
    card: OverlayCard;
    region: OverlayRegion;
    timer: SchedulerHandle | null;
    /** Operator pin. While true there is no expiry timer and capacity ignores it. */
    pinned: boolean;
  }

  const cardsByRegion = new Map<OverlayRegion, string[]>();
  const cardMeta = new Map<string, CardMeta>();
  const killedRegions = new Set<OverlayRegion>();
  const numbering = options.numbering ?? new CardNumbering();

  // The scene (producer.scene_changed). Cards are shown only in `live`; every other scene is
  // a slate over the frame. Corrections that came due under a slate wait here for it to lift.
  let scene: Scene = 'live';
  let sessionTitle: string | null = null;
  const deferredCorrections: CorrectionCard[] = [];

  function regionList(region: OverlayRegion): string[] {
    let list = cardsByRegion.get(region);
    if (!list) {
      list = [];
      cardsByRegion.set(region, list);
    }
    return list;
  }

  /** Cancels the timer, drops bookkeeping, no wire message. Callers decide
   *  whether a message accompanies the removal (capacity/expiry: none; veto:
   *  `retract`; kill: the region-level `kill` message, not a per-card one). */
  function removeCardInternal(id: string): void {
    const meta = cardMeta.get(id);
    if (!meta) return;
    meta.timer?.cancel();
    cardMeta.delete(id);
    const list = cardsByRegion.get(meta.region);
    if (list) {
      const idx = list.indexOf(id);
      if (idx >= 0) list.splice(idx, 1);
    }
    if (meta.pinned) refreshLimits(); // the region's limit goes back up
  }

  // ── Per-region limits (pin vs capacity) ─────────────────────────────────────
  //
  // The rule is types.ts `unpinnedLimit`. The page applies the same one; the `limits`
  // message carries the resulting numbers so it never has to re-derive them.

  function pinnedIn(region: OverlayRegion): string | null {
    return (cardsByRegion.get(region) ?? []).find((id) => cardMeta.get(id)?.pinned === true) ?? null;
  }

  /** The one pinned card, in any region (MAX_PINS = 1: the band's worst case is pinned + 1). */
  function pinnedAnywhere(): string | null {
    for (const [id, meta] of cardMeta) if (meta.pinned) return id;
    return null;
  }

  /** What the whole band may show unpinned: the pin takes a slot but never the last one. */
  function popupLimit(): number {
    return unpinnedLimit(POPUP_CAPACITY, pinnedAnywhere() !== null);
  }

  /** A region's own ceiling, also bounded by the band. */
  function unpinnedLimitFor(region: OverlayRegion): number | undefined {
    const capacity = REGION_CAPACITY[region];
    if (capacity === undefined) return undefined;
    return Math.min(unpinnedLimit(capacity, pinnedIn(region) !== null), popupLimit());
  }

  function currentLimits(): LimitsState {
    const unpinned_limit = {} as Record<CardRegion, number>;
    const pinned = {} as Record<CardRegion, string | null>;
    for (const region of CARD_REGIONS) {
      pinned[region] = pinnedIn(region);
      unpinned_limit[region] = unpinnedLimitFor(region) ?? REGION_CAPACITY[region] ?? 1;
    }
    return { unpinned_limit, pinned, popup_limit: popupLimit() };
  }

  let lastLimitsJson = JSON.stringify(currentLimits());

  /** Sends `limits` when the limits or the pins changed since the last one sent. */
  function refreshLimits(): void {
    const limits = currentLimits();
    const json = JSON.stringify(limits);
    if (json === lastLimitsJson) return;
    lastLimitsJson = json;
    emit({ type: 'limits', ...limits });
  }

  /**
   * Silent eviction (the page mirrors it): oldest unpinned first, down to the region's limit,
   * then, across every region, down to the band's. `cardMeta` iterates in insertion order, so
   * "oldest" means the card that has been up longest whatever it is.
   */
  function enforceLimit(region: OverlayRegion): void {
    const limit = unpinnedLimitFor(region);
    if (limit !== undefined) {
      const list = regionList(region);
      for (;;) {
        const unpinned = list.filter((id) => cardMeta.get(id)?.pinned !== true);
        const oldestId = unpinned[0];
        if (unpinned.length <= limit || oldestId === undefined) break;
        removeCardInternal(oldestId);
      }
    }
    for (;;) {
      const unpinned = [...cardMeta].filter(([, m]) => !m.pinned);
      const oldest = unpinned[0];
      if (unpinned.length <= popupLimit() || oldest === undefined) break;
      removeCardInternal(oldest[0]);
    }
  }

  function clearRegionCards(region: OverlayRegion): void {
    const list = cardsByRegion.get(region);
    if (!list) return;
    for (const id of [...list]) removeCardInternal(id);
  }

  /**
   * §5.3 rules 11-13: inserts, schedules its own expiry (rule 11-12, scaled by
   * `cardLifetimeS` — rule 12), and enforces the region's capacity by evicting
   * the oldest entry (rule 13). Eviction is silent — no wire message — per
   * §6 rule 3's reading that region-capacity filtering is the overlay page's
   * own job ("no filtering of its own beyond region capacity"); this map is
   * kept in lock-step purely so a *reconnecting* client's reconciliation
   * snapshot (`getReconcileState`) never exceeds capacity either, and so
   * memory here stays bounded regardless of card volume (§8).
   */
  function insertCard(region: OverlayRegion, card: OverlayCard): void {
    const list = regionList(region);
    const lifetimeMs = Math.round(cardLifetimeS(textForLifetime(card)) * 1000);
    const timer = scheduler.after(lifetimeMs, () => removeCardInternal(card.id));
    cardMeta.set(card.id, { card, region, timer, pinned: false });
    list.push(card.id);

    // A pinned card is never evicted, and while one is up the region's limit for the
    // others is lower (enforceLimit; OverlayComposer.pin). The page mirrors this rule.
    enforceLimit(region);

    emit({ type: 'card', card });
  }

  // ── Operator pin ──────────────────────────────────────────────────────────
  //
  // Not policy-gated, because it cannot cause anything to air: it only stops a card
  // that already cleared the engine from leaving. Corrections are excluded — the page
  // keeps them in their own slot, and a banner that never leaves is not what a pin is for.

  function pin(cardId: string): boolean {
    const meta = cardMeta.get(cardId);
    if (!meta || meta.card.kind === 'correction') return false;
    if (meta.pinned) return true;
    // One pin in the whole band (MAX_PINS): pinning a second card lets the first go (it
    // lingers like any unpin), so the band's worst case is the pin plus one new card.
    const earlier = pinnedAnywhere();
    if (MAX_PINS === 1 && earlier !== null) releasePin(earlier);
    meta.timer?.cancel();
    meta.timer = null;
    meta.pinned = true;
    emit({ type: 'pin', card_id: cardId });
    enforceLimit(meta.region);
    refreshLimits();
    return true;
  }

  function releasePin(cardId: string): void {
    const meta = cardMeta.get(cardId);
    if (!meta) return;
    meta.pinned = false;
    meta.timer = scheduler.after(Math.round(CARD_UNPIN_LINGER_S * 1000), () => removeCardInternal(cardId));
    emit({ type: 'unpin', card_id: cardId });
  }

  function unpin(cardId: string): boolean {
    const meta = cardMeta.get(cardId);
    if (!meta || !meta.pinned) return false;
    releasePin(cardId);
    // The released card now counts as an ordinary one again; a capacity-1 region that has
    // since shown a newer card drops it at once, as the page will on the same message.
    enforceLimit(meta.region);
    refreshLimits();
    return true;
  }

  // ── Publisher marks ───────────────────────────────────────────────────────
  //
  // A card names a host; the pages ask the server for `/marks/<host>`. Warming starts that
  // fetch now, in the background, so by the time the delayed audience reaches the card the
  // image is on disk. Nothing here waits, and a card never depends on it.

  function hostFallback(url: string): string | null {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  function warmMarks(...hosts: Array<string | null | undefined>): void {
    if (!options.marks) return;
    for (const host of hosts) if (host) options.marks.warm(host);
  }

  // ── §4: policy-engine-cleared cards ──────────────────────────────────────

  function cardFromAirInstruction(instr: AirInstruction): OverlayCard | null {
    const event = instr.event;
    switch (event.type) {
      case 'verdict': {
        const payload = event.payload as VerdictPayload;
        const card: VerdictCard = {
          kind: 'verdict',
          id: event.id,
          short_id: numbering.assign(event.id),
          payload,
          marked: instr.marked,
          panel_outcome: payload.panel.outcome,
          media_ts: event.media_ts,
          claim_label: claimLabelFor(payload.claim, payload.claim_label),
          receipt: receiptFor(payload.claim, payload.sources, options.marks),
          ...(payload.prior_check ? { prior_check_host: options.marks?.hostOf(payload.prior_check.url) ?? hostFallback(payload.prior_check.url) } : {}),
        };
        warmMarks(card.receipt?.host, card.prior_check_host);
        return card;
      }
      case 'rhetoric.finding': {
        const payload = event.payload as RhetoricFindingPayload;
        const card: RhetoricCard = {
          kind: 'rhetoric',
          id: event.id,
          payload,
          marked: instr.marked,
          media_ts: event.media_ts,
        };
        return card;
      }
      case 'context.bubble': {
        const payload = event.payload as ContextBubblePayload;
        const card: ContextCard = {
          kind: 'context',
          id: event.id,
          payload,
          marked: instr.marked,
          media_ts: event.media_ts,
          face: historyFace(payload, options.marks),
        };
        warmMarks(card.face?.host);
        return card;
      }
      default:
        // §6 rule 6: a future airable event type must not break the overlay.
        onDefect(`[overlay/composer] onAir delivered an unmapped event type: ${String((event as { type: unknown }).type)}`);
        return null;
    }
  }

  /**
   * Shows `card` when the audience reaches `anchorMediaTs` (immediately when there is
   * no delay or the moment has passed). `tag` is the envelope event id the card is
   * about, so the scoreboard can leave out what has not been shown yet.
   */
  function airCard(region: OverlayRegion, card: OverlayCard, tag: string, anchorMediaTs: number): void {
    air.schedule({
      key: card.id,
      kind: 'card',
      region,
      tag,
      anchorMediaTs,
      run: () => {
        // The audience has reached this card's moment. If a slate is covering the frame
        // they will not see it, so it does not go out (see applyScene).
        if (scene !== 'live') {
          withhold(card);
          return;
        }
        // Who the card names is settled NOW, from the bindings as they are when the audience
        // reaches it, not as they were when it was cleared: a voice may have been moved while it waited.
        insertCard(region, retarget(card).card);
        // The decision event refreshed the scoreboard when it was emitted, but the
        // tally leaves out pending items — so re-read now that this one is visible.
        if (air.enabled) scheduleScoreboardRefresh();
      },
    });
  }

  /**
   * A card due under a slate. A policy-cleared card is handed back so the record can say the
   * audience never saw it (`onWithheld`); it is NOT queued for later, because by the time the
   * slate lifts it is about a moment the audience has passed. A correction is different: it
   * restates something the audience was told, so it waits for the slate to lift.
   */
  function withhold(card: OverlayCard): void {
    if (card.kind === 'correction') {
      deferredCorrections.push(card);
      return;
    }
    options.onWithheld?.({ id: card.id, scene });
  }

  unsubscribes.push(
    policy.onAir((instr) => {
      const card = cardFromAirInstruction(instr);
      if (!card) return;
      airCard(regionForTrack(instr.track), card, instr.event.id, instr.event.media_ts);
    }),
  );

  // §5.10: veto → `retract`. Kill-driven removals also arrive here (policy
  // engine notifies onRetract for every card cleared by killTrack/killAll)
  // but are handled by the region-level kill path below, driven independently
  // off the durable bus events rather than this per-card notification — see
  // that section's header for why (rule 33).
  unsubscribes.push(
    policy.onRetract((instr) => {
      // A veto or kill that lands while the card is still waiting for its moment
      // removes it before any viewer sees it — nothing is on screen, so no `retract`.
      air.cancel(instr.target_id);
      if (instr.reason === 'killed') {
        // Idempotent: the kill handler already cleared the region. This just
        // keeps bookkeeping consistent if ever invoked out of that order.
        removeCardInternal(instr.target_id);
        return;
      }
      const hadCard = cardMeta.has(instr.target_id);
      removeCardInternal(instr.target_id);
      // §7 edge case "veto for a card already expired": no-op on screen —
      // only send `retract` when there was something on screen to retract.
      if (hadCard) {
        emit({ type: 'retract', card_id: instr.target_id, reason: 'vetoed' });
      }
      scheduleScoreboardRefresh();
      clearPollIfVetoed(instr.target_id);
    }),
  );

  // ── §5.11: kill states ────────────────────────────────────────────────────
  //
  // Rule 33: "kill rendering must not depend on any track being healthy." This
  // is why the `kill`/`revive` wire messages are driven straight off the
  // durable `producer.track_killed` / `producer.killed_all` /
  // `producer.track_revived` bus events, not off `onRetract` or
  // `policy.onScreen()` — those only fire once per *currently displayed* card,
  // so a track with nothing on screen (silent, or never aired anything) would
  // never produce a `kill` message on that path. The handlers below read
  // nothing from the policy engine or from any track: they unconditionally
  // clear this module's own region state and emit — a track that has never
  // aired anything, or one whose listeners are broken, still kills cleanly.

  unsubscribes.push(
    bus.on('producer.track_killed', (evt) => {
      const region = regionForTrack(evt.payload.track);
      killedRegions.add(region);
      clearRegionCards(region);
      air.cancelWhere((e) => e.kind === 'card' && e.region === region);
      emit({ type: 'kill', region });
    }),
  );

  unsubscribes.push(
    bus.on('producer.killed_all', () => {
      for (const region of ['verdict', 'rhetoric', 'context'] as const) {
        killedRegions.add(region);
        clearRegionCards(region);
      }
      air.cancelWhere((e) => e.kind === 'card');
      emit({ type: 'kill', region: 'all' });
    }),
  );

  unsubscribes.push(
    bus.on('producer.track_revived', (evt) => {
      const region = regionForTrack(evt.payload.track);
      killedRegions.delete(region);
      emit({ type: 'revive', region });
    }),
  );

  // ── Corrections ───────────────────────────────────────────────────────────
  //
  // Not policy-engine-gated: `verdict.corrected` (envelope.ts) documents that
  // a correction is "an affirmative restatement," not a fresh claim the
  // engine needs to score. It goes straight from the bus to a CorrectionCard.
  // Mapped into the 'verdict' region (capacity 3, same eviction rule) since it
  // concerns a verdict and OverlayRegion has no dedicated 'correction' region
  // — see types.ts, which this file must not edit.

  function findVerdictEvent(targetId: string): Envelope<'verdict'> | undefined {
    if (!record) return undefined;
    const events = record.getEvents(bus.sessionId, { type: 'verdict' });
    return events.find((e): e is Envelope<'verdict'> => e.type === 'verdict' && e.id === targetId);
  }

  function claimTextFor(targetId: string, context: string): string {
    const original = findVerdictEvent(targetId);
    if (!original) {
      onDefect(`[overlay/composer] ${context} referenced verdict ${targetId}, not found in the record — dangling reference`);
      return '';
    }
    return original.payload.claim;
  }

  /** The original card's number, so the correction can say "Correcting #14". Absent when
   *  the original never aired (nothing numbered it). */
  function originalNumber(targetId: string): { original_short_id?: number } {
    const n = numbering.numberOf(targetId);
    return n === undefined ? {} : { original_short_id: n };
  }

  unsubscribes.push(
    bus.on('verdict.corrected', (evt) => {
      const payload = evt.payload;
      const claim = claimTextFor(payload.target_id, 'verdict.corrected');
      const card: CorrectionCard = {
        kind: 'correction',
        id: newId('event', Date.now()),
        target_id: payload.target_id,
        claim,
        claim_label: claimLabelFor(claim, findVerdictEvent(payload.target_id)?.payload.claim_label),
        receipt: receiptFor(claim, payload.sources, options.marks),
        from_verdict: payload.from_verdict,
        to_verdict: payload.to_verdict,
        explanation: payload.explanation,
        sources: payload.sources,
        corrected_by: payload.corrected_by,
        original_media_ts: payload.original_media_ts,
        ...originalNumber(payload.target_id),
        media_ts: evt.media_ts,
      };
      warmMarks(card.receipt?.host);
      // Held like any other card. If the verdict it corrects is itself still waiting,
      // both stay in order (original at its moment, correction at its own): the
      // audience sees what the system said and then that it was wrong, which is what
      // the record and the scoreboard also say.
      airCard('verdict', card, evt.id, evt.media_ts);
      scheduleScoreboardRefresh();
    }),
  );

  // ── §5.5: scoreboard ──────────────────────────────────────────────────────
  //
  // Rule 18 / the record's own docs (session-record/views.ts computeScoreboard):
  // a veto decrements because the *decision* fold there drops anything not
  // finally aired/aired_marked, and a correction moves the tally because the
  // *correction* fold there swaps in the corrected verdict. This file does
  // not reimplement either rule — it only decides *when* to re-read the view
  // and *whether* the result changed enough to push.

  let lastScoreboardJson: string | null = null;
  let scoreboardRefreshPending = false;
  let scoreboardTimer: SchedulerHandle | null = null;

  /**
   * The tally must not run ahead of the video: a verdict whose card is still waiting
   * for its moment has a decision in the record already, and counting it would show
   * the score change before the audience has heard the claim. Dropping the waiting
   * items' decision (and, for a correction, the correction itself) from the events
   * handed to the view gives exactly "what has been shown".
   */
  function withoutWaitingItems(events: Envelope[]): Envelope[] {
    const waiting = new Set<string>();
    air.forEachPending((e) => {
      if (e.tag !== undefined) waiting.add(e.tag);
    });
    if (waiting.size === 0) return events;
    return events.filter((e) => {
      if (waiting.has(e.id)) return false;
      return !(e.type === 'decision' && waiting.has((e.payload as { target_id: string }).target_id));
    });
  }

  function currentScoreboardWire(): ScoreboardWire[] | null {
    if (!record) return null;
    const state = computeScoreboard(bus.sessionId, withoutWaitingItems(record.getEvents(bus.sessionId)));
    return state.tallies.map((t) => {
      const headline = tallyHeadline(t);
      return {
        roster_id: t.roster_id,
        label: t.label,
        off_roster: t.off_roster,
        counts: t.counts,
        total: t.total,
        checked: headline.checked,
        held_up: headline.held_up,
        did_not_hold_up: headline.did_not_hold_up,
        provisional: headline.provisional,
        unrated: t.unrated,
        marks: t.marks.map((m) => ({
          card_number: numbering.numberOf(m.event_id) ?? null,
          state: m.state,
          verdict: m.verdict,
          split: m.split,
        })),
        corrections: t.corrections,
        retractions: t.retractions,
      };
    });
  }

  function refreshScoreboardNow(): void {
    const tallies = currentScoreboardWire();
    if (tallies === null) return;
    const json = JSON.stringify(tallies);
    if (json === lastScoreboardJson) return;
    lastScoreboardJson = json;
    emit({ type: 'scoreboard', tallies });
  }

  function scheduleScoreboardRefresh(): void {
    if (!record || scoreboardRefreshPending) return;
    scoreboardRefreshPending = true;
    scoreboardTimer = scheduler.after(scoreboardSettleMs, () => {
      scoreboardRefreshPending = false;
      scoreboardTimer = null;
      refreshScoreboardNow();
    });
  }

  unsubscribes.push(
    bus.on('decision', (evt) => {
      if (evt.payload.track !== 'verdict') return;
      scheduleScoreboardRefresh();
    }),
  );

  // An unrated claim moves the per-speaker `unrated` count, not any verdict count.
  unsubscribes.push(bus.on('claim.unrated', () => scheduleScoreboardRefresh()));

  // ── §6 rule 5 / acceptance 13: relabel ───────────────────────────────────

  const rosterById = new Map<string, RosterEntry>();

  unsubscribes.push(
    bus.on('session.created', (evt) => {
      for (const entry of evt.payload.roster) rosterById.set(entry.id, entry);
      sessionTitle = evt.payload.title;
    }),
  );

  // ── Who a card names follows the VOICE ────────────────────────────────────
  //
  // The page used to be told "everything labelled `from_roster_id` is now `label`". That is
  // keyed by the entry a voice just LEFT, and it breaks as soon as bindings move more than
  // once: after a swap (two events), or a move that frees an entry a different voice then
  // takes, cards of both voices carry the same roster id and one message relabels the wrong
  // set. Now each card is traced to the voice that spoke its source utterances, and its
  // speaker is recomputed from the bindings as they stand — the same rule the scoreboard
  // applies (record/views.ts: every `speaker.reassigned` covering the line, replayed over the
  // utterance's original attribution; verdict/attribution.ts `claimSpeaker`), so a card and
  // the tally cannot name different people. The page is told per card and slot.
  //
  // A card with nothing to trace (no source utterances in the index), or whose voices have
  // never been reassigned, keeps the attribution it was cleared with. A claim-rate card is a
  // count with no utterances behind it and never follows a voice.
  //
  // A guessed name is never shown (owner, 2026-10-14). A slot whose voice is known only by
  // speaking order — no name cue, no producer — airs with no name (`unnamed`), on time, and
  // is named in place when a cue or the producer confirms the voice. A history bubble names
  // who it is ABOUT, not who spoke, so it does not follow a voice; its subject is hidden only
  // while a voice holds that person's entry on order alone, because the topic reader saw that
  // guessed name on the transcript lines it read.

  /** Recent utterances' voice and original attribution: enough to trace a card's sources. */
  const UTTERANCE_INDEX_MAX = 4000;
  const utteranceVoices = new Map<
    string,
    { diarization_id: number; roster_id: string | null; media_ts: number; basis: string | undefined }
  >();
  /** Every `speaker.reassigned` and `speaker.confirmed` so far, replayed per line — what the scoreboard's replay uses. */
  const reassignedVoices = new SpeakerCorrections();
  /** Each voice's binding as it stands now, and whether it rests on more than speaking order. */
  const voiceNow = new Map<number, { roster_id: string | null; named: boolean }>();
  /** A history bubble's subject as the context track named it, kept while its face may hide it. */
  const subjectOf = new Map<string, string>();

  unsubscribes.push(
    bus.on('utterance', (evt) => {
      const s = evt.payload.speaker;
      utteranceVoices.set(evt.id, {
        diarization_id: s.diarization_id,
        roster_id: s.roster_id,
        media_ts: evt.payload.media_ts_start,
        basis: s.basis,
      });
      if (utteranceVoices.size > UTTERANCE_INDEX_MAX) {
        const oldest = utteranceVoices.keys().next().value;
        if (oldest !== undefined) utteranceVoices.delete(oldest);
      }
      // A voice newly heard (or heard on a new basis) can change whether a bubble's subject is
      // a guess: re-read only then.
      const named = s.roster_id !== null && basisNames(s.basis);
      const was = voiceNow.get(s.diarization_id);
      if (was?.roster_id === s.roster_id && was.named === named) return;
      voiceNow.set(s.diarization_id, { roster_id: s.roster_id, named });
      relabelOnScreen();
    }),
  );

  /**
   * Who a slot traced to `sourceIds` names now: the roster id, null when the claim's speaker is
   * known only by speaking order (shown unnamed), or `undefined` when the sources cannot be
   * traced or nothing has corrected or confirmed them and every one is named (the attribution
   * the card was cleared with stands).
   */
  function speakerFromVoices(sourceIds: readonly string[]): { roster_id: string | null; unnamed: boolean } | undefined {
    const finals: LineSpeaker[] = [];
    let anyCovered = false;
    for (const id of sourceIds) {
      const voice = utteranceVoices.get(id);
      if (voice === undefined) continue;
      if (reassignedVoices.covers(voice.diarization_id, voice.media_ts)) anyCovered = true;
      finals.push(reassignedVoices.line(voice.diarization_id, voice.media_ts, voice));
    }
    if (finals.length === 0) return undefined;
    const picked = claimSpeaker(finals.map((f) => f.roster_id));
    if (picked !== null && !claimNamed(picked, finals)) return { roster_id: null, unnamed: true };
    return anyCovered ? { roster_id: picked, unnamed: false } : undefined;
  }

  /** A bubble's subject is a guess while a voice holds that person's entry on speaking order alone. */
  function subjectGuessed(rosterId: string): boolean {
    for (const v of voiceNow.values()) if (v.roster_id === rosterId && !v.named) return true;
    return false;
  }

  /** The named people on a card that trace to a voice: slot, what it names now, and whether that is shown. */
  function slotsOf(card: OverlayCard): Array<{ slot: CardSlot; now: { roster_id: string | null; unnamed: boolean } | undefined; current: string | null }> {
    const shown = (slot: CardSlot) => !(card.kind !== 'correction' && card.unnamed?.includes(slot));
    if (card.kind === 'verdict') {
      return [{ slot: 'speaker', now: speakerFromVoices(card.payload.source_utterance_ids ?? []), current: card.payload.speaker_roster_id }];
    }
    if (card.kind === 'rhetoric' && card.payload.technique !== 'gish_gallop') {
      const p = card.payload;
      return [
        { slot: 'speaker', now: speakerFromVoices([p.quoted_span.event_id]), current: p.speaker_roster_id },
        { slot: 'target', now: speakerFromVoices([p.referent_span.event_id]), current: p.target_roster_id },
      ];
    }
    if (card.kind === 'context' && card.payload.kind === 'record_context') {
      const subject = subjectOf.get(card.id) ?? card.payload.subject_roster_id;
      if (subject === null) return [];
      subjectOf.set(card.id, subject);
      const guessed = subjectGuessed(subject);
      // Shown as named and still named: nothing to say (the subject is not traced to lines).
      if (!guessed && shown('subject')) return [];
      return [{ slot: 'subject', now: guessed ? { roster_id: null, unnamed: true } : { roster_id: subject, unnamed: false }, current: card.payload.subject_roster_id }];
    }
    return [];
  }

  type SlotChange = { slot: CardSlot; roster_id: string | null; unnamed: boolean };

  /** The card as the current bindings say it should read, and what changed. Never mutates `card`. */
  function retarget(card: OverlayCard): { card: OverlayCard; changes: SlotChange[] } {
    if (card.kind === 'correction') return { card, changes: [] };
    const changes: SlotChange[] = [];
    const wasUnnamed = new Set(card.unnamed ?? []);
    for (const { slot, now, current } of slotsOf(card)) {
      if (now === undefined) continue;
      if (now.roster_id !== current || now.unnamed !== wasUnnamed.has(slot)) changes.push({ slot, ...now });
    }
    if (changes.length === 0) return { card, changes };

    const unnamed = new Set(wasUnnamed);
    for (const c of changes) {
      if (c.unnamed) unnamed.add(c.slot);
      else unnamed.delete(c.slot);
    }
    const marks = unnamed.size > 0 ? { unnamed: [...unnamed] } : {};
    if (card.kind === 'verdict') {
      const speaker = changes.find((c) => c.slot === 'speaker')!;
      const { unnamed: _drop, ...rest } = card;
      return { card: { ...rest, ...marks, payload: { ...card.payload, speaker_roster_id: speaker.roster_id } }, changes };
    }
    if (card.kind === 'rhetoric' && card.payload.technique !== 'gish_gallop') {
      const payload = { ...card.payload };
      for (const c of changes) {
        if (c.slot === 'speaker') payload.speaker_roster_id = c.roster_id;
        else payload.target_roster_id = c.roster_id;
      }
      const { unnamed: _drop, ...rest } = card;
      return { card: { ...rest, ...marks, payload }, changes };
    }
    if (card.kind === 'context') {
      const subject = changes.find((c) => c.slot === 'subject')!;
      const { unnamed: _drop, ...rest } = card;
      return { card: { ...rest, ...marks, payload: { ...card.payload, subject_roster_id: subject.roster_id } }, changes };
    }
    return { card, changes: [] };
  }

  function labelFor(rosterId: string | null): string {
    return rosterId !== null ? (rosterById.get(rosterId)?.name ?? GENERIC_SPEAKER_LABEL) : GENERIC_SPEAKER_LABEL;
  }

  /**
   * Cards still waiting for their moment are corrected when they are released (airCard); the
   * ones on screen are corrected in place, and in the snapshot a reconnecting page gets.
   */
  function relabelOnScreen(): void {
    for (const meta of cardMeta.values()) {
      const { card, changes } = retarget(meta.card);
      if (changes.length === 0) continue;
      meta.card = card;
      for (const change of changes) {
        emit(
          change.unnamed
            ? { type: 'relabel_card', card_id: card.id, slot: change.slot, roster_id: null, label: '', unnamed: true }
            : { type: 'relabel_card', card_id: card.id, slot: change.slot, roster_id: change.roster_id, label: labelFor(change.roster_id) },
        );
      }
    }
  }

  unsubscribes.push(
    bus.on('speaker.reassigned', (evt) => {
      reassignedVoices.apply(evt.payload);
      const p = evt.payload;
      voiceNow.set(p.diarization_id, { roster_id: p.to_roster_id, named: p.to_roster_id !== null && p.displaced !== true });
      relabelOnScreen();
      // The tally is recomputed from the record, which follows the voice too: it moves.
      scheduleScoreboardRefresh();
    }),
  );

  unsubscribes.push(
    bus.on('speaker.confirmed', (evt) => {
      reassignedVoices.confirm(evt.payload);
      voiceNow.set(evt.payload.diarization_id, { roster_id: evt.payload.roster_id, named: true });
      // A name that was hidden as a guess is now shown, on the cards and in the tally.
      relabelOnScreen();
      scheduleScoreboardRefresh();
    }),
  );

  // ── §5.9: transcript ticker ───────────────────────────────────────────────
  //
  // Two sources for one wire shape: the interim channel (unstable, always
  // unmarked) and the finalized `utterance` event (carries the real
  // `suppressed` flag once the confidence gate has run — §5.9 rule 28).

  // Delayed like everything else: a transcript line for words the delayed audience
  // has not yet heard would spoil them. An interim has no media position of its own
  // (it is "what is being said now"), so it is anchored on the clock at arrival; a
  // final is anchored on the END of the utterance, so the line that replaces an
  // interim is released after that interim's last update, never before. The lane
  // keeps the order regardless.

  unsubscribes.push(
    bus.onInterim((t) => {
      air.schedule({
        key: `tick:${nextTickKey++}`,
        kind: 'ticker',
        lane: 'ticker',
        anchorMediaTs: mediaNow(),
        run: () => emit({ type: 'ticker', text: t.text, speaker_label: t.speaker_label, suppressed: false }),
      });
    }),
  );

  unsubscribes.push(
    bus.on('utterance', (evt) => {
      air.schedule({
        key: `tick:${nextTickKey++}`,
        kind: 'ticker',
        lane: 'ticker',
        anchorMediaTs: evt.payload.media_ts_end,
        run: () => {
          // Named as the bindings stand when the audience reaches the line: a guessed name is
          // never shown, and one confirmed while the line waited is.
          const s = evt.payload.speaker;
          const line = reassignedVoices.line(s.diarization_id, evt.payload.media_ts_start, s);
          emit({
            type: 'ticker',
            text: evt.payload.text,
            speaker_label: line.named ? labelFor(line.roster_id) : '',
            suppressed: evt.payload.suppressed,
          });
        },
      });
    }),
  );

  // ── §5.7: live research feed ──────────────────────────────────────────────
  //
  // Delayed too: "checking claim X" shown before the audience hears X gives the
  // answer away.

  unsubscribes.push(
    bus.on('pipeline.stage', (evt) => {
      air.schedule({
        key: `research:${nextTickKey++}`,
        kind: 'research',
        lane: 'research',
        anchorMediaTs: evt.media_ts,
        run: () =>
          emit({ type: 'research', track: evt.payload.track, stage: evt.payload.stage, detail: evt.payload.detail }),
      });
    }),
  );

  // ── §5.8: poll strip ──────────────────────────────────────────────────────

  let currentPollClaimEventId: string | null = null;
  let currentPollWire: PollWire = { phase: 'cleared' };

  function setPoll(wire: PollWire): void {
    currentPollWire = wire;
    emit({ type: 'poll', state: wire });
  }

  unsubscribes.push(
    bus.on('poll.opened', (evt) => {
      currentPollClaimEventId = evt.payload.claim_event_id;
      setPoll({
        phase: 'open',
        claim_text: claimTextFor(evt.payload.claim_event_id, 'poll.opened'),
        closes_in_s: evt.payload.duration_s,
      });
    }),
  );

  unsubscribes.push(
    bus.on('poll.closed', (evt) => {
      // §5.8 rule 25-26: split, then the verdict reveal as the payoff beat.
      // Both values already exist on one `poll.closed` event; this module
      // sends them as two messages back to back and leaves the pacing of the
      // reveal animation to the page.
      setPoll({ phase: 'closed', votes: evt.payload.votes, audience_answer: evt.payload.audience_answer });
      setPoll({ phase: 'revealed', verdict: evt.payload.verdict, audience_correct: evt.payload.audience_correct });
    }),
  );

  function clearPollIfVetoed(targetId: string): void {
    // §7 edge case: "Poll open when a veto cancels it → Clear the poll strip
    // immediately."
    if (currentPollClaimEventId !== targetId) return;
    currentPollClaimEventId = null;
    setPoll({ phase: 'cleared' });
  }

  // ── Session end ───────────────────────────────────────────────────────────

  let lastAudienceScore: { correct: number; total: number; percentage: number } | null = null;

  unsubscribes.push(
    bus.on('audience.score', (evt) => {
      lastAudienceScore = evt.payload;
    }),
  );

  unsubscribes.push(
    bus.on('session.ended', (evt) => {
      // §7 "session ends with cards on screen": this module does not force
      // anything off screen — cards keep their own already-scheduled expiry
      // timers and leave on their own; this just appends the summary.
      // Behind the last ticker line, at the moment the delayed audience reaches the end.
      air.schedule({
        key: `end:${nextTickKey++}`,
        kind: 'end',
        lane: 'ticker',
        anchorMediaTs: evt.media_ts,
        run: () => emit({ type: 'session_end', score: lastAudienceScore }),
      });
    }),
  );

  // ── Scenes ────────────────────────────────────────────────────────────────
  //
  // `producer.scene_changed` (docs/event-vocabulary.md). Analysis, the record, the ticker,
  // the research feed and the scoreboard all carry on in every scene; only CARDS depend on
  // it. Anything but `live` is a slate over the frame, so leaving `live` clears every card
  // (and pin) and cards that come due meanwhile are withheld (`withhold`).
  //
  // Timing. An operator's change takes effect at once: it is about what the channel shows
  // now. The automatic recap at session end is about a moment in the debate, so it is
  // air-timed like the final ticker line — a viewer 45 s behind must not see the recap while
  // the last claims are still to come — and it switches the state only when it runs, so
  // cards still waiting for their moment are not withheld by a slate that has not yet risen.

  function recapWire(): RecapWire {
    return { title: sessionTitle, tallies: currentScoreboardWire() ?? [], audience_score: lastAudienceScore };
  }

  function applyScene(next: Scene): void {
    if (next === scene) return;
    const previous = scene;
    scene = next;
    if (next !== 'live') {
      for (const region of CARD_REGIONS) clearRegionCards(region);
    }
    emit({ type: 'scene', scene: next, previous, ...(next === 'recap' ? { recap: recapWire() } : {}) });
    if (next === 'live') {
      for (const card of deferredCorrections.splice(0)) insertCard('verdict', card);
    }
    scheduleScoreboardRefresh();
  }

  unsubscribes.push(
    bus.on('producer.scene_changed', (evt) => {
      const next = evt.payload.scene;
      if (!evt.payload.auto) return applyScene(next);
      air.schedule({
        key: `scene:${nextTickKey++}`,
        kind: 'end',
        lane: 'ticker',
        anchorMediaTs: evt.media_ts,
        run: () => applyScene(next),
      });
    }),
  );

  // ── Layout ────────────────────────────────────────────────────────────────

  let layoutMode: LayoutMode = 'solo';

  function setLayoutMode(mode: LayoutMode): void {
    if (mode === layoutMode) return;
    layoutMode = mode;
    emit({ type: 'layout', mode });
  }

  // ── Facade ────────────────────────────────────────────────────────────────

  return {
    onMessage(fn) {
      messageListeners.add(fn);
      return () => messageListeners.delete(fn);
    },
    getReconcileState(): OverlayReconcileState {
      // Oldest first across every region (the band's eviction is by age, so a replay in
      // region order would evict the wrong card). A pin has to survive a reconnect, or the
      // page that reconnects mid-talk would drop the card the streamer is describing: it
      // rides on the replayed card so the overlay server's reconcile loop needs no change.
      const cards: OverlayCard[] = [];
      for (const meta of cardMeta.values()) {
        cards.push(meta.pinned && meta.card.kind !== 'correction' ? { ...meta.card, pinned: true } : meta.card);
      }
      return {
        session_id: bus.sessionId,
        layout: layoutMode,
        cards,
        killed_regions: [...killedRegions],
        scoreboard: currentScoreboardWire(),
        poll: currentPollWire,
        scene,
        recap: scene === 'recap' ? recapWire() : null,
        limits: currentLimits(),
      };
    },
    setLayoutMode,
    activeCardCount() {
      return cardMeta.size;
    },
    pin,
    unpin,
    scene: () => scene,
    regionLimits: currentLimits,
    pinnedIds() {
      return [...cardMeta.values()].filter((m) => m.pinned).map((m) => m.card.id);
    },
    isActive(cardId) {
      return cardMeta.has(cardId);
    },
    airTimingStats: () => air.stats(),
    queuedCards() {
      const now = mediaNow();
      return air
        .pending()
        // A policy-cleared card is keyed by its event id, which is also its tag; a
        // correction card has its own id and carries the corrected verdict as its tag.
        .filter((e) => e.kind === 'card' && e.tag === e.key)
        .map((e) => ({ id: e.key, airs_in_s: Math.max(0, e.releaseAtMediaTs - now) }));
    },
    isWaiting: (id) => air.isPending(id),
    drainHeld: () => air.drain(),
    dispose() {
      for (const off of unsubscribes) off();
      unsubscribes.length = 0;
      air.dispose();
      // A refresh still waiting would read the record after it has been closed.
      scoreboardTimer?.cancel();
      scoreboardTimer = null;
      deferredCorrections.length = 0;
      for (const meta of cardMeta.values()) meta.timer?.cancel();
      cardMeta.clear();
      cardsByRegion.clear();
      messageListeners.clear();
    },
  };
}

// ── Non-goals ─────────────────────────────────────────────────────────────────
//
// This module renders nothing (no DOM, no HTML, no animation) and decides
// nothing (§6 rule 3: airing/suppression is entirely the policy engine's call;
// this file only maps what already cleared into wire shapes). It makes no model
// calls (PRD §9). It does not talk to OBS, Twitch, or the operator console —
// server.ts is the only thing downstream of it.
