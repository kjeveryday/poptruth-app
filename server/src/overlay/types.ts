// ── Broadcast overlay — wire protocol ─────────────────────────────────────────
//
// The overlay is a full-frame page loaded as an OBS Browser Source. It renders and
// it animates. It makes NO decisions — what appears has already been cleared by the
// policy engine, and the overlay applies no filtering of its own beyond region
// capacity (§6 rule 3).
//
// Everything below the line is what crosses the WebSocket. The page never sees the
// raw event bus: it sees instructions that have already passed the policy engine, so
// there is no path by which a suppressed item reaches the screen.

import type {
  ContextBubblePayload,
  CorrectionAuthor,
  MediaTs,
  RhetoricFindingPayload,
  Scene,
  SourceRef,
  Verdict,
  VerdictPayload,
} from '../core/envelope.ts';
import type { PanelOutcome } from '../core/envelope.ts';

// ── Layout ────────────────────────────────────────────────────────────────────

/** §5.1 rule 5: arrives over the socket; the page recomposes rather than leaving a
 *  hole where the video was. */
export type LayoutMode = 'solo' | 'companion';

/**
 * §5.1 rule 4 regions, plus the rhetoric region added by decision on 2026-07-31.
 *
 * Rhetoric was originally unlisted, which left findings sharing the 3-card verdict
 * capacity — meaning a rhetoric finding could push a fact-check off air. It now has
 * its own region and its own capacity, so the two never compete.
 */
export type OverlayRegion =
  | 'verdict'
  | 'rhetoric'
  | 'context'
  | 'scoreboard'
  | 'ticker'
  | 'research'
  | 'poll'
  | 'avatar';

/**
 * Per-region ceilings. Since the owner's layout override (2026-10-13) every pop-up shares ONE
 * band in the lower-middle of the frame, two slots wide (public/overlay), so these are
 * ceilings inside a combined cap — see `POPUP_CAPACITY`. Region names stay because kill /
 * revive and the `limits` message are per track.
 */
export const REGION_CAPACITY: Partial<Record<OverlayRegion, number>> = {
  verdict: 2,
  rhetoric: 1,
  context: 1,
};

/**
 * How many pop-ups (verdict, correction, rhetoric, claim-rate, history, all kinds together)
 * the band shows at once: two slots side by side, 590 px each, at 1920x1080. This is the
 * number the page can physically hold. With a pin it is `unpinnedLimit(POPUP_CAPACITY, true)`
 * = 1 unpinned card beside the pinned one, so the worst case is still two cards: a pin can
 * never push a third card into the frame or stop a new card appearing.
 */
export const POPUP_CAPACITY = 2;

/** Cards the operator may keep up at once, across all regions. One, so the worst case above holds. */
export const MAX_PINS = 1;

/** The regions that hold cards, in the order they are listed everywhere. */
export const CARD_REGIONS = ['verdict', 'rhetoric', 'context'] as const;
export type CardRegion = (typeof CARD_REGIONS)[number];

/**
 * How many UNPINNED cards a region shows. A pin is an operator keeping one card up, at most
 * one per region; while it is up the region gives it a slot, so the others have
 * `capacity - 1` — but never fewer than one, or a freshly cleared card could fail to appear.
 * (For a capacity-1 region that means one pinned plus one new card: two. The page must have
 * room for that.) The composer and the page apply this same rule; the composer also sends the
 * resulting numbers in a `limits` message so the page need not re-derive them.
 */
export function unpinnedLimit(capacity: number, hasPin: boolean): number {
  return hasPin ? Math.max(1, capacity - 1) : capacity;
}

/** How many cards the band may hold in the worst case: the unpinned limit plus the pin. */
export function bandWorstCase(): number {
  return unpinnedLimit(POPUP_CAPACITY, true) + MAX_PINS;
}

// ── Cards ─────────────────────────────────────────────────────────────────────

