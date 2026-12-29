// ── PopTruth app page ─────────────────────────────────────────────────────────
//
// Four views: keys, setup, watch, done. Which one shows follows from /api/state, so a reload,
// a second window or a crash of this page changes nothing about the session itself.
'use strict';

const $ = (id) => document.getElementById(id);
const MEDIA_RADIO = 'media-item';
let state = null;
let editingKeys = false;
/** 'tab', a recording's id, or null. */
let choice = null;
let dismissedRun = sessionStorage.getItem('dismissed');
let watching = null;
let share = null;
let uploading = false;
let starting = false;
let clockOffset = 0;

// ── Talking to the app ──

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'x-poptruth': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'That did not work.'), data);
  return data;
}

async function refresh() {
  try {
    const res = await fetch('/api/state');
    state = await res.json();
    clockOffset = state.session.now_ms - Date.now();
    $('banner').hidden = true;
    render();
  } catch (err) {
    if (err instanceof TypeError) {
      $('banner').textContent = 'PopTruth has stopped. Open it again, then reload this page.';
      $('banner').hidden = false;
    } else throw err;
  }
}

async function poll() {
  await refresh().catch((err) => console.error(err));
  setTimeout(poll, state && busy() ? 1000 : 4000);
}

const busy = () => ['starting', 'running', 'finishing'].includes(state.session.phase);

// ── Which view ──

function show(name) {
  for (const v of ['keys', 'setup', 'watch', 'done']) $(`view-${v}`).hidden = v !== name;
  $('open-keys').hidden = name === 'keys' || name === 'watch';
}

function render() {
  const s = state.session;
  const haveKeys = state.keys.anthropic && state.keys.deepgram;
  if (busy()) {
    show('watch');
    renderWatch(s);
    return;
  }
  if (watching) leaveWatch();
  if ((s.phase === 'done' || s.phase === 'failed') && s.run !== dismissedRun && !editingKeys) {
    show('done');
    renderDone(s);
  } else if (!haveKeys || editingKeys) {
    show('keys');
    renderKeys(haveKeys);
  } else {
    show('setup');
    renderSetup();
  }
}

// ── Keys ──

function renderKeys(haveKeys) {
  for (const el of document.querySelectorAll('.saved')) el.hidden = !state.keys[el.dataset.key];
  $('close-keys').hidden = !haveKeys;
}

$('open-keys').addEventListener('click', () => { editingKeys = true; render(); });
$('close-keys').addEventListener('click', () => { editingKeys = false; render(); });
$('keys-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const button = $('save-keys');
  button.disabled = true;
  button.textContent = 'Checking…';
  for (const f of ['anthropic', 'deepgram', 'serper', 'google']) $(`e-${f}`).textContent = '';
  try {
    const { results } = await api('POST', '/api/keys', Object.fromEntries(form));
    let bad = false;
    for (const [field, r] of Object.entries(results)) {
      if (!r.ok || r.warning) $(`e-${field}`).textContent = r.message || r.warning;
      if (!r.ok) bad = true;
      else if ($(`k-${field}`)) $(`k-${field}`).value = '';
      if (r.needs_workspace) $('workspace-row').hidden = false;
    }
    await refresh();
    if (!bad && state.keys.anthropic && state.keys.deepgram) { editingKeys = false; render(); }
    else if (!bad && Object.keys(results).length === 0) $('e-anthropic').textContent = 'Paste a key first.';
  } catch (err) {
    $('e-anthropic').textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Save';
  }
});

// ── Setup ──

const canShare = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && !/^((?!chrome|chromium|edg).)*(safari|firefox)/i.test(navigator.userAgent);
if (!canShare) {
  $('pick-tab').disabled = true;
  $('tab-hint').textContent = 'Open this page in Chrome or Edge to use a browser tab.';
}

