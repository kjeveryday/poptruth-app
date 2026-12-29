// ── Replay a recorded session through the feed's decisions ───────────────────
//
// A dev tool, not part of the live path. Reads the `utterance` events of a recorded
// session log (SQLite, table `events`, read-only) and answers two questions about the
// feed's judgment calls without a single ASR or model call:
//
//   1. What would the confidence gate have suppressed, under the legacy rule and under the
//      current one? (Per rule, with thresholds you can vary.)
//   2. Which speaker cues would have fired, when, and where would every voice have ended up?
//
// The log keeps the text, the mean confidence and the low-confidence SPANS of each
// utterance, but not the per-word confidences. Words are therefore reconstructed: those
// inside a logged span get the span's confidence, the rest get the value that reproduces
// the logged mean. That is exact for the gate's span and mean rules and for the share rule
// to within the ASR's own tokenisation; it is a reconstruction, and the report says so.
//
//   node --experimental-strip-types src/feed/replay-log.ts <log.db> \
//        --roster "Moderator:moderator,King=Rowan King,Al-Noor=Tariq Al-Noor" \
//        [--keyterms "a,b"] [--alias "Al Nur=Al-Noor"]
//
// The roster is a comma list of `Name[:role][=Full name]`, in binding order. The log is a
// transcript about real people: read it, never copy it into the repository.

import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

import { SessionBus } from '../core/bus.ts';
import { ManualMediaClock } from '../core/clock.ts';
import type { Envelope, RosterEntry, UtterancePayload } from '../core/envelope.ts';
import { buildKeyterms, parseKeytermsFlag } from './asr/keyterms.ts';
import { createConfidenceGate } from './confidence/gate.ts';
import { detectNumerals } from './confidence/numerals.ts';
import { detectProperNouns } from './confidence/proper-nouns.ts';
import { ExpectedTerms, RosterNameMatcher, parseAliasSpecs } from './names.ts';
import { TranscriptionPipeline } from './pipeline.ts';
import { parseRosterSpec } from './roster.ts';
import { RosterSpeakerBinder } from './speakers/binder.ts';
import { SpeakerCueEngine } from './speakers/cues.ts';
import { INITIAL_GATE_THRESHOLDS, type AsrUtterance, type AsrWord, type GateThresholds } from './types.ts';

// ── Reading ───────────────────────────────────────────────────────────────────

export interface LoggedUtterance {
  seq: number;
  payload: UtterancePayload;
}

export function readUtterances(dbPath: string): LoggedUtterance[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("select seq, payload_json from events where type = 'utterance' order by seq").all() as Array<{
      seq: number;
      payload_json: string;
    }>;
    return rows.map((r) => ({ seq: r.seq, payload: JSON.parse(r.payload_json) as UtterancePayload }));
  } finally {
    db.close();
  }
}

/** Words from the logged text, with confidences from the logged spans and mean. */
export function reconstructUtterance(p: UtterancePayload): AsrUtterance {
  const tokens = [...p.text.matchAll(/\S+/g)];
  const inSpan = tokens.map((t) =>
    p.low_confidence_spans.find((s) => t.index! < s.end && s.start < t.index! + t[0].length),
  );
  const lowSum = inSpan.reduce((a, s) => a + (s?.confidence ?? 0), 0);
  const lowCount = inSpan.filter((s) => s !== undefined).length;
  const restCount = tokens.length - lowCount;
  const rest =
    restCount > 0 ? Math.min(1, Math.max(0, (p.asr_confidence * tokens.length - lowSum) / restCount)) : p.asr_confidence;
  const dur = tokens.length > 0 ? (p.media_ts_end - p.media_ts_start) / tokens.length : 0;
  const words: AsrWord[] = tokens.map((t, i) => ({
    word: t[0],
    start: p.media_ts_start + i * dur,
    end: p.media_ts_start + (i + 1) * dur,
    confidence: inSpan[i]?.confidence ?? rest,
    diarization_id: p.speaker.diarization_id,
  }));
  return {
    text: p.text,
    words,
    media_ts_start: p.media_ts_start,
    media_ts_end: p.media_ts_end,
    confidence: p.asr_confidence,
    diarization_id: p.speaker.diarization_id,
  };
}

// ── Gate comparison ───────────────────────────────────────────────────────────

