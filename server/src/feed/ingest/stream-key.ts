// ── Stream keys ───────────────────────────────────────────────────────────────
//
// Per-session RTMP publisher credentials, issued at session creation (PRD §4.1
// rule 3). A key is single-use in the sense the PRD means it: one key per session
// for the session's whole lifetime, valid only while that session could still be
// running, and permanently invalid once the session ends (PRD §5, "Stream key
// used after session end → Reject"). It is not consumed on first use — the one
// RTMP publisher for the session keeps using it for the life of the connection.
//
// Non-goal: no key rotation, no multi-key-per-session, no persistence. This is an
// in-memory registry; a process restart invalidates every outstanding key, which
// is correct — a restarted process has no running sessions either.

import { randomBytes, timingSafeEqual } from 'node:crypto';

const KEY_BYTES = 24; // 192 bits of entropy, base64url-encoded

function generateKey(): string {
  return randomBytes(KEY_BYTES).toString('base64url');
}

/** Constant-time string compare. Same-length inputs only take the safe path. */
function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Still do a fixed-cost compare so a length mismatch doesn't return early
    // faster than a same-length mismatch would.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

interface KeyRecord {
  key: string;
  revoked: boolean;
}

/** In-memory per-session stream key issuance and validation. */
export class StreamKeyRegistry {
  readonly #bySession = new Map<string, KeyRecord>();

  /** Mints a fresh key for a session. Called once, at session creation. */
  issue(sessionId: string): string {
    const key = generateKey();
    this.#bySession.set(sessionId, { key, revoked: false });
    return key;
  }

  /**
   * True only for a key that was issued and whose session has not ended. Every
   * candidate is compared in constant time regardless of which session (if any)
   * it belongs to, so validation time doesn't leak which session a guess is close to.
   */
  validate(key: string): boolean {
    let ok = false;
    for (const record of this.#bySession.values()) {
      const matches = constantTimeEquals(record.key, key);
      if (matches && !record.revoked) ok = true;
    }
    return ok;
  }

  /** Invalidates a session's key. Called when the session ends (PRD §4.1 rule 3). */
  revoke(sessionId: string): void {
    const record = this.#bySession.get(sessionId);
    if (record) record.revoked = true;
  }
}
