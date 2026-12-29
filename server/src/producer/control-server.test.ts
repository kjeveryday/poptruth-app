// ── Operator control page — tests ─────────────────────────────────────────────
//
// Real bus, real policy engine (with a manual hold timer), real overlay composer, real
// binder and transcription pipeline, real console, and the real HTTP server on an
// ephemeral loopback port. Only time is fake: the hold timer, the composer's card
// scheduler, and the wall clock the page's countdowns read.
//
// The last group is the one that matters most (CLAUDE.md non-negotiable 2): airing
// must proceed with this server never constructed, and nothing on the live path may
// import it.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, VerdictPayload } from '../core/envelope.ts';
import { createConfidenceGate } from '../feed/confidence/gate.ts';
import { TranscriptionPipeline } from '../feed/pipeline.ts';
import { RosterSpeakerBinder } from '../feed/speakers/binder.ts';
import { SpeakerCueEngine } from '../feed/speakers/cues.ts';
import { RosterNameMatcher } from '../feed/names.ts';
import { createOverlayComposer } from '../overlay/composer.ts';
import { CARD_MAX_LIFETIME_S, type ServerMessage } from '../overlay/types.ts';
import type { Scheduler, SchedulerHandle } from '../record/ingest.ts';
import { createOperatorConsole } from './console.ts';
import { createControlServer, type ControlServer, type ControlServerOptions } from './control-server.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { LiveBlocks } from '../sources/live-blocks.ts';
import { createSourcesRoutes } from '../sources/routes.ts';
import { writeTestLists } from '../sources/test-lists.ts';
import { createPolicyEngine } from './policy-engine.ts';
import { createManualHoldTimer } from './pre-air.ts';
import { createSingleSessionControl } from './single-session.ts';
import { createSceneControl } from './scene.ts';

// ── Rig ──────────────────────────────────────────────────────────────────────

class FakeScheduler implements Scheduler {
  #now = 0;
  #pending: { dueAt: number; fn: () => void }[] = [];
  after(ms: number, fn: () => void): SchedulerHandle {
    const entry = { dueAt: this.#now + ms, fn };
    this.#pending.push(entry);
    return {
      cancel: () => {
        const i = this.#pending.indexOf(entry);
        if (i >= 0) this.#pending.splice(i, 1);
      },
    };
  }
  advance(ms: number): void {
    this.#now += ms;
    for (;;) {
      const idx = this.#pending.findIndex((e) => e.dueAt <= this.#now);
      if (idx === -1) return;
      const [entry] = this.#pending.splice(idx, 1);
      entry?.fn();
    }
  }
}

const ROSTER: RosterEntry[] = [
  { id: 'spk_A', name: 'Cho', role: 'participant', bound_diarization_id: null },
  { id: 'spk_B', name: 'Al-Noor', role: 'participant', bound_diarization_id: null },
];

function verdictPayload(over: Partial<VerdictPayload> = {}): VerdictPayload {
  return {
    claim: 'unemployment is at 3 percent',
    verdict: 'TRUE',
    explanation: 'BLS agrees.',
    speaker_roster_id: 'spk_A',
    source_utterance_ids: [],
    sources: [],
    panel: { outcome: 'unanimous', lens_verdicts: { refute: 'TRUE' } },
    confidence: 0.9,
    confidence_label: 'HIGH',
    ...over,
  };
}

const gish = {
  technique: 'gish_gallop',
  speaker_roster_id: 'spk_B',
  claims_per_minute: 14,
  unsupported_ratio: 0.7,
  window_s: 60,
  confidence: 0.95,
  confidence_label: 'HIGH',
} as const;

interface Rig {
  bus: SessionBus;
  events: Envelope[];
  policy: ReturnType<typeof createPolicyEngine>;
  holdTimer: ReturnType<typeof createManualHoldTimer>;
  scheduler: FakeScheduler;
  composer: ReturnType<typeof createOverlayComposer>;
  messages: ServerMessage[];
  binder: RosterSpeakerBinder;
  pipeline: TranscriptionPipeline;
  server: ControlServer;
  base: string;
  advanceWall(ms: number): void;
  clock: ManualMediaClock;
  /** Media time and the composer's scheduler move together, like a live session. */
  advanceMedia(seconds: number): void;
  restarts: number;
  say(diarizationId: number, text: string, at?: number): void;
  get<T = any>(path: string): Promise<T>;
  post(path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  state(): Promise<any>;
  ofType<T extends Envelope['type']>(type: T): Envelope<T>[];
  close(): Promise<void>;
}

interface RigOptions {
  blocked?: string[];
  /** Turns the composer's air timing on, so cleared cards wait for the delayed audience. */
  airDelayS?: number;
  tokens?: () => { used: number; cap: number; calls: number } | null;
  /** main.ts's acknowledgeDiarization, for the "names are right" button. */
  confirmSpeakerLabels?: () => boolean;
  /** Turns name-cue binding on, over this roster (fictional names) instead of ROSTER. */
  cueRoster?: RosterEntry[];
  /** Mounts the Sources page, built over the rig's bus. */
  sources?: (bus: SessionBus) => Pick<ControlServerOptions, 'sources' | 'liveBlocks'>;
}

async function makeRig(opts: RigOptions = {}): Promise<Rig> {
  const clock = new ManualMediaClock();
  clock.start();
  const bus = new SessionBus({ sessionId: 'ses_CTL', clock, onSubscriberError: () => {} });
  const events: Envelope[] = [];
  bus.onAll((e) => events.push(e));

  const holdTimer = createManualHoldTimer();
  const policy = createPolicyEngine(bus, {
    hold: { timer: holdTimer },
    ...(opts.airDelayS ? { airTiming: { delayS: opts.airDelayS } } : {}),
  });
  const scheduler = new FakeScheduler();
  const composer = createOverlayComposer(bus, policy, {
    scheduler,
    ...(opts.airDelayS ? { airTiming: { delayS: opts.airDelayS } } : {}),
  });
  const messages: ServerMessage[] = [];
  composer.onMessage((m) => messages.push(m));

  const binder = new RosterSpeakerBinder();
  binder.setRoster(opts.cueRoster ?? ROSTER);
  const cues = opts.cueRoster
    ? new SpeakerCueEngine({ binder, matcher: new RosterNameMatcher(binder.roster), note: () => {} })
    : null;
  const pipeline = new TranscriptionPipeline({
    bus,
    binder,
    ...(cues ? { cues } : {}),
    gate: createConfidenceGate({ onAlignmentFallback: () => {} }),
    onWarning: () => {},
    onSuppression: () => {},
  });
  const operatorConsole = createOperatorConsole({
    policyEngine: policy,
    sessionControl: createSingleSessionControl({
      sessionId: bus.sessionId,
      reassignSpeaker: (d, r, scope) => void pipeline.reassignSpeaker(d, r, scope),
    }),
    bus,
  });

  let wall = 1_000_000;
  const rig = { restarts: 0 } as Rig;
  const server = await createControlServer({
    bus,
    policy,
    console: operatorConsole,
    overlay: composer,
    speakers: {
      roster: () => binder.roster,
      bindings: () => binder.bindings(),
      ...(cues
        ? { suggestions: () => cues.suggestions(), dismissSuggestion: (id: string) => cues.dismiss(id), stretchStart: (d: number) => cues.stretchStart(d) }
        : {}),
    },
    ...(opts.blocked
      ? { sourcePolicy: { version: 'test-1', blocks: (url: string) => opts.blocked!.some((d) => url.includes(d)) } }
      : {}),
    overlayUrl: 'http://127.0.0.1:7781/',
    port: 0,
    tickMs: 0,
    ...(opts.tokens ? { tokens: opts.tokens } : {}),
    ...(opts.confirmSpeakerLabels ? { confirmSpeakerLabels: opts.confirmSpeakerLabels } : {}),
    scene: createSceneControl(bus),
    ...(opts.sources ? opts.sources(bus) : {}),
    now: () => wall,
    onRestart: () => {
      rig.restarts++;
    },
  });
  const base = `http://127.0.0.1:${server.port}`;

  Object.assign(rig, {
    bus,
    events,
    policy,
    holdTimer,
    scheduler,
    composer,
    messages,
    binder,
    pipeline,
    server,
    base,
    clock,
    advanceMedia: (seconds: number) => {
      clock.advanceTo(clock.now() + seconds);
      scheduler.advance(seconds * 1000);
    },
    advanceWall: (ms: number) => {
      wall += ms;
    },
    say(diarizationId: number, text: string, at = 0) {
      const words = text.split(' ').map((word, i) => ({
        word,
        start: at + i * 0.3,
        end: at + i * 0.3 + 0.25,
        confidence: 0.98,
        diarization_id: diarizationId,
      }));
      pipeline.handleUtterance({
        text,
        words,
        media_ts_start: at,
        media_ts_end: at + words.length * 0.3,
        confidence: 0.98,
        diarization_id: diarizationId,
      });
    },
    async get(path: string) {
      const res = await fetch(base + path);
      return res.json();
    },
    async post(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    state: () => rig.get('/api/state'),
    ofType: <T extends Envelope['type']>(type: T) => events.filter((e): e is Envelope<T> => e.type === type),
    close: async () => {
      await server.close();
      composer.dispose();
    },
  });
  return rig;
}

async function withRig(fn: (rig: Rig) => Promise<void>, opts: RigOptions = {}): Promise<void> {
  const rig = await makeRig(opts);
  try {
    await fn(rig);
  } finally {
    await rig.close();
  }
}

// ── The page itself ──────────────────────────────────────────────────────────

describe('the page', () => {
  test('serves the page and its assets, and documents the shortcuts on it', async () => {
    await withRig(async (rig) => {
      const html = await (await fetch(`${rig.base}/`)).text();
      assert.match(html, /Pull newest/);
      assert.match(html, /control\.js/);
      for (const key of ['pull newest', 'pull all', 'pin / release newest', 'undo pin / kill', 'kill all', 'revive all']) {
        assert.ok(html.includes(key), `shortcut legend mentions "${key}"`);
      }
      const js = await fetch(`${rig.base}/control.js`);
      assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
      assert.equal((await fetch(`${rig.base}/control.css`)).status, 200);
      assert.equal((await fetch(`${rig.base}/nope`)).status, 404);
    });
  });

  test('is plain files with no build step and no external dependency', async () => {
    const dir = fileURLToPath(new URL('./control-page/', import.meta.url));
    for (const file of ['index.html', 'control.js', 'control.css']) {
      const text = readFileSync(join(dir, file), 'utf8');
      assert.ok(!/https?:\/\/(?!127\.0\.0\.1)/.test(text.replace(/https:\/\/…/g, '')), `${file} loads nothing remote`);
    }
  });
});

// ── State: hold + on screen ──────────────────────────────────────────────────

describe('state', () => {
  test('lists items in the hold with a countdown, and aired items on screen, with speaker, text, verdict, confidence', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'I will tell you about jobs');
      rig.say(1, 'That is not what the numbers say');
      const aired = rig.bus.emit('verdict', verdictPayload());
      const held = rig.bus.emit('rhetoric.finding', gish);
      rig.advanceWall(2_000);

      const s = await rig.state();
      assert.equal(s.session_id, 'ses_CTL');
      assert.equal(s.held.length, 1);
      assert.equal(s.held[0].id, held.id);
      assert.equal(s.held[0].stage, 'held');
      assert.equal(s.held[0].track, 'rhetoric');
      assert.equal(s.held[0].speaker, 'Al-Noor');
      assert.equal(s.held[0].hold_ms, 5000);
      assert.equal(s.held[0].hold_remaining_ms, 3000, 'the countdown started when it entered the hold, not when the page asked');
      assert.match(s.held[0].text, /14\.0 claims a minute/);

      assert.equal(s.on_screen.length, 1);
      const item = s.on_screen[0];
      assert.equal(item.id, aired.id);
      assert.equal(item.speaker, 'Cho');
      assert.equal(item.verdict, 'TRUE');
      assert.equal(item.text, 'unemployment is at 3 percent');
      assert.equal(item.confidence, 0.9);
      assert.equal(item.confidence_label, 'HIGH');
      assert.deepEqual(s.recent, []);

      // The countdown follows the server's wall clock, not a fresh start each time.
      rig.advanceWall(1_500);
      const later = await rig.state();
      assert.equal(later.held[0].hold_remaining_ms, 1500);
    });
  });

