// ── PopTruth — composition root ────────────────────────────────────────────────
//
// The single place the components are wired into a running session. Nothing here
// makes a judgment: what counts as a claim belongs to the verdict track, what airs
// belongs to the policy engine, and what gets pulled belongs to the operator. This
// file constructs, connects, and tears down.
//
// Rhetoric is ON (owner's decision, 2026-10-13, reversing MVP.md). It emits
// broadcast statements about how a named person argues and its precision has
// never been measured against a labelled corpus. What stands between it and the
// screen is the span gate and the pre-air hold. The thresholds are weaker than
// they look: only below 0.60 is a finding suppressed — 0.60–0.85 still airs,
// marked provisional.
// `--no-rhetoric` turns it off: the track is not constructed AND the policy
// switch is cleared, belt and braces.
//
// Twitch is CHAT ONLY, behind `--twitch` (needs TWITCH_OAUTH_TOKEN, TWITCH_CLIENT_ID and
// TWITCH_CHANNEL): `!sources <N>` and `!log`, answered only for cards the delayed audience
// has already seen (twitch/attach.ts). Polls (twitch/polls.ts) are NOT constructed. They now
// take policy-cleared output instead of raw `verdict` events, but nothing here has run
// against a real channel and polls need an Affiliate channel; wire them deliberately.
//
// Run:
//   node --env-file=../.env --experimental-strip-types src/main.ts --dry
//   node --env-file=../.env --experimental-strip-types src/main.ts
//   node --env-file=../.env --experimental-strip-types src/main.ts --asr deepgram --audio debate.pcm
//
// Live (docs/OBS-SETUP.md): `--source url --url <stream or watch page> --asr deepgram`
// pulls a livestream; `--source rtmp` waits for a publisher. Both default to a 45 s
// `--delay`, and the video is relayed delayed on the same ffmpeg process as the audio.

import { parseArgs } from 'node:util';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SessionBus } from './core/bus.ts';
import { WallMediaClock } from './core/clock.ts';
import { newId } from './core/ids.ts';
import { CardNumbering } from './core/card-number.ts';
import type { Envelope } from './core/envelope.ts';

import { FixtureAsrProvider } from './feed/asr/fixture.ts';
import { DeepgramProvider } from './feed/asr/deepgram.ts';
import { buildKeyterms, parseKeytermsFlag } from './feed/asr/keyterms.ts';
import { ExpectedTerms, RosterNameMatcher, parseAliasSpecs } from './feed/names.ts';
import { FileAudioSource } from './feed/ingest/file-source.ts';
import { StdinPcmSource } from './feed/ingest/stdin-source.ts';
import { DEFAULT_ROSTER_SPEC, parseRosterSpec } from './feed/roster.ts';
import { RosterSpeakerBinder } from './feed/speakers/binder.ts';
import { SpeakerCueEngine } from './feed/speakers/cues.ts';
import { UnconfirmedAttributionWatch } from './feed/speakers/unconfirmed.ts';
import { createConfidenceGate } from './feed/confidence/gate.ts';
import { TranscriptionPipeline } from './feed/pipeline.ts';
// ── Live sources and the delayed video relay ──
import { RtmpAudioSource } from './feed/ingest/rtmp-source.ts';
import { UrlAudioSource } from './feed/ingest/url-source.ts';
import { MediaInputError, planMediaInput, type MediaInputPlan } from './feed/ingest/media-url.ts';
import { StreamKeyRegistry } from './feed/ingest/stream-key.ts';
import { detectFfmpeg } from './feed/ingest/transcode.ts';
import { DelayedVideoRelay, serveDelayedVideo } from './feed/ingest/delay-relay.ts';
import { stopFeed } from './feed/index.ts';
import {
  FORCED_HARD_DEADLINE_MS,
  HARD_DEADLINE_MS,
  PRE_AIR_DRAIN_SLACK_MS,
  SHUTDOWN_DEADLINES_MS,
  SIGNAL_DEBOUNCE_MS,
  ShutdownGuard,
} from './shutdown.ts';
import type { AsrEvents, AsrProvider, AudioSource } from './feed/types.ts';

import {
  AnthropicLlmClient,
  DEFAULT_PRICES,
  MeteredLlmClient,
  applyPriceOverrides,
  checkAnthropicKey,
  checkModelAccess,
} from './llm/index.ts';
import {
  HaikuFastPass,
  FixtureRetriever,
  NativeSearchRetriever,
  SerperRetriever,
  SonnetVerificationPanel,
  SourcePolicy,
  SourceScreen,
  chooseRetriever,
  loadSourceAllowlist,
  loadSourceBlocklist,
  parseDeclaredDomains,
} from './verdict/index.ts';
import { VerdictTrack, type DuplicateChecker } from './verdict/track.ts';
import type { VerdictDefectSink } from './verdict/types.ts';
import {
  FixtureKnownClaimMatcher,
  GoogleKnownClaimMatcher,
  NullKnownClaimMatcher,
  type FactCheckLookupEvent,
  type KnownClaimMatcher,
} from './factcheck/index.ts';
import { loadDossier, UnvettedFactsError, type PreppedDossier } from './prep/dossier.ts';
import { DossierValidationError } from './prep/validate.ts';

import { attachContextTrack } from './context/attach.ts';
import { attachRhetoricTrack } from './rhetoric/attach.ts';

import { createPolicyEngine, DEFAULT_TRACK_POLICIES } from './producer/index.ts';
import { createOperatorConsole } from './producer/console.ts';
import { createSingleSessionControl } from './producer/single-session.ts';
import { createSceneControl } from './producer/scene.ts';
import { createControlServer, RESTART_EXIT_CODE } from './producer/control-server.ts';
import { LiveBlocks, recordRetrievals, withLiveBlocks } from './sources/live-blocks.ts';
import { isRecordName } from './sources/records.ts';
import { createSourcesRoutes } from './sources/routes.ts';
import { createOverlayComposer } from './overlay/composer.ts';
import { createOverlayServer } from './overlay/server.ts';
import { createMarkService } from './marks/mark-service.ts';
import { DedupIndexStore, RecordIngest, SqliteEventLogStore } from './record/index.ts';
import { createLogServer, GradeStore, LogHub } from './log/index.ts';
import { TwitchIrcHelixClient } from './twitch/client.ts';
import { TwitchChat } from './twitch/chat.ts';
import { AiredClaimIndexImpl } from './twitch/claims-index.ts';
import { attachClaimIndex } from './twitch/attach.ts';

// ── Paths ─────────────────────────────────────────────────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const DEFAULT_FIXTURE = resolve(HERE, '../fixtures/asr/debate-two-speaker.json');
const DEFAULT_PUBLIC_DIR = resolve(REPO_ROOT, 'public/overlay');
const LOG_PUBLIC_DIR = resolve(REPO_ROOT, 'public/log');
const DOCS_DIR = resolve(REPO_ROOT, 'docs');
const DEFAULT_DB = resolve(HERE, '../intruth-session.db');

// ── Roster ────────────────────────────────────────────────────────────────────
//
// `--roster "Moderator:moderator,Avery=Jordan Avery,Cho=Riley Cho"` (feed/roster.ts). The order
// is the first guess at who is who; the transcript or the producer confirms it, and a name that
// nothing has confirmed never airs. With no roster and no dossier everyone airs unnamed.

// ── Arguments ─────────────────────────────────────────────────────────────────

