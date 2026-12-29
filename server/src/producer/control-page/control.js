// ── InTruth operator page ─────────────────────────────────────────────────────
//
// Talks to producer/control-server.ts: state arrives over Server-Sent Events, actions
// are small JSON POSTs. No framework, no build step.
//
// The one rule this file is organised around: THE DOM UNDER THE CURSOR MUST NOT BE
// REPLACED. State is pushed twice a second, and a button rebuilt between mousedown and
// mouseup swallows the click — on a pull button that is a missed eject. So every list
// is keyed: an element is created once per id and only its changed text is patched.
// Nothing here rebuilds a list wholesale.
//
// Pulling has no confirmation (it must be instant) and no undo (a veto is final —
// producer-controls.md rule 13). Pin and kill share a one-step undo, kept server-side.
// Reset ends the session, so it alone asks for a second click.

'use strict';

// ── Small helpers ────────────────────────────────────────────────────────────

const $ = (sel, root = document) => root.querySelector(sel);

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}
function setHidden(node, hidden) {
  if (node && node.hidden !== hidden) node.hidden = hidden;
}
function setData(node, key, value) {
  if (node.dataset[key] !== value) node.dataset[key] = value;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function fmtTs(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
function clip(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function reasonLabel(code) {
  return String(code).replace(/_/g, ' ');
}

const GLYPH = { TRUE: '✓ ', 'SUBSTANTIALLY TRUE': '≈ ', FALSE: '✕ ', MISLEADING: '! ' };
const DISPLAYABLE = ['TRUE', 'SUBSTANTIALLY TRUE', 'FALSE', 'MISLEADING'];

// ── State ────────────────────────────────────────────────────────────────────

let snap = null;
let receivedAt = 0; // performance.now() when `snap` arrived, so countdowns can run locally
let lastMsgAt = 0;
let streamOpen = false;

let correctTarget = null; // id of the verdict chosen in the correction form
let correctVerdict = null; // the verdict the operator picked it should read

// ── Network ──────────────────────────────────────────────────────────────────

async function post(path, body) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({ ok: false, message: `Server said ${res.status}.` }));
    return { ok: !!data.ok, message: String(data.message || '') };
  } catch (err) {
    // /api/reset kills the process this page is served from, so a failed fetch there
    // is the expected outcome, not an error worth alarming about.
    if (path === '/api/reset') return { ok: true, message: 'Restarting — this page will come back in a few seconds.' };
    return { ok: false, message: 'Could not reach the server.' };
  }
}

async function act(path, body) {
  const r = await post(path, body);
  toast(r.message || (r.ok ? 'Done.' : 'That did not work.'), r.ok);
  return r;
}

let toastTimer = null;
function toast(message, ok) {
  const t = $('#toast');
  t.textContent = message;
  t.dataset.ok = String(ok !== false);
  t.dataset.show = 'true';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.dataset.show = 'false'; }, 3500);
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('open', () => { streamOpen = true; setConn(); });
  es.addEventListener('error', () => { streamOpen = false; setConn(); });
  es.addEventListener('state', (e) => {
    try {
      snap = JSON.parse(e.data);
    } catch {
      return;
    }
    receivedAt = performance.now();
    lastMsgAt = receivedAt;
    streamOpen = true;
    render();
    setConn();
  });
}

function setConn() {
  const el = $('#conn');
  let state = 'live';
  let text = 'Live';
  if (!streamOpen) { state = 'down'; text = 'Disconnected — retrying'; }
  else if (performance.now() - lastMsgAt > 3000) { state = 'stale'; text = 'No updates — numbers may be old'; }
  setData(el, 'state', state);
  setText($('#connText'), text);
}

// ── Keyed list sync ──────────────────────────────────────────────────────────
//
// Creates an element the first time an id appears, patches it afterwards, removes it
// when the id goes away, and moves nodes only when the order actually changed.

