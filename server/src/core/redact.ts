// ── Secret redaction ──────────────────────────────────────────────────────────
//
// The last line of defence before a credential reaches a log, an error message, a
// file, or a terminal someone is screen-sharing.
//
// This project holds four credentials — Anthropic, Deepgram, Serper, and a Twitch
// OAuth token. The first three are billed; the fourth posts to a live channel as
// the broadcaster. `.gitignore` stops them reaching a repository. This module stops
// them reaching everything else.
//
// The threat is almost never someone printing a key deliberately. It is an SDK error
// whose `.toString()` includes the request config, a `console.error(err)` on an
// object with headers attached, or a crash dump written during an incident. So the
// rule here is: redact on the way OUT, unconditionally, and never rely on knowing
// which objects are safe.
//
// Non-goals: this is not encryption, not a vault, and not a substitute for scoping
// keys properly at the provider. It reduces blast radius; it does not remove it.

/**
 * Patterns for the credential shapes this project actually handles, plus the generic
 * header forms that carry them.
 *
 * Deliberately greedy about what counts as a secret. A false positive costs one
 * unreadable log line. A false negative costs a key.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  // Anthropic
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  // Generic provider keys (OpenAI-shaped, and anything similar)
  /\bsk-[A-Za-z0-9]{16,}/g,
  // Twitch OAuth, both bare and prefixed
  /\boauth:[A-Za-z0-9]{10,}/gi,
  // Deepgram keys are 40-char hex; Serper keys are 40-char hex-ish too.
  /\b[a-f0-9]{40}\b/gi,
  // Authorization headers of every shape we send
  /\b(Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Explicit header names with a value attached
  /\b(x-api-key|api[_-]?key|authorization)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi,
  // Env-assignment form, e.g. someone pasting `ANTHROPIC_API_KEY=sk-...`
  /\b[A-Z_]*(?:API_KEY|TOKEN|SECRET)\b\s*=\s*["']?[^\s"']{8,}["']?/g,
];

export const REDACTED = '[REDACTED]';

/** Replace every credential-shaped substring. Safe to call on anything. */
export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/** True when the text contains something credential-shaped. */
export function containsSecret(input: string): boolean {
  return SECRET_PATTERNS.some((p) => {
    p.lastIndex = 0;
    return p.test(input);
  });
}

/**
 * Throw rather than emit. For the moments where redaction is not enough and the
 * right answer is to stop — writing a file, publishing a page, posting to chat.
 */
export function assertNoSecrets(input: string, context: string): void {
  if (containsSecret(input)) {
    throw new Error(
      `[redact] refusing to emit ${context}: content matched a credential pattern. ` +
        'This is a hard stop, not a warning — fix the caller rather than suppressing it.',
    );
  }
}

/**
 * Turn any thrown value into something safe to log.
 *
 * SDK errors are the real hazard: they frequently carry the request — headers
 * included — on a property, and `console.error(err)` will happily print all of it.
 * This flattens to message + name + redacted stack and drops everything else.
 */
export function scrubError(err: unknown): { name: string; message: string; stack?: string } {
  if (err instanceof Error) {
    const scrubbed: { name: string; message: string; stack?: string } = {
      name: err.name,
      message: redactSecrets(err.message),
    };
    if (err.stack !== undefined) scrubbed.stack = redactSecrets(err.stack);
    return scrubbed;
  }
  return { name: 'NonError', message: redactSecrets(String(err)) };
}

/**
 * Console wrapper that redacts every argument. Use in preference to bare console.*
 * anywhere an error, a request, or provider output could be in scope.
 */
export const safeLog = {
  warn(...args: unknown[]): void {
    console.warn(...args.map(scrubArg));
  },
  error(...args: unknown[]): void {
    console.error(...args.map(scrubArg));
  },
  info(...args: unknown[]): void {
    console.info(...args.map(scrubArg));
  },
};

function scrubArg(arg: unknown): unknown {
  if (typeof arg === 'string') return redactSecrets(arg);
  if (arg instanceof Error) return scrubError(arg);
  if (arg === null || arg === undefined) return arg;
  if (typeof arg === 'object') {
    try {
      return JSON.parse(redactSecrets(JSON.stringify(arg))) as unknown;
    } catch {
      // Circular or non-serialisable — a redacted string beats leaking the object.
      return redactSecrets(String(arg));
    }
  }
  return arg;
}

/**
 * Mask a key for the one case where showing *something* helps: confirming which
 * credential is loaded without revealing it. `sk-ant-abc…xyz` style.
 */
export function maskKey(key: string): string {
  if (key.length <= 12) return REDACTED;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}
