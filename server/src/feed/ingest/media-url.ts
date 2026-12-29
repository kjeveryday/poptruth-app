// ── Media input resolution ────────────────────────────────────────────────────
//
// `--source url --url <X>`: X is one of
//
//   - a local media file            → handed to ffmpeg as-is (finite; useful for
//                                     rehearsing the whole delayed-video chain)
//   - a direct media URL            → HLS .m3u8, RTMP, RTSP, SRT, a plain HTTP file
//   - a watch page (YouTube, Twitch) → not playable by ffmpeg; resolved to a direct
//                                     media URL by `yt-dlp -g` or
//                                     `streamlink --stream-url`, whichever is
//                                     installed and suits the site
//
// Resolution happens on EVERY (re)connect, not once. Resolved YouTube/Twitch URLs
// are signed and expire, so remembering the first one would turn a recoverable
// dropout into a permanent one.
//
// The input is validated before it is ever placed in an argv (no shell is involved,
// but a value starting with "-" would still be read as a flag by yt-dlp/ffmpeg).
//
// Non-goals: no cookies / logins / age-gate handling, no quality picker, no
// multi-line (separate audio and video) results — those are reported, not guessed.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export type MediaInputKind = 'file' | 'direct' | 'watch-page';
export type ResolverTool = 'yt-dlp' | 'streamlink';

export class MediaInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaInputError';
  }
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface MediaInputDeps {
  exists?: (path: string) => boolean;
  /** True if `tool` can be executed. Defaults to probing `<tool> --version`. */
  hasTool?: (tool: ResolverTool) => Promise<boolean>;
  run?: (command: string, args: string[], timeoutMs: number) => Promise<RunResult>;
}

export interface MediaInputPlan {
  kind: MediaInputKind;
  /** What the operator typed. */
  input: string;
  /** Which tool will resolve it, for watch pages. */
  resolver?: ResolverTool;
  /** True when ffmpeg exiting cleanly means "the media ended" (a file), not "the stream dropped". */
  finite: boolean;
  /** True for http(s) inputs, where ffmpeg's `-reconnect*` input options apply. */
  httpReconnect: boolean;
  /** The URL or path to give ffmpeg right now. Re-runs the resolver for watch pages. */
  resolve(): Promise<string>;
}

// ── Classification ────────────────────────────────────────────────────────────

const WATCH_HOSTS: ReadonlyArray<{ suffix: string; prefer: ResolverTool[] }> = [
  { suffix: 'youtube.com', prefer: ['yt-dlp', 'streamlink'] },
  { suffix: 'youtu.be', prefer: ['yt-dlp', 'streamlink'] },
  { suffix: 'twitch.tv', prefer: ['streamlink', 'yt-dlp'] },
];

const DIRECT_PROTOCOLS = new Set(['http:', 'https:', 'rtmp:', 'rtmps:', 'rtsp:', 'srt:', 'udp:', 'tcp:']);

/** Extensions that name a finite file rather than a live feed. */
const FINITE_EXTENSIONS = new Set([
  '.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.ts',
  '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus',
]);