const { values } = parseArgs({
  options: {
    asr: { type: 'string', default: 'fixture' },
    fixture: { type: 'string', default: DEFAULT_FIXTURE },
    audio: { type: 'string' },
    // ── Live source + air delay (docs/OBS-SETUP.md) ──
    source: { type: 'string', default: 'file' },
    url: { type: 'string' },
    'rtmp-port': { type: 'string', default: '1935' },
    // Seconds the audience is behind the analysis. Default 45 for a live source,
    // 0 for a file (nothing delays a file's video, so holding cards would only
    // desynchronise them). 0 disables holding entirely.
    delay: { type: 'string' },
    'lead-in': { type: 'string', default: '0' },
    'relay-port': { type: 'string', default: '7783' },
    'no-relay': { type: 'boolean', default: false },
    'no-realtime': { type: 'boolean', default: false },
    // Treat a clean ffmpeg exit as "media ended" (a VOD playlist) rather than a drop.
    vod: { type: 'boolean', default: false },
    // Unset: Serper when SERPER_API_KEY is set, otherwise native web search (the banner says
    // which and why). `serper`, `native` and `fixture` force one.
    retriever: { type: 'string' },
    // ── Source policy (docs/source-blocklist.md, docs/source-allowlist.md) ──
    // `blocklist` (default): every source is usable unless the blocklist names it.
    // `allowlist`: a source must be on docs/source-allowlist.json (or declared below) AND not on
    // the blocklist. The list is a DRAFT until the owner approves it, so the default stays.
    'source-policy': { type: 'string', default: 'blocklist' },
    // Tier-4 additions for THIS event (allowlist mode): local papers of record, state and local
    // agencies. Comma-separated; subdomains match. Added to a dossier's source_policy.allowed_domains.
    'allow-domains': { type: 'string' },
    // Publishers with a stake in this event (either mode): marked `interested`, never the sole
    // basis of a receipt. Comma-separated. Added to a dossier's source_policy.interested_domains.
    'interested-domains': { type: 'string' },
    // Per-call deadline inside each retriever (the PRD's 6 s retrieval budget), and the
    // track's hard per-claim backstop after which the claim is dropped no_evidence. ms.
    // No fixed default: the two retrievers are not the same speed. Measured on real
    // calls 2026-10-13, the built-in search takes about 6.8 s, so a 6 s limit dropped
    // every claim. Serper keeps the PRD's 6 s / 8 s; the built-in search gets 12 s / 15 s.
    'retrieval-timeout': { type: 'string' },
    'retrieval-deadline': { type: 'string' },
    // The cost ESTIMATE's price table (llm/pricing.ts) is a dated placeholder, not the
    // provider's price list. `--price claude-sonnet-5=2,10` (USD per million tokens in,out;
    // repeatable) and `--search-price 10` (USD per 1,000 searches) override it.
    price: { type: 'string', multiple: true },
    'search-price': { type: 'string' },
    port: { type: 'string', default: '7781' },
    db: { type: 'string', default: DEFAULT_DB },
    title: { type: 'string', default: 'Debate' },
    'event-date': { type: 'string' },
    context: { type: 'boolean', default: true },
    'no-context': { type: 'boolean', default: false },
    'no-rhetoric': { type: 'boolean', default: false },
    hold: { type: 'boolean', default: true },
    'no-hold': { type: 'boolean', default: false },
    dry: { type: 'boolean', default: false },
    // A fixture replay has no "media ended" signal — FixtureAsrProvider schedules
    // its utterances and then simply stops. Without this the process idles forever
    // after the last one.
    'stop-after': { type: 'string' },
    roster: { type: 'string' },
    // Extra words to bias the ASR toward (place names, programmes, a candidate's slogan),
    // comma-separated. Roster names and a dossier's names/offices are added automatically.
    keyterms: { type: 'string' },
    // A spelling the ASR was seen to produce for a roster member, "Al Nour=Al-Noor"
    // (repeatable). Used for matching only; the transcript is never rewritten.
    alias: { type: 'string', multiple: true },
    // ── Pre-debate prep (docs/PREP.md) ──
    // A vetted dossier: gives the roster (unless --roster is given) and pre-vetted facts
    // for the context track. Refuses a file with unvetted facts unless --allow-unvetted,
    // which DROPS them (with a warning) — it never includes them.
    dossier: { type: 'string' },
    'allow-unvetted': { type: 'boolean', default: false },
    'control-port': { type: 'string', default: '7782' },
    'no-control': { type: 'boolean', default: false },
    // ── Log page (log/) ─────────────────────────────────────────────────────────
    // `delay` is the broadcast delay in seconds. The PUBLIC view of the log is held
    // back by it so a viewer is never ahead of the video; the operator view is not.
    // `delay` is declared once, above: the log's public view shares the overlay's delay.
    'log-port': { type: 'string', default: '7784' },
    'log-host': { type: 'string', default: '127.0.0.1' },
    'no-log': { type: 'boolean', default: false },
    // Where `!log` in Twitch chat points: the PUBLIC (delay-held) view of the log page,
    // reachable by viewers, e.g. https://your-host/log/public/. Unset: `!log` says the log
    // is not public yet.
    'public-log-url': { type: 'string' },
    // Twitch chat bot (chat only, no polls). Needs TWITCH_OAUTH_TOKEN, TWITCH_CLIENT_ID and
    // TWITCH_CHANNEL in the environment.
    twitch: { type: 'boolean', default: false },
    // Seatbelt. Roughly a short test run's worth; raise it deliberately for a
    // full event rather than removing it.
    'max-tokens': { type: 'string', default: '2000000' },
  },
});

const asrKind = values.asr === 'deepgram' ? 'deepgram' : 'fixture';
const contextEnabled = values.context && !values['no-context'];
const rhetoricEnabled = !values['no-rhetoric'];
const holdEnabled = values.hold && !values['no-hold'];
const port = Number.parseInt(values.port, 10);
const eventDate = values['event-date'] ?? new Date().toISOString().slice(0, 10);
const maxTokens = Number.parseInt(values['max-tokens'], 10);

if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
  throw new Error(`--max-tokens must be a positive integer, got "${values['max-tokens']}"`);
}
const slowRetriever =
  (values.retriever ?? ((process.env.SERPER_API_KEY ?? '') === '' ? 'native' : 'serper')) === 'native';
const retrievalTimeoutMs = Number.parseInt(values['retrieval-timeout'] ?? (slowRetriever ? '12000' : '6000'), 10);
const retrievalDeadlineMs = Number.parseInt(values['retrieval-deadline'] ?? (slowRetriever ? '15000' : '8000'), 10);
if (!Number.isInteger(retrievalTimeoutMs) || retrievalTimeoutMs <= 0) {
  throw new Error(`--retrieval-timeout must be a positive number of milliseconds, got "${values['retrieval-timeout']}"`);
}
if (!Number.isInteger(retrievalDeadlineMs) || retrievalDeadlineMs <= 0) {
  throw new Error(`--retrieval-deadline must be a positive number of milliseconds, got "${values['retrieval-deadline']}"`);
}
const prices = applyPriceOverrides(
  DEFAULT_PRICES,
  values.price ?? [],
  values['search-price'] === undefined ? undefined : Number.parseFloat(values['search-price']),
);

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`--port must be a valid port number, got "${values.port}"`);
}
const sourceKind = values.source;
if (sourceKind !== 'file' && sourceKind !== 'rtmp' && sourceKind !== 'url' && sourceKind !== 'stdin') {
  throw new Error(`--source must be file, rtmp, url or stdin, got "${sourceKind}"`);
}
if (asrKind === 'deepgram' && sourceKind === 'file' && values.audio === undefined) {
  throw new Error('--asr deepgram requires --audio <path to 16k mono PCM16> (or --source url|rtmp)');
}
if (sourceKind === 'url' && values.url === undefined) {
  throw new Error('--source url requires --url <media URL, YouTube/Twitch page, or file>');
}
const liveSource = sourceKind !== 'file';
/** Sources ffmpeg pulls. `stdin` is PCM someone else captured (feed/ingest/stdin-source.ts). */
const ffmpegSource = sourceKind === 'url' || sourceKind === 'rtmp';

// Seconds the audience is behind the analysis (air-timing.ts, delay-relay.ts).
const delayS = values.delay === undefined ? (ffmpegSource ? 45 : 0) : Number.parseFloat(values.delay);
if (!Number.isFinite(delayS) || delayS < 0) {
  throw new Error(`--delay must be a number of seconds >= 0 (0 disables), got "${values.delay}"`);
}
const leadInS = Number.parseFloat(values['lead-in']);
if (!Number.isFinite(leadInS)) {
  throw new Error(`--lead-in must be a number of seconds (negative shows cards earlier), got "${values['lead-in']}"`);
}
const relayPort = Number.parseInt(values['relay-port'], 10);
const rtmpPort = Number.parseInt(values['rtmp-port'], 10);
if (!Number.isInteger(relayPort) || relayPort < 0 || relayPort > 65535) {
  throw new Error(`--relay-port must be a valid port number, got "${values['relay-port']}"`);
}
if (!Number.isInteger(rtmpPort) || rtmpPort < 1 || rtmpPort > 65535) {
  throw new Error(`--rtmp-port must be a valid port number, got "${values['rtmp-port']}"`);
}
/** One ffmpeg process feeds both the analysis and the delayed video — see delay-relay.ts. */
const relayEnabled = ffmpegSource && delayS > 0 && !values['no-relay'];

/** A missing tool is an operator-fixable condition, not a stack trace. */
function failFast(message: string): never {
  console.error(`\n[main] ${message}\n`);
  process.exit(1);
}

