// ── Topic and entity detection — §4.1, §7.1 ───────────────────────────────────
//
// Answers, on a slow 30-second cadence, "what is being discussed right now,
// and who?" Every TOPIC_DETECT_INTERVAL_S (30s) of MEDIA time — never wall
// clock, because the broadcast runs ~45s delayed and a re-run processes an
// entire event faster than real time — a single Haiku call classifies the
// current topic from the last TOPIC_LOOKBACK_S (90s) of transcript and
// extracts which roster participants are involved.
//
// Two pieces live here:
//   - HaikuTopicDetector: the model call itself (§7.1's exact schema, one
//     structured call, CLAUDE.md non-negotiable 5).
//   - attachTopicDetection: the bus-driven cadence that decides WHEN to call
//     it, buffers the lookback transcript, excludes suppressed utterances
//     (§3.1), and holds current topic/entities as track state (§4.1 rule 4).
//
// Non-goals: no retrieval, no bubble selection or copywriting (owned by
// selection.ts), no throttling of whether a topic change actually produces a
// bubble — the 90s minimum-bubble-interval and screen-occupancy gates live in
// occupancy.ts, not here. This file only decides the topic and who it's
// about; it never decides whether anything airs.

import { claimRestsOnDoubt, type DoubtfulUtterance } from '../feed/confidence/doubt.ts';
import { HAIKU_4_5 } from '../llm/index.ts';
import type { LlmClient } from '../llm/index.ts';
import type { SessionBus } from '../core/bus.ts';
import type { Envelope, MediaTs, RosterEntry } from '../core/envelope.ts';
import {
  TOPIC_DETECT_INTERVAL_S,
  TOPIC_LOOKBACK_S,
  type ContextDefectSink,
  type TopicDetector,
  type TopicReading,
} from './types.ts';

// ── Output schema (§7.1, exact) ───────────────────────────────────────────────

const TOPIC_DETECTION_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    topic_changed: { type: 'boolean' },
    entities: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['topic', 'topic_changed', 'entities'],
  additionalProperties: false,
} as const;

interface RawTopicReading {
  topic: string;
  topic_changed: boolean;
  entities: string[];
}

/**
 * Belt-and-suspenders shape check, same role as fast-pass.ts's
 * isWellFormedFastPassResponse(): structured outputs *should* guarantee this,
 * but a caller shouldn't trust that blindly. Any failure here is a logged
 * `schema_violation` defect (§6), never a silently wrong reading.
 */
function isWellFormedTopicReading(value: unknown): value is RawTopicReading {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.topic !== 'string') return false;
  if (typeof obj.topic_changed !== 'boolean') return false;
  if (!Array.isArray(obj.entities)) return false;
  if (!obj.entities.every((e) => typeof e === 'string')) return false;
  return true;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Prompt construction ───────────────────────────────────────────────────────

function formatRoster(roster: readonly RosterEntry[]): string {
  if (roster.length === 0) return '(no roster participants configured for this session)';
  return roster
    .map((r) => {
      const display = r.full_name ?? r.name;
      const alsoCalled = r.full_name && r.full_name !== r.name ? ` (also called ${r.name})` : '';
      return `- ${r.id}: ${display}${alsoCalled}`;
    })
    .join('\n');
}

/**
 * Marked cacheable in detect() below. Built once per HaikuTopicDetector
 * instance (the roster is session-scoped and does not change per call), so
 * it is byte-identical across every detection pass in a session — the
 * property prompt caching needs.
 *
 * CLAUDE.md / this task: Haiku 4.5's minimum cacheable prefix is 4096
 * tokens. See detection.test.ts for the measured estimate against that
 * floor, and the honest answer about whether this prompt clears it —
 * verdict-track's fast pass has this same shape of prompt at ~600-700
 * tokens and does not cache; do not assume this one is different without
 * checking.
 */
