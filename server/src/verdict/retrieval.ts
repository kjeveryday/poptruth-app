// ── Retrieval ──────────────────────────────────────────────────────────────────
//
// §3.8 rule 22: there is ONE retrieval implementation. The context track reuses
// it rather than building a second. In practice that means: the shape of a
// RetrievalResult (blocklist filtering, the date cutoff, SOURCES_KEPT, snippet
// capping) lives in exactly one place — buildRetrievalResult() below — and
// every Retriever in this file calls it. SerperRetriever and FixtureRetriever
// differ only in where the raw search payload comes from (network vs. a
// canned fixture); NativeSearchRetriever is the second *data source* rule 21
// asks us to evaluate, behind the same Retriever interface, sharing the same
// blocklist, cutoff, cap and snippet handling (its raw input is the search
// call's citation blocks, not Serper JSON, so it enters through
// buildNativeSearchResult() rather than buildRetrievalResult()).
//
// Ported from realtime-factcheck/src/background/service-worker-ex.js
// (searchWeb(), the BLOCKED_DOMAINS filter, the date-cutoff filter) and
// realtime-factcheck/src/content/overlay.js (the bias pill: since removed, see
// "Publisher names" below).
//
// Every source carries its evidence text (`snippet`): the search snippet for
// Serper, the API's citation excerpt for native search. The panel lenses judge
// from that text and the quote gate checks against it — a source with no text
// is a headline, not evidence.
//
// Non-goals: no caching layer (a PRD can add one later if latency numbers
// demand it), no query rewriting/expansion, no result re-ranking beyond the
// ordering Serper/the model already gives us, no persistence of raw search
// payloads (the session record owns durability — see prds/session-record.md).

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceRef } from '../core/envelope.ts';
import type { CitedSearchClient, EffortLevel, WebSearchEvidence, WebSearchHit } from '../llm/index.ts';
import { SONNET_5 } from '../llm/index.ts';
import { extractHostname } from './blocklist.ts';
import {
  SOURCES_KEPT,
  SOURCE_CUTOFF_DAYS_AFTER_EVENT,
  type Admission,
  type RetrievalQuery,
  type RetrievalResult,
  type Retriever,
  type SourceBlocklist,
  type SourceTier,
} from './types.ts';

// ── Serper ↔ native-search tradeoff ──────────────────────────────────────────
//
// §3.8 rule 21: evaluate native web search instead of the Serper path (the tool
// variant that works is web_search_20250305 — see NativeSearchRetriever below).
// Both are implemented, behind the same Retriever interface, deliberately not
// collapsed into one — the task is "compare them," not "pick one and delete the
// other."
//
// What native search gains:
//   - Removes a vendor, an API key, and a proxy endpoint (CLAUDE.md, §3.8 rule
//     21) — one fewer network hop and failure mode in the retrieval budget.
//   - blocked_domains is enforced by Anthropic before results ever reach us,
//     which is a stronger guarantee than our own post-hoc filter catching
//     everything the search backend chooses to return.
//   - The model can use judgment about source quality in context, rather than
//     us re-deriving "quality" from list position alone.
//
// What it loses:
//   - The tuned Serper filtering shape — answerBox and knowledgeGraph are
//     structured, distinct, highest-confidence signals in the ported design
//     (service-worker-ex.js explicitly orders evidence answerBox-first,
//     knowledgeGraph-second). Native web search has no equivalent structured
//     primitive; a knowledge-panel-quality fact has to be reconstructed from
//     prose search results by the model, with no guarantee of equivalent
//     precision.
//   - Determinism/reproducibility. Serper's JSON is stable and replayable
//     (FixtureRetriever below runs the whole pipeline offline against fixed
//     payloads). A Sonnet call with a live search tool is not something you
//     can snapshot the same way — every fixture would have to freeze the
//     *model's* output, not the underlying search result, which is a weaker
//     fixture for regression testing.
//   - Cost. The panel already makes three Sonnet calls per claim (§3.3);
//     folding retrieval into a fourth adds directly to the $6-8/event-hour
//     line item CLAUDE.md and §7 call out as the largest cost driver, on top
//     of Serper's flat per-query API cost being far cheaper than a Sonnet call
//     with tool use.
//   - Retrieval's latency budget is 6s (§7). A Sonnet round-trip that includes
//     one or more live web searches is a materially different latency profile
//     than a single Serper HTTP call, and untested against that budget here.
//
// What would need measuring before choosing between them:
//   1. Precision/recall against the hand-labelled claim set required by §8
//      acceptance — same claims through both retrievers, compare whether the
//      same defensible sources come back.
//   2. Latency distribution (p50/p95) against the 6s retrieval budget.
//   3. Cost per claim at panel-call volume, measured against the $6-8/event-hour
//      estimate in §7.
//   4. Whether blocked_domains is actually enforced reliably in practice —
//      spot-check with claims where Serper today returns blocklisted domains,
//      and confirm native search excludes them too.
//   5. Whether dropping the structured answerBox/knowledgeGraph signal
//      measurably hurts the sourcing lens's grounding quality (§3.3) — this is
//      a panel-accuracy question, not just a retrieval one.
//
// Given the above, §3.8 rule 20 stands in spirit: Serper is preferred whenever its
// key is present, and NativeSearchRetriever is what runs when it is not (see
// chooseRetriever() at the foot of this file). Native is not replacing Serper
// silently; it is the fallback, and measured numbers for it are in its own header.

