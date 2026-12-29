// ── Evidence must be independent of the speaker ───────────────────────────────
//
// MEASURED 2026-10-13, the first real debate: of eight verdicts, three rested on a speaker's
// own words. A candidate's life-expectancy figure was rated TRUE on an interview in which the
// same candidate says it; "a hundred cities and 475 events" was rated MISLEADING on a news
// line reading "<candidate> said he visited 110 cities and hosted more than 500 events" (his
// own statement, reported: it neither verifies nor refutes the claim); a claim about a rival's
// private call was rated on a repost by an organisation that campaigns for one side.
//
// This module is the mechanical half of the fix. It runs once per claim, after retrieval, and
// MARKS sources; it never deletes one. A marked source still reaches the lenses (it shows what
// was claimed) and still appears in the sources list, but:
//   - a lens may not cite it as its evidence quote (panel.ts, the quote gate), and
//   - if every source with an excerpt is marked, the claim ends `claim.unrated` with
//     `only_self_reported` / `only_interested` and the panel is never paid for (track.ts).
// The other half is the lens prompts (panel.ts), for what no string match can see.
//
// Two marks:
//   self_reported  the excerpt only reports the claimant asserting the claim, or the source is
//                  the claimant's own site. It shows WHAT was claimed; it cannot verify it.
//   interested     the publisher has a stake in the race: the class rule in
//                  docs/source-blocklist.md (campaign / candidate-named sites, PACs), a
//                  participant's own site, or a domain the session declared.
//
// WHAT THIS CAN AND CANNOT CATCH (also stated in docs/source-blocklist.md):
//   - It finds the claimant's NAME as the subject of a reporting verb ("Al-Noor said",
//     "according to Cho", "...," said Cho) or first-person text on a page whose title
//     or address names the claimant. It misses "he said" (a pronoun), a report that never names
//     the claimant in the excerpt, and a paraphrase with no reporting verb ("the candidate's
//     campaign puts the figure at 110").
//   - It over-marks a little on purpose: a source that mentions the claimant saying something
//     is marked unless some other sentence in the same excerpt carries the claim. The cost of
//     a false mark is one receipt; the cost of a miss is a circular one on air.
//   - It finds interested publishers only by NAME PATTERN (a site called `<name>for<office>`,
//     a `-pac` domain), by a participant's own address, or by declaration. An advocacy group
//     whose domain says nothing about politics is invisible to it, unless it is on the
//     blocklist or the operator declared it (`--interested-domains`).
//   - It does not read pages; it reads the excerpt, the title and the address.
//
// Non-goals: no model call (this is string matching, free and instant), no fetching a page to
// see who publishes it, no ranking of sources, no judgement of an outlet's slant. Nothing here
// looks at what a source says about the TRUTH of a claim, only at who is speaking.

import type { RosterEntry, SourceRef } from '../core/envelope.ts';
import { RosterNameMatcher, type RosterNameMatch } from '../feed/names.ts';
import { extractHostname, matchesDomain } from './blocklist.ts';
import type { CandidateClaim, InterestedClassRules } from './types.ts';

// ── Reporting verbs ───────────────────────────────────────────────────────────

/**
 * Finite verbs that attribute a statement to its subject. Deliberately not "added",
 * "noted" or "announced": "Cho added three staffers" and "Cho announced her campaign"
 * are events, and marking those sources would cost receipts for nothing. No "-ing" forms
 * either ("Marsh attacked Cho, saying…": the saying is Marsh's).
 */
const REPORTING_VERBS = new Set([
  'said', 'says', 'say', 'claimed', 'claims', 'claim', 'told', 'tells', 'stated', 'states', 'asserted',
  'asserts', 'argued', 'argues', 'insisted', 'insists', 'boasted', 'boasts', 'bragged', 'touted', 'touts',
  'declared', 'declares', 'contended', 'maintained', 'alleged', 'promised', 'promises', 'pledged', 'vowed',
  'tweeted', 'wrote', 'writes', 'posted', 'recalled', 'explained', 'explains', 'responded', 'replied',
  'admitted', 'admits',
]);

