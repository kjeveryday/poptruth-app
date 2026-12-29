// ── Live event feed — public surface ──────────────────────────────────────────
//
// Re-exports the feed's seams and the one piece of orchestration that has an ordering
// requirement worth testing in isolation: how the feed is stopped.

import type { TranscriptionPipeline } from './pipeline.ts';
import type { AsrProvider, AudioSource } from './types.ts';

export * from './types.ts';
export * from './pipeline.ts';
export * from './asr/index.ts';
export * from './ingest/index.ts';

// ── Stopping ──────────────────────────────────────────────────────────────────

export interface FeedParts {
  /** Absent for a fixture replay, which has no audio. */
  audio: AudioSource | null;
  provider: AsrProvider;
  pipeline: TranscriptionPipeline;
}

/**
 * The order is the point:
 *
 *   1. Stop audio — nothing new is sent to the provider.
 *   2. Close the provider and WAIT. A streaming ASR holds the last seconds of audio
 *      until told the stream is over; closing flushes them as final results, and they
 *      arrive through the pipeline's still-open `handleUtterance`.
 *   3. Only then stop the pipeline, which drops anything that arrives afterwards.
 *
 * main.ts used to stop the pipeline first, so the end of every session — the closing
 * statements of a debate — was transcribed and then thrown away.
 *
 * Each step's failure is swallowed so a dead socket cannot prevent the later steps:
 * the pipeline must always end up stopped.
 */
export async function stopFeed(parts: FeedParts): Promise<void> {
  await parts.audio?.stop().catch(() => {});
  await parts.provider.close().catch(() => {});
  parts.pipeline.stop();
}
