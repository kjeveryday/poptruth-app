// ── Public log — grading store ────────────────────────────────────────────────
//
// The operator's review marks on rated claims, kept in their OWN SQLite file. The
// event log is append-only and is the research export; a human judgment about
// whether the system was right is a different kind of fact, made later, by a
// person, and revisable. Mixing the two would let a review rewrite the record.
//
// Three marks per rated claim, each yes / no / not marked:
//   speaker_ok  — was the claim attributed to the right person?
//   verdict_ok  — is the verdict correct?
//   source_ok   — does the cited source actually support it?
// plus a free-text note.
//
// This is how the project gets its first real accuracy numbers, so the summary is
// plain counts first and a percentage second, and it says how small the sample is.
//
// Why a separate file and not a table in the event log's database: both stores
// version themselves with a `schema_meta` table, and the second one to open a shared
// file finds a version row already there and skips creating its tables (see the note
// in main.ts about the dedup index). Same rule here: its own file.
//
// Non-goals:
//   - No reading or writing of the event log.
//   - No history of past marks: a grade is the grader's current opinion.
//   - No multi-grader agreement. One operator, one set of marks.

import { DatabaseSync } from 'node:sqlite';
import type {
  AccuracyBlock,
  AccuracySummary,
  GradeMarks,
  GradeRow,
  Mark,
  MarkTally,
} from './types.ts';

const SCHEMA_VERSION = 1;

/**
 * Below this many graded verdicts the summary reports counts and no percentage.
 * An initial value, chosen without data: three claims all marked right is not
 * "100% accurate", and a number that invites that reading is worse than none.
 */
export const MIN_GRADED_FOR_PERCENTAGE = 20;

interface Row {
  session_id: string;
  claim_id: string;
  speaker_ok: number | null;
  verdict_ok: number | null;
  source_ok: number | null;
  note: string;
  speaker_key: string;
  speaker_label: string;
  verdict: string;
  claim: string;
  graded_at: string;
  updated_at: string;
}

const toMark = (n: number | null): Mark => (n === null ? null : n === 1);
const fromMark = (m: Mark): number | null => (m === null ? null : m ? 1 : 0);

function toGrade(r: Row): GradeRow {
  return {
    session_id: r.session_id,
    claim_id: r.claim_id,
    speaker_ok: toMark(r.speaker_ok),
    verdict_ok: toMark(r.verdict_ok),
    source_ok: toMark(r.source_ok),
    note: r.note,
    speaker_key: r.speaker_key,
    speaker_label: r.speaker_label,
    verdict: r.verdict,
    claim: r.claim,
    graded_at: r.graded_at,
    updated_at: r.updated_at,
  };
}

/** What the grader was looking at, captured when the mark is saved. */
export interface GradeSnapshot {
  speaker_key: string;
  speaker_label: string;
  verdict: string;
  claim: string;
}

// ── Store ─────────────────────────────────────────────────────────────────────

export class GradeStore {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(location: string = ':memory:', now: () => Date = () => new Date()) {
    this.#db = new DatabaseSync(location);
    this.#now = now;
    this.#migrate();
  }

