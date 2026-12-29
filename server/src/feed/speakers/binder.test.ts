// ── SpeakerBinder tests ───────────────────────────────────────────────────────
//
// One test per PRD rule (prds/live-event-feed.md §4.4 / §4.5) and per §5
// edge-case row this file owns. Named with the rule number so a failure points
// straight back at the spec line.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RosterEntry } from '../../core/envelope.ts';
import { RosterSpeakerBinder, turnIdentity } from './binder.ts';

function roster3(): RosterEntry[] {
  // Order is significant (PRD 3.6) — two participants, then a moderator.
  return [
    { id: 'spk_a', name: 'Harris', full_name: 'Kamala Harris', role: 'participant', bound_diarization_id: null },
    { id: 'spk_b', name: 'Trump', full_name: 'Donald Trump', role: 'participant', bound_diarization_id: null },
    { id: 'spk_m', name: 'Host', full_name: 'Some Moderator', role: 'moderator', bound_diarization_id: null },
  ];
}

function roster2(): RosterEntry[] {
  return [
    { id: 'spk_a', name: 'Harris', full_name: 'Kamala Harris', role: 'participant', bound_diarization_id: null },
    { id: 'spk_b', name: 'Trump', full_name: 'Donald Trump', role: 'participant', bound_diarization_id: null },
  ];
}

function roster1(): RosterEntry[] {
  return [{ id: 'spk_a', name: 'Harris', full_name: 'Kamala Harris', role: 'participant', bound_diarization_id: null }];
}

function makeBinder(entries: RosterEntry[]): RosterSpeakerBinder {
  const binder = new RosterSpeakerBinder();
  binder.setRoster(entries);
  return binder;
}

// ── Rule 15: auto-binding ───────────────────────────────────────────────────

test('rule 15: first appearance of each diarization id binds to the next unbound roster entry, in roster order', () => {
  const binder = makeBinder(roster3());

  const r0 = binder.attribute(0);
  assert.equal(r0.attribution.roster_id, 'spk_a');
  assert.equal(r0.attribution.label, 'Harris');
  assert.equal(r0.attribution.binding, 'auto');
  assert.deepEqual(r0.bound, { diarization_id: 0, roster_id: 'spk_a', method: 'auto' });

  const r1 = binder.attribute(1);
  assert.equal(r1.attribution.roster_id, 'spk_b');
  assert.deepEqual(r1.bound, { diarization_id: 1, roster_id: 'spk_b', method: 'auto' });

  // Roster order matters: the moderator entry is 3rd in the array, so the 3rd
  // *new* diarization id binds to it, regardless of role.
  const r2 = binder.attribute(2);
  assert.equal(r2.attribution.roster_id, 'spk_m');
  assert.equal(r2.attribution.label, 'Host');
  assert.deepEqual(r2.bound, { diarization_id: 2, roster_id: 'spk_m', method: 'auto' });
});

test('rule 15: binding is stable across repeat appearances of the same diarization id', () => {
  const binder = makeBinder(roster3());

  const first = binder.attribute(0);
  assert.equal(first.attribution.roster_id, 'spk_a');
  assert.ok(first.bound, 'first appearance emits a bound result');

  const second = binder.attribute(0);
  assert.equal(second.attribution.roster_id, 'spk_a');
  assert.equal(second.attribution.binding, 'auto');
  assert.equal(second.bound, undefined, 'repeat appearance does not re-emit speaker.bound');

  const third = binder.attribute(0);
  assert.equal(third.attribution.roster_id, 'spk_a');
});

// ── Rule 16 / §5 edge cases: exhaustion and voice-count mismatches ─────────

test('rule 16: once every roster entry is bound, further new diarization ids bind to Unknown and are treated as off-roster', () => {
  const binder = makeBinder(roster1());

  binder.attribute(0); // consumes the only entry
  const off = binder.attribute(1);

  assert.equal(off.attribution.roster_id, null);
  assert.equal(off.attribution.label, 'Unknown');
  assert.equal(off.attribution.binding, 'unbound');
  assert.equal(off.bound, undefined, 'off-roster binding never emits speaker.bound');
});

