// ── Full-session transcript memory — §4.1 ────────────────────────────────────
//
// The rhetoric track's memory of everything said in the session. Two rules
// govern this file more than any other in the track:
//
//   1. Never window, summarise, or truncate (§4.1 rule 1) — this is exactly
//      the shape prompt caching wants: a stable, append-only prefix. See §6
//      and lenses.ts for how that prefix gets reused across calls.
//   2. Exclude `suppressed: true` utterances (§3.1) — a finding built on a
//      mis-transcribed span is a finding about words nobody said. Suppressed
//      utterances are filtered at ingestion and never enter `entries` at all.
//
// Non-goals: no lens calls, no span verification, no trigger/turn logic
// (trigger.ts). This file only remembers what was said and who said it, and
// keeps that memory correct under two kinds of correction: §4.8 speaker
// reassignment (both for transcript entries and for already-emitted
// findings) and §5's "transcript exceeds the context window" edge case.

import { estimateTokens } from '../llm/index.ts';
import type {
  Envelope,
  GishGallopFinding,
  RhetoricFindingPayload,
  RhetoricSpanFinding,
} from '../core/envelope.ts';
import type { TranscriptEntry, TranscriptMemory } from './types.ts';

// ── §5: context-window overflow ──────────────────────────────────────────────
//
// "Should not occur within one event" — this is a rare, loud-failure edge
// case, not a normal operating mode. Sonnet 5's context window is 1M tokens
// (claude-api skill, cached 2026-06-24); PRD §5 names the fallback size
// explicitly ("the most recent 200k tokens"), so that part is pinned, not a
// guess.
//
// Exposed as options (not hardcoded) purely so tests can exercise the
// overflow path without building a multi-million-character fixture — the
// production defaults are these two constants.

export const CONTEXT_WINDOW_TOKENS = 1_000_000;
export const OVERFLOW_FALLBACK_TOKENS = 200_000;

/**
 * The concrete capability set this file's TranscriptMemory implementation
 * offers beyond the bare seam. Two extras, both needed downstream:
 *
 *   - `allEntries()` — the true, never-windowed history. spans.ts needs this
 *     for span verification (§4.4) even after `entries` has fallen back to
 *     the most recent 200k tokens (§5) — a referent from before the fallback
 *     window must still verify.
 *   - `isSuppressed(eventId)` — lets spans.ts tell §5's "referent span is
 *     from a suppressed utterance" apart from "this event id doesn't exist
 *     at all", even though suppressed utterances are never appended to
 *     `entries`/`allEntries()` in the first place (rule 2 above). Without
 *     this, both cases look identical from the outside — `textOf` returning
 *     `null` — and the two SpanFailure values in types.ts would collapse
 *     into one.
 *
 * spans.ts accepts the bare `TranscriptMemory` per its sealed interface and
 * duck-types these on at runtime (see spans.ts's `fullEntries`/
 * `isSuppressedEventId`), so a hand-rolled test double that only implements
 * the base interface still works — it just degrades to the windowed view and
 * "never suppressed", which is the correct, honest degradation for a memory
 * that doesn't track suppression at all.
 */
export interface RhetoricTranscriptMemory extends TranscriptMemory {
  allEntries(): readonly TranscriptEntry[];
  isSuppressed(eventId: string): boolean;
  /** Not part of the public read surface — ingestUtterance() is the only
   *  caller. Records that an event id was seen and suppressed, so
   *  isSuppressed() can distinguish it from an id this memory never saw. */
  markSuppressed(eventId: string): void;
  /**
   * §4.8, keyed by diarization id (what `speaker.reassigned` carries). Rebinds every
   * entry that arrived under `diarizationId` — plus, for a hand-built entry with no
   * diarization id, every entry currently under `fromRosterId` — and returns the event
   * ids it changed. Keyed this way a swap (A→B, then B→A) lands correctly: each half
   * touches only its own voice, where matching on roster id would let the second half
   * undo the first. With `fromMediaTs`, only entries at or after it: one id can cover two
   * people, and a correction about the second leaves the first's lines alone.
   */
  reassign(diarizationId: number, fromRosterId: string | null, toRosterId: string | null, fromMediaTs?: number): string[];
  /** Bumped by every reassign() that changed something. */
  revision(): number;
  /** True when `eventId` was rebound by a reassign() after `revision` was read. */
  reassignedSince(eventId: string, revision: number): boolean;
  /** The CURRENT speaker of an event, or `undefined` if the event is not in the transcript. */
  speakerOf(eventId: string): string | null | undefined;
}

