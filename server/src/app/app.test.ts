// The app, with a stand-in for the pipeline and for both services: no key, no network, no cost.
// Every test uses its own temporary folder, so the real `.env` and `sessions/` are never touched.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cleanKey, plausibleKey, readEnvFile, writeEnvFile } from './env-file.ts';
import { checkDeepgram } from './keys.ts';
import { parseRange } from './media.ts';
import { noticeFor, scrub, spendIn } from './notices.ts';
import { findWavData, prepareRecording } from './recording.ts';
import { buildArgs, pickPort, runName, SessionRunner, type StartOptions } from './runner.ts';
import { createAppServer, type AppServer } from './server.ts';

const FAKE_KEY = 'test-anthropic-key-000';
const FAKE_DG = 'test-deepgram-key-000';
let root: string;
before(() => { root = mkdtempSync(join(tmpdir(), 'poptruth-app-')); });
after(() => rmSync(root, { recursive: true, force: true }));
const until = async (what: string, ok: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`never happened: ${what}`);
};

/** A quiet-start tone: 16-bit mono WAV at any rate, so the converter has something to do. */
function wav(path: string, seconds: number, amplitude = 8000, rate = 44_100): string {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amplitude * Math.sin(i / 20)), 44 + i * 2);
  writeFileSync(path, b);
  return path;
}

// ── Keys file ──

test('keys file: other lines survive, duplicates collapse, only the owner can read it', () => {
  const path = join(root, 'a.env');
  writeFileSync(path, '# mine\nTWITCH_CHANNEL=someone\nDEEPGRAM_API_KEY=old-old-old\nDEEPGRAM_API_KEY=older-older\n');
  writeEnvFile(path, { DEEPGRAM_API_KEY: FAKE_DG, ANTHROPIC_API_KEY: FAKE_KEY });
  assert.equal(readFileSync(path, 'utf8'), `# mine\nTWITCH_CHANNEL=someone\nDEEPGRAM_API_KEY=${FAKE_DG}\nANTHROPIC_API_KEY=${FAKE_KEY}\n`);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readEnvFile(path), { TWITCH_CHANNEL: 'someone', DEEPGRAM_API_KEY: FAKE_DG, ANTHROPIC_API_KEY: FAKE_KEY });
});

test('keys file: a value that could change the file is refused', () => {
  const path = join(root, 'b.env');
  assert.throws(() => writeEnvFile(path, { DEEPGRAM_API_KEY: 'abcdefgh\nEVIL=1' }));
  assert.equal(existsSync(path), false);
  assert.equal(plausibleKey('has space in it'), false);
  assert.equal(cleanKey(`  export ANTHROPIC_API_KEY="${FAKE_KEY}" `), FAKE_KEY);
});

test('Deepgram check: refused, fine, and unreachable are three different answers', async () => {
  const reply = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch;
  assert.equal((await checkDeepgram('k', reply(401))).ok, false);
  assert.deepEqual(await checkDeepgram('k', reply(200)), { ok: true });
  const down = await checkDeepgram('k', (async () => { throw new Error('offline'); }) as unknown as typeof fetch);
  assert.ok(down.ok && down.warning);
});

// ── Recordings ──

test('recordings: WAV data is found past other chunks, and a lying length is capped', () => {
  const b = Buffer.alloc(60);
  b.write('RIFF', 0); b.write('WAVE', 8); b.write('FLLR', 12); b.writeUInt32LE(8, 16); b.write('data', 28); b.writeUInt32LE(0xffffffff, 32);
  assert.deepEqual(findWavData(b, 100), { offset: 36, length: 64 });
  assert.throws(() => findWavData(Buffer.alloc(60), 60), /could not be read/);
});

test('recordings: converted on a Mac with nothing installed; silent, short and soundless files are refused', { skip: process.platform !== 'darwin' }, async () => {
  const ok = await prepareRecording(wav(join(root, 'tone.wav'), 12), join(root, 'tone.pcm'));
  assert.ok(Math.abs(ok.duration_s - 12) < 0.2);
  assert.ok(Math.abs(statSync(ok.path).size - 12 * 32_000) < 6400);
  assert.equal(existsSync(`${ok.path}.wav`), false);
  const bad: Array<[string, RegExp]> = [
    [wav(join(root, 'silent.wav'), 12, 0), /silent/],
    [wav(join(root, 'short.wav'), 2), /shorter than/],
  ];
  writeFileSync(join(root, 'notes.mp4'), 'not a video at all');
  bad.push([join(root, 'notes.mp4'), /cannot read|No sound/]);
  for (const [file, message] of bad) {
    await assert.rejects(prepareRecording(file, join(root, 'x.pcm')), message);
    assert.equal(existsSync(join(root, 'x.pcm')), false);
  }
});

