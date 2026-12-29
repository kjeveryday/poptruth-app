// ── Span verification — the hard gate — §4.4 ──────────────────────────────────
//
// The most important file in this track. §4.4 rule 11: "A finding whose spans
// do not verify is DISCARDED OUTRIGHT, regardless of lens votes. It is not
// scored low — it is dropped." The rationale (§4.4, and CLAUDE.md's framing
// of this whole track): a quote either appears in the transcript or it
// doesn't — that is the one place in this pipeline with an objective, cheap,
// mechanical truth check available, and using it as a gate rather than one
// vote among three makes the worst failure mode — airing an accusation
// supported by a fabricated quote — structurally impossible.
//
// "Structurally impossible" is a property of the CALLING code, not of this
// file alone: this file only ever returns a SpanVerification describing
// whether a finding verified. It has no way to emit anything, no reference to
// a bus, no side effect on anything downstream. lenses.ts (the only caller)
// is written so that `verify()` is called exactly once per candidate, its
// result gates a single early `continue`/drop, and nothing past that point
// ever again touches a candidate that didn't pass — see lenses.ts's
// `evaluateTurn` for exactly where that gate sits, before steelman/receipts
// are even called, so a hallucinated quote never reaches a lens call, let
// alone a confidence score. There is no code path from an unverified finding
// to `RhetoricSpanFinding[]`.
//
// Non-goals: no scoring, no lens calls, no defect emission (spans.ts is a
// pure function of (finding, memory) → SpanVerification; logging failures as
// defects is lenses.ts's job — see rule 12 — so this file stays trivially
// testable and has nothing to mock).

import type {
  CandidateFinding,
  SpanFailure,
  SpanVerification,
  SpanVerificationContext,
  SpanVerifier,
  TranscriptEntry,
  TranscriptMemory,
} from './types.ts';
import { isVerbatimSubstring } from '../core/verbatim.ts';
import { claimRestsOnDoubt } from '../feed/confidence/doubt.ts';
import type { RhetoricTranscriptMemory } from './transcript.ts';

// ── Verbatim comparison — exactly where the line is drawn, and why ───────────
//
// "Verbatim substring" cannot mean byte-identical: the same words can arrive
// from an LLM's JSON output with different Unicode forms for a quote mark, a
// dash, or a run of whitespace than the ASR transcript used, with zero
// semantic difference. Refusing those would kill real findings on
// formatting noise, which defeats the point of having a gate at all — a gate
// that also blocks the truth isn't a gate, it's noise with worse failure
// modes. So this comparator normalizes exactly four things, and nothing more:
//
//   1. Unicode NFKC normalization — canonicalizes compatibility/width
//      variants (e.g. full-width forms) to their standard form.
//   2. Smart-quote folding — curly single/double quotes and their
//      typographic cousins (prime marks) fold to the straight ASCII
//      equivalents. A quote captured by ASR with straight quotes and echoed
//      by the model with curly ones (or vice versa) is the same words.
//   3. Dash folding — en dash, em dash, and the Unicode minus sign fold to a
//      plain hyphen. Models routinely "prettify" a spoken pause into an
//      em dash even while genuinely trying to quote verbatim.
//   4. Whitespace collapsing — any run of whitespace (including newlines,
//      tabs, non-breaking spaces introduced by NFKC) collapses to a single
//      space, and the result is trimmed. Multi-line transcript formatting
//      must not be able to break a same-line quote.
//   5. Case folding — comparison is case-insensitive. Capitalization carries
//      no content difference, and ASR casing conventions (e.g. always
//      capitalizing a word the model would render in sentence case, or vice
//      versa) are exactly the kind of formatting noise this gate should not
//      be sensitive to.
//
// Deliberately NOT normalized, because loosening any of these would let the
// gate pass something that isn't actually verbatim:
//
//   - Punctuation is otherwise left alone. A period, comma, or question mark
//     the model adds, drops, or moves changes what was "quoted" in a way a
//     formatting normalizer has no business papering over.
//   - No word-level fuzzy or edit-distance matching. "Close enough" is
//     exactly the property this gate exists to refuse — the whole point is
//     that a quote either appears or it doesn't.
//   - No reordering, truncation, or partial-word matching. The comparison is
//     a plain substring check (`includes`) on the normalized strings, in the
//     original order.
//   - An empty (or whitespace-only) candidate never verifies — a blank
//     "quote" trivially "appears" in any non-empty text via the empty-string
//     substring rule, which would silently defeat the gate.
//
// This is a strictness line, not a fuzziness line: everything normalized
// above is a different encoding of the identical character sequence, never a
// different sequence. Anything that changes what the words actually were
// stays unnormalized, and fails the gate.

// The comparison itself lives in core/verbatim.ts, shared with the verdict track's quote
// gate and the context track's support check. It used to be copied here; the rules above
// describe exactly what that one function does.
export { isVerbatimSubstring } from '../core/verbatim.ts';

// ── Reaching for the richer capabilities when available ─────────────────────
//
// verify()'s signature is sealed to the bare `TranscriptMemory` from
// types.ts (must implement exactly, per the seam). transcript.ts's real
// implementation additionally offers `allEntries()`/`isSuppressed()`
// (RhetoricTranscriptMemory) — this file duck-types onto those when present
// and degrades honestly when they aren't (a bare test double implementing
// only the sealed interface still works; it just can't distinguish
// "suppressed" from "never seen", which is the correct degradation for a
// memory that doesn't track suppression at all).

