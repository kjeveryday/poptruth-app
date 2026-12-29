// ── Public log — single-file export ───────────────────────────────────────────
//
// Turns one session's events into ONE self-contained HTML file: the log page, its
// CSS and JS, the methodology page, and the data as inlined JSON. It makes no
// network request when opened — a Content-Security-Policy in the file forbids it —
// so it can be hosted anywhere static, mailed, or archived, and still renders.
//
// The page inside is the same page the live server serves (public/log/index.html),
// not a second implementation: the export swaps three tags for inline copies and
// adds the data. If the live page changes, the export changes with it.
//
// What the file contains is the PUBLIC view of the log: the audience projection,
// never operator-only detail (veto reasons, numeric confidences, anything that did
// not reach the screen). A session still in progress is cut with the broadcast delay
// exactly as the live public page is, so a file exported mid-debate cannot spoil the
// video that is still playing. A finished session is exported whole.
//
// Review notes stay out. Only the aggregate accuracy figure goes in, and only when
// the caller hands over grades.
//
// Non-goals: no hosting, no uploading, no minification, no theming options.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Envelope } from '../core/envelope.ts';
import { computeAccuracy } from './grades.ts';
import { buildMethodology, loadAllowlistInfo, loadBlocklistInfo, type MethodologyData } from './methodology.ts';
import { computeLog } from './projection.ts';
import { delayedCutoff, filterRevealed, sessionStartWallMs } from './reveal.ts';
import type { MarkService } from '../marks/mark-service.ts';
import type { GradeRow, LogProjection } from './types.ts';

export interface ExportOptions {
  sessionId: string;
  events: readonly Envelope[];
  /** `public/log/`. */
  publicDir: string;
  /** `docs/`. */
  docsDir: string;
  /**
   * Broadcast delay in seconds. Applied only if the session has not ended; pass 0
   * to export everything regardless. Default 45.
   */
  delayS?: number;
  nowMs?: number;
  /** Grades for this session, or null/empty for "not yet measured". */
  grades?: readonly GradeRow[] | null;
  /**
   * Publisher marks already cached on this machine. The file has no network, so a mark can
   * only travel as a data: URI inside it; `cachedDataUri` never fetches. Omitted, or nothing
   * cached for a host: that source keeps its two-letter monogram.
   */
  marks?: MarkService;
}

export interface ExportData {
  exported_at: string;
  projection: LogProjection;
  methodology: MethodologyData;
  /** Publisher host (as `/log/marks/<host>` would name it) -> data: URI of its cached mark. */
  mark_data: Record<string, string>;
}

export interface ExportResult {
  html: string;
  /** The JSON written beside the HTML: the same object that is inlined in it. */
  json: ExportData;
  /** True if the log was cut to the delayed viewer's position (session still running). */
  cut: boolean;
}

// ── The page, with its three tags swapped for inline copies ──────────────────

const TAG_CSS = '<link rel="stylesheet" href="/log/log.css">';
const TAG_CORE = '<script src="/log/log-core.js"></script>';
const TAG_PAGE = '<script src="/log/log.js"></script>';
// The page declares an empty icon so a browser does not go looking for /favicon.ico. A file has no use for it.
const TAG_ICON_RE = /<link rel="icon" href="data:,">\n?/;
const TITLE_RE = /<title>[^<]*<\/title>/;

// Built from char codes so no raw U+2028/U+2029 character ever sits in this source file
// (an editor or tool that expands the escape would turn a regex literal into a syntax error).
const LINE_SEP = new RegExp(String.fromCharCode(0x2028), 'g');
const PARA_SEP = new RegExp(String.fromCharCode(0x2029), 'g');

/** JSON safe to embed inside a <script> element: no `</script>`, no `<!--`, no line separators. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(LINE_SEP, '\\u2028')
    .replace(PARA_SEP, '\\u2029');
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sha256(text: string): string {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
}

/** Inline JS must not contain a literal `</script` or the parser ends the block early. */
function inlineScript(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script');
}

/** Every URL the page can draw a publisher mark for: sources, corrections' sources, context, prior checks. */
function markUrls(projection: LogProjection): string[] {
  const urls: string[] = [];
  for (const turn of projection.turns) {
    for (const u of turn.utterances) {
      for (const item of u.items) {
        if (item.kind === 'verdict') {
          for (const s of item.sources) urls.push(s.url);
          for (const s of item.correction?.sources ?? []) urls.push(s.url);
          if (item.prior_check) urls.push(item.prior_check.url);
        } else if (item.kind === 'context') urls.push(item.source.url);
      }
    }
  }
  for (const c of projection.corrections) for (const s of c.sources) urls.push(s.url);
  return urls;
}

