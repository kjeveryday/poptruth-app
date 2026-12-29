import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { StreamKeyRegistry } from './stream-key.ts';

describe('StreamKeyRegistry', () => {
  test('issues a key that validates', () => {
    const registry = new StreamKeyRegistry();
    const key = registry.issue('ses_1');
    assert.equal(typeof key, 'string');
    assert.ok(key.length > 0);
    assert.equal(registry.validate(key), true);
  });

  test('rejects an unknown key', () => {
    const registry = new StreamKeyRegistry();
    registry.issue('ses_1');
    assert.equal(registry.validate('not-a-real-key'), false);
  });

  test('rejects a same-length but wrong key (constant-time path)', () => {
    const registry = new StreamKeyRegistry();
    const key = registry.issue('ses_1');
    // Flip the first character to produce a same-length mismatch, exercising the
    // timingSafeEqual path rather than the length-mismatch short-circuit.
    const wrong = (key[0] === 'A' ? 'B' : 'A') + key.slice(1);
    assert.equal(registry.validate(wrong), false);
  });

  test('rejects a key shorter or longer than any issued key', () => {
    const registry = new StreamKeyRegistry();
    const key = registry.issue('ses_1');
    assert.equal(registry.validate(key.slice(0, -1)), false);
    assert.equal(registry.validate(key + 'x'), false);
  });

  test('single-use: invalid once the session ends', () => {
    const registry = new StreamKeyRegistry();
    const key = registry.issue('ses_1');
    assert.equal(registry.validate(key), true);
    registry.revoke('ses_1');
    assert.equal(registry.validate(key), false);
  });

  test('revoking one session does not affect another session\'s key', () => {
    const registry = new StreamKeyRegistry();
    const key1 = registry.issue('ses_1');
    const key2 = registry.issue('ses_2');
    registry.revoke('ses_1');
    assert.equal(registry.validate(key1), false);
    assert.equal(registry.validate(key2), true);
  });

  test('revoking an unknown session id is a no-op, not a throw', () => {
    const registry = new StreamKeyRegistry();
    assert.doesNotThrow(() => registry.revoke('ses_never_issued'));
  });

  test('issued keys are distinct across sessions', () => {
    const registry = new StreamKeyRegistry();
    const key1 = registry.issue('ses_1');
    const key2 = registry.issue('ses_2');
    assert.notEqual(key1, key2);
  });
});