function syncList(container, items, keyOf, create, update) {
  const existing = new Map();
  for (const child of Array.from(container.children)) existing.set(child.dataset.id, child);
  const wanted = new Set();
  let cursor = container.firstElementChild;
  items.forEach((item, index) => {
    const key = String(keyOf(item));
    wanted.add(key);
    let el = existing.get(key);
    if (!el) {
      el = create(item);
      el.dataset.id = key;
    }
    update(el, item, index);
    if (el === cursor) {
      cursor = cursor.nextElementSibling;
    } else {
      container.insertBefore(el, cursor);
    }
  });
  for (const [key, el] of existing) if (!wanted.has(key)) el.remove();
}

// ── Items (held / queued / on screen / recent) ───────────────────────────────

function createItem() {
  const el = document.createElement('article');
  el.className = 'item';
  el.innerHTML = `
    <div class="item-top">
      <span class="num"></span>
      <span class="badge"></span>
      <span class="who"></span>
      <span class="meta-bit"></span>
      <span class="tag tag-pin" hidden>Pinned</span>
      <span class="tag tag-marked" hidden>Provisional</span>
      <span class="tag tag-corrected" hidden></span>
    </div>
    <p class="item-text"></p>
    <p class="item-detail"></p>
    <div class="hold" hidden>
      <div class="hold-bar"><i></i></div>
      <span class="hold-left"></span>
    </div>
    <p class="queue-left" hidden></p>
    <p class="item-warning" hidden></p>
    <div class="item-actions">
      <button class="btn btn-pull" data-act="pull" type="button">Pull</button>
      <button class="btn btn-pin" data-act="pin" type="button">Pin</button>
      <button class="btn btn-quiet" data-act="correct" type="button">Correct…</button>
    </div>`;
  return el;
}

function updateItem(el, it, number, newestId) {
  el._item = it;
  setData(el, 'stage', it.stage);
  setData(el, 'pinned', String(it.pinned));
  setData(el, 'newest', String(it.id === newestId));

  const num = $('.num', el);
  setText(num, number ? String(number) : '');
  setHidden(num, !number);

  const badge = $('.badge', el);
  const label = it.verdict ? (GLYPH[it.verdict] || '') + it.verdict : it.headline;
  setText(badge, label);
  setData(badge, 'v', it.verdict || it.track);

  setText($('.who', el), it.speaker || (it.track === 'context' ? '' : 'Unknown speaker'));
  const conf = it.confidence_label ? `${it.confidence_label.toLowerCase()} confidence` : `${Math.round(it.confidence * 100)}%`;
  setText($('.meta-bit', el), `${it.track} · ${fmtTs(it.media_ts)} · ${conf}`);

  setHidden($('.tag-pin', el), !it.pinned);
  setHidden($('.tag-marked', el), !it.marked);
  const corrected = $('.tag-corrected', el);
  setHidden(corrected, !it.corrected_to);
  setText(corrected, it.corrected_to ? `Corrected to ${it.corrected_to}` : '');

  setText($('.item-text', el), it.text);
  const detail = $('.item-detail', el);
  setText(detail, it.detail ? clip(it.detail, 220) : '');
  setHidden(detail, !it.detail);

  setHidden($('.hold', el), it.stage !== 'held');
  setHidden($('.queue-left', el), it.stage !== 'queued');
  const warning = $('.item-warning', el);
  setText(warning, it.warning || '');
  setHidden(warning, !it.warning);

  const pinBtn = $('[data-act="pin"], [data-act="unpin"]', el);
  setHidden(pinBtn, it.stage !== 'on_screen');
  const wantAct = it.pinned ? 'unpin' : 'pin';
  if (pinBtn.dataset.act !== wantAct) pinBtn.dataset.act = wantAct;
  setText(pinBtn, it.pinned ? 'Release pin' : 'Pin');
  setHidden($('[data-act="correct"]', el), !it.correctable);

  const pull = $('[data-act="pull"]', el);
  setText(pull, it.stage === 'held' || it.stage === 'queued' ? 'Pull before it airs' : it.stage === 'recent' ? 'Pull from record' : 'Pull');
}

