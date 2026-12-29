// ── The overlay page and the composer agree ────────────────────────────────────
//
// public/overlay/overlay.js is a plain script with no imports, so its copies of the
// capacity rule cannot be checked by the type system. These tests read the page's source
// and fail if a constant drifts from types.ts, and guard the standing rules for the page:
// no network but its own server, no pointer handlers, nothing the model wrote on the face.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CARD_BASE_LIFETIME_S,
  CARD_MAX_LIFETIME_S,
  CARD_READING_WORDS_PER_S,
  CARD_UNPIN_LINGER_S,
  MAX_PINS,
  POPUP_CAPACITY,
  REGION_CAPACITY,
  bandWorstCase,
  unpinnedLimit,
} from './types.ts';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../public/overlay');
const js = readFileSync(join(DIR, 'overlay.js'), 'utf8');
const css = readFileSync(join(DIR, 'overlay.css'), 'utf8');
const html = readFileSync(join(DIR, 'index.html'), 'utf8');
const demo = readFileSync(join(DIR, 'demo.js'), 'utf8');

const num = (name: string): number => {
  const m = new RegExp(`const ${name} = ([0-9.]+);`).exec(js);
  assert.ok(m, `overlay.js declares ${name}`);
  return Number(m[1]);
};

describe('capacity: composer and page agree', () => {
  test('the constants the page ports are the ones in types.ts', () => {
    assert.equal(num('CARD_BASE_LIFETIME_S'), CARD_BASE_LIFETIME_S);
    assert.equal(num('CARD_READING_WORDS_PER_S'), CARD_READING_WORDS_PER_S);
    assert.equal(num('CARD_MAX_LIFETIME_S'), CARD_MAX_LIFETIME_S);
    assert.equal(num('CARD_UNPIN_LINGER_S'), CARD_UNPIN_LINGER_S);
    assert.equal(num('POPUP_CAPACITY'), POPUP_CAPACITY);
    assert.equal(num('PAGE_SLOTS'), POPUP_CAPACITY, 'the band has exactly as many slots as the cap');
    const m = /const REGION_CAPACITY = \{ verdict: (\d+), rhetoric: (\d+), context: (\d+) \};/.exec(js);
    assert.ok(m);
    assert.deepEqual({ verdict: Number(m[1]), rhetoric: Number(m[2]), context: Number(m[3]) }, REGION_CAPACITY);
  });

  test('the page has a slot in the markup for every card the composer may keep, pin included', () => {
    const slots = (html.match(/class="slot"/g) ?? []).length;
    assert.equal(slots, POPUP_CAPACITY);
    assert.equal(bandWorstCase(), POPUP_CAPACITY, 'a pin plus the unpinned limit never exceeds the band');
    assert.ok(MAX_PINS >= 1);
  });

  test('the page evicts by the same rule: a pin takes a slot but never the last one', () => {
    assert.match(js, /function unpinnedLimit\(capacity, hasPin\) \{ return hasPin \? Math\.max\(1, capacity - 1\) : capacity; \}/);
    assert.equal(unpinnedLimit(2, true), 1);
    assert.equal(unpinnedLimit(2, false), 2);
  });

  test('the band height in the page is the band height in the stylesheet', () => {
    const cssH = /--band-h: (\d+)px/.exec(css);
    assert.ok(cssH);
    assert.equal(num('BAND_H'), Number(cssH[1]));
  });
});

