// ── FixtureAsrProvider tests ─────────────────────────────────────────────────
//
// Uses ManualScheduler throughout so nothing here waits on real time, per the
// task brief. `fixtures/asr/*.json` are exercised directly since other agents
// depend on those exact files loading cleanly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AsrEvents, AsrInterim, AsrOpenOptions, AsrUtterance } from '../types.ts';
import { ManualScheduler } from './provider-base.ts';
import { FixtureAsrProvider, type AsrFixture } from './fixture.ts';

const FIXTURES_DIR = new URL('../../../fixtures/asr/', import.meta.url);

function recordingEvents(): AsrEvents & {
  utterances: AsrUtterance[];
  interims: AsrInterim[];
  degradedCalls: Array<{ detail: string; retryCount: number }>;
  restoredCalls: number[];
  exhaustedCalls: string[];
  errors: Error[];
} {
  return {
    utterances: [],
    interims: [],
    degradedCalls: [],
    restoredCalls: [],
    exhaustedCalls: [],
    errors: [],
    utterance(u) {
      this.utterances.push(u);
    },
    interim(i) {
      this.interims.push(i);
    },
    degraded(detail, retryCount) {
      this.degradedCalls.push({ detail, retryCount });
    },
    restored(downtimeS) {
      this.restoredCalls.push(downtimeS);
    },
    exhausted(detail) {
      this.exhaustedCalls.push(detail);
    },
    error(err) {
      this.errors.push(err);
    },
  };
}

const openOpts = (background = false): AsrOpenOptions => ({
  language: 'en',
  sessionId: 'ses_TEST',
  background,
});

async function withTempFixture(fixture: AsrFixture, fn: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'asr-fixture-'));
  const path = join(dir, 'f.json');
  await writeFile(path, JSON.stringify(fixture));
  try {
    await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ── Determinism (PRD acceptance 13) ─────────────────────────────────────────

test('replaying the same fixture twice produces byte-identical output', async () => {
  const path = new URL('debate-two-speaker.json', FIXTURES_DIR).pathname;

  async function replay(): Promise<AsrUtterance[]> {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(), events);
    scheduler.advance(10_000_000); // far past the fixture's last utterance
    await provider.close();
    return events.utterances;
  }

  const first = await replay();
  const second = await replay();

  assert.equal(first.length, 30);
  assert.deepEqual(JSON.stringify(first), JSON.stringify(second));
});

// ── Word-timing-derived media_ts (PRD 4.2 rule 8) ───────────────────────────

test('media_ts_start/end and confidence derive from words when the fixture omits them', async () => {
  const fixture: AsrFixture = {
    utterances: [
      {
        text: 'hello world',
        words: [
          { word: 'hello', start: 1.0, end: 1.4, confidence: 0.9, diarization_id: 2 },
          { word: 'world', start: 1.45, end: 1.9, confidence: 0.8, diarization_id: 2 },
        ],
        // media_ts_start/end/confidence/diarization_id deliberately omitted
      },
    ],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(), events);
    scheduler.advance(5000);
    await provider.close();

    assert.equal(events.utterances.length, 1);
    const u = events.utterances[0]!;
    assert.equal(u.media_ts_start, 1.0, 'derived from earliest word start');
    assert.equal(u.media_ts_end, 1.9, 'derived from latest word end');
    assert.ok(Math.abs(u.confidence - 0.85) < 1e-9, 'derived as mean word confidence');
    assert.equal(u.diarization_id, 2, "derived from the first word's diarization_id");
  });
});

test('explicit media_ts_start/end/confidence/diarization_id in the fixture are not overridden', async () => {
  const fixture: AsrFixture = {
    utterances: [
      {
        text: 'hello world',
        words: [{ word: 'hello world', start: 0, end: 1, confidence: 0.5, diarization_id: 9 }],
        media_ts_start: 100,
        media_ts_end: 102,
        confidence: 0.77,
        diarization_id: 4,
      },
    ],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(), events);
    scheduler.advance(200_000);
    await provider.close();

    const u = events.utterances[0]!;
    assert.equal(u.media_ts_start, 100);
    assert.equal(u.media_ts_end, 102);
    assert.equal(u.confidence, 0.77);
    assert.equal(u.diarization_id, 4);
  });
});

// ── Real-time vs. background scheduling (PRD 4.3 rule 11) ──────────────────

