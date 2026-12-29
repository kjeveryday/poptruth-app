// ── Transcript memory tests ───────────────────────────────────────────────────

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createFindingRegistry,
  createTranscriptMemory,
  entryFromUtterance,
  ingestUtterance,
} from './transcript.ts';
import type { Envelope, RhetoricSpanFinding, UtterancePayload } from '../core/envelope.ts';

let seq = 0;

function utteranceEvent(overrides: Partial<UtterancePayload> & { id?: string; media_ts?: number } = {}): Envelope<'utterance'> {
  seq += 1;
  const payload: UtterancePayload = {
    text: 'the sky is blue today',
    speaker: { diarization_id: 0, roster_id: 'spk_alice', label: 'Alice', binding: 'auto' },
    media_ts_start: seq,
    media_ts_end: seq + 1,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed: false,
    ...overrides,
  };
  return {
    v: 1,
    id: overrides.id ?? `evt_TEST${seq}`,
    session_id: 'ses_TEST',
    type: 'utterance',
    seq,
    emitted_at: new Date(0).toISOString(),
    media_ts: overrides.media_ts ?? seq,
    payload,
  };
}

function finding(overrides: Partial<RhetoricSpanFinding> = {}): RhetoricSpanFinding {
  return {
    technique: 'straw_man',
    speaker_roster_id: 'spk_bob',
    target_roster_id: 'spk_alice',
    source_utterance_ids: ['evt_Q', 'evt_R'],
    summary: 'Characterised as a total ban — what was said was restrictions above a threshold.',
    quoted_span: { event_id: 'evt_Q', text: 'ban it outright', media_ts: 10 },
    referent_span: { event_id: 'evt_R', text: 'restrictions above a threshold', media_ts: 5 },
    confidence: 0.9,
    confidence_label: 'HIGH',
    lens_votes: { detector: true, steelman: true, receipts: true },
    ...overrides,
  };
}

describe('createTranscriptMemory — §4.1', () => {
  test('append + entries round-trip in order', () => {
    const memory = createTranscriptMemory();
    memory.append({ event_id: 'evt_1', media_ts: 1, speaker_roster_id: 'spk_a', speaker_label: 'A', text: 'one' });
    memory.append({ event_id: 'evt_2', media_ts: 2, speaker_roster_id: 'spk_b', speaker_label: 'B', text: 'two' });
    assert.deepEqual(
      memory.entries.map((e) => e.event_id),
      ['evt_1', 'evt_2'],
    );
  });

  test('textOf returns the exact text for a known event id, null otherwise', () => {
    const memory = createTranscriptMemory();
    memory.append({ event_id: 'evt_1', media_ts: 1, speaker_roster_id: null, speaker_label: 'A', text: 'hello world' });
    assert.equal(memory.textOf('evt_1'), 'hello world');
    assert.equal(memory.textOf('evt_missing'), null);
  });

  test('reattribute renames speaker_roster_id across all matching entries', () => {
    const memory = createTranscriptMemory();
    memory.append({ event_id: 'evt_1', media_ts: 1, speaker_roster_id: 'spk_old', speaker_label: 'A', text: 'one' });
    memory.append({ event_id: 'evt_2', media_ts: 2, speaker_roster_id: 'spk_old', speaker_label: 'A', text: 'two' });
    memory.append({ event_id: 'evt_3', media_ts: 3, speaker_roster_id: 'spk_other', speaker_label: 'B', text: 'three' });

    memory.reattribute('spk_old', 'spk_new');

    assert.deepEqual(
      memory.entries.map((e) => e.speaker_roster_id),
      ['spk_new', 'spk_new', 'spk_other'],
    );
  });

  test('§5: never truncates under normal size — every appended entry is still present', () => {
    const memory = createTranscriptMemory();
    for (let i = 0; i < 500; i++) {
      memory.append({ event_id: `evt_${i}`, media_ts: i, speaker_roster_id: 'spk_a', speaker_label: 'A', text: `line ${i}` });
    }
    assert.equal(memory.entries.length, 500);
  });

  test('§5: overflow logs loudly once and falls back `entries` to the most recent window, while allEntries()/textOf() keep full history', () => {
    const overflowCalls: string[] = [];
    // Small thresholds so the test doesn't need megabytes of fixture text.
    // estimateTokens ~= ceil(chars/4), so a 40-char entry is ~10 tokens.
    const memory = createTranscriptMemory({
      onOverflow: (detail) => overflowCalls.push(detail),
      contextWindowTokens: 50,
      fallbackTokens: 20,
    });

    for (let i = 0; i < 20; i++) {
      memory.append({
        event_id: `evt_${i}`,
        media_ts: i,
        speaker_roster_id: 'spk_a',
        speaker_label: 'A',
        text: 'x'.repeat(40), // ~10 tokens each
      });
    }

    // Well over the 50-token window by now.
    const windowed = memory.entries;
    assert.ok(windowed.length < 20, 'entries() should have fallen back to a smaller window');
    assert.equal(memory.allEntries().length, 20, 'allEntries() must keep the full, unwindowed history');
    assert.equal(memory.textOf('evt_0'), 'x'.repeat(40), 'textOf() must still find an entry outside the fallback window');
    assert.equal(overflowCalls.length, 1, 'onOverflow should fire once, not once per read');
    assert.match(overflowCalls[0]!, /exceeding the 50-token context window/);

    // Reading again while still overflowed must not log a second time.
    void memory.entries;
    assert.equal(overflowCalls.length, 1);
  });
});

