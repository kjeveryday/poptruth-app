import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ClaimWindowAssembler,
  computeDominantSpeaker,
  computeOpponentLabel,
  fromUtteranceEvent,
  isModeratorSpeaker,
  WINDOW_KEEP,
  WINDOW_SIZE,
  type IncomingUtterance,
} from './window.ts';
import type { ClaimWindow, WindowedUtterance } from './types.ts';
import type { Envelope, UtterancePayload } from '../core/envelope.ts';

// ── Helpers ───────────────────────────────────────────────────────────────────

let seq = 0;

function utterance(overrides: Partial<IncomingUtterance> = {}): IncomingUtterance {
  seq += 1;
  return {
    event_id: `evt_${seq}`,
    text: `sentence ${seq}`,
    speaker_roster_id: null,
    speaker_label: 'Unknown',
    media_ts_start: seq,
    media_ts_end: seq + 0.5,
    suppressed: false,
    ...overrides,
  };
}

function collector(): { windows: ClaimWindow[]; onWindow: (w: ClaimWindow) => void } {
  const windows: ClaimWindow[] = [];
  return { windows, onWindow: (w) => windows.push(w) };
}

// ── Periodic trigger (every 4th utterance) ─────────────────────────────────────

test('assembles a window on every fourth finalized utterance', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  for (let i = 0; i < 3; i++) assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assert.equal(windows.length, 0, 'no flush before the 4th utterance');

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assert.equal(windows.length, 1, 'flush fires exactly on the 4th');
  assert.equal(windows[0]?.utterances.length, 4);
});

test('periodic trigger keeps firing every WINDOW_SIZE utterances thereafter', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  for (let i = 0; i < WINDOW_SIZE * 3; i++) {
    assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  }

  assert.equal(windows.length, 3);
});

// ── Speaker-change trigger ──────────────────────────────────────────────────────

test('flushes on speaker change with at least two buffered', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assert.equal(windows.length, 0, 'not enough buffered yet, and same speaker so far');

  // 3rd utterance, different speaker, 2 buffered — should flush BEFORE this
  // utterance is added, so the flushed window has exactly the prior 2.
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));

  assert.equal(windows.length, 1);
  assert.equal(windows[0]?.utterances.length, 2);
  assert.ok(windows[0]?.utterances.every((u) => u.speaker_roster_id === 'spk_a'));
});

test('does not flush on speaker change with fewer than two buffered', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  // only 1 buffered — speaker change should not trigger a flush
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));

  assert.equal(windows.length, 0);
});

test('does not double-flush when a speaker change lands right after a periodic flush', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  // Exactly 4 same-speaker utterances -> periodic flush fires on the 4th.
  for (let i = 0; i < WINDOW_SIZE; i++) {
    assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  }
  assert.equal(windows.length, 1);

  // The very next utterance changes speaker. The speaker-change guard should
  // suppress a redundant flush here since the periodic flush just covered
  // everything up to this point.
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));
  assert.equal(windows.length, 1, 'no extra flush immediately after a periodic one');
});

// ── Suppressed utterances ────────────────────────────────────────────────────────

test('suppressed utterances are excluded entirely — no buffering, no counting toward the trigger', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  for (let i = 0; i < 10; i++) {
    assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice', suppressed: true }));
  }
  assert.equal(windows.length, 0, 'suppressed pushes never trigger a flush');

  // Now push 4 real ones — the suppressed ones must not have partially
  // counted toward the periodic trigger.
  for (let i = 0; i < WINDOW_SIZE; i++) {
    assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  }
  assert.equal(windows.length, 1);
  assert.equal(windows[0]?.utterances.length, 4, 'suppressed utterances never entered the buffer');
});

test('a suppressed utterance does not break a speaker run for the speaker-change trigger', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  // suppressed utterance from the other speaker — must be invisible
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob', suppressed: true }));
  assert.equal(windows.length, 0);

  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));
  assert.equal(windows.length, 1, 'the real speaker change still flushes the prior 2');
  assert.equal(windows[0]?.utterances.length, 2);
});