function buildSystemPrompt(roster: readonly RosterEntry[]): string {
  return [
    'You classify the current topic of a live event transcript and identify',
    'which roster participants are being discussed right now. This is a slow,',
    'cheap pass that runs on its own loop — it has no dependency on any claim',
    'being detected or any verdict landing, and most of what it sees is filler',
    'between checkable moments. Do not fact-check, judge, or evaluate anything',
    'you read; you are only describing what the conversation is currently',
    'about.',
    '',
    'You will be given the current topic (or "none yet" for the first pass)',
    'and a transcript excerpt covering the last 90 seconds of media time.',
    '',
    'Report `topic`: a short phrase naming the subject being discussed right',
    'now (e.g. "federal minimum wage", "the vice-presidential debate rules").',
    '',
    'Report `topic_changed`: true only when the current topic is MATERIALLY',
    'different from the topic you were given. A minor rewording of the same',
    'subject, a clarifying follow-up question, or a brief aside that returns',
    'to the same subject is NOT a change — report topic_changed: false and',
    'repeat the same subject in `topic`. Only report true when the discussion',
    'has genuinely moved to a different subject.',
    '',
    'Roster for this session:',
    formatRoster(roster),
    '',
    'Report `entities`: the roster ids (copy the id exactly as listed above —',
    'never a name, and never an id you invent) of any roster participants who',
    'are currently being discussed, referenced by name, or referenced by a',
    'pronoun whose referent is clearly resolvable from the excerpt. If a',
    'pronoun could plausibly refer to more than one person, or has no clear',
    'antecedent anywhere in the excerpt, do NOT guess — leave that person out',
    'of `entities` entirely rather than naming a guess. A person who is',
    'discussed but is not on the roster above is never added to `entities`,',
    'no matter how they are named. An empty `entities` array is a common and',
    'entirely correct result.',
  ].join('\n');
}

function buildUserMessage(transcript: string, currentTopic: string | null): string {
  const topicLine = `Current topic: ${currentTopic ?? 'none yet'}.`;
  const body = transcript.trim().length > 0 ? transcript : '(no transcript content in the last 90 seconds)';
  return [topicLine, '', 'Transcript (last 90 seconds):', body].join('\n');
}

// ── HaikuTopicDetector ────────────────────────────────────────────────────────

export interface HaikuTopicDetectorDeps {
  client: LlmClient;
  /** Session roster. Entities in the response are filtered against this —
   *  §5 / §7.1: `entities` contains roster ids only. */
  roster: readonly RosterEntry[];
  onDefect?: ContextDefectSink;
}

export class HaikuTopicDetector implements TopicDetector {
  readonly #client: LlmClient;
  readonly #rosterIds: ReadonlySet<string>;
  readonly #systemPrompt: string;
  readonly #onDefect: ContextDefectSink;

  constructor(deps: HaikuTopicDetectorDeps) {
    this.#client = deps.client;
    this.#rosterIds = new Set(deps.roster.map((r) => r.id));
    this.#systemPrompt = buildSystemPrompt(deps.roster);
    this.#onDefect = deps.onDefect ?? (() => {});
  }

  /** The exact system prompt text this instance sends. Exposed for the
   *  cacheability measurement (detection.test.ts) — never for prompt reuse
   *  by another component; go through detect() for that. */
  get systemPrompt(): string {
    return this.#systemPrompt;
  }

