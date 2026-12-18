// cs2-reel web interface: matches, the job queue with live logs, frag movies, and the beat timeline.
// Plain modules, no build step. Everything from the server (player names, map names, file names)
// goes into the page as text through h(), never as HTML.

// ---------- small helpers ----------
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** Replaces an element's children, leaving out null/false (from `cond && h(...)`). */
export function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
  return el;
}

export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-cs2-reel': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

export function toast(text, kind = '') {
  const el = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, text);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

/** Runs an async action, showing its error as a toast. */
export async function attempt(fn, okText) {
  try {
    const r = await fn();
    if (okText) toast(okText, 'ok');
    return r;
  } catch (err) {
    toast(err.message, 'error');
    return undefined;
  }
}

export const bytes = (n) => {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
};
export const secs = (s) => {
  if (s == null || !Number.isFinite(s)) return '';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
const when = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  const days = (Date.now() - d) / 86400000;
  if (days < 1 && d.getDate() === new Date().getDate()) return `today ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  if (days < 7) return d.toLocaleDateString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: days > 300 ? 'numeric' : undefined });
};
const ago = (iso) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
const duration = (a, b) => {
  const s = Math.max(0, ((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000);
  return s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`;
};

const MAP_COLORS = {
  mirage: '#b9803b', inferno: '#b3472f', dust2: '#c9a15a', nuke: '#3f7f9e', ancient: '#4c8a5b',
  anubis: '#b88d3d', vertigo: '#5b6fa8', overpass: '#5d8a73', train: '#7b6b5a', office: '#6b7686',
};
const mapShort = (map) => (map ?? '?').replace(/^(de|cs|ar)_/, '');
function mapChip(map) {
  const name = mapShort(map);
  const color = MAP_COLORS[name] ?? '#4a5361';
  return h('span', { class: 'map-chip', style: { background: `linear-gradient(135deg, ${color}, ${color}99)` }, 'aria-hidden': 'true' }, name.slice(0, 3));
}

/**
 * A video whose first frame is black (every reel fades in) shows a frame from a second in until it's
 * played; playing starts from the beginning.
 */
export function videoEl(attrs) {
  const v = h('video', { controls: true, preload: 'metadata', playsinline: true, ...attrs });
  let peeked = false;
  v.addEventListener('loadedmetadata', () => {
    if (peeked || v.currentTime > 0 || !(v.duration > 3)) return;
    peeked = true;
    v.currentTime = 1.2;
    v.addEventListener('play', () => {
      if (Math.abs(v.currentTime - 1.2) < 0.05) v.currentTime = 0;
    }, { once: true });
  });
  return v;
}

// ---------- app state ----------
export const store = {
  status: null,
  matches: [],
  loaded: false,
  jobs: new Map(), // id → job (no log)
  logs: new Map(), // id → [{t, stream, text}]
  selectedJob: null,
  selection: new Set(), // match ids ticked in the list
  listeners: new Set(),
};
const emit = (what) => {
  for (const fn of store.listeners) fn(what);
};
export function on(fn) {
  store.listeners.add(fn);
  return () => store.listeners.delete(fn);
}

export async function refreshMatches() {
  store.matches = await api('GET', '/api/matches');
  store.loaded = true;
  emit('matches');
}

export async function queueJobs(body, okText) {
  const jobs = await attempt(() => api('POST', '/api/jobs', body));
  if (jobs?.length) {
    toast(okText ?? (jobs.length === 1 ? `Queued: ${jobs[0].label}` : `Queued ${jobs.length} jobs`), 'ok');
    selectJob(jobs[0].id);
    showJobs(true);
  }
  return jobs;
}