// ── One-utterance flush is skipped (§6) ──────────────────────────────────────────

test('a manual flush with only one utterance buffered is skipped — not enough context', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.flush();

  assert.equal(windows.length, 0, 'a single buffered utterance never produces a window');
});

test('a manual flush with zero utterances buffered is a no-op', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.flush();
  assert.equal(windows.length, 0);
});

test('a manual flush with two or more utterances buffered does produce a window', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.flush();

  assert.equal(windows.length, 1);
  assert.equal(windows[0]?.utterances.length, 2);
});

// ── WINDOW_KEEP cap ───────────────────────────────────────────────────────────────

test('the rolling buffer never exceeds WINDOW_KEEP utterances of context', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  // Push well past WINDOW_KEEP, same speaker throughout so only the periodic
  // trigger fires. Use explicit, locally-scoped ids rather than the shared
  // `seq` counter so "oldest was shifted out" is checkable without relying
  // on global test-run ordering. Rounded up to a multiple of WINDOW_SIZE so
  // the very last push is guaranteed to land on a periodic-flush boundary.
  const total = WINDOW_SIZE * (Math.ceil(WINDOW_KEEP / WINDOW_SIZE) + 2);
  for (let i = 0; i < total; i++) {
    assembler.push(
      utterance({ event_id: `local_${i}`, speaker_roster_id: 'spk_a', speaker_label: 'Alice' }),
    );
  }

  for (const w of windows) {
    assert.ok(w.utterances.length <= WINDOW_KEEP, `window has ${w.utterances.length} > WINDOW_KEEP`);
  }
  // The last window should be capped at exactly WINDOW_KEEP and hold the most
  // recent utterances, not the oldest.
  const lastWindow = windows[windows.length - 1];
  assert.equal(lastWindow?.utterances.length, WINDOW_KEEP);
  const ids = lastWindow?.utterances.map((u) => u.event_id) ?? [];
  assert.ok(!ids.includes('local_0'), 'the oldest utterance should have been shifted out');
  assert.equal(ids[ids.length - 1], `local_${total - 1}`, 'the newest utterance is still present');
});

// ── Dominant speaker computation ───────────────────────────────────────────────────

test('computeDominantSpeaker: highest count in the slice wins', () => {
  const slice: WindowedUtterance[] = [
    mkWindowed('spk_a', 'Alice'),
    mkWindowed('spk_b', 'Bob'),
    mkWindowed('spk_a', 'Alice'),
    mkWindowed('spk_a', 'Alice'),
  ];
  const result = computeDominantSpeaker(slice);
  assert.equal(result.id, 'spk_a');
  assert.equal(result.label, 'Alice');
});

test('computeDominantSpeaker: ties go to whichever speaker was seen first', () => {
  const slice: WindowedUtterance[] = [mkWindowed('spk_b', 'Bob'), mkWindowed('spk_a', 'Alice')];
  const result = computeDominantSpeaker(slice);
  assert.equal(result.id, 'spk_b', 'spk_b appeared first, so a 1-1 tie favors it');
});

test('computeDominantSpeaker: unbound utterances (null roster id) are not counted', () => {
  const slice: WindowedUtterance[] = [
    mkWindowed(null, 'Unknown'),
    mkWindowed(null, 'Unknown'),
    mkWindowed('spk_a', 'Alice'),
  ];
  const result = computeDominantSpeaker(slice);
  assert.equal(result.id, 'spk_a');
});

test('computeDominantSpeaker: no bound speakers at all -> null id, "Unknown" label', () => {
  const slice: WindowedUtterance[] = [mkWindowed(null, 'Unknown'), mkWindowed(null, 'Unknown')];
  const result = computeDominantSpeaker(slice);
  assert.equal(result.id, null);
  assert.equal(result.label, 'Unknown');
});