export interface GateReplay {
  total: number;
  /** The log's own `suppressed` flags, i.e. what ran. */
  logged_suppressed: number;
  /** The legacy rules re-derived from the reconstruction (should equal `logged_suppressed`). */
  legacy_suppressed: number;
  legacy_by_rule: { mean: number; numeral: number; proper_noun: number };
  /** Utterances the legacy rule suppressed ONLY because of a proper noun. */
  legacy_proper_noun_only: number;
  current_suppressed: number;
  current_by_rule: { mean: number; low_share: number; numeral: number };
  /** Utterances that carry a doubtful name or figure into the tracks, by label. */
  carried_spans: { numeral: number; proper_noun: number; expected_name: number };
  /** The suppressed seqs, before and after. */
  legacy_seqs: number[];
  current_seqs: number[];
  /** Highest share of words in low spans seen on any utterance (for choosing a share threshold). */
  max_low_share: number;
}

export function replayGate(
  utterances: readonly LoggedUtterance[],
  opts: { thresholds?: GateThresholds; expected?: ExpectedTerms } = {},
): GateReplay {
  const thresholds = opts.thresholds ?? INITIAL_GATE_THRESHOLDS;
  const gate = createConfidenceGate({
    thresholds,
    ...(opts.expected ? { expected: opts.expected } : {}),
    onAlignmentFallback: () => {},
  });
  const out: GateReplay = {
    total: utterances.length,
    logged_suppressed: 0,
    legacy_suppressed: 0,
    legacy_by_rule: { mean: 0, numeral: 0, proper_noun: 0 },
    legacy_proper_noun_only: 0,
    current_suppressed: 0,
    current_by_rule: { mean: 0, low_share: 0, numeral: 0 },
    carried_spans: { numeral: 0, proper_noun: 0, expected_name: 0 },
    legacy_seqs: [],
    current_seqs: [],
    max_low_share: 0,
  };
  for (const { seq, payload } of utterances) {
    if (payload.suppressed) out.logged_suppressed++;
    const result = gate.evaluate(reconstructUtterance(payload));

    // The legacy rule set: mean, numeral-in-low-span, proper-noun-in-low-span.
    const nums = detectNumerals(payload.text);
    const nouns = detectProperNouns(payload.text);
    const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }): boolean =>
      a.start < b.end && b.start < a.end;
    const spans = result.low_confidence_spans;
    const legacyMean = result.mean_confidence < thresholds.utterance;
    const legacyNum = spans.some((s) => nums.some((n) => overlaps(s, n)));
    const legacyNoun = spans.some((s) => nouns.some((n) => overlaps(s, n)));
    if (legacyMean) out.legacy_by_rule.mean++;
    if (legacyNum) out.legacy_by_rule.numeral++;
    if (legacyNoun) out.legacy_by_rule.proper_noun++;
    if (legacyMean || legacyNum || legacyNoun) {
      out.legacy_suppressed++;
      out.legacy_seqs.push(seq);
      if (legacyNoun && !legacyMean && !legacyNum) out.legacy_proper_noun_only++;
    }

    if (result.suppressed) {
      out.current_suppressed++;
      out.current_seqs.push(seq);
    }
    for (const r of result.reasons) {
      if (r.kind === 'mean_below_threshold') out.current_by_rule.mean++;
      else if (r.kind === 'low_share') out.current_by_rule.low_share++;
      else out.current_by_rule.numeral++;
    }
    for (const s of spans) if (s.kind) out.carried_spans[s.kind]++;
    const tokenCount = (payload.text.match(/\S+/g) ?? []).length;
    const lowTokens = [...payload.text.matchAll(/\S+/g)].filter((t) =>
      spans.some((s) => t.index! < s.end && s.start < t.index! + t[0].length),
    ).length;
    if (tokenCount > 0) out.max_low_share = Math.max(out.max_low_share, lowTokens / tokenCount);
  }
  return out;
}

// ── Speaker replay ────────────────────────────────────────────────────────────

export interface SpeakerReplay {
  /** Every binding event in order, with the media time it was emitted at. */
  events: Array<{
    type: 'speaker.bound' | 'speaker.reassigned';
    media_ts: number;
    seq: number;
    diarization_id: number;
    from?: string | null;
    to: string | null;
    from_media_ts?: number;
    basis?: string;
  }>;
  final: Array<{ diarization_id: number; roster_id: string | null; label: string; basis: string; utterances: number }>;
  suggestions: Array<{ diarization_id: number; roster_id: string; media_ts: number }>;
  /** What the log (the order-only run) attributed, for contrast: diarization id -> label per utterance count. */
  without_cues: Array<{ diarization_id: number; roster_id: string | null; utterances: number }>;
}