// ── Publisher names ───────────────────────────────────────────────────────────
//
// There used to be a hand-written bias map here (annotateBias(), ported from the
// extension's overlay.js) that tagged 18 outlets left/center/right and showed the
// tag on air and to the lenses. The original called a `${BACKEND_URL}/api/bias`
// endpoint that this repo never had, and nothing replaced it: an editorial rating
// with no data source behind it is an assertion, not a fact. It is gone. Nothing
// in the verdict track sets or reads `bias_rating` any more (the optional field
// stays on SourceRef, and BiasRating stays exported, for the context track).
//
// What remains is display names only: a readable publisher for a handful of
// well-known hosts, falling back to the hostname. No rating of any kind.

export type BiasRating = 'left' | 'left-center' | 'center' | 'right-center' | 'right' | 'conspiracy' | 'satire';

const PUBLISHER_NAMES: Record<string, string> = {
  'bls.gov': 'U.S. Bureau of Labor Statistics',
  'federalreserve.gov': 'Federal Reserve',
  'congress.gov': 'U.S. Congress',
  'federalregister.gov': 'Federal Register',
  'reuters.com': 'Reuters',
  'apnews.com': 'Associated Press',
  'bbc.com': 'BBC News',
  'npr.org': 'NPR',
  'pbs.org': 'PBS NewsHour',
  'nytimes.com': 'The New York Times',
  'washingtonpost.com': 'The Washington Post',
  'cbsnews.com': 'CBS News',
  'wsj.com': 'The Wall Street Journal',
  'foxnews.com': 'Fox News',
  'usatoday.com': 'USA Today',
  'politifact.com': 'PolitiFact',
  'factcheck.org': 'FactCheck.org',
  'axios.com': 'Axios',
};

/** Best-effort display name for a source's publisher, given its URL. */
function publisherFor(url: string): string {
  const hostname = extractHostname(url);
  if (hostname === null) return url;
  return PUBLISHER_NAMES[hostname] ?? hostname;
}

// ── Snippets ──────────────────────────────────────────────────────────────────
//
// The evidence text. The lenses judge from this and the quote gate checks against
// it, so what is stored here is exactly what was shown. Whitespace is collapsed
// and the text capped at MAX_SNIPPET_CHARS (a search snippet is ~150-300 chars;
// the cap bounds a pathological one — it is a prompt-size guard, not a style
// choice). Cut at a word boundary, no ellipsis character appended: an appended
// "…" would be text the source never contained and a quote could then include it.

export const MAX_SNIPPET_CHARS = 400;

export function capSnippet(text: string | undefined | null): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return undefined;
  if (collapsed.length <= MAX_SNIPPET_CHARS) return collapsed;
  const cut = collapsed.slice(0, MAX_SNIPPET_CHARS);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > MAX_SNIPPET_CHARS / 2 ? cut.slice(0, lastSpace) : cut).trim();
}

// ── Date cutoff ────────────────────────────────────────────────────────────────
//
// Ported from searchWeb()'s debateDate/oneYearAfter check. Sources published
// more than SOURCE_CUTOFF_DAYS_AFTER_EVENT days after the event are dropped.
// Matches the original's conservative behavior: if either date is missing or
// unparseable, nothing is filtered (the original could only filter when both
// pageDate and the result's r.date existed).