  test('an aired card that has left the screen moves to "recent"; the engine still lists it, the composer does not', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      assert.equal((await rig.state()).on_screen.length, 1);

      rig.scheduler.advance(CARD_MAX_LIFETIME_S * 1000 + 1);

      assert.equal(rig.policy.onScreen().length, 1, 'the engine has no concept of expiry');
      const s = await rig.state();
      assert.deepEqual(s.on_screen, []);
      assert.equal(s.recent.length, 1);
      assert.equal(s.recent[0].id, v.id);
      assert.equal(s.recent[0].correctable, true);
    });
  });

  test('tracks report live / killed, and the speaker panel carries a recent line per voice', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'First thing I said');
      rig.say(0, 'Second thing I said');
      rig.say(1, 'My reply');
      rig.policy.killTrack('context');

      const s = await rig.state();
      assert.deepEqual(
        s.tracks.map((t: any) => `${t.track}:${t.state}`),
        ['verdict:live', 'rhetoric:live', 'context:killed'],
      );
      assert.deepEqual(
        s.speakers.voices.map((v: any) => [v.diarization_id, v.label, v.provenance, v.sample.text]),
        [
          [0, 'Cho', 'auto', 'Second thing I said'],
          [1, 'Al-Noor', 'auto', 'My reply'],
        ],
      );
    });
  });
});

// ── Pulling ──────────────────────────────────────────────────────────────────

describe('pulling', () => {
  test('pulls an item that is still in the hold: it never airs, and the record says so', async () => {
    await withRig(async (rig) => {
      const held = rig.bus.emit('rhetoric.finding', gish);

      const r = await rig.post('/api/veto', { id: held.id });
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);

      rig.holdTimer.fireAll(); // the hold's own timer firing changes nothing
      assert.equal(rig.messages.filter((m) => m.type === 'card').length, 0, 'the audience never saw it');
      const vetoed = rig.ofType('producer.vetoed');
      assert.equal(vetoed.length, 1);
      assert.equal(vetoed[0]?.payload.aired_duration_s, 0);

      const s = await rig.state();
      assert.deepEqual(s.held, []);
      assert.equal(s.pulled[0].id, held.id);
      assert.equal(s.pulled[0].pre_air, true);
    });
  });

  test('pulls an item that is on screen: a retract goes to the overlay and it leaves the list', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      const r = await rig.post('/api/veto', { id: v.id });
      assert.equal(r.status, 200);
      assert.ok(rig.messages.some((m) => m.type === 'retract' && m.card_id === v.id));
      const s = await rig.state();
      assert.deepEqual(s.on_screen, []);
      assert.equal(s.pulled[0].pre_air, false);
    });
  });

  test('a second pull of the same item says so instead of pretending', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      assert.equal((await rig.post('/api/veto', { id: v.id })).status, 200);
      const again = await rig.post('/api/veto', { id: v.id });
      assert.equal(again.status, 409);
      assert.equal(again.body.ok, false);
    });
  });

  test('a reason can be added after the fact, once, within the engine window — and never by accident pulls something live', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      const live = rig.bus.emit('verdict', verdictPayload({ claim: 'still on screen' }));
      await rig.post('/api/veto', { id: v.id });

      // A reason chip for something that was never pulled must not pull it.
      const wrong = await rig.post('/api/reason', { id: live.id, reason: 'other' });
      assert.equal(wrong.status, 409);
      assert.equal((await rig.state()).on_screen.length, 1);

      assert.equal((await rig.post('/api/reason', { id: v.id, reason: 'verdict_wrong' })).status, 200);
      const reasons = rig.ofType('producer.vetoed').map((e) => e.payload.reason_code);
      assert.deepEqual(reasons, [null, 'verdict_wrong']);
      assert.equal((await rig.state()).pulled[0].reason_code, 'verdict_wrong');

      assert.equal((await rig.post('/api/reason', { id: v.id, reason: 'not_a_code' })).status, 400);
      assert.equal((await rig.post('/api/veto', { id: live.id, reason: 'not_a_code' })).status, 400);
    });
  });

  test('pull newest takes the highest-seq item across the hold and the screen', async () => {
    await withRig(async (rig) => {
      const older = rig.bus.emit('verdict', verdictPayload({ claim: 'older' }));
      const newer = rig.bus.emit('rhetoric.finding', gish); // held, and newer
      const r = await rig.post('/api/pull-newest');
      assert.equal(r.status, 200);
      const s = await rig.state();
      assert.deepEqual(s.held, [], 'the newer, held item went');
      assert.deepEqual(
        s.on_screen.map((i: any) => i.id),
        [older.id],
      );
      assert.equal(s.pulled[0].id, newer.id);
    });
  });

  test('pull newest with nothing to pull is a plain "nothing", not an error state', async () => {
    await withRig(async (rig) => {
      const r = await rig.post('/api/pull-newest');
      assert.equal(r.status, 409);
      assert.match(r.body.message, /Nothing/);
      assert.equal(rig.ofType('producer.vetoed').length, 0);
    });
  });

  test('pull all pulls everything on screen and in the hold, and leaves off-screen history alone', async () => {
    await withRig(async (rig) => {
      const old = rig.bus.emit('verdict', verdictPayload({ claim: 'old' }));
      rig.scheduler.advance(CARD_MAX_LIFETIME_S * 1000 + 1); // `old` is now off screen
      rig.bus.emit('verdict', verdictPayload({ claim: 'a' }));
      rig.bus.emit('verdict', verdictPayload({ claim: 'b' }));
      rig.bus.emit('rhetoric.finding', gish);

      const r = await rig.post('/api/pull-all');
      assert.equal(r.status, 200);
      assert.match(r.body.message, /3 items/);

      const s = await rig.state();
      assert.deepEqual([s.held, s.on_screen], [[], []]);
      assert.deepEqual(
        s.recent.map((i: any) => i.id),
        [old.id],
      );
    });
  });

  test('an off-screen item can still be pulled by id (it leaves the scoreboard)', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      rig.scheduler.advance(CARD_MAX_LIFETIME_S * 1000 + 1);
      assert.equal((await rig.post('/api/veto', { id: v.id })).status, 200);
      assert.equal(rig.ofType('producer.vetoed').length, 1);
      assert.equal(rig.policy.onScreen().length, 0);
    });
  });
});

