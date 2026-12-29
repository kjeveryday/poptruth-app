// ── Tests: the grading sheet as one file ──────────────────────────────────────
//
// The page is checked by hand in a real browser (headless Chrome: render, keys,
// autosave across a reload, export and import). What can be pinned without one is
// pinned here: the file is self-contained, the CSP admits exactly the inlined code,
// and the record's text cannot break out of the data block.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SHEET_ASSETS_DIR, buildGradeSheet } from './sheet.ts';
import { SCRIPT_CLAIM, SESSION, buildSheetScenario } from './test-events.ts';

const { events } = buildSheetScenario();
const { html, data } = buildGradeSheet(SESSION, events);

const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => ({ tag: m[0].slice(0, m[0].indexOf('>') + 1), body: m[1]! }));
const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1]?.replace(/&#39;|&apos;/g, "'") ?? '';
const sha = (s: string): string => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

describe('renderSheet', () => {
  test('one file: no external scripts, styles, images or fonts', () => {
    assert.ok(!/<script[^>]+src=/i.test(html));
    assert.ok(!/<link\b/i.test(html));
    assert.ok(!/<img\b/i.test(html));
    assert.ok(!/@import|url\(/i.test(html.slice(html.indexOf('<style>'), html.indexOf('</style>'))));
  });

  test('the data block parses back to the data, even with markup in a claim', () => {
    assert.ok(!html.includes(SCRIPT_CLAIM), 'the raw claim text never appears unescaped');
    const block = scripts.find((s) => s.tag.includes('id="sheet-data"'));
    assert.ok(block);
    assert.deepEqual(JSON.parse(block.body), JSON.parse(JSON.stringify(data)));
  });

  test('the CSP allows no network and exactly the inlined scripts and style', () => {
    assert.match(csp, /default-src 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|https?:/);
    const code = scripts.filter((s) => !s.tag.includes('application/json'));
    assert.equal(code.length, 2);
    for (const s of code) assert.ok(csp.includes(sha(s.body)), 'script hash in CSP');
    const style = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));
    assert.ok(csp.includes(sha(style)), 'style hash in CSP');
  });

  test('inlines the browser files as they are on disk', () => {
    for (const name of ['sheet-core.js', 'sheet.js']) {
      assert.ok(scripts.some((s) => s.body === readFileSync(join(SHEET_ASSETS_DIR, name), 'utf8')), name);
    }
  });

  test('the page script never writes HTML from data', () => {
    const page = readFileSync(join(SHEET_ASSETS_DIR, 'sheet.js'), 'utf8');
    assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    assert.doesNotMatch(page, /\.style\./, 'no inline styles: the CSP would block them');
  });

  test('the title names the session', () => {
    assert.match(html, /<title>Riverbend mayoral debate — grading sheet<\/title>/);
  });
});
