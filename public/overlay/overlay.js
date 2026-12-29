// ── PopTruth broadcast overlay ───────────────────────────────────────────────
//
// Full-frame OBS Browser Source page. It renders what arrives over the WebSocket and it
// animates. It makes NO decisions of its own: everything that reaches it has already passed
// the policy engine (server/src/producer). The only filtering this file does is the band's
// capacity, mirroring the composer (server/src/overlay/types.ts POPUP_CAPACITY / unpinnedLimit
// and the `limits` message), plus the safety net that two slots physically hold two cards.
//
// Wire protocol: server/src/overlay/types.ts (source of truth). Constants below are ported
// from that file, not imported, because this is a plain-script page with no build step.
//
// The face of a card carries only what is SHOWN (the owner's rule): the speaker, a short claim
// label, the verdict sticker, a source's own words with its mark, numbers, times, glyphs. No
// model-written sentence is ever put on the face: `payload.explanation`, rhetoric summaries and
// context detail are never read for display.
//
// §8 constraints: no pointer, no keyboard, no scroll. Nothing here attaches a click, keydown or
// wheel listener to anything the audience sees.

'use strict';

// ── Constants ported from server/src/overlay/types.ts ───────────────────────
const CARD_BASE_LIFETIME_S = 8;
const CARD_READING_WORDS_PER_S = 3.5;
const CARD_MAX_LIFETIME_S = 22;
const CARD_UNPIN_LINGER_S = 4;
const POPUP_CAPACITY = 2;                                   // the band: two slots, all kinds together
const REGION_CAPACITY = { verdict: 2, rhetoric: 1, context: 1 };
const PAGE_SLOTS = 2;                                       // what the band can physically hold
const BAND_H = 330;                                         // px; --band-h in overlay.css
const RETRACT_HOLD_MS = 900;
const RETRACT_HOLD_RM_MS = 1400;

function cardLifetimeS(text) {
  const words = String(text).trim().split(/\s+/).filter(Boolean).length || 1;
  return Math.min(CARD_MAX_LIFETIME_S, CARD_BASE_LIFETIME_S + words / CARD_READING_WORDS_PER_S);
}

/** The composer's rule (types.ts unpinnedLimit): a pin takes a slot but never the last one. */
function unpinnedLimit(capacity, hasPin) { return hasPin ? Math.max(1, capacity - 1) : capacity; }

