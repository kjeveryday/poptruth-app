/* ── PopTruth log — page ──────────────────────────────────────────────────────
 *
 * Renders the log projection (server/src/log/projection.ts). The page makes no
 * decisions: what is shown, what is rated and what has been revealed are all
 * settled on the server. Everything from the log is put on the page with
 * textContent / createTextNode — never innerHTML — so a claim, a source title or a
 * note can contain markup and it is only ever text. Glyphs are <use href="#pt-..."> of
 * the sprite in index.html, created with createElementNS.
 *
 * The rule this page follows (design/concepts/A-HANDOFF.md section 0 and 7): what a model
 * wrote — the explanation, the confidence, the three checks' votes, why a line was not
 * rated, the name of a rhetorical technique — is never on the face of a card. It sits
 * behind the (?) button, which opens on hover, on tap or click, and on keyboard focus.
 * The face carries glyphs, the sticker, numbers, the claim label, and other people's words.
 *
 * Three modes, chosen at load:
 *   operator   /log/           everything immediately; review marks; session picker
 *   public     /log/public/    the same page, fed the delay-cut view
 *   export     inlined data    read-only, no network at all
 *
 * Pure logic (time, filtering, patches, hashes, the grading key state machine) lives in
 * log-core.js and is unit-tested; this file is DOM wiring.
 */