// ── Cards waiting out the broadcast delay ────────────────────────────────────
//
// With `--delay` the composer holds each cleared card until the delayed video reaches
// the claim. These run the REAL composer with air timing on (45 s), so "pulled while
// queued" is proven against the real cancel path, not a fake.

const DELAY = 45;
const cardIds = (rig: Rig): string[] =>
  rig.messages.flatMap((m) => (m.type === 'card' ? [m.card.id] : []));

describe('queued: cleared, waiting for the delayed audience', () => {
  test('a cleared card that has not reached its moment is "queued" with a countdown — not on screen, not recent, not correctable', async () => {
    await withRig(
      async (rig) => {
        const v = rig.bus.emit('verdict', verdictPayload({ claim: 'queued claim' })); // claim at media 0 → airs at 45
        rig.advanceMedia(10);

        const s = await rig.state();
        assert.deepEqual([s.held, s.on_screen, s.recent], [[], [], []]);
        assert.equal(s.queued.length, 1);
        const item = s.queued[0];
        assert.equal(item.id, v.id);
        assert.equal(item.stage, 'queued');
        assert.equal(item.airs_in_ms, 35_000);
        assert.equal(item.hold_ms, null);
        assert.equal(item.correctable, false, 'the audience has not seen it, so there is nothing to correct');
        assert.deepEqual(cardIds(rig), [], 'nothing has reached the overlay');

        rig.advanceMedia(35); // the audience reaches the claim
        const later = await rig.state();
        assert.deepEqual(later.queued, []);
        assert.deepEqual(
          later.on_screen.map((i: any) => i.id),
          [v.id],
        );
        assert.deepEqual(cardIds(rig), [v.id]);
      },
      { airDelayS: DELAY },
    );
  });

  test('a card in the hold goes to the queue when the hold ends, not straight to the screen; the hold is absorbed by the delay', async () => {
    await withRig(
      async (rig) => {
        // Analysis took 20 s: the FALSE verdict is emitted at media 20 for a claim at media 0.
        rig.clock.advanceTo(20);
        const v = rig.bus.emit('verdict', verdictPayload({ verdict: 'FALSE' }), 0);
        assert.equal((await rig.state()).held.length, 1);

        rig.advanceMedia(5); // the 5 s pre-air hold runs out
        rig.holdTimer.fireAll();
        let s = await rig.state();
        assert.deepEqual([s.held, s.on_screen], [[], []]);
        assert.deepEqual(
          s.queued.map((i: any) => i.id),
          [v.id],
        );
        assert.equal(s.queued[0].airs_in_ms, 20_000, 'still 20 s to go: the audience reaches the claim at 45');

        rig.advanceMedia(20);
        s = await rig.state();
        assert.equal(s.on_screen.length, 1);
        assert.equal(s.health.air.late, 0, 'the hold added no lateness');
      },
      { airDelayS: DELAY },
    );
  });

  test('the hold is clamped to the time left: it never makes a card late (delay 45 s, hold 5 s)', async () => {
    // Same FALSE verdict about a claim at media 0, three analysis latencies. The hold the
    // engine arms is min(5 s, 45 s - latency); it runs out, the card goes to the queue.
    const run = async (latencyS: number, hold: boolean) => {
      let out = { late: -1, heldMs: null as number | null, held: 0 };
      await withRig(
        async (rig) => {
          rig.clock.advanceTo(latencyS);
          rig.bus.emit('verdict', verdictPayload({ verdict: hold ? 'FALSE' : 'TRUE' }), 0);
          const held = (await rig.state()).held;
          const heldMs = (held[0]?.hold_ms ?? null) as number | null;
          if (held.length > 0) {
            rig.advanceMedia(heldMs! / 1000);
            rig.holdTimer.fireAll();
          }
          out = { late: (await rig.state()).health.air.late, heldMs, held: held.length };
        },
        { airDelayS: DELAY },
      );
      return out;
    };
    assert.deepEqual(await run(20, true), { late: 0, heldMs: 5000, held: 1 }, 'typical latency: the full hold, absorbed');
    assert.deepEqual(await run(39, true), { late: 0, heldMs: 5000, held: 1 }, 'released at 44 s, a second before the moment');
    assert.deepEqual(await run(42, true), { late: 0, heldMs: 3000, held: 1 }, 'nearly late: a 3 s hold, released exactly on the moment');
    assert.deepEqual(await run(44.5, true), { late: 0, heldMs: 500, held: 1 }, 'half a second left, half a second of hold');
    assert.deepEqual(await run(46, true), { late: 1, heldMs: null, held: 0 }, 'already late: no hold, aired at once and counted late once');
    assert.deepEqual(await run(42, false), { late: 0, heldMs: null, held: 0 }, 'an item that is not held is unaffected');
  });

  test('queued items are listed soonest first, and X / 1-9 take the hold, then the queue, then the screen', async () => {
    await withRig(
      async (rig) => {
        const onScreen = rig.bus.emit('verdict', verdictPayload({ claim: 'on screen' })); // media 0
        rig.advanceMedia(45);
        const later = rig.bus.emit('verdict', verdictPayload({ claim: 'later' }), 45); // airs at 90
        const sooner = rig.bus.emit('verdict', verdictPayload({ claim: 'sooner' }), 40); // airs at 85
        const held = rig.bus.emit('rhetoric.finding', gish);

        const s = await rig.state();
        assert.deepEqual(
          s.queued.map((i: any) => i.id),
          [sooner.id, later.id],
          'air order, not arrival order',
        );
        assert.deepEqual(s.pull_order, [held.id, sooner.id, later.id, onScreen.id]);

        // X walks it, one pull at a time.
        const pulledNow = async (): Promise<string> => {
          const r = await rig.post('/api/pull-newest');
          assert.equal(r.status, 200);
          return (await rig.state()).pulled[0].id;
        };
        assert.equal(await pulledNow(), held.id);
        const second = await rig.post('/api/pull-newest');
        assert.match(second.body.message, /queued, so the audience never saw it/);
        assert.equal((await rig.state()).pulled[0].id, sooner.id);
        assert.equal(await pulledNow(), later.id);
        assert.equal(await pulledNow(), onScreen.id);
        assert.equal((await rig.post('/api/pull-newest')).status, 409);
      },
      { airDelayS: DELAY },
    );
  });

  test('pulling a queued item cancels it in the real composer: the audience never sees it, and nothing is retracted', async () => {
    await withRig(
      async (rig) => {
        const v = rig.bus.emit('verdict', verdictPayload({ claim: 'wrong claim' }));
        rig.advanceMedia(10);
        assert.equal(rig.composer.queuedCards().length, 1);

        const r = await rig.post('/api/veto', { id: v.id });
        assert.equal(r.status, 200);
        assert.match(r.body.message, /before the audience saw it/);

        assert.deepEqual(rig.composer.queuedCards(), []);
        assert.equal(rig.composer.airTimingStats().cancelled, 1);
        assert.equal(rig.composer.isActive(v.id), false);

        rig.advanceMedia(60); // well past its moment
        assert.deepEqual(cardIds(rig), [], 'the card never reached the overlay');
        assert.equal(rig.messages.filter((m) => m.type === 'retract').length, 0, 'there was nothing on screen to retract');

        const s = await rig.state();
        assert.deepEqual([s.held, s.queued, s.on_screen, s.recent], [[], [], [], []]);
        assert.equal(s.pulled[0].id, v.id);
        assert.equal(s.pulled[0].stopped_at, 'queue');
        assert.equal(s.pulled[0].pre_air, true, 'the audience never saw it');
        assert.equal(rig.policy.onScreen().length, 0);
        // And a reason can still be added afterwards, like any other pull.
        assert.equal((await rig.post('/api/reason', { id: v.id, reason: 'verdict_wrong' })).status, 200);
        assert.equal((await rig.state()).pulled[0].stopped_at, 'queue', 'the first answer stands');
      },
      { airDelayS: DELAY },
    );
  });

  test('pull all takes the queue with everything else; only the card already on screen needs a retract', async () => {
    await withRig(
      async (rig) => {
        const seen = rig.bus.emit('verdict', verdictPayload({ claim: 'seen' }));
        rig.advanceMedia(45);
        const queued = rig.bus.emit('verdict', verdictPayload({ claim: 'queued' }), 45);
        rig.bus.emit('rhetoric.finding', gish);

        const r = await rig.post('/api/pull-all');
        assert.match(r.body.message, /3 items/);
        rig.advanceMedia(60);

        assert.deepEqual(cardIds(rig), [seen.id], 'the queued card never aired, the held finding never aired');
        assert.deepEqual(
          rig.messages.filter((m) => m.type === 'retract').map((m: any) => m.card_id),
          [seen.id],
        );
        assert.equal(rig.composer.isActive(queued.id), false);
      },
      { airDelayS: DELAY },
    );
  });

  test('pin is refused on a queued card with the time it airs, and works once it is up', async () => {
    await withRig(
      async (rig) => {
        const v = rig.bus.emit('verdict', verdictPayload());
        rig.advanceMedia(10);

        const refused = await rig.post('/api/pin', { id: v.id });
        assert.equal(refused.status, 409);
        assert.match(refused.body.message, /Not on screen yet — it airs in 35 s/);
        const newest = await rig.post('/api/pin-newest');
        assert.equal(newest.status, 409);
        assert.match(newest.body.message, /next card airs in 35 s/);
        assert.deepEqual(rig.composer.pinnedIds(), []);

        rig.advanceMedia(35);
        assert.equal((await rig.post('/api/pin', { id: v.id })).status, 200);
        assert.deepEqual(rig.composer.pinnedIds(), [v.id]);
      },
      { airDelayS: DELAY },
    );
  });

  test('P pins the newest card that is on screen, even when a newer one is queued', async () => {
    await withRig(
      async (rig) => {
        const onScreen = rig.bus.emit('verdict', verdictPayload({ claim: 'up now' }));
        rig.advanceMedia(45);
        rig.bus.emit('verdict', verdictPayload({ claim: 'still queued' }), 45);
        assert.equal((await rig.post('/api/pin-newest')).status, 200);
        assert.deepEqual(rig.composer.pinnedIds(), [onScreen.id]);
      },
      { airDelayS: DELAY },
    );
  });

  test('a queued verdict cannot be corrected: the audience has not seen it, so say so', async () => {
    await withRig(
      async (rig) => {
        const v = rig.bus.emit('verdict', verdictPayload());
        const r = await rig.post('/api/correct', {
          target_id: v.id,
          to_verdict: 'FALSE',
          explanation: 'wrong',
          sources: ['https://example.com/a'],
        });
        assert.equal(r.status, 409);
        assert.match(r.body.message, /has not seen that verdict yet.*Pull it instead/);
        assert.equal(rig.ofType('verdict.corrected').length, 0);
      },
      { airDelayS: DELAY },
    );
  });
});