function markData(projection: LogProjection, marks: MarkService | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!marks) return out;
  for (const url of markUrls(projection)) {
    const host = url ? marks.hostOf(url) : null;
    if (host === null || host in out) continue;
    const uri = marks.cachedDataUri(host);
    if (uri !== null) out[host] = uri;
  }
  return out;
}

function methodologyFragment(html: string): string {
  const begin = '<!--methodology:begin-->';
  const end = '<!--methodology:end-->';
  const a = html.indexOf(begin);
  const b = html.indexOf(end);
  if (a === -1 || b === -1 || b < a) throw new Error('methodology.html is missing its begin/end markers');
  return html.slice(a + begin.length, b).trim();
}

export function buildExport(options: ExportOptions): ExportResult {
  const { sessionId, publicDir, docsDir } = options;
  const delayS = options.delayS ?? 45;
  const nowMs = options.nowMs ?? Date.now();

  // ── Cut ─────────────────────────────────────────────────────────────────────
  const ended = options.events.some((e) => e.type === 'session.ended');
  const cut = !ended && delayS > 0;
  let events: readonly Envelope[] = options.events;
  let revealedTo: number | null = null;
  if (cut) {
    const cutoff = delayedCutoff(sessionStartWallMs(options.events), nowMs, delayS);
    events = filterRevealed(options.events, cutoff);
    revealedTo = Number.isFinite(cutoff) ? cutoff : null;
  }

  const projection = computeLog(sessionId, events, { audience: 'public', revealedTo });

  // Only grades on claims that are in this file: a published figure must not count
  // anything the file itself does not show.
  const visible = new Set<string>();
  for (const turn of projection.turns) {
    for (const u of turn.utterances) for (const i of u.items) if (i.kind === 'verdict') visible.add(i.id);
  }
  const grades = (options.grades ?? []).filter((g) => visible.has(g.claim_id));
  const accuracy = grades.length > 0 ? computeAccuracy(sessionId, grades, projection.counts.rated) : null;

  const methodology = buildMethodology(projection, {
    delayS: null,
    blocklist: loadBlocklistInfo(docsDir),
    allowlist: loadAllowlistInfo(docsDir),
    accuracy,
  });
  const data: ExportData = {
    exported_at: new Date(nowMs).toISOString(),
    projection,
    methodology,
    mark_data: markData(projection, options.marks),
  };

  // ── Assemble ────────────────────────────────────────────────────────────────
  const read = (name: string): string => readFileSync(join(publicDir, name), 'utf8');
  let page = read('index.html');
  for (const tag of [TAG_CSS, TAG_CORE, TAG_PAGE]) {
    if (!page.includes(tag)) throw new Error(`index.html no longer contains ${tag}; update export.ts`);
  }

  const css = read('log.css');
  const scripts = [read('log-core.js'), read('methodology.js'), read('log.js')].map(inlineScript);

  const csp =
    "default-src 'none'; " +
    `script-src ${scripts.map(sha256).join(' ')}; ` +
    `style-src ${sha256(css)}; ` +
    "img-src data:; base-uri 'none'; form-action 'none'";

  page = page
    .replace(TAG_ICON_RE, '')
    // Function replacers throughout: the CSS, JS and JSON contain `$` sequences that a
    // replacement *string* would interpret.
    .replace(TAG_CSS, () => `<meta http-equiv="Content-Security-Policy" content="${csp}">\n<style>${css}</style>`)
    .replace(`${TAG_CORE}\n${TAG_PAGE}`, () =>
      [
        `<script id="poptruth-data" type="application/json">${jsonForScript(data)}</script>`,
        `<template id="methodology-template">${methodologyFragment(read('methodology.html'))}</template>`,
        ...scripts.map((s) => `<script>${s}</script>`),
      ].join('\n'),
    )
    .replace(TITLE_RE, () => `<title>${escapeHtml(projection.title ? `${projection.title} — PopTruth log` : 'PopTruth log')}</title>`);

  if (page.includes(TAG_CORE) || page.includes(TAG_PAGE)) {
    throw new Error('index.html script tags are not adjacent as export.ts expects (log-core.js then log.js)');
  }
  return { html: page, json: data, cut };
}
