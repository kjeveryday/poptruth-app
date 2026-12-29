// ── Binder: evidence from the transcript ──────────────────────────────────────
//
// The binder's side of name-cue binding (the detection is speakers/cues.ts). The failure
// these guard against: the first candidate to speak is bound by order to the wrong roster
// entry and nothing notices.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RosterEntry } from '../../core/envelope.ts';
import { RosterSpeakerBinder } from './binder.ts';

function roster(...names: Array<[string, 'participant' | 'moderator']>): RosterEntry[] {
  return names.map(([id, role]) => ({ id, name: id, role, bound_diarization_id: null }));
}

function makeBinder(entries: RosterEntry[]): RosterSpeakerBinder {
  const binder = new RosterSpeakerBinder();
  binder.setRoster(entries);
  return binder;
}

const two = () => roster(['spk_a', 'participant'], ['spk_b', 'participant']);
const three = () => roster(['spk_a', 'participant'], ['spk_b', 'participant'], ['spk_m', 'moderator']);
/** Every change covers the voice from the start of the session: the pre-split behaviour. */
const fromStart = (): number => 0;

test('self-introduction: moves a voice off the entry order gave it, onto a free one', () => {
  const binder = makeBinder(three());
  binder.attribute(0); // spk_a by order
  const result = binder.bindByEvidence(0, 'spk_b', 'self_introduction', fromStart);

  assert.deepEqual(result, {
    status: 'applied',
    reassignments: [{ diarization_id: 0, from_roster_id: 'spk_a', to_roster_id: 'spk_b', from_media_ts: 0 }],
  });
  assert.equal(binder.attribute(0).attribution.roster_id, 'spk_b');
  assert.equal(binder.attribute(0).attribution.binding, 'auto', 'the system decided; the operator can still overrule');
  assert.equal(binder.basisFor(0), 'self_introduction');
  // The entry it left is free again, so the next new voice takes it by order.
  assert.equal(binder.attribute(1).attribution.roster_id, 'spk_a');
});

test('self-introduction: onto an entry another voice holds swaps the two, in the order the operator path uses', () => {
  const binder = makeBinder(two());
  binder.attribute(0);
  binder.attribute(1);
  const result = binder.bindByEvidence(0, 'spk_b', 'self_introduction', fromStart);

  assert.deepEqual(result, {
    status: 'applied',
    reassignments: [
      { diarization_id: 0, from_roster_id: 'spk_a', to_roster_id: 'spk_b', from_media_ts: 0 },
      { diarization_id: 1, from_roster_id: 'spk_b', to_roster_id: 'spk_a', from_media_ts: 0, displaced: true },
    ],
  });
  assert.deepEqual(binder.bindings(), [
    { diarization_id: 0, roster_id: 'spk_b', provenance: 'auto', basis: 'self_introduction' },
    { diarization_id: 1, roster_id: 'spk_a', provenance: 'auto', basis: 'order' },
  ]);
  // Never two voices on one entry.
  assert.deepEqual(binder.roster.map((e) => e.bound_diarization_id), [1, 0]);
});

test('self-introduction: an unbound voice can be bound, displacing the holder to unbound', () => {
  const binder = makeBinder(roster(['spk_a', 'participant']));
  binder.attribute(0);
  binder.attribute(5); // roster exhausted: unbound
  const result = binder.bindByEvidence(5, 'spk_a', 'self_introduction', fromStart);

  assert.deepEqual(result, {
    status: 'applied',
    reassignments: [
      { diarization_id: 5, from_roster_id: null, to_roster_id: 'spk_a', from_media_ts: 0 },
      { diarization_id: 0, from_roster_id: 'spk_a', to_roster_id: null, from_media_ts: 0, displaced: true },
    ],
  });
  assert.equal(binder.attribute(0).attribution.roster_id, null);
  assert.equal(binder.attribute(0).attribution.binding, 'unbound');
});