describe('entryFromUtterance / ingestUtterance — §3.1 suppressed exclusion', () => {
  test('a normal utterance becomes a tagged transcript entry', () => {
    const event = utteranceEvent({ text: 'inflation peaked at nine percent' });
    const entry = entryFromUtterance(event);
    assert.ok(entry);
    assert.equal(entry!.event_id, event.id);
    assert.equal(entry!.media_ts, event.media_ts);
    assert.equal(entry!.text, 'inflation peaked at nine percent');
    assert.equal(entry!.speaker_roster_id, 'spk_alice');
    assert.equal(entry!.speaker_label, 'Alice');
  });

  test('a suppressed utterance produces no entry', () => {
    const event = utteranceEvent({ suppressed: true });
    assert.equal(entryFromUtterance(event), null);
  });

  test('ingestUtterance appends non-suppressed utterances and skips suppressed ones', () => {
    const memory = createTranscriptMemory();
    const kept = utteranceEvent({ text: 'kept' });
    const dropped = utteranceEvent({ suppressed: true, text: 'dropped — nobody said this' });

    ingestUtterance(memory, kept);
    ingestUtterance(memory, dropped);

    assert.deepEqual(
      memory.entries.map((e) => e.text),
      ['kept'],
    );
    assert.equal(memory.textOf(dropped.id), null, 'a suppressed utterance is never appended');
  });

  test('ingestUtterance marks a suppressed event id distinctly from one never seen at all', () => {
    const memory = createTranscriptMemory();
    const dropped = utteranceEvent({ suppressed: true });

    ingestUtterance(memory, dropped);

    assert.equal(memory.isSuppressed(dropped.id), true);
    assert.equal(memory.isSuppressed('evt_never_seen'), false);
  });
});

