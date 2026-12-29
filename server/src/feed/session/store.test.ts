import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RosterEntry } from '../../core/envelope.ts';
import { SessionStore, type SessionRow } from './store.ts';

function freshRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'ses_TEST0000000001',
    title: 'Test Debate',
    source_type: 'file',
    language: 'en',
    state: 'created',
    created_at: '2026-07-30T20:00:00.000Z',
    started_at: null,
    ended_at: null,
    end_reason: null,
    utterance_count: 0,
    audio_path: null,
    audio_expires_at: null,
    parent_session_id: null,
    ...overrides,
  };
}

test('roster ordinal round-trips through SQLite in array order', () => {
  const store = new SessionStore(':memory:');
  const row = freshRow();
  store.insertSession(row);

  const roster: RosterEntry[] = [
    { id: 'spk_C', name: 'Third', role: 'participant', bound_diarization_id: null },
    { id: 'spk_A', name: 'First', role: 'participant', bound_diarization_id: null },
    { id: 'spk_B', name: 'Second', role: 'moderator', bound_diarization_id: 1 },
  ];
  store.setRoster(row.id, roster);

  const restored = store.getRoster(row.id);
  assert.deepEqual(
    restored.map((r) => r.id),
    ['spk_C', 'spk_A', 'spk_B'],
    'ordinal must preserve array order, not sort by id or name',
  );
  assert.deepEqual(restored, roster);

  // Replacing the roster fully rewrites ordinals rather than appending.
  const reordered: RosterEntry[] = [roster[1]!, roster[0]!, roster[2]!];
  store.setRoster(row.id, reordered);
  assert.deepEqual(
    store.getRoster(row.id).map((r) => r.id),
    ['spk_A', 'spk_C', 'spk_B'],
  );

  store.close();
});

test('roster entry without full_name round-trips without the key present', () => {
  const store = new SessionStore(':memory:');
  const row = freshRow();
  store.insertSession(row);
  store.setRoster(row.id, [{ id: 'spk_A', name: 'Bare', role: 'participant', bound_diarization_id: null }]);
  const [entry] = store.getRoster(row.id);
  assert.equal(entry!.full_name, undefined);
  assert.ok(!('full_name' in entry!) || entry!.full_name === undefined);
  store.close();
});

test('insertSession / getSession / updateSession round-trip', () => {
  const store = new SessionStore(':memory:');
  const row = freshRow();
  store.insertSession(row);

  assert.deepEqual(store.getSession(row.id), row);
  assert.equal(store.getSession('ses_nope'), undefined);

  store.updateSession(row.id, { state: 'running', started_at: '2026-07-30T20:00:05.000Z' });
  const updated = store.getSession(row.id);
  assert.equal(updated?.state, 'running');
  assert.equal(updated?.started_at, '2026-07-30T20:00:05.000Z');
  // Untouched fields survive a partial update.
  assert.equal(updated?.title, row.title);

  store.close();
});

test('getRunningSession finds the one running row', () => {
  const store = new SessionStore(':memory:');
  store.insertSession(freshRow({ id: 'ses_A', state: 'created' }));
  store.insertSession(freshRow({ id: 'ses_B', state: 'running', title: 'Live One' }));
  const running = store.getRunningSession();
  assert.equal(running?.id, 'ses_B');
  assert.equal(running?.title, 'Live One');
  store.close();
});

test('incrementUtteranceCount is monotonic', () => {
  const store = new SessionStore(':memory:');
  const row = freshRow();
  store.insertSession(row);
  store.incrementUtteranceCount(row.id);
  store.incrementUtteranceCount(row.id);
  store.incrementUtteranceCount(row.id);
  assert.equal(store.getSession(row.id)?.utterance_count, 3);
  store.close();
});

test('countChildren counts re-run rows by parent_session_id', () => {
  const store = new SessionStore(':memory:');
  store.insertSession(freshRow({ id: 'ses_orig' }));
  assert.equal(store.countChildren('ses_orig'), 0);
  store.insertSession(freshRow({ id: 'ses_orig.r1', parent_session_id: 'ses_orig' }));
  store.insertSession(freshRow({ id: 'ses_orig.r2', parent_session_id: 'ses_orig' }));
  assert.equal(store.countChildren('ses_orig'), 2);
  store.close();
});

test('retention: setAudioLocation / listExpiredAudio / clearAudio never deletes the row', () => {
  const store = new SessionStore(':memory:');
  const row = freshRow({ id: 'ses_expired' });
  store.insertSession(row);
  store.setAudioLocation(row.id, '/audio/ses_expired.pcm', '2026-01-01T00:00:00.000Z');

  const notYetRow = freshRow({ id: 'ses_fresh' });
  store.insertSession(notYetRow);
  store.setAudioLocation(notYetRow.id, '/audio/ses_fresh.pcm', '2027-01-01T00:00:00.000Z');

  const now = '2026-07-31T00:00:00.000Z';
  const expired = store.listExpiredAudio(now);
  assert.deepEqual(
    expired.map((r) => r.id),
    ['ses_expired'],
  );

  store.clearAudio('ses_expired');
  assert.equal(store.getSession('ses_expired')?.audio_path, null);
  assert.equal(store.getSession('ses_expired')?.audio_expires_at, null);
  // The row itself must still exist — rule 35, transcripts/session record never expire.
  assert.ok(store.getSession('ses_expired'));
  assert.equal(store.getSession('ses_expired')?.title, row.title);

  // Deleting audio removes it from future sweeps.
  assert.deepEqual(store.listExpiredAudio(now), []);

  store.close();
});

test('SessionStore has no method that deletes a session row', () => {
  const store = new SessionStore(':memory:');
  const proto = Object.getPrototypeOf(store) as object;
  const methodNames = Object.getOwnPropertyNames(proto);
  assert.ok(
    !methodNames.some((n) => /delete.*session/i.test(n)),
    'rule 35: transcripts and the session record persist indefinitely — no deleteSession method should exist',
  );
  store.close();
});

test(':memory: databases are independent per instance', () => {
  const a = new SessionStore(':memory:');
  const b = new SessionStore(':memory:');
  a.insertSession(freshRow({ id: 'ses_only_in_a' }));
  assert.ok(a.getSession('ses_only_in_a'));
  assert.equal(b.getSession('ses_only_in_a'), undefined);
  a.close();
  b.close();
});
