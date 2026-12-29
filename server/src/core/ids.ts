// ── Identifiers ───────────────────────────────────────────────────────────────
//
// ULID-shaped ids: 48-bit millisecond timestamp + randomness, Crockford base32,
// prefixed by kind. Lexicographic sort matches creation order, which makes them
// readable in the event log without a lookup.

import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;

export const ID_PREFIXES = {
  event: 'evt',
  session: 'ses',
  speaker: 'spk',
  claim: 'clm',
  finding: 'fnd',
  bubble: 'ctx',
  decision: 'dec',
  poll: 'pol',
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

let lastMs = -1;
let lastRandom: number[] = [];

function encodeTime(ms: number): string {
  let out = '';
  let n = ms;
  for (let i = TIME_CHARS - 1; i >= 0; i--) {
    out = CROCKFORD[n % 32] + out;
    n = Math.floor(n / 32);
  }
  return out;
}

/** Increment the random tail in place so ids minted in the same millisecond still sort. */
function bumpRandom(chars: number[]): void {
  for (let i = chars.length - 1; i >= 0; i--) {
    if (chars[i]! < 31) {
      chars[i]!++;
      return;
    }
    chars[i] = 0;
  }
}

function freshRandom(): number[] {
  const bytes = randomBytes(RANDOM_CHARS);
  return Array.from(bytes, (b) => b % 32);
}

function monotonicUlid(nowMs: number): string {
  if (nowMs === lastMs) {
    bumpRandom(lastRandom);
  } else {
    lastMs = nowMs;
    lastRandom = freshRandom();
  }
  let tail = '';
  for (const v of lastRandom) tail += CROCKFORD[v];
  return encodeTime(nowMs) + tail;
}

/** Mint an id. `evt_01K1B7Q4...` etc. Monotonic within a process. */
export function newId(kind: IdKind, nowMs: number = Date.now()): string {
  return `${ID_PREFIXES[kind]}_${monotonicUlid(nowMs)}`;
}

export function isId(kind: IdKind, value: string): boolean {
  return value.startsWith(`${ID_PREFIXES[kind]}_`);
}

/**
 * A re-run lives under a distinct session id derived from the original and never
 * modifies it (docs/event-vocabulary.md, "Notes for analysis" §4).
 */
export function rerunSessionId(originalSessionId: string, attempt: number): string {
  return `${originalSessionId}.r${attempt}`;
}

export function isRerunSessionId(sessionId: string): boolean {
  return /\.r\d+$/.test(sessionId);
}

export function originalSessionIdOf(sessionId: string): string {
  return sessionId.replace(/\.r\d+$/, '');
}