function extensionOf(path: string): string {
  const clean = path.split(/[?#]/)[0] ?? '';
  const dot = clean.lastIndexOf('.');
  return dot === -1 ? '' : clean.slice(dot).toLowerCase();
}

const INSTALL_HINT =
  'Install one of them and retry: `brew install yt-dlp` (YouTube) or ' +
  '`brew install streamlink` (Twitch), or pass a direct media URL (.m3u8 / rtmp://).';

// ── Process helpers ───────────────────────────────────────────────────────────

const defaultRun = (command: string, args: string[], timeoutMs: number): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

async function defaultHasTool(tool: ResolverTool, run: NonNullable<MediaInputDeps['run']>): Promise<boolean> {
  try {
    const { code } = await run(tool, ['--version'], 10_000);
    return code === 0;
  } catch {
    return false; // ENOENT: not installed
  }
}

const RESOLVE_TIMEOUT_MS = 45_000;

function resolverCommand(tool: ResolverTool, url: string): { command: string; args: string[] } {
  return tool === 'yt-dlp'
    ? // `best[...]` selects a single pre-muxed format, so exactly one URL comes back;
      // the DASH-style separate video+audio pair would need two ffmpeg inputs.
      { command: 'yt-dlp', args: ['-g', '--no-playlist', '-f', 'best[height<=1080]/best', url] }
    : { command: 'streamlink', args: ['--stream-url', url, 'best'] };
}

// ── Plan ──────────────────────────────────────────────────────────────────────

/**
 * Classifies `input` and, for a watch page, checks a resolver is installed. Does NOT
 * touch the network: that happens in `plan.resolve()`. Throws MediaInputError with a
 * message that names what to install, so it can be shown to the operator verbatim.
 */
export async function planMediaInput(input: string, deps: MediaInputDeps = {}): Promise<MediaInputPlan> {
  const exists = deps.exists ?? existsSync;
  const run = deps.run ?? defaultRun;
  const hasTool = deps.hasTool ?? ((tool) => defaultHasTool(tool, run));

  const trimmed = input.trim();
  if (trimmed === '') throw new MediaInputError('--url is empty');
  if (trimmed.startsWith('-')) {
    throw new MediaInputError(`--url must not start with "-" (would be read as a flag): "${trimmed}"`);
  }

  if (exists(trimmed)) {
    return {
      kind: 'file',
      input: trimmed,
      finite: true,
      httpReconnect: false,
      resolve: async () => trimmed,
    };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new MediaInputError(
      `--url "${trimmed}" is neither an existing file nor a URL (expected http(s)://, rtmp://, …).`,
    );
  }

  const host = url.hostname.toLowerCase();
  const watch = WATCH_HOSTS.find((h) => host === h.suffix || host.endsWith(`.${h.suffix}`));

  if (watch) {
    let chosen: ResolverTool | undefined;
    for (const tool of watch.prefer) {
      if (await hasTool(tool)) {
        chosen = tool;
        break;
      }
    }
    if (!chosen) {
      throw new MediaInputError(
        `${host} is a watch page, not a media stream, and neither yt-dlp nor streamlink is installed. ${INSTALL_HINT}`,
      );
    }
    const tool = chosen;
    return {
      kind: 'watch-page',
      input: trimmed,
      resolver: tool,
      finite: false,
      httpReconnect: true,
      resolve: () => resolveWatchPage(tool, trimmed, run),
    };
  }

  if (!DIRECT_PROTOCOLS.has(url.protocol)) {
    throw new MediaInputError(`--url protocol "${url.protocol}" is not supported (use http(s), rtmp(s), rtsp, srt).`);
  }

  const httpish = url.protocol === 'http:' || url.protocol === 'https:';
  const finite = httpish && FINITE_EXTENSIONS.has(extensionOf(url.pathname));
  return {
    kind: 'direct',
    input: trimmed,
    finite,
    httpReconnect: httpish && !finite,
    resolve: async () => trimmed,
  };
}

async function resolveWatchPage(
  tool: ResolverTool,
  url: string,
  run: NonNullable<MediaInputDeps['run']>,
): Promise<string> {
  const { command, args } = resolverCommand(tool, url);
  let result: RunResult;
  try {
    result = await run(command, args, RESOLVE_TIMEOUT_MS);
  } catch (err) {
    throw new MediaInputError(`${command} could not be run: ${(err as Error).message}`);
  }
  const lines = result.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (result.code !== 0 || lines.length === 0) {
    const why = result.stderr.trim().split(/\r?\n/).slice(-2).join(' ') || `exit code ${result.code}`;
    throw new MediaInputError(
      `${command} could not resolve ${url} (is the stream live, and public?): ${why}`,
    );
  }
  if (lines.length > 1) {
    throw new MediaInputError(
      `${command} returned ${lines.length} URLs (separate audio and video) for ${url}; ` +
        `only single-URL streams are supported. Pass a direct .m3u8 URL instead.`,
    );
  }
  const resolved = lines[0]!;
  if (!/^https?:\/\//i.test(resolved)) {
    throw new MediaInputError(`${command} returned something that is not an http(s) URL for ${url}`);
  }
  return resolved;
}