export function withinCutoff(publishedIso: string | undefined, eventIso: string | undefined): boolean {
  if (!publishedIso || !eventIso) return true;
  const event = new Date(eventIso);
  const published = new Date(publishedIso);
  if (Number.isNaN(event.getTime()) || Number.isNaN(published.getTime())) return true;
  const cutoff = new Date(event.getTime() + SOURCE_CUTOFF_DAYS_AFTER_EVENT * 24 * 60 * 60 * 1000);
  return published.getTime() <= cutoff.getTime();
}

function addDaysIso(iso: string, days: number): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ── Admission: the source policy, applied in code ─────────────────────────────
//
// EVERY retriever runs every result through here, whatever the provider was asked to do. The
// native search is told which domains to use or avoid, and Serper is not told anything, but
// neither is trusted: nothing off-policy reaches a lens or a receipt unless it passes this.
// A plain blocklist has no admit(); the rule is then just `blocks()`, as it always was. With an
// allowlist (verdict/allowlist.ts) the blocklist still applies first.

export function admitUrl(blocklist: SourceBlocklist, url: string): Admission {
  if (blocklist.admit) return blocklist.admit(url);
  return blocklist.blocks(url) ? { admitted: false, reason: 'blocked' } : { admitted: true };
}

/** True when an allowlist is in force, so "off the list" is something worth counting. */
function allowlistInForce(blocklist: SourceBlocklist): boolean {
  return blocklist.allowlistVersion != null;
}

/**
 * Every URL a result's policy check saw, admitted or not, keyed by the result object. A side
 * table rather than a field so a RetrievalResult stays exactly what it was: the composition root
 * reads it (sources/live-blocks.ts recordRetrievals) to record rejected domains as
 * `retrieval.returned`.
 */
const checkedUrls = new WeakMap<RetrievalResult, readonly string[]>();

/** The URLs `result`'s policy check saw, in order; undefined for a result this file did not build. */
export function returnedUrls(result: RetrievalResult): readonly string[] | undefined {
  return checkedUrls.get(result);
}

function noteChecked(tally: AdmissionTally, result: RetrievalResult): RetrievalResult {
  checkedUrls.set(result, tally.seen);
  return result;
}

/** Counts what an allowlist threw away, notes every URL checked, and passes everything else through. */
class AdmissionTally {
  offList = 0;
  readonly seen: string[] = [];
  admit(blocklist: SourceBlocklist, url: string): Admission {
    const a = admitUrl(blocklist, url);
    if (!a.admitted && a.reason === 'off_list') this.offList++;
    this.seen.push(url);
    return a;
  }
}

// ── SourceRef construction ───────────────────────────────────────────────────
//
// tsconfig has exactOptionalPropertyTypes on — an optional field can be
// omitted but never explicitly set to undefined. This builds a SourceRef by
// omitting empty optional fields rather than assigning `field: value || undefined`.

