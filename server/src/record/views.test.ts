// ── Tests: session record derived views ────────────────────────────────────
//
// Covers session-record.md §4.4 (scoreboard), §4.6 (recap), and acceptance
// 6/7/8/9. Uses a local in-memory `EventLogStore` fake — see FakeEventLogStore
// below — so these tests are not blocked on the real log-store/ingest
// implementation owned by another agent.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import type { Envelope, RosterEntry } from '../core/envelope.ts';
import { FakeLlmClient } from '../llm/index.ts';
import { HaikuFastPass } from '../verdict/fast-pass.ts';
import type { EventLogStore, EventQuery, SessionListQuery, SessionSummary } from './types.ts';
import { computeScoreboard, computeRecap, getScoreboard, getRecap, rebuildViews } from './views.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, '..', '..', 'fixtures', 'record');

// ── In-memory EventLogStore fake ────────────────────────────────────────────
//
// Implements the `EventLogStore` interface from ./types.ts. Minimal — just
// enough to drive views.ts through the same seam the real store will use.
// Not a source of truth for anything beyond these tests.
class FakeEventLogStore implements EventLogStore {
  #bySession = new Map<string, Envelope[]>();

  append(event: Envelope): void {
    const list = this.#bySession.get(event.session_id) ?? [];
    // First write wins on a duplicate seq (mirrors the real store's §5 rule),
    // never overwrite.
    if (list.some((e) => e.seq === event.seq)) return;
    list.push(event);
    list.sort((a, b) => a.seq - b.seq);
    this.#bySession.set(event.session_id, list);
  }

  getEvents(sessionId: string, query?: EventQuery): Envelope[] {
    let events = this.#bySession.get(sessionId) ?? [];
    if (query?.from_seq !== undefined) events = events.filter((e) => e.seq >= query.from_seq!);
    if (query?.to_seq !== undefined) events = events.filter((e) => e.seq <= query.to_seq!);
    if (query?.type !== undefined) events = events.filter((e) => e.type === query.type);
    if (query?.from_media_ts !== undefined) events = events.filter((e) => e.media_ts >= query.from_media_ts!);
    if (query?.to_media_ts !== undefined) events = events.filter((e) => e.media_ts <= query.to_media_ts!);
    if (query?.limit !== undefined) events = events.slice(0, query.limit);
    return [...events];
  }

  listSessions(_query?: SessionListQuery): SessionSummary[] {
    return [...this.#bySession.keys()].map((sessionId) => {
      const events = this.#bySession.get(sessionId)!;
      return {
        session_id: sessionId,
        title: '',
        first_seq: events[0]?.seq ?? 0,
        last_seq: events[events.length - 1]?.seq ?? 0,
        event_count: events.length,
        started_at: null,
        ended_at: null,
        orphaned: false,
        has_gaps: false,
      };
    });
  }

  lastContiguousSeq(sessionId: string): number {
    const events = this.#bySession.get(sessionId) ?? [];
    let last = 0;
    for (const e of events) {
      if (e.seq !== last + 1) break;
      last = e.seq;
    }
    return last;
  }

  close(): void {
    this.#bySession.clear();
  }
}

function storeFrom(events: readonly Envelope[]): FakeEventLogStore {
  const store = new FakeEventLogStore();
  for (const e of events) store.append(e);
  return store;
}

// ── Fixture loading ──────────────────────────────────────────────────────────

interface SessionLogFixture {
  session_id: string;
  events: Envelope[];
}

interface CorrectionScenarioFixture extends SessionLogFixture {
  ground_truth: {
    reassignment_seq: number;
    before_reassignment: { tallies: Record<string, Record<string, number>> };
    after_reassignment: { tallies: Record<string, Record<string, number>> };
  };
}

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8')) as T;
}

function countsOf(tally: { counts: Record<string, number>; total: number }): Record<string, number> {
  return { ...tally.counts, total: tally.total };
}

// ── Hand-built minimal fixtures for targeted unit tests ─────────────────────

const ROSTER = [
  { id: 'spk_A', name: 'Alpha', role: 'participant' as const, bound_diarization_id: 0 },
  { id: 'spk_B', name: 'Beta', role: 'participant' as const, bound_diarization_id: 1 },
];

function envelope<T extends Envelope['type']>(
  overrides: Partial<Envelope> & Pick<Envelope, 'seq' | 'type' | 'payload'>,
): Envelope {
  return {
    v: 1,
    id: overrides.id ?? `evt_${overrides.type}_${overrides.seq}`,
    session_id: 'ses_TEST',
    emitted_at: '2026-07-30T20:00:00.000Z',
    media_ts: overrides.media_ts ?? overrides.seq,
    ...overrides,
  } as Envelope;
}

function sessionCreated(seq: number, roster: RosterEntry[] = ROSTER): Envelope {
  return envelope({
    seq,
    type: 'session.created',
    payload: { title: 'Test session', source_type: 'file', language: 'en', roster },
  });
}

function utterance(
  seq: number,
  id: string,
  diarizationId: number,
  rosterId: string | null,
  label: string,
  mediaTs: number,
): Envelope {
  return envelope({
    seq,
    id,
    media_ts: mediaTs,
    type: 'utterance',
    payload: {
      text: `line ${seq}`,
      speaker: { diarization_id: diarizationId, roster_id: rosterId, label, binding: 'auto' },
      media_ts_start: mediaTs,
      media_ts_end: mediaTs + 4,
      asr_confidence: 0.9,
      low_confidence_spans: [],
      suppressed: false,
    },
  });
}

function verdictEvent(
  seq: number,
  id: string,
  sourceUtteranceId: string,
  speakerRosterId: string | null,
  verdict: 'TRUE' | 'SUBSTANTIALLY TRUE' | 'FALSE' | 'MISLEADING' | 'UNVERIFIABLE',
  mediaTs: number,
): Envelope {
  return envelope({
    seq,
    id,
    media_ts: mediaTs,
    type: 'verdict',
    payload: {
      claim: `claim ${seq}`,
      verdict,
      explanation: 'because',
      speaker_roster_id: speakerRosterId,
      source_utterance_ids: [sourceUtteranceId],
      sources: [{ url: 'https://example.org', publisher: 'Example' }],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: verdict, sourcing: verdict, framing: verdict } },
      confidence: 0.8,
      confidence_label: 'HIGH',
    },
  });
}

function decisionEvent(
  seq: number,
  targetId: string,
  outcome: 'aired' | 'aired_marked' | 'suppressed' | 'vetoed' | 'killed',
  mediaTs: number,
  track: 'verdict' | 'rhetoric' | 'context' = 'verdict',
): Envelope {
  return envelope({
    seq,
    media_ts: mediaTs,
    type: 'decision',
    payload: {
      target_id: targetId,
      track,
      outcome,
      confidence: 0.8,
      thresholds: { air: 0.75, suppress: 0.45 },
      auto: true,
      decided_at_media_ts: mediaTs,
    },
  });
}

