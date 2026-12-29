// ── One session, from the app's side ──────────────────────────────────────────
//
// Starts the pipeline (src/main.ts) as a child process with the options a person should not
// have to know, watches it, and turns it into a handful of facts the page can show. The
// pipeline is unchanged: whatever the app can do, the command line can do.
//
// One session at a time. The child gets the keys from the keys file explicitly: Node's
// --env-file lets a stale key in the shell win over the file, which is invisible and maddening.
//
// Non-goals: no queue, no scheduling, no remote control.

import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, writeFileSync, type WriteStream } from 'node:fs';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GradeStore } from '../log/grades.ts';
import { buildExport } from '../log/export.ts';
import { ReadOnlyEventLog } from '../log/reader.ts';
import { createMarkService } from '../marks/mark-service.ts';
import { noticeFor, scrub, spendIn, type Notice } from './notices.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(HERE, '../..');
const REPO_ROOT = resolve(SERVER_DIR, '..');

/** Seconds a recording's picture runs behind its analysis, so a card lands on its moment. */
export const RECORDING_DELAY_S = 45;
/** No speech for this long at the start is worth saying. */
const SILENT_START_S = 60;
const FORCE_AFTER_MS = 90_000;
const PCM_BYTES_PER_SECOND = 32_000;
/** A shared tab's sound may run this far behind before the gap is filled with silence. */
const GAP_S = 2;
const TAB_GONE_MS = 120_000;

/**
 * Model tokens a dollar buys, as the pipeline's cap counts them. MEASURED on one 18-minute run:
 * 1,347,185 capped tokens for an estimated $3.54, searches included. The cap is a seatbelt, not
 * a bill; the estimate on screen comes from the pipeline's own meter.
 */
export const CAP_TOKENS_PER_DOLLAR = 380_000;
/** The same run: $3.54 for 18 minutes. */
export const DOLLARS_PER_MINUTE = 0.2;

/** Lines worth showing if the pipeline exits without a known reason: its own refusals and uncaught errors. */
const FATAL = /^\[main\] (?:The |ANTHROPIC|--|could not start)|^(?:\w*Error|error): /;

export type Phase = 'idle' | 'starting' | 'running' | 'finishing' | 'done' | 'failed';

export interface StartOptions {
  title: string;
  roster: string;
  /** Converted sound of a recording, or null for a shared tab. */
  pcm: string | null;
  duration_s: number | null;
  /** Page-relative address of the recording's picture. */
  media_url: string | null;
  spend_limit_usd: number;
  approved_only: boolean;
  /** The day it was said, YYYY-MM-DD; empty for today. */
  event_date: string;
  local_outlets: readonly string[];
  env: Record<string, string>;
}

export interface SessionState {
  phase: Phase;
  title: string;
  kind: 'recording' | 'tab';
  /** File name of the record, without its extension: how the page names a past session. */
  run: string | null;
  media_url: string | null;
  duration_s: number | null;
  delay_s: number;
  /** Wall-clock ms of media time zero, once the sound is flowing. */
  started_at_ms: number | null;
  now_ms: number;
  accepting_audio: boolean;
  urls: { overlay: string; controls: string; log: string } | null;
  counts: { lines: number; rated: number; unrated: number; context: number; rhetoric: number };
  spend_usd: number | null;
  notices: Notice[];
  error: string | null;
  has_log: boolean;
}

export function buildArgs(o: StartOptions, db: string, ports: { overlay: number; controls: number; log: number }): string[] {
  return [
    '--asr', 'deepgram',
    ...(o.pcm === null ? ['--source', 'stdin', '--delay', '0'] : ['--audio', o.pcm, '--delay', String(RECORDING_DELAY_S)]),
    '--title', o.title,
    '--roster', o.roster,
    ...(o.event_date === '' ? [] : ['--event-date', o.event_date]),
    '--db', db,
    '--port', String(ports.overlay), '--control-port', String(ports.controls), '--log-port', String(ports.log),
    '--max-tokens', String(Math.max(50_000, Math.round(o.spend_limit_usd * CAP_TOKENS_PER_DOLLAR))),
    '--source-policy', o.approved_only ? 'allowlist' : 'blocklist',
    ...(o.approved_only && o.local_outlets.length > 0 ? ['--allow-domains', o.local_outlets.join(',')] : []),
  ];
}

