// ── DeepgramProvider on a long live stream ────────────────────────────────────
//
// What a real session exercises that a short fixture does not: sockets that drop and
// come back, speakers that change mid-result, and a close that has to hand back the
// last seconds of speech. Same technique as deepgram.test.ts — a fake socket driven by
// direct calls, no network. NOT proven here: that real Deepgram behaves as the fake
// does (word times relative to the socket start; finals after CloseStream).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { AsrEvents, AsrOpenOptions, AsrUtterance } from '../types.ts';
import { Backoff } from '../ingest/backoff.ts';
import {
  DeepgramProvider,
  WS_READY_STATE,
  type DeepgramProviderOptions,
  type DeepgramResultsMessage,
  type WebSocketLike,
} from './deepgram.ts';

// ── Fakes ─────────────────────────────────────────────────────────────────────

class FakeWebSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  sent: unknown[] = [];
  readonly #open: Array<() => void> = [];
  readonly #message: Array<(ev: { data: unknown }) => void> = [];
  readonly #close: Array<(ev: { code: number; reason: string }) => void> = [];

  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', listener: (ev: unknown) => void): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: never): void {
    if (type === 'open') this.#open.push(listener);
    else if (type === 'message') this.#message.push(listener);
    else if (type === 'close') this.#close.push(listener);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === WS_READY_STATE.CLOSED) return;
    this.readyState = WS_READY_STATE.CLOSED;
    for (const fn of this.#close) fn({ code, reason });
  }

  simulateOpen(): void {
    this.readyState = WS_READY_STATE.OPEN;
    for (const fn of this.#open) fn();
  }

  simulateMessage(payload: unknown): void {
    for (const fn of this.#message) fn({ data: JSON.stringify(payload) });
  }

  simulateClose(code: number, reason: string): void {
    this.readyState = WS_READY_STATE.CLOSED;
    for (const fn of this.#close) fn({ code, reason });
  }
}

const openOpts: AsrOpenOptions = { language: 'en', sessionId: 'ses_TEST', background: false };
const immediateSleep = () => Promise.resolve();
const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};
const SECOND = 32_000; // bytes of 16 kHz mono PCM16

function recorder() {
  const log: string[] = [];
  const utterances: AsrUtterance[] = [];
  const events: AsrEvents = {
    utterance: (u) => utterances.push(u),
    interim: () => {},
    degraded: () => log.push('degraded'),
    restored: () => log.push('restored'),
    diarizationReset: () => log.push('diarizationReset'),
    exhausted: () => log.push('exhausted'),
    error: () => {},
  };
  return { events, utterances, log };
}

async function start(opts: Partial<DeepgramProviderOptions> = {}) {
  const sockets: FakeWebSocket[] = [];
  const provider = new DeepgramProvider({
    apiKey: 'test-key',
    sleep: immediateSleep,
    backoff: new Backoff({ random: () => 0.5, ceiling: 4 }),
    logger: { warn() {} },
    wsFactory: () => {
      const s = new FakeWebSocket();
      sockets.push(s);
      return s;
    },
    ...opts,
  });
  const rec = recorder();
  const opening = provider.open(openOpts, rec.events);
  sockets[0]!.simulateOpen();
  await opening;
  return { provider, sockets, ...rec };
}

type W = { w: string; start: number; speaker: number; confidence?: number };

/** A final result as Deepgram sends it: word times are relative to the SOCKET. */
function final(words: W[], transcript?: string): DeepgramResultsMessage {
  return {
    type: 'Results',
    is_final: true,
    channel: {
      alternatives: [
        {
          transcript: transcript ?? words.map((x) => x.w).join(' '),
          confidence: 0.9,
          words: words.map((x) => ({
            word: x.w,
            start: x.start,
            end: x.start + 0.5,
            confidence: x.confidence ?? 0.9,
            speaker: x.speaker,
          })),
        },
      ],
    },
  };
}

// ── Continuous media_ts across reconnects ─────────────────────────────────────

test('media_ts stays continuous across a reconnect: the new socket\'s word times are shifted by the audio that passed', async () => {
  const { provider, sockets, utterances } = await start();

  provider.write(Buffer.alloc(10 * SECOND)); // 10 s on socket 1
  sockets[0]!.simulateMessage(final([{ w: 'before', start: 9, speaker: 0 }]));
  assert.equal(utterances[0]!.media_ts_start, 9, 'first socket: no offset');

  sockets[0]!.simulateClose(1006, 'abnormal');
  await settle();
  provider.write(Buffer.alloc(5 * SECOND)); // 5 s while down: dropped, but time passed
  sockets[1]!.simulateOpen();
  await settle();

  sockets[1]!.simulateMessage(final([{ w: 'after', start: 1, speaker: 0 }, { w: 'again', start: 1.5, speaker: 0 }]));
  const u = utterances[1]!;
  assert.equal(u.media_ts_start, 16, '15 s of audio had passed when the socket opened; Deepgram said 1 s');
  assert.equal(u.media_ts_end, 17);
  assert.equal(u.words[0]!.start, 16, 'word timings are shifted, not just the span');
  assert.ok(u.media_ts_start > utterances[0]!.media_ts_end, 'never restarts near zero');
});

test('offsets accumulate across repeated outages', async () => {
  const { provider, sockets, utterances } = await start();

  provider.write(Buffer.alloc(2 * SECOND));
  sockets[0]!.simulateClose(1006, 'x');
  await settle();
  provider.write(Buffer.alloc(3 * SECOND));
  sockets[1]!.simulateOpen();
  await settle();
  provider.write(Buffer.alloc(4 * SECOND));
  sockets[1]!.simulateClose(1006, 'y');
  await settle();
  provider.write(Buffer.alloc(1 * SECOND));
  sockets[2]!.simulateOpen();
  await settle();

  sockets[2]!.simulateMessage(final([{ w: 'late', start: 0, speaker: 0 }]));
  assert.equal(utterances[0]!.media_ts_start, 10, '2 + 3 + 4 + 1 s');
});

// ── Diarization reset signal ──────────────────────────────────────────────────

test('a reconnect raises diarizationReset after restored; the first connection does not', async () => {
  const { sockets, log } = await start();
  assert.deepEqual(log, [], 'initial connect is not a reset');

  sockets[0]!.simulateClose(1006, 'abnormal');
  await settle();
  sockets[1]!.simulateOpen();
  await settle();

  assert.deepEqual(log, ['degraded', 'restored', 'diarizationReset']);
});

test('every reconnect raises it again — each is a new diarization session', async () => {
  const { sockets, log } = await start();
  for (let i = 0; i < 2; i++) {
    sockets[i]!.simulateClose(1006, 'abnormal');
    await settle();
    sockets[i + 1]!.simulateOpen();
    await settle();
  }
  assert.equal(log.filter((l) => l === 'diarizationReset').length, 2);
});

// ── Speaker assignment ────────────────────────────────────────────────────────

test('a result takes the MAJORITY speaker of its words, not the first word\'s', async () => {
  const { sockets, utterances } = await start();
  sockets[0]!.simulateMessage(
    final([
      { w: 'and', start: 0, speaker: 1 },
      { w: 'the', start: 0.5, speaker: 0 },
      { w: 'number', start: 1, speaker: 0 },
      { w: 'was', start: 1.5, speaker: 0 },
      { w: 'high', start: 2, speaker: 0 },
    ]),
  );
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0]!.diarization_id, 0);
});