function reassignedEvent(
  seq: number,
  diarizationId: number,
  fromRosterId: string | null,
  toRosterId: string | null,
  mediaTs: number,
): Envelope {
  return envelope({
    seq,
    media_ts: mediaTs,
    type: 'speaker.reassigned',
    payload: { diarization_id: diarizationId, from_roster_id: fromRosterId, to_roster_id: toRosterId },
  });
}

function correctedEvent(
  seq: number,
  targetId: string,
  fromVerdict: 'TRUE' | 'SUBSTANTIALLY TRUE' | 'FALSE' | 'MISLEADING' | 'UNVERIFIABLE',
  toVerdict: 'TRUE' | 'SUBSTANTIALLY TRUE' | 'FALSE' | 'MISLEADING' | 'UNVERIFIABLE',
  correctedBy: 'system' | 'producer',
  mediaTs: number,
  operatorId: string | null = null,
): Envelope {
  return envelope({
    seq,
    media_ts: mediaTs,
    type: 'verdict.corrected',
    payload: {
      target_id: targetId,
      from_verdict: fromVerdict,
      to_verdict: toVerdict,
      explanation: 'A later source superseded the original check.',
      sources: [{ url: 'https://example.org/correction', publisher: 'Example' }],
      corrected_by: correctedBy,
      operator_id: operatorId,
      corrected_at_media_ts: mediaTs,
      original_media_ts: mediaTs - 10,
    },
  });
}

// ── The central rule: verdict without a decision never aired ────────────────

describe('the aired-only join', () => {
  test('a verdict with no decision event is not counted anywhere', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      // No decision event for v1 at all.
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.total, 0, 'presence of a verdict event must not imply it aired');

    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker, [], 'unaired verdict must not appear in the recap either');
  });
});

// ── Decision outcome routing ──────────────────────────────────────────────

describe('all five decision outcomes route correctly', () => {
  const OUTCOMES = ['aired', 'aired_marked', 'suppressed', 'vetoed', 'killed'] as const;

  test('only aired and aired_marked count toward the scoreboard', () => {
    const events: Envelope[] = [sessionCreated(1)];
    let seq = 2;
    const shouldCount: Record<string, boolean> = { aired: true, aired_marked: true, suppressed: false, vetoed: false, killed: false };

    for (const outcome of OUTCOMES) {
      const uId = `u_${outcome}`;
      const vId = `v_${outcome}`;
      events.push(utterance(seq++, uId, 0, 'spk_A', 'Alpha', seq));
      events.push(verdictEvent(seq++, vId, uId, 'spk_A', 'TRUE', seq));
      events.push(decisionEvent(seq++, vId, outcome, seq));
    }

    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    const expectedCount = Object.values(shouldCount).filter(Boolean).length;
    assert.equal(alpha.total, expectedCount);
    assert.equal(alpha.counts.TRUE, expectedCount);
  });

  test('recap excludes suppressed, vetoed and killed but keeps aired/aired_marked', () => {
    const events: Envelope[] = [sessionCreated(1)];
    let seq = 2;
    for (const outcome of OUTCOMES) {
      const uId = `u_${outcome}`;
      const vId = `v_${outcome}`;
      events.push(utterance(seq++, uId, 0, 'spk_A', 'Alpha', seq));
      events.push(verdictEvent(seq++, vId, uId, 'spk_A', 'TRUE', seq));
      events.push(decisionEvent(seq++, vId, outcome, seq));
    }
    const recap = computeRecap('ses_TEST', events);
    const alpha = recap.by_speaker.find((s) => s.roster_id === 'spk_A')!;
    assert.equal(alpha.verdicts.length, 2, 'only aired + aired_marked should reach the recap');
    assert.ok(alpha.verdicts.every((v) => ['v_aired', 'v_aired_marked'].includes(v.event_id)));
  });
});

// ── UNVERIFIABLE never appears ────────────────────────────────────────────

describe('UNVERIFIABLE never appears in a tally', () => {
  test('even if a decision somehow marks it aired, it is skipped', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'UNVERIFIABLE', 4),
      decisionEvent(4, 'v1', 'aired', 5), // should never happen in practice, but must not crash
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.total, 0);
    assert.ok(!('UNVERIFIABLE' in alpha.counts));

    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker, []);
  });
});

// ── Off-roster separated ───────────────────────────────────────────────────

describe('off-roster speakers are separated', () => {
  test('an unbound diarization id accumulates under its label, off_roster: true', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 9, null, 'Unknown', 0),
      verdictEvent(3, 'v1', 'u1', null, 'FALSE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const unknown = scoreboard.tallies.find((t) => t.label === 'Unknown')!;
    assert.ok(unknown, 'off-roster tally must exist');
    assert.equal(unknown.roster_id, null);
    assert.equal(unknown.off_roster, true);
    assert.equal(unknown.counts.FALSE, 1);

    // And it must be distinct from the on-roster tallies.
    assert.ok(scoreboard.tallies.some((t) => t.roster_id === 'spk_A' && !t.off_roster));
  });
});

// ── Veto decrements / fold ordering ─────────────────────────────────────────

describe('a veto decrements the tally (fold-order)', () => {
  test('aired, then later vetoed for the same target_id -> final state is not counted', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      // Much later in the log, the operator pulls it.
      utterance(5, 'u2', 0, 'spk_A', 'Alpha', 100),
      decisionEvent(6, 'v1', 'vetoed', 200),
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.total, 0, 'the final decision (vetoed) must win the fold, decrementing to zero');

    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker, [], 'vetoed item must not appear in the recap');
  });

  test('order independence: events array is sorted by seq before folding regardless of input order', () => {
    const inOrder = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      decisionEvent(5, 'v1', 'vetoed', 6),
    ];
    const shuffled = [inOrder[4]!, inOrder[0]!, inOrder[3]!, inOrder[1]!, inOrder[2]!];
    const scoreboard = computeScoreboard('ses_TEST', shuffled);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.total, 0);
  });
});

// ── Reassignment replay ──────────────────────────────────────────────────

describe('speaker.reassigned moves claims between speakers', () => {
  test('scoreboard and recap both reflect the corrected attribution; the log keeps the original', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      reassignedEvent(5, 0, 'spk_A', 'spk_B', 10),
    ];

    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    const beta = scoreboard.tallies.find((t) => t.roster_id === 'spk_B')!;
    assert.equal(alpha.total, 0, 'claim must move off the original speaker');
    assert.equal(beta.total, 1, 'claim must land on the corrected speaker');
    assert.equal(beta.counts.TRUE, 1);

    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker.map((s) => s.roster_id).filter((id) => id === 'spk_A'), []);
    const betaSection = recap.by_speaker.find((s) => s.roster_id === 'spk_B')!;
    assert.equal(betaSection.verdicts.length, 1);
    assert.equal(betaSection.verdicts[0]!.event_id, 'v1');

    // The raw log is untouched — the verdict event still says spk_A.
    const rawVerdict = events.find((e) => e.id === 'v1')!;
    assert.equal((rawVerdict.payload as { speaker_roster_id: string | null }).speaker_roster_id, 'spk_A');
    const rawUtterance = events.find((e) => e.id === 'u1')!;
    assert.equal(
      (rawUtterance.payload as { speaker: { roster_id: string | null } }).speaker.roster_id,
      'spk_A',
    );
  });
});

