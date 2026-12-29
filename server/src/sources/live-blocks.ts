// ── Live source blocks: the operator's eject button for a domain ──────────────
//
// During a show the operator sees a source they do not want on air (run six: foxnews.com as
// a receipt) and has no time to amend a versioned artifact. "Block this domain now" adds it
// to an in-memory set that every admission check in this process honours from that moment on:
// the set wraps the session's blocklist (withLiveBlocks), and that wrapper is what main.ts
// hands to the source policy, the retrievers, the known-claim matcher and the correction form.
// Retrieval's post-filter (verdict/retrieval.ts admitUrl) runs on every result, so a live
// block is enforced whatever the search provider was told; the provider is not sent the new
// domain, because the native search tool's domain list is the artifact's, categorised.
//
// A live block is NOT an amendment. It lasts for this process only, it is recorded as a
// `producer.source_blocked` event in the session record, and it shows on the Sources page as a
// pending proposal the owner confirms into docs/source-blocklist.json afterwards (with a
// category and a reason, like any other change) or discards. The artifact is the policy; the
// event is the record that the operator departed from it, and when.
//
// Nothing waits on this (CLAUDE.md non-negotiable 2): a block is one Set insert and one bus
// emit. There is no unblock: a block made in error is harmless for the rest of the show (one
// domain fewer) and is discarded on the Sources page.

import type { ProducerSourceBlockedPayload, RetrievalReturnedPayload, RetrievalReturnedResult } from '../core/envelope.ts';
import { extractHostname, matchesDomain } from '../verdict/blocklist.ts';
import { admitUrl, returnedUrls } from '../verdict/retrieval.ts';
import type { BlocklistCategory, Retriever, SourceBlocklist } from '../verdict/types.ts';
import { normaliseDomainInput } from './lists.ts';

export interface LiveBlock {
  domain: string;
  note: string | null;
  /** The `producer.source_blocked` event that recorded it. */
  event_id: string;
  media_ts: number;
  emitted_at: string;
}

export interface LiveBlockResult {
  ok: boolean;
  status: number;
  message: string;
}

/** The SourceBlocklist seam plus "which live block, if any, catches this URL". */
export interface LiveAwareBlocklist extends SourceBlocklist {
  liveBlockOf(url: string): LiveBlock | null;
}

const NOTE_MAX = 200;

export class LiveBlocks {
  readonly #blocks = new Map<string, LiveBlock>();
  readonly #file: SourceBlocklist;
  readonly #emit: (payload: ProducerSourceBlockedPayload) => { id: string; media_ts: number; emitted_at: string };

  /**
   * @param file  the session's blocklist as loaded from the artifact (what is already blocked)
   * @param emit  records the block (main.ts: `bus.emit('producer.source_blocked', ...)`)
   */
  constructor(file: SourceBlocklist, emit: (payload: ProducerSourceBlockedPayload) => { id: string; media_ts: number; emitted_at: string }) {
    this.#file = file;
    this.#emit = emit;
  }

  block(rawDomain: string, rawNote: string | null = null): LiveBlockResult {
    const domain = normaliseDomainInput(rawDomain);
    if (domain === null) return { ok: false, status: 400, message: `"${rawDomain}" is not a domain name (example: example.com).` };
    const category = this.#file.categoryOf(`https://${domain}/`);
    if (category !== null) {
      return { ok: false, status: 409, message: `${domain} is already on the blocklist (v${this.#file.version}, ${category}).` };
    }
    const already = this.matches(`https://${domain}/`);
    if (already !== null) return { ok: false, status: 409, message: `${domain} is already blocked for this session (via ${already.domain}).` };

    const note = rawNote === null ? null : rawNote.replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX) || null;
    const recorded = this.#emit({ domain, note, blocklist_version: this.#file.version });
    this.#blocks.set(domain, { domain, note, event_id: recorded.id, media_ts: recorded.media_ts, emitted_at: recorded.emitted_at });
    return { ok: true, status: 200, message: `${domain} is blocked for the rest of this session. Confirm it into the blocklist on the Sources page afterwards.` };
  }

  matches(url: string): LiveBlock | null {
    if (this.#blocks.size === 0) return null;
    const host = extractHostname(url);
    if (host === null) return null;
    let best: LiveBlock | null = null;
    for (const b of this.#blocks.values()) {
      if (matchesDomain(host, b.domain) && (best === null || b.domain.length > best.domain.length)) best = b;
    }
    return best;
  }

  list(): LiveBlock[] {
    return [...this.#blocks.values()];
  }
}

/**
 * The session's blocklist with the live blocks on top. Same version (the artifact's: the
 * departure is in the record, not in the version), same entries, same class rule. `categoryOf`
 * stays the artifact's, so a live-only block has no category until the owner gives it one.
 */
export function withLiveBlocks(file: SourceBlocklist, live: LiveBlocks): LiveAwareBlocklist {
  return {
    get version() {
      return file.version;
    },
    get entries() {
      return file.entries;
    },
    ...(file.interestedClass !== undefined ? { interestedClass: file.interestedClass } : {}),
    blocks: (url: string) => live.matches(url) !== null || file.blocks(url),
    categoryOf: (url: string): BlocklistCategory | null => file.categoryOf(url),
    liveBlockOf: (url: string) => live.matches(url),
  };
}

// ── Recording what retrieval returned ─────────────────────────────────────────
//
// The Sources page's review queue needs every domain a retriever returned, including the ones
// the policy threw away, and a verdict event only carries the survivors. This wraps a
// retriever and emits one `retrieval.returned` per call. It changes nothing about the result
// and cannot fail the call: a failed emit is dropped.

export interface RecordRetrievalsOptions {
  track: RetrievalReturnedPayload['track'];
  /** The policy the retriever filters with: the same object, so the outcome recorded is the one applied. */
  policy: SourceBlocklist;
  /** Marks a rejection that only a live block explains. */
  live?: Pick<LiveBlocks, 'matches'>;
  emit: (payload: RetrievalReturnedPayload) => void;
}

export function recordRetrievals(retriever: Retriever, opts: RecordRetrievalsOptions): Retriever {
  return {
    name: retriever.name,
    async retrieve(query) {
      const result = await retriever.retrieve(query);
      try {
        const kept = new Set(result.sources.map((s) => s.url));
        const seen = returnedUrls(result) ?? result.sources.map((s) => s.url);
        const results: RetrievalReturnedResult[] = [];
        const dedup = new Set<string>();
        for (const url of seen) {
          if (dedup.has(url)) continue;
          dedup.add(url);
          const domain = extractHostname(url) ?? url;
          if (kept.has(url)) {
            results.push({ url, domain, outcome: 'kept' });
            continue;
          }
          const admission = admitUrl(opts.policy, url);
          if (admission.admitted) {
            results.push({ url, domain, outcome: 'not_kept' });
          } else if (admission.reason === 'off_list') {
            results.push({ url, domain, outcome: 'off_list' });
          } else {
            const category = opts.policy.categoryOf(url);
            const liveBlock = opts.live?.matches(url) ?? null;
            results.push({
              url,
              domain,
              outcome: 'blocked',
              ...(category !== null ? { category } : {}),
              ...(liveBlock !== null && category === null ? { live_block: true as const } : {}),
            });
          }
        }
        opts.emit({ track: opts.track, retriever: retriever.name, query: query.claim, results });
      } catch {
        // Recording is a side channel. The result goes back regardless.
      }
      return result;
    },
  };
}
