// ── Facts about the EVENT ITSELF, and sources about a different one ───────────
//
// MEASURED 2026-10-13, fifth run: a history bubble aired reading "The debate was moderated by
// <reporter> of <station A> and anchor <name>". The source was a real article about an EARLIER
// debate between the same two candidates; this one was on another station with another
// moderator. The bubble's subject was the event, not a speaker (`subject_roster_id: null`), so
// nothing in the record-context rules applied, and the support check passed because the copy was
// faithful to the article. The article was about the wrong event.
//
// The safest rule, and the one implemented here, is that the context track does not state facts
// ABOUT THE EVENT ITSELF (its moderators, venue, format, schedule, "this is the second debate")
// from a search at all. A search result cannot tell this event from a neighbour of the same name.
// Only a fact the owner vetted against its source before the event (a dossier fact: `prevetted`)
// may be about the event. The dossier schema carries facts about participants only, so today no
// event fact airs; if the dossier gains event facts, they are the only way one can.
//
// Three mechanical checks, all pure string matching over the copy and the source's date:
//   isEventMetaTopic  the TOPIC is the event's own housekeeping: the pass is skipped before any
//                     search or model call is paid for.
//   isAboutTheEvent   the COPY states a fact about the event (a moderator, a venue, "the second
//                     debate", "this debate was held on ...").
//   describesThisEvent the copy refers to "the debate" / "this forum" as if it were the one on
//                     air: allowed only when the source is dated on or after the event. A source
//                     dated before it, or with no resolvable date, is describing another one.
//
// WHAT THIS CAN AND CANNOT CATCH. It reads words, not meaning. "Over-rejecting" is the stated
// bias (selection.ts): a refused bubble costs one bubble on a track where silence is normal. It
// does not catch a bubble about a different event that never mentions an event word, which is a
// background fact about the topic and is judged by the support check like any other.

const EVENT_NOUN = /\b(?:debate|forum|town\s?hall|face-?off)\b/i;
const EVENT_HOUSEKEEPING =
  /\b(?:moderat\w*|hosted|sponsored|televised|broadcast|streamed|venue|studio|ground rules|opening statements?|closing statements?|format|schedule|airs?|aired|introduction|introductions)\b/i;
const ORDINAL_EVENT = /\b(?:first|second|third|fourth|final|last|next|only)\s+(?:[A-Za-z-]+\s+){0,2}(?:debate|forum|town\s?hall)\b/i;
/** "the debate", "this Democratic Senate debate", "tonight's forum": the event, as if it were this one. */
const DEICTIC_EVENT =
  /\b(?:this|tonight'?s|today'?s|the)\s+(?:[A-Za-z-]+\s+){0,2}(?:debate|forum|town\s?hall|face-?off|broadcast)\b/i;

/** The topic is the event's own housekeeping (an introduction, the format, the moderators). */
export function isEventMetaTopic(topic: string): boolean {
  return EVENT_NOUN.test(topic) && EVENT_HOUSEKEEPING.test(topic);
}

/** The copy states a fact about the event itself. */
export function isAboutTheEvent(copy: string): boolean {
  if (ORDINAL_EVENT.test(copy)) return true;
  return EVENT_NOUN.test(copy) && EVENT_HOUSEKEEPING.test(copy);
}

/** The copy speaks of "the debate" / "this forum" as if it were the event on air. */
export function describesThisEvent(copy: string): boolean {
  return DEICTIC_EVENT.test(copy) || ORDINAL_EVENT.test(copy);
}

// ── Dates ─────────────────────────────────────────────────────────────────────

const UNIT_MS: Record<string, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
  year: 365 * 86_400_000,
};

/**
 * When a source says it was published, as epoch ms, or null when it cannot be read. Providers
 * give an absolute date ("Oct 11, 2026", "2026-10-11") or an age relative to the search
 * ("98 days ago", "a month ago"); a relative age is taken against `nowMs`, because that is when
 * the search ran.
 */
export function resolvePublished(published: string | undefined, nowMs: number): number | null {
  if (!published) return null;
  const text = published.trim().toLowerCase();
  if (text === '') return null;
  if (text === 'today') return nowMs;
  if (text === 'yesterday') return nowMs - UNIT_MS['day']!;
  const rel = /^(\d+|an?|one)\s+(minute|hour|day|week|month|year)s?\s+ago$/.exec(text);
  if (rel) {
    const n = /^\d+$/.test(rel[1]!) ? Number(rel[1]) : 1;
    return nowMs - n * UNIT_MS[rel[2]!]!;
  }
  const abs = Date.parse(published);
  return Number.isFinite(abs) ? abs : null;
}

/** One day of slack: a source dated the day before the event can still be its preview. */
const PREVIEW_SLACK_MS = 86_400_000;

/**
 * True when the source cannot be describing the event: it is dated before it, or its date cannot
 * be read (or there is no event date to compare with), so there is no way to say it is not about
 * an earlier one.
 */
export function cannotBeAboutThisEvent(
  published: string | undefined,
  eventDate: string | undefined,
  nowMs: number,
): boolean {
  if (eventDate === undefined) return true;
  const event = Date.parse(eventDate);
  const when = resolvePublished(published, nowMs);
  if (!Number.isFinite(event) || when === null) return true;
  return when < event - PREVIEW_SLACK_MS;
}