export interface VerdictCard {
  kind: 'verdict';
  id: string;
  /** §5.4 rule 15: the card number, matching the chat bot, so a viewer can type
   *  `!sources 14`. One numbering for the card, the log page and chat (core/card-number.ts). */
  short_id: number;
  payload: VerdictPayload;
  /** §5.2 rule 9: the uncertainty band, rendered as visibly provisional. */
  marked: boolean;
  /** §5.2 rule 8: `split` gets a treatment showing the disagreement rather than a
   *  single verdict badge. */
  panel_outcome: PanelOutcome;
  media_ts: MediaTs;
  /** What the card face shows (the page never shows `payload.explanation`): the 3-6 word
   *  label, tidied, with the code fallback when the model gave none. Always sent by the
   *  composer; optional so a sender that predates it (an older server) still renders. */
  claim_label?: string;
  /** The receipt: the first source that carries a verified quote, else the first source. */
  receipt?: ReceiptWire | null;
  /** The publisher mark host for `prior_check.url`, when it can have one. */
  prior_check_host?: string | null;
  /** Set only on a replayed card (reconnect) whose operator pin is still in force. */
  /** People on this card shown with no name (their slot's roster id is null): see `CardSlot`. */
  unnamed?: CardSlot[];
  pinned?: true;
}

/**
 * A source's own words on a card. `quote` is a verbatim substring of the verified quote,
 * cut to a short window around `highlight` when the quote is long (an ellipsis marks each
 * cut). `highlight` is mechanical (core/quote-highlight.ts): a number that appears in both
 * the claim and the quote, never a model's choice; offsets index `quote` as sent.
 */
export interface ReceiptWire {
  publisher: string;
  /** "Jan 2026" style, from the source's `published`, or null. */
  date: string | null;
  quote: string | null;
  highlight: { start: number; end: number } | null;
  /** Host for `/marks/<host>`, or null when no mark can exist (not a public name, or blocked). */
  host: string | null;
  /** `quote` is the source's headline, not a passage of its text. Present only when true. */
  headline?: true;
}

export interface RhetoricCard {
  kind: 'rhetoric';
  id: string;
  payload: RhetoricFindingPayload;
  marked: boolean;
  media_ts: MediaTs;
  /** People on this card shown with no name (their slot's roster id is null): see `CardSlot`. */
  unnamed?: CardSlot[];
  pinned?: true;
}

/**
 * What a history bubble shows: the number leads. `big` is taken mechanically from the
 * bubble's own headline or detail (a year range, an amount, a percentage, a year, a count)
 * and only when it also appears in the text it came from; null when there is none, and the
 * page then leads with the label.
 */
export interface HistoryFace {
  big: string | null;
  /** At most four words: the context track's `topic`. */
  label: string;
  /** Glyph id suffix (`bus`, `anchor`) when the topic names one, else null. */
  icon: string | null;
  date: string | null;
  host: string | null;
}

export interface ContextCard {
  kind: 'context';
  id: string;
  payload: ContextBubblePayload;
  marked: boolean;
  media_ts: MediaTs;
  /** Always sent by the composer; optional so a sender that predates it still renders. */
  face?: HistoryFace;
  /** People on this card shown with no name (their slot's roster id is null): see `CardSlot`. */
  unnamed?: CardSlot[];
  pinned?: true;
}

/**
 * The correction card. Decided 2026-07-31 — the only thing in the system that says
 * we were wrong about a fact.
 *
 * It reads "Correction", shows the new verdict, states whether the pipeline or a
 * producer caught it, and shows the sources that changed the answer. It is NOT a
 * verdict card with a swapped value: the audience is told a correction happened,
 * because a channel that silently changes its answers is worse than one that never
 * corrects.
 */
export interface CorrectionCard {
  kind: 'correction';
  id: string;
  target_id: string;
  claim: string;
  from_verdict: Verdict;
  to_verdict: Verdict;
  explanation: string;
  sources: SourceRef[];
  corrected_by: CorrectionAuthor;
  /** Where in the event the original aired, so the card can anchor itself. */
  original_media_ts: MediaTs;
  /** The original card's number ("#14"), when it aired and was numbered. */
  original_short_id?: number;
  /** Face fields, as on a verdict card: the original claim's label and the receipt that
   *  changed the answer. */
  claim_label?: string;
  receipt?: ReceiptWire | null;
  media_ts: MediaTs;
}