// Checked before the record, the servers and the model client are built, so a missing
// install costs the operator nothing: no session row, no ports bound, no spend.
let urlPlan: MediaInputPlan | null = null;
if (sourceKind === 'url') {
  try {
    urlPlan = await planMediaInput(values.url!);
  } catch (err) {
    if (err instanceof MediaInputError) failFast(err.message);
    throw err;
  }
}
if (ffmpegSource && !values.dry && !(await detectFfmpeg()).available) {
  failFast(
    `--source ${sourceKind} needs ffmpeg, which is not installed or not on PATH. Install it with: brew install ffmpeg`,
  );
}
// One free request, before anything is bound, recorded or transcribed. A rejected key
// otherwise produces a session that looks alive and checks nothing.
if (!values.dry) {
  const keyCheck = await checkAnthropicKey();
  if (!keyCheck.ok && keyCheck.reason === 'rejected') {
    failFast(
      `The Anthropic API rejected ANTHROPIC_API_KEY (${keyCheck.detail}). Put a current key in .env and start again. Nothing was transcribed or recorded.`,
    );
  }
  if (!keyCheck.ok && keyCheck.reason === 'needs_workspace') {
    failFast(
      `ANTHROPIC_API_KEY is valid but is not tied to a workspace (${keyCheck.detail}). Set ANTHROPIC_WORKSPACE_ID in .env to the workspace ID from the Console (Settings -> Workspaces), or use a key created inside a workspace. Nothing was transcribed or recorded.`,
    );
  }
  if (!keyCheck.ok) console.warn(`[main] could not verify the Anthropic key before starting: ${keyCheck.detail}`);

  // The free check cannot see an empty balance. One real call, one output token.
  const access = await checkModelAccess();
  if (!access.ok && access.reason === 'no_credit') {
    failFast(
      `The Anthropic account behind ANTHROPIC_API_KEY cannot pay for model calls: "${access.detail}" Add credit in the Console (Plans & Billing) and start again. Nothing was transcribed or recorded.`,
    );
  }
  if (!access.ok && access.reason === 'refused') {
    failFast(`The Anthropic API refused a test model call (${access.detail}). Nothing was transcribed or recorded.`);
  }
  if (!access.ok) console.warn(`[main] could not confirm a model call would succeed: ${access.detail}`);
}
// Twitch: every missing piece named at once, before anything is bound or recorded. The
// token is read here and never printed.
const twitchEnv = {
  token: process.env['TWITCH_OAUTH_TOKEN'] ?? '',
  clientId: process.env['TWITCH_CLIENT_ID'] ?? '',
  channel: process.env['TWITCH_CHANNEL'] ?? '',
};
if (values.twitch) {
  const missing = (
    [
      ['TWITCH_OAUTH_TOKEN', twitchEnv.token],
      ['TWITCH_CLIENT_ID', twitchEnv.clientId],
      ['TWITCH_CHANNEL', twitchEnv.channel],
    ] as const
  )
    .filter(([, v]) => v === '')
    .map(([name]) => name);
  if (missing.length > 0) {
    failFast(`--twitch needs these set in the environment, and they are not: ${missing.join(', ')}. Add them to .env and run with --env-file=../.env.`);
  }
}
if (values['public-log-url'] !== undefined) {
  let ok = false;
  try {
    const u = new URL(values['public-log-url']);
    ok = u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    // falls through to the message below
  }
  if (!ok) failFast(`--public-log-url must be an http(s) URL, got "${values['public-log-url']}"`);
}
const logPort = Number.parseInt(values['log-port'], 10);
if (!Number.isInteger(logPort) || logPort < 0 || logPort > 65535) {
  throw new Error(`--log-port must be a valid port number, got "${values['log-port']}"`);
}

if (values['source-policy'] !== 'blocklist' && values['source-policy'] !== 'allowlist') {
  throw new Error(`--source-policy must be blocklist or allowlist, got "${values['source-policy']}"`);
}
const sourcePolicyMode: 'blocklist' | 'allowlist' = values['source-policy'];
if (sourcePolicyMode === 'blocklist' && values['allow-domains'] !== undefined) {
  throw new Error('--allow-domains only means something with --source-policy allowlist; it would be silently ignored.');
}

// ── Wiring ────────────────────────────────────────────────────────────────────

// Loaded early and deliberately allowed to throw: a session must never run with an
// unknown or empty source policy (CLAUDE.md non-negotiable 3). Its version goes into
// session.created so a past verdict stays judgeable against the policy that produced it.
//
// The operator's "block this domain now" (control page) sits on top of it for this process
// only: everything below that asks "is this blocked?" asks the wrapped list, and each block is
// recorded as `producer.source_blocked` (sources/live-blocks.ts). The file is never touched.
const fileBlocklist = loadSourceBlocklist();
const liveBlocks = new LiveBlocks(fileBlocklist, (payload) => bus.emit('producer.source_blocked', payload));
const blocklist = withLiveBlocks(fileBlocklist, liveBlocks);

// The dossier needs the blocklist (it removes blocked sources on load), and the roster
// may come from the dossier, so both sit between the blocklist and everything else.
// A dossier problem is something the operator fixes in a file, not a stack trace.
let dossier: PreppedDossier | null = null;
if (values.dossier !== undefined) {
  try {
    dossier = loadDossier(values.dossier, {
      blocklist,
      unvetted: values['allow-unvetted'] ? 'drop' : 'refuse',
    });
  } catch (err) {
    if (err instanceof UnvettedFactsError || err instanceof DossierValidationError) failFast(err.message);
    throw err;
  }
  for (const warning of dossier.warnings) console.warn(`[dossier] ${warning}`);
}

// The source policy: the blocklist, narrowed by the allowlist in allowlist mode. Declared
// domains come from the flag AND the dossier; neither replaces the other. An allowlist that
// will not load is the operator's file to fix, not a stack trace, and not a silent fallback to
// the blocklist (they asked for approved sources only).
const dossierPolicy = dossier?.dossier.source_policy;
const declaredAllowed = parseDeclaredDomains([
  ...parseDeclaredDomains(values['allow-domains']),
  ...(dossierPolicy?.allowed_domains ?? []),
]);
const declaredInterested = parseDeclaredDomains([
  ...parseDeclaredDomains(values['interested-domains']),
  ...(dossierPolicy?.interested_domains ?? []),
]);
let allowlist: ReturnType<typeof loadSourceAllowlist> | null = null;
if (sourcePolicyMode === 'allowlist') {
  try {
    allowlist = loadSourceAllowlist();
  } catch (err) {
    failFast((err as Error).message);
  }
}
if (sourcePolicyMode === 'blocklist' && (dossierPolicy?.allowed_domains?.length ?? 0) > 0) {
  console.warn('[policy] the dossier declares allowed_domains, which only apply with --source-policy allowlist; ignoring them.');
}
const sourcePolicy = new SourcePolicy(blocklist, allowlist, sourcePolicyMode === 'allowlist' ? declaredAllowed : []);

// --roster wins over the dossier, so a late roster correction never needs the file edited.
const ROSTER =
  values.roster !== undefined ? parseRosterSpec(values.roster) : dossier !== null ? dossier.roster() : parseRosterSpec(DEFAULT_ROSTER_SPEC);

if (dossier !== null && values.roster !== undefined) {
  // Dossier facts are keyed by roster id; --roster mints ids from names. A mismatch means
  // that person's facts are never offered, and nothing downstream would say so.
  const known = new Set(ROSTER.map((r) => r.id));
  for (const p of dossier.dossier.participants) {
    if (!known.has(p.roster_id)) {
      console.warn(`[dossier] ${p.name} (${p.roster_id}) is not in --roster, so their dossier facts will not be used`);
    }
  }
}

const clock = new WallMediaClock();
const sessionId = newId('session');
const bus = new SessionBus({ sessionId, clock });

// Record first, so it is subscribed before anything can emit.
const store = new SqliteEventLogStore(values.db);
const ingest = new RecordIngest(bus, store);
ingest.start();

const policy = createPolicyEngine(bus, {
  policies: { rhetoric: { ...DEFAULT_TRACK_POLICIES.rhetoric, enabled: rhetoricEnabled } },
  onDefect: (detail) => console.warn(`[policy] ${detail}`),
  // The same delay and lead-in the composer airs by: the hold is shortened to the time left
  // before a card's moment, so it can never be what makes a card late.
  airTiming: { delayS, leadInS },
  // A card pulled (or killed) while still queued for the delayed video was never seen:
  // the record says so. `composer` is constructed below; this is only called later.
  awaitingAir: (id) => composer.isWaiting(id),
  // The pre-air hold is on by default and holds high-risk items only — a FALSE
  // verdict naming a person. It is a veto window, not an approval gate: nothing
  // waits on a person and the hold expires on its own.
  ...(holdEnabled ? {} : { hold: { shouldHold: () => false } }),
});