function renderItems() {
  // X and 1-9 follow the server's pull order (the lists top to bottom: hold, queued, on
  // screen), so the number on a row, the key and the server can never disagree.
  const order = snap.pull_order;
  const newestId = order.length ? order[0] : null;
  const numberOf = new Map(order.slice(0, 9).map((id, i) => [id, i + 1]));

  const upd = (el, it) => updateItem(el, it, numberOf.get(it.id) || 0, newestId);
  syncList($('#heldList'), snap.held, (i) => i.id, createItem, upd);
  syncList($('#queuedList'), snap.queued, (i) => i.id, createItem, upd);
  syncList($('#screenList'), snap.on_screen, (i) => i.id, createItem, upd);
  syncList($('#recentList'), snap.recent, (i) => i.id, createItem, upd);

  setHidden($('#heldEmpty'), snap.held.length > 0);
  setHidden($('#queuedEmpty'), snap.queued.length > 0);
  setHidden($('#screenEmpty'), snap.on_screen.length > 0);
  setText($('#recentCount'), snap.recent.length ? `(${snap.recent.length})` : '');
  setHidden($('#recentBox'), snap.recent.length === 0);
}

// ── Pulled strip ─────────────────────────────────────────────────────────────

function createPulled(p, reasons) {
  const el = document.createElement('div');
  el.className = 'pulled';
  el.innerHTML = `
    <p class="pulled-text"></p>
    <div class="chips">${reasons.map((r) => `<button class="btn btn-chip" type="button" data-act="reason" data-reason="${esc(r)}" aria-pressed="false">${esc(reasonLabel(r))}</button>`).join('')}</div>
    <p class="pulled-note" hidden></p>`;
  return el;
}

function updatePulled(el, p) {
  el._pulled = p;
  const who = p.speaker ? `${p.speaker}: ` : '';
  const text = $('.pulled-text', el);
  text.innerHTML = `<strong>${p.stopped_at === 'hold' ? 'Stopped before it aired' : p.stopped_at === 'queue' ? 'Pulled before the audience saw it' : 'Pulled'}</strong> — ${esc(who)}<s>${esc(clip(p.text, 140))}</s>`;
  for (const chip of el.querySelectorAll('[data-reason]')) {
    const on = chip.dataset.reason === p.reason_code;
    if (chip.getAttribute('aria-pressed') !== String(on)) chip.setAttribute('aria-pressed', String(on));
  }
}

function renderPulled() {
  const reasons = snap.reason_codes;
  syncList($('#pulledList'), snap.pulled, (p) => p.id, (p) => createPulled(p, reasons), updatePulled);
  setHidden($('#pulledEmpty'), snap.pulled.length > 0);
  tickPulled();
}

/** Reason chips only while the engine would still accept one. */
function tickPulled() {
  const elapsed = performance.now() - receivedAt;
  for (const el of $('#pulledList').children) {
    const p = el._pulled;
    if (!p) continue;
    const open = p.reason_window_ms - elapsed > 0;
    setHidden($('.chips', el), !open);
    const note = $('.pulled-note', el);
    setHidden(note, open);
    if (!open) setText(note, p.reason_code ? `Reason: ${reasonLabel(p.reason_code)}` : 'No reason recorded.');
  }
}

// ── Tracks ───────────────────────────────────────────────────────────────────

function createTrack(t) {
  const el = document.createElement('div');
  el.className = 'track';
  el.innerHTML = `
    <div><span class="track-name"></span><span class="track-state"></span></div>
    <button class="btn" type="button"></button>`;
  return el;
}

function updateTrack(el, t) {
  setData(el, 'state', t.state);
  setText($('.track-name', el), t.track);
  setText($('.track-state', el), t.state === 'live' ? 'live' : t.state === 'killed' ? 'killed' : 'off at startup');
  const btn = $('.btn', el);
  const killed = t.state === 'killed';
  const wantAct = killed ? 'revive' : 'kill';
  if (btn.dataset.act !== wantAct) btn.dataset.act = wantAct;
  btn.dataset.track = t.track;
  btn.classList.toggle('btn-kill', !killed);
  setText(btn, killed ? 'Revive' : 'Kill');
  btn.disabled = t.state === 'disabled';
}

// ── Speakers ─────────────────────────────────────────────────────────────────

function rosterName(roster, id) {
  const r = roster.find((x) => x.id === id);
  return r ? r.name : 'Unbound';
}

function createVoice() {
  const el = document.createElement('div');
  el.className = 'voice';
  return el;
}

