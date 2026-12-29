// Sources page. Plain JS, no build step, no dependencies. Every list change goes through
// POST /api/sources/change, which writes docs/source-*.json + .md and answers with the diff
// and the git command. Nothing here commits, and nothing here reaches a running session.
'use strict';

const $ = (sel) => document.querySelector(sel);

let S = null; // /api/sources/state
let review = null; // /api/sources/review for the chosen record
let proposalId = null;

// ── Helpers ─────────────────────────────────────────────────────────────────

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function tag(text, kind) {
  return `<span class="tag${kind ? ` tag-${kind}` : ''}">${esc(text)}</span>`;
}

let toastTimer = null;
function toast(message, ok = true) {
  const t = $('#toast');
  t.textContent = message;
  t.dataset.ok = String(ok);
  t.dataset.show = 'true';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.dataset.show = 'false'), ok ? 3500 : 7000);
}

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = { ok: false, message: `HTTP ${res.status}` };
  }
  return data;
}

function mediaTime(s) {
  const t = Math.max(0, Math.floor(s));
  const m = Math.floor(t / 60);
  return `${m}:${String(t % 60).padStart(2, '0')}`;
}

// ── Loading ─────────────────────────────────────────────────────────────────

async function load() {
  const res = await fetch('/api/sources/state', { cache: 'no-store' });
  const data = await res.json();
  if (!res.ok) {
    $('#inForce').textContent = data.message || 'Could not read the source lists.';
    return;
  }
  S = data;
  renderHeader();
  fillCriteria();
  renderProposals();
  renderRecords();
  renderLists();
  if ($('#rRecord').value) await loadReview();
}

// ── Header: what is in force vs what is on disk ─────────────────────────────

function renderHeader() {
  const bl = S.lists.blocklist;
  const al = S.lists.allowlist;
  const disk = `On disk: blocklist <strong>v${esc(bl.version)}</strong> (${bl.domains.length} domains, effective ${esc(bl.effective ?? '—')}), allowlist <strong>v${esc(al.version)}</strong> ${esc(al.status)} (${al.domains.length} domains).`;
  let html;
  if (S.in_force) {
    const f = S.in_force;
    const changed = f.blocklist_version !== bl.version || (f.allowlist_version !== null && f.allowlist_version !== al.version);
    html =
      `This session runs under blocklist <strong>v${esc(f.blocklist_version)}</strong>, ${esc(f.mode)} mode` +
      (f.allowlist_version ? ` with allowlist <strong>v${esc(f.allowlist_version)}</strong> ${esc(f.allowlist_status ?? '')}` : '') +
      `. ${disk} ` +
      (changed ? '<strong>The files have changed since this session started; the changes apply at the next session start.</strong>' : 'Saved changes take effect at the next session start, never mid-show.');
    if (S.live && S.live.blocks.length > 0) {
      html += ` Blocked live this session: ${S.live.blocks.map((b) => `<code>${esc(b.domain)}</code>`).join(', ')}.`;
    }
  } else {
    html = `No session is running here. ${disk} Saved changes take effect at the next session start.`;
    $('#operatorLink').hidden = true;
  }
  $('#inForce').innerHTML = `${html} <button type="button" class="btn btn-quiet" id="reload">Reload</button>`;
  $('#reload').onclick = () => void load();
  $('#files').innerHTML = `Files: ${[...S.files.blocklist, ...S.files.allowlist].map((f) => `<code>${esc(f)}</code>`).join(' · ')}`;
}

// ── Change form ─────────────────────────────────────────────────────────────

function fillCriteria() {
  const cat = $('#fCategory');
  const keep = cat.value;
  cat.innerHTML =
    '<option value="">— choose —</option>' +
    S.lists.blocklist.categories
      .map((c) => `<option value="${esc(c.category)}">${c.number !== null ? `${c.number}. ` : ''}${esc(c.category)}${c.title ? ` — ${esc(c.title)}` : ''}</option>`)
      .join('');
  cat.value = keep;
  const tier = $('#fTier');
  const keepT = tier.value;
  tier.innerHTML =
    '<option value="">— choose —</option>' +
    S.lists.allowlist.tiers.map((t) => `<option value="${t.tier}">Tier ${t.tier} — ${esc(t.name)}</option>`).join('');
  tier.value = keepT;
  syncForm();
}

