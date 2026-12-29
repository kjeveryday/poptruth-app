// ── Retrieval reuse, selection, and writing ────────────────────────────────────
//
// prds/context-track.md §4.4 ("Retrieval") and §4.5 ("Selection and writing"),
// §7.2 (model interaction schema).
//
// §4.4 rule 12 is the header instruction for this entire file: "Search reuses
// the verdict track's retrieval path: the same blocklist, the same date
// filtering, the same source-credibility labelling. DO NOT BUILD A SECOND
// RETRIEVAL STACK." retrieveContextCandidates() below calls the verdict
// track's Retriever interface directly — every Retriever implementation
// (SerperRetriever, FixtureRetriever, NativeSearchRetriever) routes through
// server/src/verdict/retrieval.ts's buildRetrievalResult(), which is where the
// blocklist check, the SOURCE_CUTOFF_DAYS_AFTER_EVENT date filter (rule 13),
// and annotateBias() all live. Nothing in this file re-implements any of that.
//
// EVIDENCE. The shared seam used to hand this track a title and nothing else, so bubble
// copy was written from an article HEADLINE — which is a claim about the article, not
// the article's content, and invites the model to fill the gap from memory (§2: no
// parametric knowledge). SourceRef now carries an optional `snippet`, the retriever's
// excerpt of what the source says. When a candidate has one:
//   - it is the evidence the selector is shown and told to write from;
//   - the model must return an `evidence_quote` that is a verbatim excerpt of it;
//   - checkBubbleSupport() then refuses copy whose quote is not in the snippet, whose
//     figures (numbers, years) are not in the snippet or title, or whose content words
//     mostly do not appear there. All mechanical and cheap — no second model call.
// A candidate WITHOUT a snippet falls back to the title for headline and detail, as
// before, and is not subject to the support check (there is nothing to check against).
// Fixture-authored CandidateFact objects (fixtures/context/source-quality.json) can
// carry richer headline/detail text of their own.
//
// §4.5 rule 15-18 and §7.2's prompt requirements are the second half: a
// single Sonnet call (model claude-sonnet-5, effort "low", no temperature —
// CLAUDE.md) selects the best candidate and writes the bubble copy. Rule 17's
// editorial constraint ("copy must be a documented fact, not a
// characterisation") is enforced twice: in the prompt (SELECTION_SYSTEM_PROMPT
// below), and mechanically, in code, on the model's output
// (containsEvaluativeLanguage() + pickBubble()) — per the task brief, a prompt
// instruction alone is not enough for an editorial constraint this load-
// bearing.
//
// Non-goals: this file does not detect topics or entities (detection.ts,
// owned by another agent), does not throttle on screen occupancy or the 90s
// minimum interval (occupancy.ts / the trigger logic, also not owned here),
// does not enforce per-participant balance (balance.ts, §4.6), and does not
// track repetition across calls (repetition.ts, §4.7 — this file only
// forwards `already_aired` into the prompt per SelectionInput's own shape;
// enforcing it is repetition.ts's job, wired up by whichever module owns the
// pipeline, index.ts).

import type { ContextKind, SourceRef } from '../core/envelope.ts';
import { isVerbatimSubstring, normalizeForVerbatimCompare } from '../core/verbatim.ts';
import {
  SONNET_5,
  type EffortLevel,
  type LlmClient,
  type OutputSchema,
  type PromptTextBlock,
  type SonnetCallOptions,
} from '../llm/index.ts';
import type { RetrievalQuery, Retriever } from '../verdict/types.ts';
import { cannotBeAboutThisEvent, describesThisEvent, isAboutTheEvent } from './event-facts.ts';
import type {
  BubbleSelector,
  CandidateFact,
  ContextDefectSink,
  PrevettedFact,
  SelectionInput,
  SelectionResult,
} from './types.ts';

// ── §4.4 rule 11: query construction ─────────────────────────────────────────
//
// "Build the search query from the current topic, and for record context, the
// subject." Record context searches for the subject IN the context of the
// topic (a bare name alone is too broad; a bare topic alone drops the "about
// this person specifically" requirement that makes it record context at all).

