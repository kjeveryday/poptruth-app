// ── A line does not wait forever for a full window ────────────────────────────
//
// The slowest verdict of the first real debate spent 17.3 s of its 41 s waiting for a fourth
// utterance to arrive: two short lines followed the claim's, then an eleven-second sentence.
// Fake timers; no real time passes.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import { DedupIndexStore } from '../record/dedup.ts';
import { ClaimWindowAssembler, WINDOW_MAX_WAIT_MS, type IncomingUtterance, type WindowTimers } from './window.ts';
import { VerdictTrack } from './track.ts';
import type { ClaimWindow, FastPass, VerificationPanel } from './types.ts';

class FakeTimers implements WindowTimers {
  now = 0;
  #pending = new Map<number, { at: number; fn: () => void }>();
  #next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#pending.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.#pending.delete(handle as number);
  }
  get pending(): number {
    return this.#pending.size;
  }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.#pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.#pending.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = target;
  }
}

let n = 0;
const line = (speaker = 'spk_A', text = `Line ${n}.`): IncomingUtterance => ({
  event_id: `evt_${++n}`,
  text,
  speaker_roster_id: speaker,
  speaker_label: speaker === 'spk_A' ? 'A' : 'B',
  media_ts_start: n * 4,
  media_ts_end: n * 4 + 3,
  suppressed: false,
});

function rig(maxWaitMs: number | undefined = WINDOW_MAX_WAIT_MS) {
  const timers = new FakeTimers();
  const windows: ClaimWindow[] = [];
  const assembler = new ClaimWindowAssembler({
    onWindow: (w) => windows.push(w),
    ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
    timers,
  });
  return { timers, windows, assembler };
}

describe('time-based window flush', () => {
  test('the default is seven seconds', () => {
    assert.equal(WINDOW_MAX_WAIT_MS, 7000);
  });

  test('three short lines and a long silence: the window closes after the wait, not after a fourth line', () => {
    const { timers, windows, assembler } = rig();
    assembler.push(line());
    timers.advance(2000);
    assembler.push(line());
    timers.advance(1000);
    assembler.push(line());
    assert.equal(windows.length, 0);

    timers.advance(3999);
    assert.equal(windows.length, 0, 'the clock runs from the OLDEST undelivered line (7 s), not from the latest');
    timers.advance(1);
    assert.equal(windows.length, 1);
    assert.equal(windows[0]!.utterances.length, 3);
    assert.equal(windows[0]!.new_from, 0, 'all three are new');
  });

  test('a later line does not restart the clock', () => {
    const { timers, windows, assembler } = rig();
    assembler.push(line());
    for (let i = 0; i < 2; i++) {
      timers.advance(3000);
      assembler.push(line());
    }
    // 6 s in with 3 lines: the 4th arrives just before the 7 s mark and the count closes the window
    timers.advance(900);
    assembler.push(line());
    assert.equal(windows.length, 1, 'closed by count');
    assert.equal(timers.pending, 0, 'and the timer was cancelled with it');
    timers.advance(60_000);
    assert.equal(windows.length, 1, 'nothing fires later');
  });

  test('after a timed flush the next line starts a new clock; the delivered lines stay as context, not new', () => {
    const { timers, windows, assembler } = rig();
    assembler.push(line());
    assembler.push(line());
    timers.advance(7000);
    assert.equal(windows.length, 1);

    assembler.push(line());
    timers.advance(7000);
    assert.equal(windows.length, 2);
    assert.equal(windows[1]!.utterances.length, 3, 'context plus the new line');
    assert.equal(windows[1]!.new_from, 2, 'only the line pushed after the first window is new');
  });

  test('a speaker-change flush hands over the clock to the new speaker\'s first line', () => {
    const { timers, windows, assembler } = rig();
    assembler.push(line('spk_A'));
    assembler.push(line('spk_A'));
    timers.advance(3000);
    assembler.push(line('spk_B')); // flushes A's two lines, then B's line is the oldest undelivered
    assert.equal(windows.length, 1);
    timers.advance(6999);
    assert.equal(windows.length, 1);
    timers.advance(1);
    assert.equal(windows.length, 2, 'B\'s line did not wait for A\'s clock');
  });

  test('nothing pending, nothing scheduled: an idle assembler holds no timer', () => {
    const { timers, assembler } = rig();
    assert.equal(timers.pending, 0);
    for (let i = 0; i < 4; i++) assembler.push(line());
    assert.equal(timers.pending, 0, 'a count flush leaves no timer behind');
  });

  test('a lone first line is not flushed (one line is not enough context) and does not spin', () => {
    const { timers, windows, assembler } = rig();
    assembler.push(line());
    timers.advance(7000);
    assert.equal(windows.length, 0);
    assembler.push(line());
    timers.advance(7000);
    assert.equal(windows.length, 1, 'with a second line it goes');
    assert.equal(windows[0]!.utterances.length, 2);
  });

  test('stopTimer() and reset() cancel a pending flush', () => {
    const a = rig();
    a.assembler.push(line());
    a.assembler.push(line());
    a.assembler.stopTimer();
    a.timers.advance(60_000);
    assert.equal(a.windows.length, 0);

    const b = rig();
    b.assembler.push(line());
    b.assembler.push(line());
    b.assembler.reset();
    b.timers.advance(60_000);
    assert.equal(b.windows.length, 0);
  });

  test('0 turns the timer off: windows close on count or speaker change only, as before', () => {
    const { timers, windows, assembler } = rig(0);
    assembler.push(line());
    assembler.push(line());
    assert.equal(timers.pending, 0);
    timers.advance(60_000);
    assert.equal(windows.length, 0);
  });

  test('suppressed lines neither count nor start a clock', () => {
    const { timers, windows, assembler } = rig();
    assembler.push({ ...line(), suppressed: true });
    assert.equal(timers.pending, 0);
    timers.advance(60_000);
    assert.equal(windows.length, 0);
  });
});