// ---------- live events ----------
let renderSoon = null;
function connect() {
  const conn = document.getElementById('conn');
  const es = new EventSource('/api/events');
  const setConn = (cls, text) => {
    conn.className = `conn ${cls}`;
    conn.lastElementChild.textContent = text;
  };
  es.addEventListener('open', () => setConn('live', 'live'));
  es.addEventListener('error', () => setConn('down', 'reconnecting…'));
  es.addEventListener('snapshot', (e) => {
    const snap = JSON.parse(e.data);
    store.jobs = new Map(snap.jobs.map((j) => [j.id, j]));
    if (snap.running) store.logs.set(snap.running.id, snap.running.log);
    if (store.selectedJob && !store.jobs.has(store.selectedJob)) store.selectedJob = null;
    if (!store.selectedJob && snap.jobs.length) selectJob((snap.running ?? snap.jobs.at(-1)).id);
    for (const p of snap.prompts) askPrompt(p);
    renderJobs();
    refreshMatches().catch(() => {});
  });
  es.addEventListener('job', (e) => {
    const job = JSON.parse(e.data);
    const before = store.jobs.get(job.id);
    store.jobs.set(job.id, job);
    if (job.status === 'running' && before?.status !== 'running') {
      store.logs.set(job.id, store.logs.get(job.id) ?? []);
      // follow the queue: show the job that just started, unless another one was picked by hand
      if (!store.pinnedJob) selectJob(job.id);
    }
    if (before && before.status !== job.status && (job.status === 'done' || job.status === 'failed')) {
      toast(`${job.status === 'done' ? '✓' : '✗'} ${job.label}${job.error ? `: ${job.error}` : ''}`, job.status === 'done' ? 'ok' : 'error');
    }
    renderJobs();
    emit('jobs');
  });
  es.addEventListener('jobs', (e) => {
    store.jobs = new Map(JSON.parse(e.data).map((j) => [j.id, j]));
    for (const id of store.logs.keys()) if (!store.jobs.has(id)) store.logs.delete(id);
    if (!store.jobs.has(store.selectedJob)) store.selectedJob = null;
    renderJobs();
    renderLog();
  });
  es.addEventListener('log', (e) => {
    const line = JSON.parse(e.data);
    const log = store.logs.get(line.jobId) ?? [];
    log.push(line);
    if (log.length > 4000) log.splice(0, log.length - 4000);
    store.logs.set(line.jobId, log);
    if (line.jobId === store.selectedJob) appendLog(line);
    if (!renderSoon) renderSoon = setTimeout(() => {
      renderSoon = null;
      renderJobs();
    }, 250);
    emit('log');
  });
  es.addEventListener('matches', () => refreshMatches().catch(() => {}));
  es.addEventListener('prompt', (e) => askPrompt(JSON.parse(e.data)));
  es.addEventListener('prompt-done', (e) => {
    const dlg = document.getElementById('prompt');
    if (dlg.dataset.id === String(JSON.parse(e.data).id)) dlg.close();
  });
}

function askPrompt({ id, question }) {
  const dlg = document.getElementById('prompt');
  dlg.dataset.id = id;
  document.getElementById('prompt-question').textContent = question;
  const input = document.getElementById('prompt-answer');
  input.value = '';
  if (!dlg.open) dlg.showModal();
  input.focus();
}
document.getElementById('prompt-form').addEventListener('submit', () => {
  const dlg = document.getElementById('prompt');
  attempt(() => api('POST', `/api/prompts/${dlg.dataset.id}`, { answer: document.getElementById('prompt-answer').value }));
});

// ---------- job panel ----------
function showJobs(show) {
  document.body.classList.toggle('jobs-hidden', !show);
  document.getElementById('jobs-toggle').setAttribute('aria-expanded', String(show));
  localStorage.setItem('cs2reel.jobs', show ? '1' : '0');
}
document.getElementById('jobs-toggle').addEventListener('click', () => showJobs(document.body.classList.contains('jobs-hidden')));
document.getElementById('jobs-clear').addEventListener('click', () => attempt(() => api('POST', '/api/jobs/clear')));

async function selectJob(id, { byHand = false } = {}) {
  store.selectedJob = id;
  if (byHand) store.pinnedJob = store.jobs.get(id)?.status !== 'running';
  const job = store.jobs.get(id);
  if (job && !store.logs.has(id) && job.logLines) {
    const full = await api('GET', `/api/jobs/${id}`).catch(() => null);
    if (full) store.logs.set(id, full.log);
  }
  renderJobs();
  renderLog();
}

function renderJobs() {
  const list = document.getElementById('job-list');
  const jobs = [...store.jobs.values()].reverse();
  const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
  const badge = document.getElementById('jobs-badge');
  badge.hidden = !active;
  badge.textContent = active;
  const running = jobs.find((j) => j.status === 'running');
  document.title = running ? `● ${running.label}${progressOf(running) != null ? ` · ${Math.round(progressOf(running) * 100)}%` : ''} · cs2-reel` : 'cs2-reel';
  fill(list, 
    ...(jobs.length
      ? jobs.map((j) =>
          h('li', {
            class: `job ${j.status}${j.id === store.selectedJob ? ' selected' : ''}`,
            tabindex: 0,
            title: j.error ?? j.label,
            onclick: () => selectJob(j.id, { byHand: true }),
            onkeydown: (e) => e.key === 'Enter' && selectJob(j.id, { byHand: true }),
          },
          h('span', { class: 'dot', 'aria-label': j.status }),
          h('div', { class: 'job-label' }, j.label, h('div', { class: 'job-meta' }, jobMeta(j)),
            j.status === 'running' && progressOf(j) != null && h('div', { class: 'job-progress' }, h('i', { style: { width: `${Math.round(progressOf(j) * 100)}%` } }))),
          j.status === 'queued'
            ? h('button', { class: 'btn ghost small x', title: 'Take it off the queue', onclick: (e) => {
                e.stopPropagation();
                attempt(() => api('POST', `/api/jobs/${j.id}/cancel`));
              } }, 'Cancel')
            : h('span'),
          ))
      : [h('li', { class: 'empty-log', style: { padding: '8px' } }, 'Nothing queued. Jobs you start show up here, one running at a time.')]),
  );
}

