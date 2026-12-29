// ── Google Fact Check Tools API — claim search ────────────────────────────────
//
//   GET https://factchecktools.googleapis.com/v1alpha1/claims:search
//       ?query=…&languageCode=en&pageSize=10&key=…
//
// Free; needs an API key (GOOGLE_FACTCHECK_API_KEY — see docs/PREP.md). The response
// shape below is written from the public API documentation, NOT from a recorded live
// response: nothing in this repo has called the real endpoint. Parsing is therefore
// tolerant (a malformed entry is dropped and counted, never thrown on), and the first
// live run should diff a real payload against fixtures/factcheck/google-responses.json.
//
// This sits on the live path in front of retrieval, so it is built around ONE rule: it
// must never be the slow part. Every attempt carries a timeout, a retry only starts if
// the caller's remaining budget can cover it, and the caller's AbortSignal (the
// matcher's hard latency ceiling) cuts everything off.
//
// Non-goals: no pagination (the first page is the only page worth 1.5 s), no caching, no
// publisher filtering at the API (the blocklist is applied after, in the matcher, so one
// policy covers every source of reviews).

import { SEARCH_ATTEMPT_TIMEOUT_MS } from './types.ts';

// ── Raw response shape (public API documentation) ─────────────────────────────

export interface RawClaimReview {
  publisher?: { name?: unknown; site?: unknown };
  url?: unknown;
  title?: unknown;
  reviewDate?: unknown;
  textualRating?: unknown;
  languageCode?: unknown;
}

export interface RawClaim {
  text?: unknown;
  claimant?: unknown;
  claimDate?: unknown;
  claimReview?: unknown;
}

export interface RawFactCheckResponse {
  claims?: unknown;
  nextPageToken?: unknown;
}

// ── Parsed shape ──────────────────────────────────────────────────────────────

export interface ParsedReview {
  publisher: string;
  publisher_site: string | null;
  url: string;
  title: string | null;
  review_date: string | null;
  rating_text: string;
}

export interface ParsedClaim {
  text: string;
  claimant: string | null;
  claim_date: string | null;
  reviews: ParsedReview[];
}

export interface ParsedFactCheckResponse {
  claims: ParsedClaim[];
  /** Entries dropped for missing a required field. Reported, never silent. */
  dropped: number;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Required to keep a review: its url and its rating (a review with no rating says
 * nothing) and a publisher name. Required to keep a claim: its text and at least one kept
 * review. Everything else is optional in the API and stays null.
 */
export function parseFactCheckResponse(raw: unknown): ParsedFactCheckResponse {
  const out: ParsedFactCheckResponse = { claims: [], dropped: 0 };
  if (typeof raw !== 'object' || raw === null) return out;
  const claims = (raw as RawFactCheckResponse).claims;
  if (claims === undefined) return out; // The API returns `{}` for "no results".
  if (!Array.isArray(claims)) {
    out.dropped++;
    return out;
  }

  for (const entry of claims as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      out.dropped++;
      continue;
    }
    const c = entry as RawClaim;
    const text = str(c.text);
    const reviewsRaw = Array.isArray(c.claimReview) ? (c.claimReview as unknown[]) : [];
    if (text === null) {
      out.dropped++;
      continue;
    }

    const reviews: ParsedReview[] = [];
    let reviewsDropped = 0;
    for (const r of reviewsRaw) {
      if (typeof r !== 'object' || r === null) {
        reviewsDropped++;
        continue;
      }
      const rr = r as RawClaimReview;
      const url = str(rr.url);
      const rating = str(rr.textualRating);
      const publisherName = str(rr.publisher?.name);
      const publisherSite = str(rr.publisher?.site);
      const publisher = publisherName ?? publisherSite;
      if (url === null || rating === null || publisher === null) {
        reviewsDropped++;
        continue;
      }
      reviews.push({
        publisher,
        publisher_site: publisherSite,
        url,
        title: str(rr.title),
        review_date: str(rr.reviewDate),
        rating_text: rating,
      });
    }

    out.dropped += reviewsDropped;
    // A claim left with nothing is only counted itself if it had no malformed review to blame.
    if (reviews.length === 0) {
      if (reviewsDropped === 0) out.dropped++;
      continue;
    }
    out.claims.push({
      text,
      claimant: str(c.claimant),
      claim_date: str(c.claimDate),
      reviews,
    });
  }
  return out;
}

