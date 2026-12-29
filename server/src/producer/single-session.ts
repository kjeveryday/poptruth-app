// ── SessionControl for a one-session process ──────────────────────────────────
//
// producer/console.ts takes a `SessionControl` (feed/session/control.ts) and forwards
// session operations to it verbatim. That interface is built around a store + registry
// that can create, start, stop and re-run many sessions. `main.ts` is a composition
// root for exactly ONE session whose lifecycle it already owns, so none of those
// exist there — and inventing a store just to satisfy a type the operator page never
// calls would be the wrong direction.
//
// This adapter supplies the one operation that is real in that setting — live speaker
// reassignment, which the page uses — and refuses the rest loudly rather than
// pretending. Starting, stopping and re-running a session are process concerns here
// (`--stop-after`, SIGINT, the Reset button's exit code), not console calls.

import type { SessionControl } from '../feed/session/control.ts';

export interface SingleSessionControlOptions {
  sessionId: string;
  /** Must emit `speaker.reassigned` for each change — `TranscriptionPipeline.reassignSpeaker`. */
  reassignSpeaker: (diarizationId: number, rosterId: string | null, scope?: 'stretch' | 'now') => void;
}

export function createSingleSessionControl(opts: SingleSessionControlOptions): SessionControl {
  const unsupported = (op: string): never => {
    throw new Error(`[single-session] ${op} is not available: this process owns exactly one session`);
  };

  return {
    createSession: () => Promise.resolve(unsupported('createSession')),
    startSession: () => Promise.resolve(unsupported('startSession')),
    stopSession: () => Promise.resolve(unsupported('stopSession')),
    rerunSession: () => Promise.resolve(unsupported('rerunSession')),
    updateRoster: () => unsupported('updateRoster'),
    reassignSpeaker(id, diarizationId, rosterId, scope) {
      if (id !== opts.sessionId) {
        throw new Error(`[single-session] unknown session ${id} (this process runs ${opts.sessionId})`);
      }
      opts.reassignSpeaker(diarizationId, rosterId, scope);
    },
  };
}
