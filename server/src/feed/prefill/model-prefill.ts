// ── Roster pre-fill — model path ────────────────────────────────────────────
//
// PRD live-event-feed.md §4.7 rules 28-29, §7.1. Runs only on a regex miss
// (title-regex.ts), at session creation, and never during a live session — up
// to 10s latency is acceptable (§7.1: "Not on the live path.").
//
// Model: claude-haiku-4-5-20251001 (CLAUDE.md: fast / high-frequency
// classification). Output is enforced with output_config.format against the
// exact schema in PRD §7.1 — never parsed from free text.
//
// Rule 29 is absolute: any error, malformed output, or confidence "LOW"
// returns an EMPTY roster (represented here as `null`). A wrong pre-filled
// name the operator doesn't notice is worse than a blank field they have to
// fill in — so this module never partially trusts a low-confidence result,
// and never falls back to a heuristic guess of its own.
//
// Non-goals: no id minting (index.ts owns that, per PRD 4.7's "the operator
// review step... is what makes a cheap first guess safe" — ids are assigned
// once, in one place, regardless of which path produced the names), no retry
// beyond whatever the LlmClient itself does, no merging with the regex result.

import { HAIKU_4_5 } from '../../llm/index.ts';
import type { LlmClient } from '../../llm/index.ts';
import type { SpeakerRole } from '../../core/envelope.ts';
import type { PrefillInput } from '../types.ts';

// ── Output schema — PRD §7.1, verbatim ───────────────────────────────────────

const PARTICIPANT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    full_name: { type: 'string' },
    role: { type: 'string', enum: ['participant', 'moderator'] },
  },
  required: ['name', 'role'],
  additionalProperties: false,
} as const;

const PREFILL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    participants: { type: 'array', items: PARTICIPANT_SCHEMA },
    event_date: { type: 'string' },
    confidence: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
  },
  required: ['participants', 'confidence'],
  additionalProperties: false,
} as const;

interface ModelPrefillResponse {
  participants: Array<{ name: string; full_name?: string; role: SpeakerRole }>;
  event_date?: string;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
}

const SYSTEM_PROMPT = [
  "You extract the participants of a live political or news event from its page",
  'title, meta description, and any structured metadata pulled from its URL.',
  '',
  'Return only what the input actually supports. If you cannot identify at',
  'least one participant with reasonable confidence, return an empty',
  'participants array and confidence "LOW" rather than guessing. A wrong name',
  'that goes unnoticed is worse than an honest "I don\'t know."',
].join('\n');

/** What model-prefill.ts hands back to the router (index.ts) on success. */
export interface ModelPrefillOutcome {
  participants: Array<{ name: string; full_name?: string; role: SpeakerRole }>;
  event_date?: string;
}

function buildUserText(input: PrefillInput): string {
  const lines = [`Title: ${input.title}`];
  if (input.metaDescription) lines.push(`Meta description: ${input.metaDescription}`);
  if (input.url) lines.push(`URL: ${input.url}`);
  return lines.join('\n');
}

function isSpeakerRole(value: unknown): value is SpeakerRole {
  return value === 'participant' || value === 'moderator';
}

/**
 * Rejects anything the schema should have prevented but a caller shouldn't
 * trust blindly anyway — belt-and-suspenders against a malformed response
 * (PRD rule 29: "malformed output... return an empty roster").
 */
function isWellFormed(value: unknown): value is ModelPrefillResponse {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;

  if (obj.confidence !== 'HIGH' && obj.confidence !== 'MEDIUM' && obj.confidence !== 'LOW') return false;
  if (!Array.isArray(obj.participants)) return false;
  if (obj.event_date !== undefined && typeof obj.event_date !== 'string') return false;

  for (const participant of obj.participants) {
    if (typeof participant !== 'object' || participant === null) return false;
    const p = participant as Record<string, unknown>;
    if (typeof p.name !== 'string') return false;
    if (!isSpeakerRole(p.role)) return false;
    if (p.full_name !== undefined && typeof p.full_name !== 'string') return false;
  }

  return true;
}

/**
 * Runs the single structured model call for roster pre-fill. Returns `null`
 * whenever PRD rule 29 says to return an empty roster: a client error, a
 * malformed response, or `confidence: "LOW"`. The router (index.ts) turns a
 * non-null outcome into RosterEntry objects.
 */
export async function modelPrefill(
  client: LlmClient,
  input: PrefillInput,
): Promise<ModelPrefillOutcome | null> {
  let raw: unknown;
  try {
    const result = await client.structuredComplete<unknown>({
      model: HAIKU_4_5,
      system: [{ type: 'text', text: SYSTEM_PROMPT }],
      messages: [{ role: 'user', content: buildUserText(input) }],
      maxTokens: 1024,
      outputSchema: { name: 'roster_prefill', schema: PREFILL_OUTPUT_SCHEMA },
    });
    raw = result.data;
  } catch {
    // Rule 29: any error returns an empty roster.
    return null;
  }

  if (!isWellFormed(raw)) {
    // Rule 29: malformed output returns an empty roster.
    return null;
  }

  if (raw.confidence === 'LOW') {
    // Rule 29: never partially trust a low-confidence result.
    return null;
  }

  return {
    participants: raw.participants,
    ...(raw.event_date !== undefined ? { event_date: raw.event_date } : {}),
  };
}