test('self-introduction never overrides an operator binding, on either side', () => {
  const binder = makeBinder(two());
  binder.attribute(0);
  binder.attribute(1);
  binder.reassign(0, 'spk_a'); // operator touches voice 0
  assert.deepEqual(binder.bindByEvidence(0, 'spk_b', 'self_introduction', fromStart), { status: 'refused', reason: 'operator' });

  // And it will not take an entry an operator-bound voice holds.
  assert.deepEqual(binder.bindByEvidence(1, 'spk_a', 'self_introduction', fromStart), { status: 'refused', reason: 'occupant_operator' });
  assert.equal(binder.attribute(0).attribution.roster_id, 'spk_a');
  assert.equal(binder.attribute(1).attribution.roster_id, 'spk_b');
});

test('self-introduction does not displace a voice another self-introduction established', () => {
  const binder = makeBinder(three());
  binder.attribute(0);
  binder.attribute(1);
  binder.attribute(2);
  binder.bindByEvidence(0, 'spk_b', 'self_introduction', fromStart); // 0 <-> 1 swap
  assert.deepEqual(binder.bindByEvidence(2, 'spk_b', 'self_introduction', fromStart), { status: 'refused', reason: 'occupant_stronger' });
  assert.equal(binder.attribute(0).attribution.roster_id, 'spk_b');
});

test('self-introduction that agrees with the current binding only corroborates it', () => {
  const binder = makeBinder(two());
  binder.attribute(0);
  assert.deepEqual(binder.bindByEvidence(0, 'spk_a', 'self_introduction', fromStart), { status: 'corroborated' });
  assert.equal(binder.basisFor(0), 'self_introduction');
});

test('self-introduction naming an entry that is not in the roster is refused', () => {
  const binder = makeBinder(two());
  binder.attribute(0);
  assert.deepEqual(binder.bindByEvidence(0, 'spk_zzz', 'self_introduction', fromStart), { status: 'refused', reason: 'unknown_roster' });
});

test('corroborate: a moderator address confirms a binding without moving it; it never outranks self-introduction or the operator', () => {
  const binder = makeBinder(two());
  binder.attribute(0);
  binder.attribute(1);
  assert.equal(binder.basisFor(0), 'order');
  binder.corroborate(0, 'moderator_address');
  assert.equal(binder.basisFor(0), 'moderator_address');
  binder.corroborate(0, 'self_introduction');
  assert.equal(binder.basisFor(0), 'self_introduction');

  binder.reassign(1, 'spk_b'); // operator
  binder.corroborate(1, 'moderator_address');
  assert.equal(binder.basisFor(1), 'operator');
});

test('an operator reassignment clears the evidence on both voices of a swap', () => {
  const binder = makeBinder(two());
  binder.attribute(0);
  binder.attribute(1);
  binder.bindByEvidence(0, 'spk_a', 'self_introduction', fromStart);
  binder.corroborate(1, 'moderator_address');
  binder.reassign(0, 'spk_b');
  assert.equal(binder.basisFor(0), 'operator');
  assert.equal(binder.basisFor(1), 'operator');
});

test('isModeratorVoice: only a voice bound to a moderator entry', () => {
  const binder = makeBinder(three());
  binder.attribute(0);
  binder.attribute(1);
  binder.attribute(2);
  assert.deepEqual([0, 1, 2, 9].map((d) => binder.isModeratorVoice(d)), [false, false, true, false]);
});

test('resetEvidence: automatic bindings go back to guesses; the operator binding stays', () => {
  const binder = makeBinder(two());
  binder.attribute(0);
  binder.attribute(1);
  binder.bindByEvidence(0, 'spk_a', 'self_introduction', fromStart);
  binder.reassign(1, 'spk_b');
  binder.resetEvidence();
  assert.equal(binder.basisFor(0), 'order');
  assert.equal(binder.basisFor(1), 'operator');
});
