// ── Transcript prompt blocks — append-only and cache-friendly ────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  BREAKPOINT_BACKSTEP,
  buildTranscriptBlocks,
  CHUNK_TARGET_TOKENS,
  MIN_ESTIMATED_PREFIX_TOKENS,
} from './prompt-blocks.ts';
import type { TranscriptEntry } from './types.ts';

function entries(count: number, from = 0): TranscriptEntry[] {
  return Array.from({ length: count }, (_, k) => {
    const i = from + k;
    return {
      event_id: `evt_${i}`,
      media_ts: i,
      speaker_roster_id: i % 2 === 0 ? 'spk_a' : 'spk_b',
      speaker_label: i % 2 === 0 ? 'Alice' : 'Bob',
      text: `Remark ${i}: a sentence of ordinary length about the budget and the schedule for this evening.`,
    };
  });
}

describe('buildTranscriptBlocks', () => {
  test('appending lines never changes an earlier part — the property caching depends on', () => {
    const short = buildTranscriptBlocks(entries(200));
    const long = buildTranscriptBlocks(entries(300));

    assert.ok(short.sealedParts >= 3, 'the fixture must seal several parts');
    // Preamble + every sealed part of the shorter run is byte-identical in the longer one.
    const shared = 1 + short.sealedParts;
    assert.deepEqual(
      long.blocks.slice(0, shared).map((b) => b.text),
      short.blocks.slice(0, shared).map((b) => b.text),
    );
    assert.ok(long.sealedParts > short.sealedParts);
  });

  test('markers sit only on sealed parts, never on the volatile tail or the preamble', () => {
    const { blocks, sealedParts } = buildTranscriptBlocks(entries(200));
    const marked = blocks.map((b, i) => (b.cacheable ? i : -1)).filter((i) => i !== -1);

    assert.ok(marked.length >= 1 && marked.length <= 2, `${marked.length} markers`);
    for (const i of marked) assert.ok(i >= 1 && i <= sealedParts, 'only sealed parts carry a marker');
    assert.equal(blocks[0]!.cacheable, undefined);
    assert.equal(marked.at(-1), sealedParts, 'the newest sealed part is the one this call writes');
    assert.equal(blocks.at(-1)!.text.startsWith('TRANSCRIPT, LATEST LINES'), true);
  });

  test('a second marker sits a few parts behind the newest, once there are enough parts', () => {
    const { blocks, sealedParts } = buildTranscriptBlocks(entries(400));
    assert.ok(sealedParts > BREAKPOINT_BACKSTEP + 1);
    const marked = blocks.map((b, i) => (b.cacheable ? i : -1)).filter((i) => i !== -1);
    assert.deepEqual(marked, [sealedParts - BREAKPOINT_BACKSTEP, sealedParts]);
  });

  test('below the cache minimum no marker is placed and no cacheable prefix is reported', () => {
    const result = buildTranscriptBlocks(entries(10));
    assert.equal(result.blocks.some((b) => b.cacheable), false);
    assert.equal(result.cachedPrefixTokens, 0);
    assert.equal(result.sealedParts, 0);
  });

  test('a reported cacheable prefix always clears the minimum with headroom', () => {
    const { cachedPrefixTokens } = buildTranscriptBlocks(entries(200));
    assert.ok(cachedPrefixTokens >= MIN_ESTIMATED_PREFIX_TOKENS);
    assert.ok(MIN_ESTIMATED_PREFIX_TOKENS > 1024, 'headroom over the 1024-token Sonnet 5 minimum');
  });

  test('an empty transcript renders, and the preamble is identical across calls', () => {
    const a = buildTranscriptBlocks([]);
    const b = buildTranscriptBlocks(entries(50));
    assert.equal(a.blocks.at(-1)!.text, 'TRANSCRIPT:\n(transcript is empty)');
    assert.equal(a.blocks[0]!.text, b.blocks[0]!.text);
  });

  test('boundary fingerprints: one per sealed part, stable under appending, different when a sent line changes', () => {
    const short = buildTranscriptBlocks(entries(200));
    const long = buildTranscriptBlocks(entries(300));
    assert.equal(short.boundaries.length, short.sealedParts);
    assert.deepEqual(
      long.boundaries.slice(0, short.boundaries.length).map((b) => b.fingerprint),
      short.boundaries.map((b) => b.fingerprint),
    );
    assert.equal(new Set(long.boundaries.map((b) => b.fingerprint)).size, long.boundaries.length, 'each prefix has its own fingerprint');

    const edited = entries(200);
    edited[3] = { ...edited[3]!, text: 'A line that was changed after it was sent.' };
    const after = buildTranscriptBlocks(edited);
    assert.notEqual(after.boundaries[0]!.fingerprint, short.boundaries[0]!.fingerprint);
    assert.notEqual(after.boundaries.at(-1)!.fingerprint, short.boundaries.at(-1)!.fingerprint, 'a change in part 1 changes every later prefix');
    assert.deepEqual(buildTranscriptBlocks([]).boundaries, []);
  });

  test('parts are sealed at the target size, so no part is mostly a half-filled remainder', () => {
    const { blocks, sealedParts } = buildTranscriptBlocks(entries(200));
    for (let i = 1; i <= sealedParts; i++) {
      assert.ok(blocks[i]!.text.length / 4 >= CHUNK_TARGET_TOKENS * 0.9);
    }
  });
});