// ONE card numbering for the process: the overlay card, the log page (which recomputes it
// from the record by the same rule) and, when Twitch is wired, the chat bot's claim index
// (pass this to `new AiredClaimIndexImpl(cardNumbering)`).
const cardNumbering = new CardNumbering();

// Publisher marks: each source's own favicon, fetched once in the background and served
// from the overlay and log servers. Never contacted for a host on the source blocklist.
const marks = createMarkService({
  dir: resolve(REPO_ROOT, 'server/.cache/marks'),
  isBlocked: (host) => blocklist.blocks(host),
  onDefect: (detail) => console.warn(detail),
});

const composer = createOverlayComposer(bus, policy, {
  numbering: cardNumbering,
  marks,
  record: store,
  onDefect: (detail) => console.warn(`[overlay] ${detail}`),
  // A card that came due while a slate (BRB, starting soon, recap) covered the frame was
  // not shown. Withdraw it so the record says the audience never saw it.
  onWithheld: ({ id, scene }) =>
    void policy.retractAutomatic?.(id, `withheld: the "${scene}" slate was up when the card was due`, true),
  // Cards, the transcript ticker and the research feed wait until the delayed audience
  // reaches their moment. A card that clears after its moment still airs, and is counted.
  airTiming: {
    delayS,
    leadInS,
    onLate: (info) =>
      console.warn(
        `[air] card ${info.key} cleared ${info.late_by_s.toFixed(1)}s after its moment — ` +
          `the ${info.delay_s}s delay is shorter than analysis took; raise --delay`,
      ),
  },
});

// The brand slates (producer/scene.ts). `live` until the operator says otherwise; the
// recap is put up by shutdown().
const sceneControl = createSceneControl(bus);

// ── Twitch chat (chat only; --twitch) ──────────────────────────────────────────
//
// The claim index shares THE card numbering, so "#14" on a card and `!sources 14` in chat
// are one number. It is fed from the overlay's own `card` messages — which the composer
// sends only when the delayed audience reaches the card — never from the policy decision,
// which comes ~a delay earlier. A veto, kill or withdrawal removes the card from it.
const claimIndex = new AiredClaimIndexImpl(cardNumbering);
attachClaimIndex({ composer, policy, index: claimIndex });
let twitchClient: TwitchIrcHelixClient | null = null;

/** Nothing from Twitch (an error, a header echo) is printed with the token in it. */
function scrubToken(text: string): string {
  return twitchEnv.token === '' ? text : text.split(twitchEnv.token).join('[token]');
}

// ── Names the session is about ────────────────────────────────────────────────
//
// One list serves two jobs. The ASR gets it up front (Deepgram keyterms), so it spells the
// roster the way the roster does; and the matcher built from the same roster is what
// recognises the spellings it produces anyway. The matcher never changes a transcript.
const KEYTERMS = buildKeyterms({
  roster: ROSTER,
  extra: values.keyterms !== undefined ? parseKeytermsFlag(values.keyterms) : [],
  ...(dossier !== null ? { people: dossier.dossier.participants } : {}),
});
let nameMatcher: RosterNameMatcher;
try {
  nameMatcher = new RosterNameMatcher(ROSTER, parseAliasSpecs(values.alias ?? [], ROSTER));
} catch (err) {
  failFast((err as Error).message);
}

const binder = new RosterSpeakerBinder();
binder.setRoster(ROSTER);

// Evidence from the transcript that overrules or confirms first-voice-heard order: a voice
// introducing itself, and the moderator naming whoever is next (feed/speakers/cues.ts).
const cueEngine = new SpeakerCueEngine({ binder, matcher: nameMatcher });

const pipeline = new TranscriptionPipeline({
  bus,
  binder,
  cues: cueEngine,
  // A doubtful roster name or keyterm is the ASR struggling with a name it was told about.
  gate: createConfidenceGate({ expected: new ExpectedTerms(nameMatcher, KEYTERMS) }),
  onWarning: (message) => console.warn(`[pipeline] ${message}`),
});

// A claim naming a person whose voice only speaking order identified — no name cue, no
// operator — is marked in the record (`claim.speaker_unconfirmed`) and on the console. What
// airs is unchanged: holding such claims is the owner's decision, not this one's.
const unconfirmedSpeakers = new UnconfirmedAttributionWatch(binder);
bus.on('utterance', (evt) => unconfirmedSpeakers.noteUtterance(evt));
function markUnconfirmedSpeaker(
  evt: Envelope<'verdict'> | Envelope<'claim.unrated'>,
  type: 'verdict' | 'claim.unrated',
): void {
  const mark = unconfirmedSpeakers.check(evt.id, type, evt.payload);
  if (!mark) return;
  bus.emit('claim.speaker_unconfirmed', mark, evt.media_ts);
  const name = ROSTER.find((e) => e.id === mark.speaker_roster_id)?.name ?? mark.speaker_roster_id;
  console.warn(
    `[speakers] UNCONFIRMED NAME: ${type} ${evt.id} credits ${name} (voice ${mark.diarization_ids.join(', ')}) ` +
      `on speaking order alone; no name cue or operator has confirmed that voice: "${evt.payload.claim.slice(0, 80)}"`,
  );
}
bus.on('verdict', (evt) => markUnconfirmedSpeaker(evt, 'verdict'));
bus.on('claim.unrated', (evt) => markUnconfirmedSpeaker(evt, 'claim.unrated'));

// Every model call in this process goes through the meter. There is a default
// cap, on purpose: an unbounded live-path pipeline with retrieval on it can spend
// far more than a per-prompt projection suggests, and the failure mode is silent
// until a billing page says otherwise.
const llm: MeteredLlmClient = new MeteredLlmClient(new AnthropicLlmClient({ maxRetries: 4 }), {
  maxTokens: maxTokens,
  prices,
  onExceeded: () => {
    // The full per-model report, here and now. It used to print only at a clean exit, and a
    // process that hangs at shutdown (or is killed) took the breakdown with it.
    console.error(
      `\n[main] TOKEN CAP REACHED (${maxTokens.toLocaleString()}). No further model calls. ` +
        `Tracks will log defects; the session keeps running so the record stays complete.\n` +
        `${llm.report()}\n`,
    );
  },
});

// Which retriever, and why (printed in the banner). Serper when its key is present;
// otherwise `native`: a Sonnet 5 call WITH a web search on every claim and every context
// bubble pass, ~5 s each when it works, and each search carries its own fee. Use
// `fixture` for any work that isn't about verdict quality (overlay layout, OBS, timing):
// it costs nothing and makes no network call.
const serperKey = process.env['SERPER_API_KEY'];
const retrieverChoice = chooseRetriever(values.retriever, serperKey !== undefined && serperKey !== '');
const retriever =
  retrieverChoice.kind === 'serper'
    ? new SerperRetriever({
        apiKey: requireEnv('SERPER_API_KEY'),
        blocklist: sourcePolicy,
        timeoutMs: retrievalTimeoutMs,
        // Allowlist mode: most of a general search is off-list and discarded after the call.
        ...(sourcePolicyMode === 'allowlist' ? { numResults: 20 } : {}),
      })
    : retrieverChoice.kind === 'fixture'
      ? new FixtureRetriever(sourcePolicy)
      : new NativeSearchRetriever({ llm, blocklist: sourcePolicy, timeoutMs: retrievalTimeoutMs });

// Every domain each search returned, with what the policy did to it, goes into the record as
// `retrieval.returned`: the Sources page's review queue is built from these.
const recordedRetriever = (track: 'verdict' | 'context') =>
  recordRetrievals(retriever, { track, policy: sourcePolicy, live: liveBlocks, emit: (payload) => bus.emit('retrieval.returned', payload) });

