// ── Brand art ────────────────────────────────────────────────────────────────
//
// Draws every file in this folder except the two screenshots. Needs Google Chrome for the
// PNGs; the SVGs need nothing. The wordmark is Arial Rounded Bold turned into outlines
// (wordmark.json), so it looks the same on a machine without that font.
//
//   node brand/build.mjs            everything
//   node brand/build.mjs svg        only the SVGs

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const W = JSON.parse(readFileSync(join(HERE, 'wordmark.json'), 'utf8'));

const INK = '#1c1233', PAPER = '#fff8e6', YELLOW = '#ffd43b', VIOLET = '#5b3df5';
const NS = 'xmlns="http://www.w3.org/2000/svg"';

// ── Logo and icon ────────────────────────────────────────────────────────────

const BURST = '54,10 61.2,21 73,15.1 73.8,28.2 86.9,29 81,40.8 92,48 81,55.2 86.9,67 73.8,67.8 73,80.9 61.2,75 54,86 46.8,75 35,80.9 34.2,67.8 21.1,67 27,55.2 16,48 27,40.8 21.1,29 34.2,28.2 35,15.1 46.8,21';
const mark = (ink = INK) =>
  `<polygon points="${BURST}" fill="${YELLOW}" stroke="${ink}" stroke-width="5" stroke-linejoin="round"/>` +
  `<path d="M38 49l11 11 21-24" fill="none" stroke="${INK}" stroke-width="8.5" stroke-linecap="round" stroke-linejoin="round"/>`;
const sx = 208 / (W.Pop.w + W.Truth.w); // the on-air logo sets the word to 208 wide
const word = (pop, truth) =>
  `<g transform="translate(104 63) scale(${sx.toFixed(4)} 1)"><path fill="${pop}" d="${W.Pop.d}"/>` +
  `<path fill="${truth}" transform="translate(${W.Pop.w.toFixed(2)} 0)" d="${W.Truth.d}"/></g>`;
const logo = ({ fill, line, pop, truth }) =>
  `<svg ${NS} viewBox="0 0 330 96" role="img" aria-label="PopTruth"><rect x="3" y="3" width="324" height="90" rx="30" fill="${fill}" stroke="${line}" stroke-width="5"/>${mark()}${word(pop, truth)}</svg>\n`;

const LOGO = logo({ fill: PAPER, line: INK, pop: INK, truth: VIOLET });
const LOGO_DARK = logo({ fill: '#241a3d', line: '#f6f0ff', pop: '#f6f0ff', truth: '#b7a6ff' });
const iconBody = `<g transform="translate(256 256) scale(5.35) translate(-54 -48)">${mark()}</g>`;
const ICON = `<svg ${NS} viewBox="0 0 512 512" role="img" aria-label="PopTruth"><rect width="512" height="512" rx="112" fill="${VIOLET}"/>${iconBody}</svg>\n`;
const ICON_SQUARE = `<svg ${NS} viewBox="0 0 512 512"><rect width="512" height="512" fill="${VIOLET}"/>${iconBody}</svg>`;

// ── Stage ────────────────────────────────────────────────────────────────────
//
// Two faceless speakers, high enough in the frame that the pop-up band covers their lecterns
// and not them. No flags, no red against blue: nothing here should suggest a party.

