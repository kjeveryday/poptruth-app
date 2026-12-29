// ── Session lifecycle ─────────────────────────────────────────────────────────
//
// The session state machine (PRD 4.3): `created` → `running` → `ended`, plus
// `rerunning` for background re-runs. This file owns the transition rules only —
// wiring real ASR/audio-source/roster-prefill dependencies is control.ts's job.
//
// Non-goals: no HTTP, no event log (session-record owns that), no ASR, no claim
// detection, no confidence gating or speaker binding (PRD 4.4–4.6 — that belongs
// to the transcription pipeline, a component outside this file's ownership;
// this file only touches the roster/binder at the two points the Control API
// exposes: pre-event roster replacement and live reassignment).

import type { Envelope, SessionEndReason, SourceType, RosterEntry } from '../../core/envelope.ts';
import { BusRegistry, type SessionBus } from '../../core/bus.ts';
import type { SessionRow, SessionStore } from './store.ts';

// ── Structural enforcement of rule 12 ───────────────────────────────────────
//
// "A re-run emits onto a session-scoped bus, never the live bus. This is
// structural, not a policy toggle." BusRegistry already refuses to open a
// re-run bus as live and vice versa (core/bus.ts). We go one step further here:
// the functions below that drive a re-run are typed against `RerunBusOpener`,
// a narrow Pick<BusRegistry, ...> that does not include `openLive`, `closeLive`,
// or `live`. Even if a caller hands `startRerun` the full BusRegistry, the
// function body has no way to reach the live bus — not because it chooses not
// to, but because the type it was given doesn't have that method on it. The
// live-session functions get the mirror-image narrowing.

export type LiveBusOpener = Pick<BusRegistry, 'openLive' | 'closeLive' | 'live'>;
export type RerunBusOpener = Pick<BusRegistry, 'openRerun' | 'closeRerun' | 'rerun' | 'rerunCount'>;

// ── Operator alerts ──────────────────────────────────────────────────────────
//
// CLAUDE.md known-defect note: the extension calls `sendAlert()` in the
// PIPELINE_ERROR handler but never defines it, so that path throws a
// ReferenceError. We do not port that — the alert sink is a real injected
// interface with a default implementation, so "source lost" always has
// somewhere to go even if nobody wires a real one.

export interface OperatorAlert {
  kind: 'source_lost';
  session_id: string;
  detail: string;
  at: string;
}

export interface OperatorAlertSink {
  alert(a: OperatorAlert): void;
}

export const consoleAlertSink: OperatorAlertSink = {
  alert(a) {
    console.error(`[operator-alert] ${a.kind} session=${a.session_id}: ${a.detail}`);
  },
};

// ── Create (rule 9) ───────────────────────────────────────────────────────────
//
// Creation and starting are separate operations. This function only inserts the
// row (state `created`) and the pre-filled roster, then emits `session.created`
// on a bus the caller has already constructed but not yet registered anywhere —
// registration into BusRegistry.live happens only at startLiveSession, so
// creating any number of not-yet-started sessions never contends for the single
// live slot.

export interface BeginSessionParams {
  id: string;
  title: string;
  source_type: SourceType;
  language: 'en';
  roster: RosterEntry[];
  parent_session_id?: string | null;
  audio_path?: string | null;
  audio_expires_at?: string | null;
  nowMs?: () => number;
}

export function beginSession(
  store: SessionStore,
  bus: SessionBus,
  params: BeginSessionParams,
): Envelope<'session.created'> {
  const nowMs = (params.nowMs ?? Date.now)();
  const row: SessionRow = {
    id: params.id,
    title: params.title,
    source_type: params.source_type,
    language: params.language,
    state: 'created',
    created_at: new Date(nowMs).toISOString(),
    started_at: null,
    ended_at: null,
    end_reason: null,
    utterance_count: 0,
    audio_path: params.audio_path ?? null,
    audio_expires_at: params.audio_expires_at ?? null,
    parent_session_id: params.parent_session_id ?? null,
  };
  store.insertSession(row);
  store.setRoster(params.id, params.roster);
  return bus.emit('session.created', {
    title: params.title,
    source_type: params.source_type,
    language: params.language,
    roster: params.roster,
  });
}

