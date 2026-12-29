// ── A doubtful "Democratic" inside a run of capitalised words ──────────────────
//
// Fifth real run (2026-10-13): the context track refused two topics ("... rests on a word the
// transcript was unsure of (\"Democratic\") — not acted on") although party and nationality words
// were meant to be exempt. The gate exempted them only when the WHOLE detected name was one:
// "Democratic" alone. In "the two Democratic US senate candidates" the proper-noun detector joins
// the consecutive capitalised words into one run, "Democratic US", which is not a party word, so
// the doubtful "Democratic" was labelled `proper_noun` and a topic naming it was refused.
//
// The fix is at the layer that assigns the label (gate.ts: judge the part of the name the doubtful
// span covers), with a second guard where the label is read (doubt.ts), so a log recorded before the
// fix cannot make a track refuse a topic either. Fictional speech; the shapes are the real ones.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { LowConfidenceSpan } from '../../core/envelope.ts';
import type { AsrUtterance, AsrWord } from '../types.ts';
import { claimRestsOnDoubt, doubtfulSpans } from './doubt.ts';
import { createConfidenceGate } from './gate.ts';

function utt(text: string, low: Record<string, number>, rest = 0.97): AsrUtterance {
  const words: AsrWord[] = text.split(/\s+/).map((tok, i) => ({
    word: tok,
    start: i,
    end: i + 1,
    confidence: low[tok.replace(/[^\p{L}\p{N}']/gu, '')] ?? rest,
    diarization_id: 0,
  }));
  const mean = words.reduce((a, x) => a + x.confidence, 0) / words.length;
  return { text, words, media_ts_start: 0, media_ts_end: words.length, confidence: mean, diarization_id: 0 };
}

const gate = createConfidenceGate({ onAlignmentFallback: () => {} });

test('a doubtful "Democratic" in "the two Democratic US senate candidates" gets no kind', () => {
  const r = gate.evaluate(utt('over punches tonight. I wanna welcome the two Democratic US senate candidates', { Democratic: 0.55 }));
  assert.equal(r.suppressed, false);
  assert.equal(r.low_confidence_spans.length, 1);
  assert.equal(r.low_confidence_spans[0]!.kind, undefined);
});

test('a doubtful "Democratic" before another capitalised word (Senate, Party) gets no kind', () => {
  for (const text of ['welcome to the Democratic Senate debate tonight', 'the Democratic Party platform says otherwise']) {
    const r = gate.evaluate(utt(text, { Democratic: 0.5 }));
    assert.equal(r.low_confidence_spans[0]!.kind, undefined, text);
  }
});

test('a topic that names it is therefore not "resting on doubt"', () => {
  const text = 'over punches tonight. I wanna welcome the two Democratic US senate candidates';
  const r = gate.evaluate(utt(text, { Democratic: 0.55 }));
  const u = { text, low_confidence_spans: r.low_confidence_spans };
  assert.equal(claimRestsOnDoubt('Democratic senate debate introduction and format', u), null);
});

test('the other word in the run is still judged: a doubtful "US" or a doubtful stranger is still a name', () => {
  const us = gate.evaluate(utt('I wanna welcome the two Democratic US senate candidates', { US: 0.5 }));
  assert.equal(us.low_confidence_spans[0]!.kind, 'proper_noun');
  const stranger = gate.evaluate(utt('I wanna welcome the Democratic candidate Zelda Quill tonight', { Quill: 0.5 }));
  assert.equal(stranger.low_confidence_spans[0]!.kind, 'proper_noun');
});

test('a span that covers a party word AND a stranger is still a name', () => {
  const r = gate.evaluate(utt('please welcome Democratic Zelda Quill tonight', { Democratic: 0.5, Zelda: 0.5 }));
  assert.equal(r.low_confidence_spans[0]!.kind, 'proper_noun');
});

test('doubt.ts ignores a proper_noun span that is only a party word, even in a log the old gate wrote', () => {
  const text = 'I wanna welcome the two Democratic US senate candidates';
  const start = text.indexOf('Democratic');
  const old: LowConfidenceSpan = { start, end: start + 'Democratic'.length, confidence: 0.6, kind: 'proper_noun' };
  const u = { text, low_confidence_spans: [old] };
  assert.deepEqual(doubtfulSpans(u), []);
  assert.equal(claimRestsOnDoubt('Democratic senate debate', u), null);

  const us: LowConfidenceSpan = { start: text.indexOf('US'), end: text.indexOf('US') + 2, confidence: 0.6, kind: 'proper_noun' };
  assert.equal(doubtfulSpans({ text, low_confidence_spans: [us] }).length, 1, 'a real name is still doubt');
});
