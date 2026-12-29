// ── Fixture ASR provider ─────────────────────────────────────────────────────
//
// Deterministic replay of a captured transcript, no network, no API key. This
// is the workhorse other agents build against: session-record and every
// analysis-track test that needs an `utterance` stream drives it from here
// instead of a real Deepgram connection. It is also what a re-run (PRD 4.3
// rules 11–12) plays back at background priority — re-running a retained
// session is not "call Deepgram again" (real ASR is not guaranteed
// byte-identical across calls), it's "replay what was already transcribed",
// which is exactly what this class does.
//
// Non-goal: `write()` is a no-op. Fixture replay is driven entirely by the
// loaded file, not by PCM written to the provider — there is no ASR to feed.

import { readFile } from 'node:fs/promises';
import type { AsrEvents, AsrOpenOptions, AsrProvider, AsrUtterance, AsrWord } from '../types.ts';
import type { MediaTs } from '../../core/envelope.ts';
import { meanConfidence, realScheduler, type Scheduler, wordsSpan } from './provider-base.ts';

// ── Fixture file shape ───────────────────────────────────────────────────────

/**
 * One utterance as a fixture author writes it. `media_ts_start`/`media_ts_end`/
 * `confidence`/`diarization_id` are optional — when omitted, derived from
 * `words` (earliest start, latest end, mean confidence, first word's speaker).
 */
export interface FixtureUtterance {
  text: string;
  words: AsrWord[];
  diarization_id?: number;
  media_ts_start?: MediaTs;
  media_ts_end?: MediaTs;
  confidence?: number;
}

/** A scripted disconnect, for exercising PRD 4.8 without a real network. */
export interface FixtureDegrade {
  media_ts: MediaTs;
  downtime_s: number;
}

export interface AsrFixture {
  utterances: FixtureUtterance[];
  degrade_at?: FixtureDegrade[];
}

function resolveUtterance(u: FixtureUtterance): AsrUtterance {
  const derivedSpan = u.words.length > 0 ? wordsSpan(u.words) : { start: 0, end: 0 };
  return {
    text: u.text,
    words: u.words,
    media_ts_start: u.media_ts_start ?? derivedSpan.start,
    media_ts_end: u.media_ts_end ?? derivedSpan.end,
    confidence: u.confidence ?? meanConfidence(u.words),
    diarization_id: u.diarization_id ?? u.words[0]?.diarization_id ?? 0,
  };
}

// ── Provider ─────────────────────────────────────────────────────────────────

export interface FixtureAsrProviderOptions {
  /** Path to a fixture JSON file matching AsrFixture. */
  fixturePath: string;
  /** Emit word-prefix interim results before each final. Off by default. */
  synthesizeInterim?: boolean;
  /** Injectable so tests run instantly. Defaults to real timers. */
  scheduler?: Scheduler;
}

export class FixtureAsrProvider implements AsrProvider {
  readonly name = 'fixture';

  readonly #fixturePath: string;
  readonly #synthesizeInterim: boolean;
  readonly #scheduler: Scheduler;

  #events: AsrEvents | null = null;
  #handles: unknown[] = [];
  #closed = false;

  constructor(opts: FixtureAsrProviderOptions) {
    this.#fixturePath = opts.fixturePath;
    this.#synthesizeInterim = opts.synthesizeInterim ?? false;
    this.#scheduler = opts.scheduler ?? realScheduler;
  }

  async open(opts: AsrOpenOptions, events: AsrEvents): Promise<void> {
    this.#events = events;
    this.#closed = false;
    this.#handles = [];

    const fixture = await this.#load();
    const utterances = fixture.utterances.map(resolveUtterance);

    // PRD 4.3 rule 11: a re-run processes faster than real time, at background
    // priority. Collapsing every delay to 0 satisfies that without inventing a
    // second, unrelated notion of "speed" — relative order still holds, since
    // same-delay timers run in registration order (both in ManualScheduler and
    // in Node's real one).
    for (const u of utterances) {
      if (this.#synthesizeInterim) this.#scheduleInterims(u, opts.background);
      this.#scheduleAt(u.media_ts_start, opts.background, () => this.#events?.utterance(u));
    }

    for (const d of fixture.degrade_at ?? []) {
      this.#scheduleAt(d.media_ts, opts.background, () => {
        this.#events?.degraded('fixture-scripted degradation', 1);
        // Relative to *now* (this callback firing at d.media_ts), not another
        // absolute media_ts — #scheduleAt's delay is always relative to when
        // it's called, and this call happens after time has already advanced
        // to d.media_ts. Using `d.media_ts + d.downtime_s` here would double
        // count that offset.
        this.#scheduleAt(d.downtime_s, opts.background, () => {
          this.#events?.restored(d.downtime_s);
        });
      });
    }
  }

  /** Fixture replay is driven by the loaded file, not by incoming audio. */
  write(_pcm16: Buffer): void {}

  async close(): Promise<void> {
    this.#closed = true;
    for (const handle of this.#handles) this.#scheduler.clearTimeout(handle);
    this.#handles = [];
  }

  async #load(): Promise<AsrFixture> {
    const raw = await readFile(this.#fixturePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`fixture ${this.#fixturePath} is not valid JSON: ${(err as Error).message}`);
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !Array.isArray((parsed as { utterances?: unknown }).utterances)
    ) {
      throw new Error(`fixture ${this.#fixturePath} has no "utterances" array`);
    }
    return parsed as AsrFixture;
  }

  #delayMsFor(delaySeconds: MediaTs, background: boolean): number {
    return background ? 0 : Math.max(0, delaySeconds * 1000);
  }

  /**
   * Runs `fn` after `delaySeconds` relative to *now* — not an absolute
   * media_ts. For every top-level call in `open()` those coincide, since
   * open() runs at media start (t=0). A callback scheduled from inside an
   * already-fired callback must pass an actual relative offset (see the
   * degrade_at handling above).
   */
  #scheduleAt(delaySeconds: MediaTs, background: boolean, fn: () => void): void {
    const handle = this.#scheduler.setTimeout(() => {
      if (this.#closed) return;
      fn();
    }, this.#delayMsFor(delaySeconds, background));
    this.#handles.push(handle);
  }

  /** A handful of growing word-prefixes, spread across the utterance's own span. */
  #scheduleInterims(u: AsrUtterance, background: boolean): void {
    const words = u.text.split(/\s+/).filter(Boolean);
    if (words.length < 2) return; // nothing meaningful to preview
    const steps = Math.min(3, words.length - 1);
    const span = u.media_ts_end - u.media_ts_start;

    for (let i = 1; i <= steps; i++) {
      const fraction = i / (steps + 1);
      const prefixCount = Math.max(1, Math.round((words.length * i) / (steps + 1)));
      const text = words.slice(0, prefixCount).join(' ');
      const mediaTs = u.media_ts_start + span * fraction;
      this.#scheduleAt(mediaTs, background, () => {
        this.#events?.interim({ text, diarization_id: u.diarization_id });
      });
    }
  }
}