// ── Health at a glance ───────────────────────────────────────────────────────

describe('health', () => {
  test('air timing: late cards are counted and a rise is flagged; with no delay it reports itself off', async () => {
    await withRig(
      async (rig) => {
        assert.equal((await rig.state()).health.air.late, 0);
        rig.clock.advanceTo(50);
        rig.bus.emit('verdict', verdictPayload(), 0); // moment was 45, cleared at 50: 5 s late

        let h = (await rig.state()).health.air;
        assert.deepEqual(
          [h.enabled, h.delay_s, h.late, h.max_late_s, h.on_time, h.waiting],
          [true, 45, 1, 5, 0, 0],
        );
        assert.equal(h.late_rose_s_ago, 0, 'it just went up');
        rig.advanceWall(30_000);
        h = (await rig.state()).health.air;
        assert.equal(h.late_rose_s_ago, 30);
      },
      { airDelayS: DELAY },
    );
    await withRig(async (rig) => {
      const h = (await rig.state()).health.air;
      assert.equal(h.enabled, false);
      assert.equal(h.late, 0);
    });
  });

  test('"speaker labels may be stale" shows until the feed reports it restored, and is kept apart from other sources', async () => {
    await withRig(async (rig) => {
      assert.equal((await rig.state()).health.speaker_labels_stale, null);

      rig.bus.emit('source.degraded', { component: 'asr.diarization', detail: 'speaker ids restart from 0', retry_count: 0 });
      let h = (await rig.state()).health;
      assert.equal(h.speaker_labels_stale.detail, 'speaker ids restart from 0');
      assert.deepEqual(h.sources, [], 'it is not listed twice');

      // The operator touching a binding is what makes main.ts emit this restore.
      rig.bus.emit('source.restored', { component: 'asr.diarization', downtime_s: 12 });
      h = (await rig.state()).health;
      assert.equal(h.speaker_labels_stale, null);
      assert.deepEqual(h.sources, []);
    });
  });

  test('"names are right" clears the stale-labels notice with a source.restored and NO speaker.reassigned', async () => {
    // Mirrors main.ts: the alert is open from the degraded event until something acknowledges it.
    let open = false;
    let rigRef: Rig | null = null;
    const confirm = (): boolean => {
      if (!open) return false;
      open = false;
      rigRef!.bus.emit('source.restored', { component: 'asr.diarization', downtime_s: 30 });
      return true;
    };
    await withRig(
      async (rig) => {
        rigRef = rig;
        // Nothing open: refused, nothing emitted.
        const none = await rig.post('/api/speaker/confirm');
        assert.equal(none.status, 409);
        assert.equal(rig.ofType('source.restored').length, 0);

        rig.say(0, 'I will cut taxes on every working family in the state');
        rig.bus.emit('source.degraded', { component: 'asr.diarization', detail: 'speaker ids restart from 0', retry_count: 0 });
        open = true;
        assert.ok((await rig.state()).health.speaker_labels_stale);
        const reassignedBefore = rig.ofType('speaker.reassigned').length;
        const boundBefore = rig.ofType('speaker.bound').length;

        const r = await rig.post('/api/speaker/confirm');
        assert.equal(r.status, 200);
        assert.match(r.body.message, /confirmed/i);
        assert.equal((await rig.state()).health.speaker_labels_stale, null, 'the alert is gone');
        assert.deepEqual(
          rig.ofType('source.restored').map((e) => e.payload.component),
          ['asr.diarization'],
        );
        // The point: a same-binding reassign would make the rhetoric track retract findings.
        assert.equal(rig.ofType('speaker.reassigned').length, reassignedBefore);
        assert.equal(rig.ofType('speaker.bound').length, boundBefore);
        assert.deepEqual(
          rig.binder.bindings().map((b) => [b.diarization_id, b.roster_id]),
          [[0, 'spk_A']],
          'bindings untouched',
        );

        // Asking again is refused, and does not emit a second restore.
        assert.equal((await rig.post('/api/speaker/confirm')).status, 409);
        assert.equal(rig.ofType('source.restored').length, 1);
      },
      { confirmSpeakerLabels: confirm },
    );
  });

  test('scene buttons: the page can put a slate up, see which is up, and the change is recorded and noted', async () => {
    await withRig(async (rig) => {
      assert.equal((await rig.state()).scene, 'live');

      const r = await rig.post('/api/scene', { scene: 'brb' });
      assert.equal(r.status, 200);
      assert.match(r.body.message, /Be-right-back/);
      assert.equal((await rig.state()).scene, 'brb');
      assert.deepEqual(rig.messages.filter((m) => m.type === 'scene'), [{ type: 'scene', scene: 'brb', previous: 'live' }]);
      assert.deepEqual(
        rig.ofType('producer.scene_changed').map((e) => e.payload),
        [{ scene: 'brb', previous: 'live', auto: false }],
      );

      assert.equal((await rig.post('/api/scene', { scene: 'brb' })).status, 409, 'already there');
      assert.equal((await rig.post('/api/scene', { scene: 'nonsense' })).status, 400);
      assert.equal((await rig.post('/api/scene', {})).status, 400);
      assert.equal((await rig.post('/api/scene', { scene: 'live' })).status, 200);
      assert.equal((await rig.state()).scene, 'live');
    });
  });

  test('"names are right" is refused when the process has nothing to confirm with', async () => {
    await withRig(async (rig) => {
      rig.bus.emit('source.degraded', { component: 'asr.diarization', detail: 'x', retry_count: 0 });
      const r = await rig.post('/api/speaker/confirm');
      assert.equal(r.status, 409);
      assert.ok((await rig.state()).health.speaker_labels_stale, 'still open');
    });
  });

  test('source degraded / restored: the page sees which component is down, then how long it was', async () => {
    await withRig(async (rig) => {
      rig.bus.emit('source.degraded', { component: 'asr', detail: 'socket closed', retry_count: 2 });
      let h = (await rig.state()).health;
      assert.deepEqual(
        h.sources.map((x: any) => [x.component, x.state, x.detail, x.retry_count, x.downtime_s]),
        [['asr', 'degraded', 'socket closed', 2, null]],
      );
      rig.bus.emit('source.restored', { component: 'asr', downtime_s: 8 });
      h = (await rig.state()).health;
      assert.deepEqual(
        h.sources.map((x: any) => [x.component, x.state, x.downtime_s]),
        [['asr', 'restored', 8]],
      );
    });
  });

  test('token budget: used against the cap, flagged when exhausted; absent when nothing meters', async () => {
    let used = 1_700_000;
    await withRig(
      async (rig) => {
        let t = (await rig.state()).health.tokens;
        assert.deepEqual([t.used, t.cap, t.calls, t.exceeded], [1_700_000, 2_000_000, 12, false]);
        assert.equal(t.fraction, 0.85);
        used = 2_000_000;
        t = (await rig.state()).health.tokens;
        assert.equal(t.exceeded, true);
      },
      { tokens: () => ({ used, cap: 2_000_000, calls: 12 }) },
    );
    await withRig(async (rig) => assert.equal((await rig.state()).health.tokens, null));
  });
});