const BASIS_TEXT = {
  operator: 'set by you',
  self_introduction: 'said their own name',
  roster_introduction: 'introduced the candidates by name',
  moderator_address: 'named by the moderator',
  order: 'matched by order only',
  none: 'not matched',
};

// Where an assignment starts, per voice: its current stretch (relabels the cards already drawn
// from it) or from now. Kept here so a re-render does not lose the choice.
const voiceScope = new Map();
function scopeOf(id) { return voiceScope.get(id) || 'stretch'; }

function updateVoice(el, v) {
  const { roster, voices } = snap.speakers;
  const scope = scopeOf(v.diarization_id);
  const sig = JSON.stringify([v, scope, roster.map((r) => [r.id, r.name, r.bound_diarization_id])]);
  if (el._sig === sig) return;
  el._sig = sig;
  const sample = v.sample
    ? `<p class="voice-sample">“${esc(v.sample.text)}” <small>${fmtTs(v.sample.media_ts)}${v.sample.suppressed ? ' · low-confidence transcript' : ''}</small></p>`
    : '<p class="voice-sample"><small>no transcript yet</small></p>';
  const buttons = roster.map((r) => {
    const current = v.roster_id === r.id;
    // The name this voice has is only a guess: the producer can confirm it, which shows it on air.
    const confirm = current && v.unconfirmed;
    const holder = voices.find((o) => o.roster_id === r.id && o.diarization_id !== v.diarization_id);
    const label = confirm ? `Confirm ${esc(r.name)}` : current ? `${esc(r.name)} ✓` : holder ? `↔ ${esc(r.name)}` : esc(r.name);
    const title = confirm
      ? `This voice is ${esc(r.name)}: show the name on air`
      : current ? 'Currently this voice' : holder ? `Swaps with voice ${holder.diarization_id}, who is ${esc(r.name)} now` : `Assign this voice to ${esc(r.name)}`;
    return `<button class="btn btn-chip${confirm ? ' btn-confirm' : ''}" type="button" data-act="assign" data-voice="${v.diarization_id}" data-roster="${esc(r.id)}" title="${title}"${current && !confirm ? ' disabled' : ''}>${label}</button>`;
  });
  if (v.roster_id !== null) {
    buttons.push(`<button class="btn btn-chip btn-quiet" type="button" data-act="assign" data-voice="${v.diarization_id}" data-roster="" title="Unbind this voice">Nobody</button>`);
  }
  el.dataset.unconfirmed = String(v.unconfirmed);
  const warning = v.unconfirmed
    ? '<p class="voice-warn" role="note">Matched by who spoke first, and nothing said so far agrees. Its cards air with no name until it is confirmed: check it against the video.</p>'
    : '';
  const since = v.stretch_start === null ? 'All it said' : `Since ${fmtTs(v.stretch_start)}`;
  const scopeHtml = `<div class="scope" role="radiogroup" aria-label="Applies to">
      <button class="btn btn-chip btn-quiet" type="button" role="radio" data-act="scope" data-voice="${v.diarization_id}" data-scope="stretch" aria-pressed="${scope === 'stretch'}" aria-checked="${scope === 'stretch'}" title="Everything this voice has said since it began speaking: cards on screen are relabelled">${since}</button>
      <button class="btn btn-chip btn-quiet" type="button" role="radio" data-act="scope" data-voice="${v.diarization_id}" data-scope="now" aria-pressed="${scope === 'now'}" aria-checked="${scope === 'now'}" title="Only what this voice says from now on">From now</button>
    </div>`;
  const suggestion = v.suggestion
    ? `<div class="suggestion" role="alert">
         <p>The moderator said “${esc(v.suggestion.evidence_text)}” just before this voice began. <strong>Voice ${v.diarization_id} may be ${esc(v.suggestion.roster_name)}</strong>${v.roster_id === null ? '' : ` — not ${esc(rosterName(roster, v.roster_id))}`}.</p>
         <div class="assign">
           <button class="btn btn-chip" type="button" data-act="accept-suggestion" data-id="${esc(v.suggestion.id)}">${esc(v.roster_id === null ? 'Assign' : 'Swap')}: voice ${v.diarization_id} is ${esc(v.suggestion.roster_name)}</button>
           <button class="btn btn-chip btn-quiet" type="button" data-act="dismiss-suggestion" data-id="${esc(v.suggestion.id)}">Leave it</button>
         </div>
       </div>`
    : '';
  el.innerHTML = `
    <div class="voice-head">
      <span class="voice-name" data-unbound="${v.roster_id === null}">${esc(v.roster_id === null ? 'Unbound' : rosterName(roster, v.roster_id))}</span>
      <span class="meta-bit">voice ${v.diarization_id} · ${esc(BASIS_TEXT[v.basis] || 'not matched')}</span>
    </div>
    ${warning}
    ${suggestion}
    ${sample}
    ${scopeHtml}
    <div class="assign">${buttons.join('')}</div>`;
}