function syncForm() {
  const list = $('#fList').value;
  const op = $('#fOp').value;
  $('#fCatWrap').hidden = list !== 'blocklist' || op === 'remove';
  $('#fTierWrap').hidden = list !== 'allowlist' || op === 'remove';
  let text = '';
  if (S && op !== 'remove') {
    if (list === 'blocklist') {
      const c = S.lists.blocklist.categories.find((x) => x.category === $('#fCategory').value);
      if (c) text = `Criterion ${c.number ?? ''}: ${c.title ?? c.category}. See the .md for the full wording.`;
    } else {
      const t = S.lists.allowlist.tiers.find((x) => String(x.tier) === $('#fTier').value);
      if (t) text = `Tier ${t.tier} criterion: ${t.criterion}`;
    }
  } else if (op === 'remove') {
    text = 'A removal is held to the same standard as an addition: say why it no longer meets the criterion that put it there.';
  }
  $('#fCriterion').textContent = text;
}

function startChange({ list, op, domain, category = '', tier = '', proposal = null }) {
  $('#fList').value = list;
  $('#fOp').value = op;
  $('#fDomain').value = domain;
  $('#fCategory').value = category;
  $('#fTier').value = tier === '' ? '' : String(tier);
  proposalId = proposal ? proposal.id : null;
  $('#proposalChip').hidden = proposalId === null;
  if (proposal) $('#proposalDomain').textContent = proposal.domain;
  $('#fError').textContent = '';
  syncForm();
  const box = $('#changeBox');
  box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  box.dataset.flash = 'true';
  setTimeout(() => (box.dataset.flash = 'false'), 1200);
  (op !== 'remove' && list === 'blocklist' && !category ? $('#fCategory') : op !== 'remove' && list === 'allowlist' && !tier ? $('#fTier') : $('#fReason')).focus();
}

function renderDiff(diff) {
  return diff
    .split('\n')
    .map((l) => {
      const cls = l.startsWith('--- ') || l.startsWith('+++ ') ? 'file' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
      return cls ? `<span class="${cls}">${esc(l)}</span>` : `${esc(l)}\n`;
    })
    .join('');
}

async function save(ev) {
  ev.preventDefault();
  const list = $('#fList').value;
  const op = $('#fOp').value;
  const body = {
    list,
    op,
    domain: $('#fDomain').value,
    reason: $('#fReason').value,
    base_version: S.lists[list].version,
  };
  if (op !== 'remove') {
    if (list === 'blocklist') body.category = $('#fCategory').value;
    else body.tier = Number($('#fTier').value) || null;
  }
  if (proposalId) body.proposal_id = proposalId;
  $('#fSave').disabled = true;
  const r = await post('/api/sources/change', body).finally(() => ($('#fSave').disabled = false));
  if (!r.ok) {
    $('#fError').textContent = r.message;
    return;
  }
  $('#fError').textContent = '';
  $('#fReason').value = '';
  proposalId = null;
  $('#proposalChip').hidden = true;
  $('#result').hidden = false;
  $('#resultHead').textContent = `Saved: ${r.list} v${r.from_version} → v${r.to_version}, effective ${r.effective}.`;
  $('#resultSummary').textContent = r.summary;
  $('#resultCmd').textContent = r.commit_command;
  $('#resultDiff').innerHTML = renderDiff(r.diff);
  toast(`${r.list} is now v${r.to_version} on disk`);
  await load();
}

// ── Proposals (live blocks) ─────────────────────────────────────────────────

