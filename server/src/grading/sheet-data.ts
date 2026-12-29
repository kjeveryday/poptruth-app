// ── Grading sheet — what the sheet shows ──────────────────────────────────────
//
// A person grades a finished run in one self-contained HTML file. This builds the
// data that file renders: every rated claim, every claim that was checked and not
// rated, and the whole transcript, each with the facts a grader needs and nothing
// interpreted.
//
// The log projection (log/projection.ts) supplies what it already settles: resolved
// speakers, the turn structure, card numbers, retractions, and the ids the log page
// grades by. A verdict's id here IS the log page's claim_id, so grades made here
// import into the same grading file and line up. The raw events supply what the
// projection does not carry: the receipt flags (headline, self_reported, interested),
// the recorded `claim.unrated` reason code, and the wall-clock arrival times that
// latency is measured from.
//
// Non-goals:
//   - No judgment. Nothing here decides whether a verdict was right.
//   - No per-lens explanations: the record does not keep them. A verdict carries each
//     lens's rating and one panel explanation, and the sheet shows exactly that.
//   - No writes. The event log is read and never touched.

import type { ConfidenceLabel, Envelope, PanelOutcome, SourceRef, Verdict } from '../core/envelope.ts';
import { computeLog } from '../log/projection.ts';
import type { ItemStatus, LogUnratedItem, LogVerdictItem } from '../log/types.ts';

export const SHEET_SCHEMA_VERSION = 1 as const;

export interface SheetSpeaker {
  key: string;
  label: string;
}

export interface SheetSource {
  url: string;
  publisher: string;
  title: string | null;
  published: string | null;
  /** The excerpt the panel saw. Source text, not model text, but long: shown on request. */
  snippet: string | null;
  /** The verified receipt, verbatim. */
  quote: string | null;
  /** The quote is the source's headline. */
  headline: boolean;
  /** The headline reports the claimant asserting the claim, so it was not quotable. */
  title_self_reported: boolean;
  self_reported: boolean;
  interested: boolean;
  tier: number | null;
}

export interface SheetVerdict {
  kind: 'verdict';
  /** The `verdict` event id: the log page's claim_id, and the grading key. */
  id: string;
  card_number: number | null;
  /** Start of the first transcript line the claim came from. Sort key. */
  said_at: number;
  aired_at: number;
  /** The speaker as the log page shows it: the voice's final attribution, after any reassignment. */
  speaker: SheetSpeaker;
  /**
   * Who the verdict named when it was made (`speaker_roster_id`, by roster name), which is what
   * the card aired with. Null when that is the same as `speaker`; "unattributed" when it named nobody.
   */
  aired_speaker: string | null;
  claim: string;
  claim_label: string;
  /** What aired. */
  verdict: Verdict;
  status: ItemStatus;
  /** False when a veto caught it inside the pre-air hold. */
  aired: boolean;
  corrected_to: Verdict | null;
  confidence: number | null;
  confidence_label: ConfidenceLabel | null;
  outcome: PanelOutcome | null;
  lens_verdicts: Record<string, Verdict>;
  /** The panel's explanation. Model-written. */
  explanation: string;
  sources: SheetSource[];
  line_ids: string[];
  /**
   * Seconds from the last source line arriving on the bus to the verdict event, by wall
   * clock (`emitted_at`, which is for latency measurement only). Null if no source line
   * is in the record.
   */
  latency_s: number | null;
}

export interface SheetUnrated {
  kind: 'unrated';
  /** The `claim.unrated` event id, or the `verdict` id for a rating that never aired. */
  id: string;
  said_at: number;
  speaker: SheetSpeaker | null;
  claim: string;
  /** The recorded reason code (`claim.unrated.reason`), or the log's reason for a verdict that never aired. */
  reason_code: string;
  /** The log page's wording of that reason. */
  reason: string;
  /** The rating that was prepared, for a verdict that never aired. Null for `claim.unrated`. */
  prepared_verdict: Verdict | null;
  /** Times the same claim was extracted again and not re-checked. */
  said_again: number;
  line_ids: string[];
}

export type SheetItem = SheetVerdict | SheetUnrated;

export interface SheetLine {
  id: string;
  seq: number;
  start: number;
  end: number;
  speaker: SheetSpeaker;
  /** The line's attribution when it was transcribed, when a later reassignment changed it. Else null. */
  live_label: string | null;
  text: string;
  /** Failed the transcription confidence gate. */
  unreliable: boolean;
  /** Sheet items that cite this line. */
  item_ids: string[];
}

export interface SheetData {
  schema: typeof SHEET_SCHEMA_VERSION;
  session_id: string;
  title: string;
  started_at: string | null;
  duration_s: number | null;
  ended: boolean;
  through_seq: number;
  blocklist_version: string | null;
  /** Verdicts and not-rated claims together, in the order they were said. */
  items: SheetItem[];
  lines: SheetLine[];
  counts: { verdicts: number; unrated: number; lines: number };
}

// ── Build ─────────────────────────────────────────────────────────────────────

const ms = (iso: string): number => Date.parse(iso);

function sheetSource(s: SourceRef): SheetSource {
  return {
    url: s.url,
    publisher: s.publisher,
    title: s.title ?? null,
    published: s.published ?? null,
    snippet: s.snippet ?? null,
    quote: s.quote ?? null,
    headline: s.quote_is_title === true,
    title_self_reported: s.title_self_reported === true,
    self_reported: s.self_reported === true,
    interested: s.interested === true,
    tier: s.tier ?? null,
  };
}

