// ── DeepgramProvider tests ───────────────────────────────────────────────────
//
// No network: FakeWebSocket below implements exactly the WebSocketLike surface
// DeepgramProvider consumes, driven by direct method calls (`simulateOpen()`
// etc.) instead of a real socket — same technique as
// ../ingest/rtmp-source.ts's FakeRtmpSource. `sleep` is an immediately-
// resolving TimerFn so backoff sequences run with no real waiting; `now` is a
// test-controlled counter so downtime_s is exactly assertable.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { AsrEvents, AsrInterim, AsrOpenOptions, AsrUtterance } from '../types.ts';
import { Backoff } from '../ingest/backoff.ts';
import {
  DeepgramProvider,
  WS_READY_STATE,
  vocabularyParam,
  type DeepgramProviderOptions,
  type DeepgramResultsMessage,
  type WebSocketFactory,
  type WebSocketLike,
} from './deepgram.ts';

// ── Fake socket ──────────────────────────────────────────────────────────────

class FakeWebSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  sent: unknown[] = [];
  readonly url: string;

  readonly #open: Array<() => void> = [];
  readonly #message: Array<(ev: { data: unknown }) => void> = [];
  readonly #close: Array<(ev: { code: number; reason: string }) => void> = [];
  readonly #error: Array<(ev: unknown) => void> = [];

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', listener: (ev: unknown) => void): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: never): void {
    if (type === 'open') this.#open.push(listener);
    else if (type === 'message') this.#message.push(listener);
    else if (type === 'close') this.#close.push(listener);
    else this.#error.push(listener);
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
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const fn of this.#message) fn({ data });
  }

  simulateClose(code: number, reason: string): void {
    this.readyState = WS_READY_STATE.CLOSED;
    for (const fn of this.#close) fn({ code, reason });
  }
}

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

const openOpts: AsrOpenOptions = { language: 'en', sessionId: 'ses_TEST', background: false };
const immediateSleep = () => Promise.resolve();

// ── Response mapping — captured sample payload ──────────────────────────────

function sampleResults(overrides: Partial<DeepgramResultsMessage> = {}): DeepgramResultsMessage {
  return {
    type: 'Results',
    is_final: true,
    channel: {
      alternatives: [
        {
          transcript: 'inflation peaked at 9.1 percent',
          confidence: 0.94,
          words: [
            { word: 'inflation', punctuated_word: 'Inflation', start: 1834.22, end: 1834.71, confidence: 0.97, speaker: 0 },
            { word: 'peaked', punctuated_word: 'peaked', start: 1834.75, end: 1835.02, confidence: 0.98, speaker: 0 },
            { word: 'at', punctuated_word: 'at', start: 1835.06, end: 1835.18, confidence: 0.99, speaker: 0 },
            { word: 'nine point one', punctuated_word: '9.1', start: 1835.22, end: 1835.7, confidence: 0.91, speaker: 0 },
            { word: 'percent', punctuated_word: 'percent.', start: 1835.74, end: 1836.1, confidence: 0.96, speaker: 0 },
          ],
        },
      ],
    },
    ...overrides,
  };
}

async function openWithFakeSocket(
  opts: Partial<DeepgramProviderOptions> = {},
): Promise<{ provider: DeepgramProvider; socket: FakeWebSocket; sockets: FakeWebSocket[]; events: ReturnType<typeof recordingEvents> }> {
  const sockets: FakeWebSocket[] = [];
  const wsFactory: WebSocketFactory = (url) => {
    const s = new FakeWebSocket(url);
    sockets.push(s);
    return s;
  };
  const provider = new DeepgramProvider({ apiKey: 'test-key', wsFactory, sleep: immediateSleep, ...opts });
  const events = recordingEvents();
  const openPromise = provider.open(openOpts, events);
  sockets[0]!.simulateOpen();
  await openPromise;
  return { provider, socket: sockets[0]!, sockets, events };
}