function renderSpeakers() {
  const { roster, voices } = snap.speakers;
  syncList($('#voiceList'), voices, (v) => v.diarization_id, createVoice, updateVoice);
  setHidden($('#voiceEmpty'), voices.length > 0);

  // One-click swap for every pair where it means something.
  const pairs = [];
  for (let i = 0; i < voices.length && i < 4; i++) {
    for (let j = i + 1; j < voices.length && j < 4; j++) {
      if (voices[i].roster_id === null && voices[j].roster_id === null) continue;
      pairs.push({ a: voices[i], b: voices[j] });
    }
  }
  syncList(
    $('#swapList'),
    pairs,
    (p) => `${p.a.diarization_id}:${p.b.diarization_id}`,
    () => {
      const b = document.createElement('button');
      b.className = 'btn';
      b.type = 'button';
      b.dataset.act = 'swap';
      return b;
    },
    (el, p) => {
      el.dataset.a = String(p.a.diarization_id);
      el.dataset.b = String(p.b.diarization_id);
      setText(el, `Swap ${rosterName(roster, p.a.roster_id)} ↔ ${rosterName(roster, p.b.roster_id)}`);
    },
  );
}

// ── Correction form ──────────────────────────────────────────────────────────

function correctables() {
  return [...snap.on_screen, ...snap.recent].filter((i) => i.correctable);
}

function renderCorrection() {
  const list = correctables();
  const select = $('#corrTarget');
  if (!list.some((i) => i.id === correctTarget)) correctTarget = list.length ? list[0].id : null;

  const sig = JSON.stringify(list.map((i) => [i.id, i.verdict, i.text]));
  if (select._sig !== sig) {
    select._sig = sig;
    select.innerHTML = list.length
      ? list.map((i) => `<option value="${esc(i.id)}">${esc(i.verdict)} — ${esc(clip(i.text, 70))}</option>`).join('')
      : '<option value="">No aired verdicts yet</option>';
  }
  if (correctTarget !== null && select.value !== correctTarget) select.value = correctTarget;

  const current = list.find((i) => i.id === correctTarget);
  setText(
    $('#corrCurrent'),
    current ? `Aired as ${current.verdict}${current.speaker ? ` · ${current.speaker}` : ''} · ${fmtTs(current.media_ts)}${current.corrected_to ? ' (already corrected once)' : ''}` : '',
  );

  const choices = $('#corrVerdicts');
  const offered = current ? DISPLAYABLE.filter((v) => v !== current.verdict) : [];
  if (!offered.includes(correctVerdict)) correctVerdict = null;
  const cs = JSON.stringify([offered, correctVerdict]);
  if (choices._sig !== cs) {
    choices._sig = cs;
    choices.innerHTML = offered
      .map((v) => `<button class="btn btn-chip" type="button" data-act="choose-verdict" data-verdict="${esc(v)}" aria-pressed="${v === correctVerdict}">${esc((GLYPH[v] || '') + v)}</button>`)
      .join('');
  }
  $('#correctForm button[type="submit"]').disabled = current === undefined;
}

