// ── Serve the log page for a session database, without running the pipeline ───
//
// For reviewing and grading a past run, or watching one from another process: it
// opens the database read-only and serves the same page main.ts serves, with the
// same operator view (/log/) and public view (/log/public/). Grades are written to
// <db>-grades.db, the same file main.ts uses, never to the event log.
//
//   node --experimental-strip-types scripts/serve-log.ts --db server/intruth-session.db
//   node --experimental-strip-types scripts/serve-log.ts --db other.db --session ses_01J... --port 7790
//   node --experimental-strip-types scripts/serve-log.ts --db server/intruth-session.db --marks /tmp/marks
//
// Default port is 7785 so it can run beside a live pipeline's log page on 7784.

import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GradeStore } from '../server/src/log/grades.ts';
import { LogHub } from '../server/src/log/hub.ts';
import { ReadOnlyEventLog } from '../server/src/log/reader.ts';
import { DEFAULT_DELAY_S } from '../server/src/log/reveal.ts';
import { createLogServer } from '../server/src/log/server.ts';
import { createMarkService } from '../server/src/marks/mark-service.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const { values } = parseArgs({
  options: {
    db: { type: 'string', default: resolve(REPO_ROOT, 'server/intruth-session.db') },
    session: { type: 'string' },
    port: { type: 'string', default: '7785' },
    host: { type: 'string', default: '127.0.0.1' },
    delay: { type: 'string', default: String(DEFAULT_DELAY_S) },
    grades: { type: 'string' },
    marks: { type: 'string' },
  },
});

const dbPath = resolve(values.db);
if (!existsSync(dbPath)) {
  console.error(`serve-log: no database at ${dbPath} (use --db)`);
  process.exit(1);
}

const reader = new ReadOnlyEventLog(dbPath);
const sessions = reader.listSessions();
if (sessions.length === 0) {
  console.error(`serve-log: ${dbPath} has no sessions`);
  process.exit(1);
}
const sessionId = values.session ?? sessions[sessions.length - 1]!.session_id;
if (!sessions.some((s) => s.session_id === sessionId)) {
  console.error(`serve-log: no session ${sessionId}; sessions here: ${sessions.map((s) => s.session_id).join(', ')}`);
  process.exit(1);
}

const delayS = Number.parseFloat(values.delay);
const port = Number.parseInt(values.port, 10);
if (!Number.isFinite(delayS) || delayS < 0) throw new Error(`--delay must be seconds, got "${values.delay}"`);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be a port number, got "${values.port}"`);

const gradesPath = resolve(values.grades ?? dbPath.replace(/(\.db)?$/, '-grades.db'));
const grades = new GradeStore(gradesPath);

const hub = new LogHub({ source: reader, sessionId, delayS, onDefect: (d) => console.warn(d) });
hub.start();

const server = await createLogServer({
  hub,
  source: reader,
  grades,
  publicDir: resolve(REPO_ROOT, 'public/log'),
  docsDir: resolve(REPO_ROOT, 'docs'),
  listSessions: () => reader.listSessions(),
  // --marks DIR serves (and fetches into DIR) publisher marks at /log/marks/<host>; without it every chip keeps its monogram.
  ...(values.marks ? { marks: createMarkService({ dir: resolve(values.marks), onDefect: (d) => console.warn(d) }) } : {}),
  port,
  hostname: values.host,
  onDefect: (d) => console.warn(d),
});

console.log(`\nsession   ${sessionId}`);
console.log(`operator  http://${server.hostname}:${server.port}/log/        (everything, plus review marks)`);
console.log(`public    http://${server.hostname}:${server.port}/log/public/  (held back ${delayS}s)`);
console.log(`grades    ${gradesPath}\n`);

const stop = async (): Promise<void> => {
  hub.stop();
  await server.close();
  grades.close();
  reader.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