export function buildContextRetrievalQuery(opts: {
  topic: string;
  kind: ContextKind;
  subjectName?: string | null;
  eventDate?: string;
}): RetrievalQuery {
  const subject = opts.kind === 'record_context' ? opts.subjectName : null;
  const claim = subject ? `${subject} ${opts.topic}` : opts.topic;
  return opts.eventDate !== undefined ? { claim, event_date: opts.eventDate } : { claim };
}

// ── §4.4 rules 11-13: retrieval ───────────────────────────────────────────────

export interface ContextRetrievalOptions {
  retriever: Retriever;
  topic: string;
  kind: ContextKind;
  /** Roster display name, when kind is 'record_context'. */
  subjectName?: string | null;
  eventDate?: string;
}

/**
 * Calls the verdict track's Retriever directly (rule 12). Blocklist
 * filtering, the SOURCE_CUTOFF_DAYS_AFTER_EVENT date cutoff (rule 13), and
 * bias-band annotation all happen inside whatever Retriever implementation is
 * passed in — this function does not touch any of that logic, it only builds
 * the query (rule 11) and maps the returned SourceRef[] into CandidateFact[]
 * (see the file header for the known headline/detail gap).
 */
export async function retrieveContextCandidates(opts: ContextRetrievalOptions): Promise<CandidateFact[]> {
  const query = buildContextRetrievalQuery(opts);
  const result = await opts.retriever.retrieve(query);
  return result.sources.map((source) => sourceToCandidateFact(source));
}

/**
 * A dossier fact as a candidate. Its verbatim `quote` is the snippet, so `pickBubble`
 * holds the model's copy to it exactly as it does for a live search result: the quote
 * the model returns must be in it, and the copy's figures and words must be too. Being
 * vetted lets it be offered first; it does not let it skip a check.
 */
export function prevettedToCandidateFact(fact: PrevettedFact): CandidateFact {
  return {
    headline: fact.headline,
    detail: fact.detail,
    source: { ...fact.source, snippet: fact.quote },
    prevetted: true,
  };
}

function sourceToCandidateFact(source: SourceRef): CandidateFact {
  const headline = source.title ?? source.publisher;
  const snippet = source.snippet?.trim();
  return { headline, detail: snippet ? snippet : headline, source };
}

// ── §4.4 rule 14: record-context eligibility ─────────────────────────────────
//
// The PRD required a source rated at or above the centre-adjacent bands, AND a specific
// date or document reference, and rejected vague attribution ('reports suggest',
// 'critics say'). The rating half is gone: the bias map that supplied ratings was
// removed, so every retrieved source is unrated and the rule made record context
// impossible. The credibility bar for the MVP is the source blocklist (applied before a
// candidate exists) plus the snippet-support check below. An explicit conspiracy/satire
// rating, should one ever be supplied, still disqualifies. The date-or-document and
// vague-attribution halves stand. Implemented
// concretely (mechanically), not left to prompt instruction alone — see
// pickBubble() below, which runs this on the model's own selection before
// treating a record_context bubble as final.

const VAGUE_ATTRIBUTION_PATTERNS: readonly RegExp[] = [
  /reports\s+suggest/i,
  /critics\s+(say|argue|claim)/i,
  /sources\s+(say|claim|suggest)/i,
  /some\s+(say|believe|argue|claim)/i,
  /many\s+(say|believe|argue|claim)/i,
  /it\s+is\s+(widely\s+)?(believed|said|reported)\b/i,
  /according\s+to\s+(some|reports|unnamed\s+(officials|sources))/i,
  /observers\s+(say|note|believe)/i,
  /people\s+(are\s+)?saying/i,
];

/** Rule 14's "vague attribution" language — a hedge phrase standing in for a
 *  citable fact, not a specific document or dated record. */
export function hasVagueAttribution(text: string): boolean {
  return VAGUE_ATTRIBUTION_PATTERNS.some((p) => p.test(text));
}