function renderProposals() {
  const rows = S.proposals;
  $('#proposalEmpty').hidden = rows.length > 0;
  $('#proposalTable').hidden = rows.length === 0;
  $('#proposalTable tbody').innerHTML = rows
    .map((p) => {
      const status =
        p.status === 'pending'
          ? tag('pending', 'warn')
          : p.status === 'in_file'
            ? tag(`in the blocklist: ${p.category}`, 'ok')
            : tag(`discarded${p.dismissed?.reason ? `: ${p.dismissed.reason}` : ''}`, 'muted');
      const acts =
        p.status === 'pending'
          ? `<button class="btn btn-block" data-confirm="${esc(p.id)}">Confirm into blocklist…</button><button class="btn" data-dismiss="${esc(p.id)}">Discard</button>`
          : '';
      return `<tr data-status="${p.status}">
        <td class="dom">${esc(p.domain)}</td>
        <td>${esc(p.session_title || p.session_id)} · ${mediaTime(p.media_ts)} · ${esc(p.emitted_at.slice(0, 16).replace('T', ' '))}${p.record ? ` · <code>${esc(p.record)}</code>` : ''}</td>
        <td>${esc(p.note ?? '')}</td>
        <td>${status}</td>
        <td class="acts">${acts}</td>
      </tr>`;
    })
    .join('');
}

$('#proposalTable').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button');
  if (!btn) return;
  const id = btn.dataset.confirm ?? btn.dataset.dismiss;
  const p = S.proposals.find((x) => x.id === id);
  if (!p) return;
  if (btn.dataset.confirm) {
    startChange({ list: 'blocklist', op: 'add', domain: p.domain, proposal: p });
    return;
  }
  const reason = window.prompt(`Discard the live block of ${p.domain}? Optional: why.`, '');
  if (reason === null) return;
  const r = await post('/api/sources/dismiss', { id: p.id, record: p.record, reason });
  toast(r.message, r.ok);
  if (r.ok) await load();
});

// ── Review queue ────────────────────────────────────────────────────────────

function renderRecords() {
  const sel = $('#rRecord');
  const keep = sel.value;
  const opts = [];
  for (const rec of S.records) {
    for (const s of rec.sessions) {
      opts.push(
        `<option value="${esc(`${rec.file}|${s.session_id}`)}">${esc(rec.file)} — ${esc(s.title || s.session_id)} (${s.event_count} events${s.started_at ? `, ${esc(s.started_at.slice(0, 10))}` : ''})</option>`,
      );
    }
  }
  sel.innerHTML = opts.length > 0 ? `<option value="">— choose a run —</option>${opts.join('')}` : '<option value="">no run records found</option>';
  if (keep && [...sel.options].some((o) => o.value === keep)) {
    sel.value = keep;
    return;
  }
  // First load: ?record=<file> picks that run, otherwise the newest.
  const wanted = new URLSearchParams(location.search).get('record');
  const first = [...sel.options].find((o) => o.value && (!wanted || o.value.startsWith(`${wanted}|`)));
  if (first) sel.value = first.value;
}

async function loadReview() {
  const v = $('#rRecord').value;
  if (!v) {
    review = null;
    renderReview();
    return;
  }
  const [record, session] = v.split('|');
  const res = await fetch(`/api/sources/review?record=${encodeURIComponent(record)}&session=${encodeURIComponent(session)}`, { cache: 'no-store' });
  const data = await res.json();
  if (!res.ok) {
    review = null;
    renderReview();
    toast(data.message, false);
    return;
  }
  review = data;
  renderReview();
}

function modeCell(m, allow) {
  if (m.total === 0) return '—';
  const all = m.admitted === m.total;
  const none = m.admitted === 0;
  const label = `${all ? '✓' : none ? '✗' : '◐'} ${m.admitted}/${m.total}${allow && m.tier !== undefined ? ` t${m.tier}` : ''}`;
  // Why the rest are rejected is on hover; the Blocklist / Allowlist columns already say it.
  const why = m.rejected.length > 0 ? `rejected: ${m.rejected.join('; ')}` : 'every URL seen is admitted';
  return `<span title="${esc(why)}">${tag(label, all ? 'ok' : none ? 'bad' : 'warn')}</span>${!all && allow && m.rejected.includes('off the allowlist') ? '<span class="tag-muted"> off list</span>' : ''}`;
}

