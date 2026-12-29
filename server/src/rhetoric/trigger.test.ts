// ── Trigger tests — §4.2 ──────────────────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { UtterancePayload } from '../core/envelope.ts';
import { createTranscriptMemory } from './transcript.ts';
import { attachRhetoricTrigger } from './trigger.ts';
import { TURN_MAX_SECONDS, type TriggeredTurn } from './types.ts';

function makeBus(): SessionBus {
  const clock = new ManualMediaClock();
  clock.start();
  return new SessionBus({ sessionId: 'ses_TEST', clock, onSubscriberError: () => {} });
}

function utterancePayload(text: string, rosterId: string | null, tsStart: number, tsEnd: number): UtterancePayload {
  return {
    text,
    speaker: { diarization_id: 0, roster_id: rosterId, label: rosterId ? rosterId.toUpperCase() : 'Unknown', binding: rosterId ? 'auto' : 'unbound' },
    media_ts_start: tsStart,
    media_ts_end: tsEnd,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed: false,
  };
}

const TWELVE_WORDS = 'one two three four five six seven eight nine ten eleven twelve';
const FIVE_WORDS = 'one two three four five';

describe('attachRhetoricTrigger — §4.2', () => {
  test('fires on turn.changed with the accumulated turn (rule 4)', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    bus.emit('utterance', utterancePayload(TWELVE_WORDS, 'spk_a', 0, 5), 0);
    bus.emit('turn.changed', { from_roster_id: 'spk_a', to_roster_id: 'spk_b' }, 5);

    assert.equal(fired.length, 1);
    assert.equal(fired[0]!.reason, 'turn_changed');
    assert.equal(fired[0]!.speaker_roster_id, 'spk_a');
    assert.equal(fired[0]!.word_count, 12);
    assert.equal(fired[0]!.entries.length, 1);
  });

  test('skips turns under TURN_MIN_WORDS (rule 6)', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    bus.emit('utterance', utterancePayload(FIVE_WORDS, 'spk_a', 0, 2), 0);
    bus.emit('turn.changed', { from_roster_id: 'spk_a', to_roster_id: 'spk_b' }, 2);

    assert.equal(fired.length, 0, 'five words is under the ten-word minimum');
  });

  test('a turn exceeding TURN_MAX_SECONDS without a speaker change fires anyway (rule 5), and keeps firing on continued monologue', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    // Same speaker, no turn.changed, crossing TURN_MAX_SECONDS twice.
    bus.emit('utterance', utterancePayload(TWELVE_WORDS, 'spk_a', 0, 1), 0);
    bus.emit('utterance', utterancePayload(TWELVE_WORDS, 'spk_a', TURN_MAX_SECONDS + 1, TURN_MAX_SECONDS + 2), TURN_MAX_SECONDS + 1);

    assert.equal(fired.length, 1, 'first monologue-length crossing fires once');
    assert.equal(fired[0]!.reason, 'max_duration');
    assert.equal(fired[0]!.speaker_roster_id, 'spk_a');

    // Continue the same monologue for another TURN_MAX_SECONDS — must fire
    // again rather than staying silent for the rest of the speech.
    bus.emit(
      'utterance',
      utterancePayload(TWELVE_WORDS, 'spk_a', TURN_MAX_SECONDS + 1 + TURN_MAX_SECONDS + 1, TURN_MAX_SECONDS + 1 + TURN_MAX_SECONDS + 2),
      TURN_MAX_SECONDS + 1 + TURN_MAX_SECONDS + 1,
    );

    assert.equal(fired.length, 2, 'a continued monologue must keep getting evaluated, not go dark after the first fire');
    assert.equal(fired[1]!.reason, 'max_duration');
  });

  test('suppressed utterances are excluded from both the transcript and the fired turn', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    const kept = utterancePayload(TWELVE_WORDS, 'spk_a', 0, 3);
    const dropped: UtterancePayload = { ...utterancePayload('this text was never really said', 'spk_a', 3, 4), suppressed: true };

    bus.emit('utterance', kept, 0);
    bus.emit('utterance', dropped, 3);
    bus.emit('turn.changed', { from_roster_id: 'spk_a', to_roster_id: 'spk_b' }, 4);

    assert.equal(fired.length, 1);
    assert.equal(fired[0]!.entries.length, 1, 'the suppressed utterance must not appear in the turn');
    assert.equal(memory.entries.length, 1, 'the suppressed utterance must not appear in the transcript either');
  });

  test('a short first turn does not fire, but the transcript still records it for later context', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    bus.emit('utterance', utterancePayload(FIVE_WORDS, 'spk_a', 0, 1), 0);
    bus.emit('turn.changed', { from_roster_id: 'spk_a', to_roster_id: 'spk_b' }, 1);
    bus.emit('utterance', utterancePayload(TWELVE_WORDS, 'spk_b', 1, 3), 1);
    bus.emit('turn.changed', { from_roster_id: 'spk_b', to_roster_id: 'spk_a' }, 3);

    assert.equal(fired.length, 1, 'only the qualifying second turn fires');
    assert.equal(memory.entries.length, 2, 'both utterances are still in the transcript');
  });

  test('stop() detaches both subscriptions', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    const trigger = attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    trigger.stop();

    bus.emit('utterance', utterancePayload(TWELVE_WORDS, 'spk_a', 0, 1), 0);
    bus.emit('turn.changed', { from_roster_id: 'spk_a', to_roster_id: 'spk_b' }, 1);

    assert.equal(fired.length, 0);
    assert.equal(memory.entries.length, 0, 'ingestion also stops once detached');
  });

  test('stop() flushes the turn still open — the last thing said is evaluated, not silently lost', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    const trigger = attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    // No turn.changed follows: the session simply ends.
    bus.emit('utterance', utterancePayload(TWELVE_WORDS, 'spk_a', 0, 5), 0);
    assert.equal(fired.length, 0);

    trigger.stop();

    assert.equal(fired.length, 1, 'the old stop() only detached, so this turn was never evaluated');
    assert.equal(fired[0]!.reason, 'session_end');
    assert.equal(fired[0]!.speaker_roster_id, 'spk_a');
    assert.equal(fired[0]!.word_count, 12);
  });

  test('flush() is idempotent, and stop() after a flush does not fire the same turn twice', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    const trigger = attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    bus.emit('utterance', utterancePayload(TWELVE_WORDS, 'spk_a', 0, 5), 0);
    trigger.flush();
    trigger.flush();
    trigger.stop();
    trigger.stop();

    assert.equal(fired.length, 1);
  });

  test('stop() with nothing open, or only a sub-minimum turn, fires nothing', () => {
    const bus = makeBus();
    const memory = createTranscriptMemory();
    const fired: TriggeredTurn[] = [];
    const trigger = attachRhetoricTrigger(bus, memory, (t) => fired.push(t));

    bus.emit('utterance', utterancePayload(FIVE_WORDS, 'spk_a', 0, 2), 0);
    trigger.stop();

    assert.equal(fired.length, 0);
  });
});