test('maps a captured Results payload to AsrUtterance with word-timing-derived media_ts (rule 8)', async () => {
  const { socket, events } = await openWithFakeSocket();

  socket.simulateMessage(sampleResults());

  assert.equal(events.utterances.length, 1);
  const u = events.utterances[0]!;
  assert.equal(u.text, 'inflation peaked at 9.1 percent');
  assert.equal(u.media_ts_start, 1834.22, 'earliest word start, not arrival time');
  assert.equal(u.media_ts_end, 1836.1, 'latest word end, not arrival time');
  assert.equal(u.confidence, 0.94, "Deepgram's own mean word confidence");
  assert.equal(u.diarization_id, 0);
  assert.equal(u.words.length, 5);
  assert.equal(u.words[3]!.word, '9.1', 'punctuated_word preferred over word for display text');
  assert.equal(u.words[3]!.confidence, 0.91);
});

test('connects with the pinned query parameters and Token auth header path', async () => {
  const { socket } = await openWithFakeSocket();
  const url = new URL(socket.url);
  assert.equal(url.origin + url.pathname, 'wss://api.deepgram.com/v1/listen');
  assert.equal(url.searchParams.get('model'), 'nova-3');
  assert.equal(url.searchParams.get('language'), 'en');
  assert.equal(url.searchParams.get('diarize'), 'true');
  assert.equal(url.searchParams.get('punctuate'), 'true');
  assert.equal(url.searchParams.get('smart_format'), 'true');
  assert.equal(url.searchParams.get('encoding'), 'linear16');
  assert.equal(url.searchParams.get('sample_rate'), '16000');
  assert.equal(url.searchParams.get('channels'), '1');
  assert.equal(url.searchParams.get('interim_results'), 'true');
});

test('vocabulary: Nova-3 gets repeated percent-encoded keyterm parameters, and never `keywords`', async () => {
  const sockets: FakeWebSocket[] = [];
  const provider = new DeepgramProvider({
    apiKey: 'test-key',
    wsFactory: (url) => {
      const s = new FakeWebSocket(url);
      sockets.push(s);
      return s;
    },
    sleep: immediateSleep,
  });
  const opening = provider.open({ ...openOpts, keyterms: ['Rowan King', 'Tariq Al-Noor', 'Q&A: 50% off'] }, recordingEvents());
  sockets[0]!.simulateOpen();
  await opening;

  const raw = sockets[0]!.url;
  assert.ok(raw.includes('&keyterm=Rowan%20King&keyterm=Tariq%20Al-Noor&keyterm=Q%26A%3A%2050%25%20off'), raw);
  const url = new URL(raw);
  assert.deepEqual(url.searchParams.getAll('keyterm'), ['Rowan King', 'Tariq Al-Noor', 'Q&A: 50% off']);
  assert.equal(url.searchParams.get('keywords'), null);
  assert.equal(url.searchParams.get('model'), 'nova-3', 'the other pinned parameters are untouched');
});

test('vocabulary: no keyterms means no vocabulary parameter at all', async () => {
  const { socket } = await openWithFakeSocket();
  assert.equal(new URL(socket.url).searchParams.has('keyterm'), false);
  assert.equal(new URL(socket.url).searchParams.has('keywords'), false);
});

test('vocabulary: the parameter name follows the model (Nova-3 keyterm, older models keywords)', () => {
  assert.equal(vocabularyParam('nova-3'), 'keyterm');
  assert.equal(vocabularyParam('nova-3-medical'), 'keyterm');
  assert.equal(vocabularyParam('nova-2'), 'keywords');
  assert.equal(vocabularyParam('nova'), 'keywords');
  assert.equal(vocabularyParam('enhanced'), 'keywords');
});

