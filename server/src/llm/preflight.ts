// ── Key preflight ─────────────────────────────────────────────────────────────
//
// One free, read-only request before a session starts, so a revoked or mistyped
// key is a message at startup instead of a session that transcribes for an hour
// and checks nothing. The first real run of this pipeline did exactly that: every
// model call returned 401 and the only signs were warnings scrolling past.
//
// checkAnthropicKey is free and read-only. checkModelAccess makes ONE real call
// capped at a single output token (a few thousandths of a cent), because an
// account with no credit passes the free check and then fails every call: the
// second real run did exactly that.
//
// Non-goals: no retry policy (the SDK owns that on the live path) and no
// judgment about rate limits — only "will a model call be accepted at all".

import { workspaceHeaders } from './client.ts';
import { HAIKU_4_5 } from './models.ts';

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_TIMEOUT_MS = 5000;

export type KeyCheck =
  | { ok: true }
  /** `rejected`: the API refused the key. `needs_workspace`: the key is fine but is not
   *  tied to a workspace and no valid ANTHROPIC_WORKSPACE_ID was sent. `unverified`: we
   *  could not find out. */
  | { ok: false; reason: 'rejected' | 'needs_workspace' | 'unverified'; detail: string };

export interface KeyCheckOptions {
  /** Defaults to ANTHROPIC_API_KEY. With no key in the environment the check is
   *  `unverified`, not a failure — the SDK may still authenticate from a profile. */
  apiKey?: string;
  /** Defaults to ANTHROPIC_WORKSPACE_ID. */
  workspaceId?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export async function checkAnthropicKey(opts: KeyCheckOptions = {}): Promise<KeyCheck> {
  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (apiKey === undefined || apiKey === '') {
    return { ok: false, reason: 'unverified', detail: 'no ANTHROPIC_API_KEY in the environment' };
  }
  const baseUrl = (opts.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;

  let status: number;
  let body = '';
  try {
    const response = await doFetch(`${baseUrl}/v1/models?limit=1`, {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', ...workspaceHeaders(opts.workspaceId) },
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    status = response.status;
    if (status === 400) body = await response.text();
  } catch (err) {
    // The message never includes the key: it is built from the error only.
    return { ok: false, reason: 'unverified', detail: err instanceof Error ? err.message : String(err) };
  }

  if (status === 401 || status === 403) {
    return { ok: false, reason: 'rejected', detail: `the API answered ${status}` };
  }
  // A key that is not tied to a workspace answers 400 until a valid workspace id is
  // sent with it. The API's own wording is the only signal, so match it loosely.
  if (status === 400 && /workspace/i.test(body)) {
    return { ok: false, reason: 'needs_workspace', detail: 'the API answered 400 asking for a valid workspace id' };
  }
  if (status >= 200 && status < 300) return { ok: true };
  return { ok: false, reason: 'unverified', detail: `the API answered ${status}` };
}

// ── One-token model call ──────────────────────────────────────────────────────

export type ModelAccessCheck =
  | { ok: true }
  /** `no_credit`: the account cannot pay for calls. `refused`: any other 4xx.
   *  `unverified`: we could not find out (network, 5xx, overload). */
  | { ok: false; reason: 'no_credit' | 'refused' | 'unverified'; detail: string };

export async function checkModelAccess(opts: KeyCheckOptions = {}): Promise<ModelAccessCheck> {
  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (apiKey === undefined || apiKey === '') {
    return { ok: false, reason: 'unverified', detail: 'no ANTHROPIC_API_KEY in the environment' };
  }
  const baseUrl = (opts.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;

  let status: number;
  let message = '';
  try {
    const response = await doFetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        ...workspaceHeaders(opts.workspaceId),
      },
      body: JSON.stringify({ model: HAIKU_4_5, max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS * 2),
    });
    status = response.status;
    if (status >= 400) message = apiErrorMessage(await response.text());
  } catch (err) {
    return { ok: false, reason: 'unverified', detail: err instanceof Error ? err.message : String(err) };
  }

  if (status >= 200 && status < 300) return { ok: true };
  if (/credit balance|billing/i.test(message)) return { ok: false, reason: 'no_credit', detail: message };
  if (status >= 400 && status < 500 && status !== 429) return { ok: false, reason: 'refused', detail: `${status}: ${message}` };
  return { ok: false, reason: 'unverified', detail: `the API answered ${status}` };
}

/** The API's own error sentence, which never contains the key. Empty if unparseable. */
function apiErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    return typeof parsed.error?.message === 'string' ? parsed.error.message : '';
  } catch {
    return '';
  }
}