export type OverlayCard = VerdictCard | RhetoricCard | ContextCard | CorrectionCard;

/**
 * A person a card names: `speaker` (who said the claim; the quoted speaker of a rhetoric
 * finding), `target` (who a rhetoric finding is measured against), `subject` (who a history
 * bubble is about). A slot listed in a card's `unnamed` is shown with no name: the voice behind
 * it is known only by speaking order — no name cue, no producer — and a guessed name is never
 * shown (owner, 2026-10-14). Its roster id on the payload is null. It is named in place with
 * `relabel_card` once a cue or the producer confirms the voice.
 */
export type CardSlot = 'speaker' | 'target' | 'subject';

// ── Wire messages ─────────────────────────────────────────────────────────────

export type ServerMessage =
  | { type: 'hello'; layout: LayoutMode; session_id: string }
  | { type: 'card'; card: OverlayCard }
  /** §5.10: a deliberate retraction, visually distinct from expiry. Must not read
   *  as a glitch. */
  | { type: 'retract'; card_id: string; reason: 'vetoed' | 'killed' }
  /** Operator pin: the page stops the card's expiry timer and keeps it on screen until
   *  `unpin`, a `retract`, or a `kill`. A reconnecting page learns about pins from the
   *  `pinned` flag on the replayed `card` instead — see OverlayCard. */
  | { type: 'pin'; card_id: string }
  /** The card resumes expiring: it lingers CARD_UNPIN_LINGER_S, then leaves normally. */
  | { type: 'unpin'; card_id: string }
  | { type: 'scoreboard'; tallies: ScoreboardWire[] }
  /** `speaker_label` is empty when the voice has no confirmed name: the page shows its unnamed chip. */
  | { type: 'ticker'; text: string; speaker_label: string; suppressed: boolean }
  | { type: 'research'; track: string; stage: string; detail: string }
  | { type: 'poll'; state: PollWire }
  | { type: 'layout'; mode: LayoutMode }
  /** §5.11: clears a region and stops new items there. Other regions continue. */
  | { type: 'kill'; region: OverlayRegion | 'all' }
  | { type: 'revive'; region: OverlayRegion }
  /** §6 rule 5: re-label affected on-screen cards in place. Everything the page shows under
   *  `roster_id` takes `label`. The composer no longer sends this (it is keyed by the entry a
   *  voice left, which goes wrong after a swap or a second move — see `relabel_card`); the page
   *  still applies it, for an older sender and for the demo. */
  | { type: 'relabel'; roster_id: string; label: string }
  /**
   * One person named on one card has changed, because the VOICE that spoke the card's source
   * utterances was bound to someone else. Additive. `slot` is which person: `speaker` (the
   * verdict's speaker; the rhetoric finding's quoted speaker) or `target` (the person a
   * rhetoric finding is measured against). The page finds the card by `card_id`, the name and
   * avatar by `data-slot`, and sets both to `label`. `roster_id` is the new binding (null:
   * no one) and replaces the element's `data-roster-id`. A reconnecting page needs none of
   * this: the replayed `card` already carries the current ids.
   *
   * `unnamed: true` takes the name OFF instead (`label` is then empty and `roster_id` null):
   * the voice turned out to be known only by speaking order. Without it, a slot that was
   * unnamed is named. `subject` is a history bubble's subject.
   */
  | { type: 'relabel_card'; card_id: string; slot: CardSlot; roster_id: string | null; label: string; unnamed?: true }
  | { type: 'session_end'; score: { correct: number; total: number; percentage: number } | null }
  /**
   * The operator's scene (producer.scene_changed). Anything but `live` means a brand slate
   * covers the frame: the page shows the slate and DROPS every card it holds (the server has
   * already cleared them and will send none until `live`). Other messages (ticker, research,
   * scoreboard, poll) keep arriving and must keep being applied underneath. `previous` is null
   * only on the replay a (re)connecting page gets. `recap` is present only for `scene:
   * 'recap'`.
   */
  | { type: 'scene'; scene: Scene; previous: Scene | null; recap?: RecapWire }
  /**
   * The number of UNPINNED cards each region may show right now, and which card (if any) is
   * pinned there. Sent on connect and whenever either changes. See `unpinnedLimit`: the page
   * evicts the oldest unpinned card in a region whenever it holds more than the limit,
   * including at the moment a lower limit arrives.
   */
  | {
      type: 'limits';
      unpinned_limit: Record<CardRegion, number>;
      pinned: Record<CardRegion, string | null>;
      /** Additive. Unpinned pop-ups the whole band may show: `unpinnedLimit(POPUP_CAPACITY,
       *  any pin)`. The page evicts the oldest unpinned card, in any region, beyond it. */
      popup_limit?: number;
    };