test('vocabulary: a reconnect sends the same keyterms again', async () => {
  const sockets: FakeWebSocket[] = [];
  const provider = new DeepgramProvider({
    apiKey: 'test-key',
    wsFactory: (url) => {
      const s = new FakeWebSocket(url);
      sockets.push(s);
      return s;
    },
    sleep: immediateSleep,
  });
  const opening = provider.open({ ...openOpts, keyterms: ['Rowan King'] }, recordingEvents());
  sockets[0]!.simulateOpen();
  await opening;
  sockets[0]!.close(1006, 'dropped');
  await new Promise((r) => setImmediate(r));
  assert.equal(sockets.length, 2);
  assert.deepEqual(new URL(sockets[1]!.url).searchParams.getAll('keyterm'), ['Rowan King']);
});

test('empty transcript emits nothing, for both final and interim messages', async () => {
  const { socket, events } = await openWithFakeSocket();

  socket.simulateMessage(sampleResults({ is_final: true, channel: { alternatives: [{ transcript: '   ', confidence: 0.9, words: [] }] } }));
  socket.simulateMessage(sampleResults({ is_final: false, channel: { alternatives: [{ transcript: '', confidence: 0.9, words: [] }] } }));

  assert.equal(events.utterances.length, 0);
  assert.equal(events.interims.length, 0);
});

test('text with no word timings falls back to the injected arrival media_ts and logs a warning', async () => {
  const warnings: string[] = [];
  const { socket, events } = await openWithFakeSocket({
    arrivalMediaTs: () => 42.5,
    logger: { warn: (m) => warnings.push(m) },
  });

  socket.simulateMessage(
    sampleResults({ channel: { alternatives: [{ transcript: 'hello there', confidence: 0.8, words: [] }] } }),
  );

  assert.equal(events.utterances.length, 1);
  const u = events.utterances[0]!;
  assert.equal(u.media_ts_start, 42.5);
  assert.equal(u.media_ts_end, 42.5);
  assert.equal(u.confidence, 0.8);
  assert.equal(u.words.length, 0);
  assert.equal(warnings.length, 1);
});

test('interim (is_final: false) maps to AsrInterim with the first word\'s speaker', async () => {
  const { socket, events } = await openWithFakeSocket();

  socket.simulateMessage(
    sampleResults({
      is_final: false,
      channel: { alternatives: [{ transcript: 'inflation peaked at nine', confidence: 0.7, words: [{ word: 'inflation', start: 0, end: 1, confidence: 0.9, speaker: 3 }] }] },
    }),
  );

  assert.equal(events.utterances.length, 0);
  assert.equal(events.interims.length, 1);
  assert.deepEqual(events.interims[0], { text: 'inflation peaked at nine', diarization_id: 3 });
});

test('interim with no words maps diarization_id to null', async () => {
  const { socket, events } = await openWithFakeSocket();

  socket.simulateMessage(
    sampleResults({
      is_final: false,
      channel: { alternatives: [{ transcript: 'partial', confidence: 0.7, words: [] }] },
    }),
  );

  assert.deepEqual(events.interims[0], { text: 'partial', diarization_id: null });
});

test('non-Results message types (e.g. Metadata) are ignored', async () => {
  const { socket, events } = await openWithFakeSocket();
  socket.simulateMessage({ type: 'Metadata', request_id: 'abc' });
  socket.simulateMessage({ type: 'UtteranceEnd', channel: [0] });
  assert.equal(events.utterances.length, 0);
  assert.equal(events.interims.length, 0);
});

// ── write() / close() ────────────────────────────────────────────────────────

test('write() sends PCM while open, and is dropped (not buffered) while disconnected (rule 32)', async () => {
  const { provider, socket, events } = await openWithFakeSocket({ backoff: new Backoff({ random: () => 0.5, ceiling: 2 }) });

  provider.write(Buffer.from([1, 2, 3]));
  assert.equal(socket.sent.length, 1);

  socket.simulateClose(1006, 'abnormal');
  provider.write(Buffer.from([4, 5, 6])); // disconnected — must be dropped
  assert.equal(socket.sent.length, 1, 'no buffering across the gap');

  void events; // reconnect loop runs in the background; not under test here
  await provider.close();
});

