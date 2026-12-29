// ── Transcript prompt blocks — append-only, cache-friendly — §6 ───────────────
//
// The transcript is the bulk of every rhetoric call and it only ever grows at the end.
// The first version put all of it in ONE text block carrying the cache marker. That
// cannot work: a cache entry is keyed on the exact bytes of the prefix up to a marker,
// so a block that is one line longer than last time is a different block, shares no
// prefix with the entry already written, and every turn paid to write the whole
// transcript again at the cache-write rate while never reading anything back.
//
// So the transcript is cut into fixed parts that never change once complete:
//
//   [ preamble ][ part 1 ][ part 2 ] … [ part N ][ latest lines ][ lens instructions ]
//                                  ▲           ▲
//                      breakpoint (older)   breakpoint (newest sealed part)
//
//   - A part is SEALED once it holds CHUNK_TARGET_TOKENS of transcript. Whether a part is
//     sealed, and what it contains, is a function of the lines before it only — appending
//     never changes an earlier part's bytes. That is the whole point.
//   - The unsealed remainder is the "latest lines" block: small, volatile, never marked.
//   - Breakpoints go on sealed parts only. The newest one is what this call writes; the
//     previous call's breakpoint is one or a few parts back, inside the platform's
//     20-block lookback, so this call READS it and writes only the new parts.
//   - A second breakpoint a few parts earlier keeps most of the cache alive if a
//     speaker reassignment rewrites a recent part (that part and everything after it
//     must be rewritten; everything before it still hits).
//   - At most two of the platform's four breakpoints are used, all in `system`.
//
// The lens-specific instructions come AFTER the transcript, so the detector, steelman and
// receipts calls share one cache lineage instead of three — the detector writes the
// transcript, the other two read it. Nothing volatile (the turn, the candidate) is
// ever placed before the last breakpoint.
//
// Below the model's cache minimum nothing caches and a marker is pointless, so none is
// placed until the sealed prefix is comfortably over it. `cachedPrefixTokens` reports
// that figure so the cache-miss defect check can tell "should have hit" from "was too
// short to cache" (the old check could not, and cried wolf on every short transcript).

import { createHash } from 'node:crypto';
import { CACHE_MINIMUM_TOKENS, estimateTokens, SONNET_5 } from '../llm/index.ts';
import type { PromptTextBlock } from '../llm/index.ts';
import type { TranscriptEntry } from './types.ts';

/** Initial value. Estimated tokens of transcript per sealed part. Larger means fewer blocks
 *  and a bigger uncached tail; smaller means more blocks against the 20-block lookback. */
export const CHUNK_TARGET_TOKENS = 1500;

/** Initial value. How many sealed parts behind the newest the second breakpoint sits. */
export const BREAKPOINT_BACKSTEP = 3;

/** `estimateTokens` is chars/4, not a tokenizer, so a marker is only placed with 25%
 *  headroom over the model minimum rather than right at it. */
export const MIN_ESTIMATED_PREFIX_TOKENS = Math.ceil(CACHE_MINIMUM_TOKENS[SONNET_5] * 1.25);

/** Identical on every call for the life of the process — it opens the cached prefix, so a
 *  single changed byte here would invalidate everything after it. No session id, no date. */
const PREAMBLE =
  'InTruth rhetoric track — shared context for every lens.\n' +
  'Below is the session transcript so far, in numbered parts. It is append-only: each line is one ' +
  'utterance, tagged with its event id, its time in seconds, its speaker label and roster id. ' +
  'After the transcript come the instructions for the lens you are acting as, and then the task.';

export function renderTranscriptLine(e: TranscriptEntry): string {
  return `[${e.event_id} @ ${e.media_ts.toFixed(2)}s] ${e.speaker_label} (${e.speaker_roster_id ?? 'unbound'}): ${e.text}`;
}

/** Rendered once and shared by the tail and the turn highlight. */
export function renderTranscript(entries: readonly TranscriptEntry[]): string {
  if (entries.length === 0) return '(transcript is empty)';
  return entries.map(renderTranscriptLine).join('\n');
}

/**
 * The prefix as it stands at the end of one sealed part: a fingerprint of every byte from the first
 * block through that part, in order. Two calls whose fingerprints at a boundary are equal sent
 * byte-identical prefixes up to it, which is what a cache read needs; lenses.ts uses this to say,
 * on a miss, whether the prefix was the same (so the cause lies elsewhere) or which part differed.
 */
export interface PrefixBoundary {
  /** 1-based part number. */
  part: number;
  /** Index of the part's block in `blocks`. */
  block_index: number;
  fingerprint: string;
  /** Estimated tokens through this part. */
  estimated_tokens: number;
  /** A cache marker sits on this part. */
  marked: boolean;
}

export interface TranscriptBlocks {
  blocks: PromptTextBlock[];
  /** One entry per sealed part, in order. Empty while nothing is sealed. */
  boundaries: PrefixBoundary[];
  /** Estimated tokens in front of (and including) the newest marker, or 0 if nothing is marked. */
  cachedPrefixTokens: number;
  /** How many parts are sealed. */
  sealedParts: number;
}

export function buildTranscriptBlocks(entries: readonly TranscriptEntry[]): TranscriptBlocks {
  const parts: string[] = [];
  let current: string[] = [];
  let currentTokens = 0;
  for (const entry of entries) {
    const line = renderTranscriptLine(entry);
    current.push(line);
    currentTokens += estimateTokens(line) + 1; // +1 for the newline
    if (currentTokens >= CHUNK_TARGET_TOKENS) {
      parts.push(current.join('\n'));
      current = [];
      currentTokens = 0;
    }
  }

  const blocks: PromptTextBlock[] = [{ type: 'text', text: PREAMBLE }];
  const preambleTokens = estimateTokens(PREAMBLE);

  // Estimated size of the prefix ending at each sealed part.
  const prefixTokens: number[] = [];
  let running = preambleTokens;
  for (const part of parts) {
    running += estimateTokens(part) + 1;
    prefixTokens.push(running);
  }

  const newest = parts.length - 1;
  const older = newest - BREAKPOINT_BACKSTEP;
  const marked = new Set<number>();
  if (newest >= 0 && prefixTokens[newest]! >= MIN_ESTIMATED_PREFIX_TOKENS) marked.add(newest);
  if (older >= 0 && prefixTokens[older]! >= MIN_ESTIMATED_PREFIX_TOKENS) marked.add(older);

  const boundaries: PrefixBoundary[] = [];
  const hash = createHash('sha256');
  hash.update(PREAMBLE);
  parts.forEach((text, i) => {
    const blockText = `TRANSCRIPT PART ${i + 1} (complete):\n${text}`;
    blocks.push({
      type: 'text',
      text: blockText,
      ...(marked.has(i) ? { cacheable: true } : {}),
    });
    hash.update('\u0000');
    hash.update(blockText);
    boundaries.push({
      part: i + 1,
      block_index: blocks.length - 1,
      fingerprint: hash.copy().digest('hex').slice(0, 16),
      estimated_tokens: prefixTokens[i]!,
      marked: marked.has(i),
    });
  });

  if (current.length > 0 || parts.length === 0) {
    const label = parts.length === 0 ? 'TRANSCRIPT' : 'TRANSCRIPT, LATEST LINES (still growing)';
    blocks.push({
      type: 'text',
      text: `${label}:\n${current.length > 0 ? current.join('\n') : '(transcript is empty)'}`,
    });
  }

  return {
    blocks,
    boundaries,
    cachedPrefixTokens: marked.has(newest) ? prefixTokens[newest]! : 0,
    sealedParts: parts.length,
  };
}