describe('createTranscriptMemory — reassign(), keyed by diarization id', () => {
  function seeded() {
    const memory = createTranscriptMemory();
    // d1 is Alice, d2 is Bob.
    memory.append({ event_id: 'e1', media_ts: 1, speaker_roster_id: 'spk_alice', speaker_label: 'A', text: 'one', diarization_id: 1 });
    memory.append({ event_id: 'e2', media_ts: 2, speaker_roster_id: 'spk_bob', speaker_label: 'B', text: 'two', diarization_id: 2 });
    memory.append({ event_id: 'e3', media_ts: 3, speaker_roster_id: 'spk_alice', speaker_label: 'A', text: 'three', diarization_id: 1 });
    return memory;
  }

  test('a swap delivered as two sequential events keeps the two speakers distinct', () => {
    const memory = seeded();

    // The binder's order: the named voice first, then the displaced occupant.
    memory.reassign(1, 'spk_alice', 'spk_bob');
    memory.reassign(2, 'spk_bob', 'spk_alice');

    assert.deepEqual(
      memory.entries.map((e) => e.speaker_roster_id),
      ['spk_bob', 'spk_alice', 'spk_bob'],
      "matching on roster id would have rewritten the first half's work and collapsed both into one",
    );
  });

  test('the OLD roster-id reattribute() collapses a swap — the defect this replaces', () => {
    const memory = seeded();
    memory.reattribute('spk_alice', 'spk_bob');
    memory.reattribute('spk_bob', 'spk_alice');
    assert.deepEqual(
      memory.entries.map((e) => e.speaker_roster_id),
      ['spk_alice', 'spk_alice', 'spk_alice'],
      'everyone is Alice',
    );
  });

  test('returns exactly the events it rebound, and bumps the revision only when something changed', () => {
    const memory = seeded();
    const before = memory.revision();

    assert.deepEqual(memory.reassign(1, 'spk_alice', 'spk_carol'), ['e1', 'e3']);
    assert.equal(memory.revision(), before + 1);
    assert.equal(memory.reassignedSince('e1', before), true);
    assert.equal(memory.reassignedSince('e2', before), false);
    assert.equal(memory.reassignedSince('e1', memory.revision()), false);

    assert.deepEqual(memory.reassign(99, 'spk_nobody', 'spk_x'), []);
    assert.equal(memory.revision(), before + 1, 'a reassignment that touched nothing is not a revision');
  });

  test('an entry with no diarization id falls back to matching its roster id', () => {
    const memory = createTranscriptMemory();
    memory.append({ event_id: 'e1', media_ts: 1, speaker_roster_id: 'spk_old', speaker_label: 'A', text: 'one' });
    assert.deepEqual(memory.reassign(7, 'spk_old', 'spk_new'), ['e1']);
    assert.equal(memory.speakerOf('e1'), 'spk_new');
    assert.equal(memory.speakerOf('e_missing'), undefined);
  });

  test('entryFromUtterance carries the diarization id', () => {
    const event = utteranceEvent({ speaker: { diarization_id: 4, roster_id: 'spk_alice', label: 'Alice', binding: 'auto' } });
    assert.equal(entryFromUtterance(event)!.diarization_id, 4);
  });
});