test('a clean speaker change inside one result becomes two utterances with their own spans, speakers and text', async () => {
  const { sockets, utterances } = await start();
  sockets[0]!.simulateMessage(
    final(
      [
        { w: 'taxes', start: 10, speaker: 0, confidence: 1 },
        { w: 'went', start: 10.5, speaker: 0, confidence: 1 },
        { w: 'down.', start: 11, speaker: 0, confidence: 1 },
        { w: 'That', start: 11.5, speaker: 1, confidence: 0.6 },
        { w: 'is', start: 12, speaker: 1, confidence: 0.6 },
        { w: 'false.', start: 12.5, speaker: 1, confidence: 0.6 },
      ],
      'Taxes went down. That is false.',
    ),
  );

  assert.equal(utterances.length, 2);
  const [first, second] = utterances as [AsrUtterance, AsrUtterance];
  assert.deepEqual([first.text, first.diarization_id], ['taxes went down.', 0]);
  assert.deepEqual([second.text, second.diarization_id], ['That is false.', 1]);
  assert.equal(first.media_ts_start, 10);
  assert.equal(first.media_ts_end, 11.5);
  assert.equal(second.media_ts_start, 11.5);
  assert.equal(second.media_ts_end, 13);
  assert.equal(first.confidence, 1);
  assert.ok(Math.abs(second.confidence - 0.6) < 1e-9, 'each utterance carries its own words\' mean confidence');
  assert.equal(first.words.length + second.words.length, 6);
});

