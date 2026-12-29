// ── Span verification tests — §4.4, the hard gate ─────────────────────────────
//
// prds/rhetoric-track.md §4.4 rules 10-12, §5's edge-case table, acceptance 2.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { isVerbatimSubstring, spanVerifier, verifySpans } from './spans.ts';
import { createTranscriptMemory } from './transcript.ts';
import type { CandidateFinding, SpanFailure, TranscriptMemory } from './types.ts';

// ── Fixture-backed setup ──────────────────────────────────────────────────────

function memoryFrom(entries: Array<{ event_id: string; media_ts: number; speaker_roster_id: string | null; speaker_label: string; text: string }>) {
  const memory = createTranscriptMemory();
  for (const e of entries) memory.append(e);
  return memory;
}

function baseFinding(overrides: Partial<CandidateFinding> = {}): CandidateFinding {
  return {
    technique: 'straw_man',
    target_roster_id: 'spk_alice',
    summary: 'Characterised as a total ban — what was said was restrictions above a threshold.',
    quoted_event_id: 'evt_q',
    quoted_text: 'ban it outright',
    referent_event_id: 'evt_r',
    referent_text: 'restrictions above a threshold',
    self_confidence: 'HIGH',
    ...overrides,
  };
}

function fixtureMemory() {
  return memoryFrom([
    { event_id: 'evt_r', media_ts: 100, speaker_roster_id: 'spk_alice', speaker_label: 'Alice', text: 'I would support restrictions above a threshold, but not a ban.' },
    { event_id: 'evt_q', media_ts: 200, speaker_roster_id: 'spk_bob', speaker_label: 'Bob', text: 'So you want to ban it outright — unbelievable.' },
  ]);
}

describe('verifySpans — happy path', () => {
  test('a genuinely verbatim finding verifies', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding(), memory);
    assert.deepEqual(result, { verified: true });
  });

  test('spanVerifier.verify matches the standalone function', () => {
    const memory = fixtureMemory();
    assert.deepEqual(spanVerifier.verify(baseFinding(), memory), { verified: true });
  });
});

describe('verifySpans — the §4.4 hard gate discards, never scores low', () => {
  test('quoted_text not present in the quoted event → quoted_not_verbatim', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding({ quoted_text: 'something nobody said' }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'quoted_not_verbatim');
  });

  test('referent_text not present in the referent event → referent_not_verbatim', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding({ referent_text: 'a total ban on everything' }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'referent_not_verbatim');
  });

  test('quoted_event_id does not exist → quoted_event_missing', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding({ quoted_event_id: 'evt_never_existed' }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'quoted_event_missing');
  });

  test('referent_event_id does not exist → referent_event_missing', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding({ referent_event_id: 'evt_never_existed' }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'referent_event_missing');
  });

  test('empty referent_event_id is treated as "predates the session" → referent_predates_session', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding({ referent_event_id: '' }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'referent_predates_session');
  });

  test('referent from a suppressed utterance → referent_suppressed, distinct from missing', () => {
    const memory = createTranscriptMemory();
    memory.append({ event_id: 'evt_q', media_ts: 200, speaker_roster_id: 'spk_bob', speaker_label: 'Bob', text: 'So you want to ban it outright.' });
    memory.markSuppressed('evt_r'); // the referent event was suppressed — never appended

    const result = verifySpans(baseFinding(), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'referent_suppressed');
  });

  test('speaker straw-manning themselves → self_targeted', () => {
    const memory = memoryFrom([
      { event_id: 'evt_r', media_ts: 100, speaker_roster_id: 'spk_bob', speaker_label: 'Bob', text: 'restrictions above a threshold' },
      { event_id: 'evt_q', media_ts: 200, speaker_roster_id: 'spk_bob', speaker_label: 'Bob', text: 'so I want to ban it outright' },
    ]);
    // target_roster_id equals the roster id of whoever spoke the quoted span.
    const result = verifySpans(baseFinding({ target_roster_id: 'spk_bob' }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'self_targeted');
  });

  test('target has never spoken in the session → target_not_in_session', () => {
    const memory = fixtureMemory(); // spk_alice and spk_bob only
    const result = verifySpans(baseFinding({ target_roster_id: 'spk_absent_third_party' }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'target_not_in_session');
  });

  test('a technique outside the detectable set → technique_out_of_scope (defence in depth)', () => {
    const memory = fixtureMemory();
    const rogue = { ...baseFinding(), technique: 'ad_hominem' } as unknown as CandidateFinding;
    const result = verifySpans(rogue, memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'technique_out_of_scope');
  });

  test('a finding with no target (not identifiable) skips both target-related checks', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding({ target_roster_id: null }), memory);
    assert.deepEqual(result, { verified: true });
  });
});