const DOCUMENT_REFERENCE_PATTERNS: readonly RegExp[] = [
  /\bH\.?\s?R\.?\s?\d+/i, // e.g. H.R. 1319
  /\bS\.?\s?\d+\b/i, // e.g. S. 53 (Senate bill number)
  /\broll\s*call\b/i,
  /\bvote\s*no\.?\s*\d+/i,
  /\bdocket\s*(no\.?|number)?\s*[\w-]+/i,
  /\bfederal\s+register\b/i,
  /\bexecutive\s+order\s*\d*/i,
  /\bpublic\s+law\s*\d+/i,
  /\bbill\s*no\.?\s*\d+/i,
  /\brelease\s*no\.?\s*[\w-]+/i,
];

/** A specific, citable document — roll-call vote, bill number, Federal
 *  Register entry, and the like — as distinct from a vague reference to
 *  "the bill" or "the vote" with nothing a reader could look up. */
export function hasDocumentReference(text: string): boolean {
  return DOCUMENT_REFERENCE_PATTERNS.some((p) => p.test(text));
}

/** Rule 14's second half: a specific date, OR a specific document reference —
 *  either is sufficient. A dated news article and an undated roll-call-vote
 *  citation both clear this; an undated, reference-free summary does not. */
export function hasSpecificDateOrDocument(candidate: CandidateFact): boolean {
  const published = candidate.source.published;
  if (published && published.trim().length > 0) return true;
  return hasDocumentReference(candidate.headline) || hasDocumentReference(candidate.detail);
}

/** Rule 14 as amended: a specific date/document, AND not vague attribution, AND not an
 *  explicitly discredited (conspiracy/satire) source. An UNRATED source is eligible. */
export function isEligibleForRecordContext(candidate: CandidateFact): boolean {
  if (hasVagueAttribution(candidate.headline) || hasVagueAttribution(candidate.detail)) return false;
  const rating = candidate.source.bias_rating;
  if (rating === 'conspiracy' || rating === 'satire') return false;
  if (!hasSpecificDateOrDocument(candidate)) return false;
  return true;
}

// ── §4.5 rule 17: mechanical evaluative-copy check ───────────────────────────
//
// §2's scope line: "Predictions, characterisations, or evaluative claims" are
// explicitly out of scope. Rule 17's worked example is the guide: "Voted
// against the 2021 increase" documents a specific, checkable action; "has a
// poor record on wages" asserts a pattern/judgment with no specific instance
// attached. This is a heuristic over language shape, not a semantic parser —
// deliberately biased toward over-rejecting, because a false reject costs one
// candidate on a low-stakes, no-latency-pressure track (§6), while a false
// accept puts an editorial judgment on screen dressed as a fact, which is
// exactly what §2 rules out.

const EVALUATIVE_PATTERNS: readonly RegExp[] = [
  // "a poor record on X" / "a history of Y" — a pattern claim, not a specific
  // documented instance.
  /\b(a|an)\s+\w+\s+(record|history|reputation)\s+(on|of|for)\b/i,
  // Evaluative adjectives describing a person, their record, or their conduct.
  /\b(poor|terrible|awful|dismal|abysmal|shoddy|corrupt|dishonest|incompetent|radical|extremist|notorious|scandalous|disgraceful|excellent|outstanding)\b/i,
  // Pattern/frequency claims with no specific instance named alongside them.
  /\b(always|never|consistently|repeatedly|routinely|habitually)\s+\w+/i,
  // Blanket failure framing.
  /\bfails?\s+to\b|\bfailed\s+to\b|\bfailing\s+to\b/i,
  /\bis\s+known\s+for\b/i,
  /\bhas\s+(a\s+)?(long\s+)?history\s+of\b/i,
];

/** Rule 17's mechanical half. `true` means the text characterises rather than
 *  documents, and the candidate must be rejected regardless of what the model
 *  itself judged. */
export function containsEvaluativeLanguage(text: string): boolean {
  return EVALUATIVE_PATTERNS.some((p) => p.test(text));
}

// ── §7.2: the Sonnet selection + writing call ────────────────────────────────

