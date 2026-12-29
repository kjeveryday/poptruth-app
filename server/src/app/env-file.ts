// ── Keys file ─────────────────────────────────────────────────────────────────
//
// Reads and updates the one place credentials live: `.env` in the project folder, readable
// only by its owner. Every other line (comments, settings the app knows nothing about) is
// kept. A value goes in; nothing here, or in the app's responses, ever gives one back.
//
// The file is written whole to a neighbour and renamed over the old one, so a crash cannot
// leave half a file.

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

/** The names the app sets. */
export const APP_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_WORKSPACE_ID', 'DEEPGRAM_API_KEY', 'SERPER_API_KEY', 'GOOGLE_FACTCHECK_API_KEY'] as const;
export type AppKey = (typeof APP_KEYS)[number];

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    let value = m[2]!.trim();
    const quoted = /^(["'])(.*)\1/.exec(value);
    value = quoted ? quoted[2]! : value.replace(/\s+#.*$/, '').trim();
    out[m[1]!] = value;
  }
  return out;
}

/** A pasted key: surrounding space, quotes and an accidental `NAME=` are not part of it. */
export function cleanKey(pasted: string): string {
  return pasted.trim().replace(/^(?:export\s+)?[A-Z][A-Z0-9_]*=/, '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

/** Letters, digits and the punctuation keys use. Anything else could change the file's meaning. */
export function plausibleKey(value: string): boolean {
  return /^[A-Za-z0-9._:/+=-]{8,400}$/.test(value);
}

export function writeEnvFile(path: string, changes: Partial<Record<AppKey, string>>): void {
  for (const [name, value] of Object.entries(changes)) {
    if (value !== '' && !plausibleKey(value)) throw new Error(`${name} does not look like a key`);
  }
  const pending = new Map(Object.entries(changes) as Array<[string, string]>);
  const lines = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const out: string[] = [];
  const written = new Set<string>();
  for (const line of lines) {
    const name = LINE.exec(line)?.[1];
    if (name === undefined || !pending.has(name)) out.push(line);
    else if (!written.has(name)) {
      // A name set twice keeps one line: the later copy would otherwise win over the new value.
      out.push(`${name}=${pending.get(name)!}`);
      written.add(name);
    }
  }
  for (const [name, value] of pending) if (!written.has(name)) out.push(`${name}=${value}`);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${out.join('\n')}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
