import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AiredClaimIndexImpl } from './claims-index.ts';
import { CardNumbering } from '../core/card-number.ts';
import type { SourceRef } from '../core/envelope.ts';

const src = (url: string): SourceRef => ({ url, publisher: 'Example Publisher' });

describe('AiredClaimIndex', () => {
  test('register() assigns sequential ids and lookup() returns the sources', () => {
    const index = new AiredClaimIndexImpl();
    const idA = index.register('evt_a', [src('https://example.com/a')]);
    const idB = index.register('evt_b', [src('https://example.com/b1'), src('https://example.com/b2')]);
    assert.equal(idA, 1);
    assert.equal(idB, 2);
    assert.deepEqual(index.lookup(idA), [src('https://example.com/a')]);
    assert.deepEqual(index.lookup(idB), [src('https://example.com/b1'), src('https://example.com/b2')]);
  });

  test('register() is idempotent per claimEventId — re-airing reuses the id', () => {
    const index = new AiredClaimIndexImpl();
    const first = index.register('evt_a', [src('https://example.com/a')]);
    const second = index.register('evt_a', [src('https://example.com/a')]);
    assert.equal(first, second);
  });

  test('lookup() returns a defensive copy, not the internal array', () => {
    const index = new AiredClaimIndexImpl();
    const id = index.register('evt_a', [src('https://example.com/a')]);
    const first = index.lookup(id);
    assert.ok(first);
    first.push(src('https://evil.example/injected'));
    const second = index.lookup(id);
    assert.equal(second?.length, 1);
  });

  test('unknown id returns null', () => {
    const index = new AiredClaimIndexImpl();
    index.register('evt_a', [src('https://example.com/a')]);
    assert.equal(index.lookup(999), null);
  });

  // Acceptance 9: a suppressed (never-registered) claim's content must never be
  // retrievable, under any id, guessed or otherwise.
  test('a suppressed claim — never registered — cannot be retrieved through any id', () => {
    const index = new AiredClaimIndexImpl();

    // Two claims actually air; a third, "suppressed", claim's sources exist in
    // the caller's world but are deliberately never passed to register() —
    // exactly what the verdict/overlay integration point is expected to do for
    // a claim the producer suppressed or vetoed before air.
    const suppressedSources = [src('https://example.com/suppressed-claim-evidence')];
    const idA = index.register('evt_aired_a', [src('https://example.com/a')]);
    const idC = index.register('evt_aired_c', [src('https://example.com/c')]);

    // No id in a wide range — including the ids immediately adjacent to the two
    // real registrations, and the gap where a naive implementation might have
    // reserved an id for the skipped claim — ever returns the suppressed
    // claim's sources, because nothing in the index's storage was ever keyed
    // to it.
    for (let guess = -5; guess <= 100; guess++) {
      const result = index.lookup(guess);
      if (result !== null) {
        assert.notDeepEqual(result, suppressedSources, `id ${guess} must not leak the suppressed claim`);
      }
    }

    // And the id sequence itself carries no gap that would hint a claim was
    // skipped between A and C — ids are consumed only by actual register()
    // calls, so two registrations produce exactly ids 1 and 2, not 1 and 3.
    assert.equal(idA, 1);
    assert.equal(idC, 2);
  });

  // One numbering for the card on screen and the chat command (core/card-number.ts).
  test('given the overlay’s numbering, the id a viewer types is the number on the card', () => {
    const numbering = new CardNumbering();
    const index = new AiredClaimIndexImpl(numbering);

    // The overlay numbers cards as they air; chat registers the same claims, in any order.
    const onCard = numbering.assign('evt_a');
    numbering.assign('evt_b');
    assert.equal(index.register('evt_b', [src('https://example.com/b')]), 2);
    assert.equal(index.register('evt_a', [src('https://example.com/a')]), onCard);
    assert.deepEqual(index.lookup(2), [src('https://example.com/b')]);

    // And a number the overlay never issued is not a claim.
    assert.equal(index.lookup(3), null);
  });
});