export interface TranscriptMemoryOptions {
  /** Called once per overflow (not once per read) when the transcript
   *  exceeds `contextWindowTokens` and `entries` falls back to the most
   *  recent `fallbackTokens` tokens. Defaults to a loud console.error, per
   *  §5's "log loudly." */
  onOverflow?: (detail: string) => void;
  /** Testing seam. Defaults to CONTEXT_WINDOW_TOKENS. */
  contextWindowTokens?: number;
  /** Testing seam. Defaults to OVERFLOW_FALLBACK_TOKENS. */
  fallbackTokens?: number;
}

function sliceToRecentTokens(
  entries: readonly TranscriptEntry[],
  tokenBudget: number,
): readonly TranscriptEntry[] {
  let total = 0;
  let startIndex = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    total += estimateTokens(entries[i]!.text);
    startIndex = i;
    if (total >= tokenBudget) break;
  }
  return entries.slice(startIndex);
}

export function createTranscriptMemory(
  options: TranscriptMemoryOptions = {},
): RhetoricTranscriptMemory {
  const onOverflow =
    options.onOverflow ?? ((detail: string) => console.error(`[rhetoric/transcript] ${detail}`));
  const contextWindowTokens = options.contextWindowTokens ?? CONTEXT_WINDOW_TOKENS;
  const fallbackTokens = options.fallbackTokens ?? OVERFLOW_FALLBACK_TOKENS;

  // The only store. `entries` (the seam property) computes a view over this
  // on every read; it never discards anything itself — append-only really
  // means append-only (rule 1), the §5 fallback is a *view*, not a deletion.
  const store: TranscriptEntry[] = [];
  const suppressedEventIds = new Set<string>();
  let overflowLogged = false;
  // Reassignment bookkeeping. `touchedAt` maps an event id to the revision that last
  // rebound it, so an evaluation that started at revision R can ask whether anything it
  // rests on moved underneath it.
  let revision = 0;
  const touchedAt = new Map<string, number>();

  function totalEstimatedTokens(): number {
    let total = 0;
    for (const e of store) total += estimateTokens(e.text);
    return total;
  }

  const memory: RhetoricTranscriptMemory = {
    get entries(): readonly TranscriptEntry[] {
      const total = totalEstimatedTokens();
      if (total <= contextWindowTokens) {
        overflowLogged = false; // a later reattribute/shrink could bring it back under
        return store;
      }
      if (!overflowLogged) {
        overflowLogged = true;
        onOverflow(
          `transcript reached ~${total} estimated tokens, exceeding the ${contextWindowTokens}-token ` +
            `context window within a single event — this should not happen (§5). Falling back to the ` +
            `most recent ~${fallbackTokens} tokens for lens prompts. Full history remains available via ` +
            `allEntries()/textOf() for span verification.`,
        );
      }
      return sliceToRecentTokens(store, fallbackTokens);
    },

    allEntries(): readonly TranscriptEntry[] {
      return store;
    },

    isSuppressed(eventId: string): boolean {
      return suppressedEventIds.has(eventId);
    },

    markSuppressed(eventId: string): void {
      suppressedEventIds.add(eventId);
    },

    append(entry: TranscriptEntry): void {
      store.push(entry);
    },

    textOf(eventId: string): string | null {
      // Always searches the full, unwindowed store — span verification must
      // still be able to confirm a quote against history that has fallen out
      // of the §5 fallback window used for lens prompts.
      const found = store.find((e) => e.event_id === eventId);
      return found ? found.text : null;
    },

    reattribute(fromRosterId: string | null, toRosterId: string | null): void {
      for (const entry of store) {
        if (entry.speaker_roster_id === fromRosterId) {
          entry.speaker_roster_id = toRosterId;
        }
      }
    },

    reassign(diarizationId, fromRosterId, toRosterId, fromMediaTs): string[] {
      const changed: string[] = [];
      for (const entry of store) {
        if (fromMediaTs !== undefined && entry.media_ts < fromMediaTs) continue;
        const matches =
          entry.diarization_id !== undefined
            ? entry.diarization_id === diarizationId
            : fromRosterId !== null && entry.speaker_roster_id === fromRosterId;
        if (!matches) continue;
        entry.speaker_roster_id = toRosterId;
        changed.push(entry.event_id);
      }
      if (changed.length > 0) {
        revision++;
        for (const id of changed) touchedAt.set(id, revision);
      }
      return changed;
    },

    revision(): number {
      return revision;
    },

    reassignedSince(eventId: string, since: number): boolean {
      return (touchedAt.get(eventId) ?? 0) > since;
    },

    speakerOf(eventId: string): string | null | undefined {
      const found = store.find((e) => e.event_id === eventId);
      return found ? found.speaker_roster_id : undefined;
    },
  };

  return memory;
}