function speaker(x, { suit, shade, skin, hair, bun }) {
  return `<g transform="translate(${x} 0)" stroke="${INK}" stroke-width="7" stroke-linejoin="round" stroke-linecap="round">
  <path d="M-128 640C-128 505-92 452-40 440H40C92 452 128 505 128 640Z" fill="${suit}"/>
  <path d="M-34 440L0 520 34 440 18 424H-18Z" fill="${PAPER}"/>
  <path d="M-40 440L-66 470 0 566 66 470 40 440 0 520Z" fill="${shade}"/>
  <path d="M-24 392V428C-24 446 24 446 24 428V392Z" fill="${skin}"/>
  ${bun ? `<circle cx="0" cy="238" r="34" fill="${hair}"/><path d="M-76 372C-96 250-54 238 0 238S96 250 76 372Z" fill="${hair}"/>` : ''}
  <ellipse cx="0" cy="336" rx="62" ry="74" fill="${skin}"/>
  ${bun ? `<path d="M-64 330C-62 272-30 254 8 262 44 262 62 290 64 330 40 318 14 306-4 284-20 312-44 324-64 330Z" fill="${hair}"/>` : `<path d="M-65 326C-76 262-40 240 4 244 54 240 74 270 65 326 58 306 50 294 40 288 10 298-24 296-42 288-54 296-60 310-65 326Z" fill="${hair}"/>`}
</g>`;
}
function lectern(x) {
  return `<g transform="translate(${x} 0)" stroke="${INK}" stroke-width="7" stroke-linejoin="round" stroke-linecap="round">
  <path d="M-104 604C-106 566-98 544-84 528" fill="none" stroke-width="8"/><rect x="-92" y="492" width="26" height="42" rx="13" fill="#c9b8ff" transform="rotate(32 -79 513)"/>
  <path d="M-150 604H150L128 660H-128Z" fill="#c9b8ff"/>
  <path d="M-116 660H116L100 930H-100Z" fill="#8f79e8"/>
  <path d="M-92 684H92L82 906H-82Z" fill="#7a62dc" stroke="none"/>
  <path d="M-128 930H128V958H-128Z" fill="#c9b8ff"/>
</g>`;
}
function audience() {
  // Deterministic, so a rebuild changes nothing.
  let out = '';
  for (const [row, fill, base, n, r] of [[0, '#33245f', 968, 19, 40], [1, '#241748', 1034, 16, 50]]) {
    for (let i = 0; i < n; i++) {
      const x = (i + (row ? 0.5 : 0.1)) * (1920 / (n - 0.6)) + ((i * 37) % 23) - 11;
      const y = base + ((i * 53) % 21) - 10;
      out += `<g fill="${fill}"><circle cx="${x.toFixed(0)}" cy="${y}" r="${r}"/><path d="M${(x - r * 1.75).toFixed(0)} 1080C${(x - r * 1.75).toFixed(0)} ${y + r * 0.9} ${(x - r).toFixed(0)} ${y + r * 0.8} ${x.toFixed(0)} ${y + r * 0.8}S${(x + r * 1.75).toFixed(0)} ${y + r * 0.9} ${(x + r * 1.75).toFixed(0)} 1080Z"/></g>`;
    }
  }
  return out;
}
const A = 640, B = 1200;
const stageWith = (people) => `<defs>
  <pattern id="d" width="30" height="30" patternUnits="userSpaceOnUse"><circle cx="15" cy="15" r="3.4" fill="#fff" opacity=".08"/></pattern>
  <linearGradient id="l" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff3c4" stop-opacity=".5"/><stop offset="1" stop-color="#fff3c4" stop-opacity="0"/></linearGradient>
</defs>
<rect width="1920" height="1080" fill="#3d2a86"/><rect width="1920" height="860" fill="url(#d)"/>
<g fill="#4d38a3">${[0, 1, 2, 3, 4, 5, 6].map((i) => `<rect x="${i * 290 - 60}" y="0" width="210" height="800"/>`).join('')}</g>
<path d="M300 120H1540V700H300Z" fill="#6a50d3" stroke="${INK}" stroke-width="8"/>
<path d="M300 120H1540V700H300Z" fill="url(#d)"/>
<g transform="translate(920 372) scale(4.4) translate(-54 -48)" opacity=".5"><polygon points="${BURST}" fill="#8b74ea"/></g>
<path d="M${A - 40} 0H${A + 40}L${A + 260} 820H${A - 260}Z" fill="url(#l)"/><path d="M${B - 40} 0H${B + 40}L${B + 260} 820H${B - 260}Z" fill="url(#l)"/>
<path d="M0 800H1920V1080H0Z" fill="#2a1b5c"/><path d="M0 800H1920V818H0Z" fill="${INK}"/>
<ellipse cx="${A}" cy="940" rx="250" ry="46" fill="#4a35a0"/><ellipse cx="${B}" cy="940" rx="250" ry="46" fill="#4a35a0"/>
${people ? speaker(A, { suit: '#1f8a83', shade: '#176b66', skin: '#e3ad7f', hair: '#4b2a1a', bun: true }) + speaker(B, { suit: '#e08a2c', shade: '#b86a17', skin: '#a56a43', hair: '#1d1526', bun: false }) : ''}
${lectern(A)}${lectern(B)}
${audience()}`;
const stageBody = stageWith(true);
const STAGE = `<svg ${NS} viewBox="0 0 1920 1080" role="img" aria-label="An illustrated debate stage with two speakers at lecterns">${stageBody}</svg>\n`;

// ── PNG pages ────────────────────────────────────────────────────────────────

const G = {
  true: `<circle cx="24" cy="24" r="22.5" fill="currentColor"/><path d="M13.5 25.5l8 8L35 15.5" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke="var(--g)" stroke-width="5.6"/>`,
  subtrue: `<circle cx="24" cy="24" r="19.8" fill="none" stroke="currentColor" stroke-width="5"/><path d="M14.500 25.500l7 7L34 17" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor" stroke-width="5.2"/>`,
  mislead: `<path d="M24 6L43 40H5Z" fill="currentColor" stroke="currentColor" stroke-width="6" stroke-linejoin="round"/><path d="M24 18v11" fill="none" stroke-linecap="round" stroke="var(--g)" stroke-width="4.6"/><circle cx="24" cy="35" r="2.8" fill="var(--g)"/>`,
  false: `<path d="M16 2.500h16L45.500 16v16L32 45.500H16L2.500 32V16z" fill="currentColor"/><path d="M17 17l14 14M31 17L17 31" fill="none" stroke-linecap="round" stroke="var(--g)" stroke-width="5.2"/>`,
};
const STICK = [['true', '#0a7f50', '#fff', 'TRUE'], ['subtrue', '#5f7d0a', '#fff', 'SUBSTANTIALLY TRUE'], ['mislead', '#f2a900', INK, 'MISLEADING'], ['false', '#be1e68', '#fff', 'FALSE']];
const stickers = (keys) => STICK.filter(([k]) => keys.includes(k)).map(([k, bg, fg, w], i) =>
  `<span class="st" style="background:${bg};color:${fg};--g:${bg};transform:rotate(${i % 2 ? 2 : -3}deg)"><svg viewBox="0 0 48 48">${G[k]}</svg>${w}</span>`).join('');
