// ── Span gate: words the ASR was unsure of ────────────────────────────────────
//
// A finding whose quoted or referent words include a number or a name the transcript was
// unsure of (`numeral`, `proper_noun`) is dropped at the gate — not scored low, not
// suppressed — because it may be an accusation about words nobody said.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { LowConfidenceKind } from '../core/envelope.ts';
import { verifySpans } from './spans.ts';
import { createTranscriptMemory, entryFromUtterance } from './transcript.ts';
import type { CandidateFinding, TranscriptEntry } from './types.ts';

const REFERENT = 'I would cap it at forty percent, but not ban it.';
const QUOTED = 'So you want to ban it outright, which is unbelievable.';

function entry(id: string, ts: number, roster: string, text: string, doubtful?: { word: string; kind?: LowConfidenceKind }): TranscriptEntry {
  const start = doubtful === undefined ? -1 : text.indexOf(doubtful.word);
  if (doubtful !== undefined) assert.ok(start >= 0, 'fixture: the doubtful word is in the text');
  const e: TranscriptEntry = { event_id: id, media_ts: ts, speaker_roster_id: roster, speaker_label: roster, text };
  if (doubtful !== undefined) {
    e.low_confidence_spans = [{ start, end: start + doubtful.word.length, confidence: 0.4, ...(doubtful.kind ? { kind: doubtful.kind } : {}) }];
  }
  return e;
}

function memoryWith(referent: TranscriptEntry, quoted: TranscriptEntry) {
  const memory = createTranscriptMemory();
  memory.append(referent);
  memory.append(quoted);
  return memory;
}

const FINDING: CandidateFinding = {
  technique: 'straw_man',
  target_roster_id: 'spk_alice',
  summary: 'Characterised as a total ban; what was said was a cap.',
  quoted_event_id: 'evt_q',
  quoted_text: 'ban it outright',
  referent_event_id: 'evt_r',
  referent_text: 'cap it at forty percent',
  self_confidence: 'HIGH',
};

describe('verifySpans — doubtful words', () => {
  test('a clean finding still verifies', () => {
    const m = memoryWith(entry('evt_r', 100, 'spk_alice', REFERENT), entry('evt_q', 200, 'spk_bob', QUOTED));
    assert.deepEqual(verifySpans(FINDING, m), { verified: true });
  });

  test('a doubtful NUMERAL in the referent words drops the finding', () => {
    const m = memoryWith(entry('evt_r', 100, 'spk_alice', REFERENT, { word: 'forty', kind: 'numeral' }), entry('evt_q', 200, 'spk_bob', QUOTED));
    assert.deepEqual(verifySpans(FINDING, m), { verified: false, failure: 'rests_on_doubt' });
  });

  test('a doubtful PROPER NOUN in the quoted words drops the finding', () => {
    const quoted = 'So you want to ban Medicaid outright, which is unbelievable.';
    const m = memoryWith(
      entry('evt_r', 100, 'spk_alice', REFERENT),
      entry('evt_q', 200, 'spk_bob', quoted, { word: 'Medicaid', kind: 'proper_noun' }),
    );
    const f: CandidateFinding = { ...FINDING, quoted_text: 'ban Medicaid outright' };
    assert.deepEqual(verifySpans(f, m), { verified: false, failure: 'rests_on_doubt' });
  });

  test('a doubtful word elsewhere in the line, outside the quoted words, does not matter', () => {
    const m = memoryWith(
      entry('evt_r', 100, 'spk_alice', REFERENT),
      entry('evt_q', 200, 'spk_bob', QUOTED, { word: 'unbelievable', kind: 'proper_noun' }),
    );
    assert.deepEqual(verifySpans(FINDING, m), { verified: true });
  });

  test('an expected_name or an ordinary doubtful word is not doubt', () => {
    for (const kind of ['expected_name', undefined] as const) {
      const m = memoryWith(
        entry('evt_r', 100, 'spk_alice', REFERENT, { word: 'forty', ...(kind ? { kind } : {}) }),
        entry('evt_q', 200, 'spk_bob', QUOTED),
      );
      assert.deepEqual(verifySpans(FINDING, m), { verified: true }, String(kind));
    }
  });

  test('a finding that fails another gate is reported as that one', () => {
    const m = memoryWith(entry('evt_r', 100, 'spk_alice', REFERENT, { word: 'forty', kind: 'numeral' }), entry('evt_q', 200, 'spk_bob', QUOTED));
    const f: CandidateFinding = { ...FINDING, quoted_text: 'a sentence nobody said' };
    assert.equal(verifySpans(f, m).failure, 'quoted_not_verbatim');
  });

  test('entryFromUtterance carries the spans onto the transcript entry, and omits them when there are none', () => {
    const base = {
      text: 'forty percent',
      speaker: { diarization_id: 1, roster_id: 'spk_alice', label: 'Alice', binding: 'auto' as const },
      media_ts_start: 1,
      media_ts_end: 2,
      asr_confidence: 0.9,
      suppressed: false,
    };
    const env = (spans: Array<{ start: number; end: number; confidence: number; kind?: LowConfidenceKind }>) =>
      ({ id: 'evt_1', media_ts: 1, payload: { ...base, low_confidence_spans: spans } }) as never;
    assert.deepEqual(entryFromUtterance(env([{ start: 0, end: 5, confidence: 0.3, kind: 'numeral' }]))?.low_confidence_spans, [
      { start: 0, end: 5, confidence: 0.3, kind: 'numeral' },
    ]);
    assert.equal('low_confidence_spans' in (entryFromUtterance(env([])) ?? {}), false);
  });
});