// ── Ingestion from the event bus ─────────────────────────────────────────────
//
// `entryFromUtterance` / `ingestUtterance` are the one and only path an
// `utterance` envelope should take into transcript memory. Rule 2 above lives
// here: a suppressed utterance is recorded as suppressed (so spans.ts can
// still recognise a referent that points at it) but is never appended to the
// transcript entries themselves.

export function entryFromUtterance(event: Envelope<'utterance'>): TranscriptEntry | null {
  if (event.payload.suppressed) return null;
  return {
    event_id: event.id,
    media_ts: event.media_ts,
    speaker_roster_id: event.payload.speaker.roster_id,
    speaker_label: event.payload.speaker.label,
    text: event.payload.text,
    diarization_id: event.payload.speaker.diarization_id,
    ...(event.payload.low_confidence_spans.length > 0 ? { low_confidence_spans: event.payload.low_confidence_spans } : {}),
  };
}

/**
 * Ingests one `utterance` envelope. Returns the appended entry, or `null` for
 * a suppressed utterance (which is recorded as suppressed but never
 * appended — see the module comment). trigger.ts calls this for every
 * `utterance` it sees, before deciding anything about turn boundaries.
 */
export function ingestUtterance(
  memory: RhetoricTranscriptMemory,
  event: Envelope<'utterance'>,
): TranscriptEntry | null {
  if (event.payload.suppressed) {
    memory.markSuppressed(event.id);
    return null;
  }
  const entry = entryFromUtterance(event);
  if (entry) memory.append(entry);
  return entry;
}

// ── §4.8 / acceptance 10: finding reattribution and retraction ──────────────
//
// speaker.reassigned corrects who a diarization id is bound to. Two distinct
// effects on already-emitted findings, per §4.8 rule 27:
//
//   - If the reassignment changes who SPOKE the quoted line: the finding is still
//     valid, just credited to the corrected roster id. The overlay relabels the card
//     from the voice that spoke its quoted line, so nothing is re-emitted; the registry's own copy is updated so a later
//     reassignment sees the right speaker.
//   - If it changes who SAID THE REFERENT (the technique's target): RETRACT rather than
//     re-attribute. A straw man "against" the wrong person isn't a straw man against
//     the right one just because we swap the id, so the safe move is to withdraw the
//     accusation entirely, not silently reassign it.
//
// The registry is told WHICH EVENTS a reassignment rebound (TranscriptMemory.reassign
// returns them) rather than matching on roster ids. That is what makes a swap safe:
// the binder emits A→B then B→A, and matching on roster ids would let the second half
// rewrite what the first half just corrected — collapsing both speakers into one.
//
// The registry keeps its OWN COPY of every finding. The object a track hands it is the
// bus event's payload, which the log and every other subscriber also hold; rewriting
// it in place would rewrite history for all of them.
//
// A null `fromRosterId` is a deliberate no-op: a voice that was unbound is not a
// specific person, so binding it later must not rewrite or withdraw findings that
// merely involved an unidentified party.