  async detect(transcript: string, currentTopic: string | null): Promise<TopicReading> {
    let raw: unknown;
    try {
      const result = await this.#client.structuredComplete<unknown>({
        model: HAIKU_4_5,
        // Classification, not creative writing — deterministic triage,
        // same rationale as the verdict track's fast pass.
        temperature: 0,
        system: [{ type: 'text', text: this.#systemPrompt, cacheable: true }],
        messages: [{ role: 'user', content: buildUserMessage(transcript, currentTopic) }],
        maxTokens: 512,
        outputSchema: { name: 'topic_detection', schema: TOPIC_DETECTION_SCHEMA },
        // CLAUDE.md: raise retries above the SDK default on the live path —
        // a dropped detection pass silently stalls topic/entity state for a
        // whole 30s cycle.
        maxRetries: 4,
      });
      raw = result.data;
    } catch (err) {
      const detail = `topic detection model call failed: ${errorMessage(err)}`;
      this.#onDefect({
        kind: 'detection_error',
        detail,
        ...(currentTopic !== null ? { topic: currentTopic } : {}),
      });
      return this.#fallback(currentTopic, detail);
    }

    if (!isWellFormedTopicReading(raw)) {
      const detail = 'topic detection response did not match the expected schema';
      this.#onDefect({
        kind: 'schema_violation',
        detail,
        ...(currentTopic !== null ? { topic: currentTopic } : {}),
      });
      return this.#fallback(currentTopic, detail);
    }

    // §5 / §7.1: entities contains roster ids ONLY. A model that names
    // someone off-roster despite the prompt is filtered here, not trusted —
    // the same defense-in-depth pattern as fast-pass.ts's roster-vs-model
    // separation. This is normal filtering, not a defect: the edge-case
    // table treats "entity is not on the roster" as an expected outcome
    // (topic context only), not a schema problem.
    const entities = raw.entities.filter((id) => this.#rosterIds.has(id));

    return { topic: raw.topic, topic_changed: raw.topic_changed, entities };
  }

  /**
   * A failed or malformed pass must not fabricate a topic change or an
   * entity. §4.1 rule 4 says track state updates "on each pass" — that means
   * each SUCCESSFUL pass; a defect holds the previous topic and reports no
   * change, with no entities, so a caller never acts on a guess. `failed` says so, for the
   * record.
   */
  #fallback(currentTopic: string | null, failed: string): TopicReading {
    return { topic: currentTopic ?? '', topic_changed: false, entities: [], failed };
  }
}

// ── Detection loop — fires every 30s of MEDIA time (§4.1 rule 1) ─────────────
//
// Anchored to media time zero, not to the first utterance and never to
// Date.now(): nextDetectAt starts at TOPIC_DETECT_INTERVAL_S and advances by
// TOPIC_DETECT_INTERVAL_S each time it is crossed, so the cadence is a fixed
// schedule against the session's own media clock. A re-run processing the
// same session faster than real time reproduces the identical sequence of
// detection passes, at the identical media timestamps, as the live run did.

interface BufferedLine {
  line: string;
  media_ts: MediaTs;
  /** The line as the ASR gave it, with the spans it was unsure of (feed/confidence/doubt.ts). */
  doubt: DoubtfulUtterance;
}

export interface TopicDetectionDeps {
  detector: TopicDetector;
  /**
   * Names of the roster, so an entity can be checked against the doubtful words of the
   * lines it was drawn from. Omitted, an entity is never held back for doubt (a topic still is).
   */
  roster?: readonly RosterEntry[];
  /** Called after every successful pass, whether or not the topic changed —
   *  whether a bubble follows is occupancy.ts's and selection.ts's call. */
  onReading: (reading: TopicReading, atMediaTs: MediaTs) => void;
  /** A successful reading NOT handed to onReading because its topic rests on doubt. */
  onDoubtfulTopic?: (reading: TopicReading, atMediaTs: MediaTs, detail: string) => void;
  onDefect?: ContextDefectSink;
}

export interface TopicDetectionHandle {
  /** Detaches the bus subscription. Idempotent. */
  stop(): void;
  /** Awaits any in-flight detection call. Tests use this. */
  settle(): Promise<void>;
  readonly currentTopic: string | null;
  readonly currentEntities: readonly string[];
}