// Existing professional fact-checks (docs/PREP.md §2). Never sets a verdict: a match is
// extra evidence for the panel and a "previously fact-checked" line on the card. A fixture
// run never touches the network, whatever keys are in the environment.
function onFactCheckEvent(e: FactCheckLookupEvent): void {
  if (e.kind === 'candidate') {
    if (e.disposition === 'same') console.log(`[factcheck] matched: ${e.url}`);
    return;
  }
  console.warn(`[factcheck:${e.kind}] ${'detail' in e ? e.detail : `exceeded ${e.ceiling_ms} ms`}`);
}
const googleKey = process.env['GOOGLE_FACTCHECK_API_KEY'];
const knownClaims: KnownClaimMatcher =
  retrieverChoice.kind === 'fixture'
    ? new FixtureKnownClaimMatcher({ blocklist, onEvent: onFactCheckEvent })
    : googleKey !== undefined && googleKey !== ''
      ? new GoogleKnownClaimMatcher({ apiKey: googleKey, llm, blocklist, onEvent: onFactCheckEvent })
      : new NullKnownClaimMatcher();

// DedupIndexStore implements `check`; DuplicateChecker calls it `checkDuplicate`.
// Backed by a file rather than :memory: so a restart mid-event does not re-air
// every claim already checked.
//
// Its own file, NOT the event log's. Both stores version themselves in a table
// called `schema_meta`, so the second one to open a shared file finds a version
// row already there, concludes it has already migrated, and skips creating its
// tables — surfacing as "no such table: dedup_claims" at construction.
const dedupStore = new DedupIndexStore(values.db.replace(/(\.db)?$/, '-dedup.db'));
const dedup: DuplicateChecker = {
  checkDuplicate: (session, claim, at) => dedupStore.check(session, claim, at),
  record: (session, id, claim, at) => dedupStore.record(session, id, claim, at),
};

const verdictDefect: VerdictDefectSink = (defect) => console.warn(`[verdict:${defect.kind}] ${defect.detail}`);

// Kept by name so the minute line can show how often the model extracted from lines it
// was told were already evaluated (HaikuFastPass.stats).
const fastPass = new HaikuFastPass({ client: llm, onDefect: verdictDefect, roster: ROSTER });

// Marks sources that only report the claimant, or that have a stake in this event.
const sourceScreen = new SourceScreen({ roster: ROSTER, rules: blocklist.interestedClass, interestedDomains: declaredInterested });

const verdict = new VerdictTrack({
  bus,
  sourceScreen,
  sourcePolicy,
  // Both get the track's defect sink. Without it a failed model call in the fast
  // pass returned no claims and said nothing: the first real run had every call
  // rejected and the verdict track reported zero candidates with no warning.
  fastPass,
  retriever: recordedRetriever('verdict'),
  retrievalDeadlineMs,
  panel: new SonnetVerificationPanel(llm, { defectSink: verdictDefect }),
  dedup,
  eventDate,
  knownClaims,
  // Roles, so a moderator listed under a personal name is still recognised as one.
  roster: ROSTER,
  onDefect: verdictDefect,
});

const context = contextEnabled
  ? attachContextTrack({
      bus,
      llm,
      retriever: recordedRetriever('context'),
      roster: ROSTER,
      eventDate,
      ...(dossier !== null ? { dossier } : {}),
      onDefect: (defect) => console.warn(`[context:${defect.kind}] ${defect.detail}`),
      // One line per pass: what it read, and the bubble or the gate that held it.
      log: (line) => console.log(line),
    })
  : null;

// Shares the verdict track's bus and meter and nothing else. Gish gallop reads
// `verdict` events off the bus; the lenses read only the transcript.
const rhetoric = rhetoricEnabled
  ? attachRhetoricTrack({
      bus,
      llm,
      roster: ROSTER,
      // §4.8 rule 27. The system correcting itself: the policy engine's automatic
      // retraction, logged `auto: true` with the reason — not the operator's veto,
      // which would put a person's name on a decision no person made.
      retract: (id, reason) => void policy.retractAutomatic?.(id, reason),
      onDefect: (defect) => console.warn(`[rhetoric:${defect.kind}] ${defect.detail}`),
      // One line per turn it acted on: skipped, or what the detector and the gates made of it.
      log: (line) => console.log(line),
    })
  : null;

// ── ASR ───────────────────────────────────────────────────────────────────────

const provider: AsrProvider =
  asrKind === 'deepgram'
    ? new DeepgramProvider({
        apiKey: requireEnv('DEEPGRAM_API_KEY'),
        // Fallback stamp for a result with no word timings. Without this it defaults
        // to epoch seconds — a media_ts of ~1.7 billion, which would also hold that
        // utterance's ticker line for decades.
        arrivalMediaTs: () => clock.now(),
      })
    : new FixtureAsrProvider({ fixturePath: values.fixture, synthesizeInterim: true });

// The delayed video OBS plays. Fed by the SAME ffmpeg process as the audio below.
const relay = relayEnabled ? new DelayedVideoRelay({ delayS }) : null;
const rtmpKeys = new StreamKeyRegistry();
let rtmpPublishUrl: string | null = null;

function buildAudioSource(): AudioSource | null {
  if (sourceKind === 'url') {
    return new UrlAudioSource({
      plan: urlPlan!,
      realtime: !values['no-realtime'],
      ...(values.vod ? { finite: true } : {}),
      ...(relay ? { video: relay } : {}),
    });
  }
  if (sourceKind === 'rtmp') {
    const streamKey = rtmpKeys.issue(sessionId);
    rtmpPublishUrl = `rtmp://127.0.0.1:${rtmpPort}/live/${streamKey}`;
    return new RtmpAudioSource({
      sessionId,
      streamKey,
      registry: rtmpKeys,
      port: rtmpPort,
      ...(relay ? { video: relay } : {}),
    });
  }
  if (sourceKind === 'stdin') return new StdinPcmSource();
  return asrKind === 'deepgram' ? new FileAudioSource({ path: values.audio!, rate: 'realtime' }) : null;
}

const audio: AudioSource | null = buildAudioSource();
// What the record says the session was fed from. A fixture replay has no audio source.
const sourceType = audio?.type ?? 'file';

let ended = false;
/** Set while the last N seconds of delayed output are still draining; a second signal ends it. */
let skipDrain: (() => void) | null = null;
/** Every awaited stage of shutdown() goes through this: a deadline each, and a record of any given up on. */
const guard = new ShutdownGuard();
let firstSignalAtMs = 0;
let sessionEndedEmitted = false;
let localStateClosed = false;
let finalReportPrinted = false;
/** True from an ASR reconnect until the operator touches a binding (see asrEvents). */
let diarizationStaleSince: number | null = null;
/** Set by the control server's Reset button. Turns exit into "supervisor, relaunch me". */
let restartRequested = false;

const asrEvents: AsrEvents = {
  utterance: (u) => void pipeline.handleUtterance(u),
  interim: (i) => pipeline.handleInterim(i),
  degraded: (detail, retryCount) => {
    console.warn(`[asr] degraded: ${detail} (retry ${retryCount})`);
    bus.emit('source.degraded', { component: 'asr', detail, retry_count: retryCount });
  },
  restored: (downtimeS) => {
    console.log(`[asr] restored after ${downtimeS}s`);
    bus.emit('source.restored', { component: 'asr', downtime_s: downtimeS });
  },
  // Deepgram numbers speakers from zero on every new connection, so a binding made
  // before a reconnect can now point at a different person. We cannot tell which. The
  // best we can do without voice re-identification is make it impossible to miss: a
  // durable event (it lands in the record and raises an operator alert) that stays
  // open until the operator reassigns or confirms a speaker.
  diarizationReset: (detail) => {
    console.warn(`[asr] ${detail}. CHECK SPEAKER LABELS and reassign if they are swapped.`);
    diarizationStaleSince ??= Date.now();
    // Voices are numbered afresh, so what the transcript said about the old numbers is void.
    cueEngine.reset();
    bus.emit('source.degraded', { component: 'asr.diarization', detail, retry_count: 0 });
  },
  exhausted: (detail) => {
    console.error(`[asr] exhausted: ${detail}`);
    void shutdown('source_lost');
  },
  error: (err) => console.error(`[asr] ${err.message}`),
};

// The operator touching a speaker binding — or saying "the names are right" on the control
// page, which touches nothing — is the acknowledgement that closes the "bindings may be
// stale" alert raised by an ASR reconnect (diarizationReset above). Returns whether an
// alert was open. The confirm path deliberately does not reassign: a same-binding
// `speaker.reassigned` would look like a changed target to the rhetoric track.
function acknowledgeDiarization(): boolean {
  if (diarizationStaleSince === null) return false;
  const downtimeS = (Date.now() - diarizationStaleSince) / 1000;
  diarizationStaleSince = null;
  bus.emit('source.restored', { component: 'asr.diarization', downtime_s: downtimeS });
  return true;
}
// A correction the SYSTEM made from what it heard (it carries a `basis`) is not the operator
// checking the names, so it does not close the alert.
bus.on('speaker.reassigned', (evt) => {
  if (evt.payload.basis === undefined) acknowledgeDiarization();
});
bus.on('speaker.bound', (evt) => {
  if (evt.payload.method === 'operator') acknowledgeDiarization();
});

