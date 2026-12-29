// ── Regenerate server/fixtures/log/riverbend-debate.json ──────────────────────
//
// The fixture is the fictional demo debate from server/src/log/test-events.ts, written
// as { session_id, events } like the other fixtures in server/fixtures/record/. A test
// (server/src/log/fixture.test.ts) fails if the committed file drifts from the builder.
//
//   node --experimental-strip-types scripts/make-log-fixture.ts
//   node --experimental-strip-types scripts/make-log-fixture.ts --db /tmp/demo.db   (also load it into a database)
//   node --experimental-strip-types scripts/make-log-fixture.ts --gallery --db /tmp/gallery.db
//
// --gallery loads the richer demo (the same debate plus quotes with a highlighted figure,
// previous fact-checks, a standing FALSE, a split that aired normally, a background note
// about a speaker) into a database, for looking at the log page. It never touches the
// committed fixture, which is always the plain scenario.

import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteEventLogStore } from '../server/src/record/log-store.ts';
import { SESSION, buildGalleryScenario, buildScenario } from '../server/src/log/test-events.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { db: { type: 'string' }, gallery: { type: 'boolean', default: false } } });

const { events } = values.gallery ? buildGalleryScenario() : buildScenario();
if (!values.gallery) {
  const path = resolve(HERE, '../server/fixtures/log/riverbend-debate.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ session_id: SESSION, events }, null, 2)}\n`);
  console.log(`wrote ${path} (${events.length} events)`);
}

if (values.db) {
  const store = new SqliteEventLogStore(resolve(values.db));
  for (const e of events) store.append(e);
  store.close();
  console.log(`loaded into ${resolve(values.db)} as ${SESSION}${values.gallery ? ' (gallery)' : ''}`);
}