test('a claim spanning two speakers is attributed to the dominant speaker in the window (end-to-end)', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  // A,A,A,A -> periodic flush #1 fires (trivially all Alice).
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assert.equal(windows.length, 1);

  // Bob speaks once. The speaker-change guard is suppressed right after a
  // periodic flush (avoids a redundant double-flush — see the dedicated test
  // above), so this alone does not trigger anything yet.
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));
  assert.equal(windows.length, 1);

  // Alice resumes — NOW the speaker-change flush fires, over a buffer whose
  // last WINDOW_SIZE utterances are [Alice, Alice, Alice, Bob]: a genuine
  // window spanning two speakers, with Alice dominant 3-to-1.
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assert.equal(windows.length, 2);

  const mixed = windows[1];
  assert.equal(mixed?.utterances.length, 5, 'buffer held all 5 prior utterances before this push');
  assert.equal(mixed?.dominant_roster_id, 'spk_a');
  assert.equal(mixed?.dominant_label, 'Alice');
  assert.equal(mixed?.opponent_label, 'Bob');
});

test('computeOpponentLabel: returns the other known speaker, null when dominant is null or unknown', () => {
  const known = new Map([
    ['spk_a', 'Alice'],
    ['spk_b', 'Bob'],
  ]);
  assert.equal(computeOpponentLabel('spk_a', known), 'Bob');
  assert.equal(computeOpponentLabel('spk_b', known), 'Alice');
  assert.equal(computeOpponentLabel(null, known), null);
  assert.equal(computeOpponentLabel('spk_a', new Map()), null, 'no other speaker known yet');
});

// ── media_ts bounds ────────────────────────────────────────────────────────────────

test('media_ts_start/end span the full buffered window, not just the triggering slice', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice', media_ts_start: 10, media_ts_end: 10.5 }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice', media_ts_start: 11, media_ts_end: 11.5 }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice', media_ts_start: 12, media_ts_end: 12.5 }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice', media_ts_start: 13, media_ts_end: 13.5 }));

  assert.equal(windows[0]?.media_ts_start, 10);
  assert.equal(windows[0]?.media_ts_end, 13.5);
});

// ── fromUtteranceEvent bridge ──────────────────────────────────────────────────────

test('fromUtteranceEvent maps an utterance envelope onto push() input', () => {
  const payload: UtterancePayload = {
    text: 'inflation peaked at 9.1 percent',
    speaker: { diarization_id: 1, roster_id: 'spk_a', label: 'Alice', binding: 'auto' },
    media_ts_start: 100,
    media_ts_end: 103,
    asr_confidence: 0.95,
    low_confidence_spans: [],
    suppressed: false,
  };
  const event: Envelope<'utterance'> = {
    v: 1,
    id: 'evt_x',
    session_id: 'ses_1',
    type: 'utterance',
    seq: 1,
    emitted_at: new Date().toISOString(),
    media_ts: 100,
    payload,
  };

  const mapped = fromUtteranceEvent(event);
  assert.deepEqual(mapped, {
    event_id: 'evt_x',
    text: 'inflation peaked at 9.1 percent',
    speaker_roster_id: 'spk_a',
    speaker_label: 'Alice',
    media_ts_start: 100,
    media_ts_end: 103,
    suppressed: false,
  });
});

// ── reset() ────────────────────────────────────────────────────────────────────────

test('reset() clears buffered state and known speakers', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.reset();
  assembler.flush();

  assert.equal(windows.length, 0, 'nothing buffered after reset');
});

// ── Deletion verification (acceptance 9 & 10, scoped to this track's owned files) ──
//
// window.ts, pronouns.ts, and fast-pass.ts are the only files this agent
// owns. This greps those three source files (not the test files themselves)
// for every symbol PRD §4.1 and §3.5 say must be gone. It does not — and
// cannot — assert anything about retrieval.ts / panel.ts, which are owned by
// a different agent.