test('real-time mode schedules each utterance at its own media_ts_start', async () => {
  const fixture: AsrFixture = {
    utterances: [
      { text: 'first', words: [{ word: 'first', start: 0, end: 0.5, confidence: 0.9, diarization_id: 0 }] },
      { text: 'second', words: [{ word: 'second', start: 5, end: 5.5, confidence: 0.9, diarization_id: 0 }] },
    ],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(false), events);

    scheduler.advance(500); // only past t=0
    assert.equal(events.utterances.length, 1);
    assert.equal(events.utterances[0]!.text, 'first');

    scheduler.advance(4600); // now past t=5000ms
    assert.equal(events.utterances.length, 2);
    assert.equal(events.utterances[1]!.text, 'second');

    await provider.close();
  });
});

test('background mode (a re-run) processes every utterance without waiting for its media_ts', async () => {
  const fixture: AsrFixture = {
    utterances: [
      { text: 'first', words: [{ word: 'first', start: 0, end: 0.5, confidence: 0.9, diarization_id: 0 }] },
      { text: 'second', words: [{ word: 'second', start: 5, end: 5.5, confidence: 0.9, diarization_id: 0 }] },
    ],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(true), events);

    scheduler.advance(0); // no real elapsed time needed at all
    assert.deepEqual(
      events.utterances.map((u) => u.text),
      ['first', 'second'],
      'background priority: faster than real time, order still preserved',
    );

    await provider.close();
  });
});

// ── Empty transcript / malformed fixture ────────────────────────────────────

test('open() rejects a fixture with no "utterances" array', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'asr-fixture-bad-'));
  const path = join(dir, 'bad.json');
  await writeFile(path, JSON.stringify({ not_utterances: [] }));
  try {
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler: new ManualScheduler() });
    await assert.rejects(() => provider.open(openOpts(), recordingEvents()), /utterances/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── write() is a no-op ───────────────────────────────────────────────────────

test('write() is a no-op — replay is driven by the fixture file, not by audio', async () => {
  const fixture: AsrFixture = {
    utterances: [
      { text: 'hi', words: [{ word: 'hi', start: 0, end: 0.3, confidence: 0.9, diarization_id: 0 }] },
    ],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(), events);
    assert.doesNotThrow(() => provider.write(Buffer.from([1, 2, 3])));
    scheduler.advance(1000);
    await provider.close();
    assert.equal(events.utterances.length, 1, "the fixture's own utterance still replays untouched");
  });
});

// ── Interim synthesis ────────────────────────────────────────────────────────

test('synthesizeInterim emits growing word-prefixes before the final, then the final itself', async () => {
  const fixture: AsrFixture = {
    utterances: [
      {
        text: 'inflation peaked at nine point one percent',
        words: [
          { word: 'inflation', start: 0, end: 0.5, confidence: 0.9, diarization_id: 0 },
          { word: 'peaked', start: 0.55, end: 1.0, confidence: 0.9, diarization_id: 0 },
          { word: 'at', start: 1.05, end: 1.2, confidence: 0.9, diarization_id: 0 },
          { word: 'nine', start: 1.25, end: 1.6, confidence: 0.9, diarization_id: 0 },
          { word: 'point', start: 1.65, end: 2.0, confidence: 0.9, diarization_id: 0 },
          { word: 'one', start: 2.05, end: 2.3, confidence: 0.9, diarization_id: 0 },
          { word: 'percent', start: 2.35, end: 2.8, confidence: 0.9, diarization_id: 0 },
        ],
      },
    ],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler, synthesizeInterim: true });
    const events = recordingEvents();
    await provider.open(openOpts(), events);
    scheduler.advance(5000);
    await provider.close();

    assert.ok(events.interims.length > 0, 'expected at least one interim before the final');
    for (const i of events.interims) {
      assert.ok(
        fixture.utterances[0]!.text.startsWith(i.text),
        `interim "${i.text}" should be a prefix of the final text`,
      );
      assert.equal(i.diarization_id, 0);
    }
    // Interims are shorter than the final, and the final still arrives.
    const lengths = events.interims.map((i) => i.text.length);
    assert.ok(lengths.every((l) => l < fixture.utterances[0]!.text.length));
    assert.equal(events.utterances.length, 1);
  });
});

