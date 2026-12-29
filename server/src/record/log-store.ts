// ── Event log store ───────────────────────────────────────────────────────────
//
// The append-only durable log for a session (prds/session-record.md §3.2). This file
// owns storage and retrieval of the raw event log only.
//
// Non-goals of this file:
//   - No derived views. `recap`, `scoreboard` live in views.ts, owned by another
//     agent working concurrently in this directory.
//   - No dedup index. That is dedup.ts, same agent.
//   - No judgment, no model calls — the record stores what happened, full stop.
//   - No migration framework beyond the single `schema_meta.version` + if-ladder
//     pattern already established by server/src/feed/session/store.ts. This file
//     matches that convention deliberately so the two stores read alike.
//
// Storage technology is an implementation choice (§3.2). node:sqlite, matching
// feed/session/store.ts's conventions: DatabaseSync, schema_meta migration table,
// `:memory:` support for tests.

import { DatabaseSync } from 'node:sqlite';
import type { Envelope, EventType, MediaTs } from '../core/envelope.ts';
import type { EventLogStore, EventQuery, SessionListQuery, SessionSummary } from './types.ts';

const SCHEMA_VERSION = 1;

interface EventRow {
  session_id: string;
  seq: number;
  id: string;
  v: number;
  type: string;
  emitted_at: string;
  media_ts: number;
  payload_json: string;
}

interface SessionAggregateRow {
  session_id: string;
  first_seq: number;
  last_seq: number;
  event_count: number;
}

function rowToEnvelope(row: EventRow): Envelope {
  return {
    v: row.v,
    id: row.id,
    session_id: row.session_id,
    type: row.type as EventType,
    seq: row.seq,
    emitted_at: row.emitted_at,
    media_ts: row.media_ts,
    payload: JSON.parse(row.payload_json),
  } as Envelope;
}

// ── Store ─────────────────────────────────────────────────────────────────────

/**
 * Append-only. There is no update method and no delete method — corrections are
 * appended as new events elsewhere (4.3 rule 9, owned by views.ts), and retention
 * here is indefinite with no expiry (§6). See log-store.test.ts for the assertion
 * that this class's prototype exposes neither, mirroring feed/session/store.test.ts's
 * "rule 35" check.
 */
export class SqliteEventLogStore implements EventLogStore {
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
      CREATE TABLE events (
        session_id    TEXT NOT NULL,
        seq           INTEGER NOT NULL,
        id            TEXT NOT NULL,
        v             INTEGER NOT NULL,
        type          TEXT NOT NULL,
        emitted_at    TEXT NOT NULL,
        media_ts      REAL NOT NULL,
        payload_json  TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );

      -- The primary key already indexes (session_id, seq) range queries. These two
      -- support the other range axes named in §3.2: media_ts and type.
      CREATE INDEX idx_events_media_ts ON events (session_id, media_ts);
      CREATE INDEX idx_events_type ON events (session_id, type);
    `);
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  /**
   * Store verbatim. Do not normalize, reshape, or drop fields on write (4.1 rule 2).
   *
   * §5 edge case: a duplicate `seq` within a session keeps the first write and logs
   * the collision. `INSERT OR IGNORE` is exactly that at the SQLite level, since
   * `(session_id, seq)` is the primary key — the second writer's row is silently
   * dropped by SQLite itself, and `changes === 0` is how we notice and log it.
   */
  append(event: Envelope): void {
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO events
           (session_id, seq, id, v, type, emitted_at, media_ts, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.session_id,
        event.seq,
        event.id,
        event.v,
        event.type,
        event.emitted_at,
        event.media_ts,
        JSON.stringify(event.payload),
      );

    if (result.changes === 0) {
      console.error(
        `[record] duplicate seq ${event.seq} for session ${event.session_id} ` +
          `(incoming event ${event.id} dropped) — keeping the first write for that seq`,
      );
    }
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  getEvents(sessionId: string, query: EventQuery = {}): Envelope[] {
    const clauses: string[] = ['session_id = ?'];
    const params: unknown[] = [sessionId];

    if (query.from_seq !== undefined) {
      clauses.push('seq >= ?');
      params.push(query.from_seq);
    }
    if (query.to_seq !== undefined) {
      clauses.push('seq <= ?');
      params.push(query.to_seq);
    }
    if (query.type !== undefined) {
      clauses.push('type = ?');
      params.push(query.type);
    }
    if (query.from_media_ts !== undefined) {
      clauses.push('media_ts >= ?');
      params.push(query.from_media_ts);
    }
    if (query.to_media_ts !== undefined) {
      clauses.push('media_ts <= ?');
      params.push(query.to_media_ts);
    }

    let sql = `SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`;
    if (query.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(query.limit);
    }

    const rows = this.#db.prepare(sql).all(...(params as never[])) as unknown as EventRow[];
    return rows.map(rowToEnvelope);
  }

  /**
   * Highest contiguous seq written for a session, counting from 1. Used to resume
   * ingestion after a restart (acceptance 3). Zero if seq 1 itself has never landed.
   *
   * Events are low-volume (a few thousand per session, §3.2) so a full scan per call
   * is deliberate — do not build for scale this does not have.
   */
  lastContiguousSeq(sessionId: string): number {
    const rows = this.#db
      .prepare('SELECT seq FROM events WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as unknown as { seq: number }[];

    let expected = 1;
    for (const { seq } of rows) {
      if (seq === expected) {
        expected++;
      } else if (seq > expected) {
        break;
      }
      // seq < expected can't happen — the primary key forbids duplicate rows.
    }
    return expected - 1;
  }

  listSessions(query: SessionListQuery = {}): SessionSummary[] {
    const aggregates = this.#db
      .prepare(
        `SELECT session_id, MIN(seq) as first_seq, MAX(seq) as last_seq, COUNT(*) as event_count
         FROM events GROUP BY session_id ORDER BY session_id ASC`,
      )
      .all() as unknown as SessionAggregateRow[];

    const summaries = aggregates.map((row) => this.#summarize(row));

    return summaries.filter((s) => {
      if (query.from !== undefined && (s.started_at === null || s.started_at < query.from)) {
        return false;
      }
      if (query.to !== undefined && (s.started_at === null || s.started_at > query.to)) {
        return false;
      }
      return true;
    });
  }

  #summarize(row: SessionAggregateRow): SessionSummary {
    const created = this.#firstPayload<{ title: string }>(row.session_id, 'session.created');
    const started = this.#firstPayload<{ started_at: string }>(row.session_id, 'session.started');
    // session.ended carries no end timestamp of its own (only duration_s) — the
    // event's own emitted_at is the only wall-clock anchor available for it. This is
    // bookkeeping metadata about our own recording, not a display/ordering decision
    // about what the audience saw, so CLAUDE.md's emitted_at restriction doesn't bite.
    const endedAt = this.#firstEmittedAt(row.session_id, 'session.ended');
    const hasGaps = this.#hasType(row.session_id, 'record.gap_detected');

    return {
      session_id: row.session_id,
      title: created?.title ?? '',
      first_seq: row.first_seq,
      last_seq: row.last_seq,
      event_count: row.event_count,
      started_at: started?.started_at ?? null,
      ended_at: endedAt,
      // §5: an event for an unknown session_id is stored anyway and the session is
      // flagged orphaned. Derived here rather than tracked separately: a session the
      // record actually saw created always has a session.created row; one that
      // doesn't is orphaned by definition, no extra bookkeeping table required.
      orphaned: created === undefined,
      has_gaps: hasGaps,
    };
  }

  #firstPayload<T>(sessionId: string, type: EventType): T | undefined {
    const row = this.#db
      .prepare(
        'SELECT payload_json FROM events WHERE session_id = ? AND type = ? ORDER BY seq ASC LIMIT 1',
      )
      .get(sessionId, type) as { payload_json: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.payload_json) as T);
  }

  #firstEmittedAt(sessionId: string, type: EventType): string | null {
    const row = this.#db
      .prepare(
        'SELECT emitted_at FROM events WHERE session_id = ? AND type = ? ORDER BY seq ASC LIMIT 1',
      )
      .get(sessionId, type) as { emitted_at: string } | undefined;
    return row?.emitted_at ?? null;
  }

  #hasType(sessionId: string, type: EventType): boolean {
    const row = this.#db
      .prepare('SELECT 1 as present FROM events WHERE session_id = ? AND type = ? LIMIT 1')
      .get(sessionId, type) as { present: number } | undefined;
    return row !== undefined;
  }

  close(): void {
    this.#db.close();
  }
}

export type { EventQuery, SessionSummary, SessionListQuery, MediaTs };