test('deletions: no lexical-feature or isInversion symbols anywhere in this track\'s owned files', () => {
  const ownedFiles = ['window.ts', 'pronouns.ts', 'fast-pass.ts'];
  const forbidden = [
    'HEDGING_WORDS',
    'CERTAINTY_WORDS',
    'FILLER_WORDS',
    'EMOTIONAL_WORDS',
    'EXCLUSIVE_WORDS',
    'FP_SINGULAR',
    'extractLexical',
    'buildLexicalSummary',
    'windowLexical',
    'isInversion',
    'not harris',
    'not trump',
  ];

  for (const file of ownedFiles) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const symbol of forbidden) {
      assert.ok(
        !src.toLowerCase().includes(symbol.toLowerCase()),
        `${file} must not contain "${symbol}"`,
      );
    }
    // No bare `lexical` field/property anywhere either.
    assert.ok(!/\blexical\b/i.test(src), `${file} must not reference "lexical" at all`);
  }
});

function mkWindowed(speakerRosterId: string | null, speakerLabel: string): WindowedUtterance {
  seq += 1;
  return {
    event_id: `evt_${seq}`,
    text: `sentence ${seq}`,
    speaker_roster_id: speakerRosterId,
    speaker_label: speakerLabel,
    media_ts_start: seq,
    media_ts_end: seq + 0.5,
  };
}

// ── Opponent excludes the moderator (right name on the pronoun) ──────────────

test('computeOpponentLabel: a moderator is never the opponent, and has none', () => {
  // Moderator speaks first in a debate, so it is first in session order.
  const known = new Map([
    ['spk_mod', 'Moderator'],
    ['spk_a', 'Alice'],
    ['spk_b', 'Bob'],
  ]);
  assert.equal(computeOpponentLabel('spk_a', known), 'Bob', 'not "Moderator"');
  assert.equal(computeOpponentLabel('spk_b', known), 'Alice');
  assert.equal(computeOpponentLabel('spk_mod', known), null);
  assert.equal(
    computeOpponentLabel('spk_a', new Map([['spk_mod', 'Moderator'], ['spk_a', 'Alice']])),
    null,
    'only a moderator besides the speaker: there is no opponent yet',
  );
});

test('a window does not make the dominant speaker the speaker of a claim: its fields describe the floor, nothing more', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });
  // Alice says the first line; Bob holds the floor for the last four.
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice', text: 'I cut taxes in 2019.' }));
  for (let i = 0; i < 3; i++) assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));
  const w = windows[0];
  assert.equal(w?.dominant_roster_id, 'spk_b');
  // Attribution is by source utterance; every utterance keeps its own speaker.
  assert.equal(w?.utterances[0]?.speaker_roster_id, 'spk_a');
});

// ── Moderators by role, not label ─────────────────────────────────────────────

test('computeOpponentLabel: a moderator listed under a personal name is recognised by role', () => {
  // The binder labels a roster moderator with the roster entry's name. "Pat Lee" is a
  // moderator the label heuristic cannot see.
  const known = new Map([
    ['spk_mod', 'Pat Lee'],
    ['spk_a', 'Alice'],
    ['spk_b', 'Bob'],
  ]);
  assert.equal(computeOpponentLabel('spk_a', known), 'Pat Lee', 'label heuristic alone names the moderator (the old defect)');
  assert.equal(computeOpponentLabel('spk_a', known, new Set(['spk_mod'])), 'Bob', 'by role: the moderator is skipped');
  assert.equal(computeOpponentLabel('spk_mod', known, new Set(['spk_mod'])), null, 'a moderator has no opponent');
});

test('computeOpponentLabel: with a roster, a voice bound to a participant is not a moderator whatever its label says', () => {
  const known = new Map([
    ['spk_a', 'Alice'],
    ['spk_b', 'Moderator'], // a participant who happens to be labelled this way
  ]);
  assert.equal(computeOpponentLabel('spk_a', known, new Set(['spk_mod'])), 'Moderator');
});

test('the assembler uses the roster moderator ids and stamps them on the window', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow, moderatorIds: ['spk_mod'] });

  assembler.push(utterance({ speaker_roster_id: 'spk_mod', speaker_label: 'Pat Lee' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));

  const window = windows[windows.length - 1]!; // the periodic window; a speaker change flushed an earlier one
  assert.equal(window.dominant_label, 'Alice');
  assert.equal(window.opponent_label, 'Bob', 'not the moderator, although the moderator spoke first');
  assert.deepEqual(window.moderator_roster_ids, ['spk_mod']);
});

