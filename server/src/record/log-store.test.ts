// ── Log store tests ───────────────────────────────────────────────────────────
//
// SqliteEventLogStore is the append-only substrate everything else in the record
// is built on. These tests hold it to prds/session-record.md §3.2, §4.1 rule 2, §5,
// and acceptance 1/3 — verbatim storage, append-only surface, duplicate-seq and
// orphan handling, and range queries. All in-memory, no real files.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope } from '../core/envelope.ts';
import { SqliteEventLogStore } from './log-store.ts';

// ── Fixtures ──────────────────────────────────────────────────────────────────

function envelope<T extends Envelope>(overrides: Partial<T> & Pick<T, 'type' | 'payload'>): T {
  return {
    v: 1,
    id: `evt_TEST${overrides.seq ?? 0}`,
    session_id: 'ses_TEST',
    seq: 0,
    emitted_at: '2026-07-30T20:00:00.000Z',
    media_ts: 0,
    ...overrides,
  } as T;
}

function sessionCreated(sessionId: string, seq: number, title = 'Test Debate'): Envelope {
  return envelope({
    session_id: sessionId,
    seq,
    id: `evt_CREATED_${sessionId}`,
    type: 'session.created',
    payload: { title, source_type: 'file', language: 'en', roster: [] },
  });
}

function sessionStarted(sessionId: string, seq: number, startedAt: string): Envelope {
  return envelope({
    session_id: sessionId,
    seq,
    id: `evt_STARTED_${sessionId}`,
    type: 'session.started',
    payload: { started_at: startedAt, source_type: 'file' },
  });
}

function utterance(sessionId: string, seq: number, mediaTs: number, text = 'hello world'): Envelope {
  return envelope({
    session_id: sessionId,
    seq,
    id: `evt_UTT_${sessionId}_${seq}`,
    media_ts: mediaTs,
    type: 'utterance',
    payload: {
      text,
      speaker: { diarization_id: 0, roster_id: 'spk_A', label: 'Harris', binding: 'auto' },
      media_ts_start: mediaTs,
      media_ts_end: mediaTs + 2,
      asr_confidence: 0.94,
      low_confidence_spans: [{ start: 1, end: 3, confidence: 0.4 }],
      suppressed: false,
    },
  });
}

function verdict(sessionId: string, seq: number, mediaTs: number): Envelope {
  return envelope({
    session_id: sessionId,
    seq,
    id: `evt_VERDICT_${sessionId}_${seq}`,
    media_ts: mediaTs,
    type: 'verdict',
    payload: {
      claim: 'inflation peaked at 9.1 percent in 2022',
      verdict: 'TRUE',
      explanation: 'BLS data confirms this.',
      speaker_roster_id: 'spk_A',
      source_utterance_ids: ['evt_UTT_1'],
      sources: [{ url: 'https://bls.gov', publisher: 'BLS', title: 'CPI data' }],
      panel: { outcome: 'unanimous', lens_verdicts: { refute: 'TRUE', sourcing: 'TRUE', framing: 'TRUE' } },
      confidence: 0.92,
      confidence_label: 'HIGH',
    },
  });
}

function gapDetected(sessionId: string, seq: number): Envelope {
  return envelope({
    session_id: sessionId,
    seq,
    id: `evt_GAP_${sessionId}_${seq}`,
    type: 'record.gap_detected',
    payload: { expected_seq: seq - 1, detected_at_seq: seq },
  });
}

// ── Verbatim round-trip ────────────────────────────────────────────────────────

describe('verbatim storage (4.1 rule 2, acceptance 1)', () => {
  test('an envelope round-trips through the store deep-equal, unmodified', () => {
    const store = new SqliteEventLogStore(':memory:');
    const original = utterance('ses_A', 1, 12.5, 'inflation peaked at 9.1 percent in 2022');
    store.append(original);

    const [stored] = store.getEvents('ses_A');
    assert.deepEqual(stored, original);
    store.close();
  });

  test('nested payload structures (arrays, nested objects) round-trip exactly', () => {
    const store = new SqliteEventLogStore(':memory:');
    const original = verdict('ses_A', 1, 100);
    store.append(original);

    const [stored] = store.getEvents('ses_A');
    assert.deepEqual(stored, original);
    store.close();
  });

  test('multiple event types all round-trip verbatim in one session', () => {
    const store = new SqliteEventLogStore(':memory:');
    const events = [
      sessionCreated('ses_A', 1),
      sessionStarted('ses_A', 2, '2026-07-30T20:00:00.000Z'),
      utterance('ses_A', 3, 5),
      verdict('ses_A', 4, 7),
    ];
    for (const e of events) store.append(e);

    assert.deepEqual(store.getEvents('ses_A'), events);
    store.close();
  });
});