function sourceRef(fields: {
  url: string;
  title?: string | undefined;
  publisher: string;
  published?: string | undefined;
  /** Raw evidence text; capped here so every retriever stores the same shape. */
  snippet?: string | undefined | null;
  /** The allowlist tier that approved it. Absent in blocklist mode. */
  tier?: SourceTier | undefined;
}): SourceRef {
  const { url, title, publisher, published, tier } = fields;
  const snippet = capSnippet(fields.snippet);
  return {
    url,
    publisher,
    ...(tier !== undefined ? { tier } : {}),
    ...(title ? { title } : {}),
    ...(published ? { published } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

// ── Raw Serper response shape ────────────────────────────────────────────────
//
// Field names match Serper's actual JSON (`link`, not `url`) — kept distinct
// from our own SourceRef so the raw-payload shape used by both the live API
// and the fixture file is exactly what Serper returns, unmodified.

export interface RawSerperOrganicResult {
  link?: string;
  title?: string;
  snippet?: string;
  date?: string;
}

export interface RawSerperAnswerBox {
  answer?: string;
  snippet?: string;
  title?: string;
  link?: string;
}

export interface RawSerperKnowledgeGraph {
  title?: string;
  description?: string;
  descriptionLink?: string;
  website?: string;
}

export interface RawSerperResponse {
  organic?: RawSerperOrganicResult[];
  answerBox?: RawSerperAnswerBox | null;
  knowledgeGraph?: RawSerperKnowledgeGraph | null;
}

// ── Shared post-processing (the "one retrieval implementation") ─────────────
//
// Ported from searchWeb() and the evidence-block ordering in
// groundAndUpdate() (service-worker-ex.js): answerBox first (highest-quality
// signal), knowledgeGraph second, then up to SOURCES_KEPT organic results in
// Serper's own relevance order.
//
// Unlike the original — which folded answerBox/knowledgeGraph into prose
// evidence text and never needed them to carry a URL — SourceRef.url is
// required (every displayed source needs one, CLAUDE.md non-negotiable 4).
// When Serper doesn't give answerBox/knowledgeGraph a real link, we drop it
// rather than fabricate one (e.g. a synthesized google.com/search URL): a
// citation that doesn't point at its actual origin is not a source, and
// inventing one to satisfy the schema would be worse than omitting it.

export function buildRetrievalResult(
  raw: RawSerperResponse,
  query: RetrievalQuery,
  blocklist: SourceBlocklist,
): RetrievalResult {
  const sources: SourceRef[] = [];
  const tally = new AdmissionTally();

  // The answer box's evidence text is its short `answer` plus its explanatory
  // `snippet`, de-duplicated (a snippet that already contains the answer stands alone).
  const answerText = raw.answerBox?.answer || raw.answerBox?.snippet;
  const answerUrl = raw.answerBox?.link;
  const answerAdmission = answerText && answerUrl ? tally.admit(blocklist, answerUrl) : null;
  if (answerText && answerUrl && answerAdmission?.admitted) {
    const { answer, snippet } = raw.answerBox ?? {};
    const answerEvidence = answer && snippet && !snippet.includes(answer) ? `${answer} — ${snippet}` : snippet || answer;
    sources.push(
      sourceRef({
        url: answerUrl,
        title: raw.answerBox?.title,
        publisher: publisherFor(answerUrl),
        snippet: answerEvidence,
        tier: answerAdmission.tier,
      }),
    );
  }

  const kgDescription = raw.knowledgeGraph?.description;
  const kgUrl = raw.knowledgeGraph?.descriptionLink || raw.knowledgeGraph?.website;
  const kgAdmission = kgDescription && kgUrl ? tally.admit(blocklist, kgUrl) : null;
  if (kgDescription && kgUrl && kgAdmission?.admitted) {
    sources.push(
      sourceRef({
        url: kgUrl,
        title: raw.knowledgeGraph?.title,
        publisher: publisherFor(kgUrl),
        snippet: kgDescription,
        tier: kgAdmission.tier,
      }),
    );
  }

  const organic = (raw.organic ?? [])
    .filter((r): r is RawSerperOrganicResult & { link: string } => typeof r.link === 'string' && r.link.length > 0)
    .map((r) => ({ r, admission: tally.admit(blocklist, r.link) }))
    .filter((x) => x.admission.admitted)
    .filter((x) => withinCutoff(x.r.date, query.event_date))
    .slice(0, SOURCES_KEPT)
    .map(({ r, admission }) =>
      sourceRef({
        url: r.link,
        title: r.title,
        publisher: publisherFor(r.link),
        published: r.date,
        snippet: r.snippet,
        tier: admission.admitted ? admission.tier : undefined,
      }),
    );

  sources.push(...organic);

  // §6: search returning nothing is not an error. Report it honestly and let
  // the panel (not this module) decide what to do — it caps confidence at
  // 0.60 (NO_EVIDENCE_CONFIDENCE_CAP in types.ts).
  return noteChecked(tally, {
    sources,
    empty: sources.length === 0,
    ...(allowlistInForce(blocklist) ? { off_list_discarded: tally.offList } : {}),
  });
}

// ── SerperRetriever ───────────────────────────────────────────────────────────
//
// Ported from searchWeb() in service-worker-ex.js: same retry count (2),
// same 500ms backoff, same "never throw — an exhausted retry becomes an empty
// result" behavior. The extension called a proxy (`${BACKEND_URL}/api/serper`)
// to keep the Serper key off the client; the server has no such constraint, so
// this calls Serper directly.

export interface SerperRetrieverOptions {
  apiKey: string;
  blocklist: SourceBlocklist;
  /** Injectable for tests — defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Defaults to 2, matching service-worker-ex.js. */
  retries?: number;
  /** Defaults to Serper's real endpoint — overridable for tests. */
  baseUrl?: string;
  /** Deadline for the whole retrieval, retries included. Default 6000 (the §7 budget). */
  timeoutMs?: number;
  /** Wait between retries. Default 500 (service-worker-ex.js). Injectable for tests. */
  backoffMs?: number;
  /**
   * Results asked of Serper per query. Default 10. In allowlist mode most of a general search
   * is off-list and thrown away AFTER the call, so main.ts asks for more (Serper bills extra
   * credits above 10: an assumption, to be read off the first real bill). The allowlist is not
   * sent to Serper as `site:` terms: a list of dozens of domains does not fit a query, and
   * splitting it into several scoped queries multiplies latency and spend. The post-filter is
   * the enforcement; `off_list_discarded` shows what it costs.
   */
  numResults?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Deadline ──────────────────────────────────────────────────────────────────
//
// §7: retrieval's budget is 6 s. A retriever that overruns it is a defect with a name,
// not a claim that quietly sits in flight: the caller gets a RetrievalTimeoutError, the
// track logs it as `retrieval_error` and drops the claim as `no_evidence`. The signal
// aborts the underlying request (fetch, or the model call) so nothing keeps working on
// an answer nobody is waiting for.

export const DEFAULT_RETRIEVAL_TIMEOUT_MS = 6_000;

export class RetrievalTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(what: string, timeoutMs: number) {
    super(`${what} exceeded its ${timeoutMs} ms retrieval deadline`);
    this.name = 'RetrievalTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export async function withDeadline<T>(
  timeoutMs: number,
  what: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RetrievalTimeoutError(what, timeoutMs));
    }, timeoutMs);
  });
  try {
    // `run` may reject after the deadline already won; Promise.race has attached a handler
    // to it, so that late rejection is not an unhandled one.
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export class SerperRetriever implements Retriever {
  readonly name = 'serper';

  readonly #apiKey: string;
  readonly #blocklist: SourceBlocklist;
  readonly #fetch: typeof fetch;
  readonly #retries: number;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #backoffMs: number;
  readonly #num: number;

  constructor(opts: SerperRetrieverOptions) {
    this.#apiKey = opts.apiKey;
    this.#blocklist = opts.blocklist;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#retries = opts.retries ?? 2;
    this.#baseUrl = opts.baseUrl ?? 'https://google.serper.dev/search';
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_RETRIEVAL_TIMEOUT_MS;
    this.#backoffMs = opts.backoffMs ?? 500;
    this.#num = opts.numResults ?? 10;
  }

  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    const raw = await withDeadline(this.#timeoutMs, `${this.name} search`, (signal) =>
      this.#search(query.claim, this.#retries, signal),
    );
    return buildRetrievalResult(raw, query, this.#blocklist);
  }

  async #search(claim: string, retriesLeft: number, signal: AbortSignal): Promise<RawSerperResponse> {
    try {
      const res = await this.#fetch(this.#baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': this.#apiKey },
        // English only in v1 (CLAUDE.md §4.2 / gl/hl ported from LANGUAGE_LOCALE.en).
        body: JSON.stringify({ q: claim, num: this.#num, gl: 'us', hl: 'en' }),
        signal,
      });
      if (!res.ok) throw new Error(`serper responded with HTTP ${res.status}`);
      return (await res.json()) as RawSerperResponse;
    } catch (err) {
      // The deadline fired: it has already rejected the caller. Do not retry or log a
      // second, misleading "failed after retries".
      if (signal.aborted) return { organic: [], answerBox: null, knowledgeGraph: null };
      if (retriesLeft > 0) {
        await sleep(this.#backoffMs);
        return this.#search(claim, retriesLeft - 1, signal);
      }
      console.error(
        '[serper] retrieval failed after retries — treating as empty ' +
          '(§6: search returning nothing is not an error):',
        err,
      );
      return { organic: [], answerBox: null, knowledgeGraph: null };
    }
  }
}

// ── FixtureRetriever ──────────────────────────────────────────────────────────
//
// Replays fixtures/verdict/serper-responses.json so the whole verdict pipeline
// runs offline, deterministically, with no API keys. Other agents' tests
// depend on this. Shares buildRetrievalResult() with SerperRetriever — the
// only difference is where the raw payload comes from.

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_FIXTURE_PATH = resolve(THIS_DIR, '../../fixtures/verdict/serper-responses.json');

export interface RetrievalFixtureEntry {
  claim: string;
  /** Informational only — tests decide what event_date to pass per-query; this documents intent. */
  event_date?: string;
  response: RawSerperResponse;
}

interface RetrievalFixtureFile {
  claims: RetrievalFixtureEntry[];
}

function loadFixtureMap(filePath: string): Map<string, RawSerperResponse> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`[FixtureRetriever] could not read fixtures at "${filePath}": ${(err as Error).message}`);
  }

  let parsed: RetrievalFixtureFile;
  try {
    parsed = JSON.parse(raw) as RetrievalFixtureFile;
  } catch (err) {
    throw new Error(`[FixtureRetriever] "${filePath}" is not valid JSON: ${(err as Error).message}`);
  }

  if (!Array.isArray(parsed.claims)) {
    throw new Error(`[FixtureRetriever] "${filePath}" is missing a "claims" array.`);
  }

  const map = new Map<string, RawSerperResponse>();
  for (const entry of parsed.claims) {
    map.set(entry.claim, entry.response);
  }
  return map;
}