const SELECTION_OUTPUT_SCHEMA: OutputSchema = {
  name: 'context_bubble_selection',
  schema: {
    type: 'object',
    properties: {
      emit: { type: 'boolean' },
      kind: { type: 'string', enum: ['topic_context', 'record_context'] },
      subject_roster_id: { type: 'string' },
      headline: { type: 'string' },
      detail: { type: 'string' },
      source_index: { type: 'integer' },
      evidence_quote: { type: 'string' },
      relevance: { type: 'number' },
    },
    required: ['emit', 'relevance'],
    additionalProperties: false,
  },
};

// §7.2: "the prompt must state emit: false is a common and correct answer;
// state documented facts rather than characterisations; never assert
// anything the cited source does not support." All three are stated
// explicitly and separately below, plus record-context's roster and
// source-quality requirements (rule 14) so the model self-filters before the
// mechanical check ever runs.
export const SELECTION_SYSTEM_PROMPT = `You select and write ONE background-context bubble for a live political broadcast, or you decide nothing is worth showing.

This track answers "what should the audience know about this topic or person right now?" — it is NOT fact-checking anything said live. That is a different system. You are choosing a background fact from retrieved candidates and writing broadcast-ready copy for it.

There are two kinds of bubble:
- topic_context: a fact about the SUBJECT being discussed. Not about a person. No balance requirement.
- record_context: a fact about a specific ROSTER PARTICIPANT's documented actions or votes. Requires: the participant's roster id, a source (an explicit conspiracy or satire rating disqualifies it), and a specific date or document reference (a roll-call vote, a bill number, a dated article). A source using vague attribution — "reports suggest", "critics say", "sources claim" — is NOT eligible for record_context, no matter how relevant it seems.

emit: false is a common and correct answer. If no candidate is clearly relevant, well-sourced, and (for record_context) eligible under the rule above, set emit to false and nothing else matters. Silence is a valid and frequent outcome — do not force a weak candidate onto the screen because something was retrieved.

When you do emit:
- Write a documented fact, never a characterisation. "Voted against the 2021 increase" is in scope. "Has a poor record on wages" is NOT — that is a judgment about a pattern, not a specific documented action, and it must never appear in your output even if it feels true given the source.
- Never assert anything the cited source does not support. Do not add color, motive, or interpretation the source itself does not state.
- headline is short enough to read at a glance on screen. detail is one sentence of substantiation.
- Write from the EVIDENCE. Where a candidate shows a SNIPPET, that snippet is the only thing you may state facts from: every figure, date, name and action in your headline and detail must be in it, and you must return evidence_quote — an EXACT, character-for-character excerpt of that snippet (a clause or sentence, not a paraphrase) that your copy rests on. If the snippet does not contain a fact worth stating, emit false rather than reaching for what the headline implies or what you remember.
- source_index must be the index (from the CANDIDATES list you were given, starting at 0) of the SPECIFIC candidate your headline and detail are grounded in. Never invent a source or point at a candidate whose source doesn't actually support what you wrote.
- For record_context, subject_roster_id must be one of the entity roster ids you were given — never a name, never a guess at an unresolvable pronoun.
- Never repeat a fact that is listed under "FACTS ALREADY AIRED THIS SESSION" — pick something distinct, or emit false.

Never write about the EVENT ITSELF. This broadcast is one debate, forum or hearing on one evening, and a search cannot tell it apart from an earlier one between the same people, on another station, with other moderators. So you must not state who moderates it, who hosts or sponsors it, where it is held, how it is formatted, when it airs or runs, what its rules are, or that it is "the second debate" or "the final forum". A candidate that is about "the debate" is almost always about a different one, whatever its headline says. If the only candidates are about the event, or the current topic is the event's own introduction or format, emit false. Background about a policy topic, or about a roster participant's documented record, is what this track is for.

Check that the source is about what you are writing about:
- A source dated before today's event that describes "the debate" is describing an earlier event. Do not use it.
- For record_context the source must be about that participant's own documented action or vote, and subject_roster_id must be exactly one of the roster ids you were given. If the source is about someone else who shares a name, a topic or a district, emit false.
- A candidate whose snippet does not contain the fact is not evidence for it, however good the headline sounds.

Worked examples (invented):
1. Topic: "debate introduction and format". Candidates: an article saying the debate "was moderated by two station anchors". This is a fact about the event and the article is probably about another one. emit false.
2. Topic: "county transit funding". Candidate snippet: "The county board voted 7-2 in March 2021 to restore Route 12 service." topic_context, headline "County restored Route 12 service in 2021", detail "The board voted 7-2 in March 2021 to restore the route.", evidence_quote "voted 7-2 in March 2021 to restore Route 12 service". Dated, specific, in the snippet, not about the event.
3. Topic: "harbor dredging", entities spk_REYES. Candidate snippet: "Reyes voted against the 2022 dredging appropriation (roll call 118)." record_context, subject_roster_id spk_REYES, a specific vote with a roll-call reference, quote exactly as written. If the snippet were about a different Reyes, or said only "critics say", emit false.

Respond with a single JSON object matching the required schema. No text outside that object.`;