// The token report used to print only at the end of a clean shutdown, so a crash, a
// process.exit() or a forced exit lost the one number that says what the run cost.
// 'exit' runs on every one of those (not on SIGKILL, which nothing can survive).
process.on('exit', () => printFinalReport());

// ── Run ───────────────────────────────────────────────────────────────────────

const overlay = await createOverlayServer(composer, {
  publicDir: DEFAULT_PUBLIC_DIR,
  port,
  marks,
  onDefect: (detail) => console.warn(`[overlay] ${detail}`),
});

// Separate port from the overlay, deliberately — see control-server.ts. Nothing
// on the live path depends on this being up; it is an affordance, not a gate.
//
// The console gives the page attributed veto/kill/revive. Its session proxy lands on
// the pipeline's own reassignSpeaker, which emits `speaker.reassigned`.
const operatorConsole = values['no-control']
  ? null
  : createOperatorConsole({
      policyEngine: policy,
      sessionControl: createSingleSessionControl({
        sessionId,
        reassignSpeaker: (diarizationId, rosterId, scope) => void pipeline.reassignSpeaker(diarizationId, rosterId, scope),
      }),
      bus,
      record: store,
    });
const control =
  operatorConsole === null
    ? null
    : await createControlServer({
        bus,
        policy,
        console: operatorConsole,
        overlay: composer,
        speakers: {
          roster: () => binder.roster,
          bindings: () => binder.bindings(),
          suggestions: () => cueEngine.suggestions(),
          dismissSuggestion: (id) => cueEngine.dismiss(id),
          stretchStart: (id) => cueEngine.stretchStart(id),
        },
        sourcePolicy: blocklist,
        confirmSpeakerLabels: acknowledgeDiarization,
        scene: sceneControl,
        // The Sources page (/sources/) edits the list files for the NEXT session; this session
        // keeps the versions below. Its review queue reads the run records beside --db.
        sources: createSourcesRoutes({
          recordsDir: values.db === ':memory:' ? null : dirname(resolve(values.db)),
          inForce: {
            blocklist_version: fileBlocklist.version,
            mode: sourcePolicyMode,
            allowlist_version: allowlist?.version ?? null,
            allowlist_status: allowlist?.status ?? null,
          },
          live: {
            session_id: sessionId,
            title: () => values.title,
            record: isRecordName(basename(values.db)) ? basename(values.db) : null,
            blocks: liveBlocks,
          },
        }),
        liveBlocks: () => liveBlocks.list(),
        // The health strip's budget meter: the same counters the once-a-minute [meter] line prints.
        tokens: () => ({ used: llm.totalTokens, cap: maxTokens, calls: llm.totalCalls }),
        overlayUrl: `http://${overlay.hostname}:${overlay.port}/`,
        port: Number.parseInt(values['control-port'], 10),
        onRestart: () => {
          restartRequested = true;
          void shutdown('operator_stop');
        },
      });

// Bound before the session is announced, so a port clash fails before anything is recorded.
// Loopback only; OBS runs on this machine.
const relayServer = relay
  ? await serveDelayedVideo(relay, {
      port: relayPort,
      onDefect: (detail) => console.warn(detail),
    })
  : null;

// ── Log page: transcript + ratings, live, reviewable, exportable (log/) ─────────
//
// Reads the durable store, not the bus, so what it shows is what was recorded. Grades
// go to their own file beside the event log and never touch it. Operator view at
// /log/ (local requests only), delay-held public view at /log/public/.
const gradeStore = values['no-log'] ? null : new GradeStore(values.db.replace(/(\.db)?$/, '-grades.db'));
const logHub = values['no-log']
  ? null
  : new LogHub({ source: store, sessionId, delayS, onDefect: (detail) => console.warn(detail) });
logHub?.start();
const logServer = logHub
  ? await createLogServer({
      hub: logHub,
      source: store,
      grades: gradeStore,
      publicDir: LOG_PUBLIC_DIR,
      docsDir: DOCS_DIR,
      marks,
      listSessions: () =>
        store.listSessions().map((s) => ({
          session_id: s.session_id,
          title: s.title,
          started_at: s.started_at,
          ended: s.ended_at !== null,
          event_count: s.event_count,
          last_seq: s.last_seq,
        })),
      port: logPort,
      hostname: values['log-host'],
      onDefect: (detail) => console.warn(detail),
    })
  : null;

if (values.twitch && !values.dry) {
  // Chat is a leaf (twitch/client.ts): a failure here is logged and the session carries on.
  try {
    twitchClient = await TwitchIrcHelixClient.connect({
      login: twitchEnv.channel,
      clientId: twitchEnv.clientId,
      // IRC wants the bare token; accept one pasted with its "oauth:" prefix.
      initialToken: { token: twitchEnv.token.replace(/^oauth:/i, ''), expiresAtMs: Number.MAX_SAFE_INTEGER },
      refreshToken: () => Promise.reject(new Error('this process cannot refresh the Twitch token; set a fresh TWITCH_OAUTH_TOKEN')),
      onAlert: (message, detail) =>
        console.warn(
          scrubToken(`[twitch] ${message}${detail instanceof Error ? `: ${detail.message}` : ''}`),
        ),
    });
    new TwitchChat({
      client: twitchClient,
      claimIndex,
      getScore: () => null, // no polls, so no audience score
      publicLogUrl: values['public-log-url'] ?? null,
      onAlert: (message) => console.warn(scrubToken(`[twitch/chat] ${message}`)),
    });
  } catch (err) {
    console.warn(scrubToken(`[twitch] could not start chat; continuing without it: ${(err as Error).message}`));
  }
}

bus.emit('session.created', {
  title: values.title,
  source_type: sourceType,
  language: 'en',
  roster: ROSTER,
  blocklist_version: blocklist.version,
  source_policy: {
    mode: sourcePolicyMode,
    ...(allowlist !== null ? { allowlist_version: allowlist.version, allowlist_status: allowlist.status } : {}),
    ...(sourcePolicyMode === 'allowlist' && declaredAllowed.length > 0 ? { allowed_domains: declaredAllowed } : {}),
    ...(declaredInterested.length > 0 ? { interested_domains: declaredInterested } : {}),
  },
});

banner();