/** What the end-of-stream recap slate shows. `tallies` is the same per-speaker scoreboard
 *  the `scoreboard` message carries (record/views.ts computeScoreboard); further `scoreboard`
 *  messages keep it current while the slate is up. */
export interface RecapWire {
  title: string | null;
  tallies: ScoreboardWire[];
  audience_score: { correct: number; total: number; percentage: number } | null;
}

export interface ScoreboardWire {
  roster_id: string | null;
  label: string;
  off_roster: boolean;
  counts: Record<string, number>;
  total: number;
  /**
   * The fair-scoreboard fields (record/types.ts ScoreboardTally). Always sent by the
   * composer; optional here only so a sender that predates them (the demo fixture,
   * an older server) still renders — the overlay falls back to the raw chips.
   * "N of M checked claims held up" is `held_up` of `held_up + did_not_hold_up`;
   * `provisional` claims are shown apart; `checked` is the per-speaker denominator.
   */
  checked?: number;
  held_up?: number;
  did_not_hold_up?: number;
  provisional?: number;
  unrated?: number;
  /** One per aired, rated claim still standing, in air order (record/views.ts). The overlay
   *  draws one pip per mark. */
  marks?: ScoreboardMarkWire[];
  /** Corrections that restated a standing claim of this speaker's. */
  corrections?: number;
  /** Claims of this speaker's that aired and were then pulled by the producer. */
  retractions?: number;
}

export interface ScoreboardMarkWire {
  /** The card number the audience saw, or null when none was assigned. */
  card_number: number | null;
  /** `provisional` covers both the uncertainty band and a split panel; neither is in the
   *  held-up denominator. */
  state: 'held' | 'miss' | 'provisional';
  verdict: Verdict;
  split: boolean;
}

/** §5.8: open with a countdown, then the audience split, then the verdict reveal. */
export type PollWire =
  | { phase: 'open'; claim_text: string; closes_in_s: number }
  | { phase: 'closed'; votes: Record<string, number>; audience_answer: string | null }
  | { phase: 'revealed'; verdict: Verdict; audience_correct: boolean | null }
  | { phase: 'cleared' };

// ── Card lifetime ─────────────────────────────────────────────────────────────

/**
 * §5.3 rules 11-12: every card leaves on its own, and lifetime scales with reading
 * time. Nothing accumulates over a three-hour session.
 *
 * Initial values. The reading-rate figure is the tunable one.
 */
export const CARD_BASE_LIFETIME_S = 8;
export const CARD_READING_WORDS_PER_S = 3.5;
export const CARD_MAX_LIFETIME_S = 22;

/** How long an unpinned card stays before it leaves. Short on purpose: the streamer has
 *  finished talking about it, and the card has already outlived its normal lifetime. */
export const CARD_UNPIN_LINGER_S = 4;

export function cardLifetimeS(text: string): number {
  const words = text.trim().split(/\s+/).length;
  return Math.min(CARD_MAX_LIFETIME_S, CARD_BASE_LIFETIME_S + words / CARD_READING_WORDS_PER_S);
}

// ── Non-goals ─────────────────────────────────────────────────────────────────
//
// §6 rule 6: unknown message types are ignored silently. The overlay is
// forward-compatible by default — a new track shipping before the overlay knows
// about it must not break the broadcast.
//
// §8: no pointer, no keyboard, no scroll. Nothing on screen can be clicked, and
// nothing scrolls back. Every timestamp derives from media_ts, never emitted_at.