/**
 * How far a running job is, from its log: the recorder's "clip 3/12 …: done in …" lines, or the
 * reel step's "video: part 4/12 …". Null when the log says nothing countable yet.
 */
function progressOf(job) {
  const log = store.logs.get(job.id) ?? [];
  for (let i = log.length - 1; i >= Math.max(0, log.length - 200); i--) {
    const t = log[i].text;
    let m = /^clip (\d+)\/(\d+) .*: done in/.exec(t);
    if (m) return (job.type === 'render' ? 0.8 : 1) * (Number(m[1]) / Number(m[2]));
    m = /^video: part (\d+)\/(\d+)/.exec(t);
    if (m) return (job.type === 'render' ? 0.8 : 0) + (job.type === 'render' ? 0.2 : 0.95) * (Number(m[1]) / Number(m[2]));
    if (/^(sound|music): /.test(t) && job.type !== 'beats') return job.type === 'render' ? 0.99 : 0.97;
  }
  return null;
}

/** "about 4m left" from the recorder's own estimate, while a record or render job runs. */
function etaOf(job) {
  const log = store.logs.get(job.id) ?? [];
  for (let i = log.length - 1; i >= Math.max(0, log.length - 50); i--) {
    const m = /about (\S+) left/.exec(log[i].text);
    if (m) return `about ${m[1]} left`;
  }
  return null;
}

function jobMeta(j) {
  if (j.status === 'queued') return 'waiting';
  if (j.status === 'running') return [`running · ${duration(j.startedAt)}`, progressOf(j) != null && `${Math.round(progressOf(j) * 100)}%`, etaOf(j)].filter(Boolean).join(' · ');
  if (j.status === 'cancelled') return 'cancelled';
  return `${j.status} · ${duration(j.startedAt, j.endedAt)} · ${ago(j.endedAt)}`;
}
setInterval(() => {
  if ([...store.jobs.values()].some((j) => j.status === 'running')) renderJobs();
}, 1000);

function lineEl(l) {
  return h('div', { class: l.stream === 'err' ? 'err' : '' }, l.text || ' ');
}
function renderLog() {
  const pre = document.getElementById('log');
  const job = store.jobs.get(store.selectedJob);
  document.getElementById('log-title').textContent = job ? job.label : 'Log';
  const lines = store.logs.get(store.selectedJob) ?? [];
  fill(pre, ...(job ? lines.map(lineEl) : [h('span', { class: 'empty-log' }, 'Pick a job to see its log.')]));
  if (job && !lines.length) pre.append(h('span', { class: 'empty-log' }, job.status === 'queued' ? 'Waiting for the jobs before it…' : 'No output.'));
  if (document.getElementById('log-follow').checked) pre.scrollTop = pre.scrollHeight;
}
function appendLog(line) {
  const pre = document.getElementById('log');
  pre.querySelector('.empty-log')?.remove();
  pre.append(lineEl(line));
  while (pre.childElementCount > 4000) pre.firstChild.remove();
  if (document.getElementById('log-follow').checked) pre.scrollTop = pre.scrollHeight;
}

// ---------- confirm dialog ----------
export function confirmDialog({ title, body, ok = 'Delete' }) {
  const dlg = document.getElementById('confirm');
  document.getElementById('confirm-title').textContent = title;
  fill(document.getElementById('confirm-body'), ...[body].flat());
  document.getElementById('confirm-ok').textContent = ok;
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
}

const DELETE_WHAT = {
  demo: { title: 'Delete the demo?', after: 'Recording again means downloading it again with its share code, which only works while Valve still has it (a few weeks).' },
  recording: { title: 'Delete the recordings?', after: 'Every recorded clip goes, highlights too, so the frag movie loses them. The reel itself stays.' },
  reel: { title: 'Delete the reel?', after: 'The reel can be built again from the recordings, if they are still there.' },
  match: { title: 'Delete the whole match?', after: 'Its folder goes: demo, clips.json, recordings, reel and timeline.' },
};
export async function deleteFromMatch(id, what) {
  const plan = await attempt(() => api('GET', `/api/matches/${encodeURIComponent(id)}/delete-plan?what=${what}`));
  if (!plan) return false;
  if (!plan.items.length) {
    toast(`Nothing to delete: this match has no ${what}.`);
    return false;
  }
  const ok = await confirmDialog({
    title: DELETE_WHAT[what].title,
    body: [
      h('p', {}, `This frees ${bytes(plan.bytes)}:`),
      h('ul', {}, plan.items.map((it) => h('li', {}, `${it.name}  (${bytes(it.bytes)})`))),
      h('p', {}, DELETE_WHAT[what].after),
    ],
    ok: `Delete ${what === 'match' ? 'match' : what}`,
  });
  if (!ok) return false;
  const r = await attempt(() => api('DELETE', `/api/matches/${encodeURIComponent(id)}`, { what, confirm: id }));
  if (r) toast(`Freed ${bytes(r.freed)}`, 'ok');
  return Boolean(r);
}