/** What a person does when the claim is about their OWN earlier words ("Cho said she would…"). */
const OWN_STATEMENT_VERBS = new Set([
  'said', 'says', 'told', 'stated', 'claimed', 'promised', 'pledged', 'vowed', 'declared', 'wrote', 'tweeted', 'posted',
  'announced', 'argued', 'insisted', 'admitted',
]);

const NO_VERBS: ReadonlySet<string> = new Set();
const TITLE_WORDS = new Set(['rep', 'sen', 'dr', 'gov', 'mr', 'ms', 'mrs', 'mayor', 'senator', 'governor', 'congressman', 'congresswoman', 'representative', 'candidate']);

function words(text: string): string[] {
  return text
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase())
    .filter((w) => w !== '');
}

/** True when `match` (a mention of the claimant in `segment`) is the speaker of a reported statement. */
function mentionIsSpeaker(segment: string, match: RosterNameMatch, verbs: ReadonlySet<string>): boolean {
  // "<Name> said …", "<Name>, a physician, told …": a verb within six words after the name,
  // not crossing the end of the sentence.
  const after = segment.slice(match.end).split(/[.!?]/)[0] ?? '';
  if (words(after).slice(0, 6).some((w) => verbs.has(w))) return true;

  const before = segment.slice(0, match.start);
  // "according to <Name>" / "according to Rep. <Name>".
  if (/according to\s+(?:[A-Za-z]+\.?\s+){0,2}$/i.test(before)) return true;
  // "…," said <Name>  /  …” says Rep. <Name>: the verb right behind a quote or a comma. Without
  // the quote or comma, "Marsh said Cho flipped a seat" would make Cho the speaker.
  const inversion = /["”’»,]\s*([A-Za-z]+)\s+(?:([A-Za-z]+)\.?\s+)?$/.exec(before);
  if (inversion) {
    const first = (inversion[1] ?? '').toLowerCase();
    const second = inversion[2]?.toLowerCase();
    // "said <Name>", or "said Rep. <Name>" with a title between the verb and the name.
    return second === undefined ? verbs.has(first) : verbs.has(first) && TITLE_WORDS.has(second);
  }
  return false;
}

// ── Headlines that judge what was said ────────────────────────────────────────
//
// MEASURED 2026-10-13, sixth run: a headline of the form "<Name> Falsely Claims <the claim>:
// <the real figure is smaller>" was marked as only reporting the claimant (name, then "claims")
// and its title could not be quoted. It says the opposite of the claim. A headline in the "<Name> <verb>" form is the publisher's finding, not the claimant's
// word, when the publisher judges the statement: an adverb on the verb ("falsely claims"), or a
// judgement word OUTSIDE the reported clause ("...: that's misleading", "Misleading: <Name>
// says ..."). Inside the clause it is still the claimant talking ("<Name> says critics are
// wrong"). "Fact check:" on its own is not a judgement: "Fact check: <Name> says ..." names no
// finding, and the rating usually sits in the article, not the headline.

const JUDGING_ADVERBS = new Set([
  'falsely', 'wrongly', 'misleadingly', 'inaccurately', 'incorrectly', 'erroneously', 'baselessly', 'dubiously',
  'mistakenly', 'deceptively',
]);

const JUDGEMENT =
  /\b(?:false(?:ly|hood|hoods)?|untrue|not true|misleading(?:ly)?|misleads?|inaccurate(?:ly)?|incorrect(?:ly)?|wrong(?:ly)?|exaggerat\w*|overstat\w*|inflat(?:es|ed|ing)|debunk\w*|disput(?:es|ed|ing)|contradict\w*|(?:no|lacks?|without) evidence|unsupported|unfounded|baseless(?:ly)?|dubious(?:ly)?|lied|pinocchios?|pants on fire|the truth is)\b/i;

/** Where the reported clause after "<Name> says" ends: a colon, a dash, a sentence end, a "but". */
const CLAUSE_END = /[:;|]|\s[-–—]\s|[.!?](?:\s|$)|,?\s+but\b/;

/** Does the headline judge the statement it reports `match` making? `next` = the two words after the name. */
function headlineJudgesStatement(title: string, match: RosterNameMatch, next: readonly string[]): boolean {
  if (next.some((w) => JUDGING_ADVERBS.has(w))) return true;
  const rest = title.slice(match.end);
  const end = CLAUSE_END.exec(rest);
  const frame = `${title.slice(0, match.start)} ${end ? rest.slice(end.index) : ''}`;
  return JUDGEMENT.test(frame);
}

// ── Interview pieces ──────────────────────────────────────────────────────────
//
// MEASURED 2026-10-13, sixth run: a receipt came from a piece headlined "Exclusive: <claimant> on
// <topic>", an interview. Its excerpt was third-person ("<claimant> was ranked by ... as ...") with
// no reporting verb and no first person, so nothing above caught it, although an interview's
// framing paragraph is the subject's own account of themselves, as the subject or their office
// supplied it, set down by the interviewer. The screen cannot tell an interviewer's own checking
// from a restated biography without reading the page, so a piece that is an interview WITH the
// claimant is treated as the claimant's platform: its excerpt is self-reported, like their own
// site. It over-marks on purpose (an interviewer who did check a figure loses that receipt); the
// cost of a miss is a circular receipt on air.
//
// An interview is recognised by its headline or address alone: an interview word ("interview",
// "Q&A", "in conversation with", "podcast", "transcript"), the convention "<Name> on <topic>" at
// the start of a headline (after a kicker such as "Exclusive:"), or "<Name>, ..., discusses /
// talks / sits down / opens up". The claimant must be the one named.

const INTERVIEW_WORDS = /\b(?:interviews?|q\s?&\s?a|in conversation with|podcast|transcript)\b/i;
const INTERVIEW_KICKER = /^\s*(?:exclusive|watch|listen|video|interview|q\s?&\s?a)\s*[:|–—-]\s*/i;
const INTERVIEW_VERBS = new Set(['discusses', 'discussed', 'talks', 'talked', 'sits', 'sat', 'opens', 'reflects', 'speaks']);

// ── Claim words ───────────────────────────────────────────────────────────────

const STOPWORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'been', 'were', 'they', 'their', 'there', 'about', 'which', 'would',
  'could', 'should', 'being', 'then', 'than', 'what', 'when', 'where', 'while', 'also', 'into', 'over', 'such',
  'only', 'more', 'most', 'many', 'much', 'very', 'some', 'does', 'just', 'last', 'first', 'other', 'those',
]);

