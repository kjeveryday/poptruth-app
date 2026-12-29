// ── Session control API ───────────────────────────────────────────────────────
//
// The six operator operations from PRD 3.5, exposed as plain typed async
// functions on a factory-built object. Transport is deliberately not addressed
// here — no HTTP server. Another component wraps this later.
//
// Non-goals: no HTTP, no event log (session-record subscribes to the bus
// directly), no ASR implementation, no claim detection. This file also does NOT
// implement the confidence-gating / speaker-binding utterance pipeline (PRD
// 4.4–4.6, rules 14–29) — that is the transcription pipeline's job, a component
// outside session/*.ts. What this file does own from PRD 3.5/4.8: opening and
// tearing down the injected AudioSource/AsrProvider connections, forwarding
// their health events (source.degraded / source.restored / rule 33's
// source_lost), and the two roster/binder touchpoints the Control API exposes
// (updateRoster pre-event, reassignSpeaker live).

import type {
  AsrOpenOptions,
  AsrProvider,
  AudioSource,
  PrefillInput,
  RosterPrefiller,
  SpeakerBinder,
} from '../types.ts';
import type { RosterEntry, SourceType } from '../../core/envelope.ts';
import { BusRegistry, SessionBus } from '../../core/bus.ts';
import { ManualMediaClock, WallMediaClock, type MediaClock } from '../../core/clock.ts';
import { newId, rerunSessionId } from '../../core/ids.ts';
import type { SessionStore, SessionRow } from './store.ts';
import {
  beginSession,
  endSession,
  startLiveSession,
  startRerun,
  type OperatorAlertSink,
} from './lifecycle.ts';

// ── Stream keys ────────────────────────────────────────────────────────────
//
// Declared narrowly here rather than imported, per instructions: the real
// implementation (server/src/feed/ingest/stream-key.ts) is being built
// concurrently by another agent and may not exist yet. Whatever it exports must
// satisfy this shape: issue a single-use key at creation, invalidate it when the
// session ends or a second publisher is rejected (PRD 4.1 rules 3–4).

export interface StreamKeyIssuer {
  issue(sessionId: string): string;
  invalidate(sessionId: string): void;
}

// ── Control API surface ───────────────────────────────────────────────────────

export interface SessionSource {
  type: SourceType;
  /** File sources: path to the local/uploaded media file. */
  path?: string;
  /** Roster pre-fill input when the source is an event page. */
  url?: string;
  metaDescription?: string;
}

export interface CreateSessionInput {
  title: string;
  source: SessionSource;
  language: 'en';
  /** Operator-supplied roster. When omitted, the prefiller is consulted (4.7). */
  roster?: RosterEntry[];
}

export interface CreateSessionResult {
  id: string;
  /** null for file sources — only RTMP publishers authenticate with a key. */
  stream_key: string | null;
  roster: RosterEntry[];
}

export interface SessionControl {
  createSession(input: CreateSessionInput): Promise<CreateSessionResult>;
  startSession(id: string): Promise<void>;
  stopSession(id: string): Promise<void>;
  updateRoster(id: string, roster: RosterEntry[]): void;
  /**
   * `scope`: where the producer's assignment starts — `stretch` (the voice's current stretch)
   * or `now`. Absent: the span the voice's binding already covers.
   */
  reassignSpeaker(id: string, diarizationId: number, rosterId: string | null, scope?: 'stretch' | 'now'): void;
  rerunSession(id: string): Promise<{ session_id: string }>;
}

export interface SessionControlDeps {
  store: SessionStore;
  registry: BusRegistry;
  prefiller: RosterPrefiller;
  streamKeys: StreamKeyIssuer;
  /** A binder holds per-session state, so it is created fresh per session. */
  createBinder: (roster: RosterEntry[]) => SpeakerBinder;
  createAudioSource: (row: SessionRow) => AudioSource;
  createAsrProvider: () => AsrProvider;
  /**
   * Rule 13: flush any in-flight utterance before session.ended is emitted.
   * Modeled as an injected callback because this component does not own the
   * ASR — the default is a no-op, which is correct for a fixture ASR that
   * never buffers partial utterances.
   */
  flushInFlight?: (sessionId: string) => Promise<void>;
  alertSink?: OperatorAlertSink;
  /**
   * Called the moment a session's bus exists (live or re-run), *before*
   * session.created is emitted and before it is ever registered with
   * `registry`. This is the only way to observe session.created — the bus
   * isn't handed to BusRegistry until startSession/rerunSession, by design
   * (see beginSession's comment in lifecycle.ts), so anything that needs the
   * full seq-1 history (session-record, in particular) must subscribe here
   * rather than via `registry.live`. Tests use it the same way.
   */
  onBusOpened?: (bus: SessionBus) => void;
  /** Overridable for tests. Drives both bus timestamps and id minting. */
  now?: () => number;
}

