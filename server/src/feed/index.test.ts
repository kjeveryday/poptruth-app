// ── Session tail ──────────────────────────────────────────────────────────────
//
// The end of a session used to be lost: main.ts stopped the pipeline, THEN closed the
// ASR provider, so the final results the provider flushes on close arrived at a
// stopped pipeline and were dropped. stopFeed fixes the order; this proves it with a
// provider that behaves like Deepgram (hands back its held audio during close()).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope } from '../core/envelope.ts';
import { TranscriptionPipeline } from './pipeline.ts';
import { RosterSpeakerBinder } from './speakers/binder.ts';
import { createConfidenceGate } from './confidence/gate.ts';
import { stopFeed } from './index.ts';
import type { AsrEvents, AsrProvider, AsrUtterance, AudioSource } from './types.ts';

function utterance(text: string, start: number): AsrUtterance {
  const words = text.split(' ').map((w, i) => ({
    word: w,
    start: start + i * 0.4,
    end: start + i * 0.4 + 0.3,
    confidence: 0.95,
    diarization_id: 0,
  }));
  return {
    text,
    words,
    media_ts_start: start,
    media_ts_end: words.at(-1)!.end,
    confidence: 0.95,
    diarization_id: 0,
  };
}

function makeRig() {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_TAIL', clock });
  const binder = new RosterSpeakerBinder();
  binder.setRoster([{ id: 'spk_A', name: 'A', role: 'participant', bound_diarization_id: null }]);
  const warnings: string[] = [];
  const pipeline = new TranscriptionPipeline({
    bus,
    binder,
    gate: createConfidenceGate(),
    onWarning: (m) => warnings.push(m),
  });
  const utterances: Envelope<'utterance'>[] = [];
  bus.on('utterance', (e) => utterances.push(e));
  const steps: string[] = [];

  let events!: AsrEvents;
  const provider: AsrProvider = {
    name: 'fake-streaming',
    async open(_o, e) {
      events = e;
    },
    write() {},
    // Like Deepgram: holds the last seconds until told the stream is over.
    async close() {
      steps.push('provider.close');
      events.utterance(utterance('and that is my closing statement', 3600));
    },
  };
  const audio: AudioSource = {
    type: 'url',
    async start() {},
    async stop() {
      steps.push('audio.stop');
    },
  };
  return { pipeline, provider, audio, utterances, warnings, steps, open: () => provider.open({ language: 'en', sessionId: 's', background: false }, {
    utterance: (u) => void pipeline.handleUtterance(u),
    interim: () => {},
    degraded() {},
    restored() {},
    exhausted() {},
    error() {},
  }) };
}

test('the utterances a provider flushes on close() are processed, because the pipeline is stopped afterwards', async () => {
  const r = makeRig();
  await r.open();

  await stopFeed({ audio: r.audio, provider: r.provider, pipeline: r.pipeline });

  assert.deepEqual(r.steps, ['audio.stop', 'provider.close'], 'audio first, then the provider');
  assert.equal(r.utterances.length, 1, 'the closing statement made it onto the bus');
  assert.equal(r.utterances[0]!.payload.text, 'and that is my closing statement');
  assert.equal(r.pipeline.stopped, true);
  assert.deepEqual(r.warnings, [], 'nothing was dropped');
});

test('the old order (stop the pipeline, then close the provider) loses that utterance — the defect this fixes', async () => {
  const r = makeRig();
  await r.open();

  r.pipeline.stop();
  await r.provider.close();

  assert.equal(r.utterances.length, 0);
  assert.equal(r.warnings.length, 1);
});

test('after stopFeed, a straggler is dropped rather than emitted onto a closed session', async () => {
  const r = makeRig();
  await r.open();
  await stopFeed({ audio: r.audio, provider: r.provider, pipeline: r.pipeline });
  assert.equal(r.pipeline.handleUtterance(utterance('too late', 4000)), null);
});

test('a provider or source that throws on the way down cannot stop the pipeline being stopped', async () => {
  const r = makeRig();
  await r.open();
  const failingAudio: AudioSource = { ...r.audio, stop: async () => { throw new Error('child already gone'); } };
  const failingProvider: AsrProvider = { ...r.provider, close: async () => { throw new Error('socket dead'); } };

  await stopFeed({ audio: failingAudio, provider: failingProvider, pipeline: r.pipeline });
  assert.equal(r.pipeline.stopped, true);
});

test('a fixture replay (no audio source) is stopped the same way', async () => {
  const r = makeRig();
  await r.open();
  await stopFeed({ audio: null, provider: r.provider, pipeline: r.pipeline });
  assert.deepEqual(r.steps, ['provider.close']);
});