// ── A claim-rate finding that rests on a verdict the operator pulled ─────────

describe('claim-rate findings that depend on a pulled verdict', () => {
  const gishAt = { ...gish, window_s: 60 };
  const spkB = (claim: string) => verdictPayload({ claim, speaker_roster_id: 'spk_B' });
  const warningOf = async (rig: Rig, id: string): Promise<string | null> => {
    const s = await rig.state();
    return [...s.held, ...s.queued, ...s.on_screen, ...s.recent].find((i: any) => i.id === id).warning;
  };

  test('pulling a counted verdict AFTER the finding was computed flags the finding; the count is how many', async () => {
    await withRig(async (rig) => {
      const a = rig.bus.emit('verdict', spkB('a'), 50);
      const b = rig.bus.emit('verdict', spkB('b'), 60);
      rig.bus.emit('verdict', spkB('c'), 70);
      const finding = rig.bus.emit('rhetoric.finding', gishAt, 100); // window (40, 100]
      assert.equal(await warningOf(rig, finding.id), null);

      await rig.post('/api/veto', { id: a.id });
      assert.match((await warningOf(rig, finding.id))!, /Counts 1 verdict you pulled/);
      await rig.post('/api/veto', { id: b.id });
      assert.match((await warningOf(rig, finding.id))!, /Counts 2 verdicts you pulled.*Pull this too/);
    });
  });

  test('not flagged: a pull before the finding existed, another speaker, outside the window, or stopped in the hold', async () => {
    await withRig(async (rig) => {
      const before = rig.bus.emit('verdict', spkB('before'), 70);
      await rig.post('/api/veto', { id: before.id }); // the meter had already forgotten it
      const other = rig.bus.emit('verdict', verdictPayload({ claim: 'other', speaker_roster_id: 'spk_A' }), 70);
      const outside = rig.bus.emit('verdict', spkB('outside'), 10);
      const heldFalse = rig.bus.emit('verdict', { ...spkB('held'), verdict: 'FALSE' }, 80); // in the hold: never aired
      const finding = rig.bus.emit('rhetoric.finding', gishAt, 100);

      await rig.post('/api/veto', { id: other.id });
      await rig.post('/api/veto', { id: outside.id });
      await rig.post('/api/veto', { id: heldFalse.id });
      assert.equal(await warningOf(rig, finding.id), null);
    });
  });

  test('only gish gallop is flagged — a span finding does not rest on verdicts', async () => {
    await withRig(async (rig) => {
      const a = rig.bus.emit('verdict', spkB('a'), 50);
      const straw = rig.bus.emit(
        'rhetoric.finding',
        {
          technique: 'straw_man',
          speaker_roster_id: 'spk_B',
          target_roster_id: 'spk_A',
          source_utterance_ids: [],
          summary: 'He says she wants it all gone.',
          quoted_span: { event_id: 'e1', text: 'q', media_ts: 90 },
          referent_span: { event_id: 'e0', text: 'r', media_ts: 80 },
          confidence: 0.95,
          confidence_label: 'HIGH',
          lens_votes: {},
        },
        100,
      );
      await rig.post('/api/veto', { id: a.id });
      assert.equal(await warningOf(rig, straw.id), null);
    });
  });
});

// ── Pinning ──────────────────────────────────────────────────────────────────

describe('pinning', () => {
  test('a pinned card outlives its normal expiry; unpin releases it', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      assert.equal((await rig.post('/api/pin', { id: v.id })).status, 200);
      assert.ok(rig.messages.some((m) => m.type === 'pin' && m.card_id === v.id));

      rig.scheduler.advance(CARD_MAX_LIFETIME_S * 1000 * 5);
      const s = await rig.state();
      assert.equal(s.on_screen.length, 1, 'still on screen long after it would have left');
      assert.equal(s.on_screen[0].pinned, true);

      assert.equal((await rig.post('/api/unpin', { id: v.id })).status, 200);
      rig.scheduler.advance(10_000);
      assert.equal((await rig.state()).on_screen.length, 0);
    });
  });

  test('pin newest toggles the newest on-screen card, and a veto still removes a pinned card', async () => {
    await withRig(async (rig) => {
      rig.bus.emit('verdict', verdictPayload({ claim: 'first' }));
      const second = rig.bus.emit('verdict', verdictPayload({ claim: 'second' }));

      await rig.post('/api/pin-newest');
      assert.deepEqual(rig.composer.pinnedIds(), [second.id]);
      await rig.post('/api/pin-newest');
      assert.deepEqual(rig.composer.pinnedIds(), [], 'second press releases');

      await rig.post('/api/pin-newest');
      await rig.post('/api/veto', { id: second.id });
      assert.deepEqual(rig.composer.pinnedIds(), []);
      assert.equal(rig.composer.isActive(second.id), false);
    });
  });

  test('cannot pin something that is only in the hold or already off screen', async () => {
    await withRig(async (rig) => {
      const held = rig.bus.emit('rhetoric.finding', gish);
      assert.equal((await rig.post('/api/pin', { id: held.id })).status, 409);
      assert.equal((await rig.post('/api/pin', { id: 'evt_nope' })).status, 409);
    });
  });

  test('undo takes a pin back — and only for fifteen seconds', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      await rig.post('/api/pin', { id: v.id });
      assert.match((await rig.state()).undo.label, /pinned/);

      assert.equal((await rig.post('/api/undo')).status, 200);
      assert.deepEqual(rig.composer.pinnedIds(), []);
      assert.equal((await rig.state()).undo, null, 'one step, consumed');
      assert.equal((await rig.post('/api/undo')).status, 409);

      await rig.post('/api/pin', { id: v.id });
      rig.advanceWall(15_001);
      assert.equal((await rig.state()).undo, null);
      assert.equal((await rig.post('/api/undo')).status, 409);
      assert.deepEqual(rig.composer.pinnedIds(), [v.id], 'too late: the pin stands');
    });
  });
});

// ── Kill / revive ────────────────────────────────────────────────────────────

