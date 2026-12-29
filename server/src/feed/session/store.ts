// ── Session store ─────────────────────────────────────────────────────────────
//
// SQLite persistence for session metadata and the speaker roster (PRD 3.6, 4.9).
//
// Non-goals of this file:
//   - No events table. The durable event log belongs to the session-record
//     component (prds/session-record.md), built separately. This store only ever
//     holds session rows and roster rows.
//   - No migration framework. A single `schema_meta.version` row plus an
//     if-ladder is enough for the number of migrations this project will ever see.
//   - No session-row deletion, ever (PRD 4.9 rule 35: transcripts and the session
//     record persist indefinitely). Only `clearAudio` exists, and it never touches
//     the row itself — that omission is deliberate, not an oversight.

import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { RosterEntry, SessionEndReason, SourceType } from '../../core/envelope.ts';

// ── Schema ────────────────────────────────────────────────────────────────────

export type SessionState = 'created' | 'running' | 'ended' | 'rerunning';

export interface SessionRow {
  id: string;
  title: string;
  source_type: SourceType;
  language: 'en';
  state: SessionState;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  end_reason: SessionEndReason | null;
  utterance_count: number;
  audio_path: string | null;
  audio_expires_at: string | null;
  /** Set only on a re-run session row; null for an original session. */
  parent_session_id: string | null;
}

interface RosterRow {
  session_id: string;
  ordinal: number;
  id: string;
  name: string;
  full_name: string | null;
  role: string;
  bound_diarization_id: number | null;
}

/**
 * Rule 34 (PRD 4.9): session audio is retained 90 days, then deleted automatically.
 * The window is sized for the research side — a full term of events stays
 * re-runnable, so eval sets can be rebuilt against a wide corpus rather than only
 * recent events. Transcripts and the session record are NOT subject to this window
 * (rule 35) — they persist indefinitely, which is why there is no analogous
 * "transcript retention" constant anywhere in this file.
 */
export const AUDIO_RETENTION_DAYS = 90;
export const AUDIO_RETENTION_MS = AUDIO_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const SCHEMA_VERSION = 1;

// ── Store ─────────────────────────────────────────────────────────────────────

export class SessionStore {
  readonly #db: DatabaseSync;