function fullEntries(memory: TranscriptMemory): readonly TranscriptEntry[] {
  const rich = memory as Partial<RhetoricTranscriptMemory>;
  return typeof rich.allEntries === 'function' ? rich.allEntries() : memory.entries;
}

function isSuppressedEventId(memory: TranscriptMemory, eventId: string): boolean {
  const rich = memory as Partial<RhetoricTranscriptMemory>;
  return typeof rich.isSuppressed === 'function' ? rich.isSuppressed(eventId) : false;
}

function speakerOfEvent(memory: TranscriptMemory, eventId: string): string | null {
  const entry = fullEntries(memory).find((e) => e.event_id === eventId);
  return entry ? entry.speaker_roster_id : null;
}

/** §2 / §5: "technique targets a person not in the session... no referent to
 *  check against." Approximated as "this roster id has spoken at least once
 *  in this transcript" — the closest thing to session membership this file
 *  has visibility into (it has no separate roster list, only the transcript
 *  itself). A person who is only ever talked about, never a speaker, is
 *  exactly the "absent third party" §2 puts out of scope. */
function hasSpokenInSession(memory: TranscriptMemory, rosterId: string): boolean {
  return fullEntries(memory).some((e) => e.speaker_roster_id === rosterId);
}

function fail(failure: SpanFailure): SpanVerification {
  return { verified: false, failure };
}

/**
 * §4.4 rules 10-12 and the §5 edge-case table, in one gate. Order matters
 * only for which failure reason is reported when several would apply — every
 * branch below is a hard `return`, so nothing after a failing check runs.
 */
export function verifySpans(
  finding: CandidateFinding,
  memory: TranscriptMemory,
  context: SpanVerificationContext = {},
): SpanVerification {
  // §5 "detector returns a technique outside the three": defence in depth.
  // output_config.format should already constrain this at the API level, but
  // CandidateFinding.technique is a compile-time promise, not a runtime one —
  // a value that slipped past JSON validation upstream must still be caught
  // by the one gate everything routes through.
  if (finding.technique !== 'straw_man' && finding.technique !== 'whataboutism') {
    return fail('technique_out_of_scope');
  }

  // ── Quoted span — the utterance constituting the technique ────────────────

  if (!finding.quoted_event_id) return fail('quoted_event_missing');
  const quotedFullText = memory.textOf(finding.quoted_event_id);
  if (quotedFullText === null) return fail('quoted_event_missing');
  if (!isVerbatimSubstring(finding.quoted_text, quotedFullText)) return fail('quoted_not_verbatim');

  // The finding is credited to whoever SAID the quoted line, so the line has to belong
  // to the turn this evaluation was about — a quote reaching back into someone else's
  // earlier turn would pin the technique on the wrong person. And that person has to be
  // somebody a technique can be attributed to (not the moderator, not an unbound voice).
  if (context.turnEventIds && !context.turnEventIds.has(finding.quoted_event_id)) {
    return fail('quoted_not_in_turn');
  }
  if (context.isEligibleSpeaker && !context.isEligibleSpeaker(speakerOfEvent(memory, finding.quoted_event_id))) {
    return fail('quoted_speaker_ineligible');
  }

  // ── Referent span — what was actually said ────────────────────────────────
  //
  // An empty referent_event_id is treated as the model honestly signalling
  // "no in-session event backs this" (§5 "referent span predates the
  // session" — the detector prompt tells it to return no finding rather than
  // cite something outside the transcript, so a blank id is the model
  // following that instruction, not a malformed response). A non-empty id
  // that doesn't resolve is a hallucinated citation instead — that's
  // `referent_event_missing`, checked separately below.

  if (!finding.referent_event_id || finding.referent_event_id.trim() === '') {
    return fail('referent_predates_session');
  }
  const referentFullText = memory.textOf(finding.referent_event_id);
  if (referentFullText === null) {
    if (isSuppressedEventId(memory, finding.referent_event_id)) return fail('referent_suppressed');
    return fail('referent_event_missing');
  }
  if (!isVerbatimSubstring(finding.referent_text, referentFullText)) return fail('referent_not_verbatim');

  // ── Referent / target sanity — §5 ─────────────────────────────────────────

  const quotedSpeakerRosterId = speakerOfEvent(memory, finding.quoted_event_id);
  if (
    finding.target_roster_id !== null &&
    quotedSpeakerRosterId !== null &&
    finding.target_roster_id === quotedSpeakerRosterId
  ) {
    // §5 "speaker straw-mans themselves": the person who said the quoted
    // span IS the alleged target. Not a technique against anyone.
    return fail('self_targeted');
  }
  if (finding.target_roster_id !== null && !hasSpokenInSession(memory, finding.target_roster_id)) {
    return fail('target_not_in_session');
  }

  // ── Doubt — the words themselves may not be what was said ─────────────────
  //
  // Last, so a finding that fails for any other reason is reported as that. The text checked
  // is the quoted / referent WORDS (already shown to be verbatim in the line), against the
  // spans the ASR was unsure of in the line they came from.
  for (const [eventId, text] of [
    [finding.quoted_event_id, finding.quoted_text],
    [finding.referent_event_id, finding.referent_text],
  ] as const) {
    const entry = fullEntries(memory).find((e) => e.event_id === eventId);
    if (entry && claimRestsOnDoubt(text, { text: entry.text, low_confidence_spans: entry.low_confidence_spans ?? [] }) !== null) {
      return fail('rests_on_doubt');
    }
  }

  return { verified: true };
}

export const spanVerifier: SpanVerifier = { verify: verifySpans };