function duration(s) {
  const m = Math.round(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : m > 0 ? `${m} min` : `${Math.round(s)} s`;
}

let mediaDrawn = '';
function renderSetup() {
  const drawn = JSON.stringify(state.media);
  if (drawn !== mediaDrawn) {
    mediaDrawn = drawn;
    $('media').replaceChildren(...state.media.map((m) => {
      const li = document.createElement('li');
      const label = document.createElement('label');
      const radio = Object.assign(document.createElement('input'), { type: 'radio', name: MEDIA_RADIO, value: m.id });
      radio.addEventListener('change', () => choose(m.id));
      const name = Object.assign(document.createElement('span'), { className: 'name', textContent: m.name, title: m.name });
      const len = Object.assign(document.createElement('span'), { className: 'len', textContent: duration(m.duration_s) });
      label.append(radio, name, len);
      const x = Object.assign(document.createElement('button'), { type: 'button', className: 'x', textContent: 'Remove' });
      x.setAttribute('aria-label', `Remove PopTruth's copy of ${m.name}`);
      x.title = "Removes PopTruth's copy. Your own file stays.";
      x.addEventListener('click', () => api('DELETE', `/api/media/${m.id}`).then(refresh, (err) => setupError(err.message)));
      li.append(label, x);
      return li;
    }));
  }
  if (choice !== null && choice !== 'tab' && !state.media.some((m) => m.id === choice)) choice = null;
  $('past').hidden = state.runs.length === 0;
  $('runs').replaceChildren(...state.runs.map((r) => {
    const li = document.createElement('li');
    const a = Object.assign(document.createElement('a'), { href: `/runs/${encodeURIComponent(r.run)}`, target: '_blank', rel: 'noreferrer', textContent: r.title || r.run });
    const t = Object.assign(document.createElement('time'), { dateTime: r.at, textContent: new Date(r.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) });
    li.append(a, t);
    return li;
  }));
  renderChoice();
}

function renderChoice() {
  $('drop').classList.toggle('on', choice !== null && choice !== 'tab');
  $('tab-choice').classList.toggle('on', choice === 'tab');
  $('pick-tab').setAttribute('aria-pressed', String(choice === 'tab'));
  for (const r of document.getElementsByName(MEDIA_RADIO)) r.checked = r.value === choice;
  $('start').disabled = choice === null || uploading || starting;
  const item = state.media.find((m) => m.id === choice);
  const perMinute = state.dollars_per_minute;
  $('estimate').textContent = item
    ? `Takes ${duration(item.duration_s)}. About $${Math.max(1, Math.round((item.duration_s / 60) * perMinute))} in checks, plus transcription.`
    : choice === 'tab' ? `About $${Math.round(perMinute * 60)} an hour in checks, plus transcription.` : '';
}

const choose = (c) => { choice = c; setupError(''); renderChoice(); };
const setupError = (text) => { $('setup-error').textContent = text; };

$('pick-tab').addEventListener('click', () => choose('tab'));
$('file').addEventListener('change', (e) => { if (e.target.files[0]) upload(e.target.files[0]); e.target.value = ''; });
for (const type of ['dragover', 'dragleave', 'drop']) {
  // Anywhere on the page: a file dropped beside the box would otherwise open in its place.
  addEventListener(type, (e) => {
    e.preventDefault();
    $('drop').classList.toggle('over', type === 'dragover');
    if (type === 'drop' && !$('view-setup').hidden && e.dataTransfer.files[0]) upload(e.dataTransfer.files[0]);
  });
}

function upload(file) {
  if (uploading) return;
  uploading = true;
  setupError('');
  $('upload').hidden = false;
  $('upload-text').textContent = 'Copying…';
  renderChoice();
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/media?name=${encodeURIComponent(file.name)}`);
  xhr.setRequestHeader('x-poptruth', '1');
  xhr.responseType = 'json';
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) $('upload-bar').value = (e.loaded / e.total) * 100; };
  xhr.upload.onload = () => { $('upload-bar').removeAttribute('value'); $('upload-text').textContent = 'Reading the sound…'; };
  xhr.onloadend = async () => {
    uploading = false;
    $('upload').hidden = true;
    $('upload-bar').value = 0;
    if (xhr.status === 200) choice = xhr.response.item.id;
    await refresh();
    if (xhr.status !== 200) setupError((xhr.response && xhr.response.error) || 'The file could not be copied.');
    renderChoice();
  };
  xhr.send(file);
}

function addPerson(focus) {
  const input = Object.assign(document.createElement('input'), { type: 'text', maxLength: 80, placeholder: 'Full name' });
  const n = $('people').children.length + 1;
  input.setAttribute('aria-label', `Person ${n}`);
  $('people').append(input);
  $('add-person').hidden = n >= 12;
  if (focus) input.focus();
}
addPerson(); addPerson();
$('approved').addEventListener('change', () => { $('outlets-row').hidden = !$('approved').checked; });
{
  const d = new Date();
  $('date').max = $('date').value = new Date(d - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}
$('add-person').addEventListener('click', () => addPerson(true));

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (choice === null || starting || uploading) return;
  starting = true;
  setupError('');
  renderChoice();
  try {
    if (choice === 'tab') await openShare();
    else primeSound();
    const { session } = await api('POST', '/api/start', {
      ...(choice === 'tab' ? {} : { media: choice }),
      title: $('title').value,
      event_date: $('date').value,
      moderator: $('moderator').value,
      participants: [...$('people').children].map((i) => i.value),
      spend_limit_usd: Number($('limit').value),
      approved_only: $('approved').checked,
      local_outlets: $('approved').checked ? $('outlets').value : '',
    });
    state.session = session;
    render();
  } catch (err) {
    closeShare();
    if (err.needs_keys) { editingKeys = true; render(); $('e-deepgram').textContent = err.message; }
    else setupError(err.message);
  } finally {
    starting = false;
    renderChoice();
  }
});

// ── Sharing a tab ──

async function openShare() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
      selfBrowserSurface: 'exclude',
      systemAudio: 'include',
    });
  } catch (err) {
    console.warn('getDisplayMedia', err);
    throw new Error('No tab was shared. Press Start to choose one.');
  }
  if (stream.getAudioTracks().length === 0) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('That came without sound. Choose a tab, not a window, and turn on Also share tab audio.');
  }
  const ctx = new AudioContext({ sampleRate: 16000 });
  await ctx.audioWorklet.addModule('/capture-worklet.js');
  const node = new AudioWorkletNode(ctx, 'capture', { numberOfOutputs: 0 });
  ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(node);
  const mine = { stream, ctx, queue: [], sending: false };
  node.port.onmessage = (e) => { mine.queue.push(e.data); void sendAudio(mine); };
  await ctx.resume();
  stream.getAudioTracks()[0].addEventListener('ended', () => {
    if (share !== mine) return;
    closeShare();
    if (state && busy()) void api('POST', '/api/stop').then(refresh);
  });
  share = mine;
}

/** One request at a time, so the sound arrives in order. */
async function sendAudio(mine) {
  if (mine.sending) return;
  mine.sending = true;
  while (mine.queue.length > 0 && share === mine) {
    const batch = mine.queue.splice(0, 8);
    try {
      await fetch('/api/audio', { method: 'POST', headers: { 'x-poptruth': '1' }, body: new Blob(batch) });
    } catch { /* the app is gone; the banner says so */ }
  }
  mine.sending = false;
}

function closeShare() {
  if (!share) return;
  const old = share;
  share = null;
  old.stream.getTracks().forEach((t) => t.stop());
  void old.ctx.close();
}

$('reshare').addEventListener('click', () => openShare().then(() => { attachShare(); return refresh(); }, (err) => alert(err.message)));
addEventListener('beforeunload', (e) => { if (share && state && busy()) e.preventDefault(); });

// ── Watching ──

const video = $('video');
/** Playing for a moment inside the click lets the browser allow sound later. */
function primeSound() { video.muted = false; }

function fitCards() {
  $('cards').style.transform = `scale(${$('stage').clientWidth / 1920})`;
}
new ResizeObserver(fitCards).observe($('stage'));

function attachShare() {
  if (share && video.srcObject !== share.stream) {
    video.srcObject = new MediaStream(share.stream.getVideoTracks());
    video.muted = true;
    void video.play().catch(() => {});
  }
}

function enterWatch(s) {
  watching = s.run;
  if (s.media_url) { video.srcObject = null; video.src = s.media_url; video.preload = 'auto'; }
  fitCards();
}

function leaveWatch() {
  watching = null;
  closeShare();
  video.pause();
  video.srcObject = null;
  video.removeAttribute('src');
  video.load();
  $('cards').removeAttribute('src');
  $('sound').hidden = true;
}

/** Keeps the picture `delay_s` behind the analysis, so a card lands on the words it is about. */
function followClock(s) {
  if (s.kind === 'tab') { attachShare(); return s.phase === 'starting' ? 'Getting ready…' : ''; }
  if (s.started_at_ms === null) return 'Getting ready…';
  const at = (Date.now() + clockOffset - s.started_at_ms) / 1000 - s.delay_s;
  if (at < 0) return `Starts in ${Math.ceil(-at)}`;
  if (Number.isFinite(video.duration) && at >= video.duration) return '';
  if (video.readyState >= 1) {
    if (Math.abs(video.currentTime - at) > 1.5) video.currentTime = at;
    if (video.paused) {
      video.play().catch(() => {
        video.muted = true;
        $('sound').hidden = false;
        void video.play().catch(() => {});
      });
    }
  }
  return '';
}
$('sound').addEventListener('click', () => { video.muted = false; $('sound').hidden = true; });
setInterval(() => { if (watching && state) $('wait').textContent = followClock(state.session); }, 500);

const PHASE = { starting: 'Starting', running: 'Checking', finishing: 'Finishing' };
let noticesDrawn = '';
function renderWatch(s) {
  if (watching !== s.run) enterWatch(s);
  $('w-title').textContent = s.title;
  $('w-phase').textContent = PHASE[s.phase];
  $('stop').textContent = s.phase === 'finishing' ? 'Stop now' : 'Stop';
  $('open-controls').href = s.urls.controls;
  $('open-log').href = s.urls.log;
  $('open-log').hidden = $('open-controls').hidden = s.started_at_ms === null;
  $('reshare').hidden = !(s.kind === 'tab' && s.phase === 'running' && !share);
  if (s.started_at_ms !== null && !$('cards').hasAttribute('src')) $('cards').src = s.urls.overlay;
  $('c-lines').textContent = s.counts.lines;
  $('c-rated').textContent = s.counts.rated;
  $('c-unrated').textContent = s.counts.unrated;
  $('c-spend').textContent = `$${(s.spend_usd || 0).toFixed(2)}`;
  const drawn = JSON.stringify(s.notices);
  if (drawn !== noticesDrawn) {
    noticesDrawn = drawn;
    $('notices').replaceChildren(...s.notices.map((n) => Object.assign(document.createElement('li'), { className: n.level, textContent: n.text })));
  }
}
$('stop').addEventListener('click', () => api('POST', '/api/stop').then(refresh, refresh));

// ── Done ──

function renderDone(s) {
  $('d-title').textContent = s.phase === 'failed' ? 'It stopped' : s.title;
  $('d-text').textContent = s.phase === 'failed'
    ? s.error
    : `${s.counts.lines} lines heard. ${s.counts.rated} claims rated, ${s.counts.unrated} checked but not rated.${s.spend_usd ? ` About $${s.spend_usd.toFixed(2)}.` : ''}`;
  $('d-log').hidden = $('d-save').hidden = !s.has_log;
  const url = `/runs/${encodeURIComponent(s.run)}`;
  $('d-log').href = url;
  $('d-save').href = url;
  $('d-save').download = `${s.run}.html`;
}
$('d-again').addEventListener('click', () => {
  dismissedRun = state.session.run;
  sessionStorage.setItem('dismissed', dismissedRun);
  render();
});

void poll();