async function submitCorrection(e) {
  e.preventDefault();
  const err = $('#corrError');
  err.textContent = '';
  if (!correctTarget) { err.textContent = 'Pick the verdict to correct.'; return; }
  if (!correctVerdict) { err.textContent = 'Pick what it should read.'; return; }
  const sources = Array.from(document.querySelectorAll('.corr-src')).map((i) => i.value.trim()).filter(Boolean);
  const r = await post('/api/correct', {
    target_id: correctTarget,
    to_verdict: correctVerdict,
    explanation: $('#corrWhy').value,
    sources,
  });
  if (!r.ok) {
    err.textContent = r.message;
    return;
  }
  toast(r.message, true);
  $('#corrWhy').value = '';
  const box = $('#corrSources');
  while (box.children.length > 1) box.lastElementChild.remove();
  $('#corrSrc0').value = '';
  correctVerdict = null;
  if (snap) renderCorrection();
}

function addSourceField() {
  const box = $('#corrSources');
  if (box.children.length >= 5) return;
  const input = document.createElement('input');
  input.type = 'url';
  input.className = 'corr-src';
  input.inputMode = 'url';
  input.placeholder = 'https://…';
  box.appendChild(input);
  input.focus();
}

// ── Whole-page render ────────────────────────────────────────────────────────

function render() {
  setText($('#sessionId'), snap.session_id);
  setText($('#overlayUrl'), snap.overlay_url);
  setText($('#mediaTs'), fmtTs(snap.media_ts));

  renderHealth();
  renderItems();
  renderPulled();
  for (const b of document.querySelectorAll('#sceneList [data-scene]')) {
    const on = String(b.dataset.scene === snap.scene);
    if (b.getAttribute('aria-pressed') !== on) b.setAttribute('aria-pressed', on);
  }
  syncList($('#trackList'), snap.tracks, (t) => t.track, createTrack, updateTrack);
  renderSpeakers();
  renderCorrection();
  renderBlocks();
  renderUndo();
  tickHolds();
  tickQueued();
}

// ── Undo bar ─────────────────────────────────────────────────────────────────

function renderUndo() {
  const bar = $('#undoBar');
  if (!snap.undo) { setHidden(bar, true); return; }
  setHidden(bar, false);
  setText($('#undoLabel'), `You ${snap.undo.label}.`);
  tickUndo();
}

function tickUndo() {
  if (!snap || !snap.undo) return;
  const left = snap.undo.expires_in_ms - (performance.now() - receivedAt);
  if (left <= 0) { setHidden($('#undoBar'), true); return; }
  setText($('#undoLeft'), `${Math.ceil(left / 1000)}s`);
}

// ── Hold countdowns (run locally between pushes) ─────────────────────────────

function tickHolds() {
  const elapsed = performance.now() - receivedAt;
  for (const el of $('#heldList').children) {
    const it = el._item;
    if (!it) continue;
    const left = Math.max(0, (it.hold_remaining_ms || 0) - elapsed);
    const frac = it.hold_ms ? Math.min(1, left / it.hold_ms) : 0;
    $('.hold-bar i', el).style.transform = `scaleX(${frac})`;
    setText($('.hold-left', el), left > 0 ? `Leaves the hold in ${(left / 1000).toFixed(1)}s unless you pull it` : 'Released');
  }
}

/** Queued cards count down to the moment the delayed audience reaches them. */
function tickQueued() {
  const elapsed = performance.now() - receivedAt;
  for (const el of $('#queuedList').children) {
    const it = el._item;
    if (!it) continue;
    const left = Math.max(0, (it.airs_in_ms || 0) - elapsed);
    setText($('.queue-left', el), left > 0 ? `Queued — airs in ${Math.ceil(left / 1000)} s` : 'Airing now');
  }
}

// ── Health strip ─────────────────────────────────────────────────────────────
//
// Always on screen, no click. Quiet chips when things are fine; amber or red when the
// operator should look. Each chip is patched in place (never rebuilt).

function setChip(el, level, text, title) {
  setHidden(el, !text);
  setData(el, 'level', level);
  setText(el, text || '');
  if (title !== undefined && el.title !== title) el.title = title;
}

