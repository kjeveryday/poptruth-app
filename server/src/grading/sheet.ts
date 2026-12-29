// ── Grading sheet — one self-contained HTML file ──────────────────────────────
//
// The sheet's data, CSS and scripts in a single file that opens from disk with no
// network access. The only links out are the receipts' own URLs, which the grader
// clicks. A Content-Security-Policy in the file pins that: no fetches, no images, no
// scripts or styles other than the ones inlined here (by hash).
//
// The browser files live in public/grade-sheet/: sheet-core.js (pure logic, tested in
// Node), sheet.js (the page) and sheet.css.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Envelope } from '../core/envelope.ts';
import { jsonForScript } from '../log/export.ts';
import { buildSheetData, type SheetData } from './sheet-data.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SHEET_ASSETS_DIR = resolve(HERE, '../../../public/grade-sheet');

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const hash = (text: string): string => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/** A closing tag inside inlined code would end the element early. None of ours has one. */
function inlinable(text: string, tag: 'script' | 'style', name: string): string {
  if (new RegExp(`</${tag}`, 'i').test(text)) throw new Error(`${name} contains </${tag}> and cannot be inlined`);
  return text;
}

export function renderSheet(data: SheetData, assetsDir: string = SHEET_ASSETS_DIR): string {
  const read = (name: string): string => readFileSync(join(assetsDir, name), 'utf8');
  const css = inlinable(read('sheet.css'), 'style', 'sheet.css');
  const scripts = [inlinable(read('sheet-core.js'), 'script', 'sheet-core.js'), inlinable(read('sheet.js'), 'script', 'sheet.js')];
  const csp = [
    "default-src 'none'",
    `style-src ${hash(css)}`,
    `script-src ${scripts.map(hash).join(' ')}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const title = `${data.title || 'Untitled session'} — grading sheet`;
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">`,
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${css}</style>`,
    '</head>',
    '<body>',
    '<div id="app"></div>',
    `<script id="sheet-data" type="application/json">${jsonForScript(data)}</script>`,
    ...scripts.map((s) => `<script>${s}</script>`),
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export function buildGradeSheet(sessionId: string, events: readonly Envelope[], assetsDir?: string): { html: string; data: SheetData } {
  const data = buildSheetData(sessionId, events);
  return { html: renderSheet(data, assetsDir), data };
}