function renderReview() {
  const tbody = $('#reviewTable tbody');
  if (!review) {
    tbody.innerHTML = '';
    $('#reviewEmpty').hidden = false;
    $('#rSummary').textContent = '';
    return;
  }
  const q = $('#rFilter').value.trim().toLowerCase();
  const onlyRejected = $('#rRejected').checked;
  const rows = review.rows.filter((r) => (!q || r.domain.includes(q)) && (!onlyRejected || r.rejected_why.length > 0 || r.live_blocked));
  const pol = review.recorded_policy;
  $('#rSummary').innerHTML =
    `${esc(review.title || review.session_id)}: ran under blocklist ${esc(pol.blocklist_version ? `v${pol.blocklist_version}` : '(version not recorded)')}, ${esc(pol.mode)} mode${pol.allowlist_version ? `, allowlist v${esc(pol.allowlist_version)}` : ''}. ` +
    (review.has_retrieval_log
      ? `${review.retrievals} retrieval calls recorded; ${review.rows.length} domains.`
      : `<strong>This record predates retrieval logging (<code>retrieval.returned</code>): only sources that reached a verdict are listed, and what the policy rejected was not recorded.</strong> ${review.rows.length} domains.`);
  $('#reviewEmpty').hidden = rows.length > 0;
  $('#reviewEmpty').textContent = review.rows.length === 0 ? 'No sources in this run.' : 'Nothing matches the filter.';

  tbody.innerHTML = rows
    .map((r) => {
      const why = [...r.rejected_why.map((w) => tag(w, w.startsWith('blocklist') || w === 'live block' ? 'bad' : 'warn')), r.live_blocked ? tag('blocked live', 'bad') : ''].join('');
      const rejected = r.outcomes.blocked + r.outcomes.off_list;
      const bl = r.blocklist_category ? tag(r.blocklist_category, 'bad') : '—';
      const alParts = [
        r.allowlist_tier ? tag(`tier ${r.allowlist_tier}`, 'ok') : r.excluded_class ? `<span title="The allowlist excludes the class &quot;${esc(r.excluded_class)}&quot; as a whole">${tag('excluded class', 'bad')}</span>` : '',
        r.interested_now ? `<span title="The interested-source class rule, a participant's own site, or declared for that run: shown, never a receipt.">${tag('interested', 'warn')}</span>` : '',
      ].join('');
      const al = alParts || '—';
      const d = esc(r.domain);
      const acts = [
        r.blocklist_category
          ? `<button class="btn" data-a="bl-move" data-d="${d}" data-c="${esc(r.blocklist_category)}">Move</button><button class="btn btn-allow" data-a="bl-remove" data-d="${d}">Unblock</button>`
          : `<button class="btn btn-block" data-a="bl-add" data-d="${d}">Block</button>`,
        r.allowlist_tier
          ? `<button class="btn" data-a="al-move" data-d="${d}" data-t="${r.allowlist_tier}">Re-tier</button><button class="btn btn-block" data-a="al-remove" data-d="${d}">Disallow</button>`
          : `<button class="btn btn-allow" data-a="al-add" data-d="${d}">Allow</button>`,
      ].join(' ');
      return `<tr>
        <td class="dom">${d} <a href="${esc(r.sample_url)}" target="_blank" rel="noopener noreferrer" title="${esc(r.sample_url)}">↗</a></td>
        <td class="num">${r.returned || '—'}</td>
        <td class="num">${r.returned ? `${r.outcomes.kept} · ${r.outcomes.not_kept} · ${rejected}` : '—'}</td>
        <td>${why}</td>
        <td class="num">${r.on_verdicts || '—'}</td>
        <td class="num">${r.receipts || '—'}</td>
        <td>${bl}</td>
        <td>${al}</td>
        <td>${modeCell(r.blocklist_mode, false)}</td>
        <td>${modeCell(r.allowlist_mode, true)}</td>
        <td class="acts">${acts}</td>
      </tr>`;
    })
    .join('');
}