test('§5: more distinct voices than roster entries — extras bind to Unknown and never overwrite an existing binding', () => {
  const binder = makeBinder(roster1());

  binder.attribute(0);
  binder.attribute(1); // off-roster
  binder.attribute(2); // also off-roster

  const entryA = binder.roster.find((e) => e.id === 'spk_a');
  assert.equal(entryA?.bound_diarization_id, 0, 'the original binding was never overwritten');

  // Repeat-visiting id 0 still resolves to its original binding.
  assert.equal(binder.attribute(0).attribution.roster_id, 'spk_a');
});

test('§5: fewer voices than roster entries — unbound entries stay unbound, not an error', () => {
  const binder = makeBinder(roster3());

  binder.attribute(0); // binds spk_a only

  const [a, b, m] = binder.roster;
  assert.equal(a?.bound_diarization_id, 0);
  assert.equal(b?.bound_diarization_id, null);
  assert.equal(m?.bound_diarization_id, null);

  // Not an error — repeat appearance of the one voice we do have still works.
  assert.equal(binder.attribute(0).attribution.roster_id, 'spk_a');
});

test('§5: empty roster at start is allowed — every voice is Unknown', () => {
  const binder = makeBinder([]);

  const r0 = binder.attribute(0);
  assert.equal(r0.attribution.roster_id, null);
  assert.equal(r0.attribution.label, 'Unknown');
  assert.equal(r0.attribution.binding, 'unbound');
  assert.equal(r0.bound, undefined);
});

// ── Rule 18: off-roster labeling ────────────────────────────────────────────

test('rule 18: off-roster voice is labeled Unknown when the roster has no unbound moderator entry', () => {
  const binder = makeBinder(roster3());

  binder.attribute(0); // -> spk_a
  binder.attribute(1); // -> spk_b
  binder.attribute(2); // -> spk_m (moderator entry now bound)

  const off = binder.attribute(3);
  assert.equal(off.attribution.label, 'Unknown');
  assert.equal(off.attribution.roster_id, null);
});

test('rule 18 x rule 15: label recomputes live when a moderator entry becomes unbound, but a brand-new voice binds via rule 15 rather than going off-roster', () => {
  const binder = makeBinder(roster3());

  binder.attribute(0); // -> spk_a
  binder.attribute(1); // -> spk_b
  binder.attribute(2); // -> spk_m

  const off = binder.attribute(3); // roster fully exhausted -> Unknown
  assert.equal(off.attribution.label, 'Unknown');

  // Operator frees the moderator entry (rule 17).
  binder.reassign(2, null);

  // The label decision cited in the rule-18 comment: an *already* off-roster
  // id is relabeled live, without ever acquiring a roster_id — being labeled
  // Moderator does not mean it bound to that entry.
  const relabeled = binder.attribute(3);
  assert.equal(relabeled.attribution.label, 'Moderator');
  assert.equal(relabeled.attribution.roster_id, null, 'label change must not fabricate a binding');
  assert.equal(relabeled.attribution.binding, 'unbound');

  // But a genuinely new diarization id, appearing while the moderator entry
  // is unbound, binds to it via rule 15's ordering — it does not go
  // off-roster just because rule 18 also exists.
  const newVoice = binder.attribute(4);
  assert.equal(newVoice.attribution.roster_id, 'spk_m');
  assert.equal(newVoice.attribution.binding, 'auto');
  assert.deepEqual(newVoice.bound, { diarization_id: 4, roster_id: 'spk_m', method: 'auto' });
});

// ── Rule 17 / §5: reassignment ──────────────────────────────────────────────