describe('kill and revive', () => {
  test('kills and revives a track, and kill all / revive all do the whole set', async () => {
    await withRig(async (rig) => {
      await rig.post('/api/kill', { track: 'rhetoric' });
      assert.equal((await rig.state()).tracks.find((t: any) => t.track === 'rhetoric').state, 'killed');
      await rig.post('/api/revive', { track: 'rhetoric' });
      assert.equal((await rig.state()).tracks.find((t: any) => t.track === 'rhetoric').state, 'live');

      await rig.post('/api/kill-all');
      assert.deepEqual(
        (await rig.state()).tracks.map((t: any) => t.state),
        ['killed', 'killed', 'killed'],
      );
      const revivedBefore = rig.ofType('producer.track_revived').length;
      const revived = await rig.post('/api/revive-all');
      assert.equal(revived.status, 200);
      assert.deepEqual(
        (await rig.state()).tracks.map((t: any) => t.state),
        ['live', 'live', 'live'],
      );
      assert.equal(
        rig.ofType('producer.track_revived').length - revivedBefore,
        3,
        'revive all is one engine revive per track',
      );

      assert.equal((await rig.post('/api/kill', { track: 'nope' })).status, 400);
    });
  });

  test('undo of a kill revives what it took down — and not tracks that were already dead', async () => {
    await withRig(async (rig) => {
      await rig.post('/api/kill', { track: 'context' });
      await rig.post('/api/kill-all');
      assert.equal((await rig.post('/api/undo')).status, 200);
      assert.deepEqual(
        (await rig.state()).tracks.map((t: any) => `${t.track}:${t.state}`),
        ['verdict:live', 'rhetoric:live', 'context:killed'],
        'context was killed before kill-all, so undoing kill-all leaves it killed',
      );
    });
  });

  test('killing a track that is already killed does not offer a second undo', async () => {
    await withRig(async (rig) => {
      await rig.post('/api/kill', { track: 'verdict' });
      await rig.post('/api/kill', { track: 'verdict' }); // already dead: nothing new to undo
      assert.equal((await rig.post('/api/undo')).status, 200);
      assert.equal((await rig.state()).tracks[0].state, 'live');
      assert.equal((await rig.post('/api/undo')).status, 409, 'only the one step existed');
    });
  });

  test('kill clears on-screen items and items in the hold', async () => {
    await withRig(async (rig) => {
      rig.bus.emit('verdict', verdictPayload());
      rig.bus.emit('rhetoric.finding', gish);
      await rig.post('/api/kill-all');
      const s = await rig.state();
      assert.deepEqual([s.held, s.on_screen], [[], []]);
    });
  });
});

// ── Corrections ──────────────────────────────────────────────────────────────

describe('corrections', () => {
  const good = (id: string) => ({
    target_id: id,
    to_verdict: 'FALSE',
    explanation: '  The BLS table was for a different month. ',
    sources: ['https://www.bls.gov/news.release/empsit.nr0.htm'],
  });

  test('emits the existing verdict.corrected event as a producer correction, and the overlay renders a correction card', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      const r = await rig.post('/api/correct', good(v.id));
      assert.equal(r.status, 200, JSON.stringify(r.body));

      const [evt] = rig.ofType('verdict.corrected');
      assert.ok(evt);
      assert.equal(evt.payload.target_id, v.id);
      assert.equal(evt.payload.from_verdict, 'TRUE');
      assert.equal(evt.payload.to_verdict, 'FALSE');
      assert.equal(evt.payload.corrected_by, 'producer');
      assert.equal(evt.payload.operator_id, 'operator');
      assert.equal(evt.payload.explanation, 'The BLS table was for a different month.');
      assert.deepEqual(evt.payload.sources, [
        { url: 'https://www.bls.gov/news.release/empsit.nr0.htm', publisher: 'bls.gov' },
      ]);
      assert.equal(evt.payload.original_media_ts, v.media_ts);

      assert.ok(rig.messages.some((m) => m.type === 'card' && m.card.kind === 'correction'));
      const s = await rig.state();
      assert.equal(s.on_screen[0].corrected_to, 'FALSE');
      assert.equal(s.on_screen[0].verdict, 'FALSE');
    });
  });

  test('a second correction starts from the verdict as last corrected', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      await rig.post('/api/correct', good(v.id));
      const r = await rig.post('/api/correct', { ...good(v.id), to_verdict: 'MISLEADING' });
      assert.equal(r.status, 200);
      const [, second] = rig.ofType('verdict.corrected');
      assert.equal(second?.payload.from_verdict, 'FALSE');
      assert.equal(second?.payload.to_verdict, 'MISLEADING');
    });
  });

  test('requires a source, a real http(s) link, an explanation and a different displayable verdict', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      const bad = async (over: object, pattern: RegExp) => {
        const r = await rig.post('/api/correct', { ...good(v.id), ...over });
        assert.equal(r.status, 400, JSON.stringify(over));
        assert.match(r.body.message, pattern);
      };
      await bad({ sources: [] }, /at least one source/);
      await bad({ sources: ['   '] }, /at least one source/);
      await bad({ sources: ['not a url'] }, /valid URL/);
      await bad({ sources: ['javascript:alert(1)'] }, /http\(s\)/);
      await bad({ explanation: '   ' }, /explanation/);
      await bad({ explanation: 'x'.repeat(301) }, /300/);
      await bad({ to_verdict: 'TRUE' }, /already reads/);
      await bad({ to_verdict: 'UNVERIFIABLE' }, /must be one of/);
      await bad({ sources: ['https://a.example/1', 'https://a.example/2', 'https://a.example/3', 'https://a.example/4', 'https://a.example/5', 'https://a.example/6'] }, /At most/);
      assert.equal(rig.ofType('verdict.corrected').length, 0, 'nothing was emitted by any rejected attempt');
    });
  });

  test('refuses a source on the blocklist, naming the version in force', async () => {
    await withRig(
      async (rig) => {
        const v = rig.bus.emit('verdict', verdictPayload());
        const r = await rig.post('/api/correct', { ...good(v.id), sources: ['https://blocked.example/x'] });
        assert.equal(r.status, 400);
        assert.match(r.body.message, /blocked\.example is on the source blocklist \(vtest-1\)/);
        assert.equal(rig.ofType('verdict.corrected').length, 0);
      },
      { blocked: ['blocked.example'] },
    );
  });

  test('only an aired, unpulled verdict can be corrected', async () => {
    await withRig(async (rig) => {
      assert.equal((await rig.post('/api/correct', good('evt_nope'))).status, 404);

      const held = rig.bus.emit('verdict', verdictPayload({ verdict: 'FALSE' })); // FALSE + named speaker: held
      assert.equal((await rig.state()).held.length, 1);
      assert.equal((await rig.post('/api/correct', { ...good(held.id), to_verdict: 'TRUE' })).status, 409);

      const pulled = rig.bus.emit('verdict', verdictPayload({ claim: 'pulled' }));
      await rig.post('/api/veto', { id: pulled.id });
      assert.equal((await rig.post('/api/correct', good(pulled.id))).status, 404);

      const ctx = rig.bus.emit('context.bubble', {
        kind: 'topic_context',
        subject_roster_id: null,
        topic: 't',
        headline: 'h',
        detail: 'd',
        source: { url: 'https://example.org', publisher: 'example.org' },
        confidence: 0.9,
        relevance: 0.9,
      });
      assert.equal((await rig.post('/api/correct', good(ctx.id))).status, 404, 'not a verdict');
    });
  });

  test('an off-screen verdict can still be corrected', async () => {
    await withRig(async (rig) => {
      const v = rig.bus.emit('verdict', verdictPayload());
      rig.scheduler.advance(CARD_MAX_LIFETIME_S * 1000 + 1);
      assert.equal((await rig.post('/api/correct', good(v.id))).status, 200);
    });
  });
});

// ── Speakers ─────────────────────────────────────────────────────────────────

describe('speakers', () => {
  test('swap exchanges two voices in one action and emits exactly the existing speaker.reassigned pair', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'I am the first voice');
      rig.say(1, 'I am the second voice');

      const r = await rig.post('/api/speaker/swap', { a: 0, b: 1 });
      assert.equal(r.status, 200, JSON.stringify(r.body));

      // Exactly this: two events, the named voice first, the displaced one second.
      assert.deepEqual(
        rig.ofType('speaker.reassigned').map((e) => e.payload),
        [
          { diarization_id: 0, from_roster_id: 'spk_A', to_roster_id: 'spk_B' },
          { diarization_id: 1, from_roster_id: 'spk_B', to_roster_id: 'spk_A' },
        ],
      );
      assert.deepEqual(
        binderView(rig),
        [
          [0, 'spk_B', 'operator'],
          [1, 'spk_A', 'operator'],
        ],
      );
      const s = await rig.state();
      assert.deepEqual(
        s.speakers.voices.map((v: any) => [v.diarization_id, v.label]),
        [
          [0, 'Al-Noor'],
          [1, 'Cho'],
        ],
      );
    });
  });

  test('assigning a voice to a free entry moves it; assigning to an occupied entry swaps; null unbinds', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'one');
      rig.say(1, 'two');

      // Unbind voice 0 -> nobody. One event.
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 0, roster_id: null })).status, 200);
      assert.deepEqual(
        rig.ofType('speaker.reassigned').map((e) => e.payload),
        [{ diarization_id: 0, from_roster_id: 'spk_A', to_roster_id: null }],
      );

      // Voice 1 takes the entry voice 0 just freed. One event, no swap.
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 1, roster_id: 'spk_A' })).status, 200);
      assert.equal(rig.ofType('speaker.reassigned').length, 2);

      // Voice 0 (unbound) takes spk_A, which voice 1 holds: a swap, voice 1 displaced to nobody.
      const r = await rig.post('/api/speaker/reassign', { diarization_id: 0, roster_id: 'spk_A' });
      assert.equal(r.status, 200);
      assert.deepEqual(
        rig.ofType('speaker.reassigned')
          .slice(2)
          .map((e) => e.payload),
        [
          { diarization_id: 0, from_roster_id: null, to_roster_id: 'spk_A' },
          { diarization_id: 1, from_roster_id: 'spk_A', to_roster_id: null },
        ],
      );
    });
  });

  test('swap with an unbound voice still exchanges them (the bound one ends up unbound)', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'one');
      rig.say(1, 'two');
      rig.say(2, 'a third voice with no roster entry');
      const r = await rig.post('/api/speaker/swap', { a: 0, b: 2 });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(binderView(rig), [
        [0, null, 'operator'],
        [1, 'spk_B', 'auto'],
        [2, 'spk_A', 'operator'],
      ]);
    });
  });

  test('rejects nonsense with a reason instead of changing anything', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'one');
      rig.say(1, 'two');
      // Voice 0's name is order's guess, so assigning it to the same person confirms it; after
      // that the same request has nothing left to do.
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 0, roster_id: 'spk_A' })).status, 200);
      const before = rig.events.length;
      assert.equal((await rig.post('/api/speaker/swap', { a: 0, b: 0 })).status, 400);
      assert.equal((await rig.post('/api/speaker/swap', { a: 0, b: 9 })).status, 404);
      assert.equal((await rig.post('/api/speaker/swap', { a: 'x', b: 1 })).status, 400);
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 9, roster_id: 'spk_A' })).status, 404);
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 0, roster_id: 'spk_NOPE' })).status, 400);
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 0, roster_id: 'spk_A' })).status, 409);
      assert.equal(rig.events.length, before, 'no event was emitted by any of them');
    });
  });
});