function renderHealth() {
  const h = snap.health;

  // Air timing: how many cards cleared after their moment. A rising number means the
  // delay is shorter than the pipeline's real latency.
  const a = h.air;
  if (!a) {
    setChip($('#hAir'), 'ok', '', '');
  } else if (!a.enabled) {
    setChip($('#hAir'), 'ok', 'Air delay off — cards show the moment they clear', '');
  } else {
    const rising = a.late_rose_s_ago !== null && a.late_rose_s_ago < 180;
    const level = rising ? 'bad' : a.late > 0 ? 'warn' : 'ok';
    const late = a.late === 0
      ? '0 late'
      : `${a.late} late (worst ${a.max_late_s.toFixed(1)} s)${rising ? ' — rising' : ''}`;
    setChip(
      $('#hAir'),
      level,
      `Delay ${a.delay_s} s · ${a.on_time} on time · ${late} · ${a.waiting} waiting`,
      a.late > 0
        ? 'Late = a card cleared after the audience had already passed its moment. Analysis is taking longer than the delay; restart with a longer --delay.'
        : 'Late = a card cleared after the audience had already passed its moment. None so far.',
    );
  }

  // Speaker labels after an ASR reconnect.
  const stale = h.speaker_labels_stale;
  setChip(
    $('#hLabels'),
    'bad',
    stale ? 'Speaker names may be wrong after the reconnect — check “Who is who”' : '',
    stale ? stale.detail : '',
  );
  const alertEl = $('#labelsAlert');
  setHidden(alertEl, !stale);
  setText($('#labelsAlertText'), stale ? 'The speech connection dropped and came back. Voices can be numbered differently now, so names may be on the wrong voices. Fix any that are wrong below; changing a name clears this notice. If they are all right, say so.' : '');

  // Model budget.
  const t = h.tokens;
  if (!t) {
    setChip($('#hTokens'), 'ok', '');
  } else {
    const pct = Math.min(100, Math.round(t.fraction * 100));
    const level = t.exceeded ? 'bad' : t.fraction >= 0.8 ? 'warn' : 'ok';
    setChip(
      $('#hTokens'),
      level,
      t.exceeded
        ? `Model budget used up (${t.used.toLocaleString()}) — no new fact-checks until restart`
        : `Model budget ${pct}% · ${t.used.toLocaleString()} / ${t.cap.toLocaleString()} tokens · ${t.calls} calls`,
      'The token cap set by --max-tokens. Web-search fees are not counted.',
    );
  }

  // Sources (speech connection and the like): degraded in red, restored as a quiet note.
  syncList(
    $('#hSources'),
    h.sources,
    (x) => x.component,
    () => {
      const d = document.createElement('div');
      d.className = 'chip';
      return d;
    },
    (el, x) => {
      const degraded = x.state === 'degraded';
      setData(el, 'level', degraded ? 'bad' : 'ok');
      setText(
        el,
        degraded
          ? `${x.component} down: ${clip(x.detail, 80)}${x.retry_count ? ` (retry ${x.retry_count})` : ''}`
          : `${x.component} back${x.downtime_s !== null ? ` after ${Math.round(x.downtime_s)} s` : ''}`,
      );
    },
  );
}

setInterval(() => {
  if (!snap) return;
  tickHolds();
  tickQueued();
  tickPulled();
  tickUndo();
  setConn();
}, 100);

// ── Actions ──────────────────────────────────────────────────────────────────

let resetArmedUntil = 0;