// ── Append-only surface ─────────────────────────────────────────────────────────

describe('append-only surface', () => {
  test('SqliteEventLogStore has no method that updates or deletes an event', () => {
    const proto = SqliteEventLogStore.prototype;
    const methodNames = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor');
    assert.ok(
      !methodNames.some((n) => /update|delete|remove/i.test(n)),
      'the log is append-only — no update/delete/remove method should exist on the prototype',
    );
    // append and getEvents (the only ways in and out) must still be present.
    assert.ok(methodNames.includes('append'));
    assert.ok(methodNames.includes('getEvents'));
  });
});

// ── Duplicate seq ────────────────────────────────────────────────────────────────

describe('duplicate seq (§5)', () => {
  test('keeps the first write and does not overwrite on a duplicate seq', () => {
    const store = new SqliteEventLogStore(':memory:');
    const first = utterance('ses_A', 1, 1, 'the first version');
    const duplicate = utterance('ses_A', 1, 1, 'a conflicting second version');
    (duplicate as { id: string }).id = 'evt_DIFFERENT_ID';

    store.append(first);
    store.append(duplicate);

    const events = store.getEvents('ses_A');
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], first);
    store.close();
  });

  test('logs the collision', () => {
    const store = new SqliteEventLogStore(':memory:');
    const first = utterance('ses_A', 1, 1);
    const duplicate = utterance('ses_A', 1, 1);
    (duplicate as { id: string }).id = 'evt_DIFFERENT_ID';

    const originalError = console.error;
    const calls: unknown[][] = [];
    console.error = (...args: unknown[]) => calls.push(args);
    try {
      store.append(first);
      store.append(duplicate);
    } finally {
      console.error = originalError;
    }

    assert.ok(calls.length >= 1, 'expected a console.error call logging the collision');
    assert.match(String(calls[0]?.[0]), /duplicate seq/i);
    store.close();
  });
});

// ── Orphaned sessions ────────────────────────────────────────────────────────────

describe('orphaned sessions (§5)', () => {
  test('an event for a session id with no session.created is stored and flagged orphaned', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(utterance('ses_UNKNOWN', 1, 1));

    const events = store.getEvents('ses_UNKNOWN');
    assert.equal(events.length, 1, 'losing data is worse than an untidy record — it must still be stored');

    const [summary] = store.listSessions();
    assert.equal(summary?.session_id, 'ses_UNKNOWN');
    assert.equal(summary?.orphaned, true);
    store.close();
  });

  test('a session that begins with session.created is not orphaned', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(sessionCreated('ses_A', 1, 'Known Session'));
    store.append(utterance('ses_A', 2, 1));

    const [summary] = store.listSessions();
    assert.equal(summary?.orphaned, false);
    assert.equal(summary?.title, 'Known Session');
    store.close();
  });
});

// ── Range queries ────────────────────────────────────────────────────────────────