function selectionSystemBlock(): PromptTextBlock {
  return { type: 'text', text: SELECTION_SYSTEM_PROMPT, cacheable: true };
}

function formatCandidate(candidate: CandidateFact, index: number): string {
  const source = candidate.source;
  const bits = [source.publisher];
  if (source.published) bits.push(source.published);
  const meta = bits.join(', ');
  const biasNote = source.bias_rating ? ` [bias rating: ${source.bias_rating}]` : '';
  const title = source.title ?? '(untitled)';
  const snippet = source.snippet?.trim();
  return [
    `[${index}] HEADLINE: ${candidate.headline}${candidate.prevetted ? '  (pre-vetted by the producer against its source)' : ''}`,
    `    DETAIL: ${candidate.detail}`,
    // Shown separately only when it is not already the detail line above.
    ...(snippet && snippet !== candidate.detail ? [`    SNIPPET: ${snippet}`] : []),
    `    SOURCE: "${title}" — ${meta}${biasNote}`,
    `    ${source.url}`,
  ].join('\n');
}

function selectionUserMessage(input: SelectionInput): string {
  const candidatesBlock =
    input.candidates.length === 0
      ? 'No candidates were retrieved for this topic. You must emit false.'
      : input.candidates.map(formatCandidate).join('\n\n');
  const aired =
    input.already_aired.length === 0
      ? 'None yet this session.'
      : input.already_aired.map((f) => `- ${f}`).join('\n');

  return [
    `CURRENT TOPIC: ${input.topic}`,
    `ENTITIES MENTIONED (roster ids, empty if none resolved): ${input.entities.length > 0 ? input.entities.join(', ') : 'none'}`,
    '',
    'CANDIDATES (source_index refers to these, starting at 0):',
    candidatesBlock,
    '',
    'FACTS ALREADY AIRED THIS SESSION (do not repeat these):',
    aired,
  ].join('\n');
}

function isValidSelectionOutput(data: unknown): data is SelectionResult {
  if (typeof data !== 'object' || data === null) return false;
  const c = data as Record<string, unknown>;
  if (typeof c['emit'] !== 'boolean') return false;
  if (typeof c['relevance'] !== 'number') return false;
  if (c['emit'] === false) return true; // §7.2: only emit + relevance are required when emit is false.
  return (
    (c['kind'] === 'topic_context' || c['kind'] === 'record_context') &&
    typeof c['headline'] === 'string' &&
    c['headline'].length > 0 &&
    typeof c['detail'] === 'string' &&
    c['detail'].length > 0 &&
    typeof c['source_index'] === 'number'
  );
}

// prds/context-track.md §6 Models table: effort "low", no temperature (Sonnet
// 5 rejects it — see llm/client.ts's assertNoSamplingParamsForSonnet, which
// every LlmClient implementation runs before this call is ever sent).
const DEFAULT_SELECTION_EFFORT: EffortLevel = 'low';
const DEFAULT_SELECTION_MAX_TOKENS = 512;