// ── Speaker cues on the page ─────────────────────────────────────────────────

const CUE_ROSTER: RosterEntry[] = [
  { id: 'spk_MOD', name: 'Moderator', role: 'moderator', bound_diarization_id: null },
  { id: 'spk_KING', name: 'King', full_name: 'Rowan King', role: 'participant', bound_diarization_id: null },
  { id: 'spk_NOOR', name: 'Al-Noor', full_name: 'Tariq Al-Noor', role: 'participant', bound_diarization_id: null },
];

describe('speaker cues on the page', () => {
  test('each voice says how it was matched, and a name matched by order alone is flagged', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'Welcome to the debate', 0);
      rig.say(1, 'Thank you for having me', 5);
      const voices = (await rig.state()).speakers.voices;
      assert.deepEqual(
        voices.map((v: any) => [v.diarization_id, v.basis, v.unconfirmed]),
        [[0, 'order', true], [1, 'order', true]],
      );

      await rig.post('/api/speaker/reassign', { diarization_id: 1, roster_id: 'spk_NOOR' });
      const after = (await rig.state()).speakers.voices;
      assert.deepEqual(after.find((v: any) => v.diarization_id === 1).basis, 'operator');
      assert.equal(after.find((v: any) => v.diarization_id === 1).unconfirmed, false, 'a name you set is not a guess');
    }, { cueRoster: CUE_ROSTER.map((r) => ({ ...r })) });
  });

  test('confirming a guessed name: the same person is a confirmation, then there is nothing left to do', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'Welcome to the debate', 0);
      rig.say(1, 'Thank you for having me', 5);
      const v = (await rig.state()).speakers.voices.find((x: any) => x.diarization_id === 1);
      assert.equal(v.stretch_start, 5, 'the page can say where "this voice\'s stretch" begins');

      const res = await rig.post('/api/speaker/reassign', { diarization_id: 1, roster_id: 'spk_KING', scope: 'stretch' });
      assert.equal(res.status, 200);
      assert.match(res.body.message, /confirmed as King/);
      assert.deepEqual(rig.ofType('speaker.confirmed').map((e) => e.payload).at(-1), {
        diarization_id: 1, roster_id: 'spk_KING', basis: 'operator', from_media_ts: 5,
      });
      assert.equal(rig.ofType('speaker.reassigned').length, 0);
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 1, roster_id: 'spk_KING' })).status, 409);
    }, { cueRoster: CUE_ROSTER.map((r) => ({ ...r })) });
  });

  test('the producer chooses where an assignment starts; anything else is refused', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'Welcome to the debate', 0);
      rig.say(1, 'Thank you for having me', 5);
      rig.advanceMedia(30);
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 1, roster_id: 'spk_NOOR', scope: 'later' })).status, 400);
      assert.equal((await rig.post('/api/speaker/reassign', { diarization_id: 1, roster_id: 'spk_NOOR', scope: 'now' })).status, 200);
      const moved = rig.ofType('speaker.reassigned').at(-1)!.payload;
      assert.equal(moved.to_roster_id, 'spk_NOOR');
      assert.equal(moved.from_media_ts, rig.clock.now(), 'from now: only what it says next');
    }, { cueRoster: CUE_ROSTER.map((r) => ({ ...r })) });
  });

  test('a voice that says its own name is shown as such and is not flagged', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'Welcome to the debate', 0);
      rig.say(1, 'My name is Tariq Al Nour', 5);
      const v = (await rig.state()).speakers.voices.find((x: any) => x.diarization_id === 1);
      assert.equal(v.label, 'Al-Noor', 'order said King; the cue corrected it');
      assert.equal(v.basis, 'self_introduction');
      assert.equal(v.unconfirmed, false);
      assert.equal(v.suggestion, null);
    }, { cueRoster: CUE_ROSTER.map((r) => ({ ...r })) });
  });

  test('a moderator naming someone the order binding contradicts raises a suggestion; accepting it is an ordinary operator swap', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'Welcome to the debate', 0);
      rig.say(0, 'Doctor Al Nour you have the floor', 4);
      rig.say(1, 'Thank you for having me', 8);
      rig.say(2, 'And thank you from me', 12);

      const before = await rig.state();
      const v1 = before.speakers.voices.find((v: any) => v.diarization_id === 1);
      assert.equal(v1.label, 'King', 'nothing moved on a moderator address alone');
      assert.equal(v1.suggestion.roster_id, 'spk_NOOR');
      assert.equal(v1.suggestion.roster_name, 'Al-Noor');
      assert.match(v1.suggestion.evidence_text, /Doctor Al Nour/);
      assert.equal(rig.ofType('speaker.reassigned').length, 0);

      const r = await rig.post('/api/speaker/suggestion/accept', { id: v1.suggestion.id });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(
        rig.ofType('speaker.reassigned').map((e) => e.payload),
        [
          { diarization_id: 1, from_roster_id: 'spk_KING', to_roster_id: 'spk_NOOR' },
          { diarization_id: 2, from_roster_id: 'spk_NOOR', to_roster_id: 'spk_KING' },
        ],
        'the operator path: no basis on either event',
      );
      const after = (await rig.state()).speakers.voices;
      assert.equal(after.find((v: any) => v.diarization_id === 1).suggestion, null);
      assert.equal(after.find((v: any) => v.diarization_id === 1).basis, 'operator');
      assert.equal((await rig.post('/api/speaker/suggestion/accept', { id: v1.suggestion.id })).status, 404, 'spent');
    }, { cueRoster: CUE_ROSTER.map((r) => ({ ...r })) });
  });

  test('dismissing a suggestion changes nothing and it stays gone', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'Doctor Al Nour you have the floor', 0);
      rig.say(1, 'Thank you for having me', 4);
      const id = (await rig.state()).speakers.voices.find((v: any) => v.diarization_id === 1).suggestion.id;
      assert.equal((await rig.post('/api/speaker/suggestion/dismiss', { id })).status, 200);
      const v = (await rig.state()).speakers.voices.find((x: any) => x.diarization_id === 1);
      assert.equal(v.suggestion, null);
      assert.equal(v.label, 'King');
      assert.equal(rig.ofType('speaker.reassigned').length, 0);
      assert.equal((await rig.post('/api/speaker/suggestion/dismiss', { id })).status, 404);
      assert.equal((await rig.post('/api/speaker/suggestion/accept', {})).status, 400);
    }, { cueRoster: CUE_ROSTER.map((r) => ({ ...r })) });
  });

  test('without the cue engine there are no suggestions to accept', async () => {
    await withRig(async (rig) => {
      rig.say(0, 'one');
      assert.equal((await rig.post('/api/speaker/suggestion/accept', { id: 'sug_0_spk_A' })).status, 404);
      assert.equal((await rig.state()).speakers.voices[0].suggestion, null);
    });
  });
});

function binderView(rig: Rig): Array<[number, string | null, string]> {
  return rig.binder.bindings().map((b) => [b.diarization_id, b.roster_id, b.provenance]);
}

// ── Transport hygiene ────────────────────────────────────────────────────────

