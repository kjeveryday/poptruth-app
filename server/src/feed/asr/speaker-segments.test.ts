import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { AsrWord } from '../types.ts';
import { MIN_RUN_WORDS, majoritySpeaker, segmentBySpeaker } from './speaker-segments.ts';

/** words('a a a b b b') — one word per letter, speaker = the letter's index in "abc". */
function words(spec: string): AsrWord[] {
  return spec.split(' ').map((s, i) => ({
    word: `w${i}`,
    start: i,
    end: i + 0.5,
    confidence: 0.9,
    diarization_id: s.charCodeAt(0) - 'a'.charCodeAt(0),
  }));
}

const speakers = (spec: string): number[] => segmentBySpeaker(words(spec)).map((s) => s.diarization_id);
const sizes = (spec: string): number[] => segmentBySpeaker(words(spec)).map((s) => s.words.length);

describe('majoritySpeaker', () => {
  test('is the speaker with the most words, not the first word', () => {
    assert.equal(majoritySpeaker(words('b a a a a')), 0);
  });

  test('ties go to the longer total duration, then to whoever spoke first', () => {
    const tie = words('a a b b');
    tie[2]!.end = tie[2]!.start + 3; // b spoke longer
    assert.equal(majoritySpeaker(tie), 1);
    assert.equal(majoritySpeaker(words('a a b b')), 0);
  });
});

describe('segmentBySpeaker', () => {
  test('one speaker: a single segment holding every word', () => {
    assert.deepEqual(sizes('a a a a a'), [5]);
  });

  test('a lone mislabelled word does not flip the attribution or split the sentence', () => {
    assert.deepEqual(speakers('a a b a a a'), [0]);
    assert.deepEqual(sizes('a a b a a a'), [6]);
  });

  test('a one- or two-word blip at the edge folds into the neighbour', () => {
    assert.deepEqual(sizes('b a a a a a'), [6]);
    assert.deepEqual(speakers('b a a a a a'), [0], 'majority, not the first word');
    assert.deepEqual(sizes('a a a a a b b'), [7]);
  });

  test('a clean change between two substantial turns splits in two, in order', () => {
    assert.deepEqual(speakers('a a a a b b b b'), [0, 1]);
    assert.deepEqual(sizes('a a a a b b b b'), [4, 4]);
  });

  test('exactly MIN_RUN_WORDS on each side is enough to split', () => {
    assert.equal(MIN_RUN_WORDS, 3);
    assert.deepEqual(sizes('a a a b b b'), [3, 3]);
    assert.deepEqual(sizes('a a b b b b'), [6], 'a 2-word run is below the minimum');
  });

  test('three clean turns stay three', () => {
    assert.deepEqual(speakers('a a a b b b a a a'), [0, 1, 0]);
  });

  test('a short interjection inside one speaker is absorbed', () => {
    assert.deepEqual(sizes('a a a a b b a a a a'), [10]);
  });

  test('word order and word identity are preserved across the split', () => {
    const input = words('a a a b b b');
    const out = segmentBySpeaker(input);
    assert.deepEqual(out.flatMap((s) => s.words.map((w) => w.word)), input.map((w) => w.word));
  });

  test('empty input yields no segments', () => {
    assert.deepEqual(segmentBySpeaker([]), []);
  });
});