if (values.dry) {
  console.log('--dry: everything constructed and subscribed. Not opening the ASR provider.');
  await shutdown('operator_stop');
} else {
  verdict.start();

  // media_ts zero. For a file it is "now"; for a live source it is the first byte of
  // audio, because that is the instant the delayed video's clock starts too (same
  // ffmpeg process) and the card hold is computed against this clock.
  let mediaStarted = false;
  const startMedia = (): void => {
    if (mediaStarted) return;
    mediaStarted = true;
    clock.start();
    bus.emit('session.started', { started_at: new Date().toISOString(), source_type: sourceType });
  };
  if (!liveSource) startMedia();

  await provider.open({ language: 'en', sessionId, background: false, keyterms: KEYTERMS }, asrEvents);

  let sourceStarted = true;
  if (audio) {
    try {
      await audio.start({
        audio: (pcm16) => {
          startMedia();
          provider.write(pcm16);
        },
        degraded: (detail, retryCount) => asrEvents.degraded(detail, retryCount),
        restored: (downtimeS) => asrEvents.restored(downtimeS),
        ended: () => void shutdown('media_ended'),
        exhausted: (detail) => asrEvents.exhausted(detail),
        error: (err) => asrEvents.error(err),
      });
    } catch (err) {
      // The first attempt could not even start: ffmpeg vanished, or the watch page
      // would not resolve (offline? private?). Say so and end the session cleanly
      // rather than sitting open with nothing flowing.
      sourceStarted = false;
      console.error(`\n[main] could not start the ${sourceKind} source: ${(err as Error).message}\n`);
      await shutdown('source_lost');
    }
  }

  // The app (app/runner.ts) starts sending on this line, so nothing queues up behind the start.
  if (sourceStarted && sourceKind === 'stdin') console.log('[main] ready for audio');
  if (sourceStarted && rtmpPublishUrl) {
    console.log(`[main] waiting for an RTMP publisher at ${rtmpPublishUrl}`);
  }

  if (values['stop-after'] !== undefined) {
    const seconds = Number.parseFloat(values['stop-after']);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`--stop-after must be a positive number of seconds`);
    }
    setTimeout(() => void shutdown('media_ended'), seconds * 1000).unref();
  }

  // Spend was invisible during a run until this existed. A line a minute is
  // cheap and means nobody discovers the total from a billing page.
  const meterTick = setInterval(() => {
    // A rising late count means analysis is slower than the delay: those cards aired
    // late (see the [air] lines). Same cadence as the meter, so it is seen.
    if (delayS > 0) {
      const a = composer.airTimingStats();
      console.log(
        `[air] ${a.cards_held} cards held · ${a.cards_on_time} on time · ${a.cards_late} late` +
          ` (max ${a.max_late_s.toFixed(1)}s) · ${a.cancelled} cancelled before air · ${a.pending_cards} waiting`,
      );
    }
    if (sourcePolicyMode === 'allowlist') {
      // What the list is costing: results thrown away for being off it, and claims left with
      // nothing only because of it.
      const s = verdict.stats;
      console.log(
        `[allowlist] ${s.off_list_discarded} retrieved results discarded as off-list · ` +
          `${s.off_allowlist_unrated} claims unrated only because nothing on the list answered them`,
      );
    }
    if (llm.totalCalls === 0) return;
    // Totals, then a line per model (calls, in, out, cache read/write, searches), then the
    // labelled cost ESTIMATE.
    for (const line of llm.meterLines()) console.log(line);
    const fp = fastPass.stats;
    console.log(
      `[fast-pass] ${fp.extracted} claims extracted · ${fp.context_only_dropped} dropped for coming from earlier-context lines · ${fp.conditional_dropped} dropped as conditional predictions`,
    );
  }, 60_000);
  meterTick.unref();

  // The first signal starts a clean shutdown. A signal while one is already running means
  // "stop waiting": every stage still pending is abandoned and the process writes what it
  // has and exits. (A second signal within SIGNAL_DEBOUNCE_MS of the first is one keypress
  // delivered twice — a wrapper forwarding Ctrl-C — and is ignored.)
  const onSignal = (name: string): void => {
    if (!ended) {
      firstSignalAtMs = Date.now();
      void shutdown('operator_stop');
      return;
    }
    if (Date.now() - firstSignalAtMs < SIGNAL_DEBOUNCE_MS) return;
    forceExit(name);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  // Started by the app (app/runner.ts) and the app is gone, crash included: nobody is watching,
  // and every further minute is billed. Finish and exit.
  const appPid = Number(process.env['POPTRUTH_PARENT'] ?? 0);
  if (appPid > 0) {
    // Its end of these pipes goes with it; a log line must not take the clean finish down.
    for (const out of [process.stdout, process.stderr]) out.on('error', () => {});
    const watch = setInterval(() => {
      if (process.ppid === appPid) return;
      clearInterval(watch);
      console.error('[main] the app that started this session is gone; finishing');
      onSignal('SIGTERM');
    }, 5000);
    watch.unref();
  }
  process.on('SIGTERM', () => onSignal('SIGTERM'));
}

// ── Teardown ──────────────────────────────────────────────────────────────────

async function shutdown(reason: 'operator_stop' | 'media_ended' | 'source_lost'): Promise<void> {
  if (ended) {
    skipDrain?.(); // a second stop request while the delayed tail drains means "exit now"
    return;
  }
  ended = true;
  console.log(`\n[main] shutting down (${reason})`);

  // Past this the process writes what it can and exits, whatever is still pending. The air-delay
  // drain has its own, longer bound and is added on top.
  const drainBoundMs = delayS > 0 ? (delayS + 30) * 1000 : 0;
  const hardDeadlineMs = HARD_DEADLINE_MS + drainBoundMs;
  const hardDeadline = setTimeout(
    () => void emergencyExit(reason, `shutdown did not finish within ${Math.round(hardDeadlineMs / 1000)}s`),
    hardDeadlineMs,
  );
  hardDeadline.unref();

  // Audio first, then the provider — and the provider is awaited, because closing it
  // is what makes it return the last seconds of speech as final results. Those arrive
  // through the pipeline, so the pipeline is stopped only afterwards. (It used to be
  // stopped first, which threw away the end of every session.)
  const feedOutcome = await guard.phase('feed.stop', SHUTDOWN_DEADLINES_MS.feed, () =>
    stopFeed({ audio, provider, pipeline }),
  );
  // stopFeed stops the pipeline last; if it did not get there, nothing else will.
  if (feedOutcome !== 'finished') pipeline.stop();

  // Let in-flight model calls land before the bus closes — a verdict that arrives
  // after close() would throw on emit and be lost from the record. Each wait is bounded:
  // a model call that never comes back (one asleep in the SDK's retry back-off holds no
  // connection, and nothing here can cancel it) used to hold the whole shutdown, and with
  // it session.ended and the recap, for as long as it liked.
  await guard.phase('verdict.settle', SHUTDOWN_DEADLINES_MS.verdict, async () => {
    verdict.stop();
    await verdict.settle();
  });
  if (context !== null) {
    await guard.phase('context.settle', SHUTDOWN_DEADLINES_MS.context, async () => {
      context.stop();
      await context.settle();
    });
  }
  if (rhetoric !== null) {
    await guard.phase('rhetoric.settle', SHUTDOWN_DEADLINES_MS.rhetoric, async () => {
      rhetoric.stop(); // flushes the turn still open, lifts the evaluation interval
      await rhetoric.settle();
    });
  }

  // Whatever the tracks emitted while settling is now inside the pre-air hold (rhetoric
  // findings always are). The hold's release is what writes the item's `decision`; close
  // the bus first and that emit throws, is swallowed, and the record has the finding but
  // never learns whether it aired. Let the holds run out — bounded by their own length.
  await guard.phase('pre_air_holds.drain', longestPreAirHoldMs() + PRE_AIR_DRAIN_SLACK_MS, drainPreAirHolds);

  // The recap slate is offered automatically. It goes in before `session.ended` and is
  // air-timed like the last ticker line, so the delayed audience reaches it only after the
  // last claims. The operator can still change the scene afterwards.
  try {
    sceneControl.set('recap', { auto: true });
  } catch (err) {
    console.warn(`[main] could not put up the recap slate: ${(err as Error).message}`);
  }

  emitSessionEnded(reason);

  await guard.phase('record.flush', SHUTDOWN_DEADLINES_MS.flush, () => ingest.flush());

  // The audience is `delayS` behind. Everything analysed in the last `delayS` seconds
  // is still waiting for its moment, and the last `delayS` seconds of video are still
  // in the relay's buffer; exiting now would cut the end of the debate off for every
  // viewer. Keep the overlay and relay up until both have emptied. A restart skips
  // this (the operator asked to start over), and a second signal ends it. The bound is
  // its own, not the guard's: it is meant to be long.
  if (delayS > 0 && !restartRequested && !guard.forced) {
    console.log(`[main] draining up to ${delayS}s of delayed output — Ctrl-C again to exit now`);
    const drained = Promise.all([composer.drainHeld(), relay?.drain() ?? Promise.resolve()]);
    let cutoffTimer: ReturnType<typeof setTimeout> | undefined;
    const cutoff = new Promise<'cutoff'>((resolve) => {
      skipDrain = () => resolve('cutoff');
      cutoffTimer = setTimeout(() => resolve('cutoff'), drainBoundMs);
      cutoffTimer.unref();
    });
    const outcome = await Promise.race([
      drained.then(() => 'drained' as const),
      cutoff,
      guard.forcedSignal.then(() => 'cutoff' as const),
    ]);
    clearTimeout(cutoffTimer);
    skipDrain = null;
    if (outcome === 'cutoff' && !guard.forced) {
      console.warn(`[main] shutdown: air-delay drain did not finish in ${drainBoundMs / 1000}s — continuing`);
    }
  }

  // Each close is bounded too: a server that will not close (a client holding a socket
  // open) must not keep the stores from closing or the report from printing.
  await guard.phase('twitch.close', SHUTDOWN_DEADLINES_MS.close, () => twitchClient?.close());
  await guard.phase('relay.close', SHUTDOWN_DEADLINES_MS.close, () => relayServer?.close());
  await guard.phase('overlay.close', SHUTDOWN_DEADLINES_MS.close, () => overlay.close());
  await guard.phase('control.close', SHUTDOWN_DEADLINES_MS.close, async () => {
    await control?.close();
    operatorConsole?.destroy();
  });
  // The log page reads the store, so it stops before the store closes. One last poll
  // lets connected pages see the session end.
  await guard.phase('log.close', SHUTDOWN_DEADLINES_MS.close, async () => {
    logHub?.tick();
    logHub?.stop();
    await logServer?.close();
  });
  closeLocalState();

  clearTimeout(hardDeadline);
  printFinalReport();

  if (restartRequested) {
    console.log('[main] restart requested — exiting for the supervisor to relaunch');
    process.exit(RESTART_EXIT_CODE);
  }
  // Normally the event loop simply empties and the process ends. If something stray still
  // holds it open, do not sit there: leave shortly after the output has gone out.
  process.exitCode = guard.forced ? 1 : 0;
  setTimeout(() => process.exit(), 3_000).unref();
}