const CSS = `*{box-sizing:border-box}html,body{margin:0;height:100%;overflow:hidden}body{position:relative;font-family:"Arial Rounded MT Bold","Avenir Next",system-ui,sans-serif;color:${INK}}
.st{display:inline-flex;align-items:center;gap:.4em;padding:.36em .8em .36em .5em;border:4px solid ${INK};border-radius:.6em;font-weight:900;white-space:nowrap;filter:drop-shadow(5px 5px 0 ${INK})}.st svg{width:1.35em;height:1.35em}
.bg{position:absolute;inset:0}.bg svg{width:100%;height:100%;display:block}`;
const page = (body, css = '') => `<!doctype html><meta charset="utf-8"><style>${CSS}${css}</style><body>${body}`;
const dots = `background:${YELLOW};background-image:radial-gradient(rgba(28,18,51,.13) 3px,transparent 3.6px);background-size:26px 26px`;

const PNG = {
  'icon-32.png': [32, 32, page(`<div class="bg">${ICON}</div>`)],
  'icon-180.png': [180, 180, page(`<div class="bg">${ICON_SQUARE}</div>`)],
  'icon-512.png': [512, 512, page(`<div class="bg">${ICON}</div>`)],
  'twitch-avatar.png': [256, 256, page(`<div class="bg">${ICON_SQUARE}</div>`)],
  'social.png': [1280, 640, page(
    `<div class="l">${LOGO}<p>Fact-checks that pop up<br>while the debate is on.</p><div class="s">${stickers(['true', 'mislead', 'false'])}</div></div><div class="r"><div class="bg"><svg viewBox="450 128 940 948" preserveAspectRatio="xMidYMid slice">${stageBody}</svg></div></div>`,
    `body{width:1280px;height:640px;${dots}}.l{position:absolute;left:64px;top:74px;width:640px}.l>svg{width:520px;display:block;filter:drop-shadow(8px 8px 0 ${INK})}p{font-size:42px;line-height:1.18;font-weight:900;margin:48px 0 44px}.s{display:flex;gap:18px;font-size:25px}.r{position:absolute;right:56px;top:70px;width:480px;height:500px;border:6px solid ${INK};border-radius:36px;overflow:hidden;filter:drop-shadow(9px 9px 0 ${INK})}`)],
  'twitch-offline.png': [1920, 1080, page(
    `<div class="bg"><svg viewBox="0 0 1920 1080">${stageWith(false)}</svg></div><div class="c">${LOGO}<div class="s">${stickers(['true', 'subtrue', 'mislead', 'false'])}</div></div>`,
    `body{width:1920px;height:1080px}.bg{filter:brightness(.8)}.c{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;padding-top:72px;gap:44px}.c>svg{width:900px;filter:drop-shadow(14px 14px 0 ${INK})}.s{display:flex;gap:34px;font-size:40px}`)],
};

// ── Write ────────────────────────────────────────────────────────────────────

for (const [name, svg] of Object.entries({ 'logo.svg': LOGO, 'logo-dark.svg': LOGO_DARK, 'icon.svg': ICON, 'stage.svg': STAGE })) {
  writeFileSync(join(HERE, name), svg);
}
if (process.argv[2] !== 'svg') {
  const tmp = mkdtempSync(join(tmpdir(), 'brand-'));
  try {
    for (const [i, [name, [w, h, html]]] of Object.entries(PNG).entries()) {
      const out = join(HERE, name);
      rmSync(out, { force: true });
      const src = join(tmp, `${i}.html`);
      writeFileSync(src, html);
      // Chrome will not open a window under 500 px wide, so small art is drawn large and scaled down.
      const big = Math.max(1, 512 / w);
      const win = [Math.round(w * big), Math.round(h * big)];
      await promisify(execFile)(CHROME, ['--headless=new', `--user-data-dir=${join(tmp, `p${i}`)}`, '--no-first-run', '--hide-scrollbars',
        '--force-color-profile=srgb', '--default-background-color=00000000', `--window-size=${win.join(',')}`, `--screenshot=${out}`, `file://${src}`], { timeout: 60_000 }).catch((err) => {
        // Chrome sometimes writes the picture and then crashes on its way out.
        if (!existsSync(out)) throw err;
      });
      if (big > 1) await promisify(execFile)('sips', ['-z', String(h), String(w), out]);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
