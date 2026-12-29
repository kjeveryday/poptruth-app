/* ── PopTruth grading sheet — page ────────────────────────────────────────────
 *
 * Renders the sheet's data (the JSON in #sheet-data, written by
 * server/src/grading/sheet.ts) and keeps the grader's answers. Every string from the
 * record goes in with textContent; nothing from the record is ever parsed as HTML.
 *
 * Answers save to this browser's localStorage under the session id as they are made,
 * and leave the browser only through Export grades. The page works when storage is
 * blocked; it says so and asks for an export before closing.
 *
 * The pure parts (state, summary, keys) are in sheet-core.js.
 */
(function () {
  'use strict';

  var core = window.PopTruthSheetCore;
  var sheet = JSON.parse(document.getElementById('sheet-data').textContent);
  var STORE_KEY = 'poptruth-grades:' + sheet.session_id;
  var THEME_KEY = 'poptruth-grade-sheet-theme';
  var CONTEXT_BEFORE = 3;
  var CONTEXT_AFTER = 2;

  var state = core.emptyState(sheet.session_id);
  var storageOk = true;
  var changedSinceExport = false;
  var loadProblem = null;

  // ── DOM helpers ────────────────────────────────────────────────────────────

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'text') el.textContent = v;
        else if (k === 'class') el.className = v;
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

  function ratingClass(v) {
    return 'rating r-' + String(v || 'none').toLowerCase().replace(/\s+/g, '-');
  }

  function chip(text, cls, title) {
    return h('span', { class: 'chip' + (cls ? ' ' + cls : ''), text: text, title: title || null });
  }

  var linesById = {};
  sheet.lines.forEach(function (l) { linesById[l.id] = l; });
  var itemsById = {};
  sheet.items.forEach(function (i) { itemsById[i.id] = i; });

  // ── Storage ────────────────────────────────────────────────────────────────

  function load() {
    var raw = null;
    try {
      raw = window.localStorage.getItem(STORE_KEY);
    } catch (e) {
      storageOk = false;
      return;
    }
    if (!raw) return;
    try {
      state = core.readGrades(JSON.parse(raw), sheet).state;
    } catch (e) {
      loadProblem = 'Grades saved in this browser could not be read (' + e.message + '). Starting empty.';
    }
  }

  function persist() {
    changedSinceExport = true;
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(state));
      storageOk = true;
      setStatus('Saved in this browser ' + new Date().toLocaleTimeString(), 'ok');
    } catch (e) {
      storageOk = false;
      setStatus('Not saved: this browser blocks storage here. Export grades before closing.', 'warn');
    }
  }

  var statusEl = h('span', { class: 'save-status', role: 'status' });
  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = 'save-status ' + (kind || '');
  }

  // ── Theme ──────────────────────────────────────────────────────────────────

  var THEMES = ['auto', 'light', 'dark'];
  var theme = 'auto';
  try { theme = window.localStorage.getItem(THEME_KEY) || 'auto'; } catch (e) { /* default */ }
  if (THEMES.indexOf(theme) === -1) theme = 'auto';
  function applyTheme() {
    if (theme === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', theme);
    themeBtn.textContent = 'Theme: ' + theme;
  }
  var themeBtn = h('button', { type: 'button', class: 'btn' });
  themeBtn.addEventListener('click', function () {
    theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
    try { window.localStorage.setItem(THEME_KEY, theme); } catch (e) { /* per-viewer only */ }
    applyTheme();
  });

  // ── Navigation model ───────────────────────────────────────────────────────
  //
  // Every gradable thing in page order: rated and not-rated claims, then transcript
  // lines. `questions` are the answer groups the number keys drive.

  var nav = [];
  var navIndexById = {};
  var active = -1;
  var qIndex = 0;

  function register(entry) {
    navIndexById[entry.kind + ':' + entry.id] = nav.length;
    entry.el.addEventListener('mousedown', function () { setActive(navIndexById[entry.kind + ':' + entry.id], false); });
    entry.el.addEventListener('focusin', function () { setActive(navIndexById[entry.kind + ':' + entry.id], false); });
    nav.push(entry);
  }

  function setActive(i, scroll) {
    if (i < 0 || i >= nav.length) return;
    if (i !== active) {
      if (active >= 0) nav[active].el.classList.remove('active');
      active = i;
      qIndex = 0;
      nav[i].el.classList.add('active');
    }
    markQuestion();
    if (scroll) nav[i].el.scrollIntoView({ block: 'nearest' });
  }

  function markQuestion() {
    nav.forEach(function (n, i) {
      (n.questions || []).forEach(function (q, j) {
        q.el.classList.toggle('current', i === active && j === qIndex);
      });
    });
  }

  // ── Answer groups ──────────────────────────────────────────────────────────

  var ANSWER_LABEL = { yes: 'Yes', no: 'No', unsure: 'Unsure' };
  var ANSWER_KEY = { yes: '1', no: '2', unsure: '3' };
  var syncers = [];

  function answerGroup(group, id, q) {
    var buttons = {};
    var row = h('div', { class: 'q', role: 'group', 'aria-label': q.label }, h('span', { class: 'q-label', text: q.label }));
    var seg = h('span', { class: 'seg' });
    core.ANSWERS.forEach(function (a) {
      var b = h('button', { type: 'button', class: 'ans ans-' + a, 'aria-pressed': 'false', title: ANSWER_LABEL[a] + ' (' + ANSWER_KEY[a] + ')' },
        h('kbd', { text: ANSWER_KEY[a] }), ' ' + ANSWER_LABEL[a]);
      b.addEventListener('click', function () {
        var cur = (state[group][id] || {})[q.key];
        answer(group, id, q.key, cur === a ? null : a);
      });
      buttons[a] = b;
      seg.appendChild(b);
    });
    row.appendChild(seg);
    function sync() {
      var cur = (state[group][id] || {})[q.key];
      core.ANSWERS.forEach(function (a) { buttons[a].setAttribute('aria-pressed', cur === a ? 'true' : 'false'); });
      row.classList.toggle('answered', !!cur);
    }
    syncers.push(sync);
    return { el: row, key: q.key, sync: sync };
  }

  function selectField(group, id, key, label, options, blank) {
    var sel = h('select', { class: 'sel', 'data-role': key });
    sel.appendChild(h('option', { value: '', text: blank }));
    options.forEach(function (o) { sel.appendChild(h('option', { value: o.value, text: o.label })); });
    sel.addEventListener('change', function () { update(group, id, key, sel.value); });
    syncers.push(function () { sel.value = (state[group][id] || {})[key] || ''; });
    return h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), sel);
  }

  function commentField(group, id, placeholder) {
    var ta = h('textarea', { class: 'comment', rows: '2', 'data-role': 'comment', placeholder: placeholder, maxlength: '4000' });
    ta.addEventListener('input', function () { update(group, id, 'comment', ta.value); });
    syncers.push(function () {
      var v = (state[group][id] || {}).comment || '';
      if (ta.value !== v) ta.value = v;
    });
    return h('label', { class: 'field field-wide' }, h('span', { class: 'field-label', text: 'Comment' }), ta);
  }

  function update(group, id, key, value) {
    state = core.setField(state, group, id, key, value);
    persist();
    refresh(group, id);
  }

  function answer(group, id, key, value) {
    update(group, id, key, value);
    syncers.forEach(function (s) { s(); });
  }

  // ── Rendering: items ───────────────────────────────────────────────────────

  var progressEls = {};

  function contextBlock(item) {
    var idx = core.contextRange(sheet.lines, item.line_ids, CONTEXT_BEFORE, CONTEXT_AFTER);
    if (idx.length === 0) return h('p', { class: 'muted', text: 'No transcript line is linked to this claim.' });
    var ol = h('ol', { class: 'context' });
    idx.forEach(function (i) {
      var l = sheet.lines[i];
      var src = item.line_ids.indexOf(l.id) !== -1;
      ol.appendChild(h('li', { class: 'ctx' + (src ? ' src' : '') + (l.unreliable ? ' unreliable' : '') },
        h('a', { class: 'ts', href: '#ln-' + l.id, text: core.fmtTs(l.start), title: 'Show in the transcript' }),
        h('span', { class: 'spk', text: l.speaker.label, title: l.live_label ? 'Transcribed live as ' + l.live_label : null }),
        h('span', { class: 'txt', text: l.text })));
    });
    return ol;
  }

  function receipt(s) {
    var href = core.safeHref(s.url);
    var head = h('div', { class: 'rc-head' },
      h('span', { class: 'publisher', text: s.publisher }),
      href ? h('a', { class: 'rc-title', href: href, target: '_blank', rel: 'noopener noreferrer', text: s.title || href })
        : h('span', { class: 'rc-title', text: s.title || s.url }),
      s.published ? h('span', { class: 'muted', text: s.published }) : null);
    var flags = h('div', { class: 'flags' });
    if (s.quote && s.headline) flags.appendChild(chip('headline', 'f-headline', 'The quote is the source’s headline'));
    if (s.title_self_reported) flags.appendChild(chip('title_self_reported', 'f-warn', 'Headline reports the claimant asserting the claim, so it was not quoted'));
    if (s.self_reported) flags.appendChild(chip('self_reported', 'f-warn', 'Only reports what the claimant said, or is the claimant’s own'));
    if (s.interested) flags.appendChild(chip('interested', 'f-warn', 'Publisher has a stake in the race'));
    if (s.tier !== null) flags.appendChild(chip('tier ' + s.tier, '', 'Allowlist tier'));
    if (!s.quote) flags.appendChild(chip('no quote', 'f-quiet', 'No lens cited this source'));
    var li = h('li', { class: 'receipt' + (s.quote ? ' has-quote' : '') }, head, flags.childNodes.length ? flags : null);
    if (s.quote) li.appendChild(h('blockquote', { class: 'quote' + (s.headline ? ' is-headline' : ''), text: s.quote }));
    if (s.snippet) {
      li.appendChild(h('details', { class: 'excerpt' }, h('summary', { text: 'Excerpt the panel saw' }), h('p', { text: s.snippet })));
    }
    return li;
  }

  function statusChip(item) {
    if (item.status === 'corrected') return chip('corrected to ' + item.corrected_to, 'f-warn');
    if (item.status === 'retracted') return chip(item.aired ? 'retracted after airing' : 'vetoed before airing', 'f-warn');
    return null;
  }

  function verdictCard(item) {
    var progress = h('span', { class: 'progress' });
    progressEls[item.id] = progress;
    var lenses = h('div', { class: 'lenses' });
    Object.keys(item.lens_verdicts).forEach(function (k) {
      lenses.appendChild(h('span', { class: 'lens' }, h('span', { class: 'lens-name', text: k }), h('span', { class: ratingClass(item.lens_verdicts[k]) + ' small', text: item.lens_verdicts[k] })));
    });
    var explain = h('details', { class: 'explain', 'data-role': 'explanation' },
      h('summary', null, 'Panel explanation ', h('span', { class: 'tag', text: 'model-written' })),
      h('p', { text: item.explanation }));
    var receipts = h('ul', { class: 'receipts' });
    item.sources.forEach(function (s) { receipts.appendChild(receipt(s)); });

    var meta = [
      item.confidence_label ? item.confidence_label + (item.confidence !== null ? ' ' + item.confidence.toFixed(2) : '') : null,
      item.outcome,
      item.latency_s !== null ? item.latency_s.toFixed(1) + ' s line→verdict' : null,
      'aired ' + core.fmtTs(item.aired_at),
    ].filter(Boolean).join(' · ');

    var head = h('header', { class: 'item-head' },
      h('span', { class: 'kind', text: item.card_number !== null ? '#' + item.card_number : 'Rated' }),
      h('span', { class: 'ts', text: core.fmtTs(item.said_at) }),
      h('span', { class: 'spk', text: item.speaker.label }),
      item.aired_speaker ? chip('aired as ' + item.aired_speaker, 'f-warn', 'The verdict named this speaker when it was made; the log now shows the voice\u2019s final attribution') : null,
      h('span', { class: ratingClass(item.verdict), text: item.verdict }),
      statusChip(item),
      h('span', { class: 'meta', text: meta }),
      progress);

    var questions = core.VERDICT_QUESTIONS.map(function (q) { return answerGroup('verdicts', item.id, q); });
    var grade = h('div', { class: 'grade' });
    questions.forEach(function (q) { grade.appendChild(q.el); });
    grade.appendChild(h('div', { class: 'fields' },
      selectField('verdicts', item.id, 'correct_rating', 'Correct rating', core.RATINGS, '—'),
      selectField('verdicts', item.id, 'severity', 'Severity', core.SEVERITIES, '—')));
    grade.appendChild(commentField('verdicts', item.id, 'What is wrong, or anything worth noting'));

    var facts = h('div', { class: 'facts' },
      h('p', { class: 'claim' }, h('span', { class: 'label', text: 'Claim as extracted' }), h('span', { text: item.claim })),
      contextBlock(item),
      lenses,
      explain,
      h('h4', { class: 'sub', text: 'Receipts (' + item.sources.length + ')' }),
      item.sources.length ? receipts : h('p', { class: 'muted', text: 'No sources recorded.' }));

    var el = h('article', { class: 'item verdict', id: 'it-' + item.id, tabindex: '-1', 'data-id': item.id }, head, h('div', { class: 'item-body' }, facts, grade));
    register({ kind: 'verdict', id: item.id, el: el, questions: questions, group: 'verdicts' });
    return el;
  }

  function unratedCard(item) {
    var progress = h('span', { class: 'progress' });
    progressEls[item.id] = progress;
    var head = h('header', { class: 'item-head' },
      h('span', { class: 'kind', text: 'Not rated' }),
      h('span', { class: 'ts', text: core.fmtTs(item.said_at) }),
      h('span', { class: 'spk', text: item.speaker ? item.speaker.label : 'speaker unknown' }),
      chip(item.reason_code, 'f-reason'),
      item.prepared_verdict ? chip('prepared: ' + item.prepared_verdict, 'f-quiet') : null,
      item.said_again ? chip('said again ×' + item.said_again, 'f-quiet') : null,
      progress);
    var questions = core.UNRATED_QUESTIONS.map(function (q) { return answerGroup('unrated', item.id, q); });
    var grade = h('div', { class: 'grade' });
    questions.forEach(function (q) { grade.appendChild(q.el); });
    grade.appendChild(h('div', { class: 'fields' },
      selectField('unrated', item.id, 'should_be', 'Should have been', core.SHOULD_BE, '—')));
    grade.appendChild(commentField('unrated', item.id, 'Why, or what was missed'));
    var facts = h('div', { class: 'facts' },
      h('p', { class: 'claim' }, h('span', { class: 'label', text: 'Claim as extracted' }), h('span', { text: item.claim })),
      h('p', { class: 'reason', text: item.reason }),
      contextBlock(item));
    var el = h('article', { class: 'item unrated', id: 'it-' + item.id, tabindex: '-1', 'data-id': item.id }, head, h('div', { class: 'item-body' }, facts, grade));
    register({ kind: 'unrated', id: item.id, el: el, questions: questions, group: 'unrated' });
    return el;
  }

  function refresh(group, id) {
    var el = progressEls[id];
    if (el) {
      var entry = state[group][id];
      if (group === 'verdicts') {
        var n = core.verdictProgress(entry);
        el.textContent = n + '/' + core.VERDICT_QUESTIONS.length;
        el.className = 'progress' + (n === core.VERDICT_QUESTIONS.length ? ' done' : n > 0 ? ' some' : '');
      } else {
        var done = !!(entry && entry.right_not_to_rate);
        el.textContent = done ? 'graded' : entry ? 'started' : 'not graded';
        el.className = 'progress' + (done ? ' done' : entry ? ' some' : '');
      }
    }
    renderSummary();
  }

  // ── Rendering: transcript ──────────────────────────────────────────────────

  function lineRow(l) {
    var box = h('input', { type: 'checkbox', class: 'missed-box', 'aria-label': 'Missed claim on this line' });
    var note = h('input', { type: 'text', class: 'missed-note', 'data-role': 'comment', placeholder: 'What claim was missed?', maxlength: '4000' });
    var chips = h('span', { class: 'line-items' });
    l.item_ids.forEach(function (id) {
      var it = itemsById[id];
      var text = it.kind === 'verdict' ? (it.card_number !== null ? '#' + it.card_number + ' ' : '') + it.verdict : 'not rated';
      chips.appendChild(h('a', { href: '#it-' + id, class: 'line-chip ' + (it.kind === 'verdict' ? ratingClass(it.verdict) + ' small' : 'chip f-quiet'), text: text }));
    });
    var row = h('li', { class: 'line' + (l.unreliable ? ' unreliable' : ''), id: 'ln-' + l.id, tabindex: '-1' },
      h('span', { class: 'ts', text: core.fmtTs(l.start) }),
      h('span', { class: 'spk', text: l.speaker.label }),
      h('span', { class: 'txt', text: l.text },
        l.live_label ? chip('live: ' + l.live_label, 'f-quiet', 'Transcribed live as ' + l.live_label + '; reassigned later') : null,
        l.unreliable ? chip('low ASR confidence', 'f-quiet') : null),
      chips,
      h('label', { class: 'missed' }, box, h('span', { text: 'missed claim' })),
      note);
    function sync() {
      var m = state.missed[l.id];
      box.checked = !!m;
      row.classList.toggle('flagged', !!m);
      var v = (m && m.comment) || '';
      if (note.value !== v) note.value = v;
    }
    box.addEventListener('change', function () { setMissed(l.id, box.checked, note.value); if (box.checked) note.focus(); });
    note.addEventListener('input', function () { setMissed(l.id, true, note.value); });
    syncers.push(sync);
    register({ kind: 'line', id: l.id, el: row, questions: [], box: box, note: note });
    return row;
  }

  function setMissed(lineId, flagged, comment) {
    state = core.setMissed(state, lineId, flagged, comment);
    persist();
    syncers.forEach(function (s) { s(); });
    renderSummary();
  }

  // ── Summary ────────────────────────────────────────────────────────────────

  var summaryEl = h('div', { class: 'summary-body' });
  function stat(label, value, title) {
    return h('span', { class: 'stat', title: title || null }, h('span', { class: 'stat-label', text: label }), h('span', { class: 'stat-value', text: value }));
  }
  function renderSummary() {
    var s = core.summarize(state, sheet);
    summaryEl.textContent = '';
    var progress = h('div', { class: 'sum-row' },
      stat('Rated claims', s.verdicts.complete + '/' + s.verdicts.total + ' done' + (s.verdicts.started > s.verdicts.complete ? ' · ' + (s.verdicts.started - s.verdicts.complete) + ' started' : ''), 'All five questions answered'),
      stat('Not rated', s.unrated.complete + '/' + s.unrated.total + ' done'),
      stat('Missed claims flagged', String(s.missed)));
    var agree = h('div', { class: 'sum-row' });
    s.questions.forEach(function (q) { agree.appendChild(stat(q.label, core.tallyText(q.tally), 'Yes out of yes + no')); });
    agree.appendChild(stat('Right not to rate', core.tallyText(s.right_not_to_rate)));
    var sev = h('div', { class: 'sum-row' },
      stat('Rating should differ', String(s.rating_changed)),
      stat('Severity', core.SEVERITIES.map(function (x) { return (x.value === 'on_air_error' ? 'On-air error' : x.label) + ' ' + s.severity[x.value]; }).join(' · ')));
    summaryEl.appendChild(progress);
    summaryEl.appendChild(agree);
    summaryEl.appendChild(sev);
  }

  // ── Export / import ────────────────────────────────────────────────────────

  function exportGrades() {
    var file = core.exportFile(state, sheet, new Date());
    var blob = new Blob([JSON.stringify(file, null, 2) + '\n'], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = h('a', { href: url, download: sheet.session_id + '-grades.json' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    changedSinceExport = false;
    setStatus('Exported ' + sheet.session_id + '-grades.json', 'ok');
  }

  var fileInput = h('input', { type: 'file', accept: '.json,application/json', class: 'hidden', 'aria-label': 'Import grades file' });
  fileInput.addEventListener('change', function () {
    var f = fileInput.files && fileInput.files[0];
    if (!f) return;
    f.text().then(function (text) {
      var result = core.readGrades(JSON.parse(text), sheet);
      if (core.hasAnything(state) && !window.confirm('Replace the grades in this sheet with the ones in ' + f.name + '?')) return;
      state = result.state;
      persist();
      syncAll();
      setStatus('Imported ' + f.name + (result.dropped ? ' (' + result.dropped + ' entries for items not on this sheet were ignored)' : ''), result.dropped ? 'warn' : 'ok');
    }).catch(function (e) {
      setStatus('Import failed: ' + e.message, 'warn');
    }).then(function () { fileInput.value = ''; });
  });

  function syncAll() {
    syncers.forEach(function (s) { s(); });
    sheet.items.forEach(function (i) { refresh(i.kind === 'verdict' ? 'verdicts' : 'unrated', i.id); });
    overallEl.value = state.overall;
    renderSummary();
  }

  // ── Keys ───────────────────────────────────────────────────────────────────

  function isTyping(t) {
    return t && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'INPUT' && t.type !== 'checkbox'));
  }

  function current() {
    return active >= 0 ? nav[active] : null;
  }

  function focusRole(entry, role) {
    var el = entry.el.querySelector('[data-role="' + role + '"]');
    if (el) el.focus();
  }

  document.addEventListener('keydown', function (ev) {
    if (helpDialog.open) return;
    if (isTyping(ev.target)) {
      if (ev.key === 'Escape') {
        ev.target.blur();
        var c = current();
        if (c) c.el.focus({ preventScroll: true });
      }
      return;
    }
    var action = core.actionFor(ev);
    if (!action) return;
    var cur = current();
    ev.preventDefault();
    if (action === 'next') return setActive(active + 1, true);
    if (action === 'prev') return setActive(Math.max(0, active - 1), true);
    if (action === 'help') return helpDialog.showModal();
    if (!cur) return;
    var qs = cur.questions;
    if (action === 'nextQuestion' && qs.length) { qIndex = Math.min(qIndex + 1, qs.length - 1); return markQuestion(); }
    if (action === 'prevQuestion' && qs.length) { qIndex = Math.max(qIndex - 1, 0); return markQuestion(); }
    if (cur.kind === 'line') {
      if (action === 'missed' || action === 'focus:comment') {
        var flag = action === 'missed' ? !state.missed[cur.id] : true;
        setMissed(cur.id, flag, cur.note.value);
        if (flag) cur.note.focus();
      } else if (action === 'answer:yes') setMissed(cur.id, true, cur.note.value);
      else if (action === 'answer:no' || action === 'answer:clear') setMissed(cur.id, false, '');
      return;
    }
    if (action.indexOf('answer:') === 0 && qs.length) {
      var a = action.slice(7);
      answer(cur.group, cur.id, qs[qIndex].key, a === 'clear' ? null : a);
      if (a !== 'clear') qIndex = core.afterAnswer(qIndex, qs.length);
      return markQuestion();
    }
    if (action === 'allYes') {
      var entry = state[cur.group][cur.id] || {};
      qs.forEach(function (q) { if (!entry[q.key]) state = core.setField(state, cur.group, cur.id, q.key, 'yes'); });
      persist();
      syncers.forEach(function (s) { s(); });
      return refresh(cur.group, cur.id);
    }
    if (action === 'focus:rating') return focusRole(cur, cur.kind === 'verdict' ? 'correct_rating' : 'should_be');
    if (action === 'focus:severity') return focusRole(cur, 'severity');
    if (action === 'focus:comment') return focusRole(cur, 'comment');
    if (action === 'toggleExplanation') {
      var d = cur.el.querySelector('[data-role="explanation"]');
      if (d) d.open = !d.open;
    }
  });

  var helpDialog = h('dialog', { class: 'help' });
  (function () {
    var tbody = h('tbody');
    core.KEYS.forEach(function (k) {
      var keys = h('td');
      k.keys.forEach(function (key, i) {
        if (i) keys.appendChild(document.createTextNode(' '));
        keys.appendChild(h('kbd', { text: key === 'ArrowRight' ? '→' : key === 'ArrowLeft' ? '←' : key }));
      });
      tbody.appendChild(h('tr', null, keys, h('td', { text: k.help })));
    });
    tbody.appendChild(h('tr', null, h('td', null, h('kbd', { text: 'Esc' })), h('td', { text: 'Leave a text box or menu, back to the item' })));
    var close = h('button', { type: 'button', class: 'btn', text: 'Close' });
    close.addEventListener('click', function () { helpDialog.close(); });
    helpDialog.appendChild(h('h2', { text: 'Keys' }));
    helpDialog.appendChild(h('table', { class: 'keys' }, tbody));
    helpDialog.appendChild(h('p', { class: 'muted', text: 'Click an item to make it active. Clicking an answer that is already chosen clears it.' }));
    helpDialog.appendChild(close);
  })();

  // ── Page ───────────────────────────────────────────────────────────────────

  var exportBtn = h('button', { type: 'button', class: 'btn primary', text: 'Export grades' });
  exportBtn.addEventListener('click', exportGrades);
  var importBtn = h('button', { type: 'button', class: 'btn', text: 'Import…' });
  importBtn.addEventListener('click', function () { fileInput.click(); });
  var helpBtn = h('button', { type: 'button', class: 'btn', text: 'Keys (?)' });
  helpBtn.addEventListener('click', function () { helpDialog.showModal(); });

  var facts = [
    sheet.session_id,
    sheet.duration_s !== null ? core.fmtTs(sheet.duration_s) + ' long' : null,
    sheet.ended ? 'ended' : 'not ended (record still open)',
    sheet.blocklist_version ? 'blocklist ' + sheet.blocklist_version : null,
    sheet.counts.verdicts + ' rated · ' + sheet.counts.unrated + ' not rated · ' + sheet.counts.lines + ' lines',
  ].filter(Boolean).join(' · ');

  var top = h('header', { class: 'top' },
    h('div', { class: 'top-row' },
      h('div', { class: 'title' }, h('h1', { text: (sheet.title || 'Untitled session') + ' — grading sheet' }), h('p', { class: 'muted', text: facts })),
      h('div', { class: 'tools' }, exportBtn, importBtn, fileInput, themeBtn, helpBtn)),
    summaryEl,
    h('div', { class: 'status-row' }, statusEl));

  var itemsSection = h('section', { class: 'items', 'aria-labelledby': 'items-h' },
    h('h2', { id: 'items-h', text: 'Claims, in the order they were said' }));
  sheet.items.forEach(function (i) { itemsSection.appendChild(i.kind === 'verdict' ? verdictCard(i) : unratedCard(i)); });
  if (sheet.items.length === 0) itemsSection.appendChild(h('p', { class: 'muted', text: 'No claims were rated or checked in this record.' }));

  var overallEl = h('textarea', { class: 'comment overall', rows: '4', maxlength: '4000', placeholder: 'Anything about the run as a whole' });
  overallEl.addEventListener('input', function () {
    state = Object.assign({}, state, { overall: overallEl.value });
    persist();
  });
  var overallSection = h('section', { class: 'overall-section', 'aria-labelledby': 'overall-h' },
    h('h2', { id: 'overall-h', text: 'Overall comments' }), overallEl);

  var lineList = h('ol', { class: 'transcript' });
  sheet.lines.forEach(function (l) { lineList.appendChild(lineRow(l)); });
  var transcriptSection = h('section', { class: 'transcript-section', 'aria-labelledby': 'tr-h' },
    h('h2', { id: 'tr-h', text: 'Full transcript' }),
    h('p', { class: 'muted', text: 'Flag any line with a checkable claim the pipeline did not catch. Chips link to the claims each line produced. Speakers are each voice\u2019s final attribution; \u201clive:\u201d marks a line first transcribed under another name.' }),
    lineList);

  var main = h('main', null, itemsSection, overallSection, transcriptSection);
  var root = document.getElementById('app');
  root.appendChild(top);
  root.appendChild(main);
  document.body.appendChild(helpDialog);

  load();
  applyTheme();
  syncAll();
  if (loadProblem) setStatus(loadProblem, 'warn');
  else setStatus(storageOk ? (core.hasAnything(state) ? 'Restored grades saved in this browser' : 'Grades save in this browser as you go') : 'This browser blocks storage here: export grades before closing.', storageOk ? 'ok' : 'warn');
  if (nav.length) setActive(0, false);

  window.addEventListener('beforeunload', function (ev) {
    if (!storageOk && changedSinceExport) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });
})();