// ── Utilities ───────────────────────────────────────────────────────────────
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Every displayed time is media_ts, never emitted_at: "21:04", or "1:02:03" past the hour. */
function formatMediaTs(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return (h > 0 ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0');
}

function initials(label) {
  const parts = String(label || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** Two capitals for a publisher with no mark: the first two capital letters, else the first two. */
function monogram(name) {
  const caps = String(name || '').match(/[A-Z]/g);
  if (caps && caps.length >= 2) return caps.slice(0, 2).join('');
  return String(name || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
}

const VSLUG = { TRUE: 'true', 'SUBSTANTIALLY TRUE': 'subtrue', MISLEADING: 'mislead', FALSE: 'false' };
const VWORDS = { TRUE: ['TRUE'], 'SUBSTANTIALLY TRUE': ['SUBSTANTIALLY', 'TRUE'], MISLEADING: ['MISLEADING'], FALSE: ['FALSE'] };

/** A glyph from the sprite (index.html), referenced. */
function ic(id, cls) { return '<svg class="ic ' + (cls || '') + '" aria-hidden="true"><use href="#pt-' + id + '"/></svg>'; }

/** A glyph from the sprite, copied inline. A <use> shadow tree cannot be animated from outside,
 *  and the verdict sticker's check, cross and "!" draw themselves. */
function inlineIc(id, cls) {
  const sym = document.getElementById('pt-' + id);
  if (!sym) return ic(id, cls);
  return '<svg class="ic ' + (cls || '') + '" viewBox="' + sym.getAttribute('viewBox') + '" aria-hidden="true">' + sym.innerHTML + '</svg>';
}

function verdictIconId(slug) { return 'verdict-' + slug; }

// ── Publisher marks ─────────────────────────────────────────────────────────
// The site's own favicon, cached and served by this page's own server at /marks/<host>. A
// monogram shows until the image loads and stays if it never does. Nothing waits on it.
const MARK_OVERRIDES = {}; // demo only: host -> data: URI (the demo has no server)

function markBase() {
  const ws = new URLSearchParams(location.search).get('ws');
  if (ws) {
    try { return new URL(ws).origin.replace(/^ws/, 'http') + '/marks/'; } catch { /* fall through */ }
  }
  return '/marks/';
}
const MARK_BASE = markBase();

function pmark(host, publisher, cls) {
  const src = host ? (MARK_OVERRIDES[host] || MARK_BASE + encodeURIComponent(host)) : '';
  return '<span class="pmark ' + (cls || '') + '"><span class="mono">' + escapeHtml(monogram(publisher)) + '</span>' +
    (src ? '<img alt="" src="' + escapeHtml(src) + '">' : '') + '</span>';
}

/** Attach load/error handlers to the images in `root`. Called once the markup is in the DOM. */
function wireMarks(root) {
  root.querySelectorAll('.pmark img').forEach((img) => {
    const box = img.parentNode;
    const ok = () => { if (img.naturalWidth > 0) box.classList.add('loaded'); else img.remove(); };
    if (img.complete) ok();
    else { img.addEventListener('load', ok); img.addEventListener('error', () => img.remove()); }
  });
}

// ── Speaker labels ──────────────────────────────────────────────────────────
// The wire carries roster ids, never display names. Labels arrive with `scoreboard` and `relabel`
// (§6 rule 5). A speaker with no name shows the generic label, never a raw diarization id.
const rosterLabels = new Map();
function labelForRoster(id) {
  if (!id) return 'Unknown';
  return rosterLabels.get(id) || 'Unknown';
}
// `slot` ('speaker' | 'target' | 'subject') marks which person on a card this is, so a
// `relabel_card` can address one person without caring what roster id they were rendered under.
//
// A person with no name — the voice is known only by speaking order, or bound to no one — shows
// the UNNAMED chip: a dashed ring around the person glyph, and no name. Never a guessed name,
// never a word. It is named in place (`relabel_card`) once the voice is confirmed.
function whoHtml(rosterId, slot, unnamed) {
  const sl = slot ? ' data-slot="' + slot + '"' : '';
  if (unnamed || (slot && !rosterId)) {
    return '<i class="av unnamed" data-roster-id=""' + sl + '>' + ic('person') + '</i><b data-roster-id=""' + sl + '></b>';
  }
  const label = labelForRoster(rosterId);
  return '<i class="av" data-roster-id="' + escapeHtml(rosterId || '') + '"' + sl + ' data-ini>' + escapeHtml(initials(label)) + '</i>' +
    '<b data-roster-id="' + escapeHtml(rosterId || '') + '"' + sl + '>' + escapeHtml(label) + '</b>';
}

/** Whether the server sent this card's `slot` with no name (`card.unnamed`). */
function unnamedSlot(card, slot) { return Array.isArray(card.unnamed) && card.unnamed.indexOf(slot) >= 0; }

// ── DOM refs ────────────────────────────────────────────────────────────────
const frame = document.getElementById('frame');
const bugEl = document.getElementById('bug');
const scoreEl = document.getElementById('scoreboard');
const sbEl = document.getElementById('sb');
const bandEl = document.getElementById('band');
const slotEls = Array.from(bandEl.querySelectorAll('.slot'));
const researchEl = document.getElementById('research');
const researchWordEl = document.getElementById('researchWord');
const pollEl = document.getElementById('poll');
const tickerEl = document.getElementById('ticker');

const reducedMotion = () =>
  document.documentElement.classList.contains('rm') ||
  (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

// ── Card registry ───────────────────────────────────────────────────────────
// id -> { id, kind, region, el, slot, pinned, retracting, leaving, seq, timer }. Every timer is
// cleared whenever a card leaves by any path, so nothing double-fires and no timer outlives its
// element: memory stays flat over a 3-hour session (§8).
const cards = new Map();
let cardSeq = 0;
const killedRegions = new Set();
let scene = 'live';
let sessionId = null;
let pendingSessionEnd = null;

// The band's limits. Until a `limits` message arrives they are derived from the composer's rule.
let limitsMsg = null;
function regionOf(card) { return card.kind === 'correction' ? 'verdict' : card.kind; }

function activeRecs() { return [...cards.values()].filter((r) => !r.leaving); }
function hasPin() { return activeRecs().some((r) => r.pinned); }
function popupLimit() {
  if (limitsMsg && typeof limitsMsg.popup_limit === 'number') return limitsMsg.popup_limit;
  return unpinnedLimit(POPUP_CAPACITY, hasPin());
}
function regionLimit(region) {
  const own = activeRecs().some((r) => r.pinned && r.region === region);
  if (limitsMsg && limitsMsg.unpinned_limit && typeof limitsMsg.unpinned_limit[region] === 'number') {
    return limitsMsg.unpinned_limit[region];
  }
  return Math.min(unpinnedLimit(REGION_CAPACITY[region] || 1, own), popupLimit());
}

// ── Card markup ─────────────────────────────────────────────────────────────

function stampHtml(key, extra) {
  const split = key === 'SPLIT';
  const slug = split ? 'split' : VSLUG[key];
  const words = split ? ['SPLIT'] : VWORDS[key];
  return '<span class="stamp ' + (extra || '') + '" data-v="' + slug + '"><span class="stic">' + inlineIc(verdictIconId(slug)) +
    '</span><span class="w">' + words.map(escapeHtml).join('<br>') + '</span></span>';
}

function timeHtml(ts) { return '<span class="tm">' + ic('clock') + escapeHtml(formatMediaTs(ts)) + '</span>'; }
function srcChip(n) { return '<span class="src">' + ic('chat') + '<b>!sources ' + Number(n) + '</b></span>'; }

function fallbackLabel(claim) {
  const t = String(claim || '').replace(/\s+/g, ' ').trim();
  if (t.length <= 48) return t;
  const cut = t.slice(0, 47);
  const sp = cut.lastIndexOf(' ');
  return (sp > 0 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-]+$/, '') + '…';
}

/** The quote with its highlighted figure as a <mark>: a substring by offsets, never a search. */
function quoteHtml(quote, hl) {
  if (!hl || !(hl.end > hl.start) || hl.end > quote.length) return escapeHtml(quote);
  return escapeHtml(quote.slice(0, hl.start)) + '<mark>' + escapeHtml(quote.slice(hl.start, hl.end)) + '</mark>' + escapeHtml(quote.slice(hl.end));
}

function receiptOf(card) {
  if (card.receipt) return card.receipt;
  // A sender that predates the face fields: first quoted source, no highlight, no mark.
  const list = (card.payload && card.payload.sources) || card.sources || [];
  const s = list.find((x) => x && x.quote) || list[0];
  return s ? {
    publisher: s.publisher, date: s.published || null, quote: s.quote || null, highlight: null, host: null,
    ...(s.quote && s.quote_is_title ? { headline: true } : {}),
  } : null;
}

/**
 * The receipt slip. A headline (`r.headline`: the words are the article's title, not a passage of
 * it) is set as a headline: upright, no quote marks, and a fixed HEADLINE tag in the slip's header.
 */
function slipHtml(r) {
  if (!r) return '';
  const headline = !!(r.quote && r.headline);
  const head = '<div class="slip-h">' + pmark(r.host, r.publisher) + '<b>' + escapeHtml(r.publisher) + '</b>' +
    (headline ? '<span class="hl-tag">Headline</span>' : '') +
    (r.date ? '<time>' + escapeHtml(r.date) + '</time>' : '') + '</div>';
  if (!r.quote) return '<figure class="slip bare">' + head + '</figure>';
  if (headline) return '<figure class="slip headline">' + head + '<blockquote>' + quoteHtml(r.quote, r.highlight) + '</blockquote></figure>';
  return '<figure class="slip">' + head + '<blockquote><span class="qm">“</span>' + quoteHtml(r.quote, r.highlight) +
    '<span class="qm">”</span></blockquote></figure>';
}

function lensTiles(lens) {
  const vals = Object.values(lens || {}).slice(0, 3);
  return '<div class="tiles">' + vals.map((v) => {
    const slug = VSLUG[v];
    return slug ? '<span class="tile" data-v="' + slug + '">' + ic(verdictIconId(slug)) + '</span>'
      : '<span class="tile" data-v="split">' + ic('help') + '</span>';
  }).join('') + '</div>';
}

function priorHtml(card) {
  const pc = card.payload && card.payload.prior_check;
  if (!pc || !pc.publisher) return '';
  return '<div class="prior' + (pc.stale ? ' stale' : '') + '">' + pmark(card.prior_check_host || null, pc.publisher) +
    '<span class="pr">“' + escapeHtml(pc.rating) + '”</span>' + (pc.stale ? ic('stale', 'g-stale') : '') + '</div>';
}

const NUB = '<span class="nub"></span>';

function buildVerdict(card) {
  const p = card.payload;
  if (!p || p.verdict === 'UNVERIFIABLE' || !VSLUG[p.verdict]) return null; // never on the overlay
  const split = card.panel_outcome === 'split' || (p.panel && p.panel.outcome === 'split');
  const slug = split ? 'split' : VSLUG[p.verdict];
  const prov = !!card.marked;
  const label = card.claim_label || p.claim_label || fallbackLabel(p.claim);
  const r = receiptOf(card);
  const el = document.createElement('div');
  el.className = 'card k-verdict';
  el.dataset.v = slug;
  if (prov || split) el.dataset.prov = '1';
  el.dataset.id = card.id;
  const edge = split ? lensTiles(p.panel && p.panel.lens_verdicts)
    : prov ? '<div class="prov-tag">' + ic('meter-1') + '<b>PROVISIONAL</b></div>' : '';
  el.innerHTML =
    '<div class="bub"><div class="pin-slot"></div>' + NUB +
    '<div class="who">' + whoHtml(p.speaker_roster_id, 'speaker', unnamedSlot(card, 'speaker')) + '<span class="sp"></span>' + timeHtml(card.media_ts) + srcChip(card.short_id) + '</div>' +
    '<div class="claim">' + escapeHtml(label) + '</div>' + priorHtml(card) + slipHtml(r) + '</div>' +
    '<div class="stamps">' + stampHtml(split ? 'SPLIT' : p.verdict, prov && !split ? 'prov' : '') + '</div>' +
    (edge ? '<div class="edge">' + edge + '</div>' : '');
  return { el, text: label + ' ' + (r && r.quote ? r.quote : '') };
}

function buildCorrection(card) {
  if (!VSLUG[card.to_verdict]) return null;
  const slug = VSLUG[card.to_verdict];
  const label = card.claim_label || fallbackLabel(card.claim);
  const r = receiptOf(card);
  const el = document.createElement('div');
  el.className = 'card k-verdict';
  el.dataset.v = slug;
  el.dataset.correction = '1';
  el.dataset.id = card.id;
  const old = VSLUG[card.from_verdict] ? stampHtml(card.from_verdict, 'old') : '';
  const ref = '<span class="ref">' + ic('redo') + (card.original_short_id ? '#' + Number(card.original_short_id) : '') +
    '<span class="by">' + ic(card.corrected_by === 'producer' ? 'person' : 'gear') + '</span></span>';
  el.innerHTML =
    '<div class="bub"><div class="pin-slot"></div>' + NUB +
    '<div class="who">' + ref + '<span class="sp"></span>' + (card.original_short_id ? srcChip(card.original_short_id) : '') + '</div>' +
    '<div class="claim">' + escapeHtml(label) + '</div>' + slipHtml(r) + '</div>' +
    '<div class="stamps">' + old + '<span class="redo">' + ic('arrow') + '</span>' + stampHtml(card.to_verdict) + '</div>';
  return { el, text: label + ' ' + (r && r.quote ? r.quote : '') };
}

function buildRhetoric(card) {
  const p = card.payload;
  const el = document.createElement('div');
  el.className = 'card k-rhetoric';
  el.dataset.id = card.id;
  if (p.technique === 'gish_gallop') return buildRate(card);
  const quote = (span, rosterId, slot) =>
    '<blockquote class="rq"><div class="rl">' + whoHtml(rosterId, slot, unnamedSlot(card, slot)) + '<span class="sp"></span>' + timeHtml(span.media_ts) +
    '</div><q>' + escapeHtml(span.text) + '</q></blockquote>';
  // Who said which rides on the card: a name and avatar inside each quote. The earlier statement
  // comes first, the one being checked against it second; nothing depends on where anyone stands.
  el.innerHTML =
    '<div class="bub"><span class="tab">' + ic('eye') + '</span><div class="pin-slot"></div>' + NUB +
    '<div class="rpair">' + quote(p.referent_span, p.target_roster_id, 'target') + quote(p.quoted_span, p.speaker_roster_id, 'speaker') +
    '<span class="vs">' + ic('neq') + '</span></div></div>';
  return { el, text: p.quoted_span.text + ' ' + p.referent_span.text };
}

function buildRate(card) {
  const p = card.payload;
  const el = document.createElement('div');
  el.className = 'card k-rate';
  el.dataset.id = card.id;
  const claims = Math.round(p.claims_per_minute * p.window_s / 60);
  const unsupported = Math.round(p.unsupported_ratio * claims);
  const rows = [{ id: p.speaker_roster_id, claims, bad: unsupported }]
    .concat((p.others || []).map((o) => ({ id: o.speaker_roster_id, claims: o.claims, bad: o.unsupported })));
  // Everyone's row, in one fixed order: alphabetical by label, so nobody is listed first for being flagged.
  rows.sort((a, b) => labelForRoster(a.id).localeCompare(labelForRoster(b.id)));
  if (rows.length > 3) el.classList.add('many');
  const mmss = Math.floor(p.window_s / 60) + ':' + String(Math.round(p.window_s % 60)).padStart(2, '0');
  const row = (r) => '<div class="rrow">' + whoHtml(r.id) +
    '<span class="cnt c1">' + ic('claims') + '<b>' + r.claims + '</b></span>' +
    '<span class="cnt c2">' + ic('hatch') + '<b>' + r.bad + '</b></span>' +
    '<span class="sqs">' + Array.from({ length: Math.min(r.claims, 40) }, (_, i) => '<i class="' + (i < r.bad ? 'bad' : 'ok') + '"></i>').join('') + '</span></div>';
  el.innerHTML = '<div class="bub"><span class="tab">' + ic('rate') + '<span class="tm">' + ic('clock') + mmss + '</span></span>' +
    '<div class="pin-slot"></div>' + NUB + rows.map(row).join('') + '</div>';
  return { el, text: 'rate' };
}

function buildContext(card) {
  const p = card.payload;
  const f = card.face || {
    big: null, label: String(p.topic || p.headline || '').split(/\s+/).slice(0, 4).join(' '), icon: null,
    date: p.source && p.source.published ? String(p.source.published).slice(0, 4) : null, host: null,
  };
  const el = document.createElement('div');
  el.className = 'card k-bubble';
  el.dataset.id = card.id;
  const unnamedSubject = unnamedSlot(card, 'subject');
  const subject = p.kind === 'record_context' && (p.subject_roster_id || unnamedSubject)
    ? whoHtml(p.subject_roster_id, 'subject', unnamedSubject) : '';
  const big = f.big ? '<div class="fbig">' + escapeHtml(f.big) + '</div>' : '<div class="fbig text">' + escapeHtml(f.label) + '</div>';
  const label = f.big ? '<div class="flabel">' + (f.icon ? '<span class="ti">' + ic(f.icon) + '</span>' : '') + '<span>' + escapeHtml(f.label) + '</span></div>' : '';
  el.innerHTML =
    '<div class="bub"><div class="pin-slot"></div><div class="bhd"><span class="bi">' + ic('info') + '</span>' + subject + '</div>' +
    big + label +
    '<div class="fsrc">' + pmark(f.host, p.source && p.source.publisher) + '<b>' + escapeHtml((p.source && p.source.publisher) || '') + '</b>' +
    (f.date ? '<span>' + escapeHtml(f.date) + '</span>' : '') + '</div></div>' +
    '<span class="think"><i></i><i></i><i></i></span>';
  return { el, text: f.label + ' ' + (f.big || '') };
}

function build(card) {
  switch (card.kind) {
    case 'verdict': return buildVerdict(card);
    case 'rhetoric': return buildRhetoric(card);
    case 'context': return buildContext(card);
    case 'correction': return buildCorrection(card);
    default: return null; // unknown kind: ignored, like an unknown message type (§6 rule 6)
  }
}

function lifetimeS(card, text) {
  if (card.kind === 'rhetoric') return card.payload.technique === 'gish_gallop' ? 9 : 12;
  if (card.kind === 'context') return Math.min(10, Math.max(7.5, cardLifetimeS(text)));
  const s = cardLifetimeS(text);
  return card.kind === 'correction' ? Math.min(CARD_MAX_LIFETIME_S, s * 1.3) : Math.min(14, s);
}

// ── Fit: a card that would not fit the band tightens in two steps ───────────
function fitCard(el) {
  // The sticker leans, so keep a little head-room under the band's top edge.
  const room = BAND_H - 16;
  el.classList.remove('dense', 'dense2');
  if (el.offsetHeight <= room) return;
  el.classList.add('dense');
  if (el.offsetHeight <= room) return;
  el.classList.add('dense2');
}

// ── Slots and eviction ──────────────────────────────────────────────────────
function freeSlot() {
  const taken = new Set(activeRecs().filter((r) => r.slot !== null).map((r) => r.slot));
  for (let i = 0; i < slotEls.length; i++) if (!taken.has(i)) return i;
  return -1;
}

function oldestFirst(list) { return list.slice().sort((a, b) => a.seq - b.seq); }

/** Remove a card from the registry and animate it out of the band, lifted out of flow so its
 *  neighbour never moves. `how` names the exit class (out-<how>). */
function exitCard(rec, how) {
  if (!cards.has(rec.id)) return;
  clearTimeout(rec.timer);
  clearTimeout(rec.retractTimer);
  cards.delete(rec.id);
  rec.leaving = true;
  const el = rec.el;
  el.classList.remove('is-in', 'pinned');
  el.classList.add('is-leaving', 'out-' + how);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    el.remove();
    afterRemoval();
  };
  el.addEventListener('animationend', (e) => { if (e.target === el && /^out/.test(e.animationName)) finish(); });
  setTimeout(finish, how === 'kill' ? 220 : 800); // fallback if animations are off
}

function removeFast(rec) {
  try { rec.el.getAnimations().forEach((a) => a.cancel()); } catch { /* not supported */ }
  exitCard(rec, 'kill');
}

/** The band never holds more than the composer says: region ceilings, then the band's, then the
 *  two physical slots. Oldest unpinned goes first, in any region. */
function enforce() {
  for (const region of ['verdict', 'rhetoric', 'context']) {
    const list = oldestFirst(activeRecs().filter((r) => r.region === region && !r.pinned && !r.retracting));
    const limit = regionLimit(region);
    while (list.length > limit) exitCard(list.shift(), 'capacity');
  }
  const band = oldestFirst(activeRecs().filter((r) => !r.pinned && !r.retracting));
  while (band.length > popupLimit()) exitCard(band.shift(), 'capacity');
  // Safety net, not a rule: a sender with no `limits` and a pin could ask for a third card.
  for (;;) {
    const live = activeRecs();
    if (live.length <= PAGE_SLOTS) break;
    const victim = oldestFirst(live.filter((r) => r.retracting))[0] || oldestFirst(live.filter((r) => !r.pinned))[0] || oldestFirst(live)[0];
    exitCard(victim, victim.retracting ? 'retract' : 'capacity');
  }
}

function afterRemoval() { maybeShowSessionEnd(); }

// ── Add / expire / retract / pin ────────────────────────────────────────────
function addCard(card) {
  if (!card || typeof card.kind !== 'string') return;
  if (scene !== 'live') return; // a slate is up: the server sends none, and the page shows none
  const region = regionOf(card);
  if (killedRegions.has(region)) return;
  const existing = cards.get(card.id);
  if (existing) { // a reconnect replays what is still on screen: never a duplicate
    if (card.pinned) setPinned(existing, true);
    return;
  }
  const built = build(card);
  if (!built) return;
  const rec = {
    id: card.id, kind: card.kind, region, el: built.el, slot: null, pinned: false, retracting: false, leaving: false,
    seq: ++cardSeq, timer: null, retractTimer: null, life: lifetimeS(card, built.text),
  };
  cards.set(card.id, rec);
  enforce(); // frees the oldest slot first when the band is full

  let slot = freeSlot();
  if (slot === -1) { // only a card in its retraction hold is left in the way: let it go now
    const retracting = oldestFirst(activeRecs().filter((r) => r.retracting && r !== rec))[0];
    if (retracting) { exitCard(retracting, 'retract'); slot = freeSlot(); }
  }
  if (slot === -1) slot = 0;
  rec.slot = slot;
  built.el.dataset.col = String(slot);
  slotEls[slot].appendChild(built.el);
  wireMarks(built.el);
  fitCard(built.el);
  built.el.classList.add('is-in');
  if (card.pinned) setPinned(rec, true);
  else rec.timer = setTimeout(() => expireCard(rec), rec.life * 1000);
}

function expireCard(rec) {
  if (!cards.has(rec.id) || rec.pinned) return;
  exitCard(rec, 'expire');
}

function setPinned(rec, instant) {
  if (rec.pinned || rec.kind === 'correction') return;
  clearTimeout(rec.timer);
  rec.timer = null;
  rec.pinned = true;
  rec.el.classList.add('pinned');
  if (instant) rec.el.classList.add('pin-set');
  const slot = rec.el.querySelector('.pin-slot');
  if (slot && !slot.firstChild) slot.innerHTML = '<div class="pin-badge">' + ic('pin') + '</div>';
}

function pinCard(id) {
  const rec = cards.get(id);
  if (rec) setPinned(rec, false);
}

function unpinCard(id) {
  const rec = cards.get(id);
  if (!rec || !rec.pinned) return;
  rec.pinned = false;
  rec.el.classList.remove('pinned');
  rec.el.classList.add('unpin-flick');
  setTimeout(() => { const b = rec.el.querySelector('.pin-badge'); if (b) b.remove(); }, 190);
  rec.timer = setTimeout(() => expireCard(rec), CARD_UNPIN_LINGER_S * 1000);
}

function retractCard(id, reason) {
  const rec = cards.get(id);
  if (!rec) return; // already gone: a veto for something that expired is a no-op on screen (§7)
  if (reason !== 'vetoed') { removeFast(rec); return; }
  // A deliberate retraction: grey-out, strike, a RETRACTED stamp, a hold, then a slide toward the
  // card's own edge. Never a burst, so it cannot be read as expiry or as a verdict.
  clearTimeout(rec.timer);
  rec.pinned = false;
  rec.retracting = true;
  rec.el.classList.remove('is-in', 'pinned');
  rec.el.classList.add('retracting');
  rec.el.insertAdjacentHTML('beforeend', '<div class="retract-mark"><span class="rm-ic">' + ic('pull') + '</span><b>RETRACTED</b></div>');
  rec.retractTimer = setTimeout(() => exitCard(rec, 'retract'), reducedMotion() ? RETRACT_HOLD_RM_MS : RETRACT_HOLD_MS);
}

function clearRegion(region) {
  for (const rec of [...cards.values()]) if (rec.region === region) removeFast(rec);
}

function dropAllCards() {
  for (const rec of [...cards.values()]) {
    clearTimeout(rec.timer);
    clearTimeout(rec.retractTimer);
    cards.delete(rec.id);
    rec.leaving = true;
    rec.el.remove();
  }
}

// ── Session end ─────────────────────────────────────────────────────────────
// If the stream ends without an operator-chosen recap scene, the page lets the cards leave and
// then shows the recap itself. When the recap is already up this does nothing.
function maybeShowSessionEnd() {
  if (!pendingSessionEnd || cards.size > 0 || scene !== 'live') return;
  const end = pendingSessionEnd;
  pendingSessionEnd = null;
  applyScene({ type: 'scene', scene: 'recap', previous: 'live', recap: { title: null, tallies: lastTallies, audience_score: end.score || null } });
}

// ── Scoreboard ──────────────────────────────────────────────────────────────
let lastTallies = [];
let sbPrev = new Map(); // key -> { held, settled, marks, retractions }

function tallyKey(t) { return t.roster_id || ('off:' + t.label); }
function tallyNumbers(t) {
  if (typeof t.held_up === 'number') {
    const settled = t.held_up + (t.did_not_hold_up || 0);
    return { held: t.held_up, settled, provisional: t.provisional || 0 };
  }
  // A sender that predates the fair-scoreboard fields: the raw counts.
  const c = t.counts || {};
  return { held: (c.TRUE || 0) + (c['SUBSTANTIALLY TRUE'] || 0), settled: t.total || 0, provisional: 0 };
}
function marksOf(t) {
  if (Array.isArray(t.marks)) return t.marks;
  const out = [];
  for (const v of ['TRUE', 'SUBSTANTIALLY TRUE', 'MISLEADING', 'FALSE']) {
    for (let i = 0; i < ((t.counts || {})[v] || 0); i++) {
      out.push({ card_number: null, state: v === 'TRUE' || v === 'SUBSTANTIALLY TRUE' ? 'held' : 'miss', verdict: v, split: false });
    }
  }
  return out;
}
function pipHtml(m) {
  const slug = m.split ? 'split' : VSLUG[m.verdict] || 'split';
  const prov = m.state === 'provisional' && !m.split;
  return '<i class="pip' + (prov ? ' prov' : '') + '" data-v="' + slug + '"' + (m.card_number ? ' data-n="' + Number(m.card_number) + '"' : '') + '>' + ic(verdictIconId(slug)) + '</i>';
}
function pipSig(m) { return (m.card_number || '') + ':' + m.verdict + ':' + m.state + ':' + (m.split ? 's' : ''); }
function flash(el, cls) { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }

function deltaGlyph(kind) {
  switch (kind) {
    case 'held': return '+1' + ic('verdict-true');
    case 'split': return '+1' + ic('verdict-split');
    case 'miss': return '+1';
    case 'retract': return '−1';
    default: return ic('redo'); // corrected
  }
}

function applyScoreboard(tallies) {
  lastTallies = tallies;
  if (scene === 'recap') renderRecap(recapState);
  rosterLabelsFrom(tallies);
  if (frame.dataset.scoreKilled === 'true') return;
  scoreEl.dataset.empty = tallies.length === 0 ? 'true' : 'false';
  const next = new Map();
  sbEl.innerHTML = tallies.map((t) => {
    const key = tallyKey(t);
    const n = tallyNumbers(t);
    const marks = marksOf(t);
    next.set(key, { held: n.held, settled: n.settled, marks: marks.map(pipSig), retractions: t.retractions || 0, list: marks });
    const prv = n.provisional > 0 ? '<span class="prv">' + ic('verdict-split') + '<span class="pn">' + n.provisional + '</span></span>' : '';
    return '<div class="side" data-key="' + escapeHtml(key) + '"><div class="nm">' + whoHtml(t.roster_id) +
      '</div><div class="big"><span class="ck">' + ic('verdict-true') + '</span><span class="n">' + n.held + '</span><span class="of">/' + n.settled + '</span></div>' +
      '<div class="pips">' + marks.map(pipHtml).join('') + prv + '</div><em class="delta"></em></div>';
  }).join('');
  for (const t of tallies) { // the label may differ from the roster map in a tally for an off-roster voice
    if (!t.roster_id) { const b = sbEl.querySelector('.side[data-key="' + CSS.escape(tallyKey(t)) + '"] .nm b'); if (b) b.textContent = t.label; }
  }
  requestAnimationFrame(() => {
    for (const [key, cur] of next) {
      const was = sbPrev.get(key);
      if (!was) continue;
      const side = sbEl.querySelector('.side[data-key="' + CSS.escape(key) + '"]');
      if (!side) continue;
      const nEl = side.querySelector('.n');
      if (cur.held > was.held) flash(nEl, 'bump'); else if (cur.held < was.held) flash(nEl, 'drop');
      const pips = side.querySelectorAll('.pip');
      let kind = null;
      for (let i = 0; i < pips.length; i++) {
        if (i >= was.marks.length) { flash(pips[i], 'new'); const m = cur.list[i]; kind = m.split || m.state === 'provisional' ? 'split' : m.state === 'held' ? 'held' : 'miss'; }
        else if (cur.marks[i] !== was.marks[i]) { flash(pips[i], 'flip'); if (kind === null) kind = 'corrected'; }
      }
      if (kind === null && cur.marks.length < was.marks.length) kind = cur.retractions > was.retractions ? 'retract' : 'corrected';
      if (kind) {
        const d = side.querySelector('.delta');
        d.innerHTML = deltaGlyph(kind);
        d.dataset.kind = kind;
        flash(d, 'show');
      }
    }
  });
  sbPrev = next;
}

function rosterLabelsFrom(tallies) {
  for (const t of tallies) if (t.roster_id) rosterLabels.set(t.roster_id, t.label);
}

// ── Ticker ──────────────────────────────────────────────────────────────────
// One line under the band: the speaker's own words. It keeps the END of a long line, since that is
// what is being said now.
let tickerLine = null;
let tickerSpeaker = null;
let tickerAt = 0;
let tickerText = '';

function lastNameChip(label) {
  const t = String(label || '').trim();
  if (t.length <= 12) return t;
  const parts = t.split(/\s+/);
  return parts[parts.length - 1];
}

function fitTicker(txtEl, text) {
  txtEl.textContent = text;
  if (txtEl.scrollWidth <= txtEl.clientWidth) return;
  const words = text.split(/\s+/);
  while (words.length > 1) {
    words.shift();
    txtEl.textContent = '… ' + words.join(' ');
    if (txtEl.scrollWidth <= txtEl.clientWidth) return;
  }
}

function applyTicker(msg) {
  if (killedRegions.has('ticker')) return;
  const now = Date.now();
  const fresh = !tickerLine || msg.speaker_label !== tickerSpeaker || now - tickerAt > 4000;
  tickerAt = now;
  if (!tickerLine) {
    tickerEl.innerHTML = '<div class="tk-line"><span class="tk-spk"></span><span class="tk-txt"></span>' + ic('help', 'tk-q') + '</div>';
    tickerLine = tickerEl.firstChild;
  }
  tickerSpeaker = msg.speaker_label;
  tickerLine.classList.toggle('unclear', !!msg.suppressed);
  // No confirmed name: the unnamed chip, never a guess.
  const chip = tickerLine.querySelector('.tk-spk');
  chip.classList.toggle('unnamed', !msg.speaker_label);
  if (msg.speaker_label) chip.textContent = lastNameChip(msg.speaker_label); else chip.innerHTML = ic('person');
  tickerText = String(msg.text || '');
  fitTicker(tickerLine.querySelector('.tk-txt'), tickerText);
  if (fresh && !reducedMotion()) { tickerLine.classList.remove('fresh'); void tickerLine.offsetWidth; tickerLine.classList.add('fresh'); }
}

// ── Research feed ───────────────────────────────────────────────────────────
function applyResearch(msg) {
  if (killedRegions.has('research')) return;
  researchEl.dataset.active = msg.stage && msg.stage !== 'done' ? 'true' : 'false';
  researchEl.dataset.stage = msg.stage || '';
  researchWordEl.textContent = msg.stage || '';
}

// ── Poll strip ──────────────────────────────────────────────────────────────
let pollTimer = null;
let lastPollVotes = null;
const pollQ = document.getElementById('pollQ');
const pollNum = document.getElementById('pollNum');
const pollFill = document.getElementById('pollFill');
const pollBars = document.getElementById('pollBars');

function stopPollCountdown() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
function updatePollRing(n, total) {
  pollNum.textContent = String(n);
  pollFill.style.strokeDashoffset = String(251 * (1 - n / Math.max(total, 1)));
}
function startPollCountdown(seconds) {
  stopPollCountdown();
  let n = Math.max(0, Math.round(seconds));
  const total = n || 1;
  updatePollRing(n, total);
  pollTimer = setInterval(() => { n -= 1; if (n < 0) { stopPollCountdown(); return; } updatePollRing(n, total); }, 1000);
}
function renderPollBars(votes, verdict) {
  if (!votes) { pollBars.innerHTML = ''; return; }
  const total = Object.values(votes).reduce((a, b) => a + b, 0) || 1;
  pollBars.innerHTML = Object.entries(votes).map(([k, v]) => {
    const slug = VSLUG[k];
    const pct = Math.round((v / total) * 100);
    return '<div class="brow"' + (slug ? ' data-v="' + slug + '"' : '') + '>' + (slug ? ic(verdictIconId(slug)) : '') +
      '<div class="btrack"><div class="bfill" data-pct="' + pct + '"></div></div><span class="bpct">' + pct + '%</span></div>';
  }).join('');
  pollBars.querySelectorAll('.bfill').forEach((b) => { b.style.width = b.dataset.pct + '%'; });
  if (verdict && VSLUG[verdict]) pollBars.insertAdjacentHTML('beforeend', '<div class="reveal" data-v="' + VSLUG[verdict] + '">' + stampHtml(verdict) + '</div>');
}
function applyPoll(state) {
  if (killedRegions.has('poll')) { pollEl.dataset.phase = 'hidden'; stopPollCountdown(); return; }
  switch (state.phase) {
    case 'open':
      pollEl.dataset.phase = 'open';
      pollQ.textContent = '“' + state.claim_text + '”';
      pollBars.innerHTML = '';
      startPollCountdown(state.closes_in_s);
      break;
    case 'closed':
      pollEl.dataset.phase = 'closed'; stopPollCountdown(); lastPollVotes = state.votes; renderPollBars(state.votes, null);
      break;
    case 'revealed':
      pollEl.dataset.phase = 'revealed'; stopPollCountdown(); renderPollBars(lastPollVotes, state.verdict);
      break;
    default:
      pollEl.dataset.phase = 'hidden'; stopPollCountdown(); lastPollVotes = null;
  }
}

// ── Scenes (brand slates) ───────────────────────────────────────────────────
// Anything but `live` puts a slate over the frame and drops every card the page holds. The
// ticker, research, scoreboard and poll messages keep being applied underneath.
let recapState = null;
const slateEls = {
  starting: document.getElementById('slate-starting'),
  brb: document.getElementById('slate-brb'),
  recap: document.getElementById('slate-recap'),
};

function showSlate(name, instant) {
  const el = slateEls[name];
  el.classList.remove('slate-out', 'slate-in');
  el.classList.add('on');
  if (!instant) { void el.offsetWidth; el.classList.add('slate-in'); }
}
function hideSlate(name, instant) {
  const el = slateEls[name];
  if (!el.classList.contains('on')) return;
  if (instant) { el.classList.remove('on', 'slate-in', 'slate-out'); return; }
  el.classList.remove('slate-in');
  el.classList.add('slate-out');
  setTimeout(() => { if (el.classList.contains('slate-out')) el.classList.remove('on', 'slate-out'); }, reducedMotion() ? 200 : 520);
}

function renderRecap(recap) {
  recapState = recap || { title: null, tallies: lastTallies, audience_score: null };
  const tallies = lastTallies.length ? lastTallies : recapState.tallies || [];
  document.getElementById('recapTitle').textContent = recapState.title || '';
  const many = tallies.length > 2;
  document.getElementById('recapGrid').innerHTML = tallies.map((t) => {
    const n = tallyNumbers(t);
    const marks = marksOf(t);
    const prv = n.provisional > 0 ? '<span class="prv">' + ic('verdict-split') + n.provisional + '</span>' : '';
    return '<div class="rc' + (many ? ' many' : '') + '"><i class="av">' + escapeHtml(initials(t.label)) + '</i><b>' + escapeHtml(t.label) + '</b>' +
      '<div class="rn"><span class="ck">' + ic('verdict-true') + '</span><span class="n">' + n.held + '</span><span class="of">/' + n.settled + '</span>' + prv + '</div>' +
      '<div class="pips">' + marks.map(pipHtml).join('') + '</div></div>';
  }).join('');
  const corr = tallies.reduce((a, t) => a + (t.corrections || 0), 0);
  const retr = tallies.reduce((a, t) => a + (t.retractions || 0), 0);
  const aud = recapState.audience_score
    ? '<span class="ek">' + ic('person') + '</span><span>' + recapState.audience_score.correct + '/' + recapState.audience_score.total + '</span>' : '';
  document.getElementById('recapFoot').innerHTML = '<span class="ek">' + ic('redo') + '</span><span>' + corr + '</span><span class="ek">' + ic('pull') + '</span><span>' + retr + '</span>' + aud;
}

function applyScene(msg) {
  const next = msg.scene;
  const instant = msg.previous === null || msg.previous === undefined;
  scene = next;
  if (next === 'recap') renderRecap(msg.recap);
  for (const name of Object.keys(slateEls)) {
    if (name === next) showSlate(name, instant);
    else hideSlate(name, instant || next !== 'live');
  }
  if (next !== 'live') dropAllCards();
}

// ── Layout, kill / revive, relabel ──────────────────────────────────────────
function applyLayout(mode) {
  frame.dataset.layout = mode === 'companion' ? 'companion' : 'solo';
  // The ticker's width changes with the layout: fit its line again.
  if (tickerLine) fitTicker(tickerLine.querySelector('.tk-txt'), tickerText);
}

function applyKill(region) {
  if (region === 'all') {
    for (const r of ['verdict', 'rhetoric', 'context', 'research', 'poll']) killedRegions.add(r);
    for (const r of ['verdict', 'rhetoric', 'context']) clearRegion(r);
    researchEl.dataset.active = 'false';
    pollEl.dataset.phase = 'hidden';
    stopPollCountdown();
    frame.dataset.resting = 'true';
    return;
  }
  killedRegions.add(region);
  if (region === 'verdict' || region === 'rhetoric' || region === 'context') clearRegion(region);
  else if (region === 'research') researchEl.dataset.active = 'false';
  else if (region === 'poll') { pollEl.dataset.phase = 'hidden'; stopPollCountdown(); }
  else if (region === 'scoreboard') { frame.dataset.scoreKilled = 'true'; scoreEl.dataset.killed = 'true'; }
  else if (region === 'ticker') { tickerEl.dataset.killed = 'true'; tickerEl.innerHTML = ''; tickerLine = null; tickerText = ''; }
  else if (region === 'avatar') bugEl.style.visibility = 'hidden';
}

function applyRevive(region) {
  killedRegions.delete(region);
  if (region === 'scoreboard') { frame.dataset.scoreKilled = 'false'; scoreEl.dataset.killed = 'false'; applyScoreboard(lastTallies); }
  else if (region === 'ticker') tickerEl.dataset.killed = 'false';
  else if (region === 'avatar') bugEl.style.visibility = '';
  if (region === 'verdict' || region === 'rhetoric' || region === 'context') frame.dataset.resting = 'false';
}

function applyRelabel(rosterId, label) {
  if (!rosterId) return;
  rosterLabels.set(rosterId, label);
  const id = CSS.escape(rosterId);
  document.querySelectorAll('b[data-roster-id="' + id + '"]').forEach((el) => { el.textContent = label; });
  document.querySelectorAll('i.av[data-roster-id="' + id + '"]').forEach((el) => { el.textContent = initials(label); });
}

// One person on one card is now someone else: the voice that spoke it was bound elsewhere. Addressed
// by card and slot, not by roster id, so it stays right however many times bindings have moved.
//
// `unnamed: true` takes the name off (the unnamed chip); otherwise the slot is named, and a slot
// that was unnamed turns over to show who it was: the chip flips to initials, the name rises in.
function applyRelabelCard(msg) {
  const rec = cards.get(msg.card_id);
  if (!rec) return;
  const sel = '[data-slot="' + String(msg.slot).replace(/[^a-z]/g, '') + '"]';
  const off = !!msg.unnamed || !msg.roster_id;
  rec.el.querySelectorAll('i.av' + sel).forEach((el) => {
    const was = el.classList.contains('unnamed');
    el.dataset.rosterId = off ? '' : msg.roster_id;
    el.classList.toggle('unnamed', off);
    if (off) el.innerHTML = ic('person'); else el.textContent = initials(msg.label);
    if (was && !off) flash(el, 'named-now');
  });
  rec.el.querySelectorAll('b' + sel).forEach((el) => {
    const was = el.textContent === '';
    el.textContent = off ? '' : msg.label;
    el.dataset.rosterId = off ? '' : msg.roster_id;
    if (was && !off) flash(el, 'named-now');
  });
}

// ── A fresh session ─────────────────────────────────────────────────────────
function resetSession() {
  for (const rec of [...cards.values()]) { clearTimeout(rec.timer); clearTimeout(rec.retractTimer); rec.el.remove(); }
  cards.clear();
  document.querySelectorAll('.is-leaving').forEach((el) => el.remove());
  killedRegions.clear();
  limitsMsg = null;
  sbEl.innerHTML = '';
  scoreEl.dataset.empty = 'true';
  sbPrev = new Map();
  lastTallies = [];
  tickerEl.innerHTML = '';
  tickerLine = null;
  researchEl.dataset.active = 'false';
  pollEl.dataset.phase = 'hidden';
  stopPollCountdown();
  pendingSessionEnd = null;
  recapState = null;
  frame.dataset.resting = 'false';
  frame.dataset.scoreKilled = 'false';
  scoreEl.dataset.killed = 'false';
  tickerEl.dataset.killed = 'false';
  bugEl.style.visibility = '';
  scene = 'live';
  for (const name of Object.keys(slateEls)) hideSlate(name, true);
}

// ── Dispatch: forward-compatible by default (§6 rule 6) ─────────────────────
// A message whose type this page has never heard of is ignored silently. Every branch is wrapped
// so a malformed payload logs to the console instead of taking the broadcast down.
function dispatch(msg) {
  try {
    if (!msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'hello':
        if (msg.session_id && sessionId !== null && msg.session_id !== sessionId) resetSession();
        sessionId = msg.session_id || sessionId;
        pendingSessionEnd = null;
        applyLayout(msg.layout);
        break;
      case 'limits':
        limitsMsg = { unpinned_limit: msg.unpinned_limit, pinned: msg.pinned, popup_limit: msg.popup_limit };
        enforce();
        break;
      case 'scene': applyScene(msg); break;
      case 'card': addCard(msg.card); break;
      case 'retract': retractCard(msg.card_id, msg.reason); break;
      case 'pin': pinCard(msg.card_id); break;
      case 'unpin': unpinCard(msg.card_id); break;
      case 'scoreboard': applyScoreboard(msg.tallies || []); break;
      case 'ticker': applyTicker(msg); break;
      case 'research': applyResearch(msg); break;
      case 'poll': applyPoll(msg.state); break;
      case 'layout': applyLayout(msg.mode); break;
      case 'kill': applyKill(msg.region); break;
      case 'revive': applyRevive(msg.region); break;
      case 'relabel': applyRelabel(msg.roster_id, msg.label); break;
      case 'relabel_card': applyRelabelCard(msg); break;
      case 'session_end':
        // The recap scene normally comes first and this changes nothing. If it did not, wait for the
        // cards to leave and show the recap here.
        if (scene === 'live') { pendingSessionEnd = { score: msg.score }; maybeShowSessionEnd(); }
        else if (scene === 'recap' && msg.score && recapState) { recapState.audience_score = msg.score; renderRecap(recapState); }
        break;
      default:
        return;
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[overlay] failed to handle message', msg && msg.type, err);
  }
}

// ── WebSocket connection, reconnect with backoff (§6 rules 1-2) ─────────────
// Reconnects indefinitely. A drop mid-event produces no visible error state: cards are left alone
// to run out their clocks. On (re)connect the server sends hello, limits, scene (if not live),
// scoreboard, kills and the cards still on screen; a card the page already shows is not duplicated.
function wsUrl() {
  const override = new URLSearchParams(location.search).get('ws');
  if (override) return override;
  return (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/overlay/ws';
}

let backoffMs = 500;
const BACKOFF_MAX_MS = 15000;

function connect() {
  let socket;
  try { socket = new WebSocket(wsUrl()); } catch { scheduleReconnect(); return; }
  socket.addEventListener('open', () => { backoffMs = 500; });
  socket.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    dispatch(msg);
  });
  socket.addEventListener('close', scheduleReconnect);
  socket.addEventListener('error', () => { try { socket.close(); } catch { /* already closing */ } });
}
function scheduleReconnect() {
  setTimeout(connect, backoffMs);
  backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 1.7);
}

// ── Init ────────────────────────────────────────────────────────────────────
const initParams = new URLSearchParams(location.search);
if (initParams.get('rm') === '1') document.documentElement.classList.add('rm');
scoreEl.dataset.empty = 'true';
window.PopTruthOverlay = { dispatch, cards, MARK_OVERRIDES, BAND_H };
if (initParams.get('demo') === '1') {
  // demo.js (loaded after this file) replays a scripted sequence through dispatch().
  window.addEventListener('DOMContentLoaded', () => { if (window.PopTruthDemo) window.PopTruthDemo.run(); });
  if (document.readyState !== 'loading' && window.PopTruthDemo) window.PopTruthDemo.run();
} else {
  connect();
}