export function attachTopicDetection(bus: SessionBus, deps: TopicDetectionDeps): TopicDetectionHandle {
  const onDefect = deps.onDefect ?? (() => {});

  let buffer: BufferedLine[] = [];
  let currentTopic: string | null = null;
  let currentEntities: readonly string[] = [];
  let nextDetectAt: MediaTs = TOPIC_DETECT_INTERVAL_S;
  let inFlight: Promise<void> | null = null;

  const namesById = new Map((deps.roster ?? []).map((r) => [r.id, [r.name, r.full_name ?? r.name] as const]));

  /**
   * Doubt in the transcript: a word the ASR was unsure of that is a NUMBER or a NAME it was
   * not told to expect (`numeral`, `proper_noun`; never `expected_name`, never an ordinary
   * word — feed/confidence/doubt.ts). A topic or an entity that is built on such a word is
   * built on something that may not have been said, and a bubble about it would put an
   * unrelated person or figure's record on air. Checked against the lines the model was
   * actually shown.
   *
   *   - an ENTITY resting on doubt is dropped from the reading (the topic may stand without it);
   *   - a TOPIC resting on doubt is not acted on at all: no state change, no bubble pass.
   *
   * Checked here, after the model, not by hiding the words from it: the model is the one that
   * says what the topic IS, and this is the mechanical check that what it said does not rest on
   * a doubtful word. The next pass, 30 s later, sees the same words and decides again.
   */
  function restsOnDoubt(text: string, lines: readonly BufferedLine[]): string | null {
    for (const l of lines) {
      const span = claimRestsOnDoubt(text, l.doubt);
      if (span !== null) return l.doubt.text.slice(span.start, span.end);
    }
    return null;
  }

  function runDetection(atMediaTs: MediaTs): Promise<void> {
    const sent = buffer.slice();
    const transcript = sent.map((e) => e.line).join('\n');
    return deps
      .detector.detect(transcript, currentTopic)
      .then((reading) => {
        const doubtfulTopic = reading.topic === '' ? null : restsOnDoubt(reading.topic, sent);
        if (doubtfulTopic !== null) {
          const detail = `topic "${reading.topic}" rests on a word the transcript was unsure of ("${doubtfulTopic}") — not acted on`;
          onDefect({ kind: 'doubtful_input', detail, topic: reading.topic });
          deps.onDoubtfulTopic?.(reading, atMediaTs, detail);
          return;
        }
        const entities = reading.entities.filter((id) => {
          const names = namesById.get(id);
          if (names === undefined) return true;
          const doubtful = names.map((n) => restsOnDoubt(n, sent)).find((d) => d !== null);
          if (doubtful === undefined || doubtful === null) return true;
          onDefect({
            kind: 'doubtful_input',
            detail: `entity ${id} rests on a word the transcript was unsure of ("${doubtful}") — left out`,
            topic: reading.topic,
          });
          return false;
        });
        const acted: TopicReading = entities.length === reading.entities.length ? reading : { ...reading, entities };
        // §4.1 rule 4: track state updates on every successful pass.
        currentTopic = acted.topic;
        currentEntities = acted.entities;
        deps.onReading(acted, atMediaTs);
      })
      .catch((err: unknown) => {
        // Backstop for a TopicDetector implementation that throws instead of
        // handling its own failures — HaikuTopicDetector never does (see its
        // #fallback()). Track state is left untouched, matching a defect
        // pass: no fabricated change, no fabricated entity.
        onDefect({ kind: 'detection_error', detail: `topic detection loop failed: ${errorMessage(err)}` });
      });
  }

  const off = bus.on('utterance', (event: Envelope<'utterance'>) => {
    // §3.1: suppressed utterances are excluded from topic detection — their
    // text never enters the transcript buffer. They still advance the
    // media-time cadence check below: "every 30 seconds of media time" is a
    // pure passage-of-time cadence, not conditioned on how much of that time
    // produced usable transcript.
    if (!event.payload.suppressed) {
      const line = `[${event.payload.speaker.label}] ${event.payload.text}`;
      buffer.push({
        line,
        media_ts: event.media_ts,
        doubt: { text: event.payload.text, low_confidence_spans: event.payload.low_confidence_spans },
      });
      // §4.1 rule 1: only the last TOPIC_LOOKBACK_S (90s) of MEDIA time feeds
      // a pass — trimmed on every push so the buffer never holds stale
      // content even between detection passes.
      buffer = buffer.filter((e) => event.media_ts - e.media_ts <= TOPIC_LOOKBACK_S);
    }

    // A call already in flight is left to finish rather than stacking a
    // second concurrent one — nextDetectAt is only advanced once a pass
    // actually starts, so a utterance that arrives while busy simply retries
    // the check on the next one, with no queue of missed passes to burn
    // through.
    if (inFlight === null && event.media_ts >= nextDetectAt) {
      while (nextDetectAt <= event.media_ts) nextDetectAt += TOPIC_DETECT_INTERVAL_S;
      inFlight = runDetection(event.media_ts).finally(() => {
        inFlight = null;
      });
    }
  });

  return {
    stop(): void {
      off();
    },
    async settle(): Promise<void> {
      while (inFlight) {
        await inFlight;
      }
    },
    get currentTopic(): string | null {
      return currentTopic;
    },
    get currentEntities(): readonly string[] {
      return currentEntities;
    },
  };
}
