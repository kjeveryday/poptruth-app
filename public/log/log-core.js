/* ── PopTruth log — pure logic ────────────────────────────────────────────────
 *
 * Everything in the log page that can be decided without a DOM: time formatting,
 * filtering, searching, applying stream patches, and the keyboard grading state
 * machine. Kept separate from log.js so server/src/log/core.test.ts can load this
 * file in plain Node (via vm) and test it — there is no browser in the test run.
 *
 * No dependencies, no network, no DOM access. Loaded as a classic script; the
 * export file inlines it. Attaches to `window.PopTruthLogCore`.
 */
(function (root) {
  'use strict';

  // ── Time ───────────────────────────────────────────────────────────────────
  //
  // Every timestamp on the page is media time (seconds into the debate), shown as
  // mm:ss, or h:mm:ss past the hour. Never wall clock.

  function fmtTs(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--:--';
    var s = Math.floor(sec);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    var mm = String(m).padStart(2, '0');
    var ss = String(r).padStart(2, '0');
    return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  /** "12:34", "1:02:03" or a bare number of seconds. Null if it is none of those. */
  function parseTs(text) {
    if (typeof text !== 'string') return null;
    var t = text.trim();
    if (t === '') return null;
    if (/^\d+(\.\d+)?$/.test(t)) return parseFloat(t);
    var m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(t);
    if (!m) return null;
    var h = m[1] ? parseInt(m[1], 10) : 0;
    var mins = parseInt(m[2], 10);
    var secs = parseInt(m[3], 10);
    if (secs > 59 || (m[1] && mins > 59)) return null;
    return h * 3600 + mins * 60 + secs;
  }

  /** How far into the media a delayed viewer is, from the server's clock. */
  function asOfMedia(startedAtIso, serverNowMs, delayS) {
    var start = Date.parse(startedAtIso || '');
    if (!isFinite(start)) return null;
    return (serverNowMs - start) / 1000 - delayS;
  }

  // ── Safety ─────────────────────────────────────────────────────────────────

  /** Only http(s) URLs become links. A source URL is data from the model's search. */
  function safeHref(url) {
    if (typeof url !== 'string') return null;
    try {
      var u = new URL(url);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch (e) {
      return null;
    }
  }

  // ── Vocabulary ─────────────────────────────────────────────────────────────

  var VERDICT_LABEL = {
    'TRUE': 'True',
    'SUBSTANTIALLY TRUE': 'Substantially true',
    'FALSE': 'False',
    'MISLEADING': 'Misleading',
  };

  var VERDICT_CLASS = {
    'TRUE': 'v-true',
    'SUBSTANTIALLY TRUE': 'v-mostly',
    'FALSE': 'v-false',
    'MISLEADING': 'v-misleading',
  };

  var PANEL_TEXT = {
    unanimous: 'All three checks agreed',
    split: 'The three checks disagreed',
    overturned: 'A second look changed the first answer',
  };

  var CONFIDENCE_TEXT = { HIGH: 'High confidence', MEDIUM: 'Medium confidence', LOW: 'Low confidence' };

  var TECHNIQUE_TEXT = {
    straw_man: 'Straw man',
    whataboutism: 'Whataboutism',
    gish_gallop: 'Gish gallop',
  };

  var VERDICT_FILTERS = [
    { value: '', label: 'All' },
    { value: 'RATED', label: 'Any rating' },
    { value: 'TRUE', label: 'True' },
    { value: 'SUBSTANTIALLY TRUE', label: 'Substantially true' },
    { value: 'MISLEADING', label: 'Misleading' },
    { value: 'FALSE', label: 'False' },
    { value: 'RETRACTED', label: 'Retracted' },
    { value: 'UNRATED', label: 'Checked, not rated' },
    { value: 'RHETORIC', label: 'Rhetoric notes' },
    { value: 'CONTEXT', label: 'Context notes' },
  ];

  /** Rating toggles (one value per group). Values are `verdict` filter values. */
  var RATING_FILTERS = [
    { value: 'TRUE', label: 'True', slug: 'true' },
    { value: 'SUBSTANTIALLY TRUE', label: 'Substantially true', slug: 'subtrue' },
    { value: 'MISLEADING', label: 'Misleading', slug: 'mislead' },
    { value: 'FALSE', label: 'False', slug: 'false' },
    { value: 'SPLIT', label: 'Split', slug: 'split' },
  ];

  /** Type toggles. Values are `type` filter values (the vocabulary itemMatchesVerdict knows). */
  var TYPE_FILTERS = [
    { value: 'RATED', label: 'Rated claims', glyph: 'claims' },
    { value: 'RHETORIC', label: 'Observations', glyph: 'eye' },
    { value: 'CONTEXT', label: 'Background', glyph: 'info' },
    { value: 'CORRECTION', label: 'Corrections', glyph: 'redo' },
    { value: 'RETRACTED', label: 'Retracted', glyph: 'pull' },
    { value: 'UNRATED', label: 'Not rated', glyph: 'help' },
  ];

  var VERDICT_SLUG = { 'TRUE': 'true', 'SUBSTANTIALLY TRUE': 'subtrue', 'MISLEADING': 'mislead', 'FALSE': 'false' };

  /** Confidence label -> 1..3 bars. */
  var CONFIDENCE_LEVEL = { LOW: 1, MEDIUM: 2, HIGH: 3 };

  /** The three checks run on every claim, named for what each looks at, in a fixed order. */
  var LENS_ORDER = ['refute', 'sourcing', 'framing'];
  var LENS_NAME = { refute: 'Evidence', sourcing: 'Sources', framing: 'Framing' };

  /** [{ key, name, verdict }] in the fixed lens order, unknown lenses last. */
  function lensList(panel) {
    if (!panel || !panel.lens_verdicts) return [];
    var keys = Object.keys(panel.lens_verdicts);
    keys.sort(function (a, b) {
      var ia = LENS_ORDER.indexOf(a), ib = LENS_ORDER.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    return keys.map(function (k) {
      return { key: k, name: LENS_NAME[k] || (k.charAt(0).toUpperCase() + k.slice(1).replace(/_/g, ' ')), verdict: panel.lens_verdicts[k] };
    });
  }

  // ── Summary text ───────────────────────────────────────────────────────────

  // The scoreboard's rule: held up / settled. A provisional or split result is checked
  // but not settled, so it is counted beside the fraction, never inside it. `settled`
  // is absent on a log saved before the rule was shared; fall back to `total` then.
  function heldUpText(s) {
    if (!s || !s.total) return 'No claims rated yet';
    var settled = typeof s.settled === 'number' ? s.settled : s.total;
    var text = s.held_up + ' of ' + settled + ' settled ' + (settled === 1 ? 'claim' : 'claims') + ' held up';
    if (s.provisional > 0) text += ' \u00b7 ' + s.provisional + ' provisional';
    return text;
  }

  /** "7 of 9 (78%)" — or just "7 of 9" while the sample is too small to quote a percentage. */
  function tallyText(t, minForPct) {
    if (!t || !t.graded) return '—';
    var base = t.yes + ' of ' + t.graded;
    if (t.graded < minForPct) return base;
    return base + ' (' + Math.round((t.yes / t.graded) * 100) + '%)';
  }

  /** Two letters for an avatar: the initials of a full name, else the first two letters of the label. */
  function initialsOf(label, fullName) {
    var words = String(fullName || '').trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (words[0].charAt(0) + words[words.length - 1].charAt(0)).toUpperCase();
    var l = String(label || fullName || '').replace(/[^A-Za-z0-9]/g, '');
    return l ? l.slice(0, 2).toUpperCase() : '?';
  }

  // ── Publisher marks ────────────────────────────────────────────────────────

  /** The host a mark is keyed by (`/log/marks/<host>`), or null: lower case, no trailing dot, http(s) only. */
  function hostOf(url) {
    var href = safeHref(url);
    if (!href) return null;
    try { return new URL(href).hostname.toLowerCase().replace(/\.$/, '') || null; } catch (e) { return null; }
  }

  /**
   * Two characters standing in for a mark: the first two capitals of the publisher name
   * ("Harbor Municipal Data Office" -> "HM"). A name with fewer than two capitals (a bare host
   * name, say) uses its first two letters or digits, upper-cased.
   */
  function monogram(name) {
    var n = String(name || '').trim();
    var caps = n.match(/[A-Z]/g) || [];
    if (caps.length >= 2) return caps[0] + caps[1];
    var alnum = n.replace(/^www\./i, '').replace(/[^A-Za-z0-9]/g, '');
    return alnum ? alnum.slice(0, 2).toUpperCase() : '?';
  }

  /**
   * A quote split around its highlighted figure: { before, mark, after }, or null. The range
   * comes from the server (indices into the quote); anything that is not a sane range inside
   * this exact string is ignored, never trusted.
   */
  function quoteParts(quote, range) {
    if (typeof quote !== 'string' || !range) return null;
    var a = range.start, b = range.end;
    if (typeof a !== 'number' || typeof b !== 'number' || a !== Math.floor(a) || b !== Math.floor(b)) return null;
    if (a < 0 || b <= a || b > quote.length) return null;
    return { before: quote.slice(0, a), mark: quote.slice(a, b), after: quote.slice(b) };
  }

  // ── What the viewer typed or followed ──────────────────────────────────────

  /** The jump box: "12:34" (or bare seconds) is a time; "#14", "c14" or "card 14" is a card number. */
  function parseJump(text) {
    if (typeof text !== 'string') return null;
    var t = text.trim();
    var m = /^(?:#|c|card)[\s#-]*(\d{1,6})$/i.exec(t);
    if (m) return { kind: 'card', n: parseInt(m[1], 10) };
    var sec = parseTs(t);
    return sec === null ? null : { kind: 'time', sec: sec };
  }

  /** location.hash: #methodology, #glossary(-part), #t=mm:ss, #card-14 or #c14. Anything else is not ours. */
  function parseHash(hash) {
    if (typeof hash !== 'string') return null;
    if (hash === '#methodology') return { kind: 'method' };
    if (/^#glossary(?:-[a-z]+)?$/.test(hash)) return { kind: 'method', anchor: hash.slice(1) };
    var t = /^#t=(.+)$/.exec(hash);
    if (t) {
      var raw;
      try { raw = decodeURIComponent(t[1]); } catch (e) { return null; }
      var sec = parseTs(raw);
      return sec === null ? null : { kind: 'time', sec: sec };
    }
    var c = /^#(?:card-|c-?)(\d{1,6})$/i.exec(hash);
    return c ? { kind: 'card', n: parseInt(c[1], 10) } : null;
  }

  // ── Search and filter ──────────────────────────────────────────────────────

  var searchCache = typeof WeakMap === 'function' ? new WeakMap() : null;

  function sourceText(s) {
    return [s.publisher, s.title, s.snippet, s.quote].filter(Boolean).join(' ');
  }

  function itemText(i) {
    var parts = [];
    if (i.kind === 'verdict') {
      parts.push(i.claim, i.explanation, i.verdict && VERDICT_LABEL[i.verdict]);
      (i.sources || []).forEach(function (s) { parts.push(sourceText(s)); });
      if (i.correction) {
        parts.push(i.correction.explanation);
        (i.correction.sources || []).forEach(function (s) { parts.push(sourceText(s)); });
      }
    } else if (i.kind === 'rhetoric') {
      parts.push(i.summary, TECHNIQUE_TEXT[i.technique], i.quoted_span && i.quoted_span.text,
        i.referent_span && i.referent_span.text);
    } else if (i.kind === 'context') {
      parts.push(i.topic, i.headline, i.detail, sourceText(i.source || {}));
    } else if (i.kind === 'unrated') {
      parts.push(i.claim, i.reason);
    }
    return parts.filter(Boolean).join(' ');
  }

  function utteranceText(u) {
    if (searchCache && searchCache.has(u)) return searchCache.get(u);
    var text = (u.text + ' ' + u.items.map(itemText).join(' ')).toLowerCase();
    if (searchCache) searchCache.set(u, text);
    return text;
  }

  function itemMatchesVerdict(item, value) {
    switch (value) {
      case 'RATED':
        return item.kind === 'verdict' && item.status !== 'retracted';
      case 'RETRACTED':
        return item.status === 'retracted';
      case 'SPLIT':
        return item.kind === 'verdict' && item.status !== 'retracted' && !!item.panel && item.panel.outcome === 'split';
      case 'CORRECTION':
        return item.kind === 'verdict' && !!item.correction;
      case 'UNRATED':
        return item.kind === 'unrated';
      case 'RHETORIC':
        return item.kind === 'rhetoric';
      case 'CONTEXT':
        return item.kind === 'context';
      default:
        return item.kind === 'verdict' && item.status !== 'retracted' && item.verdict === value;
    }
  }

  /**
   * Turns reduced to the utterances that pass every active filter. A turn with no
   * passing utterance is dropped. With no filters active the input is returned
   * as-is (same turn objects), so the renderer can tell nothing was filtered.
   *
   * `verdict` is a rating (TRUE ... SPLIT) or any older value (RATED, RETRACTED, UNRATED,
   * RHETORIC, CONTEXT); `type` takes the same vocabulary plus CORRECTION. When both are set
   * ONE item has to satisfy both: "False" with "Corrections" is a correction that ends at False.
   */
  function filterTurns(turns, filters) {
    var speaker = (filters && filters.speaker) || '';
    var verdict = (filters && filters.verdict) || '';
    var type = (filters && filters.type) || '';
    var q = ((filters && filters.q) || '').trim().toLowerCase();
    if (!speaker && !verdict && !type && !q) return turns;
    var words = q ? q.split(/\s+/) : [];
    var out = [];
    turns.forEach(function (turn) {
      if (speaker && turn.speaker.key !== speaker) return;
      var kept = turn.utterances.filter(function (u) {
        if ((verdict || type) && !u.items.some(function (i) {
          return (!verdict || itemMatchesVerdict(i, verdict)) && (!type || itemMatchesVerdict(i, type));
        })) return false;
        if (words.length) {
          var hay = utteranceText(u);
          for (var k = 0; k < words.length; k++) if (hay.indexOf(words[k]) === -1) return false;
        }
        return true;
      });
      if (kept.length) {
        out.push({
          id: turn.id, speaker: turn.speaker, media_ts_start: kept[0].media_ts_start,
          media_ts_end: kept[kept.length - 1].media_ts_end, utterances: kept,
        });
      }
    });
    return out;
  }

  /** Id of the utterance playing at `sec` (the last one that started by then). */
  function utteranceAt(turns, sec) {
    var found = null;
    for (var t = 0; t < turns.length; t++) {
      var us = turns[t].utterances;
      for (var u = 0; u < us.length; u++) {
        if (us[u].media_ts_start <= sec) found = us[u].id;
        else return found || us[u].id;
      }
    }
    return found;
  }

  /** Every rated (verdict) item in transcript order, for keyboard navigation. */
  function ratedItems(turns) {
    var out = [];
    turns.forEach(function (t) {
      t.utterances.forEach(function (u) {
        u.items.forEach(function (i) { if (i.kind === 'verdict') out.push(i); });
      });
    });
    return out;
  }

  function labelOf(list, value) {
    for (var i = 0; i < list.length; i++) if (list[i].value === value) return list[i].label;
    return value;
  }

  /**
   * The active filters in words, for the line under the toggles (what a phone reads, since a
   * tooltip needs a hover). Empty when nothing is active.
   * info: { speakerLabel, shown, total } — the line counts.
   */
  function filterStatus(filters, info) {
    var f = filters || {};
    var q = (f.q || '').trim();
    if (!f.speaker && !f.verdict && !f.type && !q) return '';
    var parts = [];
    if (info && typeof info.shown === 'number' && typeof info.total === 'number') {
      parts.push('Showing ' + info.shown + ' of ' + info.total + (info.total === 1 ? ' line' : ' lines'));
    } else {
      parts.push('Showing matches');
    }
    if (f.speaker) parts.push('speaker ' + ((info && info.speakerLabel) || f.speaker));
    if (f.verdict) parts.push('rating ' + labelOf(RATING_FILTERS.concat(VERDICT_FILTERS), f.verdict));
    if (f.type) parts.push('type ' + labelOf(TYPE_FILTERS, f.type));
    if (q) parts.push('search “' + q + '”');
    return parts.join(' · ');
  }

  /**
   * One speaker's standing rated claims in air order, for the pips under their tally:
   * [{ card_number, verdict, split }]. Retracted claims are not in it, and a corrected one
   * counts as its corrected rating (the same rule as the server's tally).
   */
  function pipsFor(projection, speakerKey) {
    var out = [];
    ((projection && projection.turns) || []).forEach(function (t) {
      t.utterances.forEach(function (u) {
        u.items.forEach(function (i) {
          if (i.kind !== 'verdict' || i.status === 'retracted' || !i.verdict || i.speaker.key !== speakerKey) return;
          out.push({ card_number: i.card_number, verdict: i.verdict, split: !!i.panel && i.panel.outcome === 'split', at: i.aired_at });
        });
      });
    });
    out.sort(function (a, b) { return a.at - b.at; });
    return out.map(function (p) { return { card_number: p.card_number, verdict: p.verdict, split: p.split }; });
  }

  // ── Stream ─────────────────────────────────────────────────────────────────

  /**
   * Fold a stream message into the page state. A snapshot replaces everything; a
   * patch replaces the turns from `from` onward and the non-turn fields wholesale.
   * Returns { projection, from } where `from` is the first turn index that changed
   * (0 for a snapshot) so the renderer can redraw only that tail.
   */
  function applyMessage(projection, msg) {
    if (msg.type === 'snapshot') return { projection: msg.projection, from: 0 };
    var turns = (projection ? projection.turns : []).slice(0, msg.from).concat(msg.turns);
    var next = Object.assign({}, msg.rest, { turns: turns });
    return { projection: next, from: msg.from };
  }

  // ── Grading state machine ──────────────────────────────────────────────────
  //
  // Three marks per claim in a fixed order. A cursor points at the next one to
  // fill: y / n set it and advance, s skips it, Backspace steps back and clears
  // the mark it lands on, a marks everything from the cursor on as yes. The cursor
  // reaching 3 means "done with this claim".

  var MARK_FIELDS = ['speaker_ok', 'verdict_ok', 'source_ok'];

  function cursorFor(g) {
    for (var i = 0; i < MARK_FIELDS.length; i++) if (g[MARK_FIELDS[i]] === null || g[MARK_FIELDS[i]] === undefined) return i;
    return MARK_FIELDS.length;
  }

  function copyMarks(g) {
    return {
      speaker_ok: g.speaker_ok === undefined ? null : g.speaker_ok,
      verdict_ok: g.verdict_ok === undefined ? null : g.verdict_ok,
      source_ok: g.source_ok === undefined ? null : g.source_ok,
      note: g.note || '',
    };
  }

  /** Set the mark at the cursor to `value` (true/false) and advance. */
  function markAt(g, cursor, value) {
    var next = copyMarks(g);
    if (cursor < MARK_FIELDS.length) next[MARK_FIELDS[cursor]] = value;
    return { marks: next, cursor: Math.min(cursor + 1, MARK_FIELDS.length) };
  }

  function skipAt(g, cursor) {
    return { marks: copyMarks(g), cursor: Math.min(cursor + 1, MARK_FIELDS.length) };
  }

  /** Step back one field and clear it. At the first field, clears it in place. */
  function backAt(g, cursor) {
    var next = copyMarks(g);
    var c = Math.max(0, Math.min(cursor, MARK_FIELDS.length) - 1);
    next[MARK_FIELDS[c]] = null;
    return { marks: next, cursor: c };
  }

  /** Everything from the cursor on, still unmarked, becomes yes. */
  function allYesFrom(g, cursor) {
    var next = copyMarks(g);
    for (var i = cursor; i < MARK_FIELDS.length; i++) if (next[MARK_FIELDS[i]] === null) next[MARK_FIELDS[i]] = true;
    return { marks: next, cursor: MARK_FIELDS.length };
  }

  /** Click on a field cycles unmarked → yes → no → unmarked. */
  function cycleMark(v) {
    return v === null || v === undefined ? true : v === true ? false : null;
  }

  root.PopTruthLogCore = {
    fmtTs: fmtTs,
    parseTs: parseTs,
    asOfMedia: asOfMedia,
    safeHref: safeHref,
    VERDICT_LABEL: VERDICT_LABEL,
    VERDICT_CLASS: VERDICT_CLASS,
    PANEL_TEXT: PANEL_TEXT,
    CONFIDENCE_TEXT: CONFIDENCE_TEXT,
    TECHNIQUE_TEXT: TECHNIQUE_TEXT,
    VERDICT_FILTERS: VERDICT_FILTERS,
    RATING_FILTERS: RATING_FILTERS,
    TYPE_FILTERS: TYPE_FILTERS,
    VERDICT_SLUG: VERDICT_SLUG,
    CONFIDENCE_LEVEL: CONFIDENCE_LEVEL,
    lensList: lensList,
    initialsOf: initialsOf,
    hostOf: hostOf,
    monogram: monogram,
    quoteParts: quoteParts,
    parseJump: parseJump,
    parseHash: parseHash,
    filterStatus: filterStatus,
    pipsFor: pipsFor,
    heldUpText: heldUpText,
    tallyText: tallyText,
    filterTurns: filterTurns,
    utteranceAt: utteranceAt,
    ratedItems: ratedItems,
    applyMessage: applyMessage,
    MARK_FIELDS: MARK_FIELDS,
    cursorFor: cursorFor,
    markAt: markAt,
    skipAt: skipAt,
    backAt: backAt,
    allYesFrom: allYesFrom,
    cycleMark: cycleMark,
  };
})(typeof window !== 'undefined' ? window : globalThis);
