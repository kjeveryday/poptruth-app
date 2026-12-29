// ── Serve the Sources page without running the pipeline ───────────────────────
//
// For editing the source lists between shows: the same page the control server mounts at
// /sources/ during a session. It edits docs/source-blocklist.* and docs/source-allowlist.*,
// lists the operator's live blocks recorded in past runs as proposals, and builds the review
// queue from the run records in --records (default: server/, where runs write their *.db).
//
//   node --experimental-strip-types scripts/serve-sources.ts
//   node --experimental-strip-types scripts/serve-sources.ts --records server --port 7786
//
// Nothing is committed: each save answers with the diff and the git command to run.

import { parseArgs } from 'node:util';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSourcesRoutes } from '../server/src/sources/routes.ts';
import { createSourcesServer } from '../server/src/sources/server.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const { values } = parseArgs({
  options: {
    records: { type: 'string', default: resolve(REPO_ROOT, 'server') },
    port: { type: 'string', default: '7786' },
    host: { type: 'string', default: '127.0.0.1' },
  },
});

const port = Number.parseInt(values.port, 10);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be a port number, got "${values.port}"`);

const server = await createSourcesServer(createSourcesRoutes({ recordsDir: resolve(values.records) }), { port, hostname: values.host });

console.log(`\nsources   http://${server.hostname}:${server.port}/sources/`);
console.log(`records   ${resolve(values.records)}\n`);

const stop = async (): Promise<void> => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