test('the assembler without a roster falls back to the "Moderator" label and stamps nothing', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });

  assembler.push(utterance({ speaker_roster_id: 'spk_mod', speaker_label: 'Moderator' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'Bob' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'Alice' }));

  const last = windows[windows.length - 1]!;
  assert.equal(last.opponent_label, 'Bob');
  assert.equal('moderator_roster_ids' in last, false);
});

test('isModeratorSpeaker: the label is the fallback only for off-roster voices', () => {
  const ids = new Set(['spk_mod']);
  assert.equal(isModeratorSpeaker('spk_mod', 'Pat Lee', ids), true);
  assert.equal(isModeratorSpeaker('spk_a', 'Moderator', ids), false);
  assert.equal(isModeratorSpeaker(null, 'Moderator', ids), true, 'off-roster voice: label heuristic');
  assert.equal(isModeratorSpeaker(null, 'Unknown', ids), false);
  assert.equal(isModeratorSpeaker('spk_x', 'Moderator', undefined), true, 'no roster given: label heuristic');
  assert.equal(isModeratorSpeaker('spk_mod', 'Pat Lee', ['spk_mod']), true, 'an array works as well as a set');
});

// ── New lines versus context (new_from) ──────────────────────────────────────

test('every line is presented as NEW in exactly one window: new_from partitions the stream', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });
  const pushed: string[] = [];
  for (let i = 0; i < 12; i++) {
    const u = utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' });
    pushed.push(u.event_id);
    assembler.push(u);
  }

  assert.equal(windows.length, 3);
  const newIds = windows.flatMap((w) => w.utterances.slice(w.new_from).map((x) => x.event_id));
  assert.deepEqual(newIds, pushed, 'each line is new once, in order, with none repeated');
  // The first window has no context; later ones carry the earlier lines as context.
  assert.equal(windows[0]?.new_from, 0);
  assert.equal(windows[1]?.new_from, 4);
  assert.equal(windows[2]?.new_from, 8);
  assert.equal(windows[2]?.utterances.length, 12);
});

test('context is still capped at WINDOW_KEEP, and the new lines are the last WINDOW_SIZE of them', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });
  for (let i = 0; i < WINDOW_KEEP + WINDOW_SIZE * 2; i++) {
    assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  }
  const last = windows[windows.length - 1]!;
  assert.equal(last.utterances.length, WINDOW_KEEP);
  assert.equal(last.utterances.length - (last.new_from ?? 0), WINDOW_SIZE);
});

test('a speaker-change flush counts only the lines since the last window as new', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });
  for (let i = 0; i < 4; i++) assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' })); // window 1
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assembler.push(utterance({ speaker_roster_id: 'spk_b', speaker_label: 'B' })); // change: flushes the 2 since window 1

  assert.equal(windows.length, 2);
  const second = windows[1]!;
  assert.equal(second.utterances.length, 6);
  assert.equal(second.new_from, 4, 'only the two lines after window 1 are new');
});

test('a manual flush with nothing new since the last window produces no window', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });
  for (let i = 0; i < 4; i++) assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assert.equal(windows.length, 1);

  assembler.flush();
  assert.equal(windows.length, 1, 'a window of pure context would only invite re-extraction');

  assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assembler.flush(); // one new line, but a buffer of 5: allowed, new_from marks it
  assert.equal(windows.length, 2);
  assert.equal(windows[1]?.new_from, 4);
});

test('reset() forgets what was delivered', () => {
  const { windows, onWindow } = collector();
  const assembler = new ClaimWindowAssembler({ onWindow });
  for (let i = 0; i < 4; i++) assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assembler.reset();
  for (let i = 0; i < 4; i++) assembler.push(utterance({ speaker_roster_id: 'spk_a', speaker_label: 'A' }));
  assert.equal(windows[1]?.new_from, 0);
  assert.equal(windows[1]?.utterances.length, 4);
});