test('rule 17: reassignment applies retroactively — affected_event_ids covers every past utterance from that diarization id', () => {
  const binder = makeBinder(roster2());

  binder.attribute(0); // -> spk_a
  binder.recordUtterance('evt_1', 0, 0);
  binder.recordUtterance('evt_2', 0, 0);

  const result = binder.reassign(0, 'spk_b'); // spk_b is currently unbound: a simple move

  assert.equal(result.reassignments.length, 1);
  assert.deepEqual(result.reassignments[0], { diarization_id: 0, from_roster_id: 'spk_a', to_roster_id: 'spk_b' });
  assert.deepEqual(result.affected_event_ids, ['evt_1', 'evt_2']);

  // The correction is reflected on the next attribute() call too.
  assert.equal(binder.attribute(0).attribution.roster_id, 'spk_b');
});

test('rule 17: reassigning to null unbinds', () => {
  const binder = makeBinder(roster2());
  binder.attribute(0);
  binder.recordUtterance('evt_1', 0, 0);

  const result = binder.reassign(0, null);

  assert.deepEqual(result.reassignments[0], { diarization_id: 0, from_roster_id: 'spk_a', to_roster_id: null });
  assert.deepEqual(result.affected_event_ids, ['evt_1']);

  const after = binder.attribute(0);
  assert.equal(after.attribution.roster_id, null);
  assert.equal(after.attribution.binding, 'operator');
});

test('§5: reassigning to an already-bound roster entry swaps the two bindings and emits exactly two speaker.reassigned events, in deterministic order', () => {
  const binder = makeBinder(roster2());

  binder.attribute(0); // -> spk_a
  binder.attribute(1); // -> spk_b
  binder.recordUtterance('evt_a1', 0, 0);
  binder.recordUtterance('evt_b1', 1, 0);

  const result = binder.reassign(0, 'spk_b'); // spk_b is occupied by diarization id 1

  assert.equal(result.reassignments.length, 2, 'exactly two speaker.reassigned events');
  assert.deepEqual(result.reassignments[0], { diarization_id: 0, from_roster_id: 'spk_a', to_roster_id: 'spk_b' });
  assert.deepEqual(result.reassignments[1], { diarization_id: 1, from_roster_id: 'spk_b', to_roster_id: 'spk_a' });
  assert.deepEqual(new Set(result.affected_event_ids), new Set(['evt_a1', 'evt_b1']));

  assert.equal(binder.attribute(0).attribution.roster_id, 'spk_b');
  assert.equal(binder.attribute(1).attribution.roster_id, 'spk_a');
});

test('rule 17: an operator-touched binding stays "operator" and is never downgraded back to "auto" by a later attribute() call', () => {
  const binder = makeBinder(roster2());

  binder.attribute(0); // auto-bind
  assert.equal(binder.attribute(0).attribution.binding, 'auto');

  binder.reassign(0, 'spk_b'); // operator touches it
  assert.equal(binder.attribute(0).attribution.binding, 'operator');

  // Simulate a later "auto pass" — nothing re-derives provenance on repeat
  // appearances, so this must still read "operator".
  binder.attribute(0);
  binder.attribute(0);
  assert.equal(binder.attribute(0).attribution.binding, 'operator');
});

// ── Rule 19/20: turn boundaries ─────────────────────────────────────────────

test('rule 19: turn.changed fires when the bound speaker differs from the previous one', () => {
  const binder = makeBinder(roster3());

  const a = binder.attribute(0);
  const idA = turnIdentity(a.attribution);
  const turnChangedForA = idA !== binder.lastRosterId;
  binder.noteTurn(idA);
  assert.equal(turnChangedForA, true, 'first speaker of the session is always a turn change');

  const b = binder.attribute(1);
  const idB = turnIdentity(b.attribution);
  const turnChangedForB = idB !== binder.lastRosterId;
  binder.noteTurn(idB);
  assert.equal(turnChangedForB, true);
});

test('rule 20: no turn.changed when the same speaker utters again (turn changes fire on speaker change only, never on pauses)', () => {
  const binder = makeBinder(roster3());

  const first = binder.attribute(0);
  binder.noteTurn(turnIdentity(first.attribution));

  // Same diarization id speaking a second time — e.g. after a pause. This file
  // has no timers and no notion of a pause; the only signal is speaker
  // identity, which is unchanged.
  const second = binder.attribute(0);
  const turnChanged = turnIdentity(second.attribution) !== binder.lastRosterId;
  assert.equal(turnChanged, false);
});