export interface SonnetBubbleSelectorOptions {
  effort?: EffortLevel;
  maxTokens?: number;
  maxRetries?: number;
  defectSink?: ContextDefectSink;
}

export class SonnetBubbleSelector implements BubbleSelector {
  readonly #llm: LlmClient;
  readonly #effort: EffortLevel;
  readonly #maxTokens: number;
  readonly #maxRetries: number | undefined;
  readonly #defectSink: ContextDefectSink;

  constructor(llm: LlmClient, opts: SonnetBubbleSelectorOptions = {}) {
    this.#llm = llm;
    this.#effort = opts.effort ?? DEFAULT_SELECTION_EFFORT;
    this.#maxTokens = opts.maxTokens ?? DEFAULT_SELECTION_MAX_TOKENS;
    this.#maxRetries = opts.maxRetries;
    this.#defectSink = opts.defectSink ?? (() => {});
  }

  async select(input: SelectionInput): Promise<SelectionResult> {
    const callOptions: SonnetCallOptions = {
      model: SONNET_5,
      effort: this.#effort,
      // Deliberately no `thinking` field and no `temperature` field — CLAUDE.md:
      // Sonnet 5 runs adaptive thinking whether or not `thinking` is present,
      // and rejects sampling parameters outright (SonnetCallOptions has no
      // field to even name one).
      system: [selectionSystemBlock()],
      messages: [{ role: 'user', content: selectionUserMessage(input) }],
      maxTokens: this.#maxTokens,
      outputSchema: SELECTION_OUTPUT_SCHEMA,
      ...(this.#maxRetries !== undefined ? { maxRetries: this.#maxRetries } : {}),
    };

    try {
      const result = await this.#llm.structuredComplete<unknown>(callOptions);
      if (!isValidSelectionOutput(result.data)) {
        this.#defectSink({
          kind: 'schema_violation',
          detail: `selection call returned a response that did not match the schema: ${JSON.stringify(result.data)}`,
          topic: input.topic,
        });
        return { emit: false, relevance: 0 };
      }
      return result.data;
    } catch (err) {
      this.#defectSink({
        kind: 'selection_error',
        detail: err instanceof Error ? err.message : String(err),
        topic: input.topic,
      });
      return { emit: false, relevance: 0 };
    }
  }
}

// ── Evidence support — the copy must be in the snippet ────────────────────────
//
// The rhetoric track refuses a finding whose quotes are not verbatim in the transcript;
// this is the same rule for a bubble and its source. It is deliberately cheap and
// deliberately blunt — three string checks, no model — because what it must catch is the
// model stating something the excerpt never said, and a false reject costs one bubble on
// a track where silence is a normal answer.

/** Initial value. Share of the copy's content words that must appear in the evidence. */
export const SUPPORT_MIN_WORD_OVERLAP = 0.6;
/** A quote shorter than this proves nothing — "the" is a substring of everything. */
const MIN_EVIDENCE_QUOTE_CHARS = 12;

export type SupportFailure = 'no_quote' | 'quote_not_verbatim' | 'unsupported_figure' | 'low_word_overlap';

const STOPWORDS: ReadonlySet<string> = new Set([
  'that', 'this', 'with', 'from', 'have', 'been', 'were', 'will', 'would', 'could', 'should',
  'their', 'there', 'which', 'while', 'about', 'after', 'before', 'being', 'because', 'into',
  'than', 'then', 'them', 'they', 'what', 'when', 'where', 'also', 'over', 'under', 'more',
  'most', 'some', 'such', 'only', 'other', 'said', 'says', 'does', 'did', 'has', 'had',
]);

/** Digits with thousands separators removed, so "1,200" and "1200" are the same figure. */
function figuresIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of normalizeForVerbatimCompare(text).matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    out.add(match[0].replace(/,/g, '').replace(/\.$/, ''));
  }
  return out;
}

function stem(word: string): string {
  return word.replace(/(ing|ed|es|s|ly)$/, '');
}

function contentStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of normalizeForVerbatimCompare(text).match(/[a-z]{4,}/g) ?? []) {
    if (!STOPWORDS.has(word)) out.add(stem(word));
  }
  return out;
}