export function buildSheetData(sessionId: string, events: readonly Envelope[]): SheetData {
  const projection = computeLog(sessionId, events, { audience: 'operator' });
  const byId = new Map(events.map((e) => [e.id, e] as const));
  const rosterName = new Map(projection.roster.map((r) => [r.id, r.name] as const));
  const liveLabel = (rosterId: string | null, fallback: string): string => (rosterId === null ? fallback : (rosterName.get(rosterId) ?? rosterId));

  const lines: SheetLine[] = [];
  const lineById = new Map<string, SheetLine>();
  const verdictItems: LogVerdictItem[] = [];
  const unratedItems: LogUnratedItem[] = [];
  for (const turn of projection.turns) {
    for (const u of turn.utterances) {
      const raw = byId.get(u.id) as Envelope<'utterance'> | undefined;
      const live = raw ? liveLabel(raw.payload.speaker.roster_id, raw.payload.speaker.label) : turn.speaker.label;
      const line: SheetLine = {
        id: u.id,
        seq: u.seq,
        start: u.media_ts_start,
        end: u.media_ts_end,
        speaker: { key: turn.speaker.key, label: turn.speaker.label },
        live_label: live === turn.speaker.label ? null : live,
        text: u.text,
        unreliable: u.unreliable,
        item_ids: [],
      };
      lines.push(line);
      lineById.set(line.id, line);
      for (const item of u.items) {
        if (item.kind === 'verdict') verdictItems.push(item);
        else if (item.kind === 'unrated') unratedItems.push(item);
      }
    }
  }

  const sourceLineIds = (id: string): string[] => {
    const evt = byId.get(id);
    const p = (evt?.payload ?? {}) as { source_utterance_ids?: unknown };
    return Array.isArray(p.source_utterance_ids)
      ? p.source_utterance_ids.filter((x): x is string => typeof x === 'string' && lineById.has(x))
      : [];
  };
  const saidAt = (lineIds: readonly string[], fallback: number): number =>
    lineIds.length === 0 ? fallback : Math.min(...lineIds.map((l) => lineById.get(l)!.start));

  const items: SheetItem[] = [];

  for (const v of verdictItems) {
    const evt = byId.get(v.id) as Envelope<'verdict'> | undefined;
    if (!evt) continue;
    const lineIds = sourceLineIds(v.id);
    const named = evt.payload.speaker_roster_id === null ? 'unattributed' : liveLabel(evt.payload.speaker_roster_id, '');
    const arrivals = lineIds.map((l) => byId.get(l)).filter((e): e is Envelope => e !== undefined).map((e) => ms(e.emitted_at));
    items.push({
      kind: 'verdict',
      id: v.id,
      card_number: v.card_number,
      said_at: saidAt(lineIds, evt.media_ts),
      aired_at: v.aired_at,
      speaker: { key: v.speaker.key, label: v.speaker.label },
      aired_speaker: named === v.speaker.label ? null : named,
      claim: evt.payload.claim,
      claim_label: v.claim_label,
      verdict: evt.payload.verdict,
      status: v.status,
      aired: v.retraction ? v.retraction.aired : true,
      corrected_to: v.correction ? v.correction.to_verdict : null,
      confidence: evt.payload.confidence,
      confidence_label: evt.payload.confidence_label,
      outcome: evt.payload.panel?.outcome ?? null,
      lens_verdicts: { ...(evt.payload.panel?.lens_verdicts ?? {}) },
      explanation: evt.payload.explanation,
      sources: evt.payload.sources.map(sheetSource),
      line_ids: lineIds,
      latency_s: arrivals.length === 0 ? null : Math.round((ms(evt.emitted_at) - Math.max(...arrivals)) / 100) / 10,
    });
  }

  for (const u of unratedItems) {
    const evt = byId.get(u.id);
    if (!evt) continue;
    const lineIds = sourceLineIds(u.id);
    const isEvent = evt.type === 'claim.unrated';
    const raw = (evt.payload ?? {}) as { reason?: unknown; verdict?: unknown };
    items.push({
      kind: 'unrated',
      id: u.id,
      said_at: saidAt(lineIds, u.media_ts),
      speaker: u.speaker ? { key: u.speaker.key, label: u.speaker.label } : null,
      claim: u.claim,
      reason_code: isEvent && typeof raw.reason === 'string' ? raw.reason : u.reason_code,
      reason: u.reason,
      prepared_verdict: !isEvent && typeof raw.verdict === 'string' ? (raw.verdict as Verdict) : null,
      said_again: u.said_again?.count ?? 0,
      line_ids: lineIds,
    });
  }

  items.sort((a, b) => a.said_at - b.said_at || (a.kind === b.kind ? 0 : a.kind === 'verdict' ? -1 : 1));
  for (const item of items) {
    for (const l of item.line_ids) lineById.get(l)!.item_ids.push(item.id);
  }

  return {
    schema: SHEET_SCHEMA_VERSION,
    session_id: projection.session_id,
    title: projection.title,
    started_at: projection.started_at,
    duration_s: projection.duration_s,
    ended: projection.ended,
    through_seq: projection.through_seq,
    blocklist_version: projection.blocklist_version,
    items,
    lines,
    counts: {
      verdicts: items.filter((i) => i.kind === 'verdict').length,
      unrated: items.filter((i) => i.kind === 'unrated').length,
      lines: lines.length,
    },
  };
}