// ---------- shared bits of the views ----------
export function songSelect({ value, includeDefault = true, id } = {}) {
  const songs = store.status?.songs ?? [];
  const def = store.status?.defaultSong;
  const sel = h('select', { id, 'aria-label': 'Music' },
    includeDefault && h('option', { value: '' }, def ? `Default (${def})` : 'No music (default)'),
    h('option', { value: 'none' }, 'No music'),
    songs.map((s) => h('option', { value: s }, s)));
  if (value != null) sel.value = value;
  return sel;
}

function stageBadge(m) {
  if (m.busy) return h('span', { class: 'stage busy' }, 'in queue');
  const text = { rendered: 'rendered', recorded: 'recorded', partial: 'part recorded', parsed: 'ready to record', fetched: 'downloaded', failed: 'failed', fetching: 'fetching', empty: 'empty' }[m.stage];
  return h('span', { class: `stage ${m.stage}`, title: m.state?.error ?? '' }, text ?? m.stage);
}

function menu(button, items) {
  const wrap = h('div', { class: 'menu' });
  const list = h('div', { class: 'menu-list', role: 'menu', hidden: true });
  const close = () => {
    list.hidden = true;
    document.removeEventListener('click', outside, true);
  };
  const outside = (e) => !wrap.contains(e.target) && close();
  button.setAttribute('aria-haspopup', 'menu');
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    list.hidden = !list.hidden;
    if (!list.hidden) document.addEventListener('click', outside, true);
  });
  for (const it of items) {
    if (it === '-') list.append(h('hr'));
    else list.append(h('button', { role: 'menuitem', class: it.danger ? 'danger' : '', disabled: it.disabled, title: it.title, onclick: () => {
      close();
      it.run();
    } }, it.label));
  }
  wrap.append(button, list);
  return wrap;
}

export function matchActions(m, { compact = true } = {}) {
  const busy = m.busy;
  const items = [
    { label: 'Record clips', run: () => queueJobs({ type: 'record', matchIds: [m.id] }), disabled: !m.parsed },
    { label: 'Record highlights only', run: () => queueJobs({ type: 'record', matchIds: [m.id], best: true }), disabled: !m.parsed },
    { label: 'Render (record + reel)', run: () => queueJobs({ type: 'render', matchIds: [m.id] }), disabled: !m.parsed },
    { label: 'Build reel from recordings', run: () => queueJobs({ type: 'reel', matchIds: [m.id] }), disabled: !m.recording?.recorded },
    { label: 'Open beat timeline', run: () => (location.hash = `#/timeline/${m.id}`), disabled: !m.recording?.recorded },
    '-',
    { label: 'Delete demo…', run: () => deleteFromMatch(m.id, 'demo'), disabled: busy || !m.demo, danger: true },
    { label: 'Delete recordings…', run: () => deleteFromMatch(m.id, 'recording'), disabled: busy || !m.recording, danger: true },
    { label: 'Delete reel…', run: () => deleteFromMatch(m.id, 'reel'), disabled: busy || !(m.reel || m.reelBest), danger: true },
    { label: 'Delete match…', run: async () => {
      if ((await deleteFromMatch(m.id, 'match')) && location.hash.startsWith('#/match/')) location.hash = '#/matches';
    }, disabled: busy, danger: true, title: busy ? 'A job for this match is queued or running' : '' },
  ];
  return menu(h('button', { class: compact ? 'btn ghost icon' : 'btn', title: 'Actions', 'aria-label': `Actions for match ${m.id}` }, compact ? '⋯' : 'Actions ▾'), items);
}

