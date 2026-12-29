// ── Run records and live-block proposals ──────────────────────────────────────
//
// The Sources page reads run records (`*.db`, the session record's SQLite event log) in one
// directory, read-only, for two things: the review queue (review.ts) and the operator's live
// blocks (`producer.source_blocked`), which are proposals for the owner to confirm into the
// blocklist or discard.
//
// A proposal's state is derived, not stored: it is `in_file` once the blocklist file lists the
// domain (or a parent of it), and `dismissed` when the owner discarded it. A discard is the
// only thing written, and it goes to a sidecar beside the record (`<run>-source-proposals.json`),
// the same way grades go to `<run>-grades.db`: the event log is append-only and belongs to the
// session that wrote it.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Envelope } from '../core/envelope.ts';
import { ReadOnlyEventLog } from '../log/reader.ts';
import type { SourceBlocklist } from '../verdict/types.ts';
import type { LiveBlock } from './live-blocks.ts';

const RECORD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.db$/;
const SIDE_FILES = /-(dedup|grades)\.db$/;

export interface RecordSession {
  session_id: string;
  title: string;
  started_at: string | null;
  event_count: number;
}

export interface RecordFile {
  file: string;
  modified: string;
  sessions: RecordSession[];
}

/** A file name the page may ask for: a plain `*.db` in the records directory, not a side store. */
export function isRecordName(name: string): boolean {
  return RECORD_NAME.test(name) && !SIDE_FILES.test(name);
}

/** Newest first. A file that will not open as a record is left out, not fatal. */
export function listRecords(dir: string): RecordFile[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter(isRecordName);
  } catch {
    return [];
  }
  const out: RecordFile[] = [];
  for (const file of names) {
    const path = join(dir, file);
    try {
      const reader = new ReadOnlyEventLog(path);
      try {
        const sessions = reader.listSessions().map((s) => ({
          session_id: s.session_id,
          title: s.title,
          started_at: s.started_at,
          event_count: s.event_count,
        }));
        out.push({ file, modified: statSync(path).mtime.toISOString(), sessions });
      } finally {
        reader.close();
      }
    } catch {
      // Not a session record (or not readable): not offered.
    }
  }
  return out.sort((a, b) => b.modified.localeCompare(a.modified));
}

export function withRecord<T>(dir: string, file: string, fn: (reader: ReadOnlyEventLog) => T): T {
  if (!isRecordName(file)) throw new Error(`"${file}" is not a run record name`);
  const path = join(dir, file);
  if (!existsSync(path)) throw new Error(`no record "${file}"`);
  const reader = new ReadOnlyEventLog(path);
  try {
    return fn(reader);
  } finally {
    reader.close();
  }
}

// ── Proposals ─────────────────────────────────────────────────────────────────

export type ProposalStatus = 'pending' | 'in_file' | 'dismissed';

export interface Proposal {
  /** The `producer.source_blocked` event id. */
  id: string;
  /** The record it is in; null for a block made in this process with no file record (":memory:"). */
  record: string | null;
  session_id: string;
  session_title: string;
  domain: string;
  note: string | null;
  media_ts: number;
  emitted_at: string;
  blocklist_version: string;
  status: ProposalStatus;
  /** in_file: the category the blocklist file now gives it. */
  category?: string;
  /** dismissed: when and why. */
  dismissed?: { at: string; reason: string | null };
}

interface Sidecar {
  dismissed: Record<string, { at: string; reason: string | null }>;
}

function sidecarPath(dir: string, record: string): string {
  return join(dir, record.replace(/\.db$/, '-source-proposals.json'));
}

function readSidecar(dir: string, record: string): Sidecar {
  try {
    const parsed = JSON.parse(readFileSync(sidecarPath(dir, record), 'utf8')) as Partial<Sidecar>;
    return { dismissed: parsed.dismissed ?? {} };
  } catch {
    return { dismissed: {} };
  }
}

export interface ListProposalsOptions {
  recordsDir: string | null;
  /** The blocklist FILE as it is now (not the session's in-force copy): decides `in_file`. */
  blocklist: SourceBlocklist;
  /** This process's own live blocks, so a block shows before the record has flushed it. */
  live?: { session_id: string; session_title: string; record: string | null; blocks: readonly LiveBlock[]; blocklist_version: string };
}

export function listProposals(opts: ListProposalsOptions): Proposal[] {
  const out = new Map<string, Proposal>();
  const status = (domain: string, dismissed: Sidecar['dismissed'][string] | undefined): Pick<Proposal, 'status' | 'category' | 'dismissed'> => {
    const category = opts.blocklist.categoryOf(`https://${domain}/`);
    if (category !== null) return { status: 'in_file', category };
    if (dismissed) return { status: 'dismissed', dismissed };
    return { status: 'pending' };
  };

  for (const rec of opts.recordsDir === null ? [] : listRecords(opts.recordsDir)) {
    const side = readSidecar(opts.recordsDir!, rec.file);
    withRecord(opts.recordsDir!, rec.file, (reader) => {
      for (const s of rec.sessions) {
        for (const e of reader.getEvents(s.session_id, { type: 'producer.source_blocked' })) {
          const p = (e as Envelope<'producer.source_blocked'>).payload;
          out.set(e.id, {
            id: e.id,
            record: rec.file,
            session_id: s.session_id,
            session_title: s.title,
            domain: p.domain,
            note: p.note,
            media_ts: e.media_ts,
            emitted_at: e.emitted_at,
            blocklist_version: p.blocklist_version,
            ...status(p.domain, side.dismissed[e.id]),
          });
        }
      }
    });
  }

  const live = opts.live;
  if (live) {
    const side = live.record !== null && opts.recordsDir !== null ? readSidecar(opts.recordsDir, live.record) : { dismissed: {} };
    for (const b of live.blocks) {
      if (out.has(b.event_id)) continue;
      out.set(b.event_id, {
        id: b.event_id,
        record: live.record,
        session_id: live.session_id,
        session_title: live.session_title,
        domain: b.domain,
        note: b.note,
        media_ts: b.media_ts,
        emitted_at: b.emitted_at,
        blocklist_version: live.blocklist_version,
        ...status(b.domain, side.dismissed[b.event_id]),
      });
    }
  }

  const order: Record<ProposalStatus, number> = { pending: 0, dismissed: 1, in_file: 2 };
  return [...out.values()].sort((a, b) => order[a.status] - order[b.status] || b.emitted_at.localeCompare(a.emitted_at));
}

/** Records the owner's discard beside the run record. The record itself is never written. */
export function dismissProposal(dir: string, record: string, id: string, reason: string | null, at: string = new Date().toISOString()): void {
  if (!isRecordName(record)) throw new Error(`"${record}" is not a run record name`);
  const side = readSidecar(dir, record);
  side.dismissed[id] = { at, reason: reason === null ? null : reason.replace(/\s+/g, ' ').trim().slice(0, 300) || null };
  writeFileSync(sidecarPath(dir, record), `${JSON.stringify(side, null, 2)}\n`);
}
