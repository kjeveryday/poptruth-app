// ── Gish gallop meter ─────────────────────────────────────────────────────────
//
// prds/rhetoric-track.md §4.6, rules 17-22 (acceptance 6, 7, 12). Computed
// continuously from verdict track output. There is no detector prompt for this
// technique — it is arithmetic over a rolling window of verdicts, not a judgment
// about a single turn.
//
// Non-goals of this file:
//   - NO MODEL CALL, ever (§4.6 rule 17). If you find yourself importing
//     ../llm/client.ts here, stop — the gish gallop finding is the one rhetoric
//     finding type with no lens votes and no spans (see GishGallopFinding in
//     core/envelope.ts), precisely because nothing here is a judgment call.
//   - No reading of transcript text. This module only ever sees
//     {speaker_roster_id, media_ts, unsupported} triples derived from `verdict`
//     events — never the claim text, never the utterance. If a caller wants this
//     module to react to *what* was said rather than the verdict outcome, that
//     caller is confusing this track with the verdict track.
//   - No cross-speaker comparison or ranking. Rate and ratio are computed strictly
//     per speaker. Comparing speakers against each other for skew review
//     (acceptance 12) is a producer-console / analysis concern that consumes this
//     module's output; it does not live here.
//   - No eviction/expiry policy for recorded samples beyond what correctness at
//     query time requires. A broadcast is hours, not months, of samples per
//     speaker — unbounded per-speaker arrays are an acceptable tradeoff for the
//     simplicity of "the window filter is the only pruning."
//
// MEDIA TIME THROUGHOUT — this file must never read the wall clock, in any form.
// The broadcast runs on a ~45s delay, and a re-run can process an entire event
// faster than real time (see record/dedup.ts for the same rule, applied to claim
// dedup). Every timestamp here is `media_ts`, supplied by the caller. `evaluate()`
// takes `atMediaTs` explicitly rather than reading a clock itself, so the caller —
// not this module — is the single source of "now."

import type { GishGallopFinding, GishWindowCount, MediaTs } from '../core/envelope.ts';
import {
  GISH_CLAIMS_PER_MINUTE,
  GISH_CONFIDENCE_FLOOR,
  GISH_MAX_CONFIDENCE,
  GISH_MIN_CLAIMS,
  GISH_MIN_EMIT_CONFIDENCE,
  GISH_SUPPRESS_S,
  GISH_UNSUPPORTED_RATIO,
  GISH_WINDOW_S,
  labelForConfidence,
  type GishGallopMeter,
  type GishReading,
  type GishSample,
} from './types.ts';

// ── Confidence ────────────────────────────────────────────────────────────────
//
// §4.6 rule 22: "confidence scales with margin above both thresholds, capped at
// 0.95." This is an initial value like the rest of §4.5 — tuning it against the
// eval set is future work (see EVAL.md), not settled here.
//
// GISH_CONFIDENCE_FLOOR (types.ts) is the score assigned right at the threshold
// boundary (margin zero on both axes). It is deliberately BELOW the 0.60 rhetoric
// suppress threshold: the floor used to be 0.60 itself, so a reading that had only
// just crossed both lines fired, scored exactly the suppress threshold, and aired —
// marked provisional, but aired, however thin the margin. With the floor under the
// threshold a reading needs a real margin above both lines before it can air at all,
// and a larger one before it airs unmarked. The meter will not report a reading as
// firing until it clears GISH_MIN_EMIT_CONFIDENCE, so the 300s suppression window
// (rule 21) is never spent on a reading the policy engine would only suppress. Using
// Math.min() of the two margins, rather than an average, is deliberate: rule 20 is
// "both, always," so a speaker who blows way past the rate threshold but barely
// clears the accuracy threshold should score close to the accuracy margin, not get
// a free ride from the rate margin. The weaker of the two signals caps confidence,
// the same way it caps whether the finding fires at all.

const CONFIDENCE_FLOOR = GISH_CONFIDENCE_FLOOR;

function computeConfidence(claimsPerMinute: number, unsupportedRatio: number): number {
  const rateMargin = (claimsPerMinute - GISH_CLAIMS_PER_MINUTE) / GISH_CLAIMS_PER_MINUTE;
  const ratioMargin =
    (unsupportedRatio - GISH_UNSUPPORTED_RATIO) / (1 - GISH_UNSUPPORTED_RATIO);
  const combinedMargin = Math.min(rateMargin, ratioMargin);
  const scaled = CONFIDENCE_FLOOR + combinedMargin * (GISH_MAX_CONFIDENCE - CONFIDENCE_FLOOR);
  return Math.min(GISH_MAX_CONFIDENCE, Math.max(CONFIDENCE_FLOOR, scaled));
}