test('turn boundaries, null case: two consecutive off-roster utterances from different unbound diarization ids IS a turn change', () => {
  // Both attributions carry roster_id: null (PRD 3.4) — a naive comparison of
  // raw roster_id would treat these as the same speaker. turnIdentity()
  // resolves this by falling back to the diarization id when roster_id is
  // null, per the documented decision in binder.ts.
  const binder = makeBinder([]); // empty roster -> every voice is off-roster

  const first = binder.attribute(10);
  assert.equal(first.attribution.roster_id, null);
  const idFirst = turnIdentity(first.attribution);
  binder.noteTurn(idFirst);

  const second = binder.attribute(11);
  assert.equal(second.attribution.roster_id, null);
  const idSecond = turnIdentity(second.attribution);

  // Document the contrast: naive roster_id comparison would miss this.
  assert.equal(first.attribution.roster_id, second.attribution.roster_id, 'raw roster_id is identical (both null)');
  assert.notEqual(idFirst, idSecond, 'turnIdentity distinguishes the two unbound voices');

  const turnChanged = idSecond !== binder.lastRosterId;
  assert.equal(turnChanged, true, 'a genuinely different off-roster voice is a turn change');
});

test('turn boundaries, null case: the same unbound diarization id speaking twice in a row is NOT a turn change', () => {
  const binder = makeBinder([]);

  const first = binder.attribute(10);
  binder.noteTurn(turnIdentity(first.attribution));

  const second = binder.attribute(10);
  const turnChanged = turnIdentity(second.attribution) !== binder.lastRosterId;
  assert.equal(turnChanged, false);
});

// ── setRoster / freeze ───────────────────────────────────────────────────────

test('setRoster is rejected once the session is running (PRD 3.5: updateRoster is pre-event only)', () => {
  const binder = new RosterSpeakerBinder();
  binder.setRoster(roster2()); // fine, pre-event

  binder.freeze(); // session started

  assert.throws(() => binder.setRoster(roster3()), /setRoster rejected/);
  // The roster from before freeze() is unaffected.
  assert.equal(binder.roster.length, 2);
});

// ── bindings(): the read side of the operator page's speaker panel ──────────

test('bindings(): lists every heard voice in diarization-id order, with provenance, including unbound ones', () => {
  const binder = makeBinder(roster2());
  binder.attribute(7); // -> spk_a
  binder.attribute(3); // -> spk_b
  binder.attribute(9); // roster exhausted -> unbound

  assert.deepEqual(binder.bindings(), [
    { diarization_id: 3, roster_id: 'spk_b', provenance: 'auto', basis: 'order' },
    { diarization_id: 7, roster_id: 'spk_a', provenance: 'auto', basis: 'order' },
    { diarization_id: 9, roster_id: null, provenance: 'unbound', basis: 'none' },
  ]);
});

test('bindings(): reflects a swap — both voices change entry and both latch to "operator"', () => {
  const binder = makeBinder(roster2());
  binder.attribute(0);
  binder.attribute(1);

  const result = binder.reassign(0, 'spk_b');
  // What a swap emits: two reassignments, the named voice first, the displaced one second.
  assert.deepEqual(result.reassignments, [
    { diarization_id: 0, from_roster_id: 'spk_a', to_roster_id: 'spk_b' },
    { diarization_id: 1, from_roster_id: 'spk_b', to_roster_id: 'spk_a' },
  ]);
  assert.deepEqual(binder.bindings(), [
    { diarization_id: 0, roster_id: 'spk_b', provenance: 'operator', basis: 'operator' },
    { diarization_id: 1, roster_id: 'spk_a', provenance: 'operator', basis: 'operator' },
  ]);
});

test('bindings(): returns a copy — mutating it cannot change the binder', () => {
  const binder = makeBinder(roster1());
  binder.attribute(0);
  const list = binder.bindings();
  list[0]!.roster_id = null;
  assert.equal(binder.bindings()[0]!.roster_id, 'spk_a');
});