describe('the fabricated-quote fixture — acceptance 2', () => {
  interface FabricatedQuoteFixture {
    transcript: Array<{ event_id: string; media_ts: number; speaker_roster_id: string | null; speaker_label: string; text: string }>;
    finding: CandidateFinding;
    expected_failure: SpanFailure;
  }

  function loadFixture(): FabricatedQuoteFixture {
    const path = new URL('../../fixtures/rhetoric/fabricated-quote.json', import.meta.url);
    return JSON.parse(readFileSync(path, 'utf8')) as FabricatedQuoteFixture;
  }

  test('a plausible but non-existent referent quote is DISCARDED outright, not scored low', () => {
    const fixture = loadFixture();
    const memory = memoryFrom(fixture.transcript);

    // The quoted span really was said — only the referent is fabricated.
    // Confirm that half independently, so a failure here can't be confused
    // with the gate rejecting the whole finding for the wrong reason.
    assert.equal(isVerbatimSubstring(fixture.finding.quoted_text, memory.textOf(fixture.finding.quoted_event_id)!), true);

    const result = verifySpans(fixture.finding, memory);

    assert.equal(result.verified, false, 'a fabricated referent must never verify');
    assert.equal(result.failure, fixture.expected_failure);
    // The SpanVerification carries no score — "not scored low" is a property
    // of the type itself: there is no confidence field to set low in the
    // first place. Discarding is the only outcome this function can express
    // for a failed verification.
    assert.equal('confidence' in result, false);
  });
});

describe('isVerbatimSubstring — exactly where the normalisation line is drawn', () => {
  test('smart double and single quotes fold to straight quotes', () => {
    assert.equal(isVerbatimSubstring('“ban it outright”', 'He said "ban it outright" on stage.'), true);
    assert.equal(isVerbatimSubstring("it’s a ban", "he said it's a ban on everything"), true);
  });

  test('en dash, em dash, and minus sign fold to a plain hyphen', () => {
    assert.equal(isVerbatimSubstring('restrictions above a threshold', 'restrictions above a threshold — not a ban'), true);
    assert.equal(isVerbatimSubstring('a well–known fact', 'that is a well-known fact, apparently'), true);
  });

  test('runs of whitespace, including newlines, collapse to a single space', () => {
    assert.equal(isVerbatimSubstring('ban it outright', 'so you\n   want to   ban   it\toutright, right?'), true);
  });

  test('comparison is case-insensitive', () => {
    assert.equal(isVerbatimSubstring('Ban It Outright', 'so you want to ban it outright now'), true);
  });

  test('an empty or whitespace-only candidate never verifies', () => {
    assert.equal(isVerbatimSubstring('', 'anything at all'), false);
    assert.equal(isVerbatimSubstring('   ', 'anything at all'), false);
  });

  test('punctuation content is NOT normalized away — an inserted comma that changes the quote fails', () => {
    // "ban, it outright" is not a substring of "ban it outright" even though
    // only a comma differs — the line is drawn at formatting-equivalent
    // encodings of the SAME characters, not at "close enough."
    assert.equal(isVerbatimSubstring('ban, it outright', 'so you want to ban it outright'), false);
  });

  test('word-level fuzziness is refused — a paraphrase does not verify', () => {
    assert.equal(isVerbatimSubstring('wants to ban it completely', 'so you want to ban it outright'), false);
  });
});

describe('verifySpans degrades honestly against a bare TranscriptMemory (no allEntries/isSuppressed)', () => {
  function bareMemory(entries: Map<string, string>): TranscriptMemory {
    return {
      entries: [],
      append() {},
      textOf: (eventId) => entries.get(eventId) ?? null,
      reattribute() {},
    };
  }

  test('still verifies a genuinely verbatim finding', () => {
    const memory = bareMemory(
      new Map([
        ['evt_q', 'so you want to ban it outright'],
        ['evt_r', 'restrictions above a threshold'],
      ]),
    );
    assert.deepEqual(verifySpans(baseFinding({ target_roster_id: null }), memory), { verified: true });
  });

  test('an unresolvable referent is reported as missing, not suppressed, when suppression cannot be known', () => {
    const memory = bareMemory(new Map([['evt_q', 'so you want to ban it outright']]));
    const result = verifySpans(baseFinding({ target_roster_id: null }), memory);
    assert.equal(result.verified, false);
    assert.equal(result.failure, 'referent_event_missing');
  });
});

// ── The quote must belong to the turn, and its speaker must be creditable ────

describe('verifySpans — turn context', () => {
  test('a quoted event outside the turn → quoted_not_in_turn', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding(), memory, { turnEventIds: new Set(['evt_somewhere_else']) });
    assert.deepEqual(result, { verified: false, failure: 'quoted_not_in_turn' });
  });

  test('a quoted event inside the turn verifies', () => {
    const memory = fixtureMemory();
    assert.deepEqual(verifySpans(baseFinding(), memory, { turnEventIds: new Set(['evt_q']) }), { verified: true });
  });

  test('an ineligible speaker on the quoted line → quoted_speaker_ineligible', () => {
    const memory = fixtureMemory();
    const result = verifySpans(baseFinding(), memory, { isEligibleSpeaker: (id) => id !== 'spk_bob' });
    assert.deepEqual(result, { verified: false, failure: 'quoted_speaker_ineligible' });
  });

  test('no context at all is the old behaviour', () => {
    assert.deepEqual(verifySpans(baseFinding(), fixtureMemory()), { verified: true });
  });
});
