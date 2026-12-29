// ── Load a grading sheet's exported grades into the run's grading file ─────────
//
// The sheet (scripts/grade-sheet.ts) exports <session>-grades.json. This writes its
// marks into <run>-grades.db — the file beside the run's database that main.ts,
// serve-log.ts and export-log.ts already use — with log/grades.ts's GradeStore, keyed
// by the same claim ids as the log page. What the table cannot hold (the extra
// questions, not-rated claims, missed-claim flags, the overall comment) stays in the
// JSON, which is copied beside the grading file as <run>-grades.json.
//
//   node --experimental-strip-types scripts/import-grades.ts --db server/my-run.db --grades ~/Downloads/ses_...-grades.json
//
// The event log is opened read-only. Entries with nothing to say are skipped, never
// used to clear a mark already made on the log page.

import { parseArgs } from 'node:util';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { GradeStore } from '../server/src/log/grades.ts';
import { ReadOnlyEventLog } from '../server/src/log/reader.ts';
import { importGrades, parseGradesFile } from '../server/src/grading/import.ts';

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    grades: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log('usage: import-grades.ts --db RUN.db --grades GRADES.json [--out RUN-grades.db]');
  process.exit(0);
}

function fail(message: string): never {
  console.error(`import-grades: ${message}`);
  process.exit(1);
}

if (values.db === undefined) fail('--db is required');
if (values.grades === undefined) fail('--grades is required');
const dbPath = resolve(values.db);
const jsonPath = resolve(values.grades);
if (!existsSync(dbPath)) fail(`no database at ${dbPath}`);
if (!existsSync(jsonPath)) fail(`no grades file at ${jsonPath}`);

let raw: unknown;
try {
  raw = JSON.parse(readFileSync(jsonPath, 'utf8'));
} catch (e) {
  fail(`${jsonPath} is not JSON: ${(e as Error).message}`);
}
const sessionId = (raw as { session_id?: unknown } | null)?.session_id;
if (typeof sessionId !== 'string') fail(`${jsonPath} names no session`);

const reader = new ReadOnlyEventLog(dbPath);
if (!reader.listSessions().some((s) => s.session_id === sessionId)) fail(`no session ${sessionId} in ${dbPath}`);
const events = reader.getEvents(sessionId);
reader.close();

let file;
try {
  file = parseGradesFile(raw, sessionId);
} catch (e) {
  fail((e as Error).message);
}

const gradesPath = resolve(values.out ?? dbPath.replace(/(\.db)?$/, '-grades.db'));
const copyPath = gradesPath.replace(/(\.db)?$/, '.json');
const store = new GradeStore(gradesPath);
const result = importGrades(store, sessionId, events, file);
store.close();
if (copyPath !== jsonPath) copyFileSync(jsonPath, copyPath);

console.log(`session     ${sessionId}`);
console.log(`saved       ${result.saved.length} rated claims to ${gradesPath}`);
if (result.skipped.length) console.log(`skipped     ${result.skipped.length} with nothing the table holds`);
if (result.truncated.length) console.log(`truncated   ${result.truncated.length} notes to fit the log page (full text in the JSON)`);
if (result.unknown.length) console.log(`unknown     ${result.unknown.length} ids not rated in this session: ${result.unknown.join(', ')}`);
console.log(`json only   ${result.unrated} not-rated grades, ${result.missed} missed-claim flags, overall comment`);
console.log(`copied      ${copyPath}`);