function onRowAction(ev) {
  const b = ev.target.closest('button[data-a]');
  if (!b) return;
  const domain = b.dataset.d;
  const [list, op] = { 'bl-add': ['blocklist', 'add'], 'bl-move': ['blocklist', 'move'], 'bl-remove': ['blocklist', 'remove'], 'al-add': ['allowlist', 'add'], 'al-move': ['allowlist', 'move'], 'al-remove': ['allowlist', 'remove'] }[b.dataset.a];
  // A move starts with nothing chosen, so the owner picks the destination deliberately.
  startChange({ list, op, domain, category: op === 'add' || op === 'move' ? '' : b.dataset.c ?? '', tier: '' });
}

$('#reviewTable').addEventListener('click', onRowAction);
$('#rRecord').addEventListener('change', () => void loadReview());
$('#rFilter').addEventListener('input', renderReview);
$('#rRejected').addEventListener('change', renderReview);

// ── The lists ───────────────────────────────────────────────────────────────

function renderLists() {
  const q = $('#lFilter').value.trim().toLowerCase();
  const bl = S.lists.blocklist;
  const al = S.lists.allowlist;
  const num = new Map(bl.categories.map((c) => [c.category, c.number]));
  const blRows = bl.domains.filter((d) => !q || d.domain.includes(q));
  const alRows = al.domains.filter((d) => !q || d.domain.includes(q));
  $('#blSummary').textContent = `Blocklist v${bl.version} · effective ${bl.effective ?? '—'} · ${bl.domains.length} domains${q ? ` (${blRows.length} match)` : ''}`;
  $('#alSummary').textContent = `Allowlist v${al.version} · ${al.status} · ${al.domains.length} domains${q ? ` (${alRows.length} match)` : ''}`;
  $('#blTable tbody').innerHTML = blRows
    .map(
      (d) => `<tr><td class="dom">${esc(d.domain)}</td><td>${num.get(d.category) ?? ''} ${esc(d.category)}</td>
      <td class="acts"><button class="btn" data-a="bl-move" data-d="${esc(d.domain)}">Move</button><button class="btn btn-allow" data-a="bl-remove" data-d="${esc(d.domain)}">Remove</button></td></tr>`,
    )
    .join('');
  $('#alTable tbody').innerHTML = alRows
    .map(
      (d) => `<tr><td class="dom">${esc(d.domain)}</td><td>${d.tier}</td><td>${esc(d.note ?? '')}</td>
      <td class="acts"><button class="btn" data-a="al-move" data-d="${esc(d.domain)}">Re-tier</button><button class="btn btn-block" data-a="al-remove" data-d="${esc(d.domain)}">Remove</button></td></tr>`,
    )
    .join('');
  if (q) {
    $('#blBox').open = blRows.length > 0;
    $('#alBox').open = alRows.length > 0;
  }
}

$('#blTable').addEventListener('click', onRowAction);
$('#alTable').addEventListener('click', onRowAction);
$('#lFilter').addEventListener('input', renderLists);

// ── Wiring ──────────────────────────────────────────────────────────────────

$('#fList').addEventListener('change', syncForm);
$('#fOp').addEventListener('change', syncForm);
$('#fCategory').addEventListener('change', syncForm);
$('#fTier').addEventListener('change', syncForm);
$('#changeForm').addEventListener('submit', (ev) => void save(ev));
$('#proposalCancel').addEventListener('click', () => {
  proposalId = null;
  $('#proposalChip').hidden = true;
});
$('#copyCmd').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#resultCmd').textContent);
    toast('Copied');
  } catch {
    toast('Copy failed; select the command by hand', false);
  }
});

const preset = new URLSearchParams(location.search).get('block');
void load().then(() => {
  // The operator page links here with ?block=<domain> to confirm a live block.
  const p = preset && S?.proposals.find((x) => x.domain === preset && x.status === 'pending');
  if (p) startChange({ list: 'blocklist', op: 'add', domain: p.domain, proposal: p });
});