// ── Runtime (non-persisted) session state ─────────────────────────────────────
//
// Bus, clock, and binder instances live only in process memory — they are
// recreated per createSessionControl() call so tests never leak state between
// cases. Recovering an in-flight session across a process restart is an
// explicit non-goal here (not required by the PRD or the acceptance list).

interface RuntimeSession {
  bus: SessionBus;
  clock: MediaClock;
  binder: SpeakerBinder;
  audio?: AudioSource;
  asr?: AsrProvider;
}

export function createSessionControl(deps: SessionControlDeps): SessionControl {
  const nowMs = deps.now ?? Date.now;
  const runtime = new Map<string, RuntimeSession>();

  // ── createSession ────────────────────────────────────────────────────────

  async function createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    const id = newId('session', nowMs());

    let roster: RosterEntry[];
    if (input.roster) {
      roster = input.roster;
    } else {
      const prefillInput: PrefillInput = { title: input.title };
      if (input.source.url !== undefined) prefillInput.url = input.source.url;
      if (input.source.metaDescription !== undefined) {
        prefillInput.metaDescription = input.source.metaDescription;
      }
      const result = await deps.prefiller.prefill(prefillInput);
      roster = result.roster;
    }

    const streamKey = input.source.type === 'rtmp' ? deps.streamKeys.issue(id) : null;

    // Rule 8 / clock.ts: live and real-time file playback both advance with
    // wall-clock elapsed time. Re-runs get a ManualMediaClock instead (startRerun).
    const clock = new WallMediaClock(nowMs);
    const bus = new SessionBus({ sessionId: id, clock, nowMs });
    deps.onBusOpened?.(bus);

    beginSession(deps.store, bus, {
      id,
      title: input.title,
      source_type: input.source.type,
      language: input.language,
      roster,
      nowMs,
    });

    const binder = deps.createBinder(roster);
    runtime.set(id, { bus, clock, binder });

    return { id, stream_key: streamKey, roster };
  }

  // ── startSession ─────────────────────────────────────────────────────────

  async function startSession(id: string): Promise<void> {
    const rt = runtime.get(id);
    if (!rt) throw new Error(`[control] session ${id} not found`);
    const row = deps.store.getSession(id);
    if (!row) throw new Error(`[control] session ${id} not found`);

    // Roster pre-fill was reviewable up to this point (rule 14); lock it in
    // with whatever the operator last saved via updateRoster.
    rt.binder.setRoster(deps.store.getRoster(id));

    startLiveSession({ store: deps.store, registry: deps.registry, bus: rt.bus, nowMs });

    const asr = deps.createAsrProvider();
    const audio = deps.createAudioSource(row);
    rt.asr = asr;
    rt.audio = audio;

    const openOpts: AsrOpenOptions = { language: row.language, sessionId: id, background: false };
    await asr.open(openOpts, {
      utterance: () => {
        // Confidence gating, speaker binding, and utterance/turn.changed
        // emission (PRD 4.4–4.6) belong to the transcription pipeline, which
        // is not part of this file's ownership. We still track count for
        // session.ended's `utterance_count` (rule 13's payload requirement).
        deps.store.incrementUtteranceCount(id);
      },
      interim: (i) => {
        rt.bus.publishInterim(i.text, i.diarization_id === null ? 'Unknown' : String(i.diarization_id));
      },
      degraded: (detail, retryCount) => {
        rt.bus.emit('source.degraded', { component: 'asr', detail, retry_count: retryCount });
      },
      restored: (downtimeS) => {
        rt.bus.emit('source.restored', { component: 'asr', downtime_s: downtimeS });
      },
      exhausted: (detail) => {
        void stopSession(id, 'source_lost', detail).catch(() => {
          // Already ending via another path (e.g. audio source exhausted too) — ignore.
        });
      },
      error: () => {
        // Non-fatal ASR errors are the pipeline's concern; the connection's
        // own degraded/exhausted callbacks drive lifecycle transitions.
      },
    });

    await audio.start({
      audio: (pcm16) => asr.write(pcm16),
      degraded: (detail, retryCount) => {
        rt.bus.emit('source.degraded', { component: 'audio_source', detail, retry_count: retryCount });
      },
      restored: (downtimeS) => {
        rt.bus.emit('source.restored', { component: 'audio_source', downtime_s: downtimeS });
      },
      ended: () => {
        // Edge case (§5): file source ends mid-utterance — the pipeline is
        // responsible for flushing the partial utterance (rule 13's `flush`
        // callback covers exactly this) before we emit session.ended.
        void stopSession(id, 'media_ended').catch(() => {});
      },
      exhausted: (detail) => {
        void stopSession(id, 'source_lost', detail).catch(() => {});
      },
      error: () => {},
    });
  }

  // ── stopSession ──────────────────────────────────────────────────────────

  async function stopSession(
    id: string,
    reason: 'operator_stop' | 'media_ended' | 'source_lost' = 'operator_stop',
    alertDetail?: string,
  ): Promise<void> {
    const rt = runtime.get(id);
    if (!rt) throw new Error(`[control] session ${id} not found`);

    const flush = deps.flushInFlight ?? (async () => {});
    const closeAsr = async () => {
      await rt.audio?.stop();
      await rt.asr?.close();
    };

    const endArgs: Parameters<typeof endSession>[0] = {
      store: deps.store,
      bus: rt.bus,
      reason,
      flush: () => flush(id),
      closeAsr,
      nowMs,
    };
    if (deps.alertSink !== undefined) endArgs.alertSink = deps.alertSink;
    if (alertDetail !== undefined) endArgs.alertDetail = alertDetail;

    await endSession(endArgs);

    if (rt.bus.isRerun) {
      deps.registry.closeRerun(id);
    } else {
      deps.registry.closeLive();
    }

    const row = deps.store.getSession(id);
    if (row?.source_type === 'rtmp') deps.streamKeys.invalidate(id);

    runtime.delete(id);
  }

  // ── updateRoster ─────────────────────────────────────────────────────────

  function updateRoster(id: string, roster: RosterEntry[]): void {
    const row = deps.store.getSession(id);
    if (!row) throw new Error(`[control] session ${id} not found`);
    // Rule: updateRoster is pre-event only — reject once running (or rerunning/ended).
    if (row.state !== 'created') {
      throw new Error(
        `[control] cannot update roster for session ${id}: session is "${row.state}", not "created"`,
      );
    }
    deps.store.setRoster(id, roster);
    runtime.get(id)?.binder.setRoster(roster);
  }

  // ── reassignSpeaker ──────────────────────────────────────────────────────

  function reassignSpeaker(id: string, diarizationId: number, rosterId: string | null, scope?: 'stretch' | 'now'): void {
    const rt = runtime.get(id);
    if (!rt) throw new Error(`[control] session ${id} not found`);
    // No cue engine here, so no stretches: `stretch` is the span the binding already covers.
    const now = rt.bus.clock.now();

    // Edge case (§5): reassigning to an already-bound entry swaps the two
    // bindings and emits two speaker.reassigned events — the binder's
    // `reassign()` contract already returns one entry per event to emit
    // (types.ts ReassignResult), in order.
    const result = rt.binder.reassign(diarizationId, rosterId, scope === 'now' ? () => now : undefined);
    for (const r of result.reassignments) {
      rt.bus.emit('speaker.reassigned', {
        diarization_id: r.diarization_id,
        from_roster_id: r.from_roster_id,
        to_roster_id: r.to_roster_id,
        ...(r.from_media_ts === undefined ? {} : { from_media_ts: r.from_media_ts }),
      });
    }
    // Rewriting past utterances in the session record (rule 17) is the
    // session-record component's job; `result.affected_event_ids` is exactly
    // what it needs and is available to it via the emitted event + its own
    // subscription to speaker.reassigned, so nothing further happens here.
  }

  // ── rerunSession ─────────────────────────────────────────────────────────

  async function rerunSession(id: string): Promise<{ session_id: string }> {
    const original = deps.store.getSession(id);
    if (!original) throw new Error(`[control] session ${id} not found`);

    // §5 edge case: a re-run requested for a session whose audio has expired
    // is rejected outright — never partially re-run.
    const nowIso = new Date(nowMs()).toISOString();
    if (!original.audio_path || !original.audio_expires_at || original.audio_expires_at <= nowIso) {
      throw new Error(`[control] cannot re-run session ${id}: retained audio has expired or is absent`);
    }

    const attempt = deps.store.countChildren(id) + 1;
    const newSessionId = rerunSessionId(id, attempt);
    const roster = deps.store.getRoster(id);
    const clock = new ManualMediaClock();
    const bus = new SessionBus({ sessionId: newSessionId, clock, nowMs });
    deps.onBusOpened?.(bus);

    startRerun({
      store: deps.store,
      registry: deps.registry,
      bus,
      title: original.title,
      source_type: original.source_type,
      language: original.language,
      roster,
      parent_session_id: id,
      audio_path: original.audio_path,
      audio_expires_at: original.audio_expires_at,
      nowMs,
    });

    const binder = deps.createBinder(roster);
    runtime.set(newSessionId, { bus, clock, binder });

    // Driving the actual background replay (reading the retained audio,
    // pumping it through a background-priority AsrProvider, and eventually
    // calling stopSession(newSessionId, 'media_ended')) belongs to whichever
    // component owns audio replay — out of scope here, same as the live
    // utterance pipeline. What matters for this component's contract is that
    // the re-run's bus and session id already exist, are registered as a
    // re-run (never live), and the original session is untouched.

    return { session_id: newSessionId };
  }

  return {
    createSession,
    startSession,
    stopSession,
    updateRoster,
    reassignSpeaker,
    rerunSession,
  };
}
