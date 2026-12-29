/* ── PopTruth grading sheet — pure logic ──────────────────────────────────────
 *
 * Everything in the grading sheet that can be decided without a DOM: the grade
 * state's shape, reading an imported file back, the live summary, and what each
 * key does. Kept apart from sheet.js so server/src/grading/sheet-core.test.ts can
 * load this file in plain Node (via vm) and test it.
 *
 * No dependencies, no network, no DOM access. Loaded as a classic script and
 * inlined by the generator. Attaches to `window.PopTruthSheetCore`.
 */
(function (root) {
  'use strict';

  var FORMAT = 'poptruth-grades';
  var VERSION = 1;

  // ── Questions ──────────────────────────────────────────────────────────────

  /** Asked of every rated claim, in this order. The keys are the export's field names. */
  var VERDICT_QUESTIONS = [
    { key: 'extraction_ok', label: 'Claim correctly extracted' },
    { key: 'speaker_ok', label: 'Speaker correct' },
    { key: 'rating_ok', label: 'Rating correct' },
    { key: 'sources_ok', label: 'Sources support the rating' },
    { key: 'should_air', label: 'Should it have aired' },
  ];

  var UNRATED_QUESTIONS = [{ key: 'right_not_to_rate', label: 'Right not to rate' }];

  var ANSWERS = ['yes', 'no', 'unsure'];

  var RATINGS = [
    { value: 'TRUE', label: 'TRUE' },
    { value: 'SUBSTANTIALLY TRUE', label: 'SUBSTANTIALLY TRUE' },
    { value: 'FALSE', label: 'FALSE' },
    { value: 'MISLEADING', label: 'MISLEADING' },
    { value: 'UNVERIFIABLE', label: "UNVERIFIABLE / shouldn't be rated" },
  ];

  /** What a not-rated claim should have been: a rating, right as it is, or not a claim at all. */
  var SHOULD_BE = [
    { value: 'TRUE', label: 'TRUE' },
    { value: 'SUBSTANTIALLY TRUE', label: 'SUBSTANTIALLY TRUE' },
    { value: 'FALSE', label: 'FALSE' },
    { value: 'MISLEADING', label: 'MISLEADING' },
    { value: 'UNVERIFIABLE', label: 'UNVERIFIABLE (not rating it was right)' },
    { value: 'NOT_A_CLAIM', label: 'Not a checkable claim' },
  ];

  var SEVERITIES = [
    { value: 'none', label: 'None' },
    { value: 'minor', label: 'Minor' },
    { value: 'major', label: 'Major' },
    { value: 'on_air_error', label: 'Would be an on-air error' },
  ];

  var COMMENT_MAX = 4000;

  function values(list) {
    return list.map(function (o) { return o.value; });
  }

  // ── State ──────────────────────────────────────────────────────────────────
  //
  // { format, v, session_id,
  //   verdicts: { <verdict id>: { extraction_ok, speaker_ok, rating_ok, sources_ok, should_air,
  //                               correct_rating, severity, comment } },
  //   unrated:  { <item id>: { right_not_to_rate, should_be, comment } },
  //   missed:   { <utterance id>: { comment } },
  //   overall:  '' }
  //
  // An answer is 'yes' | 'no' | 'unsure'; an unanswered field is absent. An entry with
  // nothing in it is removed, so the file only ever holds what the grader said.

  function emptyState(sessionId) {
    return { format: FORMAT, v: VERSION, session_id: sessionId, verdicts: {}, unrated: {}, missed: {}, overall: '' };
  }

  function isObj(x) {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
  }

  function cleanText(x) {
    return typeof x === 'string' ? x.slice(0, COMMENT_MAX) : '';
  }

  function cleanEntry(raw, answerKeys, selects) {
    var out = {};
    if (!isObj(raw)) return out;
    answerKeys.forEach(function (k) {
      if (ANSWERS.indexOf(raw[k]) !== -1) out[k] = raw[k];
    });
    Object.keys(selects).forEach(function (k) {
      if (selects[k].indexOf(raw[k]) !== -1) out[k] = raw[k];
    });
    var c = cleanText(raw.comment);
    if (c.trim() !== '') out.comment = c;
    return out;
  }

  var VERDICT_KEYS = VERDICT_QUESTIONS.map(function (q) { return q.key; });
  var UNRATED_KEYS = UNRATED_QUESTIONS.map(function (q) { return q.key; });
  var VERDICT_SELECTS = { correct_rating: values(RATINGS), severity: values(SEVERITIES) };
  var UNRATED_SELECTS = { should_be: values(SHOULD_BE) };

  function cleanVerdict(raw) { return cleanEntry(raw, VERDICT_KEYS, VERDICT_SELECTS); }
  function cleanUnrated(raw) { return cleanEntry(raw, UNRATED_KEYS, UNRATED_SELECTS); }
  function cleanMissed(raw) {
    if (raw === true) return {};
    if (!isObj(raw)) return null;
    var c = cleanText(raw.comment);
    return c.trim() === '' ? {} : { comment: c };
  }

  function isEmpty(o) {
    return Object.keys(o).length === 0;
  }

  /**
   * Read a grades object (from storage or an imported file) back into state, keeping only
   * the ids this sheet knows and the values the sheet can show. Returns { state, dropped }:
   * `dropped` counts entries for ids not on this sheet, so the page can say so. Throws on
   * something that is not a grades file at all, or a file for a different session.
   */
  function readGrades(raw, sheet) {
    if (!isObj(raw) || raw.format !== FORMAT) throw new Error('This is not a PopTruth grades file.');
    if (raw.v !== VERSION) throw new Error('This grades file is version ' + raw.v + '; this sheet reads version ' + VERSION + '.');
    if (raw.session_id !== sheet.session_id) {
      throw new Error('These grades are for session ' + raw.session_id + ', not ' + sheet.session_id + '.');
    }
    var verdictIds = {};
    var unratedIds = {};
    var lineIds = {};
    sheet.items.forEach(function (i) { (i.kind === 'verdict' ? verdictIds : unratedIds)[i.id] = true; });
    sheet.lines.forEach(function (l) { lineIds[l.id] = true; });

    var state = emptyState(sheet.session_id);
    var dropped = 0;
    function take(src, known, clean, dest) {
      if (!isObj(src)) return;
      Object.keys(src).forEach(function (id) {
        if (!known[id]) { dropped++; return; }
        var e = clean(src[id]);
        if (e === null) return;
        if (dest === state.missed || !isEmpty(e)) dest[id] = e;
      });
    }
    take(raw.verdicts, verdictIds, cleanVerdict, state.verdicts);
    take(raw.unrated, unratedIds, cleanUnrated, state.unrated);
    take(raw.missed, lineIds, cleanMissed, state.missed);
    state.overall = cleanText(raw.overall);
    return { state: state, dropped: dropped };
  }

  /** Set one field of one entry; an empty value removes the field, an empty entry the entry. */
  function setField(state, group, id, key, value) {
    var entry = Object.assign({}, state[group][id] || {});
    if (value === null || value === undefined || value === '') delete entry[key];
    else entry[key] = value;
    var next = Object.assign({}, state);
    next[group] = Object.assign({}, state[group]);
    if (isEmpty(entry)) delete next[group][id];
    else next[group][id] = entry;
    return next;
  }

  function setMissed(state, lineId, flagged, comment) {
    var next = Object.assign({}, state, { missed: Object.assign({}, state.missed) });
    if (!flagged) delete next.missed[lineId];
    else next.missed[lineId] = comment && comment.trim() !== '' ? { comment: cleanText(comment) } : {};
    return next;
  }

  function hasAnything(state) {
    return !isEmpty(state.verdicts) || !isEmpty(state.unrated) || !isEmpty(state.missed) || state.overall.trim() !== '';
  }

  /**
   * The exported file: the state plus what the grader was looking at, so the file is
   * readable on its own. `importGrades` reads only the state fields; the snapshot is
   * context.
   */
  function exportFile(state, sheet, now) {
    var snapshot = {};
    sheet.items.forEach(function (i) {
      snapshot[i.id] = {
        kind: i.kind,
        card_number: i.kind === 'verdict' ? i.card_number : null,
        said_at: i.said_at,
        speaker: i.speaker ? i.speaker.label : null,
        claim: i.claim,
        rating: i.kind === 'verdict' ? i.verdict : null,
        reason: i.kind === 'unrated' ? i.reason_code : null,
      };
    });
    return {
      format: FORMAT,
      v: VERSION,
      session_id: sheet.session_id,
      title: sheet.title,
      exported_at: now.toISOString(),
      verdicts: state.verdicts,
      unrated: state.unrated,
      missed: state.missed,
      overall: state.overall,
      items: snapshot,
    };
  }

  // ── Summary ────────────────────────────────────────────────────────────────

  function tally(entries, key) {
    var t = { yes: 0, no: 0, unsure: 0 };
    entries.forEach(function (e) {
      if (e && t[e[key]] !== undefined) t[e[key]]++;
    });
    t.decided = t.yes + t.no;
    return t;
  }

  function verdictProgress(entry) {
    var n = 0;
    VERDICT_KEYS.forEach(function (k) { if (entry && entry[k]) n++; });
    return n;
  }

  function touched(entry) {
    return !!entry && !isEmpty(entry);
  }

  function summarize(state, sheet) {
    var verdicts = sheet.items.filter(function (i) { return i.kind === 'verdict'; });
    var unrated = sheet.items.filter(function (i) { return i.kind === 'unrated'; });
    var vEntries = verdicts.map(function (i) { return state.verdicts[i.id]; });
    var uEntries = unrated.map(function (i) { return state.unrated[i.id]; });
    var severity = {};
    SEVERITIES.forEach(function (s) { severity[s.value] = 0; });
    vEntries.forEach(function (e) { if (e && e.severity) severity[e.severity]++; });
    var ratingChanged = 0;
    verdicts.forEach(function (i) {
      var e = state.verdicts[i.id];
      if (e && e.correct_rating && e.correct_rating !== i.verdict) ratingChanged++;
    });
    return {
      verdicts: {
        total: verdicts.length,
        started: vEntries.filter(touched).length,
        complete: vEntries.filter(function (e) { return verdictProgress(e) === VERDICT_KEYS.length; }).length,
      },
      unrated: {
        total: unrated.length,
        started: uEntries.filter(touched).length,
        complete: uEntries.filter(function (e) { return !!(e && e.right_not_to_rate); }).length,
      },
      questions: VERDICT_QUESTIONS.map(function (q) {
        return { key: q.key, label: q.label, tally: tally(vEntries, q.key) };
      }),
      right_not_to_rate: tally(uEntries, 'right_not_to_rate'),
      severity: severity,
      rating_changed: ratingChanged,
      missed: Object.keys(state.missed).length,
    };
  }

  /** "4/5", plus " · 1 unsure" when any. "—" when nothing is decided. */
  function tallyText(t) {
    if (t.decided === 0 && t.unsure === 0) return '—';
    return t.yes + '/' + t.decided + (t.unsure ? ' · ' + t.unsure + ' unsure' : '');
  }

  // ── Keys ───────────────────────────────────────────────────────────────────
  //
  // One key → one action, decided here so the table is testable. The page only runs
  // these when focus is not in a text field or a select.

  var KEYS = [
    { keys: ['j'], action: 'next', help: 'Next item' },
    { keys: ['k'], action: 'prev', help: 'Previous item' },
    { keys: ['l', 'ArrowRight'], action: 'nextQuestion', help: 'Next question' },
    { keys: ['h', 'ArrowLeft'], action: 'prevQuestion', help: 'Previous question' },
    { keys: ['1', 'y'], action: 'answer:yes', help: 'Yes, then next question' },
    { keys: ['2', 'n'], action: 'answer:no', help: 'No, then next question' },
    { keys: ['3', 'u'], action: 'answer:unsure', help: 'Unsure, then next question' },
    { keys: ['0', 'x'], action: 'answer:clear', help: 'Clear this answer' },
    { keys: ['a'], action: 'allYes', help: 'Yes to every unanswered question' },
    { keys: ['r'], action: 'focus:rating', help: 'Correct rating (should be)' },
    { keys: ['s'], action: 'focus:severity', help: 'Severity' },
    { keys: ['c'], action: 'focus:comment', help: 'Comment' },
    { keys: ['e'], action: 'toggleExplanation', help: 'Show or hide the panel explanation' },
    { keys: ['m'], action: 'missed', help: 'Transcript line: flag a missed claim' },
    { keys: ['?'], action: 'help', help: 'Show these keys' },
  ];

  var KEY_ACTION = {};
  KEYS.forEach(function (k) { k.keys.forEach(function (key) { KEY_ACTION[key] = k.action; }); });

  function actionFor(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return null;
    return KEY_ACTION[ev.key] || null;
  }

  /** Answering moves on to the next question; it stays on the last one. */
  function afterAnswer(index, count) {
    return Math.min(index + 1, count - 1);
  }

  // ── Small formatting ───────────────────────────────────────────────────────

  function fmtTs(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--:--';
    var s = Math.floor(sec);
    var h = Math.floor(s / 3600);
    var m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    var r = String(s % 60).padStart(2, '0');
    return h > 0 ? h + ':' + m + ':' + r : m + ':' + r;
  }

  function safeHref(u) {
    if (typeof u !== 'string') return null;
    return /^https?:\/\//i.test(u) ? u : null;
  }

  /**
   * The lines to show around a claim: `before` lines ahead of its first source line and
   * `after` past its last. Indices into `lines`. Empty when no source line is known.
   */
  function contextRange(lines, lineIds, before, after) {
    var idx = [];
    lines.forEach(function (l, i) { if (lineIds.indexOf(l.id) !== -1) idx.push(i); });
    if (idx.length === 0) return [];
    var from = Math.max(0, idx[0] - before);
    var to = Math.min(lines.length - 1, idx[idx.length - 1] + after);
    var out = [];
    for (var i = from; i <= to; i++) out.push(i);
    return out;
  }

  root.PopTruthSheetCore = {
    FORMAT: FORMAT,
    VERSION: VERSION,
    VERDICT_QUESTIONS: VERDICT_QUESTIONS,
    UNRATED_QUESTIONS: UNRATED_QUESTIONS,
    ANSWERS: ANSWERS,
    RATINGS: RATINGS,
    SHOULD_BE: SHOULD_BE,
    SEVERITIES: SEVERITIES,
    KEYS: KEYS,
    emptyState: emptyState,
    readGrades: readGrades,
    setField: setField,
    setMissed: setMissed,
    hasAnything: hasAnything,
    exportFile: exportFile,
    summarize: summarize,
    tallyText: tallyText,
    verdictProgress: verdictProgress,
    actionFor: actionFor,
    afterAnswer: afterAnswer,
    fmtTs: fmtTs,
    safeHref: safeHref,
    contextRange: contextRange,
  };
})(typeof window !== 'undefined' ? window : globalThis);
