import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AudioSourceEvents } from '../types.ts';
import { FakeRtmpSource } from './rtmp-source.ts';
import { Backoff } from './backoff.ts';

function recordingEvents() {
  const degraded: Array<[string, number]> = [];
  const restored: number[] = [];
  const exhausted: string[] = [];
  const errors: Error[] = [];
  const handlers: AudioSourceEvents = {
    audio: () => {
      throw new Error('unexpected audio event in RTMP state-machine test');
    },
    degraded: (detail, retryCount) => degraded.push([detail, retryCount]),
    restored: (downtimeS) => restored.push(downtimeS),
    ended: () => {
      throw new Error('unexpected ended event — RTMP sources never end on their own');
    },
    exhausted: (detail) => exhausted.push(detail),
    error: (err) => errors.push(err),
  };
  return { handlers, degraded, restored, exhausted, errors };
}

describe('FakeRtmpSource — publisher rejection', () => {
  test('a second publisher is rejected while the first stays live', async () => {
    const { handlers, degraded, restored } = recordingEvents();
    const source = new FakeRtmpSource();
    await source.start(handlers);

    assert.equal(source.connectPublisher(), true);
    assert.equal(source.hasPublisher, true);

    assert.equal(source.connectPublisher(), false); // rejected, not swapped
    assert.equal(source.hasPublisher, true); // first publisher untouched

    assert.deepEqual(degraded, []);
    assert.deepEqual(restored, []);
  });

  test('connectPublisher() after stop() is rejected', async () => {
    const { handlers } = recordingEvents();
    const source = new FakeRtmpSource();
    await source.start(handlers);
    await source.stop();
    assert.equal(source.connectPublisher(), false);
  });
});

describe('FakeRtmpSource — degrade / restore', () => {
  test('disconnect emits degraded; a later reconnect emits restored with measured downtime', async () => {
    const { handlers, degraded, restored } = recordingEvents();
    let now = 1_000_000;
    const source = new FakeRtmpSource({
      now: () => now,
      // Never actually resolves during this test — we interject connectPublisher()
      // synchronously before the backoff wait would otherwise fire another
      // degraded event, so a hung sleep is fine here and keeps the test simple.
      sleep: () => new Promise(() => {}),
    });
    await source.start(handlers);

    assert.equal(source.connectPublisher(), true);
    void source.disconnectPublisher(); // fire-and-forget, mirrors production usage

    // The synchronous portion of the reconnect loop (first degraded emit, then the
    // suspending await) has already run by the time disconnectPublisher() returns
    // control here, since nothing before its first `await` yields to us early.
    assert.equal(degraded.length, 1);
    assert.deepEqual(degraded[0], ['rtmp publisher disconnected', 1]);
    assert.equal(source.hasPublisher, false);

    now = 1_005_000; // 5s later
    assert.equal(source.connectPublisher(), true);

    assert.equal(restored.length, 1);
    assert.equal(restored[0], 5);
    assert.equal(source.hasPublisher, true);
  });

  test('a successful reconnect resets the backoff attempt counter', async () => {
    const { handlers } = recordingEvents();
    const backoff = new Backoff({ random: () => 0.5 });
    const source = new FakeRtmpSource({ backoff, now: () => 0, sleep: () => new Promise(() => {}) });
    await source.start(handlers);

    source.connectPublisher();
    void source.disconnectPublisher();
    assert.equal(backoff.attempt, 1);

    source.connectPublisher();
    assert.equal(backoff.attempt, 0);
  });
});

describe('FakeRtmpSource — exhaustion', () => {
  test('repeated failure to reconnect emits degraded up to the ceiling, then exhausted', async () => {
    const { handlers, degraded, exhausted } = recordingEvents();
    const backoff = new Backoff({ random: () => 0.5, ceiling: 3 });
    const source = new FakeRtmpSource({
      backoff,
      sleep: async () => {}, // instant — let the loop run to completion
    });
    await source.start(handlers);

    source.connectPublisher();
    await source.disconnectPublisher(); // await: run the whole loop to exhaustion

    assert.deepEqual(
      degraded.map(([, retryCount]) => retryCount),
      [1, 2, 3],
    );
    assert.equal(exhausted.length, 1);
    assert.equal(source.hasPublisher, false);
  });

  test('the session is never torn down by the source itself — no ended() on exhaustion', async () => {
    const { handlers, exhausted } = recordingEvents();
    const backoff = new Backoff({ random: () => 0.5, ceiling: 1 });
    const source = new FakeRtmpSource({ backoff, sleep: async () => {} });
    await source.start(handlers);

    source.connectPublisher();
    await source.disconnectPublisher();

    assert.equal(exhausted.length, 1);
    // recordingEvents()'s `ended` handler throws if ever called — reaching this
    // assertion at all is the proof it wasn't.
    assert.equal(source.hasPublisher, false);
  });
});