// ── Corrections (verdict.corrected) ──────────────────────────────────────
//
// docs/event-vocabulary.md `verdict.corrected`: "The scoreboard and recap
// follow the corrected value, on the same principle as veto — the tally
// reflects what stands, not what briefly appeared." Task instructions §A/§B.

describe('verdict.corrected: scoreboard follows the corrected value', () => {
  test('aired FALSE corrected to TRUE tallies as TRUE once, not FALSE and not twice', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'FALSE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      correctedEvent(5, 'v1', 'FALSE', 'TRUE', 'system', 50),
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.counts.TRUE, 1, 'the corrected value is what gets tallied');
    assert.equal(alpha.counts.FALSE, 0, 'the original, superseded value must not also be counted');
    assert.equal(alpha.total, 1, 'exactly one claim, not double-counted across original + correction');
  });

  test('multiple corrections to the same verdict fold to the last one, by seq', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'FALSE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      correctedEvent(5, 'v1', 'FALSE', 'MISLEADING', 'system', 50),
      // A second, later correction supersedes the first.
      correctedEvent(6, 'v1', 'MISLEADING', 'TRUE', 'producer', 90, 'op_LATE0001'),
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.counts.TRUE, 1, 'only the final correction should stand');
    assert.equal(alpha.counts.MISLEADING, 0);
    assert.equal(alpha.counts.FALSE, 0);
    assert.equal(alpha.total, 1);

    const recap = computeRecap('ses_TEST', events);
    const recapVerdict = recap.by_speaker.find((s) => s.roster_id === 'spk_A')!.verdicts[0]!;
    assert.equal(recapVerdict.verdict, 'TRUE');
    assert.equal(recapVerdict.correction!.from_verdict, 'MISLEADING', 'shows the immediately-prior value, not the very first one');
    assert.equal(recapVerdict.correction!.corrected_by, 'producer');
    assert.equal(recapVerdict.correction!.operator_id, 'op_LATE0001');
  });

  test('a correction targeting a never-aired (suppressed) verdict changes no tally', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'FALSE', 4),
      decisionEvent(4, 'v1', 'suppressed', 5),
      correctedEvent(5, 'v1', 'FALSE', 'TRUE', 'system', 50),
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.total, 0, 'a correction cannot resurrect something that never aired');

    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker, [], 'and it still does not appear in the recap');
  });

  test('corrected then vetoed: the veto (final decision) wins, the tally is left out entirely', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'FALSE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      correctedEvent(5, 'v1', 'FALSE', 'TRUE', 'system', 50),
      // The operator pulls it after the correction airs; the veto is the
      // *last* decision recorded for v1, so it wins the decision fold
      // regardless of what the correction fold says.
      decisionEvent(6, 'v1', 'vetoed', 90),
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.total, 0, 'corrected-then-vetoed must come out of the tally entirely');

    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker, [], 'and out of the recap too');
  });

  test('a correction to UNVERIFIABLE removes the item from the tally, not a new bucket', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      correctedEvent(5, 'v1', 'TRUE', 'UNVERIFIABLE', 'system', 50),
    ];
    const scoreboard = computeScoreboard('ses_TEST', events);
    const alpha = scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!;
    assert.equal(alpha.total, 0, 'corrected-to-UNVERIFIABLE removes the claim from the tally');
    assert.ok(!('UNVERIFIABLE' in alpha.counts), 'no UNVERIFIABLE bucket is ever created');

    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker, [], 'and it does not appear in the recap either');
  });
});

describe('verdict.corrected: recap makes the correction visible', () => {
  test('an aired, corrected verdict appears with the corrected value and a visible correction record', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'FALSE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      correctedEvent(5, 'v1', 'FALSE', 'TRUE', 'producer', 50, 'op_SMITH0001'),
    ];
    const recap = computeRecap('ses_TEST', events);
    const alpha = recap.by_speaker.find((s) => s.roster_id === 'spk_A')!;
    assert.equal(alpha.verdicts.length, 1, 'a correction does not remove the item — it stays visible');

    const v = alpha.verdicts[0]!;
    assert.equal(v.verdict, 'TRUE', 'the recap follows the corrected value (§B)');
    assert.ok(v.correction, 'the correction itself must be visible, not silently applied');
    assert.equal(v.correction!.from_verdict, 'FALSE', 'what it was before must be readable');
    assert.equal(v.correction!.corrected_by, 'producer', 'who corrected it must be readable');
    assert.equal(v.correction!.operator_id, 'op_SMITH0001');
    assert.equal(alpha.counts.TRUE, 1);
    assert.equal(alpha.counts.FALSE, 0);
  });

  test('an aired, uncorrected verdict carries correction: null', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
    ];
    const recap = computeRecap('ses_TEST', events);
    const alpha = recap.by_speaker.find((s) => s.roster_id === 'spk_A')!;
    assert.equal(alpha.verdicts[0]!.correction, null);
  });
});

describe('verdict.corrected: the raw log is never mutated', () => {
  test('after a correction, the original verdict event still reports its original value', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'FALSE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      correctedEvent(5, 'v1', 'FALSE', 'TRUE', 'system', 50),
    ];
    // Both views apply the correction...
    const scoreboard = computeScoreboard('ses_TEST', events);
    const recap = computeRecap('ses_TEST', events);
    assert.equal(scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!.counts.TRUE, 1);
    assert.equal(recap.by_speaker.find((s) => s.roster_id === 'spk_A')!.verdicts[0]!.verdict, 'TRUE');

    // ...but the raw log — per docs/event-vocabulary.md "a corrected verdict
    // is still in the log with its original value" — is untouched. Nothing
    // in views.ts mutates the input array or its event payloads.
    const rawVerdict = events.find((e) => e.id === 'v1')!;
    assert.equal((rawVerdict.payload as { verdict: string }).verdict, 'FALSE', 'original stays FALSE in the log');
    const rawCorrection = events.find((e) => e.type === 'verdict.corrected')!;
    assert.equal((rawCorrection.payload as { from_verdict: string }).from_verdict, 'FALSE');
    assert.equal((rawCorrection.payload as { to_verdict: string }).to_verdict, 'TRUE');
  });

  test('rebuild after a correction is idempotent, same as any other rebuild', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'FALSE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      correctedEvent(5, 'v1', 'FALSE', 'TRUE', 'system', 50),
    ];
    const store = storeFrom(events);
    const first = rebuildViews(store, 'ses_TEST');
    const second = rebuildViews(store, 'ses_TEST');
    assert.deepEqual(first, second);
    assert.equal(first.scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!.counts.TRUE, 1);
  });
});