export class FixtureRetriever implements Retriever {
  readonly name = 'fixture';

  readonly #blocklist: SourceBlocklist;
  readonly #byClaim: Map<string, RawSerperResponse>;

  constructor(blocklist: SourceBlocklist, fixturePath: string = DEFAULT_FIXTURE_PATH) {
    this.#blocklist = blocklist;
    this.#byClaim = loadFixtureMap(fixturePath);
  }

  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    const raw = this.#byClaim.get(query.claim);
    if (!raw) {
      console.warn(`[FixtureRetriever] no fixture for claim ${JSON.stringify(query.claim)} — treating as empty.`);
      return { sources: [], empty: true };
    }
    return buildRetrievalResult(raw, query, this.#blocklist);
  }
}

// ── NativeSearchRetriever ─────────────────────────────────────────────────────
//
// Native web search on Sonnet 5, blocked_domains derived straight from the published
// artifact (so amending docs/source-blocklist.json changes both retrievers' behavior
// with no second list to keep in sync). See the tradeoff block at the top of this file
// for what this gains and loses against SerperRetriever.
//
// MEASURED 2026-10-13, the reason this class looks the way it does. The first version
// used web_search_20260209 with a structured-output response and every claim it was
// asked about came back with no evidence (10 of 10 dropped): that tool variant filters
// results through code execution, returns each result as title + url + an opaque
// encrypted blob (no readable page text), and attaches no citations. The older
// web_search_20250305 with a plain-text response returned one search in 5.2 s on 14k
// input tokens (vs 13-20 s on 25-37k) and attached `web_search_result_location`
// citations carrying up to ~150 characters of verbatim source text each.
//
// Where the sources come from, now: ONLY from those citation blocks.
//   - one source per cited URL;
//   - `snippet` is that URL's `cited_text` values, verbatim, joined with " … " (a quote
//     that straddles the joint correctly fails the verbatim gate);
//   - title from the citation (the search result's title if the citation has none),
//     publisher from the host;
//   - a URL that was searched but never cited is NOT a source: it has no text, and a
//     headline cannot back a quote.
// The model's own sentences are discarded unread. Citations and structured output
// cannot be combined, so this is the one deliberate exception to "structured outputs
// only" (llm/types.ts CitedSearchOptions) — and nothing is parsed from prose: the
// prose exists to give the API something to attach citations to.
//
// A citation is attached by the API, not typed by the model, so unlike the previous
// version a citation does not have to match a URL in the result list to count. The
// result list is consulted only for `page_age`, which feeds the date cutoff.

