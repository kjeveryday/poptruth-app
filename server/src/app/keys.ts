// ── Key checks ────────────────────────────────────────────────────────────────
//
// Asks each service whether a key works before it is saved, so a bad paste is a message on the
// form instead of a session that fails later. Nothing here returns or logs a key.

import { checkAnthropicKey, checkModelAccess } from '../llm/preflight.ts';

export type KeyResult = { ok: true; warning?: string } | { ok: false; message: string; needs_workspace?: true };

export async function checkAnthropic(apiKey: string, workspaceId: string, doFetch: typeof fetch = fetch): Promise<KeyResult> {
  const opts = { apiKey, workspaceId, fetch: doFetch };
  const key = await checkAnthropicKey(opts);
  if (!key.ok && key.reason === 'rejected') return { ok: false, message: 'Anthropic does not accept this key.' };
  if (!key.ok && key.reason === 'needs_workspace') {
    return { ok: false, needs_workspace: true, message: 'This key needs a workspace ID too. Or use a key made inside a workspace.' };
  }
  if (!key.ok) return { ok: true, warning: 'Saved, but Anthropic could not be reached to check it.' };
  const access = await checkModelAccess(opts);
  if (!access.ok && access.reason === 'no_credit') return { ok: false, message: 'This key works, but its account has no credit.' };
  if (!access.ok && access.reason === 'refused') return { ok: false, message: 'Anthropic accepts this key but refused a test call.' };
  return { ok: true };
}

export async function checkDeepgram(apiKey: string, doFetch: typeof fetch = fetch): Promise<KeyResult> {
  try {
    const r = await doFetch('https://api.deepgram.com/v1/projects', {
      headers: { authorization: `Token ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, message: 'Deepgram does not accept this key.' };
    return r.ok ? { ok: true } : { ok: true, warning: 'Saved, but Deepgram could not check it just now.' };
  } catch {
    return { ok: true, warning: 'Saved, but Deepgram could not be reached to check it.' };
  }
}