// ── Start live (rules 10, 12) ─────────────────────────────────────────────────

export interface StartLiveSessionDeps {
  store: SessionStore;
  registry: LiveBusOpener;
  /** Already constructed at beginSession; not yet registered as live. */
  bus: SessionBus;
  nowMs?: () => number;
}

export function startLiveSession(deps: StartLiveSessionDeps): Envelope<'session.started'> {
  const row = deps.store.getSession(deps.bus.sessionId);
  if (!row) {
    throw new Error(`[lifecycle] cannot start unknown session ${deps.bus.sessionId}`);
  }
  if (row.state !== 'created') {
    throw new Error(
      `[lifecycle] session ${deps.bus.sessionId} cannot start from state "${row.state}"`,
    );
  }

  // Rule 10 / §6 constraint / acceptance 12: exactly one session may be running.
  // Named explicitly in the error so the operator knows what to stop first.
  const running = deps.store.getRunningSession();
  if (running && running.id !== row.id) {
    throw new Error(
      `[lifecycle] cannot start "${row.title}" (${row.id}): ` +
        `session "${running.title}" (${running.id}) is already running`,
    );
  }

  // Throws if this bus is a re-run bus, or if another live bus is already open —
  // the second case can't happen given the running-session check above, but
  // BusRegistry enforces it independently anyway (defense in depth).
  deps.registry.openLive(deps.bus);

  deps.bus.clock.start();
  const startedAtIso = new Date((deps.nowMs ?? Date.now)()).toISOString();
  deps.store.updateSession(row.id, { state: 'running', started_at: startedAtIso });

  return deps.bus.emit('session.started', {
    started_at: startedAtIso,
    source_type: row.source_type,
  });
}

// ── Start re-run (rules 11, 12) ───────────────────────────────────────────────
//
// Re-runs are exempt from the single-running-session rule and never touch the
// live bus — see the `RerunBusOpener` note above. A re-run gets its own row
// (state `rerunning`), its own roster copy, and its own session.created /
// session.started pair for symmetry with the live path — downstream consumers
// (recap, listSessions) can treat every session_id, live or re-run, uniformly.

export interface StartRerunDeps {
  store: SessionStore;
  registry: RerunBusOpener;
  /** Already constructed with the derived re-run session id; bus.isRerun is true. */
  bus: SessionBus;
  title: string;
  source_type: SourceType;
  language: 'en';
  roster: RosterEntry[];
  parent_session_id: string;
  audio_path: string | null;
  audio_expires_at: string | null;
  nowMs?: () => number;
}

export function startRerun(deps: StartRerunDeps): {
  created: Envelope<'session.created'>;
  started: Envelope<'session.started'>;
} {
  if (!deps.bus.isRerun) {
    throw new Error(`[lifecycle] ${deps.bus.sessionId} is not a re-run session id`);
  }

  const nowMs = (deps.nowMs ?? Date.now)();
  const row: SessionRow = {
    id: deps.bus.sessionId,
    title: deps.title,
    source_type: deps.source_type,
    language: deps.language,
    state: 'rerunning',
    created_at: new Date(nowMs).toISOString(),
    started_at: null,
    ended_at: null,
    end_reason: null,
    utterance_count: 0,
    audio_path: deps.audio_path,
    audio_expires_at: deps.audio_expires_at,
    parent_session_id: deps.parent_session_id,
  };
  deps.store.insertSession(row);
  deps.store.setRoster(row.id, deps.roster);

  // Structural: `deps.registry` is typed RerunBusOpener, which has no openLive.
  deps.registry.openRerun(deps.bus);

  const created = deps.bus.emit('session.created', {
    title: deps.title,
    source_type: deps.source_type,
    language: deps.language,
    roster: deps.roster,
  });

  deps.bus.clock.start();
  const startedAtIso = new Date((deps.nowMs ?? Date.now)()).toISOString();
  deps.store.updateSession(row.id, { started_at: startedAtIso });
  const started = deps.bus.emit('session.started', {
    started_at: startedAtIso,
    source_type: deps.source_type,
  });

  return { created, started };
}