// ── Search seam ───────────────────────────────────────────────────────────────

export interface FactCheckSearchRequest {
  query: string;
  languageCode?: string;
  pageSize?: number;
}

export interface FactCheckSearch {
  readonly name: string;
  /** Rejects on failure; the matcher turns that into "no match" plus an event. */
  search(request: FactCheckSearchRequest, signal?: AbortSignal): Promise<unknown>;
}

/** An HTTP failure that already has its credentials stripped. */
export class FactCheckApiError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'FactCheckApiError';
    this.status = status;
  }
}

// ── GoogleFactCheckClient ─────────────────────────────────────────────────────

export const GOOGLE_FACTCHECK_ENDPOINT = 'https://factchecktools.googleapis.com/v1alpha1/claims:search';

/** Wait before the single retry. Short: the whole lookup has ~1.5 s. */
const RETRY_BACKOFF_MS = 150;

export interface GoogleFactCheckClientOptions {
  apiKey: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout. */
  attemptTimeoutMs?: number;
  /** Overridable for tests. */
  endpoint?: string;
}

export class GoogleFactCheckClient implements FactCheckSearch {
  readonly name = 'google-factcheck';

  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #attemptTimeoutMs: number;
  readonly #endpoint: string;

  constructor(opts: GoogleFactCheckClientOptions) {
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#attemptTimeoutMs = opts.attemptTimeoutMs ?? SEARCH_ATTEMPT_TIMEOUT_MS;
    this.#endpoint = opts.endpoint ?? GOOGLE_FACTCHECK_ENDPOINT;
  }

  /** Visible for tests. The key is in this URL and must never be logged. */
  buildUrl(request: FactCheckSearchRequest): string {
    const params = new URLSearchParams({
      query: request.query,
      languageCode: request.languageCode ?? 'en',
      pageSize: String(request.pageSize ?? 10),
      key: this.#apiKey,
    });
    return `${this.#endpoint}?${params.toString()}`;
  }

  /**
   * One attempt, plus one retry on a network error, a timeout, a 429 or a 5xx — and only
   * if the caller's signal has not fired. The signal IS the budget: the matcher aborts it
   * at the latency ceiling, which cuts a late retry off. A 400/401/403/404 is a
   * configuration problem (bad key, API not enabled) and retrying cannot fix it.
   */
  async search(request: FactCheckSearchRequest, signal?: AbortSignal): Promise<unknown> {
    try {
      return await this.#attempt(request, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (!isRetryable(err)) throw err;
      await sleep(RETRY_BACKOFF_MS, signal);
      return await this.#attempt(request, signal);
    }
  }

  async #attempt(request: FactCheckSearchRequest, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.#attemptTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.#fetch(this.buildUrl(request), { method: 'GET', signal: combined });
    } catch (err) {
      // Never include the URL (it carries the key) or err.cause chains that might.
      const reason = signal?.aborted ? 'aborted by caller' : timeout.aborted ? 'attempt timed out' : 'network error';
      throw new FactCheckApiError(`fact-check search failed: ${reason} (${(err as Error).name})`, null);
    }
    if (!res.ok) {
      throw new FactCheckApiError(`fact-check search responded with HTTP ${res.status}`, res.status);
    }
    try {
      return (await res.json()) as unknown;
    } catch {
      throw new FactCheckApiError('fact-check search returned a non-JSON body', res.status);
    }
  }
}

function isRetryable(err: unknown): boolean {
  if (!(err instanceof FactCheckApiError)) return false;
  return err.status === null || err.status === 429 || err.status >= 500;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
