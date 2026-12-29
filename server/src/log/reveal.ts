// ── Public log — delay-aware reveal ───────────────────────────────────────────
//
// The broadcast runs on a delay (default 45s), so a viewer hears a sentence at
//
//     session_start_wall + media_ts + delay
//
// and the pipeline hears it at session_start_wall + media_ts. A public log that
// shows pipeline output as it happens spoils the video. The rule here is that an
// event is revealed only once the viewer's video has reached it:
//
//     revealed  <=>  reveal_media_ts(event) <= (now - session_start_wall) - delay
//
// `reveal_media_ts` is media time, never emitted_at (CLAUDE.md): wall clock enters
// only as the single conversion from "now" to "how far into the media is the
// viewer", which is the one thing the delay is defined in terms of.
//
// The cut is applied to EVENTS, before projection, so every derived number — the
// per-speaker tallies, the corrections list, the grading coverage — is as of the
// same instant and nothing can leak through a summary that the transcript hides.

import type { Envelope } from '../core/envelope.ts';

/** Shipped default; `--delay` in main.ts overrides it. */
export const DEFAULT_DELAY_S = 45;

/** Tolerant read of an id list off a payload we do not own the type of. */
function idList(payload: unknown, ...keys: string[]): string[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const rec = payload as Record<string, unknown>;
  const out: string[] = [];
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x);
  }
  return out;
}

/** Media end time of every utterance, by event id. */
export function utteranceEnds(events: readonly Envelope[]): Map<string, number> {
  const ends = new Map<string, number>();
  for (const e of events) {
    if (e.type === 'utterance') {
      const p = e.payload as { media_ts_end?: number };
      ends.set(e.id, Math.max(e.media_ts, typeof p.media_ts_end === 'number' ? p.media_ts_end : e.media_ts));
    }
  }
  return ends;
}

/**
 * The media time at which a viewer on the delayed video has seen/heard everything
 * this event depends on.
 *
 *  - an utterance is revealed when it has finished (not when it starts);
 *  - anything that cites utterances (a verdict, a span finding, a `claim.unrated`)
 *    is not revealed before the last of them — a rating can never precede the
 *    words it rates;
 *  - a `decision` that released a held item took effect `held_ms` after its own
 *    media_ts, because the pre-air hold stamps the decision at hold start.
 */
export function revealMediaTs(event: Envelope, ends: ReadonlyMap<string, number>): number {
  let ts = event.media_ts;
  const payload: unknown = event.payload;

  switch (event.type) {
    case 'utterance':
      return ends.get(event.id) ?? ts;
    case 'decision': {
      const held = (payload as { held_ms?: unknown }).held_ms;
      if (typeof held === 'number' && held > 0) ts += held / 1000;
      return ts;
    }
    case 'verdict':
    case 'rhetoric.finding':
      for (const id of idList(payload, 'source_utterance_ids')) ts = Math.max(ts, ends.get(id) ?? ts);
      return ts;
    default:
      break;
  }

  // Event types this module does not own (`claim.unrated`, added by another track).
  if ((event.type as string) === 'claim.unrated') {
    for (const id of idList(payload, 'source_utterance_ids', 'utterance_ids', 'utterance_id')) {
      ts = Math.max(ts, ends.get(id) ?? ts);
    }
  }
  return ts;
}

/** Events a viewer at `cutoffMediaTs` could have seen, in the order given. */
export function filterRevealed(events: readonly Envelope[], cutoffMediaTs: number): Envelope[] {
  const ends = utteranceEnds(events);
  return events.filter((e) => revealMediaTs(e, ends) <= cutoffMediaTs);
}

/** `session.started.payload.started_at` in epoch ms, or null if not started. */
export function sessionStartWallMs(events: readonly Envelope[]): number | null {
  for (const e of events) {
    if (e.type === 'session.started') {
      const ms = Date.parse((e.payload as { started_at: string }).started_at);
      return Number.isFinite(ms) ? ms : null;
    }
  }
  return null;
}

/**
 * How far into the media the delayed viewer is at wall time `nowMs`. `-Infinity`
 * before the session has started (nothing to reveal) — never NaN, so a comparison
 * against it is always well-defined.
 */
export function delayedCutoff(startWallMs: number | null, nowMs: number, delayS: number): number {
  if (startWallMs === null) return Number.NEGATIVE_INFINITY;
  return (nowMs - startWallMs) / 1000 - delayS;
}
