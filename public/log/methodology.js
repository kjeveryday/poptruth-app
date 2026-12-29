/* ── PopTruth log — methodology page ──────────────────────────────────────────
 *
 * Fills the generated parts of methodology.html: the rating definitions and principles,
 * the glossary (other publishers' ratings, terms, not-rated reasons), the measured
 * accuracy, the corrections list, and the source blocklist and allowlist. The prose
 * around them is static.
 *
 * `render(root, data)` is used twice: by this page after it fetches
 * /log/api/public/methodology, and by the single-file export, which hands it the
 * same data inlined. It never states an accuracy figure of its own: with no grades
 * it says "not yet measured" and nothing else.
 *
 * Text goes in with textContent only (see log.js).
 */
(function () {
  'use strict';

  var C = window.PopTruthLogCore;

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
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

  function fill(root, id, children) {
    var el = root.querySelector('#' + id);
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
    children.forEach(function (c) { if (c) el.appendChild(c); });
  }

  // ── Accuracy ───────────────────────────────────────────────────────────────

  function accuracyNodes(acc) {
    if (!acc) {
      return [h('div', { class: 'callout' },
        h('strong', { text: 'Not yet measured. ' }),
        'No one has yet checked these ratings against their sources by hand, so this page makes no claim about how often they are right.')];
    }
    var min = acc.min_graded_for_percentage;
    var o = acc.overall;
    var nodes = [];
    nodes.push(h('p', null,
      'A person has reviewed ' + o.claims_graded + ' of the ' + acc.claims_total + ' rated claims in this log, marking whether the speaker was right, whether the rating was correct, and whether the cited source supports it.'));
    var table = h('table', null,
      h('thead', null, h('tr', null, h('th', { text: '' }), h('th', { text: 'Claims reviewed' }), h('th', { text: 'Right speaker' }), h('th', { text: 'Rating correct' }), h('th', { text: 'Source supports it' }))));
    var body = h('tbody');
    function row(label, b) {
      body.appendChild(h('tr', null, h('th', { scope: 'row', text: label }), h('td', { text: String(b.claims_graded) }),
        h('td', { text: C.tallyText(b.speaker, min) }), h('td', { text: C.tallyText(b.verdict, min) }), h('td', { text: C.tallyText(b.source, min) })));
    }
    row('All speakers', o);
    acc.by_speaker.forEach(function (s) { row(s.label, s); });
    table.appendChild(body);
    nodes.push(table);
    var small = o.verdict.graded < min;
    nodes.push(h('div', { class: 'callout warn' },
      small
        ? 'Too few ratings have been reviewed (fewer than ' + min + ') to quote a percentage, so only counts are shown. Do not read these as an accuracy rate.'
        : 'These figures come from one reviewer, on the claims they chose to review. They are not a random sample, and they describe this event only.'));
    return nodes;
  }

  // ── Rating definitions (verdict/definitions.ts, as the checks are given them) ──

  function sentence(text) {
    var t = String(text || '');
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  /** Our ratings, as the checks are given them. UNVERIFIABLE is named by what a reader sees instead. */
  function definitionsNodes(r) {
    if (!r || !r.definitions || !r.definitions.length) return [h('p', null, 'The rating definitions could not be loaded here.')];
    var body = h('tbody');
    r.definitions.forEach(function (d) {
      body.appendChild(d.never_aired
        ? h('tr', null, h('td', { class: 'gkc' }, glyph('help')), h('th', { scope: 'row', text: 'Not rated' }),
          h('td', null, sentence(d.definition) + ' Never shown as a rating: the claim appears in the log as ', h('em', { text: 'checked, not rated' }), '.'))
        : h('tr', null, h('td', { class: 'gkc' }, verdictGlyph(d.verdict)), h('th', { scope: 'row', text: C.VERDICT_LABEL[d.verdict] || d.verdict }),
          h('td', { text: sentence(d.definition) })));
    });
    return [h('table', { class: 'gk ratings' }, body)];
  }

  function principlesNodes(r) {
    if (!r || !r.principles || !r.principles.length) return [h('p', null, 'The principles could not be loaded here.')];
    var ol = h('ol', { class: 'principles' });
    r.principles.forEach(function (p) {
      ol.appendChild(h('li', null, h('strong', { text: p.name + '. ' }), p.instruction,
        h('details', { class: 'more' }, h('summary', { text: 'Example (invented)' }), h('p', { text: p.example }))));
    });
    return [ol];
  }

  // ── Glossary ───────────────────────────────────────────────────────────────

  var SVGNS = 'http://www.w3.org/2000/svg';
  var VERDICT_SLUG = { 'TRUE': 'true', 'SUBSTANTIALLY TRUE': 'subtrue', 'MISLEADING': 'mislead', 'FALSE': 'false' };

  function glyph(id, cls) {
    var svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var use = document.createElementNS(SVGNS, 'use');
    use.setAttribute('href', '#pt-' + id);
    svg.appendChild(use);
    return h('span', { class: 'gkg' }, svg);
  }

  function verdictGlyph(verdict) {
    var slug = VERDICT_SLUG[verdict];
    if (!slug) return glyph('help');
    var g = glyph('verdict-' + slug, 'ol');
    g.setAttribute('data-v', slug);
    return g;
  }

  /** What a publisher's wording comes to in our terms: a rating, "not rated", or "not converted". */
  function oursNode(verdict) {
    if (verdict === null || verdict === undefined) return h('span', { class: 'ours none' }, 'Not converted');
    if (!VERDICT_SLUG[verdict]) return h('span', { class: 'ours' }, glyph('help'), 'Not rated');
    return h('span', { class: 'ours' }, verdictGlyph(verdict), C.VERDICT_LABEL[verdict] || verdict);
  }

  function conversionNodes(g) {
    if (!g || !g.publishers || !g.publishers.length) return [h('p', null, 'The conversion table could not be loaded here.')];
    var nodes = [];
    g.publishers.forEach(function (p) {
      var sec = h('section', { class: 'conv-pub' }, h('h4', { text: p.name }), p.note ? h('p', { class: 'sm', text: p.note }) : null);
      var ul = h('ul', { class: 'conv' });
      p.rows.forEach(function (r) {
        var also = r.phrases.slice(1);
        ul.appendChild(h('li', null,
          h('div', { class: 'conv-h' },
            h('b', { class: 'theirs', text: r.phrases[0] }),
            h('span', { class: 'arrow', 'aria-label': 'reads as' }, '→'),
            oursNode(r.verdict),
            r.only_for_site ? h('span', { class: 'chip', text: 'only at ' + r.only_for_site }) : null),
          also.length ? h('p', { class: 'sm', text: 'Also: ' + also.join(', ') + '.' }) : null,
          h('p', null, h('span', { class: 'lbl', text: 'What it means: ' }), r.definition),
          h('p', null, h('span', { class: 'lbl', text: 'Why: ' }), r.reason)));
      });
      sec.appendChild(ul);
      nodes.push(sec);
    });
    return nodes;
  }

  /** Terms a viewer meets on the log. The labels are the log's own (log-core.js), so they cannot drift. */
  function termsNodes(g) {
    var P = C.PANEL_TEXT, K = C.CONFIDENCE_TEXT;
    var terms = [
      [P.unanimous, 'unanimous', 'The three independent checks reached the same rating on the same evidence. This is what a high-confidence rating usually looks like.'],
      [P.split, 'split', 'The checks disagreed. The card carries a half-filled sticker and three small glyphs showing how each check voted; the button gives the final rating. It is shown with lower confidence.'],
      [P.overturned, 'overturned', 'A second look at the evidence changed the first answer. The rating shown is the second one, with lower confidence.'],
      [K.HIGH + ', ' + K.MEDIUM.toLowerCase() + ', ' + K.LOW.toLowerCase(), 'confidence', 'How much the checks agreed, shown as one to three bars. It is not the chance that the rating is right: three checks can agree and all be wrong.'],
      ['Provisional', null, 'A rating in the middle confidence band, shown with a dashed outline and a one-bar meter. Read it as a lead, not a finding.'],
      ['Said again', null, 'The speaker repeated a claim that had already been checked. The repeat is not checked or rated again; the original card shows said again ×N, and its button lists when.'],
      ['Receipt', null, 'The slip on a card: a source’s own words, with the figure it shares with the claim highlighted.'],
      ['Headline', null, 'A receipt set upright, without quote marks and tagged Headline, is the source’s headline rather than a passage from the article. A headline is the publisher’s summary; open the source for what the article says.'],
      ['Previously fact-checked', null, 'A professional fact-check of the same claim, with the publisher’s rating in their own words. An hourglass marks an older review: the facts may have changed since. See the table above for how their ratings compare with ours.'],
      ['Corrected', null, 'The rating was changed after it was shown, by our own recheck or by a producer. The old rating stays visible, struck through.'],
      ['Retracted', null, 'The rating was taken down. It stays in the log, struck through, with how long it was on screen.'],
      ['Checked, not rated', null, 'The claim was checked but given no rating. The log gives one of the reasons below.'],
    ];
    // The evidence bar, worded by the server from the numbers the code uses (verdict/evidence-bar.ts).
    if (g && g.evidence_bar) terms.splice(terms.length - 1, 0, ['Evidence bar', null, g.evidence_bar]);
    var dl = h('dl', { class: 'terms' });
    terms.forEach(function (t) {
      dl.appendChild(h('dt', null, t[0], t[1] ? h('span', { class: 'sm', text: ' (' + t[1] + ')' }) : null));
      dl.appendChild(h('dd', { text: t[2] }));
    });
    var nodes = [dl];
    if (g && g.unrated_reasons && g.unrated_reasons.length) {
      nodes.push(h('h4', { id: 'glossary-unrated', text: 'Why a claim was not rated' }));
      var ul = h('ul', { class: 'unrated-reasons' });
      g.unrated_reasons.forEach(function (r) { ul.appendChild(h('li', { text: r })); });
      nodes.push(ul);
    }
    return nodes;
  }

  // ── Corrections ────────────────────────────────────────────────────────────

  function correctionNodes(list, linkBase) {
    if (!list || !list.length) {
      return [h('p', null, 'None so far. No rating in this log has been corrected or taken down.')];
    }
    var ul = h('ul', { class: 'corr' });
    list.forEach(function (c) {
      var when = C.fmtTs(c.media_ts);
      var link = h('a', { href: (linkBase || '') + '#t=' + when, text: when });
      var line;
      if (c.kind === 'correction') {
        line = (c.speaker_label ? c.speaker_label + ': ' : '') + 'rated ' + (C.VERDICT_LABEL[c.from_verdict] || c.from_verdict) +
          ', corrected to ' + (C.VERDICT_LABEL[c.to_verdict] || c.to_verdict || 'could not be verified') +
          ' by ' + (c.by === 'producer' ? 'a producer' : 'the system') + '.';
      } else {
        line = (c.speaker_label ? c.speaker_label + ': ' : '') + (c.aired
          ? (c.from_verdict ? 'rated ' + (C.VERDICT_LABEL[c.from_verdict] || c.from_verdict) + ', then taken down.' : 'a note was shown, then taken down.')
          : 'a rating was prepared and withdrawn before it was shown.');
      }
      var li = h('li', null,
        h('div', null, h('strong', { text: c.kind === 'correction' ? 'Correction' : 'Retraction' }), ' at ', link),
        h('p', { text: '“' + c.claim + '”' }),
        h('p', { text: line }));
      if (c.explanation) li.appendChild(h('p', { text: c.explanation }));
      if (c.sources && c.sources.length) {
        var src = h('ul', { class: 'sources' });
        c.sources.forEach(function (s) {
          var href = C.safeHref(s.url);
          src.appendChild(h('li', { class: 'source' }, h('span', { class: 'pub', text: s.publisher || 'Source' }), ' · ',
            href ? h('a', { href: href, target: '_blank', rel: 'noopener noreferrer', text: s.title || s.url }) : h('span', { text: s.title || s.url || '' })));
        });
        li.appendChild(src);
      }
      ul.appendChild(li);
    });
    return [ul];
  }

  // ── Blocklist ──────────────────────────────────────────────────────────────

  function blocklistNodes(b, sessionVersion) {
    if (!b) return [h('p', null, 'The blocklist could not be loaded here. It is published as docs/source-blocklist.md in the project.')];
    var nodes = [];
    nodes.push(h('p', null, 'Version ' + b.version + (b.effective ? ', effective ' + b.effective : '') + ', ' + b.domain_count + ' domains.' +
      (sessionVersion ? ' This event ran under version ' + sessionVersion + '.' : ' The version in force for this event was not recorded.')));
    var chips = h('div', { class: 'chips' });
    b.by_category.forEach(function (c) { chips.appendChild(h('span', { class: 'chip', text: c.category.replace(/_/g, ' ') + ' · ' + c.count })); });
    nodes.push(chips);
    var list = h('details', { class: 'more' }, h('summary', { text: 'Every domain on the list' }));
    var ul = h('ul');
    b.domains.forEach(function (d) { ul.appendChild(h('li', { text: d.domain + ' (' + d.category.replace(/_/g, ' ') + ')' })); });
    list.appendChild(ul);
    nodes.push(list);
    if (b.criteria_markdown) {
      nodes.push(h('details', { class: 'more' }, h('summary', { text: 'Inclusion criteria (docs/source-blocklist.md)' }),
        h('pre', { class: 'criteria', text: b.criteria_markdown })));
    }
    nodes.push(h('p', null, 'Full criteria and the amendment process: ', h('a', { href: '/log/docs/source-blocklist.md', text: 'docs/source-blocklist.md' }),
      ' and ', h('a', { href: '/log/docs/source-blocklist.json', text: 'the machine-readable list' }), '. (These two links work on the live server; a saved copy of this page carries the full text above instead.)'));
    return nodes;
  }

  // ── Allowlist: a DRAFT, off by default ───────────────────────────────────────

  function allowlistNodes(a, policy) {
    var nodes = [];
    var on = !!policy && policy.mode === 'allowlist';
    if (on) {
      nodes.push(h('div', { class: 'callout warn' }, h('strong', { text: 'This event used the approved-sources list' }),
        ' (version ' + (policy.allowlist_version || 'not recorded') + ', ' + (policy.allowlist_status || 'status not recorded') +
        '). A source had to be on it, and not on the blocklist, to be used as evidence.'));
    } else {
      nodes.push(h('p', null, policy
        ? 'This event did not use it: sources were limited by the blocklist alone.'
        : 'This event did not record its source policy. Events recorded before the approved-sources list existed used the blocklist alone.'));
    }
    if (a) {
      nodes.push(h(a.status === 'APPROVED' ? 'p' : 'div', { class: a.status === 'APPROVED' ? null : 'callout warn' }, h('strong', { text: a.status + ' · ' }),
        'version ' + a.version + ', ' + a.domain_count + ' domains in ' + a.tiers.length + ' tiers.' +
        (a.status === 'APPROVED' ? '' : ' Not approved, and not checked domain by domain.')));
      var chips = h('div', { class: 'chips' });
      a.tiers.forEach(function (t) { chips.appendChild(h('span', { class: 'chip', text: 'tier ' + t.tier + ' · ' + t.name.replace(/_/g, ' ') + ' · ' + t.count })); });
      nodes.push(chips);
    }
    nodes.push(h('p', null, 'The draft list, its criteria and the open questions about it: ', h('a', { href: '/log/docs/source-allowlist.md', text: 'docs/source-allowlist.md' }),
      ' and ', h('a', { href: '/log/docs/source-allowlist.json', text: 'the machine-readable list' }), ' (both marked DRAFT). These links work on the live server.'));
    return nodes;
  }

  function render(root, data, options) {
    var linkBase = (options && options.linkBase) || '';
    fill(root, 'm-accuracy', accuracyNodes(data.accuracy));
    fill(root, 'm-corrections', correctionNodes(data.corrections, linkBase));
    fill(root, 'm-blocklist', blocklistNodes(data.blocklist, data.session_blocklist_version));
    fill(root, 'm-principles', principlesNodes(data.ratings));
    fill(root, 'm-glossary-ratings', definitionsNodes(data.ratings));
    fill(root, 'm-glossary-conversions', conversionNodes(data.glossary));
    fill(root, 'm-glossary-terms', termsNodes(data.glossary));
    fill(root, 'm-allowlist', allowlistNodes(data.allowlist, data.session_source_policy));
    var slot = root.querySelector('[data-slot="delay-sentence"]');
    if (slot && data.delay_s !== null && data.delay_s !== undefined) {
      slot.textContent = 'The live log is held back ' + data.delay_s + ' seconds, the same delay as the broadcast, so it never shows a rating before the video reaches that moment.';
    } else if (slot && data.delay_s === null) {
      slot.textContent = 'This is a saved copy of the whole log, so nothing is held back.';
    }
  }

  window.PopTruthMethodology = { render: render };

  // Standalone page: fetch and render. In an export the inlined data is rendered by log.js.
  if (!document.getElementById('poptruth-data') && document.getElementById('m-accuracy')) {
    fetch('/log/api/public/methodology', { headers: { Accept: 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (data) { render(document, data, { linkBase: '/log/' }); })
      .catch(function () {
        fill(document, 'm-accuracy', [h('p', null, 'Could not load the live figures. Is the server running?')]);
        fill(document, 'm-corrections', []);
        fill(document, 'm-blocklist', []);
        ['m-principles', 'm-glossary-ratings', 'm-glossary-conversions', 'm-glossary-terms'].forEach(function (id) {
          fill(document, id, [h('p', null, 'Could not load this part of the page.')]);
        });
        fill(document, 'm-allowlist', []);
      });
  }
})();