// ---------- matches view ----------
function matchesView(root) {
  const head = h('div', { class: 'page-head' },
    h('div', {}, h('h1', {}, 'Matches'), h('div', { class: 'sub', id: 'match-sub' }, '')),
    h('div', { class: 'actions' },
      h('form', { class: 'sharecode', onsubmit: (e) => {
        e.preventDefault();
        const input = e.target.querySelector('input');
        queueJobs({ type: 'fetch', shareCode: input.value }).then((j) => j && (input.value = ''));
      } },
      h('input', { placeholder: 'CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx', 'aria-label': 'Share code', size: 36, spellcheck: 'false' }),
      ' ',
      h('button', { class: 'btn' }, 'Fetch')),
      h('button', { class: 'btn primary', onclick: () => queueJobs({ type: 'poll' }), title: 'Ask Steam for matches since the last one seen, then download and parse them' }, '↻ Fetch new matches')),
  );
  const notices = h('div');
  const card = h('div', { class: 'card' });
  fill(root, head, notices, card);

  let lastTicked = null;
  const best = h('input', { type: 'checkbox', id: 'bulk-best' });
  const song = songSelect({ id: 'bulk-song' });

  function bulk(type) {
    let ids = [...store.selection];
    if (type === 'reel') {
      // a reel needs recordings: leave out the matches that have none, and say so
      const without = ids.filter((id) => !store.matches.find((m) => m.id === id)?.recording?.recorded);
      ids = ids.filter((id) => !without.includes(id));
      if (without.length) toast(`${without.length} match${without.length === 1 ? ' has' : 'es have'} nothing recorded yet: ${ids.length ? 'left out' : 'record first'}`, ids.length ? '' : 'error');
      if (!ids.length) return;
    }
    return queueJobs({ type, matchIds: ids, best: best.checked, music: song.value || undefined }).then((j) => {
      if (j) {
        store.selection.clear();
        draw();
      }
    });
  }

  function draw() {
    const st = store.status;
    fill(notices, 
      st && !st.configFile && h('div', { class: 'notice' }, h('div', {}, h('strong', {}, 'No config.json yet. '), 'Copy config.example.json to config.json and fill in your Steam details to fetch matches.')),
      st && st.configFile && !st.steamReady && h('div', { class: 'notice' }, h('div', {}, h('strong', {}, 'Steam isn\'t set up. '), 'Fill in steamId, steamApiKey and authCode in config.json to fetch new matches.')),
      st && !st.recordingSupported && h('div', { class: 'notice' }, h('div', {}, h('strong', {}, 'Recording needs Windows. '), 'This machine can fetch, parse and build reels from recordings made elsewhere; record jobs will fail here.')),
    );
    const ms = store.matches;
    for (const id of store.selection) if (!ms.some((m) => m.id === id)) store.selection.delete(id);
    document.getElementById('match-sub').textContent = ms.length
      ? `${ms.length} match${ms.length === 1 ? '' : 'es'} · ${bytes(ms.reduce((s, m) => s + m.bytes, 0))} on disk`
      : '';
    if (!store.loaded) {
      fill(card, h('div', { class: 'empty' }, h('span', { class: 'spinner' }), ' Loading matches…'));
      return;
    }
    if (!ms.length) {
      fill(card, h('div', { class: 'empty' }, h('h2', {}, 'No matches yet'), h('p', {}, 'Fetch your latest matches from Steam, or paste a share code above.')));
      return;
    }
    const n = store.selection.size;
    const allBox = h('input', { type: 'checkbox', 'aria-label': 'Select all', onchange: (e) => {
      for (const m of ms) e.target.checked && m.parsed ? store.selection.add(m.id) : store.selection.delete(m.id);
      draw();
    } });
    allBox.checked = n > 0 && n === ms.filter((m) => m.parsed).length;
    allBox.indeterminate = n > 0 && !allBox.checked;
    const toolbar = h('div', { class: 'toolbar' },
      h('span', { class: 'count' }, n ? `${n} selected` : 'Select matches to record or render them in one go'),
      h('button', { class: 'btn', disabled: !n, onclick: () => bulk('record') }, 'Record'),
      h('button', { class: 'btn', disabled: !n, onclick: () => bulk('render') }, 'Render'),
      h('button', { class: 'btn', disabled: !n, onclick: () => bulk('reel') }, 'Build reel'),
      h('span', { class: 'spacer' }),
      h('label', { class: 'small-check', title: 'Only the highlight clips (reel-best.mp4)' }, best, 'highlights only'),
      song,
    );
    const rows = ms.map((m, i) => {
      const box = h('input', { type: 'checkbox', 'aria-label': `Select ${m.id}`, disabled: !m.parsed, onclick: (e) => {
        // shift-click ticks (or unticks) everything since the last box clicked
        const range = e.shiftKey && lastTicked != null ? ms.slice(Math.min(lastTicked, i), Math.max(lastTicked, i) + 1) : [m];
        for (const x of range) if (x.parsed) e.target.checked ? store.selection.add(x.id) : store.selection.delete(x.id);
        lastTicked = i;
        draw();
      } });
      box.checked = store.selection.has(m.id);
      const rec = m.recording;
      return h('tr', { class: `clickable${store.selection.has(m.id) ? ' selected' : ''}`, onclick: (e) => {
        if (e.target.closest('input, button, a, .menu')) return;
        location.hash = `#/match/${m.id}`;
      } },
        h('td', {}, box),
        h('td', {}, h('a', { href: `#/match/${m.id}`, class: 'mapname' }, mapChip(m.map),
          h('div', {}, h('div', { class: 'map' }, mapShort(m.map ?? 'unknown map')), h('div', { class: 'faint mono' }, m.id)))),
        h('td', { class: 'dim' }, when(m.matchTime) || h('span', { class: 'faint' }, '—')),
        h('td', { class: 'num' }, m.summary ? `${m.summary.kills} / ${m.summary.headshots}` : '—'),
        h('td', { class: 'num' }, m.summary ? [String(m.summary.clips), ' ', h('span', { class: 'star', title: 'highlights' }, `★${m.summary.highlights}`)] : '—'),
        h('td', {}, stageBadge(m), m.stage === 'failed' && m.state?.error && h('div', { class: 'row-error', title: m.state.error }, m.state.error)),
        h('td', {}, rec ? h('span', { title: `${rec.recorded} of ${rec.wanted} clips recorded` }, h('span', { class: 'bar' }, h('i', { style: { width: `${Math.round((100 * rec.recorded) / Math.max(1, rec.wanted))}%` } })), ' ', h('span', { class: 'dim' }, `${rec.recorded}/${rec.wanted}`)) : h('span', { class: 'faint' }, '—')),
        h('td', {}, m.reel || m.reelBest ? h('a', { href: `#/match/${m.id}`, title: 'Watch' }, '▶ ', m.reel ? 'reel' : 'best') : h('span', { class: 'faint' }, '—')),
        h('td', { class: 'num dim opt' }, bytes(m.bytes)),
        h('td', {}, h('div', { class: 'row-actions' }, matchActions(m))),
      );
    });
    fill(card, toolbar, h('div', { style: { overflowX: 'auto' } }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', { style: { width: '28px' } }, allBox), h('th', {}, 'Map'), h('th', {}, 'Played'), h('th', { class: 'num' }, 'K / HS'), h('th', { class: 'num' }, 'Clips'), h('th', {}, 'Status'), h('th', {}, 'Recorded'), h('th', {}, 'Video'), h('th', { class: 'num opt' }, 'Size'), h('th'))),
      h('tbody', {}, rows))));
  }
  draw();
  return on((what) => (what === 'matches' || what === 'status') && draw());
}

