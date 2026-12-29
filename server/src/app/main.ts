// ── PopTruth, the app ─────────────────────────────────────────────────────────
//
// `npm start` (or a double-click on PopTruth.command) ends up here: open the page, and stay up
// until the window is closed. Everything else happens on the page.

import { spawn } from 'node:child_process';
import { createAppServer, type AppServer } from './server.ts';

const PORT = Number.parseInt(process.env['POPTRUTH_PORT'] ?? '7780', 10);
const TRIES = 10;

function openBrowser(url: string): void {
  if (process.argv.includes('--no-open')) return;
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore' }).on('error', () => {});
}

async function alreadyRunning(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1500) });
    return ((await r.json()) as { app?: string }).app === 'poptruth';
  } catch {
    return false;
  }
}

let app: AppServer | null = null;
for (let port = PORT; app === null; port++) {
  try {
    app = await createAppServer({ port });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= PORT + TRIES) throw err;
    if (await alreadyRunning(port)) {
      console.log(`PopTruth is already open at http://127.0.0.1:${port}/`);
      openBrowser(`http://127.0.0.1:${port}/`);
      process.exit(0);
    }
  }
}

const url = `http://127.0.0.1:${app.port}/`;
console.log(`\n  PopTruth is open at ${url}\n  Keep this window open. Close it, or press Ctrl-C, to quit.\n`);
openBrowser(url);

let leaving = false;
const running = app;
function leave(): void {
  if (leaving) {
    running.runner.abandon();
    process.exit(1);
  }
  leaving = true;
  if (running.runner.busy) console.log('  Finishing the session. Press Ctrl-C again to quit now.');
  // Only the session is worth waiting for: a browser tab holding a connection open is not.
  void running.runner.close().then(() => process.exit(0));
}
process.on('SIGINT', leave);
process.on('SIGTERM', leave);
// The window was closed: there is nobody to wait for. The session writes its record and ends.
process.on('SIGHUP', () => process.exit(0));
process.on('exit', () => running.runner.abandon());