// ── Meter ─────────────────────────────────────────────────────────────────────

interface SpeakerState {
  /** Append-only. Filtered to the rolling window at query time in evaluate(). */
  samples: GishSample[];
  /** media_ts of the last time this speaker's meter fired. null before any firing.
   *  Drives the rule 21 / acceptance 7 suppression window. */
  lastFiredAtMediaTs: MediaTs | null;
}

/**
 * §4.6. Rolling 180s window, per speaker, over verdict outcomes.
 *
 * record() is fed one sample per checked claim as verdict track output arrives.
 * evaluate() is a pure query against accumulated state as of `atMediaTs` — it does
 * not depend on how many times it has been called, only on what has been recorded
 * and when the caller says "now" is (in media time).
 */
export class RollingGishGallopMeter implements GishGallopMeter {
  readonly #speakers = new Map<string | null, SpeakerState>();
  /** Samples that carry an id, so a veto, correction or reassignment can find them. */
  readonly #byId = new Map<string, GishSample>();

  record(sample: GishSample): void {
    // A private copy: the caller's object is not ours to mutate when amend()/relabel() run.
    const own = { ...sample };
    this.#stateFor(own.speaker_roster_id).samples.push(own);
    if (own.id !== undefined) this.#byId.set(own.id, own);
  }

  /** The verdict this sample came from was vetoed or killed: it no longer counts. */
  forget(id: string): void {
    const sample = this.#byId.get(id);
    if (!sample) return;
    this.#byId.delete(id);
    const state = this.#speakers.get(sample.speaker_roster_id);
    if (!state) return;
    const index = state.samples.indexOf(sample);
    if (index !== -1) state.samples.splice(index, 1);
  }

  /** The verdict was corrected to a value on the other side of FALSE/MISLEADING. */
  amend(id: string, unsupported: boolean): void {
    const sample = this.#byId.get(id);
    if (sample) sample.unsupported = unsupported;
  }

  /** A `speaker.reassigned` moved the voice behind this sample to someone else. */
  relabel(id: string, rosterId: string | null): void {
    const sample = this.#byId.get(id);
    if (!sample || sample.speaker_roster_id === rosterId) return;
    const from = this.#speakers.get(sample.speaker_roster_id);
    if (from) {
      const index = from.samples.indexOf(sample);
      if (index !== -1) from.samples.splice(index, 1);
    }
    sample.speaker_roster_id = rosterId;
    this.#stateFor(rosterId).samples.push(sample);
  }

  windowCounts(rosterId: string | null, atMediaTs: MediaTs): { claims: number; unsupported: number } {
    const state = this.#speakers.get(rosterId);
    if (!state) return { claims: 0, unsupported: 0 };
    const windowStart = atMediaTs - GISH_WINDOW_S;
    const inWindow = state.samples.filter((s) => s.media_ts > windowStart && s.media_ts <= atMediaTs);
    return { claims: inWindow.length, unsupported: inWindow.filter((s) => s.unsupported).length };
  }