export interface NativeSearchRetrieverOptions {
  llm: CitedSearchClient;
  blocklist: SourceBlocklist;
  /** CLAUDE.md: the main latency lever on Sonnet 5. Defaults to 'low' — retrieval's budget is 6s (§7). */
  effort?: EffortLevel;
  /** web_search tool invocation cap per call. Default 1: the measured 5.2 s call made one search. */
  maxUses?: number;
  /** Output cap. Small on purpose: the prose is discarded, only the citations matter. */
  maxTokens?: number;
  /** Per-call deadline; the request is aborted and a RetrievalTimeoutError thrown. Default 6000. */
  timeoutMs?: number;
}

/** What a search call was asked: short statements, each grounded in a source, so the API cites them. */
function buildNativeSearchPrompt(query: RetrievalQuery): string {
  const lines = [
    `Use web search to find evidence bearing on this claim: "${query.claim}"`,
    'Prefer primary sources and non-partisan reporting.',
    `Then write up to ${SOURCES_KEPT} short statements, one or two sentences each, saying what the search results report about the claim: the figures, dates and who did what. Ground each statement in a different source where you can. State only what the sources say; no verdict, no opinion, no conclusion about whether the claim is true.`,
  ];
  if (query.event_date) {
    const cutoff = addDaysIso(query.event_date, SOURCE_CUTOFF_DAYS_AFTER_EVENT);
    lines.push(
      cutoff
        ? `The event happened on ${query.event_date}. Prefer sources published on or before ${cutoff}.`
        : `The event happened on ${query.event_date}.`,
    );
  }
  return lines.join('\n');
}

