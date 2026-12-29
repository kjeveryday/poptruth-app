// ── Public log — read-only access to a session database ───────────────────────
//
// The export script and the standalone review server read a session DB that may
// still be open for writing by a running pipeline. `SqliteEventLogStore` is the
// wrong tool for that: its constructor runs the schema migration, which is a write.
// This opens the file read-only, waits briefly if the writer holds the lock, and
// never creates a table.
//
// The query is the same one the store uses (`events` ordered by seq), so what this
// returns is byte-for-byte the log, not a reinterpretation of it.

import { DatabaseSync } from 'node:sqlite';
import type { Envelope, EventType } from '../core/envelope.ts';
import type { EventQuery } from '../record/types.ts';

/** The one method the log needs. `SqliteEventLogStore` satisfies this unchanged. */
export interface LogEventSource {
  getEvents(sessionId: string, query?: EventQuery): Envelope[];
}

export interface LogSessionInfo {
  session_id: string;
  title: string;
  started_at: string | null;
  ended: boolean;
  event_count: number;
  last_seq: number;
}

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

export class ReadOnlyEventLog implements LogEventSource {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
    try {
      this.#db.exec('PRAGMA busy_timeout = 3000');
    } catch {
      // Best effort: the constructor option above already asks for the same thing.
    }
  }

  getEvents(sessionId: string, query: EventQuery = {}): Envelope[] {
    const clauses = ['session_id = ?'];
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
    let sql = `SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`;
    if (query.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(query.limit);
    }
    const rows = this.#db.prepare(sql).all(...(params as never[])) as unknown as EventRow[];
    return rows.map(rowToEnvelope);
  }

  listSessions(): LogSessionInfo[] {
    const ids = this.#db
      .prepare('SELECT session_id, COUNT(*) AS n, MAX(seq) AS last FROM events GROUP BY session_id ORDER BY MIN(rowid)')
      .all() as unknown as { session_id: string; n: number; last: number }[];
    return ids.map(({ session_id, n, last }) => {
      const first = (type: EventType): unknown => {
        const row = this.#db
          .prepare('SELECT payload_json FROM events WHERE session_id = ? AND type = ? ORDER BY seq LIMIT 1')
          .get(session_id, type) as { payload_json: string } | undefined;
        return row ? JSON.parse(row.payload_json) : undefined;
      };
      const created = first('session.created') as { title?: string } | undefined;
      const started = first('session.started') as { started_at?: string } | undefined;
      return {
        session_id,
        title: created?.title ?? '',
        started_at: started?.started_at ?? null,
        ended: first('session.ended') !== undefined,
        event_count: n,
        last_seq: last,
      };
    });
  }

  close(): void {
    this.#db.close();
  }
}