test('recordings: byte ranges', () => {
  assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=10-500', 100), { start: 10, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange(undefined, 100), null);
});

// ── Console ──

test('console: the lines a person must act on become plain words, and keys never get through', () => {
  assert.equal(noticeFor('[llm] TOKEN CAP REACHED')?.id, 'cap');
  assert.equal(noticeFor('Your credit balance is too low to access the API')?.id, 'credit');
  assert.equal(noticeFor('[asr] degraded: closed (retry 1)')?.level, 'warn');
  assert.equal(noticeFor('[fast-pass] 99 claims extracted'), null);
  assert.equal(spendIn('[meter]   ESTIMATE ~$3.53 — price table'), 3.53);
  assert.equal(scrub(`bad key ${FAKE_KEY}!`, [FAKE_KEY, '']), 'bad key [key]!');
});

// ── Runner and server, with a stand-in pipeline ──

const FAKE_PIPELINE = `
import { DatabaseSync } from 'node:sqlite';
const a = process.argv; const arg = (n) => a[a.indexOf(n) + 1];
const mode = process.env.FAKE_MODE ?? 'ok';
if (mode === 'credit') { console.error('Your credit balance is too low to access the Anthropic API. key ' + process.env.ANTHROPIC_API_KEY); process.exit(1); }
const db = new DatabaseSync(arg('--db'));
db.exec('CREATE TABLE events (id TEXT, session_id TEXT, type TEXT, seq INTEGER, emitted_at TEXT, media_ts REAL, v INTEGER, payload_json TEXT)');
let seq = 0;
const put = (type, p) => db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,1,?)').run('e' + ++seq, 'ses_t', type, seq, new Date().toISOString(), 0, JSON.stringify(p));
put('session.created', { title: arg('--title'), source_type: 'stdin', language: 'en', roster: [], delay_s: 0 });
put('session.started', { started_at: new Date().toISOString(), source_type: 'stdin' });
console.log('[meter]   ESTIMATE ~$0.12 — x');
if (arg('--source') === 'stdin') { let n = 0; process.stdin.on('data', (d) => { n += d.length; console.log('heard ' + n); }); console.log('[main] ready for audio'); }
let stopping = false;
const stop = () => { if (stopping) return; stopping = true; console.log('[main] shutting down (operator_stop)'); setTimeout(() => process.exit(0), 50); };
process.on('SIGINT', stop);
setInterval(() => {}, 1000);
`;

interface Rig { app: AppServer; dir: string; env: string; call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any }> }

async function rig(name: string, opts: { deepgramOk?: boolean; keys?: boolean } = {}): Promise<Rig> {
  const dir = join(root, name);
  mkdirSync(dir);
  const fake = join(dir, 'pipeline.mjs');
  writeFileSync(fake, FAKE_PIPELINE);
  const env = join(dir, '.env');
  if (opts.keys !== false) writeEnvFile(env, { ANTHROPIC_API_KEY: FAKE_KEY, DEEPGRAM_API_KEY: FAKE_DG });
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(sessionsDir);
  const app = await createAppServer({
    port: 0, envPath: env, sessionsDir,
    runner: new SessionRunner({ sessionsDir, command: { file: process.execPath, args: ['--disable-warning=ExperimentalWarning', fake] } }),
    check: {
      anthropic: async (_k, w) => (w === '' ? { ok: false, needs_workspace: true, message: 'needs a workspace' } : { ok: true }),
      deepgram: async () => (opts.deepgramOk === false ? { ok: false, message: 'Deepgram does not accept this key.' } : { ok: true }),
    },
  });
  // node:http and not fetch: fetch will not send a false Host or Origin, which is what is tested.
  const call: Rig['call'] = (method, path, body, headers = {}) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port: app.port, method, path, headers: { 'x-poptruth': '1', ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try { parsed = JSON.parse(text); } catch { /* a page */ }
          done({ status: res.statusCode!, body: parsed });
        });
      });
      req.on('error', fail);
      req.end(body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
  return { app, dir, env, call };
}