test('close() sends CloseStream then closes the socket', async () => {
  const { provider, socket } = await openWithFakeSocket();
  await provider.close();
  assert.equal(socket.sent.length, 1);
  assert.deepEqual(JSON.parse(socket.sent[0] as string), { type: 'CloseStream' });
  assert.equal(socket.readyState, WS_READY_STATE.CLOSED);
});

test('open() rejects when DEEPGRAM_API_KEY is not set and no apiKey option is given', async () => {
  const previous = process.env['DEEPGRAM_API_KEY'];
  delete process.env['DEEPGRAM_API_KEY'];
  try {
    const provider = new DeepgramProvider({ wsFactory: () => new FakeWebSocket('ws://unused') });
    await assert.rejects(() => provider.open(openOpts, recordingEvents()), /DEEPGRAM_API_KEY/);
  } finally {
    if (previous !== undefined) process.env['DEEPGRAM_API_KEY'] = previous;
  }
});

// ── Backoff sequence and degraded/restored/exhausted ordering (PRD 4.8) ────

test('reconnect: degraded fires once per attempt, restored fires on recovery with the measured downtime', async () => {
  let now = 0;
  const backoff = new Backoff({ random: () => 0.5, ceiling: 3 });
  const { socket, sockets, events } = await openWithFakeSocket({ backoff, now: () => now });

  now = 1_000;
  socket.simulateClose(1006, 'abnormal');

  // Attempt 1: degraded(1) fires synchronously with the disconnect+loop start;
  // fail it so the loop retries.
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events.degradedCalls.map((d) => d.retryCount), [1]);
  sockets[1]!.simulateClose(1006, 'still down');

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events.degradedCalls.map((d) => d.retryCount), [1, 2]);
  sockets[2]!.simulateClose(1006, 'still down');

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events.degradedCalls.map((d) => d.retryCount), [1, 2, 3]);

  // Succeed on the 3rd (last allowed) attempt.
  now = 5_000;
  sockets[3]!.simulateOpen();
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(events.restoredCalls, [4], '(5000 - 1000) / 1000 seconds of downtime');
  assert.deepEqual(events.exhaustedCalls, []);
});

test('reconnect: exhausted fires once the retry ceiling is reached, with no further attempts', async () => {
  let now = 0;
  const backoff = new Backoff({ random: () => 0.5, ceiling: 2 });
  const { socket, sockets, events } = await openWithFakeSocket({ backoff, now: () => now });

  now = 1_000;
  socket.simulateClose(1006, 'abnormal');

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events.degradedCalls.map((d) => d.retryCount), [1]);
  sockets[1]!.simulateClose(1006, 'still down');

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events.degradedCalls.map((d) => d.retryCount), [1, 2]);
  sockets[2]!.simulateClose(1006, 'still down');

  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(events.degradedCalls.map((d) => d.retryCount), [1, 2], 'no 3rd attempt beyond the ceiling');
  assert.equal(events.exhaustedCalls.length, 1);
  assert.deepEqual(events.restoredCalls, []);
  assert.equal(sockets.length, 3, 'initial connection + exactly 2 retry attempts, no more');
});

test('close() during a pending reconnect stops the loop — no further degraded/exhausted', async () => {
  const backoff = new Backoff({ random: () => 0.5, ceiling: 8 });
  const { provider, socket, sockets, events } = await openWithFakeSocket({ backoff });

  socket.simulateClose(1006, 'abnormal');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(events.degradedCalls.length, 1);

  await provider.close();
  sockets[1]!.simulateClose(1006, 'still down'); // even if it were to fail, manualClose stops the loop
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(events.degradedCalls.length, 1, 'no further attempts once close() has been called');
  assert.equal(events.exhaustedCalls.length, 0);
});