  constructor(location: string = ':memory:') {
    this.#db = new DatabaseSync(location);
    this.#migrate();
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        version INTEGER NOT NULL
      );
    `);
    const existing = this.#db.prepare('SELECT version FROM schema_meta LIMIT 1').get() as
      | { version: number }
      | undefined;

    if (!existing) {
      this.#applyV1();
      this.#db.prepare('INSERT INTO schema_meta (version) VALUES (?)').run(SCHEMA_VERSION);
      return;
    }

    // Future migrations go here as `if (existing.version < N) { ...; bump }` steps.
    // There is nothing to do yet — v1 is the only schema this project has shipped.
  }

  #applyV1(): void {
    this.#db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source_type TEXT NOT NULL,
        language TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        end_reason TEXT,
        utterance_count INTEGER NOT NULL DEFAULT 0,
        audio_path TEXT,
        audio_expires_at TEXT,
        parent_session_id TEXT
      );

      CREATE INDEX idx_sessions_state ON sessions (state);
      CREATE INDEX idx_sessions_parent ON sessions (parent_session_id);
      CREATE INDEX idx_sessions_audio_expiry ON sessions (audio_expires_at);

      -- ordinal is load-bearing (PRD 3.6): order in the roster array drives
      -- auto-binding (4.4 rule 15), so it must round-trip exactly.
      CREATE TABLE roster_entries (
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        full_name TEXT,
        role TEXT NOT NULL,
        bound_diarization_id INTEGER,
        PRIMARY KEY (session_id, ordinal)
      );
    `);
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  insertSession(row: SessionRow): void {
    this.#db
      .prepare(
        `INSERT INTO sessions
           (id, title, source_type, language, state, created_at, started_at, ended_at,
            end_reason, utterance_count, audio_path, audio_expires_at, parent_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.title,
        row.source_type,
        row.language,
        row.state,
        row.created_at,
        row.started_at,
        row.ended_at,
        row.end_reason,
        row.utterance_count,
        row.audio_path,
        row.audio_expires_at,
        row.parent_session_id,
      );
  }

  /**
   * node:sqlite returns rows as `Object.create(null)` records. Spread them into
   * plain objects so callers (and assert.deepEqual against object literals in
   * tests) don't trip over a prototype mismatch that has nothing to do with
   * the data itself.
   */
  #toSessionRow(raw: unknown): SessionRow | undefined {
    return raw === undefined ? undefined : ({ ...(raw as SessionRow) } as SessionRow);
  }

  getSession(id: string): SessionRow | undefined {
    return this.#toSessionRow(this.#db.prepare('SELECT * FROM sessions WHERE id = ?').get(id));
  }

  /** At most one row can be `running` at a time — enforced by lifecycle.ts, not here. */
  getRunningSession(): SessionRow | undefined {
    return this.#toSessionRow(
      this.#db.prepare("SELECT * FROM sessions WHERE state = 'running' LIMIT 1").get(),
    );
  }

  updateSession(id: string, patch: Partial<Omit<SessionRow, 'id'>>): void {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (keys.length === 0) return;
    const assignments = keys.map((k) => `${k} = ?`).join(', ');
    const values = keys.map((k) => patch[k] as SQLInputValue);
    this.#db.prepare(`UPDATE sessions SET ${assignments} WHERE id = ?`).run(...values, id);
  }

  incrementUtteranceCount(id: string): void {
    this.#db
      .prepare('UPDATE sessions SET utterance_count = utterance_count + 1 WHERE id = ?')
      .run(id);
  }

  countChildren(parentSessionId: string): number {
    const row = this.#db
      .prepare('SELECT COUNT(*) as n FROM sessions WHERE parent_session_id = ?')
      .get(parentSessionId) as { n: number };
    return row.n;
  }

  // ── Roster ─────────────────────────────────────────────────────────────────

  /** Replaces the full roster, preserving array order as `ordinal`. */
  setRoster(sessionId: string, roster: readonly RosterEntry[]): void {
    this.#db.exec('BEGIN');
    try {
      this.#db.prepare('DELETE FROM roster_entries WHERE session_id = ?').run(sessionId);
      const insert = this.#db.prepare(
        `INSERT INTO roster_entries
           (session_id, ordinal, id, name, full_name, role, bound_diarization_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      roster.forEach((entry, ordinal) => {
        insert.run(
          sessionId,
          ordinal,
          entry.id,
          entry.name,
          entry.full_name ?? null,
          entry.role,
          entry.bound_diarization_id,
        );
      });
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  getRoster(sessionId: string): RosterEntry[] {
    const rows = this.#db
      .prepare('SELECT * FROM roster_entries WHERE session_id = ? ORDER BY ordinal ASC')
      .all(sessionId) as unknown as RosterRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role as RosterEntry['role'],
      bound_diarization_id: r.bound_diarization_id,
      ...(r.full_name != null ? { full_name: r.full_name } : {}),
    }));
  }

  // ── Retention (PRD 4.9) ────────────────────────────────────────────────────

  setAudioLocation(sessionId: string, audioPath: string, audioExpiresAtIso: string): void {
    this.#db
      .prepare('UPDATE sessions SET audio_path = ?, audio_expires_at = ? WHERE id = ?')
      .run(audioPath, audioExpiresAtIso, sessionId);
  }

  /** Sessions whose audio is present and past its expiry as of `nowIso`. */
  listExpiredAudio(nowIso: string): SessionRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM sessions
         WHERE audio_path IS NOT NULL
           AND audio_expires_at IS NOT NULL
           AND audio_expires_at <= ?`,
      )
      .all(nowIso) as unknown as SessionRow[];
    return rows.map((r) => ({ ...r }));
  }

  /**
   * Deletes the audio reference only. Rule 35: the session row itself is never
   * deleted — there is deliberately no `deleteSession` method in this class.
   */
  clearAudio(sessionId: string): void {
    this.#db
      .prepare('UPDATE sessions SET audio_path = NULL, audio_expires_at = NULL WHERE id = ?')
      .run(sessionId);
  }

  close(): void {
    this.#db.close();
  }
}