/** The usual port when it is free (OBS keeps working between sessions), otherwise any free one. */
export function pickPort(preferred: number): Promise<number> {
  const attempt = (port: number): Promise<number | null> =>
    new Promise((done) => {
      const probe = createServer();
      probe.once('error', () => done(null));
      probe.listen(port, '127.0.0.1', () => {
        const got = (probe.address() as { port: number }).port;
        probe.close(() => done(got));
      });
    });
  return attempt(preferred).then(async (p) => p ?? (await attempt(0)) ?? Promise.reject(new Error('no free port')));
}

export function runName(title: string, at = new Date()): string {
  const slug = title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `${stamp}${slug === '' ? '' : `-${slug}`}`;
}

/** Writes the finished log as one page beside its record. Returns false when there is nothing to show. */
export function exportLog(sessionsDir: string, run: string): boolean {
  const db = join(sessionsDir, `${run}.db`);
  if (!existsSync(db)) return false;
  const reader = new ReadOnlyEventLog(db);
  try {
    const session = reader.listSessions().at(-1);
    if (!session) return false;
    const gradesPath = join(sessionsDir, `${run}-grades.db`);
    let grades: ReturnType<GradeStore['list']> | null = null;
    if (existsSync(gradesPath)) {
      const store = new GradeStore(gradesPath);
      grades = store.list(session.session_id);
      store.close();
    }
    const { html } = buildExport({
      sessionId: session.session_id,
      events: reader.getEvents(session.session_id),
      publicDir: join(REPO_ROOT, 'public/log'),
      docsDir: join(REPO_ROOT, 'docs'),
      delayS: 0,
      grades,
      marks: createMarkService({ dir: join(SERVER_DIR, '.cache/marks'), fetch: () => Promise.reject(new Error('export never fetches')) }),
    });
    writeFileSync(join(sessionsDir, `${run}.html`), html);
    return true;
  } finally {
    reader.close();
  }
}

export interface RunnerOptions {
  sessionsDir: string;
  /** Test seam: the program to run in place of the pipeline. */
  command?: { file: string; args: string[] };
}

export class SessionRunner {
  readonly #opts: RunnerOptions;
  #phase: Phase = 'idle';
  #start: StartOptions | null = null;
  #child: ChildProcess | null = null;
  #console: WriteStream | null = null;
  #run: string | null = null;
  #urls: SessionState['urls'] = null;
  #notices = new Map<string, Notice>();
  #spend: number | null = null;
  #error: string | null = null;
  #lastFatal: string | null = null;
  #startedAt: number | null = null;
  #acceptingAudio = false;
  #hasLog = false;
  #stopAsked = 0;
  #forceTimer: NodeJS.Timeout | null = null;
  #counts: SessionState['counts'] = { lines: 0, rated: 0, unrated: 0, context: 0, rhetoric: 0 };
  #countedAt = 0;
  /** Shared-tab sound: when it began and how much has been passed on, for filling gaps. */
  #tab: { began: number; bytes: number; heard: number; timer: NodeJS.Timeout } | null = null;

  constructor(opts: RunnerOptions) {
    this.#opts = opts;
  }

  get busy(): boolean {
    return this.#phase === 'starting' || this.#phase === 'running' || this.#phase === 'finishing';
  }