describe('transport', () => {
  test('refuses a request whose Host is not a loopback name (DNS rebinding)', async () => {
    await withRig(async (rig) => {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port: rig.server.port, path: '/api/state', headers: { host: 'evil.example' } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 403);
    });
  });

  test('refuses cross-origin and non-JSON POSTs, so a web page cannot fire "kill all" at localhost', async () => {
    await withRig(async (rig) => {
      const cross = await rig.post('/api/kill-all', {}, { origin: 'https://evil.example' });
      assert.equal(cross.status, 403);
      const sandboxed = await rig.post('/api/kill-all', {}, { origin: 'null' });
      assert.equal(sandboxed.status, 403);
      const form = await fetch(`${rig.base}/api/kill-all`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      });
      assert.equal(form.status, 415);
      assert.equal(rig.ofType('producer.killed_all').length, 0);

      const same = await rig.post('/api/kill-all', {}, { origin: rig.base });
      assert.equal(same.status, 200);
    });
  });

  test('malformed bodies are a 400, unknown routes a 404, and reset calls onRestart after replying', async () => {
    await withRig(async (rig) => {
      const res = await fetch(`${rig.base}/api/veto`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      });
      assert.equal(res.status, 400);
      assert.equal((await rig.post('/api/veto', {})).status, 400);
      assert.equal((await rig.post('/api/nope')).status, 404);
      assert.equal((await fetch(`${rig.base}/api/state`, { method: 'DELETE' })).status, 405);

      assert.equal(rig.restarts, 0);
      assert.equal((await rig.post('/api/reset')).status, 200);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(rig.restarts, 1);
    });
  });

  test('pushes state over SSE: an immediate snapshot, then one when something airs', async () => {
    await withRig(async (rig) => {
      const res = await fetch(`${rig.base}/api/events`);
      assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const readUntil = async (needle: string): Promise<void> => {
        const deadline = Date.now() + 3000;
        while (!buffer.includes(needle)) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; got ${buffer}`);
          const { value, done } = await Promise.race([
            reader.read(),
            new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), 500)),
          ]);
          if (value) buffer += decoder.decode(value, { stream: true });
          if (done && !value && !buffer.includes(needle)) continue;
        }
      };

      await readUntil('event: state');
      assert.match(buffer, /"on_screen":\[\]/);

      rig.bus.emit('verdict', verdictPayload({ claim: 'pushed over the stream' }));
      await readUntil('pushed over the stream');
      await reader.cancel();
    });
  });
});

// ── Non-negotiable 2: nothing live waits on this page ────────────────────────

describe('the Sources page and the live source block', () => {
  test('not offered when the server has no Sources page', async () => {
    await withRig(async (rig) => {
      const s = await rig.state();
      assert.equal(s.sources_page, false);
      assert.deepEqual(s.live_blocks, []);
      assert.equal((await fetch(`${rig.base}/sources/`)).status, 404);
      assert.equal((await rig.post('/api/sources/block', { domain: 'spin.test' })).status, 404);
    });
  });

  test('mounted: the page is served, the block applies at once, is recorded, and is listed', async () => {
    const lists = writeTestLists();
    let blocks: LiveBlocks | null = null;
    try {
      await withRig(
        async (rig) => {
          const html = await (await fetch(`${rig.base}/`)).text();
          assert.match(html, /Block a source now/);
          assert.match(await (await fetch(`${rig.base}/sources/`)).text(), /Change a list/);
          assert.equal((await rig.state()).sources_page, true);

          rig.advanceMedia(42);
          const r = await rig.post('/api/sources/block', { domain: 'https://www.spin.test/x', note: 'card 3' });
          assert.equal(r.status, 200, JSON.stringify(r.body));
          assert.equal(blocks!.matches('https://news.spin.test/a')?.domain, 'spin.test');
          const recorded = rig.ofType('producer.source_blocked');
          assert.equal(recorded.length, 1);
          assert.deepEqual(recorded[0]!.payload, { domain: 'spin.test', note: 'card 3', blocklist_version: '2.0.0' });
          assert.deepEqual(
            (await rig.state()).live_blocks.map((b: { domain: string; media_ts: number }) => [b.domain, b.media_ts]),
            [['spin.test', 42]],
          );

          const cross = await rig.post('/api/sources/block', { domain: 'other.test' }, { origin: 'http://evil.example' });
          assert.equal(cross.status, 403, 'same-origin rule covers the Sources API too');
          assert.equal((await rig.post('/api/sources/block', { domain: 'forum.test' })).status, 409, 'already on the file');
        },
        {
          sources: (bus) => {
            blocks = new LiveBlocks(loadSourceBlocklist(lists.files.blocklist), (p) => bus.emit('producer.source_blocked', p));
            const live = blocks;
            return {
              sources: createSourcesRoutes({
                files: lists.files,
                repoRoot: lists.root,
                recordsDir: null,
                inForce: { blocklist_version: '2.0.0', mode: 'blocklist', allowlist_version: null, allowlist_status: null },
                live: { session_id: bus.sessionId, title: () => 'test', record: null, blocks: live },
              }),
              liveBlocks: () => live.list(),
            };
          },
        },
      );
    } finally {
      lists.cleanup();
    }
  });
});

describe('the live path does not depend on the control page', () => {
  test('airing proceeds with the control server never constructed', () => {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_NOCTL', clock, onSubscriberError: () => {} });
    const holdTimer = createManualHoldTimer();
    const policy = createPolicyEngine(bus, { hold: { timer: holdTimer } });
    const scheduler = new FakeScheduler();
    const composer = createOverlayComposer(bus, policy, { scheduler });
    const messages: ServerMessage[] = [];
    composer.onMessage((m) => messages.push(m));

    // No createControlServer, no console, no state, no actions.
    const immediate = bus.emit('verdict', verdictPayload({ claim: 'airs at once' }));
    const held = bus.emit('rhetoric.finding', gish);
    assert.deepEqual(
      messages.filter((m) => m.type === 'card').map((m) => (m as { card: { id: string } }).card.id),
      [immediate.id],
    );

    holdTimer.fireAll(); // the hold expires on its own; nobody vetoed
    assert.deepEqual(
      messages.filter((m) => m.type === 'card').map((m) => (m as { card: { id: string } }).card.id),
      [immediate.id, held.id],
      'a held item airs when its timer ends, with no console in existence',
    );
    composer.dispose();
  });

  test('airing is unaffected while the page is connected, after it disconnects, and after the server closes', async () => {
    const rig = await makeRig();
    try {
      const stream = await fetch(`${rig.base}/api/events`);
      const reader = stream.body!.getReader();
      await reader.read();

      rig.bus.emit('verdict', verdictPayload({ claim: 'while connected' }));
      await reader.cancel(); // the page is closed mid-event
      rig.bus.emit('verdict', verdictPayload({ claim: 'after the page closed' }));
      await rig.server.close(); // and the server goes away entirely
      rig.bus.emit('verdict', verdictPayload({ claim: 'after the server closed' }));
      const held = rig.bus.emit('rhetoric.finding', gish);
      rig.holdTimer.fireAll();

      const claims = rig.messages
        .filter((m): m is Extract<ServerMessage, { type: 'card' }> => m.type === 'card')
        .map((m) => m.card.id);
      assert.equal(claims.length, 4);
      assert.ok(claims.includes(held.id));
      assert.equal(rig.policy.onScreen().length, 4);
    } finally {
      rig.composer.dispose();
    }
  });

  test('a throwing page-side listener cannot break the bus or the engine', async () => {
    await withRig(async (rig) => {
      rig.server.state.onChange(() => {
        throw new Error('page-side bug');
      });
      const v = rig.bus.emit('verdict', verdictPayload());
      assert.ok(rig.composer.isActive(v.id), 'the card aired regardless');
      assert.equal(rig.policy.onScreen().length, 1);
    });
  });

  test('nothing on the live path imports the control page, its state, its actions, or the console', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const forbidden = /(control-server|control-actions|control-state|single-session|\/console)(\.ts)?['"]/;
    // The only modules that may reach the page's machinery: the page's own files,
    // the console that it drives, the barrel that re-exports the console, and the
    // composition root that wires them.
    const allowed = new Set([
      'main.ts',
      'producer/control-server.ts',
      'producer/control-actions.ts',
      'producer/control-state.ts',
      'producer/single-session.ts',
      'producer/console.ts',
      'producer/index.ts',
    ]);

    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
        const rel = full.slice(root.length);
        if (allowed.has(rel)) continue;
        const imports = readFileSync(full, 'utf8')
          .split('\n')
          .filter((line) => /^\s*(import|export)\b.*\bfrom\b|^\s*}\s*from\b|import\(/.test(line));
        if (imports.some((line) => forbidden.test(line))) offenders.push(rel);
      }
    };
    walk(root);
    assert.deepEqual(offenders, [], `live-path modules importing the operator page: ${offenders.join(', ')} (${basename(root)})`);
  });
});
