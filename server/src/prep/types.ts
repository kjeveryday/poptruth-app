// ── Pre-debate prep — dossier shapes ──────────────────────────────────────────
//
// Today the context track's "history facts" are searched live with no vetting. A
// dossier moves that work before the event: the owner drafts facts days ahead (see
// scripts/build-dossier.ts), checks each one against its source, and flips `vetted`.
// At event time the context track treats vetted facts as pre-vetted candidates AHEAD of
// live retrieval.
//
// The format is JSON, versioned, validated on load (validate.ts). The JSON Schema in
// dossier.schema.json describes the same shape for editors; validate.ts is the
// authority and enforces a few things a schema cannot (real calendar dates, unique ids).
//
// Non-goals: no editing UI, no automatic vetting (a model never sets `vetted: true`), no
// facts about people who are not on the roster, no storage of page text.

import type { Verdict } from '../core/envelope.ts';
import type { BiasRating } from '../verdict/retrieval.ts';

export const DOSSIER_VERSION = 1;

export const EVENT_TYPES = ['debate', 'town_hall', 'forum', 'interview', 'other'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const PARTICIPANT_ROLES = ['participant', 'moderator'] as const;
export type ParticipantRole = (typeof PARTICIPANT_ROLES)[number];

/** Same vocabulary the verdict track's retrieval annotates sources with. */
export const BIAS_RATINGS = [
  'left',
  'left-center',
  'center',
  'right-center',
  'right',
  'conspiracy',
  'satire',
] as const satisfies readonly BiasRating[];

// ── Limits ────────────────────────────────────────────────────────────────────
//
// Initial values. A bubble is a few words on a broadcast; a headline that does not fit
// is a headline that gets cut.

export const HEADLINE_MAX_CHARS = 100;
export const DETAIL_MAX_CHARS = 300;
/** A "verbatim quote" shorter than this is a word or a number, not evidence. */
export const QUOTE_MIN_CHARS = 15;
export const QUOTE_MAX_CHARS = 600;
export const MAX_TOPICS_PER_FACT = 6;
export const MAX_SOURCES_PER_FACT = 5;

// ── Dossier ───────────────────────────────────────────────────────────────────

export interface DossierEvent {
  title: string;
  /** YYYY-MM-DD. */
  date: string;
  type: EventType;
}

export interface DossierSource {
  url: string;
  publisher: string;
  /** YYYY, YYYY-MM or YYYY-MM-DD. */
  published: string;
  /** Copied word for word from the source. The owner checks it against the page. */
  quote: string;
  title?: string;
  /** Optional: only if the owner wants the source rated. Unrated is normal. */
  bias_rating?: (typeof BIAS_RATINGS)[number];
}

export interface DossierFact {
  /** Unique within the dossier. */
  id: string;
  /** Short, broadcast-sized. */
  headline: string;
  /** One sentence. A documented fact, not a characterisation. */
  detail: string;
  /** Lowercase slugs: "health-care", "immigration". Matching is by overlap with the live topic. */
  topics: string[];
  /** The date the fact REFERS TO (a vote, a filing) — not the publication date. YYYY[-MM[-DD]]. */
  date: string;
  sources: DossierSource[];
  /** False in a draft. The loader refuses unvetted facts unless told otherwise. */
  vetted: boolean;
  vetted_by?: string;
}

export interface DossierFactCheck {
  publisher: string;
  url: string;
  title?: string;
  review_date: string;
  /** Verbatim publisher wording. */
  rating_text: string;
  /** Our mapping, if the owner wants it recorded. Never inferred by the loader. */
  verdict?: Verdict;
}

/** Something the person has said before, with whatever fact-checks exist for it. */
export interface DossierKnownClaim {
  claim: string;
  said_on?: string;
  said_at?: string;
  source_url?: string;
  fact_checks?: DossierFactCheck[];
}

export interface DossierParticipant {
  /** The roster id the server uses, e.g. "spk_STEVENS". */
  roster_id: string;
  /** Short display name. */
  name: string;
  /** Required for participants — it is what retrieval and claimant matching search for. */
  full_name?: string;
  role: ParticipantRole;
  party?: string;
  office_held?: string;
  office_sought?: string;
  facts?: DossierFact[];
  known_claims?: DossierKnownClaim[];
}

export interface DossierDraftInfo {
  generated_at: string;
  tool: string;
  live: boolean;
  model?: string;
}

export interface Dossier {
  dossier_version: typeof DOSSIER_VERSION;
  event: DossierEvent;
  /**
   * ORDER IS SPEAKER-BINDING ORDER. The server binds diarization ids to roster entries in
   * this order (see main.ts), so the moderator goes first for a televised debate.
   */
  participants: DossierParticipant[];
  /**
   * Per-event source policy: domains the owner declares for THIS event. Used only when the
   * session says so (`--source-policy allowlist` for allowed_domains; interested_domains
   * always). A flag on the command line adds to these; neither replaces the other.
   */
  source_policy?: DossierSourcePolicy;
  draft?: DossierDraftInfo;
}

export interface DossierSourcePolicy {
  /** Tier-4 additions to the allowlist: local papers of record, state and local agencies. */
  allowed_domains?: string[];
  /** Publishers with a stake in this race: marked `interested`, never the sole basis of a receipt. */
  interested_domains?: string[];
}