// ── Stop / end (rule 13, rule 33) ─────────────────────────────────────────────
//
// Works identically for a live bus or a re-run bus — it only needs `store` and
// `bus`, not the registry, so the same function serves stopSession and a
// re-run's natural completion.

export interface EndSessionDeps {
  store: SessionStore;
  bus: SessionBus;
  reason: SessionEndReason;
  /** Rule 13: flush any in-flight utterance before anything else. */
  flush: () => Promise<void>;
  /** Rule 13: close the ASR connection only after session.ended has been emitted. */
  closeAsr: () => Promise<void>;
  alertSink?: OperatorAlertSink;
  /** Detail for the operator alert when reason is "source_lost". */
  alertDetail?: string;
  nowMs?: () => number;
}

export async function endSession(deps: EndSessionDeps): Promise<Envelope<'session.ended'>> {
  const row = deps.store.getSession(deps.bus.sessionId);
  if (!row) {
    throw new Error(`[lifecycle] cannot end unknown session ${deps.bus.sessionId}`);
  }
  if (row.state === 'ended') {
    throw new Error(`[lifecycle] session ${deps.bus.sessionId} has already ended`);
  }

  // Order matters and is the whole point of rule 13: flush, then the event that
  // tells everyone the session is over, then — only then — tear down the ASR
  // connection. Emitting first means a downstream consumer can rely on
  // session.ended meaning "no more utterances are coming," full stop.
  await deps.flush();

  const nowMs = (deps.nowMs ?? Date.now)();
  const endedAtIso = new Date(nowMs).toISOString();
  const startedMs = row.started_at ? Date.parse(row.started_at) : nowMs;
  const duration_s = Math.max(0, (nowMs - startedMs) / 1000);

  const event = deps.bus.emit('session.ended', {
    reason: deps.reason,
    duration_s,
    utterance_count: row.utterance_count,
  });
  deps.store.updateSession(row.id, {
    state: 'ended',
    ended_at: endedAtIso,
    end_reason: deps.reason,
  });

  await deps.closeAsr();

  // Rule 33: after the retry ceiling, session.ended fires with "source_lost"
  // AND a distinct operator alert — the event alone is easy to miss live.
  if (deps.reason === 'source_lost') {
    (deps.alertSink ?? consoleAlertSink).alert({
      kind: 'source_lost',
      session_id: row.id,
      detail: deps.alertDetail ?? 'retry ceiling reached',
      at: endedAtIso,
    });
  }

  return event;
}

// ── Retention sweep (rules 34–36) ─────────────────────────────────────────────

export interface AudioDeletionLogEntry {
  session_id: string;
  audio_path: string;
  deleted_at: string;
  reason: string;
}

export interface AudioDeletionLog {
  logDeletion(entry: AudioDeletionLogEntry): void;
}

export const consoleAudioDeletionLog: AudioDeletionLog = {
  logDeletion(e) {
    console.log(
      `[retention] deleted audio session=${e.session_id} path=${e.audio_path} ` +
        `at=${e.deleted_at} reason=${e.reason}`,
    );
  },
};

/**
 * Deletes audio past its retention window (rule 34), logs every deletion
 * (rule 36), and never touches the session row (rule 35 — see the comment on
 * SessionStore.clearAudio). Caller-driven; this file builds no scheduler.
 */
export function sweepExpiredAudio(
  store: SessionStore,
  now: Date,
  log: AudioDeletionLog = consoleAudioDeletionLog,
): string[] {
  const nowIso = now.toISOString();
  const expired = store.listExpiredAudio(nowIso);
  const deletedSessionIds: string[] = [];

  for (const row of expired) {
    // listExpiredAudio only returns rows with audio_path IS NOT NULL.
    log.logDeletion({
      session_id: row.id,
      audio_path: row.audio_path as string,
      deleted_at: nowIso,
      reason: `audio retention window (${row.audio_expires_at}) elapsed`,
    });
    store.clearAudio(row.id);
    deletedSessionIds.push(row.id);
  }

  return deletedSessionIds;
}
