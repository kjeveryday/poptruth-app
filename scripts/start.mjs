// ── Start PopTruth ────────────────────────────────────────────────────────────
// `npm start`. Checks Node, installs the one dependency the first time, opens the app.
// Plain old JavaScript: it has to run on a Node too old for the rest, to say so.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const server = join(dirname(fileURLToPath(import.meta.url)), '..', 'server');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 6)) {
  console.error(`\n  PopTruth needs Node.js 22.6 or newer. This is ${process.versions.node}.\n  Get the current one at https://nodejs.org, then start again.\n`);
  process.exit(1);
}
if (!existsSync(join(server, 'node_modules', '@anthropic-ai', 'sdk', 'package.json'))) {
  console.log('\n  First start: installing. This takes about a minute.\n');
  const r = spawnSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: server, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error('\n  The install did not finish. Check the internet connection, then start again.\n');
    process.exit(1);
  }
}
const app = spawn(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', join(server, 'src', 'app', 'main.ts'), ...process.argv.slice(2)],
  { cwd: server, stdio: 'inherit' },
);
// Ctrl-C reaches the app directly; this process only waits for it.
for (const s of ['SIGINT']) process.on(s, () => {});
for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => app.kill(s));
app.on('close', (code) => process.exit(code ?? 0));