// ── Zeroed tallies before anything airs ──────────────────────────────────

describe('scoreboard read before any verdict has aired', () => {
  test('returns zeroed tallies for every roster entry, not an empty array', () => {
    const events = [sessionCreated(1)];
    const scoreboard = computeScoreboard('ses_TEST', events);
    assert.equal(scoreboard.tallies.length, ROSTER.length);
    for (const tally of scoreboard.tallies) {
      assert.equal(tally.total, 0);
      assert.deepEqual(tally.counts, { TRUE: 0, 'SUBSTANTIALLY TRUE': 0, FALSE: 0, MISLEADING: 0 });
    }
  });
});

// ── Recap: empty and non-empty shape ──────────────────────────────────────

describe('recap edge cases', () => {
  test('a session with zero aired verdicts returns a valid, empty recap', () => {
    const events = [sessionCreated(1)];
    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.by_speaker, []);
    assert.deepEqual(recap.rhetoric, []);
    assert.equal(recap.totals.aired, 0);
    assert.equal(recap.session_id, 'ses_TEST');
    assert.equal(recap.title, 'Test session');
  });

  test('context bubbles never appear in the recap, regardless of decision outcome', () => {
    const events = [
      sessionCreated(1),
      envelope({
        seq: 2,
        id: 'ctx1',
        type: 'context.bubble',
        payload: {
          kind: 'topic_context',
          subject_roster_id: null,
          topic: 'x',
          headline: 'h',
          detail: 'd',
          source: { url: 'https://example.org', publisher: 'Example' },
          confidence: 0.9,
          relevance: 0.9,
        },
      }),
      decisionEvent(3, 'ctx1', 'aired', 1, 'context'),
    ];
    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(recap.rhetoric, []);
    assert.deepEqual(recap.by_speaker, []);
  });

  test('recap groups aired verdicts by speaker with timestamps/sources matching the log', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
      utterance(5, 'u2', 1, 'spk_B', 'Beta', 20),
      verdictEvent(6, 'v2', 'u2', 'spk_B', 'FALSE', 24),
      decisionEvent(7, 'v2', 'aired_marked', 25),
    ];
    const recap = computeRecap('ses_TEST', events);
    assert.equal(recap.by_speaker.length, 2);

    const alpha = recap.by_speaker.find((s) => s.roster_id === 'spk_A')!;
    assert.equal(alpha.verdicts[0]!.media_ts, 4);
    assert.equal(alpha.verdicts[0]!.marked, false);
    assert.deepEqual(alpha.verdicts[0]!.sources, [{ url: 'https://example.org', publisher: 'Example' }]);

    const beta = recap.by_speaker.find((s) => s.roster_id === 'spk_B')!;
    assert.equal(beta.verdicts[0]!.marked, true, 'aired_marked -> marked: true');
  });
});

// ── Rebuild reproduces views exactly ────────────────────────────────────────

describe('rebuild', () => {
  test('deleting all views and rebuilding reproduces them exactly', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
    ];
    const store = storeFrom(events);

    const before = rebuildViews(store, 'ses_TEST');
    // "Deleting all views" has no effect here because these views are never
    // cached anywhere — computeScoreboard/computeRecap are pure functions of
    // the log (§3.3: a view is a cache, never a source of truth). Rebuilding
    // is therefore always just recomputation, proven by calling it twice more
    // and asserting bit-for-bit equality against the first result.
    const after1 = rebuildViews(store, 'ses_TEST');
    const after2 = rebuildViews(store, 'ses_TEST');
    assert.deepEqual(after1, before);
    assert.deepEqual(after2, before);

    // Rebuild is also allowed and correct mid-event (§5) — simulate a live
    // event by appending more events to the store between rebuilds.
    store.append(utterance(5, 'u2', 1, 'spk_B', 'Beta', 20));
    store.append(verdictEvent(6, 'v2', 'u2', 'spk_B', 'FALSE', 24));
    store.append(decisionEvent(7, 'v2', 'aired', 25));
    const mid = rebuildViews(store, 'ses_TEST');
    assert.equal(mid.scoreboard.tallies.find((t) => t.roster_id === 'spk_B')!.total, 1);
    // The pre-existing tally for spk_A must be unaffected by the new events.
    assert.equal(mid.scoreboard.tallies.find((t) => t.roster_id === 'spk_A')!.total, 1);
  });

  test('getScoreboard / getRecap via the EventLogStore seam match the pure compute functions', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      verdictEvent(3, 'v1', 'u1', 'spk_A', 'TRUE', 4),
      decisionEvent(4, 'v1', 'aired', 5),
    ];
    const store = storeFrom(events);
    assert.deepEqual(getScoreboard(store, 'ses_TEST'), computeScoreboard('ses_TEST', events));
    assert.deepEqual(getRecap(store, 'ses_TEST'), computeRecap('ses_TEST', events));
  });
});

// ── Fixtures ─────────────────────────────────────────────────────────────