  evaluate(rosterId: string | null, atMediaTs: MediaTs): GishReading | null {
    const state = this.#speakers.get(rosterId);
    // §5: "verdict track is dead → gish gallop goes quiet." A speaker who has never
    // produced a verdict-track sample yields no reading, not an error.
    if (!state) return null;

    const windowStart = atMediaTs - GISH_WINDOW_S;
    // Rolling window is (windowStart, atMediaTs] — a sample lands in the window it
    // is inside of, not the one it opens.
    const inWindow = state.samples.filter(
      (s) => s.media_ts > windowStart && s.media_ts <= atMediaTs,
    );

    // §5 / acceptance: "a speaker with fewer than 3 claims in the window gets no
    // finding — the rate is not meaningful."
    if (inWindow.length < GISH_MIN_CLAIMS) return null;

    const windowMinutes = GISH_WINDOW_S / 60;
    const claims_per_minute = inWindow.length / windowMinutes;
    const unsupportedCount = inWindow.filter((s) => s.unsupported).length;
    const unsupported_ratio = unsupportedCount / inWindow.length;

    // Rule 19/20: BOTH thresholds, always. Rate alone is an energetic speaker, not
    // a gish gallop — this boolean is the whole reason this module exists rather
    // than being three lines inside the producer console.
    const bothExceedThreshold =
      claims_per_minute >= GISH_CLAIMS_PER_MINUTE &&
      unsupported_ratio >= GISH_UNSUPPORTED_RATIO;

    // Rule 21 / acceptance 7: once fired, suppressed for 300 media-seconds. This is
    // a sustained-pattern signal, not a repeating event — re-firing every time a
    // fresh sample rolls in during the same gallop would be noise, not information.
    const suppressed =
      state.lastFiredAtMediaTs !== null &&
      atMediaTs - state.lastFiredAtMediaTs < GISH_SUPPRESS_S;

    // Confidence reflects the magnitude of the pattern (both thresholds exceeded),
    // independent of whether this particular call is suppressed — a suppressed
    // reading is still real, it just isn't re-aired. If the thresholds aren't both
    // exceeded, there is no pattern to score.
    const confidence = bothExceedThreshold
      ? computeConfidence(claims_per_minute, unsupported_ratio)
      : 0;

    // A reading that has only just crossed both lines scores under the policy's suppress
    // threshold; it is not reported as firing, so it neither emits nor starts the
    // suppression window — the next verdict may tip it over properly.
    const fires = bothExceedThreshold && !suppressed && confidence >= GISH_MIN_EMIT_CONFIDENCE;
    if (fires) {
      state.lastFiredAtMediaTs = atMediaTs;
    }

    return {
      speaker_roster_id: rosterId,
      claims_per_minute,
      unsupported_ratio,
      window_s: GISH_WINDOW_S,
      confidence,
      fires,
    };
  }

  #stateFor(rosterId: string | null): SpeakerState {
    let state = this.#speakers.get(rosterId);
    if (!state) {
      state = { samples: [], lastFiredAtMediaTs: null };
      this.#speakers.set(rosterId, state);
    }
    return state;
  }
}

// ── Display language ─────────────────────────────────────────────────────────
//
// §4.7 rule 23: "Findings must be phrased as observations about the mismatch, not
// conclusions about the speaker" — for gish gallop specifically, "12 claims in 3
// minutes, 7 not supported," never "Gish galloping." The technique name may still
// appear as a UI label (rule 24); this string is the body text, and it never
// contains the phrase "gish gallop," "gallop," or any verb describing the speaker
// (flooding, dodging, etc).
//
// claims_per_minute and unsupported_ratio are exact rationals (integer count over
// a fixed window), so recovering the underlying integer counts by multiplying back
// out is exact, not an approximation — Math.round() only guards against floating
// point noise, it never actually rounds a fraction here.

export function gishGallopSummary(reading: GishReading): string {
  const windowMinutes = reading.window_s / 60;
  const claimsCount = Math.round(reading.claims_per_minute * windowMinutes);
  const unsupportedCount = Math.round(reading.unsupported_ratio * claimsCount);
  const minuteWord = windowMinutes === 1 ? 'minute' : 'minutes';
  return `${claimsCount} claims in ${windowMinutes} ${minuteWord}, ${unsupportedCount} not supported`;
}

// ── Finding conversion ───────────────────────────────────────────────────────

/**
 * Builds the `rhetoric.finding` payload (core/envelope.ts GishGallopFinding) for a
 * reading. Returns null for a reading that didn't fire (below threshold, too few
 * claims, or suppressed) — callers must not emit anything in that case. This is
 * the only place `confidence_label` is derived for this technique, via the shared
 * `labelForConfidence()` so the HIGH/MEDIUM/LOW cutoffs stay identical across the
 * whole rhetoric track (§4.5 rule 15).
 */
export function toGishGallopFinding(
  reading: GishReading | null,
  others?: readonly GishWindowCount[],
): GishGallopFinding | null {
  if (reading === null || !reading.fires) return null;
  return {
    technique: 'gish_gallop',
    speaker_roster_id: reading.speaker_roster_id,
    claims_per_minute: reading.claims_per_minute,
    unsupported_ratio: reading.unsupported_ratio,
    window_s: reading.window_s,
    confidence: reading.confidence,
    confidence_label: labelForConfidence(reading.confidence),
    ...(others !== undefined ? { others: others.map((o) => ({ ...o })) } : {}),
  };
}