test('diarization flicker (one stray word) neither splits the utterance nor changes its speaker', async () => {
  const { sockets, utterances } = await start();
  sockets[0]!.simulateMessage(
    final([
      { w: 'one', start: 0, speaker: 0 },
      { w: 'two', start: 1, speaker: 0 },
      { w: 'three', start: 2, speaker: 1 },
      { w: 'four', start: 3, speaker: 0 },
      { w: 'five', start: 4, speaker: 0 },
    ]),
  );
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0]!.diarization_id, 0);
  assert.equal(utterances[0]!.text, 'one two three four five', 'the original transcript is kept when not split');
});

test('a split after a reconnect is shifted by the offset too', async () => {
  const { provider, sockets, utterances } = await start();
  provider.write(Buffer.alloc(100 * SECOND));
  sockets[0]!.simulateClose(1006, 'x');
  await settle();
  sockets[1]!.simulateOpen();
  await settle();
  sockets[1]!.simulateMessage(
    final([
      { w: 'a', start: 0, speaker: 0 },
      { w: 'b', start: 1, speaker: 0 },
      { w: 'c', start: 2, speaker: 0 },
      { w: 'd', start: 3, speaker: 1 },
      { w: 'e', start: 4, speaker: 1 },
      { w: 'f', start: 5, speaker: 1 },
    ]),
  );
  assert.deepEqual(utterances.map((u) => [u.media_ts_start, u.media_ts_end]), [[100, 102.5], [103, 105.5]]);
});

// ── close() flushes the tail ──────────────────────────────────────────────────

test('close() waits for the finals Deepgram returns after CloseStream, and delivers them before resolving', async () => {
  const never = () => new Promise<void>(() => {}); // only the server closing can end the wait
  const { provider, sockets, utterances } = await start({ sleep: never });
  const socket = sockets[0]!;

  let resolved = false;
  const closing = provider.close().then(() => (resolved = true));
  await Promise.resolve();
  assert.deepEqual(JSON.parse(socket.sent[0] as string), { type: 'CloseStream' });
  assert.equal(resolved, false, 'still waiting for the server');
  assert.equal(socket.readyState, WS_READY_STATE.OPEN, 'the socket is not yanked shut');

  // What Deepgram does: flush what it was still holding, then close.
  socket.simulateMessage(final([{ w: 'closing', start: 100, speaker: 0 }, { w: 'statement', start: 100.5, speaker: 0 }]));
  assert.equal(utterances.length, 1, 'the last words reach the pipeline');
  assert.equal(resolved, false);
  socket.simulateClose(1000, 'closed');
  await closing;
  assert.equal(resolved, true);
  assert.equal(utterances[0]!.text, 'closing statement');
});

test('close() gives up after flushTimeoutMs on a server that never answers', async () => {
  const { provider, sockets } = await start({ flushTimeoutMs: 20 });
  const started = Date.now();
  await provider.close();
  assert.ok(Date.now() - started < 1000);
  assert.equal(sockets[0]!.readyState, WS_READY_STATE.CLOSED, 'then closes the socket itself');
});