describe('createFindingRegistry — §4.8 / acceptance 10', () => {
  function change(from: string | null, to: string | null, ...affected: string[]) {
    return { from_roster_id: from, to_roster_id: to, affected_event_ids: new Set(affected) };
  }

  test("a reassignment of the quoted line's speaker re-attributes the finding", () => {
    const registry = createFindingRegistry();
    registry.record('evt_F', finding({ speaker_roster_id: 'spk_old_speaker' }));

    const outcome = registry.reassign(change('spk_old_speaker', 'spk_corrected', 'evt_Q'));

    assert.deepEqual(outcome.reattributed, ['evt_F']);
    assert.deepEqual(outcome.retracted, []);
    assert.equal(registry.speakerOf('evt_F'), 'spk_corrected');
  });

  test('a reassignment that moves the REFERENT (the target) retracts rather than re-attributes (rule 27)', () => {
    const registry = createFindingRegistry();
    registry.record('evt_F', finding({ target_roster_id: 'spk_old_target' }));

    const outcome = registry.reassign(change('spk_old_target', 'spk_someone_else', 'evt_R'));

    assert.deepEqual(outcome.retracted.map((r) => r.event_id), ['evt_F']);
    assert.deepEqual(outcome.reattributed, []);
    assert.deepEqual(registry.all(), [], 'a retracted finding leaves the registry entirely');
  });

  test('a swap retracts a finding between the two swapped speakers', () => {
    // Bob (quoted, evt_Q) straw-manned Alice (referent, evt_R). Then Alice and Bob are swapped:
    // every attribution the finding made is now backwards.
    const registry = createFindingRegistry();
    registry.record('evt_F', finding({ speaker_roster_id: 'spk_bob', target_roster_id: 'spk_alice' }));

    const half1 = registry.reassign(change('spk_bob', 'spk_alice', 'evt_Q'));
    assert.deepEqual(half1.reattributed, ['evt_F'], 'the first half alone is only a re-attribution');
    const half2 = registry.reassign(change('spk_alice', 'spk_bob', 'evt_R'));
    assert.deepEqual(half2.retracted.map((r) => r.event_id), ['evt_F'], 'the second half moves the target');
  });

  test('a reassignment that touches neither span leaves the finding alone', () => {
    const registry = createFindingRegistry();
    registry.record('evt_F', finding());
    const outcome = registry.reassign(change('spk_carol', 'spk_dave', 'evt_unrelated'));
    assert.deepEqual(outcome, { reattributed: [], retracted: [] });
    assert.equal(registry.all().length, 1);
  });

  test('a null from-roster is a no-op — an unidentified party is not a specific person', () => {
    const registry = createFindingRegistry();
    registry.record('evt_F1', finding({ speaker_roster_id: null }));
    registry.record('evt_F2', finding({ target_roster_id: null }));

    const outcome = registry.reassign(change(null, 'spk_someone', 'evt_Q', 'evt_R'));

    assert.deepEqual(outcome, { reattributed: [], retracted: [] });
    assert.equal(registry.all().length, 2);
  });

  test('re-attributing to nobody retracts: there is no one left to credit', () => {
    const registry = createFindingRegistry();
    registry.record('evt_F', finding());
    const outcome = registry.reassign(change('spk_bob', null, 'evt_Q'));
    assert.deepEqual(outcome.retracted.map((r) => r.event_id), ['evt_F']);
  });

  test('record() stores a COPY — the bus payload is never rewritten in place', () => {
    const registry = createFindingRegistry();
    const payload = finding({ speaker_roster_id: 'spk_bob' });
    registry.record('evt_F', payload);

    registry.reassign(change('spk_bob', 'spk_carol', 'evt_Q'));

    assert.equal(registry.speakerOf('evt_F'), 'spk_carol');
    assert.equal(payload.speaker_roster_id, 'spk_bob', "the emitted event's payload must be untouched");
    // and the snapshot it hands out is a copy as well
    (registry.all()[0] as RhetoricSpanFinding).speaker_roster_id = 'spk_tampered';
    assert.equal(registry.speakerOf('evt_F'), 'spk_carol');
  });

  test('a gish gallop finding is registered and retracted when its speaker loses utterances', () => {
    const registry = createFindingRegistry();
    registry.record('evt_G', {
      technique: 'gish_gallop',
      speaker_roster_id: 'spk_bob',
      claims_per_minute: 4,
      unsupported_ratio: 0.7,
      window_s: 180,
      confidence: 0.7,
      confidence_label: 'MEDIUM',
    });
    // Gaining a voice does not retract...
    assert.deepEqual(registry.reassign(change('spk_alice', 'spk_bob', 'e1')).retracted, []);
    // ...losing one does.
    const out = registry.reassign(change('spk_bob', 'spk_carol', 'e2'));
    assert.deepEqual(out.retracted.map((r) => r.event_id), ['evt_G']);
  });

  test('forget() removes a finding someone else already pulled', () => {
    const registry = createFindingRegistry();
    registry.record('evt_F', finding());
    registry.forget('evt_F');
    assert.deepEqual(registry.reassign(change('spk_alice', 'spk_x', 'evt_R')).retracted, []);
  });
});