// ---------- one match ----------
function matchView(root, id) {
  let m = null;
  let playing = null;
  const reload = async () => {
    try {
      m = await api('GET', `/api/matches/${encodeURIComponent(id)}`);
    } catch (err) {
      fill(root, h('div', { class: 'empty' }, h('h2', {}, 'Match not found'), h('p', {}, err.message), h('a', { href: '#/matches' }, '← All matches')));
      m = null;
      return;
    }
    draw();
  };

  function videoSrc(rel) {
    return `/media/matches/${encodeURIComponent(id)}/${rel}?v=${encodeURIComponent((rel.startsWith('reel-best') ? m.reelBest : m.reel)?.mtime ?? '')}`;
  }

  function draw() {
    const s = m.summary;
    const sources = [m.reel && { rel: 'reel.mp4', label: 'Reel' }, m.reelBest && { rel: 'reel-best.mp4', label: 'Best of' }].filter(Boolean);
    if (!playing || !(sources.some((x) => x.rel === playing) || playing.startsWith('recording/'))) playing = sources[0]?.rel ?? null;
    const video = playing ? videoEl({ src: playing.startsWith('recording/') ? `/media/matches/${encodeURIComponent(id)}/${playing}` : videoSrc(playing) }) : null;
    const player = h('div', { class: 'player' },
      video ?? h('div', { class: 'no-video' }, h('strong', {}, 'No reel yet'), h('span', {}, m.recording?.recorded ? 'Build it from the recordings.' : 'Record the clips first, then build the reel.')),
      h('div', { class: 'player-bar' },
        sources.map((x) => h('button', { class: `btn small${playing === x.rel ? ' on' : ''}`, onclick: () => {
          playing = x.rel;
          draw();
        } }, x.label, ' · ', bytes((x.rel === 'reel.mp4' ? m.reel : m.reelBest).bytes))),
        playing?.startsWith('recording/') && h('span', { class: 'btn small on' }, playing.replace('recording/', '')),
        h('span', { class: 'spacer', style: { flex: 1 } }),
        h('button', { class: 'btn small', disabled: !m.recording?.recorded, onclick: () => queueJobs({ type: 'reel', matchIds: [id], music: songPick.value || undefined }) }, 'Build reel'),
        h('button', { class: 'btn small', disabled: !m.recording?.recorded, onclick: () => (location.hash = `#/timeline/${id}`) }, 'Timeline'),
      ));
    const songPick = songSelect({ value: localStorage.getItem('cs2reel.song') ?? '' });
    songPick.classList.add('small');
    songPick.addEventListener('change', () => localStorage.setItem('cs2reel.song', songPick.value));
    songPick.style.height = '26px';
    player.querySelector('.player-bar').insertBefore(songPick, player.querySelector('.player-bar .spacer').nextSibling);

    const files = h('div', { class: 'card' },
      h('div', { class: 'toolbar' }, h('h2', {}, 'Files'), h('span', { class: 'spacer' }), h('span', { class: 'dim' }, bytes(m.bytes))),
      h('div', { class: 'files' },
        fileRow('Demo', m.demo, 'demo', 'match.dem'),
        fileRow('Recordings', m.recording, 'recording', m.recording ? `${m.recording.recorded}/${m.recording.wanted} clips` : ''),
        fileRow('Reel', m.reel || m.reelBest ? { bytes: (m.reel?.bytes ?? 0) + (m.reelBest?.bytes ?? 0) } : null, 'reel', [m.reel && 'reel.mp4', m.reelBest && 'reel-best.mp4'].filter(Boolean).join(', ')),
      ));
    function fileRow(label, info, what, detail) {
      return h('div', { class: 'file-row' },
        h('span', { class: 'name' }, h('strong', {}, label), ' ', h('span', { class: 'dim' }, info ? detail : 'none')),
        h('span', { class: 'dim num' }, info ? bytes(info.bytes) : ''),
        h('button', { class: 'btn danger small', disabled: !info || m.busy, onclick: async () => (await deleteFromMatch(id, what)) && reload() }, 'Delete…'));
    }

    const clipRows = (m.clips ?? []).map((c) => h('tr', { class: `${c.skip ? 'skipped' : ''}${playing === c.video ? ' playing' : ''}` },
      h('td', { class: 'num dim' }, `#${c.index}`),
      h('td', { class: 'num' }, c.round),
      h('td', { class: 'num' }, h('span', { class: 'score' }, c.score), c.highlight ? h('span', { class: 'star', title: 'highlight' }, ' ★') : ''),
      h('td', { class: 'why' }, c.tags.map((t) => h('span', { class: 'tag' }, t)), h('span', { class: 'faint reasons' }, c.reasons.join(' · '))),
      h('td', { class: 'num dim' }, `${c.durationSeconds?.toFixed?.(1) ?? ''}s`),
      h('td', {}, c.recorded ? h('button', { class: 'btn ghost small', onclick: () => {
        playing = c.video;
        draw();
        root.querySelector('video')?.play().catch(() => {});
        root.scrollTo?.({ top: 0, behavior: 'smooth' });
        document.getElementById('view').scrollTo({ top: 0, behavior: 'smooth' });
      } }, '▶ clip') : h('span', { class: 'faint' }, 'not recorded')),
      h('td', {}, h('label', { class: 'small-check', title: 'Leave this clip out of record, reel and frag movie' },
        Object.assign(h('input', { type: 'checkbox', onchange: (e) => attempt(async () => {
          await api('POST', `/api/matches/${encodeURIComponent(id)}/skip`, { clips: [c.index], skip: e.target.checked });
          await reload();
        }) }), { checked: c.skip }), 'skip')),
    ));

    fill(root, 
      h('div', { class: 'page-head' },
        h('div', {}, h('a', { href: '#/matches', class: 'dim' }, '← Matches'),
          h('h1', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '6px' } }, mapChip(m.map), mapShort(m.map ?? 'unknown map'), ' ', stageBadge(m)),
          h('div', { class: 'sub' }, [m.player, when(m.matchTime), m.id].filter(Boolean).join(' · '))),
        h('div', { class: 'actions' },
          h('button', { class: 'btn', disabled: !m.parsed, onclick: () => queueJobs({ type: 'record', matchIds: [id] }) }, 'Record'),
          h('button', { class: 'btn primary', disabled: !m.parsed, onclick: () => queueJobs({ type: 'render', matchIds: [id], music: songPick.value || undefined }) }, 'Render'),
          matchActions(m, { compact: true }))),
      m.state?.error && h('div', { class: 'notice' }, h('div', {}, h('strong', {}, 'Last error: '), m.state.error)),
      m.planError && h('div', { class: 'notice' }, h('div', {}, h('strong', {}, 'clips.json: '), m.planError)),
      h('div', { class: 'grid-2 match-top' },
        player,
        h('div', { style: { display: 'grid', gap: '16px', alignContent: 'start' } },
          s && h('div', { class: 'stats' },
            h('div', {}, h('b', {}, s.kills), h('span', {}, `kills · ${s.headshots} HS`)),
            h('div', {}, h('b', {}, s.rounds), h('span', {}, 'rounds')),
            h('div', {}, h('b', {}, s.clips), h('span', {}, `clips${s.skipped ? ` · ${s.skipped} skipped` : ''}`)),
            h('div', {}, h('b', { class: 'star' }, `★ ${s.highlights}`), h('span', {}, 'highlights'))),
          files)),
      h('div', { class: 'card', style: { marginTop: '16px' } },
        h('div', { class: 'toolbar' }, h('h2', {}, 'Clips'), h('span', { class: 'spacer' }), h('span', { class: 'dim' }, '★ highlight · a skipped clip stays in clips.json but is left out of every video')),
        m.clips?.length
          ? h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'clips' },
              h('thead', {}, h('tr', {}, h('th', { class: 'num' }, 'Clip'), h('th', { class: 'num' }, 'Round'), h('th', { class: 'num' }, 'Score'), h('th', {}, 'Tags and why'), h('th', { class: 'num' }, 'Length'), h('th'), h('th'))),
              h('tbody', {}, clipRows)))
          : h('div', { class: 'empty' }, m.parsed ? 'No kills in this match.' : 'Not parsed yet.')),
    );
  }
  reload();
  return on((what) => {
    if (what === 'matches') reload();
  });
}