  async start(o: StartOptions): Promise<void> {
    if (this.busy) throw new Error('A session is already running.');
    this.#phase = 'starting';
    this.#start = o;
    this.#run = runName(o.title);
    this.#notices.clear();
    this.#spend = this.#error = this.#lastFatal = this.#startedAt = this.#urls = null;
    this.#acceptingAudio = this.#hasLog = false;
    this.#stopAsked = this.#countedAt = 0;
    this.#counts = { lines: 0, rated: 0, unrated: 0, context: 0, rhetoric: 0 };
    try {
      const overlay = await pickPort(7781);
      const controls = await pickPort(7782);
      const log = await pickPort(7784);
      this.#urls = {
        overlay: `http://127.0.0.1:${overlay}/`,
        controls: `http://127.0.0.1:${controls}/`,
        log: `http://127.0.0.1:${log}/log/`,
      };
      const db = join(this.#opts.sessionsDir, `${this.#run}.db`);
      const cmd = this.#opts.command ?? {
        file: process.execPath,
        args: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', join(SERVER_DIR, 'src/main.ts')],
      };
      const child = spawn(cmd.file, [...cmd.args, ...buildArgs(o, db, { overlay, controls, log })], {
        cwd: SERVER_DIR,
        env: { ...process.env, ...o.env, POPTRUTH_PARENT: String(process.pid) },
        stdio: ['pipe', 'pipe', 'pipe'],
        // Its own process group: Ctrl-C in the terminal reaches the app, and the app stops it once.
        detached: process.platform !== 'win32',
      });
      this.#child = child;
      this.#console = createWriteStream(join(this.#opts.sessionsDir, `${this.#run}.console.log`), { mode: 0o600 });
      const secrets = Object.values(o.env);
      for (const stream of [child.stdout!, child.stderr!]) this.#readLines(stream, secrets);
      // The pipe breaks when the session ends before the tab does. Expected, not an error.
      child.stdin!.on('error', () => {});
      if (o.pcm !== null) child.stdin!.end();
      child.once('error', (err) => {
        this.#lastFatal = err.message;
        this.#finish(1);
      });
      child.once('close', (code) => this.#finish(code ?? 1));
      if (process.platform === 'darwin' && child.pid !== undefined && this.#opts.command === undefined) {
        // An hour with nobody touching the keyboard is exactly when a laptop goes to sleep.
        spawn('caffeinate', ['-i', '-w', String(child.pid)], { stdio: 'ignore' }).on('error', () => {}).unref();
      }
    } catch (err) {
      this.#error = (err as Error).message;
      this.#phase = 'failed';
      throw err;
    }
  }

