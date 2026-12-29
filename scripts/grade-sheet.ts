// ── Write a grading sheet for a run: one self-contained HTML file ─────────────
//
// Reads a run's event log (read-only — safe while a pipeline is still writing) and
// writes one HTML file a person grades the run in: every rated claim with its
// transcript, receipts and panel, every claim checked and not rated, and the whole
// transcript for flagging claims the pipeline missed. Grades save in the browser and
// leave it through the sheet's Export grades button; scripts/import-grades.ts loads
// that file into the run's grading file.
//
//   node --experimental-strip-types scripts/grade-sheet.ts --db server/my-run.db --out sessions/my-run-grading.html
//   node --experimental-strip-types scripts/grade-sheet.ts --db server/my-run.db --list
//
// The sheet holds the transcript and claims about named people: write it somewhere
// gitignored (sessions/).

import { parseArgs } from 'node:util';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ReadOnlyEventLog } from '../server/src/log/reader.ts';
import { buildGradeSheet } from '../server/src/grading/sheet.ts';

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    out: { type: 'string' },
    session: { type: 'string' },
    list: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log('usage: grade-sheet.ts --db RUN.db --out FILE.html [--session ID] [--list]');
  process.exit(0);
}

function fail(message: string): never {
  console.error(`grade-sheet: ${message}`);
  process.exit(1);
}

if (values.db === undefined) fail('--db is required');
const dbPath = resolve(values.db);
if (!existsSync(dbPath)) fail(`no database at ${dbPath}`);

const reader = new ReadOnlyEventLog(dbPath);
const sessions = reader.listSessions();

if (values.list) {
  for (const s of sessions) {
    console.log(`${s.session_id}  ${s.ended ? 'ended  ' : 'running'}  ${String(s.event_count).padStart(6)} events  ${s.title}`);
  }
  if (sessions.length === 0) console.log('(no sessions in this database)');
  process.exit(0);
}

if (values.out === undefined) fail('--out is required');
if (sessions.length === 0) fail(`${dbPath} has no sessions`);
const chosen = values.session ?? sessions[sessions.length - 1]!.session_id;
if (!sessions.some((s) => s.session_id === chosen)) {
  fail(`no session ${chosen} in ${dbPath}; sessions here: ${sessions.map((s) => s.session_id).join(', ')}`);
}
if (values.session === undefined && sessions.length > 1) {
  console.log(`grade-sheet: ${sessions.length} sessions in this database; using the latest (${chosen}). --list shows them all.`);
}

const events = reader.getEvents(chosen);
reader.close();

const { html, data } = buildGradeSheet(chosen, events);
const outPath = resolve(values.out);
writeFileSync(outPath, html);

console.log(`session     ${chosen}`);
console.log(`items       ${data.counts.verdicts} rated   ${data.counts.unrated} not rated   ${data.counts.lines} transcript lines`);
console.log(`wrote       ${outPath}  (${Math.round(statSync(outPath).size / 1024)} KB)`);