  #migrate(): void {
    this.#db.exec('CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL);');
    const existing = this.#db.prepare('SELECT version FROM schema_meta LIMIT 1').get() as
      | { version: number }
      | undefined;
    if (existing) return; // v1 is the only schema shipped
    this.#db.exec(`
      CREATE TABLE grades (
        session_id    TEXT NOT NULL,
        claim_id      TEXT NOT NULL,
        speaker_ok    INTEGER,
        verdict_ok    INTEGER,
        source_ok     INTEGER,
        note          TEXT NOT NULL DEFAULT '',
        speaker_key   TEXT NOT NULL,
        speaker_label TEXT NOT NULL,
        verdict       TEXT NOT NULL,
        claim         TEXT NOT NULL,
        graded_at     TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (session_id, claim_id)
      );
    `);
    this.#db.prepare('INSERT INTO schema_meta (version) VALUES (?)').run(SCHEMA_VERSION);
  }

  /**
   * Save the marks for one claim. All three marks null and an empty note means
   * "nothing to say" and removes the row, so clearing a claim really clears it and
   * a stray keypress never counts as having graded something.
   */
  save(sessionId: string, claimId: string, marks: GradeMarks, snapshot: GradeSnapshot): GradeRow | null {
    const note = marks.note.trim();
    if (marks.speaker_ok === null && marks.verdict_ok === null && marks.source_ok === null && note === '') {
      this.#db.prepare('DELETE FROM grades WHERE session_id = ? AND claim_id = ?').run(sessionId, claimId);
      return null;
    }
    const stamp = this.#now().toISOString();
    this.#db
      .prepare(
        `INSERT INTO grades
           (session_id, claim_id, speaker_ok, verdict_ok, source_ok, note,
            speaker_key, speaker_label, verdict, claim, graded_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id, claim_id) DO UPDATE SET
           speaker_ok = excluded.speaker_ok,
           verdict_ok = excluded.verdict_ok,
           source_ok  = excluded.source_ok,
           note       = excluded.note,
           updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        claimId,
        fromMark(marks.speaker_ok),
        fromMark(marks.verdict_ok),
        fromMark(marks.source_ok),
        note,
        snapshot.speaker_key,
        snapshot.speaker_label,
        snapshot.verdict,
        snapshot.claim,
        stamp,
        stamp,
      );
    return this.get(sessionId, claimId);
  }

  get(sessionId: string, claimId: string): GradeRow | null {
    const row = this.#db
      .prepare('SELECT * FROM grades WHERE session_id = ? AND claim_id = ?')
      .get(sessionId, claimId) as unknown as Row | undefined;
    return row ? toGrade(row) : null;
  }

  list(sessionId: string): GradeRow[] {
    const rows = this.#db
      .prepare('SELECT * FROM grades WHERE session_id = ? ORDER BY graded_at ASC, claim_id ASC')
      .all(sessionId) as unknown as Row[];
    return rows.map(toGrade);
  }

  close(): void {
    this.#db.close();
  }
}

// ── Accuracy ──────────────────────────────────────────────────────────────────

function tally(values: readonly Mark[]): MarkTally {
  let yes = 0;
  let no = 0;
  for (const v of values) {
    if (v === true) yes++;
    else if (v === false) no++;
  }
  const graded = yes + no;
  return { yes, no, graded, pct: graded === 0 ? null : yes / graded };
}

function block(rows: readonly GradeRow[]): AccuracyBlock {
  return {
    claims_graded: rows.filter((r) => r.speaker_ok !== null || r.verdict_ok !== null || r.source_ok !== null).length,
    speaker: tally(rows.map((r) => r.speaker_ok)),
    verdict: tally(rows.map((r) => r.verdict_ok)),
    source: tally(rows.map((r) => r.source_ok)),
  };
}

/**
 * Counts and percentages per mark, overall and per speaker. Per-speaker groups use
 * the attribution the grader was shown (the snapshot), so reassigning a voice later
 * cannot move a graded claim to a different person's column.
 *
 * Grades whose claim is no longer a rated claim in the log (the claim was retracted
 * after being graded, say) still count: they were real judgments of something that
 * aired. `claimsTotal` is context for coverage, not a filter.
 */
export function computeAccuracy(
  sessionId: string,
  grades: readonly GradeRow[],
  claimsTotal: number,
): AccuracySummary {
  const bySpeaker = new Map<string, { key: string; label: string; rows: GradeRow[] }>();
  for (const g of grades) {
    const entry = bySpeaker.get(g.speaker_key) ?? { key: g.speaker_key, label: g.speaker_label, rows: [] };
    entry.rows.push(g);
    bySpeaker.set(g.speaker_key, entry);
  }
  return {
    session_id: sessionId,
    claims_total: claimsTotal,
    overall: block(grades),
    by_speaker: [...bySpeaker.values()]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((e) => ({ key: e.key, label: e.label, ...block(e.rows) })),
    min_graded_for_percentage: MIN_GRADED_FOR_PERCENTAGE,
  };
}

/** Parse a request body into marks, rejecting anything that is not yes/no/null. */
export function parseMarks(body: unknown): GradeMarks | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const mark = (v: unknown): Mark | undefined => (v === null || v === undefined ? null : typeof v === 'boolean' ? v : undefined);
  const speaker_ok = mark(b['speaker_ok']);
  const verdict_ok = mark(b['verdict_ok']);
  const source_ok = mark(b['source_ok']);
  const note = b['note'] === undefined || b['note'] === null ? '' : b['note'];
  if (speaker_ok === undefined || verdict_ok === undefined || source_ok === undefined) return null;
  if (typeof note !== 'string' || note.length > 2000) return null;
  return { speaker_ok, verdict_ok, source_ok, note };
}
