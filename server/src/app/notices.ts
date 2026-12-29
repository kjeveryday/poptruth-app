// ── What the pipeline's console means, in plain words ─────────────────────────
//
// The pipeline prints for an engineer. The app shows the few lines a person has to act on, and
// says what to do. Anything not listed here stays in the console file beside the record.

export interface Notice {
  id: string;
  level: 'info' | 'warn' | 'stop';
  text: string;
}

const RULES: ReadonlyArray<{ match: RegExp; notice: Notice }> = [
  { match: /TOKEN CAP REACHED/, notice: { id: 'cap', level: 'stop', text: 'Spend limit reached. The transcript continues; nothing more is checked.' } },
  { match: /credit balance is too low|cannot pay for model calls/i, notice: { id: 'credit', level: 'stop', text: 'The Anthropic account is out of credit. Add credit at console.anthropic.com, then start again.' } },
  { match: /rejected ANTHROPIC_API_KEY|invalid x-api-key|authentication_error/i, notice: { id: 'anthropic_key', level: 'stop', text: 'Anthropic no longer accepts the key. Replace it under Keys.' } },
  { match: /is not tied to a workspace/i, notice: { id: 'workspace', level: 'stop', text: 'The Anthropic key needs a workspace ID. Add it under Keys, or use a key made inside a workspace.' } },
  { match: /deepgram.*\b(?:401|403|INVALID_AUTH)\b/i, notice: { id: 'deepgram_key', level: 'stop', text: 'Deepgram no longer accepts the key. Replace it under Keys.' } },
  { match: /deepgram.*\b402\b/i, notice: { id: 'deepgram_credit', level: 'stop', text: 'The Deepgram account is out of credit. Add credit at console.deepgram.com, then start again.' } },
  { match: /deepgram closed before ready|deepgram websocket error/i, notice: { id: 'deepgram_connect', level: 'warn', text: 'Trouble connecting to Deepgram. If it does not recover, check the key and its credit under Keys.' } },
  { match: /EADDRINUSE/, notice: { id: 'port', level: 'stop', text: 'Another copy is using the same connection. Close it, then start again.' } },
  { match: /\[asr\] degraded/, notice: { id: 'asr', level: 'warn', text: 'The connection to the transcription service dropped. Reconnecting.' } },
  { match: /CHECK SPEAKER LABELS/, notice: { id: 'voices', level: 'warn', text: 'After a dropped connection, names may be on the wrong voices. Check them in Controls.' } },
  { match: /overloaded_error|rate_limit_error/i, notice: { id: 'busy', level: 'warn', text: 'Anthropic is slow or limiting this account. Some claims may be missed.' } },
];

export function noticeFor(line: string): Notice | null {
  return RULES.find((r) => r.match.test(line))?.notice ?? null;
}

/** The estimate the pipeline prints once a minute, in dollars. */
export function spendIn(line: string): number | null {
  const m = /ESTIMATE ~\$(\d+(?:\.\d+)?)/.exec(line);
  return m ? Number(m[1]) : null;
}

/** Takes every secret out of a line before it is stored or shown. */
export function scrub(line: string, secrets: readonly string[]): string {
  let out = line;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join('[key]');
  return out;
}
