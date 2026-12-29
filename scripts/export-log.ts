// ── Export a session's log as one self-contained HTML file ────────────────────
//
// Reads a session database (read-only — safe while a pipeline is still writing to it)
// and writes:
//
//   <out>.html   the log page with its CSS, JS, methodology and data inlined. No
//                network requests. Host it anywhere static.
//   <out>.json   the same data as JSON: the projection, the corrections list and the
//                measured accuracy figure (or null: not yet measured).
//
// The file is the PUBLIC view of the log. For a session that has not ended it is cut
// with the broadcast delay, so a file exported mid-debate cannot spoil the video;
// pass --delay 0 to export everything so far.
//
//   node --experimental-strip-types scripts/export-log.ts --list
//   node --experimental-strip-types scripts/export-log.ts --db server/intruth-session.db
//   node --experimental-strip-types scripts/export-log.ts --session ses_01J... --out debate.html
//
// Review marks: if the grading file beside the database exists (<db>-grades.db, what
// main.ts and serve-log.ts write), its AGGREGATE figure goes on the methodology page,
// counting only claims the file shows. Notes are never exported. --no-grades leaves
// the figure out ("not yet measured"); --grades <path> names a different file.
//
// Publisher marks: --marks DIR reads the favicon cache the live server wrote (the marks
// service's dir). Cached marks are embedded as data: URIs; a source with none keeps its
// monogram. Without --marks every source shows its monogram.

import { parseArgs } from 'node:util';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GradeStore } from '../server/src/log/grades.ts';
import { ReadOnlyEventLog } from '../server/src/log/reader.ts';
import { buildExport } from '../server/src/log/export.ts';
import { DEFAULT_DELAY_S } from '../server/src/log/reveal.ts';
import { createMarkService } from '../server/src/marks/mark-service.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const { values } = parseArgs({
  options: {
    db: { type: 'string', default: resolve(REPO_ROOT, 'server/intruth-session.db') },
    session: { type: 'string' },
    out: { type: 'string' },
    json: { type: 'string' },
    delay: { type: 'string', default: String(DEFAULT_DELAY_S) },
    grades: { type: 'string' },
    'no-grades': { type: 'boolean', default: false },
    marks: { type: 'string' },
    list: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log('usage: export-log.ts [--db FILE] [--session ID] [--out FILE.html] [--json FILE.json]');
  console.log('                     [--delay SECONDS] [--grades FILE | --no-grades] [--marks DIR] [--list]');
  process.exit(0);
}

function fail(message: string): never {
  console.error(`export-log: ${message}`);
  process.exit(1);
}

const dbPath = resolve(values.db);
if (!existsSync(dbPath)) fail(`no database at ${dbPath} (use --db)`);

const reader = new ReadOnlyEventLog(dbPath);
const sessions = reader.listSessions();

if (values.list) {
  for (const s of sessions) {
    console.log(`${s.session_id}  ${s.ended ? 'ended  ' : 'running'}  ${String(s.event_count).padStart(6)} events  ${s.title}`);
  }
  if (sessions.length === 0) console.log('(no sessions in this database)');
  process.exit(0);
}

if (sessions.length === 0) fail(`${dbPath} has no sessions`);
const chosen = values.session ?? sessions[sessions.length - 1]!.session_id;
if (!sessions.some((s) => s.session_id === chosen)) {
  fail(`no session ${chosen} in ${dbPath}; sessions here: ${sessions.map((s) => s.session_id).join(', ')}`);
}
if (values.session === undefined && sessions.length > 1) {
  console.log(`export-log: ${sessions.length} sessions in this database; using the latest (${chosen}). --list shows them all.`);
}

const delayS = Number.parseFloat(values.delay);
if (!Number.isFinite(delayS) || delayS < 0) fail(`--delay must be a number of seconds, got "${values.delay}"`);

// Grades: the file beside the database, unless told otherwise. Never created here.
let grades: ReturnType<GradeStore['list']> | null = null;
let gradesSource = 'none';
if (!values['no-grades']) {
  const gradesPath = resolve(values.grades ?? dbPath.replace(/(\.db)?$/, '-grades.db'));
  if (existsSync(gradesPath)) {
    const store = new GradeStore(gradesPath);
    grades = store.list(chosen);
    store.close();
    gradesSource = gradesPath;
  } else if (values.grades !== undefined) {
    fail(`no grading file at ${gradesPath}`);
  }
}

const events = reader.getEvents(chosen);
reader.close();

const result = buildExport({
  sessionId: chosen,
  events,
  publicDir: resolve(REPO_ROOT, 'public/log'),
  docsDir: resolve(REPO_ROOT, 'docs'),
  delayS,
  grades,
  // Publisher marks already cached in DIR travel inside the file as data: URIs. Nothing is fetched here.
  ...(values.marks ? { marks: createMarkService({ dir: resolve(values.marks), fetch: () => Promise.reject(new Error('export never fetches')) }) } : {}),
});

const htmlPath = resolve(values.out ?? `${chosen}-log.html`);
const jsonPath = resolve(values.json ?? htmlPath.replace(/(\.html?)?$/, '.json'));
writeFileSync(htmlPath, result.html);
writeFileSync(jsonPath, `${JSON.stringify(result.json, null, 2)}\n`);

const p = result.json.projection;
const acc = result.json.methodology.accuracy;
console.log(`session     ${chosen}  "${p.title}"`);
console.log(`lines       ${p.counts.utterances}   rated ${p.counts.rated}   retracted ${p.counts.retracted}   checked-not-rated ${p.counts.unrated}`);
console.log(
  result.cut
    ? `cut         session still running: held back ${delayS}s, showing up to media time ${p.revealed_to?.toFixed(1) ?? 'n/a'}s`
    : 'cut         none (session ended, or --delay 0)',
);
console.log(
  acc
    ? `accuracy    ${acc.overall.claims_graded} claims graded (from ${gradesSource}); counts only, no notes`
    : 'accuracy    not yet measured (no grades included)',
);
console.log(`wrote       ${htmlPath}  (${Math.round(statSync(htmlPath).size / 1024)} KB)`);
console.log(`wrote       ${jsonPath}`);