test('server: answers only this computer, and only its own page can change anything', async (t) => {
  const r = await rig('guard');
  t.after(() => r.app.close());
  assert.equal((await r.call('GET', '/api/state', undefined, { host: 'evil.example' })).status, 403);
  assert.equal((await r.call('POST', '/api/stop', {}, { 'x-poptruth': '' })).status, 403);
  assert.equal((await r.call('POST', '/api/stop', {}, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await r.call('POST', '/api/stop', {}, { origin: `http://127.0.0.1:${r.app.port}` })).status, 200);
  for (const path of ['/runs/..%2f..%2f.env', '/media/../.env', '/.env', '/api/nothing']) {
    assert.equal((await r.call('GET', path)).status, 404, path);
  }
});

test('server: keys are checked, saved and never given back', async (t) => {
  const r = await rig('keys', { keys: false });
  t.after(() => r.app.close());
  const first = await r.call('POST', '/api/keys', { anthropic: FAKE_KEY, deepgram: FAKE_DG });
  assert.equal(first.body.results.anthropic.needs_workspace, true);
  assert.deepEqual([first.body.keys.anthropic, first.body.keys.deepgram], [false, true]);
  const second = await r.call('POST', '/api/keys', { anthropic: FAKE_KEY, workspace: 'wrkspc_test0000' });
  assert.equal(second.body.keys.anthropic, true);
  const everything = JSON.stringify([first.body, second.body, (await r.call('GET', '/api/state')).body]);
  assert.ok(!everything.includes(FAKE_KEY) && !everything.includes(FAKE_DG));
  assert.equal(readEnvFile(r.env)['ANTHROPIC_WORKSPACE_ID'], 'wrkspc_test0000');
});

test('server: a start that cannot work is refused with the reason', async (t) => {
  const none = await rig('nokeys', { keys: false });
  const bad = await rig('badkey', { deepgramOk: false });
  t.after(() => Promise.all([none.app.close(), bad.app.close()]));
  const body = { title: 'T', spend_limit_usd: 5 };
  assert.equal((await none.call('POST', '/api/start', body)).body.needs_keys, true);
  assert.match((await bad.call('POST', '/api/start', body)).body.error, /Deepgram does not accept/);
  assert.match((await bad.call('POST', '/api/start', { ...body, spend_limit_usd: 0 })).body.error, /spend limit/);
  assert.match((await bad.call('POST', '/api/start', { ...body, event_date: '2999-01-01' })).body.error, /date/);
  assert.match((await bad.call('POST', '/api/start', { ...body, local_outlets: 'com' })).body.error, /example\.com/);
  assert.match((await bad.call('POST', '/api/start', { ...body, local_outlets: 'not a site!' })).body.error, /example\.com/);
  assert.equal((await bad.call('POST', '/api/start', { ...body, media: 'gone' })).status, 404);
  assert.equal(bad.app.runner.state().phase, 'idle');
});

test('a tab session: sound reaches the pipeline, a second start is refused, stopping leaves a log', async (t) => {
  const r = await rig('tab');
  t.after(() => r.app.close());
  const start = { title: 'Harbor City, "Mayor"', participants: ['Jordan Avery'], spend_limit_usd: 5 };
  assert.equal((await r.call('POST', '/api/audio', Buffer.alloc(320))).status, 409, 'nothing is listening yet');
  assert.equal((await r.call('POST', '/api/start', start)).status, 200);
  assert.equal((await r.call('POST', '/api/start', start)).status, 409);
  assert.equal((await r.call('POST', '/api/keys', { deepgram: FAKE_DG })).status, 409);
  await until('ready', () => r.app.runner.state().accepting_audio && r.app.runner.state().phase === 'running');
  assert.equal((await r.call('POST', '/api/audio', Buffer.alloc(8000))).status, 204);
  const consoleFile = join(r.dir, 'sessions', `${r.app.runner.state().run}.console.log`);
  await until('heard', () => /heard 8000/.test(readFileSync(consoleFile, 'utf8')));
  await r.call('POST', '/api/stop');
  await until('done', () => r.app.runner.state().phase === 'done');
  const s = (await r.call('GET', '/api/state')).body;
  assert.equal(s.session.spend_usd, 0.12);
  assert.equal(s.session.has_log, true);
  assert.equal(s.runs[0].title, start.title);
  assert.match((await r.call('GET', `/runs/${s.session.run}`)).body, /<html/);
});

test('a session that fails says why, in plain words, without the key', async () => {
  const dir = join(root, 'fails');
  mkdirSync(dir);
  const fake = join(dir, 'pipeline.mjs');
  writeFileSync(fake, FAKE_PIPELINE);
  const runner = new SessionRunner({ sessionsDir: dir, command: { file: process.execPath, args: ['--disable-warning=ExperimentalWarning', fake] } });
  await runner.start({ ...OPTIONS, env: { FAKE_MODE: 'credit', ANTHROPIC_API_KEY: FAKE_KEY } });
  await until('failed', () => runner.state().phase === 'failed');
  assert.match(runner.state().error!, /out of credit/);
  assert.equal(runner.state().has_log, false);
  await until('console written', () => readFileSync(join(dir, `${runner.state().run}.console.log`), 'utf8').includes('[key]'));
  assert.equal(runner.busy, false, 'another can be started');
});

test('an uploaded recording can be listed, played in part and removed', { skip: process.platform !== 'darwin' }, async (t) => {
  const r = await rig('media');
  t.after(() => r.app.close());
  const file = readFileSync(wav(join(root, 'talk.wav'), 11));
  const added = await r.call('POST', '/api/media?name=My%20talk.wav', file);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const id = added.body.item.id;
  assert.equal((await r.call('GET', '/api/state')).body.media[0].name, 'My talk.wav');
  assert.equal((await r.call('GET', `/media/${id}`, undefined, { range: 'bytes=0-9' })).status, 206);
  assert.equal((await r.call('POST', '/api/media?name=x.mp4', Buffer.from('nope'))).status, 422);
  assert.equal((await r.call('GET', '/api/state')).body.media.length, 1, 'a failed upload leaves nothing');
  assert.equal((await r.call('DELETE', `/api/media/${id}`)).body.media.length, 0);
});

const OPTIONS: StartOptions = {
  title: 'T', roster: 'Moderator:moderator', pcm: null, duration_s: null, media_url: null,
  spend_limit_usd: 10, approved_only: true, event_date: '2024-09-10', local_outlets: ['harbor.example'], env: {},
};

test('options become the pipeline\'s own flags, and the pipeline accepts them', async () => {
  // Free ports: a real session may be running on the usual ones.
  const ports = { overlay: await pickPort(0), controls: await pickPort(0), log: await pickPort(0) };
  const pcm = join(root, 'dry.pcm');
  writeFileSync(pcm, Buffer.alloc(32_000));
  const rec = buildArgs({ ...OPTIONS, pcm }, join(root, 'dry.db'), ports);
  assert.equal(rec[rec.indexOf('--delay') + 1], '45');
  assert.equal(rec[rec.indexOf('--event-date') + 1], '2024-09-10');
  assert.equal(rec[rec.indexOf('--allow-domains') + 1], 'harbor.example');
  const wide = buildArgs({ ...OPTIONS, approved_only: false }, 'x.db', ports);
  assert.ok(wide.includes('blocklist') && !wide.includes('--allow-domains') && wide.includes('stdin'));
  for (const args of [rec, buildArgs(OPTIONS, join(root, 'dry2.db'), ports)]) {
    const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'src/main.ts', ...args, '--dry'], {
      encoding: 'utf8', cwd: join(import.meta.dirname, '../..'), env: { ...process.env, ANTHROPIC_API_KEY: FAKE_KEY, DEEPGRAM_API_KEY: FAKE_DG },
    });
    assert.match(out, /ALLOWLIST mode/);
  }
});

test('a run is named for its time and title, safely', () => {
  assert.equal(runName('Harbor City / Mayor: "Final"!', new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02-030405-harbor-city-mayor-final');
  assert.equal(runName('討論', new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02-030405');
});