(function () {
  'use strict';

  var C = window.PopTruthLogCore;
  var MIN_FOR_PCT = 20; // replaced by the server's figure when it sends one
  var SVGNS = 'http://www.w3.org/2000/svg';

  // ── DOM helpers ────────────────────────────────────────────────────────────

  function $(id) { return document.getElementById(id); }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'style') el.style.cssText = v; // CSSOM, so a strict style-src still allows it
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else if (k === 'data') Object.keys(v).forEach(function (d) { if (v[d] !== null && v[d] !== undefined) el.dataset[d] = v[d]; });
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c === null || c === undefined || c === false) continue;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }

  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  /** appendChild that skips null, for the optional parts of a card. */
  function append(parent, child) { if (child) parent.appendChild(child); return parent; }

  /** A glyph from the sprite. `cls` may add 'ol' (an ink outline, for solid shapes on a light surface). */
  function ic(name, cls) {
    var s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('focusable', 'false');
    var u = document.createElementNS(SVGNS, 'use');
    u.setAttribute('href', '#pt-' + name);
    s.appendChild(u);
    return s;
  }

  var reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ── State ──────────────────────────────────────────────────────────────────

  var exportEl = $('poptruth-data');
  var exportData = null;
  if (exportEl) {
    try { exportData = JSON.parse(exportEl.textContent); } catch (e) { exportData = null; }
  }
  var MODE = exportData ? 'export' : /^\/log\/public(\/|$)/.test(location.pathname) ? 'public' : 'operator';
  var params = new URLSearchParams(location.search);

  var state = {
    projection: null,
    filters: { speaker: '', verdict: '', type: '', q: '' },
    grades: {},          // claim id -> { speaker_ok, verdict_ok, source_ok, note }
    accuracy: null,
    serverOffsetMs: 0,
    delayS: null,
    live: MODE !== 'export',
    connection: 'connecting',
    sessionId: params.get('session') || null,
    focus: { claimId: null, cursor: 0 },
    unseen: 0,
    note: '',            // a quiet line under the toggles ("No card #14 in this log")
    wantCard: null,      // a card number asked for that has not appeared (yet)
    targetCard: null,    // the card number currently highlighted by a jump
  };

  var cardByClaim = {}; // claim id -> { card, item }
  var rendered = [];    // turn ids currently in the DOM, in order
  var filtersActiveLast = false;
  var claimSlug = {};   // verdict id -> data-v of its rating, for the bar beside the line
  var lastShown = 0;    // lines currently shown, for the status line

  // ── Boot ───────────────────────────────────────────────────────────────────

  function boot() {
    document.documentElement.dataset.mode = MODE;
    buildToggles();
    $('sum-help').appendChild(helpEl('What the numbers mean', [
      h('p', { text: 'The big number is claims rated TRUE or SUBSTANTIALLY TRUE, out of every claim checked. A claim whose three checks disagreed counts as its final rating. Retracted claims are removed, and a corrected rating replaces the original. Both speakers go through the same checks.' }),
    ]));
    wireControls();
    placeBar();
    $('controls').addEventListener('submit', function (e) { e.preventDefault(); });

    if (MODE === 'export') {
      state.live = false;
      var nm = $('nav-method');
      nm.setAttribute('href', '#methodology');
      $('nav-log').hidden = false;
      $('nav-log').setAttribute('href', '#');
      setProjection(exportData.projection, 0);
      if (exportData.methodology && window.PopTruthMethodology) {
        var tpl = $('methodology-template');
        if (tpl) {
          $('view-method').appendChild(tpl.content.cloneNode(true));
          window.PopTruthMethodology.render($('view-method'), exportData.methodology);
        }
      }
      onHash();
      return;
    }

    if (MODE === 'public') {
      $('nav-method').setAttribute('href', '/log/methodology.html');
      openStream('/log/api/public/stream');
    } else {
      $('nav-mode').hidden = false;
      loadOperator();
    }
    setInterval(updateStatus, 1000);
    onHash();
  }

  // ── Loading ────────────────────────────────────────────────────────────────

  function getJson(url) {
    return fetch(url, { headers: { Accept: 'application/json' } }).then(function (r) {
      if (!r.ok) throw new Error(url + ' ' + r.status);
      return r.json();
    });
  }

  function loadOperator() {
    var q = state.sessionId ? '?session=' + encodeURIComponent(state.sessionId) : '';
    getJson('/log/api/state' + q).then(function (data) {
      state.live = data.server.live;
      applyServer(data.server);
      indexGrades(data.grades);
      state.accuracy = data.accuracy;
      setProjection(data.projection, 0);
      renderAccuracy();
      if (state.live) openStream('/log/api/stream');
      else state.connection = 'static';
      updateStatus();
    }).catch(function (e) { fail(e); });
    getJson('/log/api/sessions').then(fillSessions).catch(function () {});
  }

  function fillSessions(data) {
    if (!data.sessions || data.sessions.length < 2) return;
    var sel = $('f-session');
    clear(sel);
    data.sessions.forEach(function (s) {
      sel.appendChild(h('option', {
        value: s.session_id,
        text: (s.title || 'Untitled') + ' — ' + s.session_id + (s.ended ? '' : ' (running)'),
      }));
    });
    sel.value = state.sessionId || data.current;
    $('session-field').hidden = false;
  }

  function fail(e) {
    state.connection = 'error';
    $('status').dataset.state = 'down';
    $('status').textContent = 'Could not load the log (' + (e && e.message ? e.message : e) + ').';
    setLive('down', 'Offline');
  }

  function applyServer(server) {
    if (!server) return;
    state.serverOffsetMs = server.now_ms - Date.now();
    state.delayS = server.delay_s;
  }

  function openStream(url) {
    if (typeof EventSource !== 'function') {
      // No push available: fall back to polling the state endpoint.
      var stateUrl = MODE === 'public' ? '/log/api/public/state' : '/log/api/state';
      var tick = function () {
        getJson(stateUrl).then(function (d) { applyServer(d.server); setProjection(d.projection, 0); state.connection = 'live'; updateStatus(); }).catch(function () {});
      };
      tick();
      setInterval(tick, 3000);
      return;
    }
    var es = new EventSource(url);
    es.addEventListener('open', function () { state.connection = 'live'; updateStatus(); });
    es.addEventListener('error', function () { state.connection = 'down'; updateStatus(); });
    ['snapshot', 'patch'].forEach(function (type) {
      es.addEventListener(type, function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        applyServer(msg.server);
        var r = C.applyMessage(state.projection, msg);
        setProjection(r.projection, r.from);
        state.connection = 'live';
        updateStatus();
      });
    });
  }

  function indexGrades(list) {
    state.grades = {};
    (list || []).forEach(function (g) {
      state.grades[g.claim_id] = { speaker_ok: g.speaker_ok, verdict_ok: g.verdict_ok, source_ok: g.source_ok, note: g.note || '' };
    });
  }

  // ── Projection in, DOM out ─────────────────────────────────────────────────

  function setProjection(projection, from) {
    var firstLoad = state.projection === null;
    var prevUtterances = state.projection ? state.projection.counts.utterances : 0;
    state.projection = projection;
    document.title = (projection.title ? projection.title + ' — ' : '') + 'PopTruth log';
    $('title').textContent = projection.title || 'PopTruth log';
    $('title-m').textContent = projection.title || '';

    renderSummary();
    fillSpeakerFilter();
    var wasAtBottom = nearBottom();
    renderLog(from);
    updateStatus();
    renderAccuracy();

    var added = projection.counts.utterances - prevUtterances;
    var asked = C.parseHash(location.hash);
    if (firstLoad) {
      if (asked && asked.kind !== 'method') onHash();
      else if (state.live && !projection.ended && MODE !== 'export') scrollToBottom();
    } else if (state.wantCard !== null && $('card-' + state.wantCard)) {
      jumpToCard(state.wantCard);
    } else if (added > 0) {
      if (wasAtBottom) scrollToBottom();
      else { state.unseen += added; showPill(); }
    }
  }

  function nearBottom() {
    return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
  }
  function scrollToBottom() {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' });
    state.unseen = 0;
    showPill();
  }
  function showPill() {
    var pill = $('new-pill');
    pill.hidden = state.unseen <= 0;
    pill.textContent = state.unseen + ' new below';
  }

  // ── Roster, avatars ────────────────────────────────────────────────────────

  function rosterEntry(ref) {
    if (!ref || !ref.roster_id || !state.projection) return null;
    var r = state.projection.roster || [];
    for (var i = 0; i < r.length; i++) if (r[i].id === ref.roster_id) return r[i];
    return null;
  }

  function rosterRank(ref) {
    if (!ref || !ref.roster_id || !state.projection) return 99;
    var r = state.projection.roster || [];
    for (var i = 0; i < r.length; i++) if (r[i].id === ref.roster_id) return i;
    return 99;
  }

  function initialsFor(ref) {
    var e = rosterEntry(ref);
    return C.initialsOf(ref ? ref.label : '', e ? e.full_name : null);
  }

  function avatar(ref) {
    // No confirmed name: the same dashed person chip the overlay showed, never initials.
    if (ref && ref.unnamed) return h('span', { class: 'av unnamed', 'aria-hidden': 'true' }, ic('person'));
    return h('span', { class: 'av', 'aria-hidden': 'true', text: initialsFor(ref) });
  }

  // ── Unnamed speakers ──────────────────────────────────────────────────────
  // A voice known only by speaking order (no name cue, no producer) airs with no name. The log
  // says so on the item, and when and how it was named if it was.

  var NAMED_BY = {
    self_introduction: 'the speaker said their own name',
    roster_introduction: 'the moderator introduced the candidates by name',
    moderator_address: 'the moderator named the next speaker',
    operator: 'the producer confirmed who it was',
  };

  function unnamedText(ref) {
    if (!ref) return null;
    if (ref.unnamed) return 'Aired with no name: the voice was matched only by who spoke first, and nothing confirmed who it was.';
    if (ref.named_later) {
      return 'Aired with no name: the voice was matched only by who spoke first. Named at ' + C.fmtTs(ref.named_later.at) +
        ', when ' + (NAMED_BY[ref.named_later.by] || 'it was confirmed') + '.';
    }
    return null;
  }

  function unnamedChip(ref) {
    var text = unnamedText(ref);
    if (!text) return null;
    return h('span', { class: 'gl unnamed-chip', title: text, 'aria-label': text },
      ic('person'), ref.named_later ? C.fmtTs(ref.named_later.at) : null);
  }

  function unnamedPop(ref) {
    var text = unnamedText(ref);
    return text ? h('div', { class: 'pr' }, ic('person'), h('span', { text: text })) : null;
  }

  // ── Summary ────────────────────────────────────────────────────────────────

  function renderSummary() {
    var root = $('summary');
    clear(root);
    var p = state.projection;
    p.summary.forEach(function (s) {
      // A moderator, or someone off the roster, with nothing rated is not a card.
      if (s.total === 0 && (s.off_roster || s.role === 'moderator')) return;
      var pips = h('div', { class: 'pips' });
      C.pipsFor(p, s.key).forEach(function (pip) {
        var slug = C.VERDICT_SLUG[pip.verdict];
        pips.appendChild(h('span', { class: 'pip', data: { v: slug }, title: pip.card_number !== null ? '#' + pip.card_number + ' ' + (C.VERDICT_LABEL[pip.verdict] || '') : null },
          ic('verdict-' + slug, 'ol')));
      });
      root.appendChild(h('div', { class: 'spk', role: 'group', 'aria-label': s.label + ': ' + C.heldUpText(s) },
        h('div', { class: 'nm' }, avatar(s), h('span', { text: s.label })),
        h('div', { class: 'big' }, h('span', { class: 'ck' }, ic('verdict-true')), h('span', { class: 'n', text: String(s.held_up) }), h('span', { class: 'of', text: '/' + (typeof s.settled === 'number' ? s.settled : s.total) })),
        pips));
    });
  }

  // ── The (?) button ─────────────────────────────────────────────────────────
  //
  // Opens on hover (CSS, only where the device hovers), on keyboard focus (CSS :focus-within)
  // and on tap or click (the `open` class, below). Outside click and Escape close it. On a phone
  // it is a bottom sheet with its own close button.

  function helpEl(label, children) {
    var pop = h('div', { class: 'pop', role: 'group', 'aria-label': label });
    children.forEach(function (c) { if (c) pop.appendChild(c); });
    pop.appendChild(h('button', { class: 'pop-x', type: 'button', 'aria-label': 'Close', text: '×' }));
    return h('span', { class: 'hw' },
      h('button', { class: 'help', type: 'button', 'aria-label': label, 'aria-expanded': 'false', 'aria-haspopup': 'true' }, ic('help')),
      pop);
  }

  function closeHelp(w) {
    w.classList.remove('open');
    var b = w.querySelector('.help');
    if (b) b.setAttribute('aria-expanded', 'false');
    // :focus-within would otherwise keep it showing
    if (document.activeElement && w.contains(document.activeElement)) document.activeElement.blur();
  }

  function onHelpClick(e) {
    var t = e.target;
    var btn = t.closest ? t.closest('.help') : null;
    var x = t.closest ? t.closest('.pop-x') : null;
    Array.prototype.forEach.call(document.querySelectorAll('.hw.open'), function (w) {
      if (!w.contains(t) || x) closeHelp(w);
    });
    if (btn) {
      var w = btn.parentNode;
      if (w.classList.contains('open')) { closeHelp(w); return; }
      w.classList.add('open');
      btn.setAttribute('aria-expanded', 'true');
    }
  }

  // ── Publisher marks ────────────────────────────────────────────────────────
  //
  // A monogram is drawn first and stays until an image has actually loaded. On the live
  // server the image is /log/marks/<host> (cached favicons, 404 when none). In an export there
  // is no network, so the only marks are data: URIs the exporter embedded.

  function markSrc(host) {
    if (!host) return null;
    if (MODE === 'export') {
      var m = exportData && exportData.mark_data;
      return m && Object.prototype.hasOwnProperty.call(m, host) && typeof m[host] === 'string' && m[host].indexOf('data:image/') === 0 ? m[host] : null;
    }
    return '/log/marks/' + encodeURIComponent(host);
  }

  function pmark(url, name) {
    var el = h('span', { class: 'pmark mono', 'aria-hidden': 'true' }, h('span', { class: 'mg', text: C.monogram(name) }));
    var src = markSrc(C.hostOf(url));
    if (src) {
      var img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.addEventListener('load', function () { el.classList.remove('mono'); el.classList.add('has-img'); });
      img.addEventListener('error', function () { if (img.parentNode) img.parentNode.removeChild(img); });
      img.src = src;
      el.appendChild(img);
    }
    return el;
  }

  // ── Controls: toggles, search, jump ────────────────────────────────────────

  function toggleBtn(key, value, tip, slug, content) {
    return h('button', {
      class: 'ft', type: 'button', 'data-tip': tip, 'aria-label': tip, 'aria-pressed': 'false',
      data: { k: key, val: value, v: slug || null },
      onclick: function () { setFilter(key, value); },
    }, content);
  }

  function buildToggles() {
    var box = $('toggles');
    clear(box);
    box.appendChild(h('span', { class: 'fgrp', id: 'tg-speaker' }));
    box.appendChild(h('span', { class: 'fsep', id: 'tg-sep-1', 'aria-hidden': 'true' }));
    var rating = h('span', { class: 'fgrp' });
    C.RATING_FILTERS.forEach(function (r) {
      rating.appendChild(toggleBtn('verdict', r.value, r.label, r.slug, ic('verdict-' + r.slug, 'ol')));
    });
    box.appendChild(rating);
    box.appendChild(h('span', { class: 'fsep', 'aria-hidden': 'true' }));
    var type = h('span', { class: 'fgrp' });
    C.TYPE_FILTERS.forEach(function (t) { type.appendChild(toggleBtn('type', t.value, t.label, null, ic(t.glyph))); });
    box.appendChild(type);
  }

  function syncToggles() {
    Array.prototype.forEach.call(document.querySelectorAll('.ft'), function (b) {
      b.setAttribute('aria-pressed', String(state.filters[b.dataset.k] === b.dataset.val));
    });
  }

  function setFilter(key, value) {
    state.filters[key] = state.filters[key] === value ? '' : value; // tapping the active one clears it
    state.note = '';
    syncToggles();
    renderLog(0, true);
  }

  function fillSpeakerFilter() {
    var group = $('tg-speaker');
    var seen = {};
    var order = [];
    var refs = {};
    state.projection.turns.forEach(function (t) {
      if (!seen[t.speaker.key]) { seen[t.speaker.key] = t.speaker.label; order.push(t.speaker.key); refs[t.speaker.key] = t.speaker; }
    });
    var sig = order.join('|');
    if (group.dataset.sig === sig) return;
    group.dataset.sig = sig;
    clear(group);
    order.forEach(function (k) {
      group.appendChild(toggleBtn('speaker', k, seen[k], null, (refs[k].unnamed ? h('span', { class: 'avi' }, ic('person')) : h('span', { class: 'avi', text: initialsFor(refs[k]) }))));
    });
    $('tg-sep-1').hidden = order.length === 0;
    if (state.filters.speaker && !seen[state.filters.speaker]) state.filters.speaker = '';
    syncToggles();
  }

  function filtersActive() { var f = state.filters; return !!(f.speaker || f.verdict || f.type || f.q.trim()); }

  function clearFilters() {
    state.filters = { speaker: '', verdict: '', type: '', q: '' };
    $('q').value = '';
    syncToggles();
    renderLog(0, true);
  }

  function updateFilterStatus() {
    var p = state.projection;
    var label = '';
    if (state.filters.speaker) {
      p.turns.forEach(function (t) { if (t.speaker.key === state.filters.speaker) label = t.speaker.label; });
    }
    var text = p ? C.filterStatus(state.filters, { speakerLabel: label, shown: lastShown, total: p.counts.utterances }) : '';
    $('fstatus').textContent = [state.note, text].filter(Boolean).join(' · ');
  }

  // The toggle row sits in the sidebar on a wide screen and, sticky, in the log column on a phone.
  var wide = window.matchMedia ? window.matchMedia('(min-width: 920px)') : null;
  function placeBar() {
    var bar = $('tbar');
    if (!wide || wide.matches) {
      if (bar.parentNode !== $('tbar-side')) $('tbar-side').appendChild(bar);
    } else if (bar.parentNode !== document.querySelector('.col')) {
      document.querySelector('.col').insertBefore(bar, $('log'));
    }
  }

  function wireControls() {
    var debounce;
    $('q').addEventListener('input', function () {
      clearTimeout(debounce);
      debounce = setTimeout(function () { state.filters.q = $('q').value; state.note = ''; renderLog(0, true); }, 150);
    });
    $('jump-go').addEventListener('click', doJump);
    $('jump').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); doJump(); } });
    $('f-session').addEventListener('change', function () {
      location.search = '?session=' + encodeURIComponent(this.value);
    });
    $('new-pill').addEventListener('click', scrollToBottom);
    $('help-close').addEventListener('click', function () { $('help').hidden = true; });
    window.addEventListener('hashchange', onHash);
    window.addEventListener('scroll', function () { if (state.unseen && nearBottom()) { state.unseen = 0; showPill(); } }, { passive: true });
    if (wide) {
      if (wide.addEventListener) wide.addEventListener('change', placeBar); else if (wide.addListener) wide.addListener(placeBar);
    }
    document.addEventListener('click', onHelpClick);
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      Array.prototype.forEach.call(document.querySelectorAll('.hw.open'), closeHelp);
      var a = document.activeElement;
      if (a && a.closest && a.closest('.hw')) a.blur();
    });
    if (MODE === 'operator') document.addEventListener('keydown', onKey);
  }

  function doJump() {
    var want = C.parseJump($('jump').value);
    if (want === null) { $('jump').setAttribute('aria-invalid', 'true'); return; }
    $('jump').removeAttribute('aria-invalid');
    if (want.kind === 'card') jumpToCard(want.n); else jumpTo(want.sec);
  }

  function clearTarget() {
    Array.prototype.forEach.call(document.querySelectorAll('.is-target'), function (n) { n.classList.remove('is-target'); });
    state.targetCard = null;
  }

  function jumpTo(sec) {
    if (!state.projection) return;
    showView('log');
    clearTarget();
    var id = C.utteranceAt(state.projection.turns, sec);
    if (!id) return;
    var el = $('u-' + id);
    if (!el) { // hidden by a filter: drop the filters and look again
      state.note = '';
      clearFilters();
      el = $('u-' + id);
    }
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  }

  /**
   * Go to card N (the number chat uses). A number can be missing from the sequence — a card
   * withdrawn before air never gets one on the public page — so a miss is not an error: it
   * says so, quietly, in the status line, and keeps looking as new lines arrive.
   */
  function jumpToCard(n) {
    if (!state.projection) { state.wantCard = n; return; }
    showView('log');
    clearTarget();
    var el = $('card-' + n);
    if (!el && filtersActive()) { state.note = ''; clearFilters(); el = $('card-' + n); }
    if (!el) {
      state.wantCard = n;
      var open = MODE !== 'export' && state.live && !state.projection.ended;
      state.note = 'No card #' + n + ' in this log' + (open ? ' yet' : '');
      updateFilterStatus();
      return;
    }
    state.wantCard = null;
    state.note = '';
    state.targetCard = n;
    el.classList.add('is-target');
    updateFilterStatus();
    el.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
    el.focus({ preventScroll: true });
  }

  function onHash() {
    var want = C.parseHash(location.hash);
    if (want && want.kind === 'method') {
      showView('method');
      var at = want.anchor ? document.getElementById(want.anchor) : null;
      if (at) at.scrollIntoView({ block: 'start' });
      return;
    }
    showView('log');
    if (!want || !state.projection) return;
    if (want.kind === 'time') jumpTo(want.sec);
    else if (want.kind === 'card') jumpToCard(want.n);
  }

  function showView(which) {
    $('view-log').hidden = which !== 'log';
    $('view-method').hidden = which !== 'method';
    if (MODE === 'export') { $('nav-log').hidden = which === 'log'; $('nav-method').hidden = which === 'method'; }
  }

  // ── Status line ────────────────────────────────────────────────────────────

  function setLive(st, text) {
    var el = $('live');
    el.dataset.state = st;
    $('live-text').textContent = text;
  }

  function updateStatus() {
    var p = state.projection;
    var el = $('status');
    var parts = [];
    var st = 'static';
    var pill = ['static', 'Saved'];
    var upto = null;
    if (p && p.turns.length) {
      var lastTurn = p.turns[p.turns.length - 1];
      upto = lastTurn.utterances[lastTurn.utterances.length - 1].media_ts_end;
    }
    if (MODE === 'export') {
      parts.push('Read-only copy' + (exportData.exported_at ? ' saved ' + exportData.exported_at.slice(0, 10) : ''));
      if (!p.ended) parts.push('saved while the debate was still running — it may be incomplete');
      pill = ['static', 'Saved copy'];
    } else if (!state.live) {
      parts.push('Saved session — not live');
    } else if (state.connection === 'down') {
      st = 'down'; parts.push('Reconnecting…');
      pill = ['down', 'Reconnecting'];
    } else if (state.connection === 'live') {
      st = p && p.ended ? 'static' : 'live';
      parts.push(p && p.ended ? 'Debate ended' : 'Live');
      pill = p && p.ended ? ['static', 'Ended'] : ['live', 'Live'];
      if (MODE === 'public' && state.delayS !== null && !(p && p.ended)) {
        var asOf = p && p.started_at ? C.asOfMedia(p.started_at, Date.now() + state.serverOffsetMs, state.delayS) : null;
        parts.push(asOf !== null && asOf >= 0 ? 'in step with the broadcast, up to ' + C.fmtTs(asOf) : 'waiting for the broadcast to reach the first words');
        if (asOf !== null && asOf >= 0 && !(p && p.ended)) pill[1] = 'Live · ' + C.fmtTs(asOf);
      } else if (MODE === 'operator') {
        parts.push('everything shows immediately');
        if (upto !== null && !(p && p.ended)) pill[1] = 'Live · ' + C.fmtTs(upto);
      }
    } else {
      parts.push('Connecting…');
      pill = ['connecting', 'Connecting'];
    }
    if (p) parts.push(p.counts.utterances + ' lines · ' + p.counts.rated + ' rated');
    el.dataset.state = st;
    el.textContent = parts.join(' · ');
    if (state.connection !== 'error') setLive(pill[0], pill[1]);

    var foot = $('foot-note');
    if (foot && !foot.dataset.done) {
      foot.dataset.done = '1';
      foot.textContent = 'Ratings are produced by AI language models reading retrieved web sources. They can be wrong, and a claim with no rating has not been found true or false. ' +
        (MODE === 'public' && state.delayS !== null ? 'This page is held back ' + state.delayS + ' seconds so it never runs ahead of the broadcast. ' : '') +
        'How this works, and every correction, is on the "How this works" page.';
    }
  }

  // ── Transcript ─────────────────────────────────────────────────────────────

  /**
   * Draw the turns. With no filters active and `from` > 0 only the tail from that
   * turn is redrawn (a live append, or a verdict landing on the latest turn); any
   * filter change, or a snapshot, redraws everything.
   */
  function renderLog(from, force) {
    var p = state.projection;
    var list = $('log');
    // A live patch can redraw the very card whose note is being typed in. Carry the
    // text and the caret across so a keystroke is never lost to an update.
    var keep = null;
    var focused = document.activeElement;
    if (focused && focused.tagName === 'TEXTAREA') {
      var box = focused.closest('[data-review]');
      if (box) keep = { id: box.dataset.review, value: focused.value, from: focused.selectionStart, to: focused.selectionEnd };
    }
    var active = filtersActive();
    var turns = C.filterTurns(p.turns, state.filters);
    var partial = !force && !active && !filtersActiveLast && from > 0 && from <= rendered.length;
    filtersActiveLast = active;

    indexClaims(p);

    if (partial) {
      while (rendered.length > from) {
        var gone = rendered.pop();
        var node = list.querySelector('[data-tid="' + cssEscape(gone) + '"]');
        if (node) node.remove();
      }
      forgetCardsFrom(from);
    } else {
      clear(list);
      rendered = [];
      cardByClaim = {};
    }

    var words = state.filters.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    var start = partial ? from : 0;
    var frag = document.createDocumentFragment();
    for (var i = start; i < turns.length; i++) {
      frag.appendChild(turnEl(turns[i], words));
      rendered.push(turns[i].id);
    }
    list.appendChild(frag);

    lastShown = turns.reduce(function (a, t) { return a + t.utterances.length; }, 0);
    updateFilterStatus();
    var empty = $('empty');
    empty.hidden = turns.length > 0;
    clear(empty);
    if (turns.length === 0) {
      if (p.counts.utterances > 0) empty.appendChild(ic('filter'));
      empty.appendChild(document.createTextNode(p.counts.utterances === 0
        ? (MODE === 'public' ? 'Nothing has reached the broadcast yet. This page fills in as the debate does.' : 'No lines yet.')
        : 'No matches'));
    }
    if (state.focus.claimId && cardByClaim[state.focus.claimId]) cardByClaim[state.focus.claimId].card.classList.add('focused');
    if (state.targetCard !== null) { var t = $('card-' + state.targetCard); if (t) t.classList.add('is-target'); }
    if (keep && cardByClaim[keep.id]) {
      var ta = cardByClaim[keep.id].card.querySelector('textarea');
      if (ta) { ta.value = keep.value; ta.focus(); ta.setSelectionRange(keep.from, keep.to); }
    }
  }

  function cssEscape(s) { return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/"/g, '\\"'); }

  function forgetCardsFrom(from) {
    // Cards in redrawn turns are rebuilt; drop stale references so keyboard nav
    // never lands on a detached node.
    var live = {};
    Array.prototype.forEach.call($('log').querySelectorAll('[data-claim]'), function (n) { live[n.dataset.claim] = true; });
    Object.keys(cardByClaim).forEach(function (k) { if (!live[k]) delete cardByClaim[k]; });
  }

  /** Which rating colours the bar beside each line that a claim was drawn from. */
  function indexClaims(p) {
    claimSlug = {};
    p.turns.forEach(function (t) {
      t.utterances.forEach(function (u) {
        u.items.forEach(function (i) {
          if (i.kind === 'verdict') claimSlug[i.id] = ratingSlug(i);
        });
      });
    });
  }

  function ratingSlug(item) {
    if (item.status === 'retracted') return 'ret';
    if (item.status !== 'corrected' && item.panel && item.panel.outcome === 'split') return 'split';
    return C.VERDICT_SLUG[item.verdict] || 'ret';
  }

  function turnEl(turn, words) {
    var utts = h('ol', { class: 'utts' });
    turn.utterances.forEach(function (u) { utts.appendChild(uttEl(u, words)); });
    var ent = rosterEntry(turn.speaker);
    return h('li', { class: 'turn' + (ent && ent.role === 'moderator' ? ' mod' : ''), data: { tid: turn.id } },
      h('div', { class: 'turn-head' },
        avatar(turn.speaker),
        h('h2', { class: turn.speaker.off_roster ? 'off-roster' : '', text: turn.speaker.label }),
        h('span', { class: 'grow' }),
        h('span', { class: 'tm' }, ic('clock'), C.fmtTs(turn.media_ts_start) + '–' + C.fmtTs(turn.media_ts_end))),
      utts);
  }

  function uttEl(u, words) {
    var text = h('span', { class: 'utt-text' + (u.unreliable ? ' unreliable' : '') });
    textNodes(u, words).forEach(function (n) { text.appendChild(n); });
    var slug = null;
    for (var k = 0; k < u.claim_ids.length && !slug; k++) slug = claimSlug[u.claim_ids[k]] || null;
    var li = h('li', { class: 'utt' + (u.claim_ids.length ? ' in-claim' : ''), id: 'u-' + u.id, data: { v: slug } },
      h('div', { class: 'utt-line' },
        h('button', {
          class: 'ts', type: 'button', text: C.fmtTs(u.media_ts_start),
          title: 'Link to this moment', 'aria-label': 'Time ' + C.fmtTs(u.media_ts_start) + ', link to this moment',
          onclick: function () { history.replaceState(null, '', '#t=' + C.fmtTs(u.media_ts_start)); },
        }),
        text,
        u.unreliable ? h('span', { class: 'unreliable-flag', text: ' (the transcription here was unclear)' }) : null));
    if (u.items.length) {
      var items = h('ol', { class: 'items' });
      u.items.forEach(function (it) { var el = itemEl(it); if (el) items.appendChild(h('li', null, el)); });
      li.appendChild(items);
    }
    return li;
  }

  /** The utterance as text nodes: search hits marked, or low-confidence spans dotted. */
  function textNodes(u, words) {
    var t = u.text;
    if (words.length) {
      var lower = t.toLowerCase();
      var marks = [];
      words.forEach(function (w) {
        var at = 0;
        for (;;) { var i = lower.indexOf(w, at); if (i === -1) break; marks.push([i, i + w.length]); at = i + w.length; }
      });
      return segments(t, mergeRanges(marks), function (s) { return h('mark', { text: s }); });
    }
    if (u.low_confidence_spans && u.low_confidence_spans.length) {
      return segments(t, mergeRanges(u.low_confidence_spans.map(function (s) { return [s.start, s.end]; })),
        function (s) { return h('span', { class: 'lowconf', title: 'The speech recogniser was unsure of this word', text: s }); });
    }
    return [document.createTextNode(t)];
  }

  function mergeRanges(r) {
    r.sort(function (a, b) { return a[0] - b[0]; });
    var out = [];
    r.forEach(function (x) {
      var last = out[out.length - 1];
      if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]); else out.push([x[0], x[1]]);
    });
    return out;
  }

  function segments(t, ranges, wrap) {
    var out = [];
    var at = 0;
    ranges.forEach(function (r) {
      var a = Math.max(r[0], at), b = Math.min(r[1], t.length);
      if (b <= a) return;
      if (a > at) out.push(document.createTextNode(t.slice(at, a)));
      out.push(wrap(t.slice(a, b)));
      at = b;
    });
    if (at < t.length) out.push(document.createTextNode(t.slice(at)));
    return out;
  }

  // ── Items ──────────────────────────────────────────────────────────────────

  function itemEl(item) {
    switch (item.kind) {
      case 'verdict': return verdictCard(item);
      case 'rhetoric': return rhetoricCard(item);
      case 'context': return contextCard(item);
      case 'unrated': return unratedCard(item);
      default: return null;
    }
  }

  // Shared pieces ------------------------------------------------------------

  /** The rating sticker: verdict glyph + the fixed word. `cls` may add 'prov' or 'old'. */
  function stamp(verdict, cls) {
    var split = verdict === 'SPLIT';
    var slug = split ? 'split' : C.VERDICT_SLUG[verdict];
    return h('span', { class: 'stamp' + (cls ? ' ' + cls : ''), data: { v: slug } }, ic('verdict-' + slug), split ? 'SPLIT' : verdict);
  }

  function retractedStamp(r) {
    var before = r && r.aired === false && MODE === 'operator';
    return h('span', { class: 'stamp ret' }, ic('pull'), before ? 'Withdrawn before air' : 'Retracted');
  }

  function cardChip(item) {
    if (item.card_number === null || item.card_number === undefined) return null;
    return h('a', {
      class: 'num', href: '#card-' + item.card_number,
      title: 'The card number viewers saw. Type !sources ' + item.card_number + ' in chat for its sources.',
      'aria-label': 'Card ' + item.card_number + ', link to this card',
    }, ic('chat'), '#' + item.card_number);
  }

  function clockChip(sec, label) {
    return h('span', { class: 'tm', title: label || null }, ic('clock'), C.fmtTs(sec));
  }

  /** "said again ×N": the claim was extracted again later and not re-checked. */
  function againChip(item) {
    if (!item.said_again || !item.said_again.count) return null;
    return h('span', { class: 'tm', title: 'Said again and not re-checked' }, 'said again ×' + item.said_again.count);
  }

  /** The (?) text for it: when each repeat was heard. */
  function againPop(item) {
    if (!item.said_again || !item.said_again.count) return [];
    var n = item.said_again.count;
    return [kicker('Said again'),
      h('p', { text: 'Said ' + (n === 1 ? 'once more' : n + ' more times') + ' and not checked again, at ' +
        item.said_again.at.map(function (t) { return C.fmtTs(t); }).join(', ') + '.' })];
  }

  function sourceChips(sources) {
    var list = (sources || []).filter(function (s) { return s && (s.url || s.publisher); });
    if (!list.length) return null;
    var box = h('div', { class: 'schips' });
    list.forEach(function (s) {
      var href = C.safeHref(s.url);
      var name = s.publisher || C.hostOf(s.url) || 'Source';
      var label = name + (s.title ? ': ' + s.title : '');
      if (href) {
        box.appendChild(h('a', { class: 'schip', href: href, target: '_blank', rel: 'noopener noreferrer', title: label, 'aria-label': label + ' (opens in a new tab)' },
          pmark(s.url, name), h('span', { text: name })));
      } else {
        box.appendChild(h('span', { class: 'schip nolink', title: label }, pmark('', name), h('span', { text: name })));
      }
    });
    return box;
  }

  /** The source the receipt slip shows: the first with a quote. */
  function receiptSource(sources) {
    var s = null;
    (sources || []).forEach(function (x) { if (!s && x && x.quote) s = x; });
    return s;
  }

  /**
   * The receipt: a source's own words, with the one figure it shares with the claim marked. A
   * headline (`quote_is_title`) is set as one: upright, no quote marks, a fixed Headline tag. Why
   * that matters is behind the (?), never on the card.
   */
  function slip(sources) {
    var s = receiptSource(sources);
    if (!s) return null;
    var headline = !!s.quote_is_title;
    var name = s.publisher || C.hostOf(s.url) || 'Source';
    var parts = C.quoteParts(s.quote, s.quote_highlight);
    var body = h('blockquote', null, headline ? null : h('span', { class: 'qm', text: '“' }));
    if (parts) {
      body.appendChild(document.createTextNode(parts.before));
      body.appendChild(h('mark', { text: parts.mark }));
      body.appendChild(document.createTextNode(parts.after));
    } else {
      body.appendChild(document.createTextNode(s.quote));
    }
    if (!headline) body.appendChild(h('span', { class: 'qm', text: '”' }));
    return h('figure', { class: 'slip' + (headline ? ' headline' : '') },
      h('div', { class: 'slip-h' }, pmark(s.url, name), h('b', { text: name }),
        headline ? h('span', { class: 'hl-tag', text: 'Headline' }) : null,
        s.published ? h('time', { text: s.published }) : null),
      body);
  }

  function confidenceRow(item, numeric) {
    if (!item.confidence_label) return null;
    var level = C.CONFIDENCE_LEVEL[item.confidence_label] || 1;
    var word = C.CONFIDENCE_TEXT[item.confidence_label] || item.confidence_label;
    return h('div', { class: 'pr' }, ic('meter-' + level), h('span', { text: word }),
      numeric && item.confidence !== null && item.confidence !== undefined ? h('span', { class: 'sm', text: '· ' + item.confidence.toFixed(2) }) : null);
  }

  function retractionText(r) {
    if (r.how === 'correction') return 'Corrected: this could not be verified after all.';
    if (r.how === 'kill') return r.aired ? 'Cleared from the screen.' : 'Never shown: ratings were switched off.';
    if (!r.aired) return 'Withdrawn before it reached the screen.';
    var secs = r.aired_duration_s !== null && r.aired_duration_s !== undefined ? ' after ' + Math.max(1, Math.round(r.aired_duration_s)) + ' seconds' : '';
    return 'Taken down' + secs + '.';
  }

  function kicker(text) { return h('div', { class: 'k', text: text }); }

  /** A link into the methodology page's glossary: in-page in the export, the page itself otherwise. */
  function glossaryLink(anchor, text) {
    return h('p', { class: 'gloss' }, h('a', { href: (MODE === 'export' ? '#' : '/log/methodology.html#') + anchor, text: text }));
  }

  // Rated claim -------------------------------------------------------------

  function verdictPop(item, retracted, corrected, split) {
    var out = [];
    if (!retracted) out.push(confidenceRow(item, MODE === 'operator'));
    if (retracted) {
      out.push(h('div', { class: 'pr' }, ic('pull'), h('span', { text: item.retraction ? retractionText(item.retraction) : 'Retracted.' })));
      if (item.verdict || item.original_verdict) {
        var was = item.original_verdict || item.verdict;
        out.push(h('p', { text: 'It had been rated ' + (C.VERDICT_LABEL[was] || was) + '.' }));
      }
      if (MODE === 'operator' && item.retraction && (item.retraction.reason_code || item.retraction.note)) {
        out.push(h('p', { text: 'Operator note: ' + [item.retraction.reason_code, item.retraction.note].filter(Boolean).join(' — ') }));
      }
      if (item.retraction && item.retraction.how === 'correction' && item.correction) out.push(h('p', { text: item.correction.explanation }));
      if (item.explanation) { out.push(kicker('What it said')); out.push(h('p', { text: item.explanation })); }
    } else if (corrected) {
      var c = item.correction;
      out.push(h('p', { text: 'Correction by ' + (c.corrected_by === 'producer' ? 'the producer' : 'the system') + ' at ' + C.fmtTs(c.media_ts) +
        ': first rated ' + (C.VERDICT_LABEL[c.from_verdict] || c.from_verdict) + ', now ' + (C.VERDICT_LABEL[c.to_verdict] || c.to_verdict) + '.' }));
      out.push(h('p', { text: c.explanation }));
      if (item.explanation) { out.push(kicker('The original check')); out.push(h('p', { text: item.explanation })); }
    } else {
      if (item.provisional) out.push(h('p', { text: 'Provisional: the check was less certain than usual. Read it as a lead, not a finding.' }));
      if (item.explanation) out.push(h('p', { text: item.explanation }));
    }
    if (!retracted && item.panel) {
      var lenses = C.lensList(item.panel);
      var showLenses = lenses.length && (split || MODE === 'operator' || item.panel.outcome !== 'unanimous');
      if (showLenses) {
        out.push(kicker(C.PANEL_TEXT[item.panel.outcome] || item.panel.outcome));
        if (split && item.verdict) out.push(h('p', { text: 'Final rating: ' + (C.VERDICT_LABEL[item.verdict] || item.verdict) + '.' }));
        var ul = h('ul', { class: 'lv' });
        lenses.forEach(function (l) {
          var slug = C.VERDICT_SLUG[l.verdict];
          ul.appendChild(h('li', null,
            slug ? h('span', { class: 'pip', data: { v: slug } }, ic('verdict-' + slug, 'ol')) : null,
            h('b', { text: l.name }), h('span', { class: 'v', text: C.VERDICT_LABEL[l.verdict] || l.verdict })));
        });
        out.push(ul);
      }
    }
    if (item.prior_check && item.prior_check.publisher) {
      var pc = item.prior_check;
      out.push(kicker('Previously fact-checked'));
      out.push(h('p', { text: pc.publisher + ': “' + pc.rating + '”' + (pc.review_date ? ' (' + String(pc.review_date).slice(0, 10) + ')' : '') +
        (pc.stale ? '. An older review; the facts may have changed.' : '.') }));
    }
    var shownSource = retracted ? null : receiptSource(corrected && item.correction.sources && item.correction.sources.length ? item.correction.sources : item.sources);
    if (shownSource && shownSource.quote_is_title) {
      out.push(kicker('Headline'));
      out.push(h('p', { text: 'The words on the slip are the source’s headline, not a passage from the article. Open the source to read what the article says in full.' }));
    }
    var notes = srcNotes(corrected ? (item.correction.sources || []).concat(item.sources || []) : item.sources);
    if (notes) { out.push(kicker('From the sources')); out.push(notes); }
    out.push(item.prior_check && item.prior_check.publisher
      ? glossaryLink('glossary-publishers', 'How other fact-checkers’ ratings compare with ours')
      : glossaryLink('glossary', 'Glossary: what the ratings and terms mean'));
    return out;
  }

  /** Passages the sources gave, for the (?) — the slip already carries the quote. */
  function srcNotes(sources) {
    var rows = (sources || []).filter(function (s) { return s && (s.snippet || s.title); });
    if (!rows.length) return null;
    var ul = h('ul', { class: 'srcs' });
    rows.forEach(function (s) {
      ul.appendChild(h('li', null, h('b', { text: s.publisher || C.hostOf(s.url) || 'Source' }), s.title ? ': ' + s.title : '',
        s.snippet ? h('div', null, h('q', { text: s.snippet })) : null));
    });
    return ul;
  }

  function verdictCard(item) {
    var retracted = item.status === 'retracted';
    var corrected = item.status === 'corrected' && !!item.correction;
    var split = !retracted && !corrected && !!item.panel && item.panel.outcome === 'split';
    var prov = !!item.provisional && !retracted;
    var slug = retracted ? 'ret' : split ? 'split' : (C.VERDICT_SLUG[item.verdict] || 'ret');

    var head = h('div', { class: 'ih' });
    if (retracted) {
      head.appendChild(retractedStamp(item.retraction));
    } else if (corrected) {
      head.appendChild(stamp(item.correction.from_verdict, 'old'));
      head.appendChild(h('span', { class: 'arrow' }, ic('arrow')));
      head.appendChild(stamp(item.verdict));
    } else {
      head.appendChild(stamp(split ? 'SPLIT' : item.verdict, prov ? 'prov' : ''));
    }
    head.appendChild(h('span', { class: 'label', text: item.claim_label }));
    append(head, cardChip(item));
    append(head, againChip(item));
    head.appendChild(helpEl('Why this rating', verdictPop(item, retracted, corrected, split).concat(againPop(item), [unnamedPop(item.speaker)])));

    var card = h('div', {
      class: 'item verdict' + (retracted ? ' retracted' : '') + (prov ? ' prov' : ''),
      id: item.card_number !== null && item.card_number !== undefined ? 'card-' + item.card_number : null,
      data: { claim: item.id, v: slug }, tabindex: '-1',
    }, head);

    if (split) {
      var tiles = h('div', { class: 'ib', role: 'group', 'aria-label': 'The three checks' });
      C.lensList(item.panel).forEach(function (l) {
        var s = C.VERDICT_SLUG[l.verdict];
        if (s) tiles.appendChild(h('span', { class: 'tile', data: { v: s }, title: l.name + ': ' + (C.VERDICT_LABEL[l.verdict] || l.verdict) }, ic('verdict-' + s, 'ol')));
      });
      card.appendChild(tiles);
    }

    var facts = h('div', { class: 'ib' });
    if (item.prior_check && item.prior_check.publisher) {
      var pc = item.prior_check;
      var href = C.safeHref(pc.url);
      var inner = [pmark(pc.url, pc.publisher), h('span', { class: 'rating', text: '“' + pc.rating + '”' }), pc.stale ? ic('stale') : null];
      var title = 'Previously fact-checked by ' + pc.publisher;
      facts.appendChild(href
        ? h.apply(null, ['a', { class: 'prior' + (pc.stale ? ' stale' : ''), href: href, target: '_blank', rel: 'noopener noreferrer', title: title, 'aria-label': title + ': ' + pc.rating + ' (opens in a new tab)' }].concat(inner))
        : h.apply(null, ['span', { class: 'prior' + (pc.stale ? ' stale' : ''), title: title }].concat(inner)));
    }
    if (prov) facts.appendChild(h('span', { class: 'provtag' }, ic('meter-1'), 'Provisional'));
    append(facts, unnamedChip(item.speaker));
    if (corrected) {
      var by = item.correction.corrected_by === 'producer';
      facts.appendChild(h('span', { class: 'gl', title: by ? 'Corrected by the producer' : 'Caught by our own recheck' }, ic(by ? 'person' : 'gear'), C.fmtTs(item.correction.media_ts)));
    }
    if (retracted && item.retraction) facts.appendChild(clockChip(item.retraction.media_ts, 'When it was taken down'));
    if (facts.firstChild) card.appendChild(facts);

    var shown = corrected && item.correction.sources && item.correction.sources.length ? item.correction.sources : item.sources;
    if (!retracted) append(card, slip(shown));
    append(card, sourceChips(shown));

    if (MODE === 'operator' && !retracted) {
      card.appendChild(reviewEl(item));
      cardByClaim[item.id] = { card: card, item: item };
      card.addEventListener('focusin', function () { setFocus(item.id, false); });
    } else if (MODE !== 'export') {
      cardByClaim[item.id] = { card: card, item: item };
    }
    return card;
  }

  // Observation (rhetoric) ---------------------------------------------------

  function rhetoricCard(item) {
    var retracted = item.status === 'retracted';
    var prov = !!item.provisional && !retracted;
    var span = !!(item.quoted_span || item.referent_span);

    var pop = [];
    if (!retracted) pop.push(confidenceRow(item, false));
    pop.push(kicker('Pattern'));
    pop.push(h('div', { class: 'pr' }, h('span', { text: C.TECHNIQUE_TEXT[item.technique] || item.technique })));
    pop.push(h('p', { text: item.summary }));
    if (prov) pop.push(h('p', { text: 'Provisional: read it as a lead, not a finding.' }));
    if (retracted && item.retraction) pop.push(h('p', { text: retractionText(item.retraction) }));
    pop.push(h('p', { text: 'An automated reading of how the argument is made. It is not a fact-check, and it has not been measured for accuracy.' }));
    pop.push(unnamedPop(item.speaker));

    var head = h('div', { class: 'ih' },
      h('span', { class: 'gl round', title: 'Observation' }, ic(span ? 'eye' : 'rate')),
      h('span', { class: 'who' }, avatar(item.speaker), h('span', { text: item.speaker.label })),
      unnamedChip(item.speaker),
      retracted ? h('span', { class: 'stamp ret' }, ic('pull'), 'Retracted') : null,
      prov ? h('span', { class: 'provtag' }, ic('meter-1'), 'Provisional') : null,
      helpEl('About this observation', pop));
    var card = h('div', { class: 'item obs' + (retracted ? ' retracted' : '') }, head);

    var sides = [];
    if (item.quoted_span) sides.push({ span: item.quoted_span, who: item.speaker });
    if (item.referent_span) sides.push({ span: item.referent_span, who: item.target || item.speaker });
    if (sides.length === 2) {
      // Who said what is carried by position: the speaker listed first on the roster is on the left.
      sides.sort(function (a, b) { return rosterRank(a.who) - rosterRank(b.who) || a.span.media_ts - b.span.media_ts; });
    }
    if (sides.length) {
      var pair = h('div', { class: 'pair' });
      sides.forEach(function (sd, i) {
        if (i === 1) pair.appendChild(h('span', { class: 'neq', title: 'Does not match' }, ic('neq')));
        pair.appendChild(h('div', { class: 'rq' },
          h('div', { class: 'rl' }, avatar(sd.who), h('span', { text: sd.who.label }), h('span', { class: 'grow' }), jumpLink(sd.span.media_ts)),
          h('q', { text: sd.span.text })));
      });
      card.appendChild(pair);
    }
    return card;
  }

  function jumpLink(sec) {
    return h('button', { class: 'ts', type: 'button', text: C.fmtTs(sec), title: 'Jump to this moment', onclick: function () { jumpTo(sec); } });
  }

  // Background (context) -----------------------------------------------------

  function contextCard(item) {
    var retracted = item.status === 'retracted';
    var pop = [h('p', { text: item.headline }), h('p', { text: item.detail })];
    if (item.provisional && !retracted) pop.push(h('p', { text: 'Provisional: read it as a lead, not a finding.' }));
    if (retracted && item.retraction) pop.push(h('p', { text: retractionText(item.retraction) }));
    var srcs = srcNotes([item.source]);
    if (srcs) { pop.push(kicker('From the source')); pop.push(srcs); }

    var head = h('div', { class: 'ih' },
      h('span', { class: 'gl round', title: 'Background' }, ic('info')),
      item.subject ? h('span', { class: 'who' }, avatar(item.subject), h('span', { text: item.subject.label })) : null,
      retracted ? h('span', { class: 'stamp ret' }, ic('pull'), 'Retracted') : null,
      h('span', { class: 'grow' }),
      helpEl('About this background note', pop));
    var card = h('div', { class: 'item bg' + (retracted ? ' retracted' : '') }, head,
      h('div', { class: 'ctopic', text: item.topic }));
    var chips = sourceChips([item.source]);
    if (chips || item.source.published) {
      card.appendChild(h('div', { class: 'csrc' }, chips, item.source.published ? h('time', { text: item.source.published }) : null));
    }
    return card;
  }

  // Checked, not rated -------------------------------------------------------

  function unratedCard(item) {
    return h('div', { class: 'item unr' },
      h('div', { class: 'ih' },
        h('span', { class: 'unr-word' }, ic('help'), 'Not rated'),
        h('span', { class: 'grow' }),
        againChip(item),
        helpEl('Why this was not rated', [
          h('p', { text: item.reason }),
          item.claim ? kicker('The claim') : null,
          item.claim ? h('p', { text: '“' + item.claim + '”' }) : null,
        ].concat(againPop(item), [glossaryLink('glossary-terms', 'Glossary: why claims go unrated')]))));
  }

  // ── Review (operator) ──────────────────────────────────────────────────────

  var QUESTIONS = ['Right speaker?', 'Verdict correct?', 'Source supports it?'];

  function marksOf(id) {
    var g = state.grades[id];
    return g ? { speaker_ok: g.speaker_ok, verdict_ok: g.verdict_ok, source_ok: g.source_ok, note: g.note } :
      { speaker_ok: null, verdict_ok: null, source_ok: null, note: '' };
  }

  function reviewEl(item) {
    var box = h('div', { class: 'review', data: { review: item.id } });
    fillReview(box, item);
    return box;
  }

  function fillReview(box, item) {
    clear(box);
    var g = marksOf(item.id);
    var focused = state.focus.claimId === item.id;
    C.MARK_FIELDS.forEach(function (field, i) {
      var cur = g[field];
      var row = h('div', { class: 'review-row' },
        h('span', { class: 'review-q' + (focused && state.focus.cursor === i ? ' cursor' : ''), text: QUESTIONS[i] }),
        markBtn(item, field, true, cur === true),
        markBtn(item, field, false, cur === false));
      box.appendChild(row);
    });
    var note = h('textarea', { rows: '2', placeholder: 'Note (optional)', 'aria-label': 'Note on this claim', maxlength: '2000' });
    note.value = g.note;
    var saved = h('span', { class: 'saved', 'aria-live': 'polite' });
    var timer;
    note.addEventListener('input', function () {
      clearTimeout(timer);
      saved.textContent = '';
      timer = setTimeout(function () {
        var m = marksOf(item.id);
        m.note = note.value;
        saveGrade(item.id, m, saved);
      }, 600);
    });
    note.addEventListener('keydown', function (e) { if (e.key === 'Escape') note.blur(); });
    box.appendChild(note);
    box.appendChild(saved);
  }

  function markBtn(item, field, value, pressed) {
    return h('button', {
      class: 'mark ' + (value ? 'yes' : 'no'), type: 'button', 'aria-pressed': pressed ? 'true' : 'false',
      text: value ? 'Yes' : 'No',
      onclick: function () {
        var m = marksOf(item.id);
        m[field] = m[field] === value ? null : value;
        state.focus = { claimId: item.id, cursor: C.cursorFor(m) };
        saveGrade(item.id, m);
        highlightFocus();
      },
    });
  }

  function refreshReview(id) {
    var ref = cardByClaim[id];
    if (!ref) return;
    var box = ref.card.querySelector('[data-review]');
    if (!box) return;
    var active = document.activeElement;
    var keepNote = active && active.tagName === 'TEXTAREA' && box.contains(active);
    if (keepNote) return; // never rebuild under the cursor while typing a note
    // A rebuild would drop keyboard focus from the button just pressed; put it back.
    var buttons = Array.prototype.slice.call(box.querySelectorAll('button'));
    var at = active ? buttons.indexOf(active) : -1;
    fillReview(box, ref.item);
    if (at >= 0) { var again = box.querySelectorAll('button')[at]; if (again) again.focus(); }
  }

  function saveGrade(id, marks, savedEl) {
    state.grades[id] = marks;
    refreshReview(id);
    var q = state.sessionId ? '?session=' + encodeURIComponent(state.sessionId) : '';
    fetch('/log/api/grades/' + encodeURIComponent(id) + q, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(marks),
    }).then(function (r) {
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    }).then(function (data) {
      state.accuracy = data.accuracy;
      if (savedEl) savedEl.textContent = 'Saved';
      renderAccuracy();
    }).catch(function () {
      if (savedEl) savedEl.textContent = 'Not saved — is the server still running?';
      var ref = cardByClaim[id];
      var s = ref && ref.card.querySelector('.saved');
      if (s) s.textContent = 'Not saved — is the server still running?';
    });
  }

  function renderAccuracy() {
    var root = $('accuracy');
    if (MODE !== 'operator' || !state.accuracy) { root.hidden = true; return; }
    var a = state.accuracy;
    var min = a.min_graded_for_percentage || MIN_FOR_PCT;
    root.hidden = false;
    clear(root);
    root.appendChild(h('h2', { text: 'Your review so far' }));
    if (!a.overall.claims_graded) {
      root.appendChild(h('p', { class: 'meta', text: 'Nothing graded yet. Under each rated claim, mark whether the speaker, the verdict and the source were right. Press ? for the keys.' }));
      return;
    }
    root.appendChild(h('p', { class: 'meta', text: a.overall.claims_graded + ' of ' + a.claims_total + ' rated claims graded. Percentages appear once a column has ' + min + ' graded marks.' }));
    var table = h('table', { class: 'acc' },
      h('thead', null, h('tr', null, h('th', { text: '' }), h('th', { text: 'Claims' }), h('th', { text: 'Right speaker' }), h('th', { text: 'Verdict correct' }), h('th', { text: 'Source supports it' }))));
    var body = h('tbody');
    function row(label, b) {
      body.appendChild(h('tr', null, h('th', { scope: 'row', text: label }), h('td', { text: String(b.claims_graded) }),
        h('td', { text: C.tallyText(b.speaker, min) }), h('td', { text: C.tallyText(b.verdict, min) }), h('td', { text: C.tallyText(b.source, min) })));
    }
    row('All speakers', a.overall);
    a.by_speaker.forEach(function (s) { row(s.label, s); });
    table.appendChild(body);
    root.appendChild(table);
  }

  // ── Keyboard review ────────────────────────────────────────────────────────

  function visibleClaims() {
    return C.ratedItems(C.filterTurns(state.projection.turns, state.filters)).filter(function (i) { return i.status !== 'retracted' && cardByClaim[i.id]; });
  }

  function setFocus(id, scroll) {
    if (state.focus.claimId === id && !scroll) return;
    var prev = state.focus.claimId;
    state.focus = { claimId: id, cursor: C.cursorFor(marksOf(id)) };
    highlightFocus();
    if (prev && prev !== id) refreshReview(prev);
    refreshReview(id);
    if (scroll && cardByClaim[id]) cardByClaim[id].card.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
  }

  function highlightFocus() {
    Object.keys(cardByClaim).forEach(function (k) { cardByClaim[k].card.classList.toggle('focused', k === state.focus.claimId); });
    if (state.focus.claimId) refreshReview(state.focus.claimId);
  }

  function step(dir) {
    var list = visibleClaims();
    if (!list.length) return;
    var idx = -1;
    list.forEach(function (c, i) { if (c.id === state.focus.claimId) idx = i; });
    var next;
    if (idx === -1) {
      next = dir > 0 ? list.filter(function (c) { return C.cursorFor(marksOf(c.id)) < 3; })[0] || list[0] : list[list.length - 1];
    } else {
      next = list[Math.max(0, Math.min(list.length - 1, idx + dir))];
    }
    setFocus(next.id, true);
  }

  function op(fn) {
    var id = state.focus.claimId;
    if (!id) { step(1); return; }
    var r = fn(marksOf(id), state.focus.cursor);
    state.focus.cursor = r.cursor;
    saveGrade(id, r.marks);
    highlightFocus();
    if (r.cursor >= 3) step(1);
  }

  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var t = e.target;
    var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
    if (e.key === 'Escape') { if (typing) t.blur(); $('help').hidden = true; return; }
    if (typing) return;
    switch (e.key) {
      case 'j': e.preventDefault(); step(1); break;
      case 'k': e.preventDefault(); step(-1); break;
      case 'y': e.preventDefault(); op(function (g, c) { return C.markAt(g, c, true); }); break;
      case 'n': e.preventDefault(); op(function (g, c) { return C.markAt(g, c, false); }); break;
      case 's': e.preventDefault(); op(C.skipAt); break;
      case 'a': e.preventDefault(); op(C.allYesFrom); break;
      case 'Backspace': e.preventDefault(); op(C.backAt); break;
      case 'e': {
        var ref = state.focus.claimId && cardByClaim[state.focus.claimId];
        var ta = ref && ref.card.querySelector('textarea');
        if (ta) { e.preventDefault(); ta.focus(); }
        break;
      }
      case '/': e.preventDefault(); $('q').focus(); break;
      case 'g': e.preventDefault(); $('jump').focus(); break;
      case '?': $('help').hidden = !$('help').hidden; break;
      default: break;
    }
  }

  boot();
})();
