// ── Sources page: routes ──────────────────────────────────────────────────────
//
// Transport-free request handling for the Sources page, mounted by the control server
// (producer/control-server.ts) during a session and by scripts/serve-sources.ts between
// sessions. Each call returns the reply to send; the server owns hygiene (loopback Host,
// same-origin JSON POSTs) and writing it out.
//
//   GET  /sources/                     the page
//   GET  /api/sources/state            lists, what is in force, live blocks, proposals, records
//   GET  /api/sources/review?record=&session=   the review queue for one run
//   POST /api/sources/change           add / remove / move one domain (lists.ts)
//   POST /api/sources/dismiss          discard a live-block proposal
//   POST /api/sources/block            block a domain for the rest of this session (live only)
//
// Reads go to the files every time, so the page always shows what is on disk, which after a
// save is NOT what the running session uses: the session's versions come from `inForce`.

import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { loadSourceAllowlist } from '../verdict/allowlist.ts';
import { loadSourceBlocklist } from '../verdict/blocklist.ts';
import { applyListChange, DEFAULT_REPO_ROOT, DEFAULT_SOURCE_FILES, localToday, mdPathFor, readLists, type ListChange, type SourceFiles } from './lists.ts';
import type { LiveBlocks } from './live-blocks.ts';
import { dismissProposal, listProposals, listRecords, withRecord } from './records.ts';
import { buildReviewQueue } from './review.ts';

export interface InForcePolicy {
  blocklist_version: string;
  mode: 'blocklist' | 'allowlist';
  allowlist_version: string | null;
  allowlist_status: string | null;
}

export interface LiveSession {
  session_id: string;
  title: () => string;
  /** The record file name in `recordsDir`, or null when the session records nowhere readable. */
  record: string | null;
  blocks: LiveBlocks;
}

export interface SourcesRoutesOptions {
  files?: SourceFiles;
  repoRoot?: string;
  /** Where run records (`*.db`) live. Null: no review queue and no recorded proposals. */
  recordsDir: string | null;
  /** The policy the running session loaded at start. Absent between sessions. */
  inForce?: InForcePolicy;
  /** The running session, for the live block. Absent between sessions. */
  live?: LiveSession;
  today?: () => string;
}

export interface Reply {
  status: number;
  type: string;
  body: string;
}

export interface SourcesRoutes {
  get(path: string, query: URLSearchParams): Reply | null;
  post(path: string, body: Record<string, unknown>): Reply | null;
}

const PAGE_DIR = new URL('./page/', import.meta.url);
const ASSETS: Record<string, { file: string; type: string }> = {
  '/sources': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/sources/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/sources/sources.css': { file: 'sources.css', type: 'text/css; charset=utf-8' },
  '/sources/sources.js': { file: 'sources.js', type: 'text/javascript; charset=utf-8' },
};

