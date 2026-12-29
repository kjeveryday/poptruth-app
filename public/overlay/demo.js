// ── Demo mode (?demo=1) ──────────────────────────────────────────────────────
//
// Replays a scripted sequence through the exact same dispatch() a WebSocket message takes: no
// server, no pointer, no keyboard. It exists so the page can be reviewed and its motion judged
// without the pipeline, and it is what the visual checks drive (design/concepts/_checks/).
//
// FICTIONAL throughout: the Port Alder mayoral debate, Rhea Calloway and Mateo Brandt, invented
// publishers and invented marks. Nothing here is a real person, outlet or figure.
//
//   ?demo=1                  the loop (about two minutes)
//   ?demo=1&scenario=worst   the worst case held still: heaviest cards, a pin, the scoreboard full
//   ?demo=1&scenario=headline  a headline receipt beside a quoted passage, held still
//   ?demo=1&scenario=unnamed   a card whose speaker is not yet confirmed airs with no name, then is
//                              named in place when he introduces himself (the loop has it too, at 66 s)
//   ?rm=1                    reduced motion
//
// The demo sends what the composer would (server/src/overlay/composer.ts): card, limits, pin,
// scoreboard with marks, scene. The page enforces the band's capacity itself, exactly as it does
// against a real server.

(function () {
  'use strict';

  const A = 'spk_calloway';
  const B = 'spk_brandt';
  const NAMES = { [A]: 'Rhea Calloway', [B]: 'Mateo Brandt' };

  // ── Invented publisher marks: a dark tile and a white line glyph (data: URIs, no network) ──
  const mk = (bg, path) =>
    'data:image/svg+xml,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="' + bg + '"/>' +
      '<g fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">' + path + '</g></svg>');
  const MARKS = {
    'harbor-data.example': mk('#0f5e63', '<path d="M4 9c2.5-2.5 4.5 2.5 8 0s5.5 2.5 8 0M4 15c2.5-2.5 4.5 2.5 8 0s5.5 2.5 8 0"/>'),
    'port-alder-ledger.example': mk('#2c2547', '<path d="M4 5.5h6a2 2 0 0 1 2 2V19a2 2 0 0 0-2-2H4zM20 5.5h-6a2 2 0 0 0-2 2V19a2 2 0 0 1 2-2h6z"/>'),
    'transit-board.example': mk('#6b3a1e', '<path d="M5 12h13M13 6.5l5.5 5.5-5.5 5.5"/>'),
    'tidewater-stats.example': mk('#2f5233', '<path d="M5 19v-7M10 19V6M15 19v-9M20 19V4"/>'),
    'alder-civic-review.example': mk('#5b2a6e', '<path d="M3.5 9.5 12 4.5l8.5 5M5.5 11v7M10 11v7M14 11v7M18.5 11v7M3.5 20h17"/>'),
    'harbor-rent.example': mk('#6a5a14', '<path d="M4 12 12 5l8 7M6.5 10.5V20h11v-9.5M10 20v-6h4v6"/>'),
    'lantern-check.example': mk('#7a4a0a', '<path d="M9 4h6M8.5 7h7l1 3v7l-1 3h-7l-1-3v-7zM12 7v13"/>'),
  };

  // ── Scoreboard state, kept the way the server's view keeps it ──
  let S;
  function resetScore() { S = { [A]: { marks: [], corr: 0, retr: 0 }, [B]: { marks: [], corr: 0, retr: 0 } }; }
  function tally(id) {
    const s = S[id];
    const held = s.marks.filter((m) => m.state === 'held').length;
    const miss = s.marks.filter((m) => m.state === 'miss').length;
    const prov = s.marks.filter((m) => m.state === 'provisional').length;
    const counts = { TRUE: 0, 'SUBSTANTIALLY TRUE': 0, MISLEADING: 0, FALSE: 0 };
    s.marks.forEach((m) => { counts[m.verdict] += 1; });
    return {
      roster_id: id, label: NAMES[id], off_roster: false, counts, total: s.marks.length, checked: s.marks.length,
      held_up: held, did_not_hold_up: miss, provisional: prov, unrated: 0,
      marks: s.marks.map((m) => ({ ...m })), corrections: s.corr, retractions: s.retr,
    };
  }
  const board = () => ({ type: 'scoreboard', tallies: [tally(A), tally(B)] });
  const markFor = (n, verdict, opts) => {
    opts = opts || {};
    const heldVerdict = verdict === 'TRUE' || verdict === 'SUBSTANTIALLY TRUE';
    return { card_number: n, state: opts.prov || opts.split ? 'provisional' : heldVerdict ? 'held' : 'miss', verdict, split: !!opts.split };
  };

  // ── Card builders: what the composer sends ──
  const hl = (quote, part) => { const i = quote.indexOf(part); return i < 0 ? null : { start: i, end: i + part.length }; };
  function receipt(publisher, host, date, quote, figure) {
    return { publisher, date, quote, highlight: figure ? hl(quote, figure) : null, host };
  }
  /** A receipt whose words are the article's headline, not a passage of it (`receipt.headline`). */
  function headlineReceipt(publisher, host, date, title, figure) {
    return Object.assign(receipt(publisher, host, date, title, figure), { headline: true });
  }
  function verdictCard(o) {
    return {
      kind: 'verdict', id: o.id, short_id: o.n, media_ts: o.ts, marked: !!o.prov,
      panel_outcome: o.lenses ? 'split' : 'unanimous', claim_label: o.label, receipt: o.receipt,
      ...(o.priorHost ? { prior_check_host: o.priorHost } : {}),
      payload: {
        claim: o.claim, claim_label: o.label, verdict: o.verdict,
        explanation: 'MODEL EXPLANATION. This sentence must never appear on the overlay face.',
        speaker_roster_id: o.spk, source_utterance_ids: [], sources: [],
        confidence: o.prov ? 0.55 : 0.9, confidence_label: o.prov ? 'LOW' : 'HIGH',
        panel: { outcome: o.lenses ? 'split' : 'unanimous', lens_verdicts: o.lenses || { evidence: o.verdict, sources: o.verdict, framing: o.verdict } },
        ...(o.prior ? { prior_check: o.prior } : {}),
      },
    };
  }

  const V = {
    v1: verdictCard({
      id: 'v1', n: 14, ts: 1264, spk: A, verdict: 'TRUE', label: 'Permit backlog cut in half',
      claim: 'Open permit applications fell from 1,840 to 905',
      receipt: receipt('Harbor Municipal Data Office', 'harbor-data.example', 'Jan 2026',
        'Open applications stood at 905 at year-end 2025, down from 1,840 three years earlier.', '905'),
    }),
    v2: verdictCard({
      id: 'v2', n: 15, ts: 1306, spk: B, verdict: 'FALSE', label: 'Bus fares up 50% since 2023',
      claim: 'Fares are up 50% since 2023',
      receipt: receipt('Port Alder Ledger', 'port-alder-ledger.example', 'Jun 2023',
        'Base adult fare rises from $1.50 to $2.00 on July 1.', '$2.00'),
    }),
    v3: verdictCard({
      id: 'v3', n: 16, ts: 1339, spk: A, verdict: 'MISLEADING', prov: true, label: 'Crime down every year in office',
      claim: 'Crime is down every year, and violent offences fell 2.1% a year',
      receipt: receipt('Tidewater Statistical Bureau', 'tidewater-stats.example', 'Feb 2026',
        'Reported violent offences rose 2.1% in 2023 before falling in 2024 and 2025.', '2.1%'),
    }),
    v4: verdictCard({
      id: 'v4', n: 17, ts: 1385, spk: B, verdict: 'MISLEADING', label: 'Harbor levy earns more than it costs',
      claim: 'The harbor levy raised $4.2 million against $3.1 million in costs',
      lenses: { evidence: 'SUBSTANTIALLY TRUE', sources: 'MISLEADING', framing: 'MISLEADING' },
      receipt: receipt('Harbor Municipal Data Office', 'harbor-data.example', 'Mar 2026',
        'The levy raised $4.2 million in 2025; administrative costs were $3.1 million.', '$3.1 million'),
    }),
    v5: verdictCard({
      id: 'v5', n: 18, ts: 1428, spk: A, verdict: 'SUBSTANTIALLY TRUE', label: 'Lowest unemployment in a decade',
      claim: 'Unemployment is 3.9%, the lowest in ten years',
      receipt: receipt('Port Alder Workforce Board', null, 'Jan 2026',
        'Unemployment averaged 3.9% in 2025, the lowest annual rate since 2016.', '3.9%'),
      prior: { publisher: 'Lantern Check', rating: 'Mostly true', url: 'https://lantern-check.example/c/9', stale: false }, priorHost: 'lantern-check.example',
    }),
    v6: verdictCard({
      id: 'v6', n: 19, ts: 1450, spk: B, verdict: 'MISLEADING', label: 'Ferry subsidy up, service down',
      claim: 'The ferry subsidy rose to $7.8M',
      receipt: receipt('Alder Civic Review', 'alder-civic-review.example', 'Nov 2025',
        'The ferry subsidy rose from $5.1M to $7.8M over five years as fuel costs climbed 41%.', '$7.8M'),
    }),
    v7: verdictCard({
      id: 'v7', n: 20, ts: 1471, spk: B, verdict: 'FALSE', label: 'Rents up 30% in four years',
      claim: 'Rents are up 30% in four years, to $1,935',
      receipt: receipt('Harbor Rent Survey', 'harbor-rent.example', 'Dec 2025',
        'Median asking rent rose from $1,640 to $1,935.', '$1,935'),
    }),
  };
  const CORR = {
    kind: 'correction', id: 'corr1', target_id: 'v2', media_ts: 1503, original_media_ts: 1306, original_short_id: 15,
    claim: 'Fares are up 50% since 2023', claim_label: 'Bus fares up 50% since 2023',
    from_verdict: 'FALSE', to_verdict: 'TRUE', explanation: 'MODEL EXPLANATION. Must never appear on the overlay face.',
    sources: [], corrected_by: 'system',
    receipt: receipt('Port Alder Transit Board', 'transit-board.example', 'Dec 2023',
      'The board approved a further adjustment, to $2.25, effective January 2024.', '$2.25'),
  };
  const RHET = {
    kind: 'rhetoric', id: 'r1', media_ts: 1361, marked: false,
    payload: {
      technique: 'straw_man', speaker_roster_id: B, target_roster_id: A, source_utterance_ids: [],
      summary: 'MODEL SUMMARY. Must never appear on the overlay face.',
      quoted_span: { event_id: 'e1', text: 'She wants to ban all new building downtown.', media_ts: 1361 },
      referent_span: { event_id: 'e2', text: 'I support downtown building, with a twenty percent affordable-housing requirement.', media_ts: 852 },
      confidence: 0.88, confidence_label: 'HIGH', lens_votes: { a: true, b: true, c: false },
    },
  };
  const RATE = {
    kind: 'rhetoric', id: 'k1', media_ts: 1523, marked: false,
    payload: {
      technique: 'gish_gallop', speaker_roster_id: B, claims_per_minute: 4, unsupported_ratio: 7 / 12, window_s: 180,
      confidence: 0.91, confidence_label: 'HIGH', others: [{ speaker_roster_id: A, claims: 9, unsupported: 4 }],
    },
  };
  const bubble = (id, spk, topic, headline, source, published, host) => ({
    kind: 'context', id, media_ts: 1290, marked: false,
    face: { big: null, label: topic, icon: null, date: published, host },
    payload: {
      kind: 'record_context', subject_roster_id: spk, topic, headline, detail: 'MODEL DETAIL. Must never appear on the overlay face.',
      source: { url: 'https://' + host + '/a', publisher: source, published }, confidence: 0.9, relevance: 0.9,
    },
  });
  const H1 = bubble('b1', B, 'Northshore Bus Co-op', 'Ran the Northshore Bus Co-op, 2014–2020', 'Port Alder Ledger', '2018', 'port-alder-ledger.example');
  H1.face.big = '2014–2020'; H1.face.icon = 'bus';
  const H2 = bubble('b2', A, 'Harbor Board chair', 'Chaired the Harbor Board, 2015–2021', 'Alder Civic Review', '2019', 'alder-civic-review.example');
  H2.face.big = '2015–2021'; H2.face.icon = 'anchor';

  const LINES = [
    ['Rhea Calloway', 'The permit backlog was nearly nineteen hundred. Today it is under a thousand.'],
    ['Mateo Brandt', 'Ask anyone who rides the bus. It costs half again what it did in 2023.'],
    ['Rhea Calloway', 'Crime has come down every year I have been mayor. Our officers earned that.'],
    ['Mateo Brandt', 'She wants to ban all new building downtown. That is not what this city needs.'],
    ['Moderator', 'Mr. Brandt, your response on the harbor levy. Forty-five seconds.'],
    ['Mateo Brandt', 'That levy brings in more than it costs us. Anyone can see it in the numbers, and I will say it again.'],
    ['Rhea Calloway', 'Unemployment is at its lowest in ten years. That did not happen by accident.'],
    ['Mateo Brandt', 'The ferry subsidy has gone up five years running while the service got worse.'],
    ['Mateo Brandt', 'Rents are up thirty percent in four years. Families are leaving the harbor districts, and fast.'],
    ['Rhea Calloway', 'We can disagree on priorities without disagreeing on the facts in front of us, and that matters.'],
  ];
  const tick = (i) => ({ type: 'ticker', speaker_label: LINES[i][0], text: LINES[i][1], suppressed: false });

  // ── The script: [seconds, message or function] ──
  function build(sid) {
    resetScore();
    const out = [];
    const at = (t, m) => out.push([t, m]);
    const card = (t, c) => at(t, { type: 'card', card: c });
    const add = (id, m) => { S[id].marks.push(m); };
    const LIM = (pin) => ({
      type: 'limits', unpinned_limit: { verdict: pin ? 1 : 2, rhetoric: 1, context: 1 },
      pinned: { verdict: pin || null, rhetoric: null, context: null }, popup_limit: pin ? 1 : 2,
    });

    at(0, { type: 'hello', layout: 'solo', session_id: sid });
    at(0, LIM(null));
    at(0.1, { type: 'scene', scene: 'starting', previous: null });
    at(3.6, { type: 'scene', scene: 'live', previous: 'starting' });
    at(4.2, { type: 'scoreboard', tallies: [tally(A), tally(B)] });
    at(5.0, tick(0));
    at(5.8, { type: 'research', track: 'verdict', stage: 'searching', detail: '' });

    at(7.0, () => { add(A, markFor(14, 'TRUE')); return [{ type: 'card', card: V.v1 }, { type: 'research', track: 'verdict', stage: 'done', detail: '' }, board()]; });
    at(11.6, { type: 'card', card: H1 });
    at(14.0, tick(1));
    at(17.0, () => { add(B, markFor(15, 'FALSE')); return [{ type: 'card', card: V.v2 }, board()]; });
    at(21.0, tick(2));
    at(22.5, () => { add(A, markFor(16, 'MISLEADING', { prov: true })); return [{ type: 'card', card: V.v3 }, board()]; });
    at(27.0, tick(3));
    at(28.0, { type: 'card', card: RHET });
    at(32.0, tick(4));
    at(34.5, () => { add(B, markFor(17, 'MISLEADING', { split: true })); return [{ type: 'card', card: V.v4 }, board()]; });
    at(38.0, tick(5));
    at(40.5, () => { add(A, markFor(18, 'SUBSTANTIALLY TRUE')); return [{ type: 'card', card: V.v5 }, board()]; });
    at(44.0, tick(6));
    at(46.0, () => { add(B, markFor(19, 'MISLEADING')); return [{ type: 'card', card: V.v6 }, board()]; });
    at(48.5, [{ type: 'pin', card_id: 'v6' }, LIM('v6')]);
    at(50.0, tick(7));
    at(52.0, () => { add(B, markFor(20, 'FALSE')); return [{ type: 'card', card: V.v7 }, board()]; });
    at(55.0, tick(8));
    at(57.0, () => { const m = S[B].marks.findIndex((x) => x.card_number === 20); S[B].marks.splice(m, 1); S[B].retr += 1; return [{ type: 'retract', card_id: 'v7', reason: 'vetoed' }, board()]; });
    at(61.0, [{ type: 'unpin', card_id: 'v6' }, LIM(null)]);
    at(64.0, () => {
      const m = S[B].marks.find((x) => x.card_number === 15); m.verdict = 'TRUE'; m.state = 'held'; S[B].corr += 1;
      return [{ type: 'card', card: CORR }, board()];
    });
    unnamedSteps(at, 65.8); // the unnamed card at 66.4, named at 70.2
    at(70.0, { type: 'card', card: RATE });
    at(71.5, tick(9));
    at(76.0, { type: 'card', card: H2 });
    at(80.0, { type: 'relabel', roster_id: A, label: 'Mayor Calloway' });
    at(84.0, { type: 'layout', mode: 'companion' });
    at(92.0, { type: 'layout', mode: 'solo' });
    at(94.0, { type: 'kill', region: 'context' });
    at(97.0, { type: 'revive', region: 'context' });
    at(99.0, { type: 'poll', state: { phase: 'open', claim_text: 'The harbor levy earns more than it costs', closes_in_s: 6 } });
    at(105.5, { type: 'poll', state: { phase: 'closed', votes: { TRUE: 210, FALSE: 190, MISLEADING: 380 }, audience_answer: 'MISLEADING' } });
    at(107.0, { type: 'poll', state: { phase: 'revealed', verdict: 'MISLEADING', audience_correct: true } });
    at(111.0, { type: 'poll', state: { phase: 'cleared' } });
    at(113.0, { type: 'scene', scene: 'brb', previous: 'live' });
    at(117.0, { type: 'scene', scene: 'live', previous: 'brb' });
    at(119.0, { type: 'kill', region: 'all' });
    at(121.0, () => [{ type: 'scene', scene: 'recap', previous: 'live', recap: { title: 'Port Alder Mayoral Debate', tallies: [tally(A), tally(B)], audience_score: null } }]);
    at(124.0, { type: 'session_end', score: null });
    return out;
  }

  // ── The worst case, held still: heaviest cards, a pin, a full scoreboard, a long ticker line ──
  function worst(sid) {
    resetScore();
    const out = [];
    const at = (t, m) => out.push([t, m]);
    const heavyReceipt = receipt('Harbor Municipal Data Office of the Port Alder Council', 'harbor-data.example', 'Mar 2026',
      '\u2026staffing increase in the planning office, open applications stood at 905 at year-end\u2026', '905');
    const heavy = (o) => verdictCard(Object.assign({
      id: 'w1', n: 31, ts: 1420, spk: A, verdict: 'SUBSTANTIALLY TRUE', prov: true,
      label: 'Harbor levy raises more than it costs to run', claim: 'The permit backlog is now 905', receipt: heavyReceipt,
      prior: { publisher: 'Lantern Check', rating: 'Mostly true', url: 'https://lantern-check.example/c/9', stale: true }, priorHost: 'lantern-check.example',
    }, o));
    for (let i = 0; i < 9; i++) S[A].marks.push(markFor(i + 1, i % 4 === 0 ? 'FALSE' : i % 4 === 1 ? 'MISLEADING' : 'TRUE', { prov: i === 5, split: i === 6 }));
    for (let i = 0; i < 7; i++) S[B].marks.push(markFor(i + 10, i % 3 === 0 ? 'FALSE' : 'TRUE'));
    S[A].corr = 2; S[B].retr = 1;
    at(0, { type: 'hello', layout: 'solo', session_id: sid });
    at(0, { type: 'limits', unpinned_limit: { verdict: 1, rhetoric: 1, context: 1 }, pinned: { verdict: 'w1', rhetoric: null, context: null }, popup_limit: 1 });
    at(0.1, board());
    at(0.2, { type: 'ticker', speaker_label: 'Mateo Brandt', text: LINES[8][1] + ' ' + LINES[5][1], suppressed: false });
    at(0.3, { type: 'card', card: heavy({}) });
    at(0.4, [{ type: 'pin', card_id: 'w1' }]);
    at(0.5, { type: 'card', card: verdictCard({
      id: 'w2', n: 32, ts: 1440, spk: B, verdict: 'MISLEADING', label: 'Harbor levy raises more than it costs to run',
      claim: 'The levy raised $4.2 million against $3.1 million in costs', lenses: { evidence: 'SUBSTANTIALLY TRUE', sources: 'MISLEADING', framing: 'FALSE' },
      receipt: heavyReceipt, prior: { publisher: 'Lantern Check', rating: 'Mostly true', url: 'https://lantern-check.example/c/9', stale: false }, priorHost: 'lantern-check.example',
    }) });
    return out;
  }

  // ── A speaker not yet confirmed ──
  // First-voice order guessed Calloway for the voice that is Brandt. The composer sends the card
  // with no speaker (`unnamed: ['speaker']`), credits no tally, and keeps the ticker chip blank.
  // When Brandt introduces himself (or the producer confirms the voice) the same card is named
  // in place with `relabel_card`, and the scoreboard takes the mark.
  const UNNAMED = (() => {
    const c = verdictCard({
      id: 'u1', n: 21, ts: 1488, spk: null, verdict: 'FALSE', label: 'Ferry crossings cut by a third',
      claim: 'Weekday ferry crossings were cut by a third',
      receipt: receipt('Alder Civic Review', 'alder-civic-review.example', 'Apr 2026',
        'Weekday crossings fell from 48 to 40 after the March timetable change.', '40'),
    });
    c.unnamed = ['speaker'];
    return c;
  })();
  const UNNAMED_LINE = 'They cut the ferry by a third. Ask anyone who waits at the dock.';
  function unnamedSteps(at, t0) {
    at(t0, { type: 'ticker', speaker_label: '', text: UNNAMED_LINE, suppressed: false });
    at(t0 + 0.6, { type: 'card', card: UNNAMED });
    // The introduction confirms the voice on the very line that contains it, so that line is named.
    at(t0 + 4.2, { type: 'ticker', speaker_label: NAMES[B], text: 'Thank you. My name is Mateo Brandt, and I have lived in the harbor district for twenty years.', suppressed: false });
    at(t0 + 4.4, () => {
      add(B, markFor(21, 'FALSE'));
      return [{ type: 'relabel_card', card_id: 'u1', slot: 'speaker', roster_id: B, label: NAMES[B] }, board()];
    });
  }
  function add(id, m) { S[id].marks.push(m); }

  function unnamed(sid) {
    resetScore();
    const out = [];
    const at = (t, m) => out.push([t, m]);
    S[A].marks.push(markFor(14, 'TRUE'));
    at(0, { type: 'hello', layout: 'solo', session_id: sid });
    at(0, { type: 'limits', unpinned_limit: { verdict: 2, rhetoric: 1, context: 1 }, pinned: { verdict: null, rhetoric: null, context: null }, popup_limit: 2 });
    at(0.1, board());
    unnamedSteps(at, 0.2);
    return out;
  }

  // ── A headline receipt beside a quoted passage, held still ──
  function headline(sid) {
    resetScore();
    const out = [];
    const at = (t, m) => out.push([t, m]);
    S[A].marks.push(markFor(14, 'TRUE'));
    S[B].marks.push(markFor(15, 'FALSE'));
    at(0, { type: 'hello', layout: 'solo', session_id: sid });
    at(0, { type: 'limits', unpinned_limit: { verdict: 2, rhetoric: 1, context: 1 }, pinned: { verdict: null, rhetoric: null, context: null }, popup_limit: 2 });
    at(0.1, board());
    at(0.2, tick(1));
    at(0.3, { type: 'card', card: V.v1 });
    at(0.4, { type: 'card', card: verdictCard({
      id: 'hl1', n: 15, ts: 1306, spk: B, verdict: 'FALSE', label: 'Bus fares up 50% since 2023',
      claim: 'Fares are up 50% since 2023',
      receipt: headlineReceipt('Port Alder Ledger', 'port-alder-ledger.example', 'Jun 2023',
        'Transit board raises base fare to $2.00, first increase since 2016', '$2.00'),
    }) });
    return out;
  }

  let runs = 0;
  function play(script, loop) {
    const sid = 'ses_demo_' + (++runs);
    const steps = script(sid);
    let last = 0;
    for (const [t, m] of steps) {
      last = Math.max(last, t);
      setTimeout(() => {
        const msgs = typeof m === 'function' ? m() : Array.isArray(m) ? m : [m];
        msgs.forEach((x) => window.PopTruthOverlay.dispatch(x));
      }, t * 1000);
    }
    if (loop) setTimeout(() => play(script, true), (last + 5) * 1000);
  }

  window.PopTruthDemo = {
    names: NAMES,
    run() {
      Object.assign(window.PopTruthOverlay.MARK_OVERRIDES, MARKS);
      const scenario = new URLSearchParams(location.search).get('scenario');
      if (scenario === 'worst') play(worst, false);
      else if (scenario === 'headline') play(headline, false);
      else if (scenario === 'unnamed') play(unnamed, false);
      else play(build, true);
    },
    build,
  };
})();
