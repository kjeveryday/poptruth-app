// ── Session component — public surface ────────────────────────────────────────
//
// Owns session metadata (id, title, source type, language, state, roster, stream
// key ref, timestamps, audio retention bookkeeping) per prds/live-event-feed.md
// §3.5/3.6/4.3/4.9. Does NOT own the durable event log (session-record, built
// separately) and does NOT implement HTTP, ASR, or claim detection — see the
// header comments in store.ts, lifecycle.ts, and control.ts for the full list.

export {
  SessionStore,
  AUDIO_RETENTION_DAYS,
  AUDIO_RETENTION_MS,
  type SessionState,
  type SessionRow,
} from './store.ts';

export {
  beginSession,
  startLiveSession,
  startRerun,
  endSession,
  sweepExpiredAudio,
  consoleAlertSink,
  consoleAudioDeletionLog,
  type LiveBusOpener,
  type RerunBusOpener,
  type OperatorAlert,
  type OperatorAlertSink,
  type AudioDeletionLog,
  type AudioDeletionLogEntry,
  type BeginSessionParams,
  type StartLiveSessionDeps,
  type StartRerunDeps,
  type EndSessionDeps,
} from './lifecycle.ts';

export {
  createSessionControl,
  type SessionControl,
  type SessionControlDeps,
  type SessionSource,
  type CreateSessionInput,
  type CreateSessionResult,
  type StreamKeyIssuer,
} from './control.ts';