/**
 * Returns `null` when the copy is supported by the snippet, otherwise the first check it
 * failed. `title` is accepted as evidence too — the model may legitimately lift the
 * headline from it.
 */
export function checkBubbleSupport(
  copy: { headline: string; detail: string; evidence_quote?: string | undefined },
  evidence: { snippet: string; title?: string | undefined },
): SupportFailure | null {
  const quote = typeof copy.evidence_quote === 'string' ? copy.evidence_quote.trim() : '';
  if (quote.length < MIN_EVIDENCE_QUOTE_CHARS) return 'no_quote';
  if (!isVerbatimSubstring(quote, evidence.snippet)) return 'quote_not_verbatim';

  const evidenceText = `${evidence.snippet} ${evidence.title ?? ''}`;
  const copyText = `${copy.headline} ${copy.detail}`;

  const known = figuresIn(evidenceText);
  for (const figure of figuresIn(copyText)) {
    if (!known.has(figure)) return 'unsupported_figure';
  }

  const evidenceStems = contentStems(evidenceText);
  const copyStems = [...contentStems(copyText)];
  if (copyStems.length > 0) {
    const found = copyStems.filter((w) => evidenceStems.has(w)).length;
    if (found / copyStems.length < SUPPORT_MIN_WORD_OVERLAP) return 'low_word_overlap';
  }
  return null;
}

// ── Mechanical validation of the model's own selection ───────────────────────
//
// pickBubble() is the enforcement layer described in this file's header:
// everything the SELECTION_SYSTEM_PROMPT tells the model NOT to do is checked
// again here, in code, before a SelectionResult is trusted as a real bubble.
// A model that ignores its instructions produces `null` here, not a bubble on
// screen.

export interface SelectedBubble {
  kind: ContextKind;
  subject_roster_id: string | null;
  headline: string;
  detail: string;
  source: SourceRef;
  relevance: number;
  /** The chosen candidate was a vetted dossier fact. Absent otherwise. */
  prevetted?: true;
}

export interface PickBubbleOptions {
  defectSink?: ContextDefectSink;
  /** The event's date, to tell a source about THIS event from one about an earlier one (event-facts.ts). */
  eventDate?: string;
  /** Wall clock for reading a relative publication age ("98 days ago"). Testing seam. */
  nowMs?: () => number;
}

/**
 * Runs `selector.select(input)` and validates the result against every
 * mechanical rule this file owns. Returns `null` when nothing should air —
 * which, per rule 18, includes the common and entirely correct case of
 * `emit: false`. `null` is NOT itself a defect; the defectSink calls below
 * fire only when the model said `emit: true` and produced something that
 * should not be trusted (§2's "unsourced facts never reach the screen" is the
 * sharpest of these — see the source_index check).
 */