describe('layout rules in the stylesheet (owner, 2026-10-13)', () => {
  const tok = (name: string): number => {
    const m = new RegExp(`--${name}: (\\d+)px`).exec(css);
    assert.ok(m, `--${name}`);
    return Number(m[1]);
  };

  test('the whole band is below the frame midline and inside the title-safe area', () => {
    const top = 1080 - tok('band-bottom') - tok('band-h');
    assert.ok(top >= 540, `band top ${top} is not above y 540`);
    assert.ok(1080 - tok('band-bottom') <= 970);
    const right = tok('band-x') + tok('band-w');
    assert.ok(right <= 1824, `band right ${right}`);
    assert.equal(tok('slot-w') * 2 + tok('slot-gap'), tok('band-w'), 'two slots fill the band exactly');
  });

  test('the band clears the 480x270 webcam at (96, 690)', () => {
    assert.ok(tok('band-x') > 96 + 480);
  });

  test('the ticker sits below the band and inside the safe area', () => {
    const tickerBottomY = 1080 - tok('ticker-bottom');
    assert.ok(tickerBottomY <= 970);
    assert.ok(tickerBottomY - 59 >= 1080 - tok('band-bottom') + 22, 'the nub (22px) clears the ticker');
  });

  test('nothing in the stylesheet points a tail at a person or colours a speaker', () => {
    assert.ok(!/data-spk/.test(css));
    assert.ok(!/data-spk/.test(js));
    assert.ok(!/face zone|podium/i.test(css.replace(/\/\*[\s\S]*?\*\//g, '')));
  });

  test('chromium 103: none of the features OBS cannot do', () => {
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/:has\(|color-mix\(|@container|@property|@layer/.test(bare));
  });
});

describe('standing rules for the page', () => {
  test('makes no request except to its own server: no absolute URL anywhere in the page files', () => {
    for (const [name, text] of [['index.html', html], ['overlay.css', css], ['overlay.js', js]] as const) {
      const stripped = text.replace(/xmlns="[^"]*"/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.ok(!/(?:src|href)="https?:\/\//.test(stripped), `${name} has an absolute src/href`);
      assert.ok(!/url\(\s*['"]?https?:/.test(stripped), `${name} has a CSS fetch`);
      assert.ok(!/@import/.test(stripped), `${name} imports`);
      assert.ok(!/\bfetch\(|XMLHttpRequest|EventSource|sendBeacon/.test(stripped), `${name} makes a request of its own`);
    }
  });

  test('no pointer, keyboard or scroll handler on anything the audience sees', () => {
    assert.ok(!/addEventListener\(\s*['"](click|keydown|keyup|wheel|mousedown|mouseup|pointer\w*|touch\w*|scroll)['"]/.test(js));
    assert.ok(!/\son(click|key\w+|mouse\w+|wheel)=/.test(html));
  });

  test('the face never reads the model-written fields', () => {
    assert.ok(!/payload\.explanation|\.explanation\b/.test(js.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'overlay.js does not read an explanation');
    assert.ok(!/\.summary\b|\.detail\b|confidence_label|lens_votes/.test(js.replace(/\/\/.*$/gm, '')), 'no summary, detail, confidence or lens votes on the face');
    // The demo plants a marker sentence in each model field so the visual sweep can prove it never shows.
    assert.ok(/MODEL EXPLANATION/.test(demo) && /MODEL SUMMARY/.test(demo) && /MODEL DETAIL/.test(demo));
  });

  test('the page applies a per-card relabel by slot, and marks the slots it renders', () => {
    assert.ok(/case 'relabel_card':\s*applyRelabelCard\(msg\)/.test(js), 'relabel_card is handled');
    assert.ok(/whoHtml\(p\.speaker_roster_id, 'speaker', unnamedSlot\(card, 'speaker'\)\)/.test(js), 'a verdict card marks its speaker');
    assert.ok(/'target'/.test(js) && /quote\(p\.quoted_span, p\.speaker_roster_id, 'speaker'\)/.test(js), 'a rhetoric card marks both people');
    assert.ok(/whoHtml\(p\.subject_roster_id, 'subject', unnamedSubject\)/.test(js), 'a history bubble marks its subject');
    assert.ok(/case 'relabel':/.test(js), 'the roster-keyed relabel still works for an older sender');
  });

  test('a person with no confirmed name shows the unnamed chip: a glyph, never a guessed name or a word', () => {
    assert.ok(/Array\.isArray\(card\.unnamed\)/.test(js), 'the page reads the card\'s `unnamed` slots');
    assert.ok(/class="av unnamed"[^;]*ic\('person'\)[^;]*<b data-roster-id=""' \+ sl \+ '><\/b>/.test(js), 'the chip is the person glyph with an empty name');
    assert.ok(/const off = !!msg\.unnamed \|\| !msg\.roster_id;/.test(js), 'relabel_card can take a name off as well as put one on');
    assert.ok(/chip\.classList\.toggle\('unnamed', !msg\.speaker_label\)/.test(js), 'a ticker line with no name shows the unnamed chip');
    assert.ok(/\.av\.unnamed\s*\{/.test(css) && /\.tk-spk\.unnamed\s*\{/.test(css));
  });

  test('UNVERIFIABLE has no way onto the page', () => {
    assert.ok(/p\.verdict === 'UNVERIFIABLE'/.test(js), 'a verdict card with it is refused');
    assert.ok(!/VWORDS = [^;]*UNVERIFIABLE/.test(js));
  });

  test('one entrance for every verdict', () => {
    assert.ok(!/enter-(green|teal|red|yellow|split)/.test(js + css));
    assert.ok(!/@keyframes enter(True|False|Subtrue|Misleading|Split)/.test(css));
  });

  test('the demo is fictional: no real politician or news brand', () => {
    for (const bad of ['Donald Trump', 'Joe Biden', 'Kamala Harris', 'Barack Obama', 'New York Times', 'Washington Post', 'Fox News', 'CNN', 'Associated Press', 'Reuters']) {
      assert.ok(!demo.includes(bad), bad);
    }
    assert.ok(demo.includes('Rhea Calloway') && demo.includes('Mateo Brandt'));
  });
});
