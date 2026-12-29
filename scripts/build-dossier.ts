// ── build-dossier ─────────────────────────────────────────────────────────────
//
// Owner-run, days before an event. Drafts a pre-debate dossier (see docs/PREP.md).
//
//   node --experimental-strip-types scripts/build-dossier.ts --help
//
//   # a scaffold: free, offline, no keys
//   node --experimental-strip-types scripts/build-dossier.ts \
//     --event-title "Example Debate" --event-date 2026-10-20 \
//     --moderator "Moderator" --participant "Jordan Avery:Avery" --participant "Riley Cho:Cho"
//
//   # a live draft: add --live to see the estimate; add --yes to run it (spends money)
//   node --env-file=.env --experimental-strip-types scripts/build-dossier.ts ... --live
//
// All logic lives in server/src/prep/cli.ts so it is tested without keys; this file only
// wires the real filesystem, environment and clients to it.

import { existsSync, writeFileSync } from 'node:fs';
import { AnthropicLlmClient } from '../server/src/llm/index.ts';
import { HttpPageFetcher } from '../server/src/prep/draft.ts';
import { runBuildDossier, type LiveKit } from '../server/src/prep/cli.ts';
import {
  NativeSearchRetriever,
  SerperRetriever,
  loadSourceBlocklist,
} from '../server/src/verdict/index.ts';

function makeLive(): LiveKit {
  if (!process.env['ANTHROPIC_API_KEY']) {
    throw new Error('--live needs ANTHROPIC_API_KEY (run with --env-file=.env). See .env.example.');
  }
  const llm = new AnthropicLlmClient({ maxRetries: 4 });
  const blocklist = loadSourceBlocklist();
  const serperKey = process.env['SERPER_API_KEY'];
  return serperKey
    ? { retriever: new SerperRetriever({ apiKey: serperKey, blocklist }), retrieverName: 'serper', llm, pages: new HttpPageFetcher() }
    : {
        retriever: new NativeSearchRetriever({ llm, blocklist }),
        retrieverName: 'native-web-search',
        llm,
        pages: new HttpPageFetcher(),
      };
}

const code = await runBuildDossier(process.argv.slice(2), {
  io: {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    exists: existsSync,
    write: (path, text) => writeFileSync(path, text, 'utf8'),
    now: () => new Date(),
  },
  makeLive,
});
process.exit(code);