describe('fixtures', () => {
  test('session-log.json loads, is gapless, and rebuilds both views without throwing', () => {
    const fixture = loadFixture<SessionLogFixture>('session-log.json');
    assert.ok(fixture.events.length > 40, 'fixture should be a realistic-sized log');

    // Gapless seq, ascending.
    const seqs = fixture.events.map((e) => e.seq);
    for (let i = 0; i < seqs.length; i++) {
      assert.equal(seqs[i], i + 1, `seq must be gapless; got ${seqs[i]} at index ${i}`);
    }

    const scoreboard = computeScoreboard(fixture.session_id, fixture.events);
    const recap = computeRecap(fixture.session_id, fixture.events);

    // All five decision outcomes are present in the fixture (by construction).
    const outcomes = new Set(
      fixture.events.filter((e) => e.type === 'decision').map((e) => (e.payload as { outcome: string }).outcome),
    );
    for (const o of ['aired', 'aired_marked', 'suppressed', 'vetoed', 'killed']) {
      assert.ok(outcomes.has(o), `fixture must include a decision with outcome ${o}`);
    }

    // At least one UNVERIFIABLE verdict is present, and it never reaches either view.
    const hasUnverifiable = fixture.events.some(
      (e) => e.type === 'verdict' && (e.payload as { verdict: string }).verdict === 'UNVERIFIABLE',
    );
    assert.ok(hasUnverifiable, 'fixture must include at least one UNVERIFIABLE verdict');
    for (const tally of scoreboard.tallies) assert.ok(!('UNVERIFIABLE' in tally.counts));
    for (const section of recap.by_speaker) {
      assert.ok(!section.verdicts.some((v) => v.verdict === 'UNVERIFIABLE'));
    }

    // The off-roster "Unknown" voice shows up separately, per rule 14. The
    // on-roster moderator does not: a moderator is never scored.
    assert.ok(!scoreboard.tallies.some((t) => t.roster_id === 'spk_MOD000001'));
    assert.ok(scoreboard.tallies.some((t) => t.off_roster && t.label === 'Unknown'));

    // The vetoed verdict (aired, then vetoed later in the log) must not be counted.
    const vetoDecision = fixture.events
      .filter((e) => e.type === 'decision')
      .map((e) => e.payload as { target_id: string; outcome: string })
      .filter((p) => p.outcome === 'vetoed')[0]!;
    for (const tally of scoreboard.tallies) {
      // None of the tallies' verdict event ids include the vetoed target.
      assert.ok(!recap.by_speaker.some((s) => s.verdicts.some((v) => v.event_id === vetoDecision.target_id)));
    }

    // Context bubbles never reach the recap.
    assert.equal(recap.rhetoric.every((r) => !r.technique.includes('context')), true);
    const contextBubbleIds = new Set(
      fixture.events.filter((e) => e.type === 'context.bubble').map((e) => e.id),
    );
    assert.ok(!recap.rhetoric.some((r) => contextBubbleIds.has(r.event_id)));

    // gish_gallop finding (no native `summary` field) got a synthesized one.
    const gishFinding = recap.rhetoric.find((r) => r.technique === 'gish_gallop');
    assert.ok(gishFinding);
    assert.match(gishFinding!.summary, /claims\/min/);

    // Rebuild is idempotent on the fixture too.
    const scoreboard2 = computeScoreboard(fixture.session_id, fixture.events);
    const recap2 = computeRecap(fixture.session_id, fixture.events);
    assert.deepEqual(scoreboard2, scoreboard);
    assert.deepEqual(recap2, recap);
  });

  test('correction-scenario.json: before/after tallies match the fixture-stated ground truth', () => {
    const fixture = loadFixture<CorrectionScenarioFixture>('correction-scenario.json');
    const { reassignment_seq, before_reassignment, after_reassignment } = fixture.ground_truth;

    const beforeEvents = fixture.events.filter((e) => e.seq < reassignment_seq);
    const beforeScoreboard = computeScoreboard(fixture.session_id, beforeEvents);
    for (const [rosterId, expected] of Object.entries(before_reassignment.tallies)) {
      const tally = beforeScoreboard.tallies.find((t) => t.roster_id === rosterId)!;
      assert.ok(tally, `expected a tally for ${rosterId} before reassignment`);
      assert.deepEqual(countsOf(tally), expected, `before-reassignment mismatch for ${rosterId}`);
    }

    const afterScoreboard = computeScoreboard(fixture.session_id, fixture.events);
    for (const [rosterId, expected] of Object.entries(after_reassignment.tallies)) {
      const tally = afterScoreboard.tallies.find((t) => t.roster_id === rosterId)!;
      assert.ok(tally, `expected a tally for ${rosterId} after reassignment`);
      assert.deepEqual(countsOf(tally), expected, `after-reassignment mismatch for ${rosterId}`);
    }

    // The recap reflects the same corrected attribution.
    const afterRecap = computeRecap(fixture.session_id, fixture.events);
    const betaSection = afterRecap.by_speaker.find((s) => s.roster_id === 'spk_BETA000001')!;
    assert.equal(betaSection.verdicts.length, 3);

    // The raw log keeps the original attribution on the pre-correction verdicts.
    const originalVerdicts = fixture.events.filter((e) => e.type === 'verdict' && e.seq < reassignment_seq);
    for (const v of originalVerdicts) {
      assert.equal((v.payload as { speaker_roster_id: string | null }).speaker_roster_id, 'spk_ALPHA00001');
    }
  });

  test('correction-verdict.json: before/after tallies and recap match the fixture-stated ground truth', () => {
    interface CorrectionVerdictFixture extends SessionLogFixture {
      ground_truth: {
        note: string;
        before_corrections: { tallies: Record<string, Record<string, number>> };
        after_corrections: { tallies: Record<string, Record<string, number>> };
        recap: {
          included_event_ids: string[];
          excluded_event_ids: string[];
          corrections: Record<string, { verdict: string; from_verdict: string; corrected_by: string; operator_id: string | null }>;
        };
      };
    }

    const fixture = loadFixture<CorrectionVerdictFixture>('correction-verdict.json');
    const { before_corrections, after_corrections, recap: recapGroundTruth } = fixture.ground_truth;

    // "Before" = the log as it would read with every verdict.corrected event
    // removed — i.e. before any correction was ever appended. Every verdict
    // still folds through its own `decision` events exactly as today.
    const beforeEvents = fixture.events.filter((e) => e.type !== 'verdict.corrected');
    const beforeScoreboard = computeScoreboard(fixture.session_id, beforeEvents);
    for (const [rosterId, expected] of Object.entries(before_corrections.tallies)) {
      const tally = beforeScoreboard.tallies.find((t) => t.roster_id === rosterId)!;
      assert.ok(tally, `expected a tally for ${rosterId} before corrections`);
      assert.deepEqual(countsOf(tally), expected, `before-corrections mismatch for ${rosterId}`);
    }

    const afterScoreboard = computeScoreboard(fixture.session_id, fixture.events);
    for (const [rosterId, expected] of Object.entries(after_corrections.tallies)) {
      const tally = afterScoreboard.tallies.find((t) => t.roster_id === rosterId)!;
      assert.ok(tally, `expected a tally for ${rosterId} after corrections`);
      assert.deepEqual(countsOf(tally), expected, `after-corrections mismatch for ${rosterId}`);
    }

    // Recap: exactly the aired-and-corrected verdicts appear, with the
    // correction visible; the vetoed and the never-aired ones are excluded.
    const recap = computeRecap(fixture.session_id, fixture.events);
    const allRecapVerdicts = recap.by_speaker.flatMap((s) => s.verdicts);
    const recapById = new Map(allRecapVerdicts.map((v) => [v.event_id, v] as const));

    for (const eventId of recapGroundTruth.included_event_ids) {
      const v = recapById.get(eventId);
      assert.ok(v, `expected ${eventId} in the recap`);
      const expected = recapGroundTruth.corrections[eventId]!;
      assert.equal(v!.verdict, expected.verdict);
      assert.ok(v!.correction, `${eventId} must carry a visible correction`);
      assert.equal(v!.correction!.from_verdict, expected.from_verdict);
      assert.equal(v!.correction!.corrected_by, expected.corrected_by);
      assert.equal(v!.correction!.operator_id, expected.operator_id);
    }
    for (const eventId of recapGroundTruth.excluded_event_ids) {
      assert.ok(!recapById.has(eventId), `${eventId} must not appear in the recap`);
    }

    // The raw log is untouched: every verdict.corrected event's target still
    // has its pre-correction value in its own verdict event.
    const correctionsByTarget = new Map(
      fixture.events
        .filter((e) => e.type === 'verdict.corrected')
        .map((e) => [(e.payload as { target_id: string; from_verdict: string }).target_id, e.payload as { from_verdict: string }] as const),
    );
    for (const [targetId, { from_verdict }] of correctionsByTarget) {
      const original = fixture.events.find((e) => e.id === targetId)!;
      assert.equal((original.payload as { verdict: string }).verdict, from_verdict);
    }

    // Rebuild is idempotent on this fixture too.
    const scoreboard2 = computeScoreboard(fixture.session_id, fixture.events);
    const recap2 = computeRecap(fixture.session_id, fixture.events);
    assert.deepEqual(scoreboard2, afterScoreboard);
    assert.deepEqual(recap2, recap);
  });
});