// ── Scripted degradation (PRD 4.8, via fixture instead of a real network) ──

test('degrade_at scripts a degraded/restored pair at the given media_ts and downtime', async () => {
  const fixture: AsrFixture = {
    utterances: [
      { text: 'before', words: [{ word: 'before', start: 0, end: 0.5, confidence: 0.9, diarization_id: 0 }] },
      { text: 'after', words: [{ word: 'after', start: 20, end: 20.5, confidence: 0.9, diarization_id: 0 }] },
    ],
    degrade_at: [{ media_ts: 5, downtime_s: 3 }],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(), events);

    scheduler.advance(4000);
    assert.equal(events.degradedCalls.length, 0);

    scheduler.advance(1500); // past t=5000ms
    assert.equal(events.degradedCalls.length, 1);
    assert.equal(events.restoredCalls.length, 0);

    scheduler.advance(2000); // still before t=8000ms (5+3)
    assert.equal(events.restoredCalls.length, 0);

    scheduler.advance(1000); // past t=8000ms
    assert.equal(events.restoredCalls.length, 1);
    assert.equal(events.restoredCalls[0], 3);

    scheduler.advance(20_000);
    assert.deepEqual(
      events.utterances.map((u) => u.text),
      ['before', 'after'],
      'scripted degradation does not suppress the scheduled utterances themselves',
    );

    await provider.close();
  });
});

// ── close() cancels pending replay ──────────────────────────────────────────

test('close() cancels everything not yet emitted', async () => {
  const fixture: AsrFixture = {
    utterances: [
      { text: 'first', words: [{ word: 'first', start: 0, end: 0.5, confidence: 0.9, diarization_id: 0 }] },
      { text: 'second', words: [{ word: 'second', start: 100, end: 100.5, confidence: 0.9, diarization_id: 0 }] },
    ],
  };

  await withTempFixture(fixture, async (path) => {
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(), events);

    scheduler.advance(200);
    assert.equal(events.utterances.length, 1);

    await provider.close();
    scheduler.advance(200_000); // would have covered "second" had it not been cancelled

    assert.equal(events.utterances.length, 1, 'close() must cancel not-yet-fired replay events');
  });
});

// ── Real fixture files load and replay cleanly ──────────────────────────────

for (const name of ['debate-two-speaker.json', 'garbled-number.json', 'panel-four-speaker.json']) {
  test(`fixtures/asr/${name} loads and replays via FixtureAsrProvider`, async () => {
    const path = new URL(name, FIXTURES_DIR).pathname;
    const scheduler = new ManualScheduler();
    const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
    const events = recordingEvents();
    await provider.open(openOpts(), events);
    scheduler.advance(10_000_000);
    await provider.close();

    assert.ok(events.utterances.length > 0, `${name} should replay at least one utterance`);
    for (const u of events.utterances) {
      assert.ok(u.text.length > 0);
      assert.ok(u.media_ts_end >= u.media_ts_start);
      assert.ok(u.confidence >= 0 && u.confidence <= 1);
    }
  });
}

test('garbled-number.json carries a numeral word at ~0.41 confidence for the gate to catch', async () => {
  const path = new URL('garbled-number.json', FIXTURES_DIR).pathname;
  const scheduler = new ManualScheduler();
  const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
  const events = recordingEvents();
  await provider.open(openOpts(), events);
  scheduler.advance(100_000);
  await provider.close();

  const garbled = events.utterances[0]!.words.find((w) => Math.abs(w.confidence - 0.41) < 1e-6);
  assert.ok(garbled, 'expected a word at ~0.41 confidence');
  assert.match(garbled!.word, /\d/, 'the garbled word should be a numeral');
  assert.ok(events.utterances[0]!.confidence > 0.7, 'mean confidence should stay above the utterance threshold');
});

test('panel-four-speaker.json carries four distinct diarization ids', async () => {
  const path = new URL('panel-four-speaker.json', FIXTURES_DIR).pathname;
  const scheduler = new ManualScheduler();
  const provider = new FixtureAsrProvider({ fixturePath: path, scheduler });
  const events = recordingEvents();
  await provider.open(openOpts(), events);
  scheduler.advance(10_000_000);
  await provider.close();

  const ids = new Set(events.utterances.map((u) => u.diarization_id));
  assert.deepEqual([...ids].sort(), [0, 1, 2, 3]);
});