// ---------- frag movie ----------
function fragView(root) {
  let movies = [];
  let current = null;
  const form = h('form', { class: 'card', onsubmit: (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = { type: 'fragmovie' };
    for (const [k, v] of f) if (v !== '') body[k] = v;
    queueJobs(body);
  } },
  h('div', { class: 'toolbar' }, h('h2', {}, 'New frag movie'), h('span', { class: 'spacer' }), h('span', { class: 'dim' }, 'The recorded highlights of every match')),
  h('div', { class: 'form-grid' },
    h('label', { class: 'field wide' }, 'Title', h('input', { name: 'title', placeholder: 'your name' })),
    h('label', { class: 'field' }, 'Order', h('select', { name: 'order' },
      h('option', { value: 'build' }, 'Build: best last'), h('option', { value: 'date' }, 'Date played'), h('option', { value: 'score' }, 'Best first'))),
    h('label', { class: 'field' }, 'Top clips', h('input', { name: 'top', type: 'number', min: 1, placeholder: 'all' })),
    h('label', { class: 'field' }, 'Played within', h('input', { name: 'since', placeholder: 'e.g. 30d', pattern: '\\d+(\\.\\d+)?\\s*[hdwHDW]' })),
    h('label', { class: 'field' }, 'Min score', h('input', { name: 'minScore', type: 'number', placeholder: String(store.status?.minScore ?? 10) })),
    h('label', { class: 'field wide' }, 'Music', Object.assign(songSelect(), { name: 'music' })),
    h('div', { class: 'field', style: { justifyContent: 'flex-end' } }, h('button', { class: 'btn primary' }, 'Build frag movie'))));
  const listCard = h('div', { class: 'card' });
  const playerCard = h('div', { class: 'player' });
  fill(root, 
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Frag movie'), h('div', { class: 'sub' }, 'Highlights that aren\'t recorded yet are left out: record them with "Record highlights only".'))),
    h('div', { class: 'grid-2' }, h('div', { style: { display: 'grid', gap: '16px' } }, playerCard, form), listCard));

  async function load() {
    movies = await api('GET', '/api/fragmovies').catch(() => []);
    if (!current || !movies.some((x) => x.name === current)) current = movies[0]?.name ?? null;
    draw();
  }
  function draw() {
    const cur = movies.find((x) => x.name === current);
    fill(playerCard, 
      cur ? videoEl({ src: `/media/fragmovies/${encodeURIComponent(cur.name)}?v=${encodeURIComponent(cur.mtime)}` })
        : h('div', { class: 'no-video' }, h('strong', {}, 'No frag movie yet'), h('span', {}, 'Build one below.')),
      cur && h('div', { class: 'player-bar' }, h('span', { class: 'mono' }, cur.name), h('span', { style: { flex: 1 } }), h('span', { class: 'dim' }, bytes(cur.bytes))));
    fill(listCard, 
      h('div', { class: 'toolbar' }, h('h2', {}, 'Built'), h('span', { class: 'spacer' }), h('span', { class: 'dim' }, 'data/fragmovies')),
      movies.length
        ? h('ul', { class: 'movie-list' }, movies.map((mv) => h('li', { class: mv.name === current ? 'active' : '', tabindex: 0, onclick: () => {
            current = mv.name;
            draw();
          } },
          h('span', { class: 'name mono' }, mv.name),
          h('span', { class: 'dim' }, when(mv.mtime)),
          h('span', { class: 'dim num' }, bytes(mv.bytes)),
          h('button', { class: 'btn ghost small', title: 'Delete', 'aria-label': `Delete ${mv.name}`, onclick: async (e) => {
            e.stopPropagation();
            const ok = await confirmDialog({ title: 'Delete this frag movie?', body: [h('ul', {}, h('li', {}, `${mv.name}  (${bytes(mv.bytes)})`))] });
            if (ok && (await attempt(() => api('DELETE', `/api/fragmovies/${encodeURIComponent(mv.name)}`, { confirm: mv.name }), 'Deleted'))) load();
          } }, '✕'))))
        : h('div', { class: 'empty' }, 'Nothing built yet.'));
  }
  load();
  return on((what) => what === 'matches' && load());
}

// ---------- router ----------
let cleanup = null;
async function route() {
  cleanup?.();
  cleanup = null;
  const root = document.getElementById('view');
  const [, tab = 'matches', arg] = location.hash.replace(/^#/, '').split('/');
  for (const a of document.querySelectorAll('.tabs a')) a.classList.toggle('active', a.dataset.tab === (tab === 'match' ? 'matches' : tab));
  if (tab === 'match' && arg) cleanup = matchView(root, decodeURIComponent(arg));
  else if (tab === 'fragmovie') cleanup = fragView(root);
  else if (tab === 'timeline') {
    const { timelineView } = await import('./timeline.js');
    cleanup = timelineView(root, arg ? decodeURIComponent(arg) : null);
  } else cleanup = matchesView(root);
  root.scrollTop = 0;
}
window.addEventListener('hashchange', route);

async function start() {
  showJobs(localStorage.getItem('cs2reel.jobs') !== '0' && innerWidth > 1000);
  store.status = await api('GET', '/api/status').catch(() => null);
  renderJobs();
  renderLog();
  connect();
  route();
  window.addEventListener('focus', () => refreshMatches().catch(() => {}));
}
start();