// ── Attribution: one rule, shared with the fast pass ────────────────────────

type VerdictName = 'TRUE' | 'SUBSTANTIALLY TRUE' | 'FALSE' | 'MISLEADING' | 'UNVERIFIABLE';

function verdictFrom(
  seq: number,
  id: string,
  opts: {
    sources: string[];
    snapshot?: string | null;
    verdict?: VerdictName;
    panel?: 'unanimous' | 'split' | 'overturned';
    mediaTs?: number;
  },
): Envelope {
  const verdict = opts.verdict ?? 'TRUE';
  return envelope({
    seq,
    id,
    media_ts: opts.mediaTs ?? seq,
    type: 'verdict',
    payload: {
      claim: `claim ${seq}`,
      verdict,
      explanation: 'because',
      speaker_roster_id: opts.snapshot ?? null,
      source_utterance_ids: opts.sources,
      sources: [{ url: 'https://example.org', publisher: 'Example' }],
      panel: { outcome: opts.panel ?? 'unanimous', lens_verdicts: { refute: verdict, sourcing: verdict, framing: verdict } },
      confidence: 0.8,
      confidence_label: 'HIGH',
    },
  });
}

function unratedEvent(
  seq: number,
  sources: string[],
  reason: 'duplicate' | 'no_evidence' | 'unverifiable' | 'no_convergence' | 'lens_errors',
  snapshot: string | null = null,
  mediaTs = seq,
): Envelope {
  return envelope({
    seq,
    media_ts: mediaTs,
    type: 'claim.unrated',
    payload: { claim: `unrated claim ${seq}`, speaker_roster_id: snapshot, source_utterance_ids: sources, reason },
  });
}

function tallyOf(events: Envelope[], rosterId: string) {
  return computeScoreboard('ses_TEST', events).tallies.find((t) => t.roster_id === rosterId);
}

describe('attribution: the speaker of the claim\'s source lines', () => {
  test('a claim sourced to an old line by A is A\'s, even though B named on the payload (the old dominant-speaker snapshot)', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u_old', 0, 'spk_A', 'Alpha', 0),
      utterance(3, 'u_b1', 1, 'spk_B', 'Beta', 5),
      utterance(4, 'u_b2', 1, 'spk_B', 'Beta', 10),
      utterance(5, 'u_b3', 1, 'spk_B', 'Beta', 15),
      // The old fast pass would have stamped B (dominant in the last four lines) here.
      verdictFrom(6, 'v1', { sources: ['u_old'], snapshot: 'spk_B', verdict: 'FALSE' }),
      decisionEvent(7, 'v1', 'aired', 20),
    ];
    assert.equal(tallyOf(events, 'spk_A')?.checked, 1);
    assert.equal(tallyOf(events, 'spk_B')?.checked, 0);
  });

  test('the old rule credited the OLDEST source line; a majority of the sources now decides', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u_a', 0, 'spk_A', 'Alpha', 0),
      utterance(3, 'u_b1', 1, 'spk_B', 'Beta', 5),
      utterance(4, 'u_b2', 1, 'spk_B', 'Beta', 10),
      verdictFrom(5, 'v1', { sources: ['u_a', 'u_b1', 'u_b2'], snapshot: 'spk_B', verdict: 'TRUE' }),
      decisionEvent(6, 'v1', 'aired', 20),
    ];
    assert.equal(tallyOf(events, 'spk_B')?.checked, 1, 'two of three source lines are Beta\'s');
    assert.equal(tallyOf(events, 'spk_A')?.checked, 0, 'sources[0] used to decide this');
  });

  test('sources split evenly between two speakers are unattributed, not guessed', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u_a', 0, 'spk_A', 'Alpha', 0),
      utterance(3, 'u_b', 1, 'spk_B', 'Beta', 5),
      verdictFrom(4, 'v1', { sources: ['u_a', 'u_b'], snapshot: 'spk_A', verdict: 'FALSE' }),
      decisionEvent(5, 'v1', 'aired', 20),
    ];
    const board = computeScoreboard('ses_TEST', events);
    assert.equal(tallyOf(events, 'spk_A')?.checked, 0);
    assert.equal(tallyOf(events, 'spk_B')?.checked, 0);
    const un = board.tallies.find((t) => t.label === 'Unattributed');
    assert.ok(un, 'an Unattributed tally exists');
    assert.equal(un.off_roster, true);
    assert.equal(un.roster_id, null);
    assert.equal(un.checked, 1);
  });

  test('a claim with no source lines and no snapshot is unattributed; with a snapshot and dangling sources, the snapshot stands', () => {
    const none = [sessionCreated(1), verdictFrom(2, 'v1', { sources: [] }), decisionEvent(3, 'v1', 'aired', 5)];
    assert.equal(computeScoreboard('ses_TEST', none).tallies.find((t) => t.label === 'Unattributed')?.checked, 1);

    const dangling = [
      sessionCreated(1),
      verdictFrom(2, 'v1', { sources: ['u_missing'], snapshot: 'spk_B' }),
      decisionEvent(3, 'v1', 'aired', 5),
    ];
    assert.equal(tallyOf(dangling, 'spk_B')?.checked, 1);
  });

  test('speaker.reassigned is replayed over every source line before the vote', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 7, 'spk_A', 'Alpha', 0),
      utterance(3, 'u2', 7, 'spk_A', 'Alpha', 5),
      verdictFrom(4, 'v1', { sources: ['u1', 'u2'], snapshot: 'spk_A', verdict: 'TRUE' }),
      decisionEvent(5, 'v1', 'aired', 10),
      reassignedEvent(6, 7, 'spk_A', 'spk_B', 12),
    ];
    assert.equal(tallyOf(events, 'spk_B')?.checked, 1);
    assert.equal(tallyOf(events, 'spk_A')?.checked, 0);
  });

  test('card and scoreboard cannot disagree: fast pass output and the tally name the same person', async () => {
    // A real window through the real fast pass (fake model): Beta holds the floor
    // for the last four lines, Alpha said the claim earlier.
    const lines: [string, string, string, string][] = [
      ['u1', 'spk_A', 'Alpha', 'Let me start with the record.'],
      ['u2', 'spk_A', 'Alpha', 'I cut the permit backlog from eleven months to six weeks.'],
      ['u3', 'spk_B', 'Beta', 'Well that is quite a story.'],
      ['u4', 'spk_B', 'Beta', 'My plan is simpler.'],
      ['u5', 'spk_B', 'Beta', 'We fix the roads first.'],
      ['u6', 'spk_B', 'Beta', 'Then the schools.'],
    ];
    const window = {
      utterances: lines.map(([id, r, l, text], i) => ({
        event_id: id,
        text,
        speaker_roster_id: r,
        speaker_label: l,
        media_ts_start: i * 5,
        media_ts_end: i * 5 + 4,
      })),
      dominant_roster_id: 'spk_B',
      dominant_label: 'Beta',
      opponent_label: 'Alpha',
      media_ts_start: 0,
      media_ts_end: 29,
    };
    // The model omits the indices entirely: recovery by matching the claim's words.
    const fake = new FakeLlmClient([
      {
        type: 'success',
        data: { claims: [{ claim: 'Alpha cut the permit backlog from eleven months to six weeks.', provisional_verdict: 'UNVERIFIABLE' }] },
      },
    ]);
    const [claim] = await new HaikuFastPass({ client: fake }).extract(window);
    assert.ok(claim);
    assert.equal(claim.speaker_roster_id, 'spk_A', 'the card names Alpha');

    const events = [
      sessionCreated(1),
      ...lines.map(([id, r, l], i) => utterance(2 + i, id, r === 'spk_A' ? 0 : 1, r, l, i * 5)),
      verdictFrom(8, 'v1', { sources: claim.source_utterance_ids, snapshot: claim.speaker_roster_id, verdict: 'FALSE' }),
      decisionEvent(9, 'v1', 'aired', 40),
    ];
    assert.equal(tallyOf(events, 'spk_A')?.checked, 1, 'the tally names the same person');
    assert.equal(tallyOf(events, 'spk_B')?.checked, 0);
  });
});