export function replaySpeakers(
  utterances: readonly LoggedUtterance[],
  roster: RosterEntry[],
  opts: { keyterms?: readonly string[]; aliases?: ReadonlyArray<{ variant: string; roster_id: string }> } = {},
): SpeakerReplay {
  const run = (withCues: boolean) => {
    const clock = new ManualMediaClock();
    clock.start();
    const bus = new SessionBus({ sessionId: 'ses_REPLAY', clock, onSubscriberError: () => {} });
    const binder = new RosterSpeakerBinder();
    binder.setRoster(roster.map((r) => ({ ...r })));
    binder.freeze();
    const matcher = new RosterNameMatcher(binder.roster, opts.aliases ?? []);
    const engine = new SpeakerCueEngine({ binder, matcher, note: () => {} });
    const pipeline = new TranscriptionPipeline({
      bus,
      binder,
      gate: createConfidenceGate({ expected: new ExpectedTerms(matcher, opts.keyterms ?? []), onAlignmentFallback: () => {} }),
      ...(withCues ? { cues: engine } : {}),
      onSuppression: () => {},
      onWarning: () => {},
    });
    const events: Envelope[] = [];
    bus.onAll((e) => events.push(e));
    for (const { payload } of utterances) {
      clock.advanceTo(payload.media_ts_end);
      pipeline.handleUtterance(reconstructUtterance(payload));
    }
    return { events, binder, engine, pipeline };
  };

  const base = run(false);
  const r = run(true);
  const count = (events: Envelope[], d: number): number =>
    events.filter((e) => e.type === 'utterance' && (e as Envelope<'utterance'>).payload.speaker.diarization_id === d).length;
  const nameOf = (id: string | null): string => roster.find((x) => x.id === id)?.name ?? 'unbound';

  return {
    events: r.events.flatMap((e): SpeakerReplay['events'] => {
      if (e.type === 'speaker.bound') {
        const p = (e as Envelope<'speaker.bound'>).payload;
        return [{ type: 'speaker.bound' as const, media_ts: e.media_ts, seq: e.seq, diarization_id: p.diarization_id, to: nameOf(p.roster_id) }];
      }
      if (e.type === 'speaker.reassigned') {
        const p = (e as Envelope<'speaker.reassigned'>).payload;
        return [
          {
            type: 'speaker.reassigned' as const,
            media_ts: e.media_ts,
            seq: e.seq,
            diarization_id: p.diarization_id,
            from: p.from_roster_id === null ? null : nameOf(p.from_roster_id),
            to: p.to_roster_id === null ? null : nameOf(p.to_roster_id),
            ...(p.from_media_ts === undefined ? {} : { from_media_ts: p.from_media_ts }),
            ...(p.basis ? { basis: p.basis } : {}),
          },
        ];
      }
      return [];
    }),
    final: r.binder.bindings().map((b) => ({
      diarization_id: b.diarization_id,
      roster_id: b.roster_id,
      label: nameOf(b.roster_id),
      basis: b.basis,
      utterances: count(r.events, b.diarization_id),
    })),
    suggestions: r.engine.suggestions().map((s) => ({ diarization_id: s.diarization_id, roster_id: s.roster_id, media_ts: s.media_ts })),
    without_cues: base.binder.bindings().map((b) => ({
      diarization_id: b.diarization_id,
      roster_id: b.roster_id,
      utterances: count(base.events, b.diarization_id),
    })),
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

export { parseRosterSpec };

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { roster: { type: 'string' }, keyterms: { type: 'string' }, alias: { type: 'string', multiple: true } },
  });
  const [dbPath] = positionals;
  if (!dbPath || !values.roster) {
    console.error('usage: replay-log.ts <log.db> --roster "Name[:role][=Full name],..." [--keyterms a,b] [--alias "x=Name"]');
    process.exit(2);
  }
  const roster = parseRosterSpec(values.roster);
  const aliases = parseAliasSpecs(values.alias ?? [], roster);
  const keyterms = buildKeyterms({ roster, extra: values.keyterms ? parseKeytermsFlag(values.keyterms) : [] });
  const utterances = readUtterances(dbPath);
  const expected = new ExpectedTerms(new RosterNameMatcher(roster, aliases), keyterms);
  console.log(JSON.stringify({ gate: replayGate(utterances, { expected }), speakers: replaySpeakers(utterances, roster, { keyterms, aliases }) }, null, 2));
}