describe('range queries (§3.2)', () => {
  test('filters by seq range', () => {
    const store = new SqliteEventLogStore(':memory:');
    for (let seq = 1; seq <= 5; seq++) store.append(utterance('ses_A', seq, seq * 10));

    const middle = store.getEvents('ses_A', { from_seq: 2, to_seq: 4 });
    assert.deepEqual(middle.map((e) => e.seq), [2, 3, 4]);
    store.close();
  });

  test('filters by media_ts range', () => {
    const store = new SqliteEventLogStore(':memory:');
    for (let seq = 1; seq <= 5; seq++) store.append(utterance('ses_A', seq, seq * 10));

    const windowed = store.getEvents('ses_A', { from_media_ts: 15, to_media_ts: 35 });
    assert.deepEqual(windowed.map((e) => e.media_ts), [20, 30]);
    store.close();
  });

  test('filters by type', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(sessionCreated('ses_A', 1));
    store.append(utterance('ses_A', 2, 1));
    store.append(verdict('ses_A', 3, 2));
    store.append(utterance('ses_A', 4, 3));

    const utterances = store.getEvents('ses_A', { type: 'utterance' });
    assert.deepEqual(utterances.map((e) => e.seq), [2, 4]);
    store.close();
  });

  test('results are always ordered by seq ascending regardless of write order', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(utterance('ses_A', 3, 3));
    store.append(utterance('ses_A', 1, 1));
    store.append(utterance('ses_A', 2, 2));

    assert.deepEqual(
      store.getEvents('ses_A').map((e) => e.seq),
      [1, 2, 3],
    );
    store.close();
  });

  test('limit caps the number of rows returned', () => {
    const store = new SqliteEventLogStore(':memory:');
    for (let seq = 1; seq <= 5; seq++) store.append(utterance('ses_A', seq, seq));
    assert.equal(store.getEvents('ses_A', { limit: 2 }).length, 2);
    store.close();
  });

  test('queries are scoped to their session', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(utterance('ses_A', 1, 1));
    store.append(utterance('ses_B', 1, 1));
    assert.equal(store.getEvents('ses_A').length, 1);
    assert.equal(store.getEvents('ses_B').length, 1);
    assert.equal(store.getEvents('ses_C').length, 0);
    store.close();
  });
});

// ── Gapless verification ──────────────────────────────────────────────────────────

describe('lastContiguousSeq (gapless verification)', () => {
  test('is zero for a session with no events', () => {
    const store = new SqliteEventLogStore(':memory:');
    assert.equal(store.lastContiguousSeq('ses_NONE'), 0);
    store.close();
  });

  test('tracks the highest contiguous seq written', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(utterance('ses_A', 1, 1));
    store.append(utterance('ses_A', 2, 2));
    store.append(utterance('ses_A', 3, 3));
    assert.equal(store.lastContiguousSeq('ses_A'), 3);
    store.close();
  });

  test('stops at the first gap, even if later seqs are present', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(utterance('ses_A', 1, 1));
    store.append(utterance('ses_A', 2, 2));
    // seq 3 missing
    store.append(utterance('ses_A', 4, 4));
    store.append(utterance('ses_A', 5, 5));
    assert.equal(store.lastContiguousSeq('ses_A'), 2);
    store.close();
  });

  test('has_gaps in listSessions reflects a recorded record.gap_detected event', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(sessionCreated('ses_A', 1));
    store.append(utterance('ses_A', 2, 1));
    store.append(gapDetected('ses_A', 3));

    const [summary] = store.listSessions();
    assert.equal(summary?.has_gaps, true);
    store.close();
  });

  test('has_gaps is false when no gap has been recorded', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(sessionCreated('ses_A', 1));
    store.append(utterance('ses_A', 2, 1));

    const [summary] = store.listSessions();
    assert.equal(summary?.has_gaps, false);
    store.close();
  });
});

// ── listSessions summaries ────────────────────────────────────────────────────────

describe('listSessions', () => {
  test('reports first_seq, last_seq, event_count, started_at, and title', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(sessionCreated('ses_A', 1, 'The Debate'));
    store.append(sessionStarted('ses_A', 2, '2026-07-30T20:00:05.000Z'));
    store.append(utterance('ses_A', 3, 1));

    const [summary] = store.listSessions();
    assert.equal(summary?.title, 'The Debate');
    assert.equal(summary?.first_seq, 1);
    assert.equal(summary?.last_seq, 3);
    assert.equal(summary?.event_count, 3);
    assert.equal(summary?.started_at, '2026-07-30T20:00:05.000Z');
    store.close();
  });

  test(':memory: supports multiple independent sessions', () => {
    const store = new SqliteEventLogStore(':memory:');
    store.append(sessionCreated('ses_A', 1, 'First'));
    store.append(sessionCreated('ses_B', 1, 'Second'));
    const sessions = store.listSessions();
    assert.equal(sessions.length, 2);
    store.close();
  });
});
