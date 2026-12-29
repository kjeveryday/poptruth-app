// ── Key preflight tests ───────────────────────────────────────────────────────

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkAnthropicKey, checkModelAccess } from './preflight.ts';

function fetchReturning(status: number, seen: { url?: string | undefined; key?: string | undefined } = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.url = String(url);
    seen.key = (init?.headers as Record<string, string>)['x-api-key'];
    return new Response('{}', { status });
  }) as typeof fetch;
}

test('an accepted key passes, using a free read-only endpoint', async () => {
  const seen: { url?: string | undefined; key?: string | undefined } = {};
  const result = await checkAnthropicKey({ apiKey: 'k', fetch: fetchReturning(200, seen) });
  assert.deepEqual(result, { ok: true });
  assert.equal(seen.url, 'https://api.anthropic.com/v1/models?limit=1');
  assert.equal(seen.key, 'k');
});

test('401 and 403 are a rejected key', async () => {
  for (const status of [401, 403]) {
    const result = await checkAnthropicKey({ apiKey: 'k', fetch: fetchReturning(status) });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, 'rejected');
  }
});

test('a server error or an unreachable API is unverified, not rejected', async () => {
  const busy = await checkAnthropicKey({ apiKey: 'k', fetch: fetchReturning(529) });
  assert.equal(busy.ok === false && busy.reason, 'unverified');

  const down = await checkAnthropicKey({
    apiKey: 'k',
    fetch: (async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    }) as typeof fetch,
  });
  assert.equal(down.ok === false && down.reason, 'unverified');
});

test('no key in hand is unverified and makes no request', async () => {
  let called = false;
  const result = await checkAnthropicKey({
    apiKey: '',
    fetch: (async () => {
      called = true;
      return new Response('{}');
    }) as typeof fetch,
  });
  assert.equal(result.ok === false && result.reason, 'unverified');
  assert.equal(called, false);
});

test('a key that is not tied to a workspace is reported as needing one, and the id is sent when given', async () => {
  const asking = (async () =>
    new Response('{"error":{"message":"This API key is not scoped to a workspace"}}', { status: 400 })) as typeof fetch;
  const result = await checkAnthropicKey({ apiKey: 'k', workspaceId: '', fetch: asking });
  assert.equal(result.ok === false && result.reason, 'needs_workspace');

  let sent: string | undefined;
  const capture = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent = (init?.headers as Record<string, string>)['anthropic-workspace-id'];
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  assert.deepEqual(await checkAnthropicKey({ apiKey: 'k', workspaceId: 'wrkspc_test', fetch: capture }), { ok: true });
  assert.equal(sent, 'wrkspc_test');
});

test('the failure detail never contains the key', async () => {
  const result = await checkAnthropicKey({ apiKey: 'sk-secret-value', fetch: fetchReturning(401) });
  assert.equal(JSON.stringify(result).includes('sk-secret-value'), false);
});

// ── checkModelAccess ──────────────────────────────────────────────────────────

function fetchAnswering(status: number, message = ''): typeof fetch {
  return (async () => new Response(JSON.stringify({ error: { message } }), { status })) as typeof fetch;
}

test('a successful one-token call passes, and asks for exactly one output token', async () => {
  let body: { max_tokens?: number; model?: string } = {};
  const capture = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as typeof body;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  assert.deepEqual(await checkModelAccess({ apiKey: 'k', fetch: capture }), { ok: true });
  assert.equal(body.max_tokens, 1);
  assert.equal(body.model, 'claude-haiku-4-5-20251001');
});

test('an account with no credit is reported as such, in the API own words', async () => {
  const result = await checkModelAccess({
    apiKey: 'k',
    fetch: fetchAnswering(400, 'Your credit balance is too low to access the Anthropic API.'),
  });
  assert.equal(result.ok === false && result.reason, 'no_credit');
  assert.match(result.ok === false ? result.detail : '', /credit balance/);
});

test('another 4xx is refused; overload and rate limits are only unverified', async () => {
  const refused = await checkModelAccess({ apiKey: 'k', fetch: fetchAnswering(404, 'model not found') });
  assert.equal(refused.ok === false && refused.reason, 'refused');
  for (const status of [429, 529]) {
    const busy = await checkModelAccess({ apiKey: 'k', fetch: fetchAnswering(status, 'busy') });
    assert.equal(busy.ok === false && busy.reason, 'unverified');
  }
});
