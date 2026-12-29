// ── Redaction tests ───────────────────────────────────────────────────────────
//
// The failure mode this guards against is not deliberate printing — it is an SDK
// error carrying request config into console.error during an incident, when nobody
// is reading carefully.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REDACTED,
  assertNoSecrets,
  containsSecret,
  maskKey,
  redactSecrets,
  scrubError,
} from './redact.ts';

// Synthetic, correctly-shaped, and not real.
const FAKE_ANTHROPIC = 'sk-ant-' + 'api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const FAKE_HEX40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const FAKE_TWITCH = 'oauth:abcdef1234567890abcdef';

test('redacts every credential shape this project handles', () => {
  for (const secret of [FAKE_ANTHROPIC, FAKE_HEX40, FAKE_TWITCH]) {
    const out = redactSecrets(`key is ${secret} ok`);
    assert.ok(!out.includes(secret), `leaked: ${secret}`);
    assert.ok(out.includes(REDACTED));
  }
});

test('redacts authorization headers of both shapes we send', () => {
  assert.ok(!redactSecrets(`Authorization: Token ${FAKE_HEX40}`).includes(FAKE_HEX40));
  assert.ok(!redactSecrets(`Authorization: Bearer ${FAKE_ANTHROPIC}`).includes(FAKE_ANTHROPIC));
  assert.ok(!redactSecrets(`X-API-KEY: ${FAKE_HEX40}`).includes(FAKE_HEX40));
});

test('redacts an env-assignment paste', () => {
  const out = redactSecrets(`export ANTHROPIC_API_KEY=${FAKE_ANTHROPIC}`);
  assert.ok(!out.includes(FAKE_ANTHROPIC));
});

test('scrubError flattens an SDK-shaped error and drops attached request config', () => {
  // The real hazard: an error object carrying headers on a property.
  const err = new Error(`401 from api: {"headers":{"x-api-key":"${FAKE_ANTHROPIC}"}}`);
  (err as unknown as { request: unknown }).request = {
    headers: { 'x-api-key': FAKE_ANTHROPIC },
  };

  const scrubbed = scrubError(err);
  const serialised = JSON.stringify(scrubbed);

  assert.ok(!serialised.includes(FAKE_ANTHROPIC), 'key survived scrubError');
  assert.ok(!('request' in scrubbed), 'attached request config must be dropped entirely');
  assert.equal(scrubbed.name, 'Error');
});

test('scrubError handles a non-Error throw', () => {
  const scrubbed = scrubError(`failed with ${FAKE_ANTHROPIC}`);
  assert.ok(!scrubbed.message.includes(FAKE_ANTHROPIC));
  assert.equal(scrubbed.name, 'NonError');
});

test('assertNoSecrets is a hard stop, not a warning', () => {
  assert.throws(
    () => assertNoSecrets(`body ${FAKE_ANTHROPIC}`, 'a chat message'),
    /refusing to emit a chat message/,
  );
  assert.doesNotThrow(() => assertNoSecrets('inflation peaked at 9.1 percent', 'a chat message'));
});

test('ordinary content survives untouched — redaction must not eat the transcript', () => {
  const clean = 'Harris said inflation peaked at 9.1 percent in 2022, per bls.gov.';
  assert.equal(redactSecrets(clean), clean);
  assert.equal(containsSecret(clean), false);
});

test('containsSecret is stable across repeated calls', () => {
  // Guards a real bug class: a global regex whose lastIndex persists between calls
  // silently returns false every other time.
  const text = `key ${FAKE_ANTHROPIC}`;
  assert.equal(containsSecret(text), true);
  assert.equal(containsSecret(text), true);
  assert.equal(containsSecret(text), true);
});

test('maskKey shows enough to identify, not enough to use', () => {
  const masked = maskKey(FAKE_ANTHROPIC);
  assert.ok(masked.startsWith('sk-ant'));
  assert.ok(!masked.includes(FAKE_ANTHROPIC.slice(10, 30)));
  assert.equal(maskKey('short'), REDACTED);
});