// ── Moderators are not scored ────────────────────────────────────────────────

describe('moderators', () => {
  const MOD_ROSTER = [
    { id: 'spk_M', name: 'Moderator', role: 'moderator' as const, bound_diarization_id: 2 },
    ...ROSTER,
  ];

  test('a moderator roster entry gets no scoreboard column, even before anything airs', () => {
    const board = computeScoreboard('ses_TEST', [sessionCreated(1, MOD_ROSTER)]);
    assert.deepEqual(board.tallies.map((t) => t.roster_id), ['spk_A', 'spk_B']);
  });

  test('a moderator\'s aired claim and unrated claim create no tally and count for nobody', () => {
    const events = [
      sessionCreated(1, MOD_ROSTER),
      utterance(2, 'u_mod', 2, 'spk_M', 'Moderator', 0),
      utterance(3, 'u_a', 0, 'spk_A', 'Alpha', 5),
      verdictFrom(4, 'v1', { sources: ['u_mod'], snapshot: 'spk_M', verdict: 'FALSE' }),
      decisionEvent(5, 'v1', 'aired', 10),
      unratedEvent(6, ['u_mod'], 'no_evidence', 'spk_M'),
    ];
    const board = computeScoreboard('ses_TEST', events);
    assert.deepEqual(board.tallies.map((t) => t.roster_id), ['spk_A', 'spk_B']);
    assert.equal(board.tallies.reduce((n, t) => n + t.checked + t.unrated, 0), 0);
  });

  test('the moderator\'s aired claim still appears in the recap (it aired; it is only not scored)', () => {
    const events = [
      sessionCreated(1, MOD_ROSTER),
      utterance(2, 'u_mod', 2, 'spk_M', 'Moderator', 0),
      verdictFrom(3, 'v1', { sources: ['u_mod'], snapshot: 'spk_M', verdict: 'TRUE' }),
      decisionEvent(4, 'v1', 'aired', 10),
    ];
    const recap = computeRecap('ses_TEST', events);
    assert.equal(recap.by_speaker.find((s) => s.roster_id === 'spk_M')?.verdicts.length, 1);
  });

  test('an off-roster voice labelled Moderator is not scored either, but Unknown still is', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u_mod', 9, null, 'Moderator', 0),
      utterance(3, 'u_unk', 8, null, 'Unknown', 5),
      verdictFrom(4, 'v1', { sources: ['u_mod'], verdict: 'TRUE' }),
      decisionEvent(5, 'v1', 'aired', 10),
      verdictFrom(6, 'v2', { sources: ['u_unk'], verdict: 'TRUE' }),
      decisionEvent(7, 'v2', 'aired', 11),
    ];
    const board = computeScoreboard('ses_TEST', events);
    assert.ok(!board.tallies.some((t) => t.label === 'Moderator'));
    assert.equal(board.tallies.find((t) => t.label === 'Unknown')?.checked, 1);
  });

  test('speaker.reassigned that moves a voice onto the moderator takes its claims off the board', () => {
    const events = [
      sessionCreated(1, MOD_ROSTER),
      utterance(2, 'u1', 5, 'spk_A', 'Alpha', 0),
      verdictFrom(3, 'v1', { sources: ['u1'], snapshot: 'spk_A', verdict: 'FALSE' }),
      decisionEvent(4, 'v1', 'aired', 10),
      reassignedEvent(5, 5, 'spk_A', 'spk_M', 12),
    ];
    assert.equal(tallyOf(events, 'spk_A')?.checked, 0);
  });
});

// ── A fair scoreboard ────────────────────────────────────────────────────────