function json(status: number, body: unknown): Reply {
  return { status, type: 'application/json; charset=utf-8', body: JSON.stringify(body) };
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function mediaTime(s: number): string {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function createSourcesRoutes(opts: SourcesRoutesOptions): SourcesRoutes {
  const files = opts.files ?? DEFAULT_SOURCE_FILES;
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  const today = opts.today ?? (() => localToday());
  const assets = new Map<string, Reply>();
  for (const [path, { file, type }] of Object.entries(ASSETS)) {
    assets.set(path, { status: 200, type, body: readFileSync(new URL(file, PAGE_DIR), 'utf8') });
  }

  function proposals() {
    const live = opts.live;
    return listProposals({
      recordsDir: opts.recordsDir,
      blocklist: loadSourceBlocklist(files.blocklist),
      ...(live
        ? {
            live: {
              session_id: live.session_id,
              session_title: live.title(),
              record: live.record,
              blocks: live.blocks.list(),
              blocklist_version: opts.inForce?.blocklist_version ?? '',
            },
          }
        : {}),
    });
  }

  function state(): Reply {
    try {
      return json(200, {
        today: today(),
        files: {
          blocklist: [relative(repoRoot, files.blocklist), relative(repoRoot, mdPathFor(files.blocklist))],
          allowlist: [relative(repoRoot, files.allowlist), relative(repoRoot, mdPathFor(files.allowlist))],
        },
        lists: readLists(files),
        in_force: opts.inForce ?? null,
        live: opts.live ? { session_id: opts.live.session_id, title: opts.live.title(), blocks: opts.live.blocks.list() } : null,
        proposals: proposals(),
        records: opts.recordsDir === null ? [] : listRecords(opts.recordsDir),
      });
    } catch (err) {
      return json(500, { ok: false, message: `Could not read the source lists: ${(err as Error).message}` });
    }
  }

  function review(query: URLSearchParams): Reply {
    if (opts.recordsDir === null) return json(404, { ok: false, message: 'No records directory is configured.' });
    const record = query.get('record');
    if (record === null) return json(400, { ok: false, message: 'record is required.' });
    try {
      return json(
        200,
        withRecord(opts.recordsDir, record, (reader) => {
          const sessions = reader.listSessions();
          const sessionId = query.get('session') ?? sessions.at(-1)?.session_id;
          if (sessionId === undefined || !sessions.some((s) => s.session_id === sessionId)) {
            throw new Error(`no session ${sessionId ?? ''} in ${record}`);
          }
          return buildReviewQueue(reader.getEvents(sessionId), {
            blocklist: loadSourceBlocklist(files.blocklist),
            allowlist: loadSourceAllowlist(files.allowlist),
          });
        }),
      );
    } catch (err) {
      return json(400, { ok: false, message: (err as Error).message });
    }
  }

  function change(b: Record<string, unknown>): Reply {
    const list = str(b['list']);
    const op = str(b['op']);
    const domain = str(b['domain']);
    const reason = str(b['reason']);
    if ((list !== 'blocklist' && list !== 'allowlist') || (op !== 'add' && op !== 'remove' && op !== 'move') || domain === null || reason === null) {
      return json(400, { ok: false, message: 'list (blocklist|allowlist), op (add|remove|move), domain and reason are required.' });
    }
    let c: ListChange;
    if (op === 'remove') {
      c = { list, op, domain, reason };
    } else if (list === 'blocklist') {
      const category = str(b['category']);
      if (category === null || category === '') return json(400, { ok: false, message: 'Choose the category (the criterion) it is listed under.' });
      c = { list, op, domain, category, reason };
    } else {
      const tier = b['tier'];
      if (tier !== 1 && tier !== 2 && tier !== 3) return json(400, { ok: false, message: 'Choose the tier (the criterion) it is listed under: 1, 2 or 3.' });
      c = { list, op, domain, tier, reason };
    }

    let promptedBy: string | undefined;
    const proposalId = str(b['proposal_id']);
    if (proposalId !== null) {
      const p = proposals().find((x) => x.id === proposalId);
      if (!p) return json(404, { ok: false, message: 'That proposal is not in any record here.' });
      promptedBy = `Prompted by an operator's live block during session \`${p.session_id}\` at media time ${mediaTime(p.media_ts)}`;
    }

    const result = applyListChange(c, { base_version: str(b['base_version']) ?? undefined, prompted_by: promptedBy }, { files, repoRoot, today: today() });
    return json(result.ok ? 200 : 409, result);
  }

  function dismiss(b: Record<string, unknown>): Reply {
    const id = str(b['id']);
    const record = str(b['record']);
    if (id === null) return json(400, { ok: false, message: 'id is required.' });
    if (record === null || opts.recordsDir === null) {
      return json(409, { ok: false, message: 'This block is not in a record file, so a discard cannot be kept. It ends with the session.' });
    }
    if (!proposals().some((p) => p.id === id && p.record === record)) return json(404, { ok: false, message: 'No such proposal.' });
    try {
      dismissProposal(opts.recordsDir, record, id, str(b['reason']));
    } catch (err) {
      return json(400, { ok: false, message: (err as Error).message });
    }
    return json(200, { ok: true, message: 'Discarded. The block still applied for the rest of that session; the record keeps it.' });
  }

  function block(b: Record<string, unknown>): Reply {
    const domain = str(b['domain']);
    if (domain === null) return json(400, { ok: false, message: 'domain is required.' });
    if (!opts.live) return json(409, { ok: false, message: 'No session is running in this process; a live block needs one. Edit the blocklist below instead.' });
    const r = opts.live.blocks.block(domain, str(b['note']));
    return json(r.status, { ok: r.ok, message: r.message });
  }

  return {
    get(path, query) {
      const asset = assets.get(path);
      if (asset) return asset;
      if (path === '/api/sources/state') return state();
      if (path === '/api/sources/review') return review(query);
      return null;
    },
    post(path, body) {
      if (path === '/api/sources/change') return change(body);
      if (path === '/api/sources/dismiss') return dismiss(body);
      if (path === '/api/sources/block') return block(body);
      return null;
    },
  };
}
