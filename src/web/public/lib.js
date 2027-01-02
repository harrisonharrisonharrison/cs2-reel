// Small helpers shared by every tab: DOM, API calls, messages, dialogs, live updates.

/** h('button.primary', {onclick}, 'Save'): an element. Text is always set as text, never as HTML. */
export function h(spec, props, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (props !== null && props !== undefined && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && !['list', 'form'].includes(k)) el[k] = v;
    else if (v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export async function api(method, url, body) {
  let res;
  try {
    res = await fetch(`/api/${url}`, method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  } catch {
    throw new Error('cs2-reel isn\'t running any more. Start it again with "node src/cli.js ui".');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Something went wrong (${res.status}).`), { status: res.status });
  return data;
}
export const enc = encodeURIComponent;

export function toast(text, kind = 'ok') {
  const el = h(`div.toast.${kind}`, text);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 3500);
}

/** Runs something started by a click; an error becomes a message. The button waits meanwhile. */
export const act = (fn) => async (e) => {
  const button = e?.currentTarget instanceof HTMLButtonElement ? e.currentTarget : null;
  if (button) button.disabled = true;
  try {
    return await fn(e);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (button) button.disabled = false;
  }
};

/** A dialog; resolves with what `close(value)` was given, or null when dismissed. */
export function dialog(title, build, { wide = false } = {}) {
  return new Promise((resolve) => {
    let value = null;
    const el = h(`dialog${wide ? '.wide' : ''}`, { onclose: () => (el.remove(), resolve(value)) });
    const close = (v = null) => {
      value = v;
      el.close();
    };
    el.append(h('h2', title), ...[build(close)].flat());
    document.body.append(el);
    el.showModal();
  });
}

export function confirmDialog(title, text, { yes = 'OK', danger = false } = {}) {
  return dialog(title, (close) => [
    h('p', text),
    h('div.row.end', h('button', { onclick: () => close(false) }, 'Cancel'), h(`button.${danger ? 'danger' : 'primary'}`, { onclick: () => close(true) }, yes)),
  ]);
}

export function askName(title, value = '') {
  return dialog(title, (close) => {
    const input = h('input', { value, maxLength: 80, 'aria-label': 'Name' });
    const form = h('form', { onsubmit: (e) => (e.preventDefault(), input.value.trim() && close(input.value.trim())) },
      input, h('div.row.end', h('button', { type: 'button', onclick: () => close() }, 'Cancel'), h('button.primary', 'Save')));
    setTimeout(() => input.select());
    return form;
  });
}

// ---------- text ----------
export const clock = (t, digits = 1) => `${Math.floor(t / 60)}:${(t % 60).toFixed(digits).padStart(digits ? 3 + digits : 2, '0')}`;
export const bytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(n ? 1 : 0, Math.round(n / 1e3))} KB`);
export const day = (d) => (d ? new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
export const mapName = (m) => (m ? m.replace(/^(de|cs)_/, '').replace(/^./, (c) => c.toUpperCase()) : 'Unknown map');
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function select(options, value, onchange, props = {}) {
  const el = h('select', { ...props, onchange: () => onchange?.(el.value) }, options.map(([v, label]) => h('option', { value: v, selected: v === value }, label)));
  return el;
}
export const check = (label, checked, onchange, props = {}) =>
  h('label.check', h('input', { type: 'checkbox', checked, ...props, onchange: (e) => onchange(e.target.checked) }), h('span', label));

// ---------- live updates ----------
export const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
/** Listens until `signal` aborts: every tab gets a signal that aborts when it closes. */
export const on = (type, fn, signal) => bus.addEventListener(type, (e) => fn(e.detail), { signal });

export function connect() {
  const es = new EventSource('/api/events');
  for (const type of ['jobs', 'job', 'line', 'changed']) es.addEventListener(type, (e) => emit(type, JSON.parse(e.data)));
  es.onopen = () => emit('online', true);
  es.onerror = () => emit('online', false);
}

export const queue = async (job) => {
  const { jobs } = await api('POST', 'jobs', job);
  toast(jobs.length === 1 ? `Queued: ${jobs[0].title}` : `Queued ${jobs.length} jobs`);
  return jobs;
};

// ---------- clip preview ----------
/** A player for recorded clips. HLAE writes the sound to a file of its own, so two elements play together. */
export function clipPlayer() {
  const audio = h('audio', { preload: 'auto' });
  const video = h('video', { controls: true, preload: 'auto', playsInline: true });
  const caption = h('p.muted.caption');
  let sound = false;
  const sync = (force) => {
    if (sound && (force || Math.abs(audio.currentTime - video.currentTime) > 0.08)) audio.currentTime = video.currentTime;
  };
  video.addEventListener('play', () => (sync(true), sound && audio.play().catch(() => {})));
  video.addEventListener('pause', () => audio.pause());
  video.addEventListener('waiting', () => audio.pause());
  video.addEventListener('playing', () => (sync(true), sound && !video.paused && audio.play().catch(() => {})));
  video.addEventListener('seeked', () => sync(true));
  video.addEventListener('timeupdate', () => sync(false));
  video.addEventListener('ratechange', () => (audio.playbackRate = video.playbackRate));
  video.addEventListener('volumechange', () => ((audio.volume = video.volume), (audio.muted = video.muted)));
  video.addEventListener('error', () => video.getAttribute('src') && (caption.textContent = 'This browser can\'t play the clip. An H.264 mp4 works everywhere (Settings, Recording, FFmpeg options).'));
  const el = h('div.player', video, audio, caption);
  return {
    el, video,
    /** Plays a clip from `from` seconds. */
    play(matchId, clip, { from = 0, text = '' } = {}) {
      const base = `/media/match/${enc(matchId)}/clip/${clip.index}`;
      const src = `${base}.video?v=${clip.stamp ?? ''}`;
      caption.textContent = text;
      const go = () => {
        video.currentTime = Math.max(0, from);
        video.play().catch(() => {});
      };
      if (video.getAttribute('src') === src) return go();
      audio.pause();
      sound = Boolean(clip.audio);
      if (sound) audio.src = `${base}.audio?v=${clip.stamp ?? ''}`;
      else audio.removeAttribute('src');
      video.src = src;
      video.addEventListener('loadedmetadata', go, { once: true });
    },
    stop() {
      for (const m of [video, audio]) {
        m.pause();
        m.removeAttribute('src'); // lets go of the file, so it can be deleted
        m.load();
      }
      sound = false;
      caption.textContent = '';
    },
  };
}