export async function pickBubble(
  selector: BubbleSelector,
  input: SelectionInput,
  opts: PickBubbleOptions = {},
): Promise<SelectedBubble | null> {
  const defectSink = opts.defectSink ?? (() => {});
  const result = await selector.select(input);

  // Rule 18 / §7.2: emit: false is common and correct. Not a defect.
  if (!result.emit) return null;

  if (
    !result.kind ||
    typeof result.headline !== 'string' ||
    result.headline.length === 0 ||
    typeof result.detail !== 'string' ||
    result.detail.length === 0
  ) {
    defectSink({
      kind: 'schema_violation',
      detail: 'emit:true selection is missing kind, headline, or detail',
      topic: input.topic,
    });
    return null;
  }

  // §2: "unsourced facts never reach the screen. Parametric model knowledge
  // is out of scope entirely — every bubble carries provenance." A
  // source_index that does not resolve to a real retrieved candidate means
  // there is no provenance behind this bubble, whatever the model wrote. It
  // is DISCARDED here, not repaired (no fallback to "pick candidate 0", no
  // guessing) — an unsourced bubble is worse than no bubble.
  const index = result.source_index;
  const candidate =
    typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < input.candidates.length
      ? input.candidates[index]
      : undefined;
  if (!candidate) {
    defectSink({
      kind: 'unsourced_bubble',
      detail: `source_index ${JSON.stringify(index)} does not resolve to a retrieved candidate (${input.candidates.length} available)`,
      topic: input.topic,
    });
    return null;
  }

  // Evidence: when the candidate carries a snippet, the copy has to be in it. A candidate
  // with no snippet has only a title to check against, and keeps the older behaviour.
  const snippet = candidate.source.snippet?.trim();
  if (snippet) {
    const failure = checkBubbleSupport(
      { headline: result.headline, detail: result.detail, evidence_quote: result.evidence_quote },
      { snippet, title: candidate.source.title },
    );
    if (failure !== null) {
      defectSink({
        kind: 'unsupported_bubble',
        detail: `bubble copy is not supported by the source snippet (${failure}): "${result.headline}" / "${result.detail}"`,
        topic: input.topic,
      });
      return null;
    }
  }

  // Rule 17's mechanical half: reject characterisation regardless of what the
  // model believed it was doing.
  if (containsEvaluativeLanguage(result.headline) || containsEvaluativeLanguage(result.detail)) {
    defectSink({
      kind: 'selection_error',
      detail: `rejected evaluative copy (not a documented fact): "${result.headline}" / "${result.detail}"`,
      topic: input.topic,
    });
    return null;
  }

  // The event itself (event-facts.ts). A search result cannot tell this debate from an earlier one
  // between the same people, so no fact ABOUT THE EVENT airs from a search: only a fact the owner
  // vetted against its source beforehand (a dossier fact) may be about it. And any copy that speaks
  // of "the debate" as if it were this one needs a source dated on or after it.
  if (candidate.prevetted !== true) {
    const copy = `${result.headline} ${result.detail}`;
    if (isAboutTheEvent(copy)) {
      defectSink({
        kind: 'event_fact_refused',
        detail: `bubble states a fact about the event itself, which only a vetted dossier fact may do: "${result.headline}" / "${result.detail}"`,
        topic: input.topic,
      });
      return null;
    }
    if (describesThisEvent(copy) && cannotBeAboutThisEvent(candidate.source.published, opts.eventDate, (opts.nowMs ?? Date.now)())) {
      defectSink({
        kind: 'wrong_event_source',
        detail:
          `bubble speaks of the event as if it were this one, but its source (${candidate.source.publisher}, ` +
          `${candidate.source.published ?? 'undated'}) is dated before it or undated: "${result.headline}" / "${result.detail}"`,
        topic: input.topic,
      });
      return null;
    }
  }

  if (result.kind === 'record_context') {
    if (!result.subject_roster_id) {
      defectSink({
        kind: 'selection_error',
        detail: 'record_context selected with no subject_roster_id',
        topic: input.topic,
      });
      return null;
    }
    // The subject has to be one of the roster ids the pass was given (never a name, never a guess).
    if (!input.entities.includes(result.subject_roster_id)) {
      defectSink({
        kind: 'selection_error',
        detail: `record_context subject ${JSON.stringify(result.subject_roster_id)} is not one of the entities this pass resolved (${input.entities.join(', ') || 'none'})`,
        topic: input.topic,
      });
      return null;
    }
    // Rule 14, enforced mechanically: a specific date or document, no vague
    // attribution, and no explicit conspiracy/satire rating. §5: "record context is
    // rejected when its source lacks a date or specific document reference."
    if (!isEligibleForRecordContext(candidate)) {
      defectSink({
        kind: 'selection_error',
        detail:
          'record_context candidate does not meet rule 14: a specific date or document reference, ' +
          'no vague attribution, and no conspiracy/satire rating are all required',
        topic: input.topic,
      });
      return null;
    }
  }

  return {
    kind: result.kind,
    subject_roster_id: result.kind === 'record_context' ? result.subject_roster_id! : null,
    headline: result.headline,
    detail: result.detail,
    source: candidate.source,
    relevance: result.relevance,
    ...(candidate.prevetted === true ? { prevetted: true as const } : {}),
  };
}