  #readLines(stream: NodeJS.ReadableStream, secrets: readonly string[]): void {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop()!;
      for (const raw of parts) this.#line(scrub(raw, secrets));
    });
    stream.on('end', () => {
      if (rest !== '') this.#line(scrub(rest, secrets));
    });
  }

  #line(line: string): void {
    this.#console?.write(`${line}\n`);
    this.#spend = spendIn(line) ?? this.#spend;
    if (line.includes('[main] ready for audio')) this.#acceptingAudio = true;
    if (line.includes('[main] shutting down')) {
      this.#phase = 'finishing';
      this.#acceptingAudio = false;
    }
    const notice = noticeFor(line);
    if (notice) this.#notices.set(notice.id, notice);
    if (FATAL.test(line)) this.#lastFatal = line.replace(/^\[main\] /, '');
  }

  /** Sound from a shared tab. Dropped until the pipeline is ready, so it never starts behind. */
  writeAudio(chunk: Buffer): boolean {
    if (!this.#acceptingAudio || !this.#child?.stdin?.writable) return false;
    const now = Date.now();
    this.#tab ??= { began: now, bytes: 0, heard: now, timer: setInterval(() => this.#fillGap(), 1000).unref() };
    this.#fillGap();
    this.#tab.heard = now;
    this.#tab.bytes += chunk.length;
    this.#child.stdin.write(chunk);
    return true;
  }

  /**
   * A paused or reloaded page sends nothing for a while. The pipeline's clock does not stop, so
   * the missing stretch goes in as silence: later lines keep their true times and the
   * transcription service, which hangs up on a quiet line, stays connected. A tab gone for
   * TAB_GONE_MS ends the session.
   */
  #fillGap(): void {
    const tab = this.#tab;
    if (!tab || !this.#acceptingAudio || !this.#child?.stdin?.writable) return;
    if (Date.now() - tab.heard > TAB_GONE_MS) return this.stop();
    const due = Math.floor(((Date.now() - tab.began) / 1000) * PCM_BYTES_PER_SECOND) & ~1;
    if (due - tab.bytes < GAP_S * PCM_BYTES_PER_SECOND) return;
    this.#child.stdin.write(Buffer.alloc(due - tab.bytes));
    tab.bytes = due;
  }

  /** First call: finish properly. Second call: stop waiting. */
  stop(): void {
    const child = this.#child;
    if (!child || !this.busy) return;
    this.#stopAsked++;
    this.#acceptingAudio = false;
    if (this.#phase !== 'starting') this.#phase = 'finishing';
    child.kill('SIGINT');
    this.#forceTimer ??= setTimeout(() => child.kill('SIGKILL'), FORCE_AFTER_MS + RECORDING_DELAY_S * 1000);
    this.#forceTimer.unref();
  }

  /** The app is going away without time to wait: ask the pipeline to finish by itself. */
  abandon(): void {
    this.#child?.kill('SIGINT');
  }

  /** Stops and waits. For the app's own exit. */
  async close(): Promise<void> {
    const child = this.#child;
    if (!child || !this.busy) return;
    const gone = new Promise<void>((done) => child.once('close', () => done()));
    this.stop();
    await gone;
  }

  #finish(code: number): void {
    if (this.#child === null) return;
    this.#child = null;
    this.#acceptingAudio = false;
    if (this.#tab) clearInterval(this.#tab.timer);
    this.#tab = null;
    if (this.#forceTimer) clearTimeout(this.#forceTimer);
    this.#forceTimer = null;
    this.#console?.end();
    this.#refreshCounts(true);
    // Whatever was recorded is worth having, however the session ended.
    if (this.#startedAt !== null) {
      try {
        this.#hasLog = exportLog(this.#opts.sessionsDir, this.#run!);
      } catch (err) {
        this.#notices.set('log', { id: 'log', level: 'warn', text: `The log page could not be written: ${(err as Error).message}` });
      }
    }
    if (code === 0 || (this.#stopAsked > 0 && this.#startedAt !== null)) {
      this.#phase = 'done';
      return;
    }
    this.#phase = 'failed';
    const known = [...this.#notices.values()].find((n) => n.level === 'stop');
    this.#error = known?.text ?? this.#lastFatal ?? 'It stopped without saying why. The console file in the sessions folder has the details.';
  }

  /** Counts from the record itself, read-only, at most every two seconds. */
  #refreshCounts(force = false): void {
    if (!force && Date.now() - this.#countedAt < 2000) return;
    this.#countedAt = Date.now();
    if (this.#run === null) return;
    const path = join(this.#opts.sessionsDir, `${this.#run}.db`);
    if (!existsSync(path)) return;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
      const rows = db.prepare('SELECT type, COUNT(*) AS n FROM events GROUP BY type').all() as unknown as Array<{ type: string; n: number }>;
      const n = (type: string): number => rows.find((r) => r.type === type)?.n ?? 0;
      this.#counts = {
        lines: n('utterance'), rated: n('verdict'), unrated: n('claim.unrated'),
        context: n('context.bubble'), rhetoric: n('rhetoric.finding'),
      };
      if (this.#startedAt === null && n('session.started') > 0) {
        const row = db.prepare("SELECT emitted_at FROM events WHERE type = 'session.started' LIMIT 1").get() as { emitted_at: string };
        this.#startedAt = Date.parse(row.emitted_at);
        if (this.#phase === 'starting') this.#phase = 'running';
      }
    } catch {
      // The pipeline is creating the file this moment. The next look will find it.
    } finally {
      db?.close();
    }
  }

  state(): SessionState {
    if (this.busy) this.#refreshCounts();
    const o = this.#start;
    const notices = [...this.#notices.values()];
    if (this.#phase === 'running' && this.#startedAt !== null && this.#counts.lines === 0 && Date.now() - this.#startedAt > SILENT_START_S * 1000) {
      notices.push({ id: 'silent', level: 'warn', text: o?.pcm === null ? 'No speech heard yet. Is the tab playing with its sound on?' : 'No speech heard yet.' });
    }
    return {
      phase: this.#phase,
      title: o?.title ?? '',
      kind: o !== null && o.pcm === null ? 'tab' : 'recording',
      run: this.#run,
      media_url: o?.media_url ?? null,
      duration_s: o?.duration_s ?? null,
      delay_s: o?.pcm === null ? 0 : RECORDING_DELAY_S,
      started_at_ms: this.#startedAt,
      now_ms: Date.now(),
      accepting_audio: this.#acceptingAudio,
      urls: this.busy ? this.#urls : null,
      counts: { ...this.#counts },
      spend_usd: this.#spend,
      notices,
      error: this.#error,
      has_log: this.#hasLog,
    };
  }
}