/** A second stop signal: abandon every wait still pending and let shutdown() finish quickly. */
function forceExit(signal: string): void {
  if (guard.forced) return;
  console.warn(`\n[main] ${signal} again — abandoning whatever is still pending and exiting`);
  guard.force();
  skipDrain?.();
  setTimeout(() => void emergencyExit('operator_stop', 'forced exit did not complete'), FORCED_HARD_DEADLINE_MS).unref();
}

/**
 * The last resort, for when shutdown() itself is stuck: write `session.ended` if it was not
 * written, flush the record, close the stores, print the report, exit non-zero. Every step is
 * best-effort and none of them can stop the next.
 */
async function emergencyExit(reason: 'operator_stop' | 'media_ended' | 'source_lost', why: string): Promise<void> {
  console.error(`\n[main] ${why} — writing what can be written and exiting\n`);
  guard.record('shutdown', 'deadline');
  try {
    emitSessionEnded(reason);
  } catch (err) {
    console.error(`[main] could not write session.ended: ${(err as Error).message}`);
  }
  await Promise.race([
    ingest.flush().catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_DEADLINES_MS.flush)),
  ]);
  closeLocalState();
  printFinalReport();
  process.exit(1);
}

/** Written once. If any stage was abandoned the payload says so, which is how a reader of the record can tell. */
function emitSessionEnded(reason: 'operator_stop' | 'media_ended' | 'source_lost'): void {
  if (sessionEndedEmitted) return;
  sessionEndedEmitted = true;
  bus.emit('session.ended', {
    reason,
    duration_s: clock.now(),
    utterance_count: pipeline.utteranceCount,
    ...(guard.abandoned.length > 0 ? { abandoned_phases: [...guard.abandoned] } : {}),
  });
}

/** Stops everything that reads or writes the stores, then closes them. Idempotent; no step can stop the next. */
function closeLocalState(): void {
  if (localStateClosed) return;
  localStateClosed = true;
  const steps: Array<[string, () => void]> = [
    ['log hub', () => logHub?.stop()],
    ['grade store', () => gradeStore?.close()],
    ['overlay composer', () => composer.dispose()],
    ['record ingest', () => ingest.stop()],
    ['bus', () => bus.close()],
    ['dedup store', () => dedupStore.close()],
    ['event store', () => store.close()],
  ];
  for (const [name, close] of steps) {
    try {
      close();
    } catch (err) {
      console.warn(`[main] could not close ${name}: ${(err as Error).message}`);
    }
  }
}

/** Once, from whichever exit path gets there first (see the 'exit' hook). Nothing in it may throw. */
function printFinalReport(): void {
  if (finalReportPrinted) return;
  finalReportPrinted = true;
  try {
    console.log(
      `[main] session ${sessionId} recorded in ${values.db}${sessionEndedEmitted ? '' : ' (no session.ended was written)'}`,
    );
    if (guard.abandoned.length > 0) {
      console.log(
        `[main] the tail of the record may be incomplete — abandoned: ` +
          guard.abandoned.map((a) => `${a.phase} (${a.cause})`).join(', '),
      );
    }
    console.log(`[main] verdict track: ${JSON.stringify(verdict.stats)}`);
    if (delayS > 0) console.log(`[main] air timing: ${JSON.stringify(composer.airTimingStats())}`);
    if (relay) console.log(`[main] video relay: ${JSON.stringify(relay.stats())}`);
    console.log(llm.report());
  } catch (err) {
    // Some of what it reads may not exist yet (an exit during start-up). The model
    // meter is the part worth having, so try it alone.
    try {
      console.log(llm.report());
    } catch {
      console.log(`[main] could not print the final report: ${(err as Error).message}`);
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The longest hold any item is still inside, ms. 0 when nothing is held. */
function longestPreAirHoldMs(): number {
  const held = policy.heldItems?.() ?? [];
  return held.length === 0 ? 0 : Math.max(...held.map((h) => h.hold_ms));
}

async function drainPreAirHolds(): Promise<void> {
  const held = policy.heldItems?.() ?? [];
  if (held.length === 0) return;
  const deadline = Date.now() + Math.max(...held.map((h) => h.hold_ms)) + 2_000;
  while ((policy.heldItems?.().length ?? 0) > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set — add it to .env and run with --env-file=../.env`);
  }
  return value;
}

function banner(): void {
  const lines = [
    `session     ${sessionId}`,
    `overlay     http://${overlay.hostname}:${overlay.port}/`,
    `asr         ${provider.name}${asrKind === 'fixture' ? ` (${values.fixture})` : ''}`,
    `source      ${sourceType}${sourceKind === 'url' ? ` (${urlPlan!.kind}: ${urlPlan!.input})` : ''}${sourceKind === 'file' && values.audio ? ` (${values.audio})` : ''}`,
    `air delay   ${delayS > 0 ? `${delayS}s (lead-in ${leadInS}s)` : 'off — cards air as soon as they clear'}`,
    `video relay ${relayServer ? `${relayServer.url}  <- OBS Media Source input` : relayEnabled ? 'starting' : 'off'}`,
    `retriever   ${retriever.name}  (${retrieverChoice.reason}; ${retrievalTimeoutMs} ms per call, ${retrievalDeadlineMs} ms hard per-claim deadline)`,
    `fact-checks ${knownClaims.name}${knownClaims.name === 'null' ? '  (no GOOGLE_FACTCHECK_API_KEY: existing fact-checks are not consulted)' : ''}`,
    `dossier     ${dossier ? `${values.dossier} (${dossier.dossier.event.title}, ${dossier.dossier.participants.length} people${values['allow-unvetted'] ? ', unvetted facts dropped' : ''}${values.roster !== undefined ? ', roster from --roster' : ', roster from dossier'})` : 'none (context track uses live search only)'}`,
    `keyterms    ${asrKind === 'deepgram' ? `${KEYTERMS.length} sent to Deepgram` : `${KEYTERMS.length} (the fixture ASR ignores them)`}`,
    `blocklist   v${blocklist.version} (${blocklist.entries.length} domains)`,
    `sources     ${
      allowlist === null
        ? 'blocklist mode: every source is usable unless the blocklist names it'
        : `ALLOWLIST mode: allowlist v${allowlist.version} ${allowlist.status} (${allowlist.entries.length} domains + ${declaredAllowed.length} declared for this event) AND not on blocklist v${blocklist.version}${allowlist.status !== 'APPROVED' ? '  <-- the list is NOT approved' : ''}`
    }${declaredInterested.length > 0 ? `; ${declaredInterested.length} domain(s) declared interested` : ''}`,
    `operator    ${control ? `http://${control.hostname}:${control.port}/` : 'off'}`,
    `log         ${logServer ? `http://${logServer.hostname}:${logServer.port}/log/  (public view /log/public/, held back ${delayS}s)` : 'off'}`,
    `record      ${values.db}`,
    `tracks      verdict${contextEnabled ? ' · context' : ''}${rhetoricEnabled ? ' · rhetoric' : ''}`,
    `token cap   ${maxTokens.toLocaleString()} (--max-tokens; web searches are counted and priced in the estimate, not weighted into the cap)`,
    `cost est.   price table dated ${prices.as_of}${prices.overridden.length > 0 ? `, overridden for ${prices.overridden.join(', ')}` : ', an estimate, not a bill; --price / --search-price override'}`,
    `twitch      ${values.twitch ? `chat only as ${twitchEnv.channel}${values.dry ? ' (--dry: not connected)' : ''}, !log -> ${values['public-log-url'] ?? 'not public yet'}` : 'off'}`,
    `pre-air     ${holdEnabled ? 'hold on' : 'hold OFF'}`,
    `event date  ${eventDate}`,
  ];
  console.log(`\n${lines.join('\n')}\n`);
}