// ── Through the track ─────────────────────────────────────────────────────────

describe('the track wires the wait', () => {
  function trackRig(opts: { windowMaxWaitMs?: number } = {}) {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_WT', clock, onSubscriberError: () => {} });
    const store = new DedupIndexStore(':memory:');
    const timers = new FakeTimers();
    const seen: ClaimWindow[] = [];
    const fastPass: FastPass = {
      extract: async (w) => {
        seen.push(w);
        return [];
      },
    };
    const track = new VerdictTrack({
      bus,
      fastPass,
      retriever: { name: 'none', retrieve: async () => ({ sources: [], empty: true }) },
      panel: { run: async () => { throw new Error('unused'); } } as VerificationPanel,
      dedup: { checkDuplicate: (s, c, t) => store.check(s, c, t), record: (s, id, c, t) => store.record(s, id, c, t) },
      windowTimers: timers,
      ...opts,
    });
    track.start();
    const say = (i: number) =>
      bus.emit(
        'utterance',
        {
          text: `Line ${i}.`,
          speaker: { diarization_id: 1, roster_id: 'spk_A', label: 'A', binding: 'auto' },
          media_ts_start: i * 4,
          media_ts_end: i * 4 + 3,
          asr_confidence: 0.95,
          low_confidence_spans: [],
          suppressed: false,
        },
        i * 4,
      );
    return { track, timers, seen, say, close: () => store.close() };
  }

  test('two lines and seven seconds of silence reach the fast pass without a third and fourth', async () => {
    const r = trackRig();
    r.say(1);
    r.say(2);
    await r.track.settle();
    assert.equal(r.seen.length, 0);
    r.timers.advance(7000);
    await r.track.settle();
    assert.equal(r.seen.length, 1);
    r.close();
  });

  test('stop() cancels the pending flush (the tail is flushed by stop itself, once)', async () => {
    const r = trackRig();
    r.say(1);
    r.say(2);
    r.track.stop();
    await r.track.settle();
    assert.equal(r.seen.length, 1, 'the tail went out at stop');
    assert.equal(r.timers.pending, 0);
    r.timers.advance(60_000);
    await r.track.settle();
    assert.equal(r.seen.length, 1);
    r.close();
  });

  test('windowMaxWaitMs: 0 restores the old behaviour', async () => {
    const r = trackRig({ windowMaxWaitMs: 0 });
    r.say(1);
    r.say(2);
    r.timers.advance(60_000);
    await r.track.settle();
    assert.equal(r.seen.length, 0);
    r.close();
  });
});