function stem(word: string): string {
  return word.length > 5 ? word.replace(/(?:ing|ed|es|s)$/, '') : word.replace(/s$/, '');
}

function contentTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/^\d+$/.test(w)) out.add(w);
    else if (w.length >= 4 && !STOPWORDS.has(w)) out.add(stem(w));
  }
  return out;
}

// ── Snippet segments ──────────────────────────────────────────────────────────

/** Excerpts are joined with " … " (native search) and cut with "..." (Serper); sentences split too. */
function segmentsOf(snippet: string): string[] {
  return snippet
    // Not after a title ("Rep. Calloway" is one phrase).
    .split(/\s…\s|\s?\.\.\.\s?|(?<=[.!?])(?<!\b(?:Rep|Sen|Dr|Gov|Mr|Ms|Mrs|Jr|Sr|St|No|vs)\.)\s+(?=[A-Z“"‘'])/u)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

const FIRST_PERSON = /\b(?:I|I['’](?:m|ve|d|ll)|my|me)\b/;

function titleCase(text: string): string {
  return text.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
}

// ── Session policy ────────────────────────────────────────────────────────────

export interface SourceScreenOptions {
  roster: readonly RosterEntry[];
  /** The class rule (blocklist.interestedClass). Absent: only participants' sites and declared domains. */
  rules?: InterestedClassRules | undefined;
  /** Domains the operator declared as having a stake in this event (`--interested-domains`). */
  interestedDomains?: readonly string[] | undefined;
}

export interface ScreenResult {
  /** The same sources, in the same order, with `self_reported` / `interested` set where they apply. */
  sources: SourceRef[];
  /**
   * The claim is about something its speaker said or promised before, so the speaker's own
   * recorded words are valid, primary evidence for it. The panel is told; no source is marked
   * self_reported on the claimant's own account.
   */
  about_own_statement: boolean;
}

interface Participant {
  roster_id: string;
  /** Squashed, lower-case: "avery", "jordanavery". */
  family: string;
  full: string;
}

function squash(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export class SourceScreen {
  readonly #matcher: RosterNameMatcher;
  readonly #participants: Participant[] = [];
  readonly #rules: InterestedClassRules | undefined;
  readonly #declared: string[];

  constructor(opts: SourceScreenOptions) {
    this.#matcher = new RosterNameMatcher(opts.roster);
    this.#rules = opts.rules;
    this.#declared = (opts.interestedDomains ?? []).map((d) => d.trim().toLowerCase()).filter((d) => d !== '');
    for (const entry of opts.roster) {
      if (entry.role === 'moderator') continue;
      const name = entry.full_name ?? entry.name;
      const last = name.trim().split(/\s+/).at(-1) ?? name;
      const family = squash(last);
      const full = squash(name);
      if (family.length >= 3) this.#participants.push({ roster_id: entry.id, family, full });
    }
  }

  /** Mentions of one roster member in a text. */
  #mentions(text: string, rosterId: string): RosterNameMatch[] {
    return this.#matcher.findAll(text).filter((m) => m.roster_id === rosterId);
  }

  /** The claim says the claimant said/promised something: a claim about their own earlier words. */
  aboutOwnStatement(claim: string, claimantId: string | null): boolean {
    if (claimantId === null) return false;
    return this.#mentions(claim, claimantId).some((m) => mentionIsSpeaker(claim, m, OWN_STATEMENT_VERBS));
  }

  /** Whether `host` is a participant's own site, and whose. */
  #ownerOfSite(host: string): string | null {
    const labels = host.split('.');
    const tld = labels.at(-1) ?? '';
    const official = (labels.at(-2) === 'house' || labels.at(-2) === 'senate') && tld === 'gov';
    for (const p of this.#participants) {
      for (const label of labels.slice(0, -1)) {
        const flat = squash(label);
        // `jordanavery.com`, `cho2026.com`: the participant's name, alone or with a year.
        const nameAndYear = flat.startsWith(p.family) && /^\d+$/.test(flat.slice(p.family.length)) && flat.length > p.family.length;
        if (flat === p.full || nameAndYear) return p.roster_id;
        // A member of Congress's official page: <name>.house.gov / <name>.senate.gov.
        if (official && labels.length >= 3 && label === labels[0] && (flat === p.family || flat === p.full)) return p.roster_id;
      }
    }
    return null;
  }

  /** The class rule, by name pattern. */
  #matchesClassRule(host: string): boolean {
    const rules = this.#rules;
    if (rules === undefined) return false;
    const min = rules.min_prefix_letters;
    for (const label of host.split('.').slice(0, -1)) {
      const flat = label.replace(/-/g, '');
      for (const joiner of rules.candidate_joiners) {
        for (const office of rules.candidate_office_words) {
          const tail = `${joiner}${office}`;
          if (flat.endsWith(tail) && flat.length - tail.length >= min) return true;
        }
      }
      for (const token of rules.committee_tokens) {
        if (label.split('-').includes(token)) return true;
        if (flat.endsWith(token) && flat.length - token.length >= min) return true;
      }
    }
    return false;
  }

  #isDeclared(host: string): boolean {
    return this.#declared.some((d) => matchesDomain(host, d));
  }

  /** Does the excerpt only report the claimant speaking? Pure over the source and the claim. */
  #reportsOnlyClaimant(source: SourceRef, claimText: string, claimantId: string): boolean {
    if (!source.snippet) return false;
    const segments = segmentsOf(source.snippet);
    if (segments.length === 0) return false;

    // First-person text counts as the claimant speaking only where the page is about, or by,
    // the claimant: their name in the headline or the address.
    const path = (() => {
      try {
        return decodeURIComponent(new URL(source.url).pathname).replace(/[-_/]+/g, ' ');
      } catch {
        return '';
      }
    })();
    const named = this.#mentions(`${source.title ?? ''} . ${titleCase(path)}`, claimantId).length > 0;

    const attributed = segments.map((seg) => {
      if (this.#mentions(seg, claimantId).some((m) => mentionIsSpeaker(seg, m, REPORTING_VERBS))) return true;
      return named && FIRST_PERSON.test(seg);
    });
    if (!attributed.some(Boolean)) return false;

    // Unless some OTHER sentence of the same excerpt carries the claim: then the excerpt is
    // not only the claimant's word, and the lens can quote that sentence.
    let claimWords = contentTokens(claimText);
    for (const m of this.#mentions(claimText, claimantId)) {
      for (const t of contentTokens(claimText.slice(m.start, m.end))) claimWords.delete(t);
    }
    if (claimWords.size === 0) claimWords = contentTokens(claimText);
    const need = Math.min(2, claimWords.size);
    const carriesClaim = (seg: string): boolean => {
      if (need === 0) return false;
      let hits = 0;
      for (const t of contentTokens(seg)) if (claimWords.has(t)) hits++;
      return hits >= need;
    };
    return !segments.some((seg, i) => !attributed[i] && carriesClaim(seg));
  }

  /**
   * What the headline does with the claimant's word: `reports` it ("<Name> says ..."), `disputes`
   * it ("<Name> falsely claims ..."), or neither (null).
   */
  #titleStance(title: string | undefined, claimText: string, claimantId: string): 'reports' | 'disputes' | null {
    if (!title) return null;
    let stance: 'reports' | 'disputes' | null = null;
    for (const m of this.#mentions(title, claimantId)) {
      // A headline is short and its verbs are ambiguous ("overstates claim" is a fact-check, not
      // the claimant claiming), so the verb must follow the name directly: "<Name> says ...",
      // "<Name> claims ...", "<Name> touts ...". "according to <Name>" counts as it does for text.
      const next = words(title.slice(m.end)).slice(0, 2);
      const reports =
        next.some((w) => REPORTING_VERBS.has(w) && w !== 'claim' && w !== 'say') || mentionIsSpeaker(title, m, NO_VERBS);
      if (!reports) continue;
      // The publisher's own judgement of what was said makes the headline its finding, not the
      // claimant's word. Only where it is about this claim: otherwise it is still the claimant
      // asserting something, and nothing here says what.
      if (headlineJudgesStatement(title, m, next) && this.#sharesClaim(title, claimText, claimantId)) {
        stance ??= 'disputes';
        continue;
      }
      return 'reports';
    }
    return stance;
  }

  /** The page is an interview with the claimant (see "Interview pieces" above). */
  #isInterviewWith(source: SourceRef, claimantId: string): boolean {
    const title = source.title ?? '';
    const path = (() => {
      try {
        return decodeURIComponent(new URL(source.url).pathname).replace(/[-_/]+/g, ' ');
      } catch {
        return '';
      }
    })();
    const inTitle = this.#mentions(title, claimantId);
    // The interview's subject is the first participant a headline (or address) names: "An
    // interview with <rival> about <claimant>" is not the claimant's platform.
    const subjectIsClaimant = (text: string): boolean => {
      const ids = new Set(this.#participants.map((p) => p.roster_id));
      const first = this.#matcher.findAll(text).filter((m) => ids.has(m.roster_id)).sort((a, b) => a.start - b.start)[0];
      return first?.roster_id === claimantId;
    };
    if (INTERVIEW_WORDS.test(title) && subjectIsClaimant(title)) return true;
    if (INTERVIEW_WORDS.test(path) && subjectIsClaimant(titleCase(path))) return true;
    const opening = INTERVIEW_KICKER.exec(title)?.[0].length ?? 0;
    return inTitle.some((m) => {
      const clause = title.slice(m.end).split(/[:;|]|\s[-–—]\s/)[0] ?? '';
      const next = words(clause);
      // "<Name> on <topic>" opening the headline.
      if (m.start <= opening && next[0] === 'on') return true;
      // "<Name>, <description>, discusses ...".
      return next.slice(0, 6).some((w) => INTERVIEW_VERBS.has(w));
    });
  }

  /** The headline carries the claim's content words (the claimant's name aside). */
  #sharesClaim(text: string, claimText: string, claimantId: string): boolean {
    let claimWords = contentTokens(claimText);
    for (const m of this.#mentions(claimText, claimantId)) {
      for (const t of contentTokens(claimText.slice(m.start, m.end))) claimWords.delete(t);
    }
    if (claimWords.size === 0) return false;
    const need = Math.min(2, claimWords.size);
    let hits = 0;
    for (const t of contentTokens(text)) if (claimWords.has(t)) hits++;
    return hits >= need;
  }

  screen(claim: Pick<CandidateClaim, 'claim' | 'speaker_roster_id'>, sources: readonly SourceRef[]): ScreenResult {
    const claimantId = claim.speaker_roster_id;
    const aboutOwn = this.aboutOwnStatement(claim.claim, claimantId);

    const out = sources.map((source): SourceRef => {
      const host = extractHostname(source.url);
      if (host === null) return source;

      let selfReported = false;
      let interested = this.#matchesClassRule(host) || this.#isDeclared(host);

      const owner = this.#ownerOfSite(host);
      if (owner !== null) {
        if (owner === claimantId) {
          // The claimant's own site. For a claim about what they said before, it is the
          // primary record; for any other claim it is the claimant vouching for themselves.
          if (!aboutOwn) {
            selfReported = true;
            interested = true;
          }
        } else {
          interested = true;
        }
      }

      if (!aboutOwn && claimantId !== null && !selfReported) {
        selfReported = this.#isInterviewWith(source, claimantId) || this.#reportsOnlyClaimant(source, claim.claim, claimantId);
      }

      // The headline alone can be the claimant's word ("<Name> says he held 500 events"): then it may
      // not be quoted as a receipt even if the excerpt could be (panel.ts, the title gate). A headline
      // that reports the claim AS false, misleading or disputed ("<Name> falsely claims ...") is the
      // opposite: the publisher's finding about it. It is kept quotable and marked so.
      const stance =
        !aboutOwn && claimantId !== null && !selfReported ? this.#titleStance(source.title, claim.claim, claimantId) : null;
      const titleSelfReported = stance === 'reports';
      const titleDisputes = stance === 'disputes';

      if (!selfReported && !interested && !titleSelfReported && !titleDisputes) return source;
      return {
        ...source,
        ...(selfReported ? { self_reported: true } : {}),
        ...(interested ? { interested: true } : {}),
        ...(titleSelfReported ? { title_self_reported: true as const } : {}),
        ...(titleDisputes ? { title_disputes_claimant: true as const } : {}),
      };
    });

    return { sources: out, about_own_statement: aboutOwn };
  }
}

// ── Is there anything left to rate against? ───────────────────────────────────

/**
 * Why a claim cannot be rated on the evidence it has, when every source with an excerpt is
 * marked. null: at least one unmarked source with an excerpt, or no source with an excerpt at
 * all (that is plain `no_evidence`, handled where it always was).
 *
 * Mixed marks report `only_self_reported`: circular evidence is the more serious shortfall,
 * and a source can be both (the claimant's own campaign site).
 */
export function independenceShortfall(sources: readonly SourceRef[]): 'only_self_reported' | 'only_interested' | null {
  const withText = sources.filter((s) => s.snippet);
  if (withText.length === 0) return null;
  if (withText.some((s) => !s.self_reported && !s.interested)) return null;
  return withText.some((s) => s.self_reported) ? 'only_self_reported' : 'only_interested';
}