export interface ReattributionOutcome {
  /** Event ids of findings whose SPEAKER was corrected. */
  reattributed: string[];
  /** Findings that must be withdrawn, by the event id they went out under. */
  retracted: Array<{ event_id: string; summary: string }>;
}

/** One rebinding, as `TranscriptMemory.reassign` reports it. */
export interface Reassignment {
  from_roster_id: string | null;
  to_roster_id: string | null;
  /** Event ids whose speaker was rebound. */
  affected_event_ids: ReadonlySet<string>;
}

type RegisteredFinding =
  | { kind: 'span'; event_id: string; finding: RhetoricSpanFinding }
  | { kind: 'gish'; event_id: string; finding: GishGallopFinding };

export interface FindingRegistry {
  /** Record a finding as emitted, under the event id it went out with. Stores a copy. */
  record(eventId: string, finding: RhetoricFindingPayload): void;
  /** §4.8 rules 26-27. */
  reassign(change: Reassignment): ReattributionOutcome;
  /** Drops a finding from the registry (it was vetoed). */
  forget(eventId: string): void;
  /** A snapshot copy of what is registered, for inspection. */
  all(): readonly RhetoricFindingPayload[];
  /** The registry's current view of one finding's speaker, if it is registered. */
  speakerOf(eventId: string): string | null | undefined;
}

function gishSummary(f: GishGallopFinding): string {
  return `gish_gallop: ${f.claims_per_minute.toFixed(1)} claims/min, ${(f.unsupported_ratio * 100).toFixed(0)}% not supported`;
}

export function createFindingRegistry(): FindingRegistry {
  const findings = new Map<string, RegisteredFinding>();

  return {
    record(eventId, finding): void {
      const copy = structuredClone(finding);
      findings.set(
        eventId,
        copy.technique === 'gish_gallop'
          ? { kind: 'gish', event_id: eventId, finding: copy }
          : { kind: 'span', event_id: eventId, finding: copy },
      );
    },

    reassign(change): ReattributionOutcome {
      const reattributed: string[] = [];
      const retracted: Array<{ event_id: string; summary: string }> = [];
      if (change.from_roster_id === null) return { reattributed, retracted };

      for (const [eventId, entry] of [...findings]) {
        if (entry.kind === 'gish') {
          // Its speaker lost utterances, so the count the finding states is no longer
          // true of them. A speaker who GAINED some is understated, not wrong.
          if (entry.finding.speaker_roster_id === change.from_roster_id) {
            findings.delete(eventId);
            retracted.push({ event_id: eventId, summary: gishSummary(entry.finding) });
          }
          continue;
        }
        const { finding } = entry;
        const referentMoved = change.affected_event_ids.has(finding.referent_span.event_id);
        const quotedMoved = change.affected_event_ids.has(finding.quoted_span.event_id);
        if (referentMoved) {
          // Rule 27: target changes retract, they never re-attribute.
          findings.delete(eventId);
          retracted.push({ event_id: eventId, summary: finding.summary });
        } else if (quotedMoved) {
          if (change.to_roster_id === null) {
            // Nobody to credit it to any more.
            findings.delete(eventId);
            retracted.push({ event_id: eventId, summary: finding.summary });
          } else {
            finding.speaker_roster_id = change.to_roster_id;
            reattributed.push(eventId);
          }
        }
      }
      return { reattributed, retracted };
    },

    forget(eventId): void {
      findings.delete(eventId);
    },

    all(): readonly RhetoricFindingPayload[] {
      return [...findings.values()].map((e) => structuredClone(e.finding));
    },

    speakerOf(eventId): string | null | undefined {
      return findings.get(eventId)?.finding.speaker_roster_id;
    },
  };
}