/** Comparison key for "is this the same page": host case, fragment and a trailing slash don't count. */
function urlKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return url;
  }
}

/**
 * Pure: what the search call returned -> a RetrievalResult. Sources are the CITED urls,
 * in the order they were first cited. Blocklist and date cutoff apply exactly as for
 * Serper. `evidence` is undefined only when a caller had none to give, which yields an
 * empty result.
 */
export function buildNativeSearchResult(
  evidence: WebSearchEvidence | undefined,
  query: RetrievalQuery,
  blocklist: SourceBlocklist,
): RetrievalResult {
  if (!evidence) return { sources: [], empty: true, ...(allowlistInForce(blocklist) ? { off_list_discarded: 0 } : {}) };

  const tally = new AdmissionTally();
  const resultFor = new Map<string, WebSearchHit>();
  for (const hit of evidence.results) {
    const key = urlKey(hit.url);
    if (!resultFor.has(key)) resultFor.set(key, hit);
  }

  const cited = new Map<string, { url: string; title?: string; excerpts: string[] }>();
  for (const c of evidence.citations) {
    const key = urlKey(c.url);
    let entry = cited.get(key);
    if (!entry) {
      entry = { url: c.url, excerpts: [] };
      cited.set(key, entry);
    }
    if (c.title && entry.title === undefined) entry.title = c.title;
    if (!entry.excerpts.includes(c.cited_text)) entry.excerpts.push(c.cited_text);
  }

  const sources = [...cited.entries()]
    // Defense in depth alongside the API's own domain scoping (blocked_domains, or
    // allowed_domains in allowlist mode) — see tradeoff item 4 at the top of this file:
    // how reliably the API enforces either is exactly the thing that needs measuring.
    .map(([key, entry]) => ({ key, entry, admission: tally.admit(blocklist, entry.url) }))
    .filter((x) => x.admission.admitted)
    .filter(({ key }) => withinCutoff(resultFor.get(key)?.page_age, query.event_date))
    .slice(0, SOURCES_KEPT)
    .map(({ key, entry, admission }) =>
      sourceRef({
        url: entry.url,
        title: entry.title ?? resultFor.get(key)?.title,
        publisher: publisherFor(entry.url),
        published: resultFor.get(key)?.page_age,
        // Several excerpts from one page are joined with an ellipsis; a quote
        // that straddles the joint will (correctly) fail the verbatim gate.
        snippet: entry.excerpts.join(' … '),
        tier: admission.admitted ? admission.tier : undefined,
      }),
    );

  return noteChecked(tally, {
    sources,
    empty: sources.length === 0,
    ...(allowlistInForce(blocklist) ? { off_list_discarded: tally.offList } : {}),
  });
}

/**
 * The most domains sent to the search tool as `allowed_domains`. UNVERIFIED: the API's real
 * limit on that list's length is not documented anywhere this code could check offline, and no
 * real call has been made with a long one. 100 is a cautious guess, not a measurement. Above
 * it the call goes out with NO domain scoping at all and relies entirely on the post-filter
 * (which is always applied), and a warning is printed once.
 */
export const ALLOWED_DOMAINS_API_LIMIT = 100;

let warnedAllowedDomainsOverLimit = false;