describe('fair scoreboard: held up / did not hold up / provisional', () => {
  /** n verdicts for `rosterId`, each with its own source utterance. */
  function aired(
    startSeq: number,
    rosterId: 'spk_A' | 'spk_B',
    specs: { verdict: VerdictName; outcome?: 'aired' | 'aired_marked' | 'vetoed' | 'suppressed'; panel?: 'unanimous' | 'split' | 'overturned' }[],
  ): Envelope[] {
    const out: Envelope[] = [];
    let seq = startSeq;
    specs.forEach((spec, i) => {
      const uid = `u_${rosterId}_${startSeq}_${i}`;
      const vid = `v_${rosterId}_${startSeq}_${i}`;
      out.push(utterance(seq++, uid, rosterId === 'spk_A' ? 0 : 1, rosterId, rosterId === 'spk_A' ? 'Alpha' : 'Beta', seq));
      out.push(verdictFrom(seq++, vid, { sources: [uid], snapshot: rosterId, verdict: spec.verdict, panel: spec.panel ?? 'unanimous' }));
      out.push(decisionEvent(seq++, vid, spec.outcome ?? 'aired', seq));
    });
    return out;
  }

  test('TRUE + SUBSTANTIALLY TRUE held up; FALSE + MISLEADING did not; checked is the denominator', () => {
    const events = [
      sessionCreated(1),
      ...aired(10, 'spk_A', [
        { verdict: 'TRUE' },
        { verdict: 'SUBSTANTIALLY TRUE' },
        { verdict: 'FALSE' },
        { verdict: 'MISLEADING' },
        { verdict: 'MISLEADING' },
      ]),
    ];
    const a = tallyOf(events, 'spk_A')!;
    assert.equal(a.checked, 5);
    assert.equal(a.held_up, 2);
    assert.equal(a.did_not_hold_up, 3);
    assert.equal(a.provisional, 0);
    assert.equal(a.total, a.checked, 'the original field is unchanged');
    assert.equal(a.counts.MISLEADING, 2, 'per-verdict counts are unchanged');
  });

  test('aired_marked and split-panel results are provisional: counted as checked, in neither bucket', () => {
    const events = [
      sessionCreated(1),
      ...aired(10, 'spk_A', [
        { verdict: 'TRUE' },
        { verdict: 'FALSE', outcome: 'aired_marked' },
        { verdict: 'TRUE', panel: 'split' },
        { verdict: 'FALSE', panel: 'split', outcome: 'aired_marked' },
        { verdict: 'FALSE', panel: 'overturned' }, // overturned is a settled result
      ]),
    ];
    const a = tallyOf(events, 'spk_A')!;
    assert.equal(a.checked, 5);
    assert.equal(a.provisional, 3);
    assert.equal(a.held_up, 1);
    assert.equal(a.did_not_hold_up, 1);
    assert.equal(a.held_up + a.did_not_hold_up + a.provisional, a.checked, 'every checked claim is in exactly one bucket');
  });

  test('vetoed, suppressed and UNVERIFIABLE items are not checked claims', () => {
    const events = [
      sessionCreated(1),
      ...aired(10, 'spk_A', [
        { verdict: 'TRUE' },
        { verdict: 'FALSE', outcome: 'vetoed' },
        { verdict: 'FALSE', outcome: 'suppressed' },
        { verdict: 'UNVERIFIABLE' },
      ]),
    ];
    const a = tallyOf(events, 'spk_A')!;
    assert.equal(a.checked, 1);
    assert.equal(a.held_up, 1);
    assert.equal(a.did_not_hold_up, 0);
  });

  test('a correction settles a claim: the corrected value lands in held_up / did_not_hold_up, never provisional', () => {
    const events = [
      sessionCreated(1),
      ...aired(10, 'spk_A', [{ verdict: 'FALSE', outcome: 'aired_marked', panel: 'split' }]),
    ];
    assert.equal(tallyOf(events, 'spk_A')!.provisional, 1, 'precondition: provisional before the correction');

    const target = events.find((e) => e.type === 'verdict')!;
    const corrected = [...events, correctedEvent(40, target.id, 'FALSE', 'TRUE', 'producer', 41, 'op_1')];
    const a = tallyOf(corrected, 'spk_A')!;
    assert.equal(a.provisional, 0);
    assert.equal(a.held_up, 1);
    assert.equal(a.checked, 1);
  });

  test('per-speaker checked totals expose a lopsided check', () => {
    const events = [
      sessionCreated(1),
      ...aired(10, 'spk_A', [{ verdict: 'FALSE' }, { verdict: 'FALSE' }, { verdict: 'TRUE' }, { verdict: 'FALSE' }]),
      ...aired(60, 'spk_B', [{ verdict: 'FALSE' }]),
    ];
    assert.equal(tallyOf(events, 'spk_A')!.checked, 4);
    assert.equal(tallyOf(events, 'spk_B')!.checked, 1);
  });

  test('every tally, seeded or not, carries the new fields at zero before anything airs', () => {
    const [a, b] = computeScoreboard('ses_TEST', [sessionCreated(1)]).tallies;
    for (const t of [a!, b!]) {
      assert.deepEqual(
        [t.checked, t.held_up, t.did_not_hold_up, t.provisional, t.unrated],
        [0, 0, 0, 0, 0],
      );
    }
  });
});

// ── Unrated claims are visible ───────────────────────────────────────────────

describe('claim.unrated', () => {
  test('is counted per speaker on the scoreboard, except duplicates', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      utterance(3, 'u2', 1, 'spk_B', 'Beta', 5),
      unratedEvent(4, ['u1'], 'no_evidence'),
      unratedEvent(5, ['u1'], 'unverifiable'),
      unratedEvent(6, ['u1'], 'duplicate'),
      unratedEvent(7, ['u2'], 'no_convergence'),
    ];
    assert.equal(tallyOf(events, 'spk_A')!.unrated, 2);
    assert.equal(tallyOf(events, 'spk_B')!.unrated, 1);
    assert.equal(tallyOf(events, 'spk_A')!.checked, 0, 'unrated is not checked');
  });

  test('the recap lists who, what and why, in media-time order, with reassignments replayed', () => {
    const events = [
      sessionCreated(1),
      utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0),
      utterance(3, 'u2', 7, 'spk_A', 'Alpha', 5),
      unratedEvent(4, ['u2'], 'lens_errors', 'spk_A', 30),
      unratedEvent(5, ['u1'], 'no_evidence', 'spk_A', 12),
      reassignedEvent(6, 7, 'spk_A', 'spk_B', 31),
    ];
    const recap = computeRecap('ses_TEST', events);
    assert.deepEqual(
      recap.unrated.map((u) => [u.claim, u.speaker_roster_id, u.speaker_label, u.reason, u.media_ts]),
      [
        ['unrated claim 5', 'spk_A', 'Alpha', 'no_evidence', 12],
        ['unrated claim 4', 'spk_B', 'Beta', 'lens_errors', 30],
      ],
    );
    assert.deepEqual(recap.unrated[0]?.source_utterance_ids, ['u1']);
  });

  test('a log with no claim.unrated events has an empty list, not an error', () => {
    assert.deepEqual(computeRecap('ses_TEST', [sessionCreated(1)]).unrated, []);
  });

  test('an unrated claim never reaches the aired-only join: it cannot create a verdict entry or a decision total', () => {
    const events = [sessionCreated(1), utterance(2, 'u1', 0, 'spk_A', 'Alpha', 0), unratedEvent(3, ['u1'], 'unverifiable')];
    const recap = computeRecap('ses_TEST', events);
    assert.equal(recap.by_speaker.length, 0);
    assert.deepEqual(recap.totals, { aired: 0, aired_marked: 0, suppressed: 0, vetoed: 0, killed: 0 });
  });
});