document.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest('[data-act]') : null;
  if (!btn || btn.disabled) return;
  const item = btn.closest('.item');
  const pulled = btn.closest('.pulled');

  switch (btn.dataset.act) {
    case 'pull-newest': return void act('/api/pull-newest');
    case 'pull-all': return void act('/api/pull-all');
    case 'pin-newest': return void act('/api/pin-newest');
    case 'undo': return void act('/api/undo');
    case 'kill-all': return void act('/api/kill-all');
    case 'revive-all': return void act('/api/revive-all');
    case 'kill': return void act('/api/kill', { track: btn.dataset.track });
    case 'revive': return void act('/api/revive', { track: btn.dataset.track });
    case 'pull': return void act('/api/veto', { id: item.dataset.id });
    case 'pin': return void act('/api/pin', { id: item.dataset.id });
    case 'unpin': return void act('/api/unpin', { id: item.dataset.id });
    case 'reason': return void act('/api/reason', { id: pulled.dataset.id, reason: btn.dataset.reason });
    case 'assign':
      return void act('/api/speaker/reassign', {
        diarization_id: Number(btn.dataset.voice),
        roster_id: btn.dataset.roster === '' ? null : btn.dataset.roster,
        scope: scopeOf(Number(btn.dataset.voice)),
      });
    case 'scope':
      voiceScope.set(Number(btn.dataset.voice), btn.dataset.scope);
      return void renderSpeakers();
    case 'scene': return void act('/api/scene', { scene: btn.dataset.scene });
    case 'confirm-labels': return void act('/api/speaker/confirm');
    case 'accept-suggestion': return void act('/api/speaker/suggestion/accept', { id: btn.dataset.id });
    case 'dismiss-suggestion': return void act('/api/speaker/suggestion/dismiss', { id: btn.dataset.id });
    case 'swap': return void act('/api/speaker/swap', { a: Number(btn.dataset.a), b: Number(btn.dataset.b) });
    case 'correct':
      correctTarget = item.dataset.id;
      correctVerdict = null;
      renderCorrection();
      $('#correctForm').scrollIntoView({ block: 'nearest' });
      $('#corrWhy').focus();
      return;
    case 'choose-verdict':
      correctVerdict = btn.dataset.verdict;
      renderCorrection();
      return;
    case 'add-source': return addSourceField();
    case 'reset': {
      // The one destructive control that is not instant: it ends the session.
      const now = Date.now();
      if (now > resetArmedUntil) {
        resetArmedUntil = now + 4000;
        btn.dataset.armed = 'true';
        btn.textContent = 'Click again to end this session';
        setTimeout(() => {
          btn.dataset.armed = 'false';
          btn.textContent = 'Reset session';
        }, 4000);
        return;
      }
      resetArmedUntil = 0;
      return void act('/api/reset');
    }
  }
});

$('#corrTarget').addEventListener('change', (e) => {
  correctTarget = e.target.value || null;
  correctVerdict = null;
  if (snap) renderCorrection();
});
$('#correctForm').addEventListener('submit', submitCorrection);

// ── Block a source now ───────────────────────────────────────────────────────

let blocksKey = '';
function renderBlocks() {
  setHidden($('#blockBox'), !snap.sources_page);
  const blocks = snap.live_blocks || [];
  const key = JSON.stringify(blocks);
  if (key === blocksKey) return; // no buttons in the list, but no needless rebuilds either
  blocksKey = key;
  $('#blockList').innerHTML = blocks
    .map((b) => `<li><code>${esc(b.domain)}</code> · blocked at ${fmtTs(b.media_ts)}${b.note ? ` · ${esc(b.note)}` : ''}</li>`)
    .join('');
}

$('#blockForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const domain = $('#blockDomain').value.trim();
  if (!domain) { toast('Type the domain to block.', false); return; }
  const r = await act('/api/sources/block', { domain, note: $('#blockNote').value.trim() || null });
  if (r.ok) {
    $('#blockDomain').value = '';
    $('#blockNote').value = '';
  }
});

// ── Keyboard ─────────────────────────────────────────────────────────────────

function typingInField(target) {
  if (!(target instanceof Element)) return false;
  return target.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (typingInField(document.activeElement)) document.activeElement.blur();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (typingInField(e.target)) return;
  // Holding a key must never repeat an eject.
  if (e.repeat) return;

  const key = e.key.toLowerCase();
  let handled = true;
  if (key === 'x' && e.shiftKey) act('/api/pull-all');
  else if (key === 'x') act('/api/pull-newest');
  else if (key === 'p') act('/api/pin-newest');
  else if (key === 'z') act('/api/undo');
  else if (key === 'k' && e.shiftKey) act('/api/kill-all');
  else if (key === 'r' && e.shiftKey) act('/api/revive-all');
  else if (/^[1-9]$/.test(key) && snap) {
    const targetId = snap.pull_order[Number(key) - 1];
    if (targetId) act('/api/veto', { id: targetId });
    else toast(`Nothing is numbered ${key}.`, false);
  } else handled = false;

  if (handled) e.preventDefault();
});

connect();