/**
 * What to tell the search tool about domains. The tool takes `allowed_domains` OR
 * `blocked_domains`, not both in one request, so:
 *   - blocklist mode: `blocked_domains` = the blocklist (as before);
 *   - allowlist mode: `allowed_domains` = the allowlist plus the event's declared domains. The
 *     blocklist cannot ride along, and need not: a blocklisted domain is not on the allowlist
 *     (the seed is checked for it in tests), and admitUrl() applies the blocklist first anyway.
 * Path rules (opinion sections) cannot be expressed to the tool at all and are enforced
 * only by the post-filter.
 */
export function searchDomainScope(blocklist: SourceBlocklist): { blockedDomains?: string[]; allowedDomains?: string[] } {
  if (blocklist.allowedDomains && allowlistInForce(blocklist)) {
    const allowed = blocklist.allowedDomains();
    if (allowed.length <= ALLOWED_DOMAINS_API_LIMIT) return { allowedDomains: allowed };
    if (!warnedAllowedDomainsOverLimit) {
      warnedAllowedDomainsOverLimit = true;
      console.warn(
        `[retrieval] the allowlist has ${allowed.length} domains, over the ${ALLOWED_DOMAINS_API_LIMIT} this code ` +
          'assumes the search tool accepts; searching unscoped and filtering after. Expect many results to be discarded.',
      );
    }
    return {};
  }
  return { blockedDomains: blocklist.entries.map((e) => e.domain) };
}

export class NativeSearchRetriever implements Retriever {
  readonly name = 'native-web-search';

  readonly #llm: CitedSearchClient;
  readonly #blocklist: SourceBlocklist;
  readonly #effort: EffortLevel;
  readonly #maxUses: number;
  readonly #maxTokens: number;
  readonly #timeoutMs: number;

  constructor(opts: NativeSearchRetrieverOptions) {
    this.#llm = opts.llm;
    this.#blocklist = opts.blocklist;
    this.#effort = opts.effort ?? 'low';
    this.#maxUses = opts.maxUses ?? 1;
    this.#maxTokens = opts.maxTokens ?? 600;
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_RETRIEVAL_TIMEOUT_MS;
  }

  async retrieve(query: RetrievalQuery): Promise<RetrievalResult> {
    const scope = searchDomainScope(this.#blocklist);

    const { evidence } = await withDeadline(this.#timeoutMs, `${this.name} search`, (signal) =>
      this.#llm.citedSearch({
        model: SONNET_5,
        effort: this.#effort,
        // Thinking tokens come out of maxTokens (CLAUDE.md) and this call has nothing to
        // think about: it needs a search and some cited sentences. Off, explicitly.
        thinking: { type: 'disabled' },
        maxTokens: this.#maxTokens,
        webSearch: { ...scope, maxUses: this.#maxUses },
        messages: [{ role: 'user', content: buildNativeSearchPrompt(query) }],
        // One retry for a quick 429/5xx; the deadline, not the retry count, bounds the wait.
        maxRetries: 1,
        // The retriever's own deadline (withDeadline above) is the one that should report; this
        // is the client-side backstop, a beat later, so a hung call is still bounded if that
        // deadline is ever removed.
        timeoutMs: this.#timeoutMs + 500,
        signal,
      }),
    );

    return buildNativeSearchResult(evidence, query, this.#blocklist);
  }
}

// ── Choosing a retriever ─────────────────────────────────────────────────────
//
// Serper when its key is present: one HTTP call, deterministic, snippets attached,
// a fraction of the latency and cost of a Sonnet call with a search tool. Otherwise the
// native retriever. An explicit --retriever always wins and is never second-guessed.

export type RetrieverKind = 'serper' | 'native' | 'fixture';

export interface RetrieverChoice {
  kind: RetrieverKind;
  /** One line for the startup banner: which, and why. */
  reason: string;
}

export function chooseRetriever(requested: string | undefined, serperKeyPresent: boolean): RetrieverChoice {
  if (requested !== undefined) {
    if (requested !== 'serper' && requested !== 'native' && requested !== 'fixture') {
      throw new Error(`--retriever must be serper, native or fixture, got "${requested}"`);
    }
    return { kind: requested, reason: `--retriever ${requested} given` };
  }
  return serperKeyPresent
    ? { kind: 'serper', reason: 'default: SERPER_API_KEY is set' }
    : {
        kind: 'native',
        reason:
          'default: no SERPER_API_KEY, so native web search (slower, ~5 s a claim, and a Sonnet call plus a search fee each)',
      };
}
