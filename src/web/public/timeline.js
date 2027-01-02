// The beat timeline: a song's waveform with its beats, bars, phrases and drops. Click beats, then
// "Mark as kill" or "Mark as important kill"; a set of marks is saved as a preset.
import { act, api, askName, check, clock, confirmDialog, emit, enc, h, on, plural, queue, select, toast } from '/lib.js';
import { songPhrases } from '/shared/phrases.js';

const COLORS = { bg: '#14171c', lane: '#1b1f26', wave: '#56627a', waveDim: '#2c333f', beat: '#c9d2e0', phrase: '#6f9bff', drop: '#ff4d3d', kill: '#3ed6a0', important: '#ffc53d', selected: '#ffffff', play: '#ffffff', text: '#98a3b5', edge: '#9a7bff' };
const H = { ruler: 22, marks: 34, wave: 210 };
const HEIGHT = H.ruler + H.marks + H.wave;
const key = (t) => Math.round(t * 1000);
const remember = { song: null, preset: null }; // comes back to the same place after another tab

export async function timelineTab(box, ctx) {
  const { songs, folder } = await api('GET', 'songs');
  if (!songs.length) {
    box.append(h('div.empty', h('h2', 'No songs yet'), h('p', 'Put an mp3 (or m4a, wav, flac, ogg) in this folder, then reload the page:'), h('code', folder)));
    return;
  }
  let allPresets = (await api('GET', 'presets')).presets;

  // ---------- state ----------
  let song = songs.find((s) => s.file === remember.song)?.file ?? songs[0].file;
  let beats = null; // the song's beats file
  let phraseBars = 4;
  let reach = { closest: 0.8, farthest: 6 };
  let peaks = null;
  let duration = 1;
  let marks = new Map(); // key(time) → {time, important}
  let start = null;
  let end = null;
  let presetName = null;
  let dirty = false; // marks changed since saved
  let beatsDirty = false;
  let editing = false;
  let selected = new Set(); // keys of selected beats, drops or marks
  let view = { from: 0, to: 1 }; // seconds shown
  let targets = []; // everything clickable: {time, kind: 'beat'|'drop'|'mark'}
  let phrases = [];
  let loading = 0;

  // ---------- page ----------
  const audio = h('audio', { preload: 'auto' });
  const canvas = h('canvas.timeline', { tabIndex: 0, role: 'application', 'aria-label': 'Beat timeline. Left and right arrows pick a beat, K marks it as a kill, I as an important kill, Delete clears it, Space plays.' });
  const scroll = h('input.scroll', { type: 'range', min: 0, max: 1000, value: 0, 'aria-label': 'Scroll through the song' });
  const presetBox = h('span');
  const playButton = h('button', { onclick: () => toggle() }, 'Play');
  const time = h('output.time');
  const killButton = h('button.kill', { onclick: () => mark(false) }, 'Mark as kill');
  const importantButton = h('button.important', { onclick: () => mark(true) }, 'Mark as important kill');
  const clearButton = h('button', { onclick: () => clearMarks() }, 'Clear mark');
  const selection = h('span.muted');
  const saveButton = h('button.primary', { onclick: act(() => save()) }, 'Save preset');
  const editBar = h('div.toolbar.edit', { hidden: true });
  const summary = h('div.summary');
  const info = h('p.muted');
  const stage = h('div.stage', canvas, scroll);
  const songSelect = select(songs.map((s) => [s.file, s.file]), song, act(async (v) => {
    if (!(await mayLeave())) return void (songSelect.value = song);
    song = v;
    await load();
  }), { 'aria-label': 'Song' });
  const needBeats = h('div.empty', { hidden: true });

  box.append(
    h('div.toolbar',
      h('label', 'Song ', songSelect), h('label', 'Preset ', presetBox), saveButton,
      h('button', { onclick: act(() => save(true)) }, 'Save as…'), h('button', { onclick: act(removePreset) }, 'Delete preset'),
      h('span.grow'), check('Correct beats', false, (v) => setEditing(v))),
    editBar, info, needBeats, stage,
    h('div.toolbar', playButton, time, killButton, importantButton, clearButton, selection, h('span.grow'),
      h('button', { onclick: () => setEdge('start') }, 'Start song here'), h('button', { onclick: () => setEdge('end') }, 'End song here'),
      h('button', { onclick: () => zoom(0.6) , title: 'Zoom in', 'aria-label': 'Zoom in' }, '+'), h('button', { onclick: () => zoom(1.7), title: 'Zoom out', 'aria-label': 'Zoom out' }, '−'), h('button', { onclick: () => (setView(0, duration), draw()) }, 'Whole song')),
    h('div.legend',
      h('span', h('i.l-beat'), 'Beat'), h('span', h('i.l-phrase'), 'Phrase'), h('span', h('i.l-drop'), 'Drop'), h('span', h('i.l-kill'), 'Kill'), h('span', h('i.l-important'), 'Important kill'),
      h('span.muted', 'Shift+click or drag to pick several. Scroll to zoom, Shift+scroll to move. Keys: ← → K I Delete Space')),
    summary, audio);

  // ---------- loading ----------
  async function load() {
    const n = ++loading;
    remember.song = song;
    audio.pause();
    peaks = null;
    marks = new Map();
    selected.clear();
    presetName = null;
    start = end = null;
    dirty = beatsDirty = false;
    const got = await api('GET', `songs/${enc(song)}/beats`);
    if (n !== loading) return;
    ({ beats, phraseBars, reach } = got);
    needBeats.hidden = Boolean(beats);
    stage.hidden = !beats;
    if (!beats) {
      needBeats.replaceChildren(h('h2', 'This song\'s beats aren\'t known yet'), h('p', 'Finding them takes about half a minute.'),
        h('button.primary', { onclick: act(() => queue({ kind: 'beats', song })) }, 'Find the beats'));
      refresh();
      return;
    }
    duration = beats.duration;
    audio.src = `/media/song/${enc(song)}`;
    setView(0, duration);
    const mine = allPresets.filter((p) => p.song === song);
    const back = mine.find((p) => p.name === remember.preset) ?? mine[0];
    if (back) usePreset(back);
    refresh();
    api('GET', `songs/${enc(song)}/peaks`).then((p) => {
      if (n !== loading) return;
      peaks = p;
      draw();
    }, (err) => toast(err.message, 'error'));
  }

  function usePreset(p) {
    presetName = p?.name ?? null;
    remember.preset = presetName;
    marks = new Map((p?.marks ?? []).map((m) => [key(m.time), { ...m }]));
    start = p?.start ?? null;
    end = p?.end ?? null;
    selected.clear();
    dirty = false;
  }

  function drawPresets() {
    const mine = allPresets.filter((p) => p.song === song);
    const s = select([['', presetName ? 'New preset' : marks.size ? 'New preset (not saved)' : 'New preset'], ...mine.map((p) => [`=${p.name}`, p.name])], presetName ? `=${presetName}` : '', act(async (v) => {
      if (dirty && !(await confirmDialog('Leave these marks?', 'The marks you changed aren\'t saved.', { yes: 'Leave them', danger: true }))) return drawPresets();
      usePreset(mine.find((p) => `=${p.name}` === v));
      refresh();
    }), { 'aria-label': 'Preset' });
    presetBox.replaceChildren(s);
  }

  async function save(as = false) {
    if (!beats) throw new Error('Find the song\'s beats first.');
    let name = presetName;
    if (as || !name) name = await askName('Save marks as a preset', presetName ? `${presetName} 2` : song.replace(/\.[^.]+$/, ''));
    if (!name) return;
    const preset = { name, song, start, end, marks: [...marks.values()] };
    let saved;
    try {
      saved = await api('POST', 'presets', { preset, replace: name === presetName });
    } catch (err) {
      if (err.status !== 409) throw err;
      if (!(await confirmDialog('Replace it?', `${err.message} Replace it with these marks?`, { yes: 'Replace', danger: true }))) return;
      saved = await api('POST', 'presets', { preset, replace: true });
    }
    allPresets = (await api('GET', 'presets')).presets;
    presetName = remember.preset = saved.preset.name;
    dirty = false;
    refresh();
    toast(`Saved "${presetName}"`);
  }

  async function removePreset() {
    if (!presetName) return toast('This preset isn\'t saved yet.', 'error');
    if (!(await confirmDialog('Delete this preset?', `"${presetName}" and its ${plural(marks.size, 'mark')} will be gone.`, { yes: 'Delete', danger: true }))) return;
    await api('DELETE', `presets/${enc(presetName)}`);
    allPresets = allPresets.filter((p) => p.name !== presetName);
    usePreset(null);
    refresh();
  }

  const mayLeave = async () => {
    if (!dirty && !beatsDirty) return true;
    return confirmDialog('Leave without saving?', dirty ? 'The marks you changed aren\'t saved in the preset.' : 'The beats you corrected aren\'t saved.', { yes: 'Leave', danger: true });
  };
  ctx.onLeave(Object.assign(mayLeave, { dirty: () => dirty || beatsDirty }));

  // ---------- marks ----------
  function rebuild() {
    phrases = beats ? songPhrases(beats, phraseBars) : [];
    const all = new Map();
    for (const t of beats?.beats ?? []) all.set(key(t), { time: t, kind: 'beat' });
    for (const t of beats?.drops ?? []) all.set(key(t), { time: t, kind: 'drop' });
    for (const [k, m] of marks) if (!all.has(k)) all.set(k, { time: m.time, kind: 'mark' }); // its beat has moved since
    targets = [...all.values()].sort((a, b) => a.time - b.time);
    for (const k of selected) if (!all.has(k)) selected.delete(k);
  }

  const picked = () => targets.filter((t) => selected.has(key(t.time)));
  function mark(important) {
    const list = picked();
    if (!list.length) return toast('Click a beat or a drop first.', 'error');
    for (const t of list) marks.set(key(t.time), { time: t.time, important });
    changed();
  }
  function clearMarks() {
    let n = 0;
    for (const k of selected) n += marks.delete(k);
    if (n) changed();
  }
  function changed() {
    dirty = true;
    refresh();
  }
  function setEdge(which) {
    const list = picked();
    const t = list.length ? list[0].time : audio.currentTime;
    if (which === 'start' ? end != null && t >= end : t <= (start ?? 0)) return toast('The song has to end after it starts.', 'error');
    if (which === 'start') start = t;
    else end = t;
    changed();
  }

  function refresh() {
    rebuild();
    drawPresets();
    const n = selected.size;
    selection.textContent = n ? (n === 1 ? `${picked()[0]?.kind === 'drop' ? 'Drop' : 'Beat'} at ${clock(picked()[0]?.time ?? 0, 2)}` : `${n} beats picked`) : 'Click a beat or drop';
    for (const b of [killButton, importantButton]) b.disabled = !n;
    clearButton.disabled = ![...selected].some((k) => marks.has(k));
    saveButton.textContent = dirty ? 'Save preset *' : 'Save preset';
    saveButton.disabled = !beats || (!dirty && Boolean(presetName));
    info.textContent = beats ? `${beats.tempo.toFixed(1)} BPM, ${clock(duration, 0)} long, ${beats.beats.length} beats, ${plural(phrases.length, 'phrase')}, ${plural(beats.drops.length, 'drop')}${beats.edited ? ', corrected by hand' : ''}` : '';
    drawSummary();
    drawEditBar();
    draw();
  }

  // the marks as a list: also how to reach them without the canvas
  function drawSummary() {
    if (!beats) return summary.replaceChildren();
    const list = [...marks.values()].sort((a, b) => a.time - b.time);
    const range = start != null || end != null
      ? h('p', `The song plays from ${start != null ? clock(start) : 'where the first clip fits'} to ${end != null ? clock(end) : 'the end of the last clip'}. `, h('button.small', { onclick: () => ((start = end = null), changed()) }, 'Use the whole song'))
      : null;
    if (!list.length) return summary.replaceChildren(...[range, h('p.muted', 'No marks yet. Each mark is a moment where a kill lands.')].filter(Boolean));
    const rows = list.map((m, i) => {
      const gap = i ? m.time - list[i - 1].time : null;
      const outside = (start != null && m.time < start) || (end != null && m.time > end);
      const warn = outside ? 'outside the song\'s start and end' : gap === null ? '' : gap < reach.closest - 1e-6 ? 'too close: only one of these two gets a kill' : gap > reach.farthest ? `far apart: most clips cover ${reach.farthest.toFixed(0)}s, so this may need "Fill long gaps"` : '';
      return h('tr',
        h('td', h('button.link', { onclick: () => pick(m.time) }, clock(m.time, 2))),
        h('td', h(`span.chip.${m.important ? 'important' : 'kill'}`, m.important ? '★ Important kill' : '● Kill')),
        h('td.num', gap === null ? '' : `+${gap.toFixed(2)}s`), h('td.warn', warn),
        h('td', h('button.small', { 'aria-label': `Remove the mark at ${clock(m.time, 2)}`, onclick: () => (marks.delete(key(m.time)), changed()) }, 'Remove')));
    });
    const imp = list.filter((m) => m.important).length;
    summary.replaceChildren(...[range, h('h3', `${plural(list.length, 'mark')}${imp ? `, ${imp} important` : ''}`),
      h('div.scrollbox', h('table', h('thead', h('tr', h('th', 'Time'), h('th', 'Mark'), h('th.num', 'After the last'), h('th', ''), h('th', ''))), h('tbody', rows)))].filter(Boolean));
  }
  function pick(t) {
    selected = new Set([key(t)]);
    audio.currentTime = t;
    if (t < view.from || t > view.to) setView(t - (view.to - view.from) / 2, t + (view.to - view.from) / 2);
    refresh();
  }

  // ---------- correcting beats ----------
  function setEditing(v) {
    editing = v;
    refresh();
  }
  function drawEditBar() {
    editBar.hidden = !editing || !beats;
    if (editBar.hidden) return;
    const b = (label, fn, props) => h('button', { onclick: fn, ...props }, label);
    const none = { disabled: !selected.size };
    editBar.replaceChildren(
      h('span.muted', 'Drag a beat to move it, double-click to add one.'),
      b('Delete beat', () => editBeats((e) => {
        const gone = (t) => selected.has(key(t));
        for (const list of ['beats', 'downbeats', 'accents', 'lifts', 'drops']) e[list] = e[list].filter((t) => !gone(t));
        for (const k of selected) marks.delete(k) && (dirty = true);
      }), none),
      b('Drop on/off', () => editBeats((e) => {
        for (const { time: t } of picked()) e.drops = e.drops.some((d) => key(d) === key(t)) ? e.drops.filter((d) => key(d) !== key(t)) : [...e.drops, t];
      }), none),
      b('Bars start here', () => editBeats((e) => {
        // every 4th beat from this one, both ways
        const i0 = e.beats.findIndex((t) => key(t) === key(picked()[0]?.time ?? -1));
        if (i0 >= 0) e.downbeats = e.beats.filter((_, i) => (i - i0) % 4 === 0);
      }), { disabled: selected.size !== 1 }),
      h('span', 'Move all beats'), ...[-10, -1, 1, 10].map((ms) => b(`${ms > 0 ? '+' : '−'}${Math.abs(ms)} ms`, () => shiftAll(ms / 1000))),
      h('span.grow'),
      b('Find beats again', act(async () => {
        if (await confirmDialog('Find the beats again?', 'This replaces the beats of this song, including ones corrected by hand. Marks stay where they are.', { yes: 'Find again', danger: true })) await queue({ kind: 'beats', song, force: true });
      })),
      h('button.primary', { disabled: !beatsDirty, onclick: act(saveBeats) }, beatsDirty ? 'Save beats *' : 'Save beats'));
  }
  const sorted = (list) => [...list].sort((a, b) => a - b);
  function editBeats(fn) {
    const next = { ...beats };
    fn(next);
    for (const list of ['beats', 'downbeats', 'accents', 'lifts', 'drops']) next[list] = sorted(next[list]);
    beats = next;
    beatsDirty = true;
    refresh();
  }
  /** Moves beats (and the marks on them) with `to`: time → time. */
  function moveBeats(to) {
    const move = (list) => list.map((t) => Math.min(duration, Math.max(0, to(t))));
    for (const list of ['beats', 'downbeats', 'accents', 'lifts', 'drops']) beats[list] = move(beats[list]);
    const next = new Map([...marks.values()].map((m) => ({ ...m, time: Math.min(duration, Math.max(0, to(m.time))) })).map((m) => [key(m.time), m]));
    if ([...next.keys()].join() !== [...marks.keys()].join()) dirty = true;
    marks = next;
    selected = new Set([...selected].map((k) => key(Math.min(duration, Math.max(0, to(k / 1000))))));
    beatsDirty = true;
  }
  function shiftAll(by) {
    beats = { ...beats };
    moveBeats((t) => t + by);
    refresh();
  }
  async function saveBeats() {
    const { beats: b, downbeats, accents, lifts, drops } = beats;
    beats = (await api('PUT', `songs/${enc(song)}/beats`, { beats: b, downbeats, accents, lifts, drops })).beats;
    beatsDirty = false;
    refresh();
    toast(dirty ? 'Beats saved. The marks moved with them: save the preset too.' : 'Beats saved');
  }

  // ---------- drawing ----------
  const g = canvas.getContext('2d');
  let width = 800;
  const x = (t) => ((t - view.from) / (view.to - view.from)) * width;
  const at = (px) => view.from + (px / width) * (view.to - view.from);

  function setView(from, to) {
    const span = Math.min(duration, Math.max(2, to - from));
    const a = Math.min(Math.max(0, from), duration - span);
    view = { from: a, to: a + span };
    scroll.disabled = span >= duration - 0.01;
    scroll.value = duration - span > 0.01 ? (a / (duration - span)) * 1000 : 0;
  }
  function zoom(by, around = null) {
    const c = around ?? (selected.size ? picked()[0].time : (view.from + view.to) / 2);
    setView(c - (c - view.from) * by, c + (view.to - c) * by);
    draw();
  }

  let asked = false;
  function draw() {
    if (asked) return;
    asked = true;
    requestAnimationFrame(() => {
      asked = false;
      if (!ctx.signal.aborted) paint();
    });
  }

  function paint() {
    time.textContent = `${clock(audio.currentTime || 0, 2)} / ${clock(duration, 0)}`;
    if (!beats || !canvas.clientWidth) return;
    width = canvas.clientWidth;
    const dpr = devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== HEIGHT * dpr) {
      canvas.width = Math.round(width * dpr);
      canvas.height = HEIGHT * dpr;
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = COLORS.bg;
    g.fillRect(0, 0, width, HEIGHT);
    g.fillStyle = COLORS.lane;
    g.fillRect(0, H.ruler, width, H.marks);
    const top = H.ruler + H.marks;
    const mid = top + H.wave / 2;
    const s0 = start ?? 0;
    const s1 = end ?? duration;
    const inSong = (t) => t >= s0 - 1e-6 && t <= s1 + 1e-6;

    // waveform
    if (peaks) {
      for (let px = 0; px < width; px++) {
        const a = Math.floor(at(px) * peaks.perSecond);
        const b = Math.max(a + 1, Math.floor(at(px + 1) * peaks.perSecond));
        let p = 0;
        for (let i = a; i < b; i++) p = Math.max(p, peaks.peaks[i] ?? 0);
        const half = Math.max(0.5, (p / 255) * (H.wave / 2 - 14));
        g.fillStyle = inSong(at(px)) ? COLORS.wave : COLORS.waveDim;
        g.fillRect(px, mid - half, 1, half * 2);
      }
    } else {
      g.fillStyle = COLORS.text;
      g.font = '13px system-ui';
      g.fillText('Drawing the waveform…', 12, mid - 8);
    }

    // ruler
    const span = view.to - view.from;
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60].find((s) => (s / span) * width > 64) ?? 120;
    g.font = '11px system-ui';
    g.fillStyle = COLORS.text;
    for (let t = Math.ceil(view.from / step) * step; t <= view.to; t += step) {
      g.fillRect(x(t), H.ruler - 5, 1, 5);
      g.fillText(clock(t, step < 1 ? 1 : 0), x(t) + 3, 12);
    }

    // phrases: lines across everything, numbered
    let lastLabel = -100;
    phrases.forEach((t, i) => {
      if (t < view.from || t > view.to) return;
      g.fillStyle = COLORS.phrase;
      g.globalAlpha = 0.75;
      g.fillRect(Math.round(x(t)), H.ruler, 1, H.marks + H.wave);
      g.globalAlpha = 1;
      if (x(t) - lastLabel > 24) {
        g.fillText(String(i + 1), x(t) + 4, HEIGHT - 5);
        lastLabel = x(t);
      }
    });

    // beats: small markers on the waveform's middle; bars a little taller
    const bars = new Set(beats.downbeats.map(key));
    const room = (width / span) * (60 / (beats.tempo || 120)); // pixels between beats
    for (const t of targets) {
      if (t.time < view.from - 1 || t.time > view.to + 1 || t.kind !== 'beat') continue;
      const k = key(t.time);
      if (selected.has(k)) continue;
      const tall = bars.has(k) ? 9 : 5;
      g.fillStyle = COLORS.beat;
      g.globalAlpha = inSong(t.time) ? (room < 4 && !bars.has(k) ? 0.35 : 0.9) : 0.3;
      const w = room < 5 ? 1 : 2;
      g.fillRect(x(t.time) - w / 2, mid - tall, w, tall * 2);
      g.globalAlpha = 1;
    }

    // drops: red, with a flag at the top of the waveform
    for (const t of beats.drops) {
      if (t < view.from - 1 || t > view.to + 1) continue;
      g.fillStyle = COLORS.drop;
      g.globalAlpha = inSong(t) ? 1 : 0.4;
      g.fillRect(x(t) - 1, top, 2, H.wave);
      poly([[x(t) - 7, top], [x(t) + 7, top], [x(t), top + 11]]);
      g.globalAlpha = 1;
    }

    // selection
    for (const t of picked()) {
      g.strokeStyle = COLORS.selected;
      g.lineWidth = 2;
      g.strokeRect(x(t.time) - 5, mid - 15, 10, 30);
      g.fillStyle = t.kind === 'drop' ? COLORS.drop : COLORS.beat;
      g.fillRect(x(t.time) - 1, mid - 10, 2, 20);
    }

    // marks: a circle for a kill, a star for an important one, and a line down to the beat
    for (const m of marks.values()) {
      if (m.time < view.from - 1 || m.time > view.to + 1) continue;
      const c = m.important ? COLORS.important : COLORS.kill;
      const cy = H.ruler + H.marks / 2;
      g.globalAlpha = inSong(m.time) ? 1 : 0.35;
      g.fillStyle = c;
      g.fillRect(x(m.time) - 0.75, cy, 1.5, HEIGHT - cy - 18);
      if (m.important) star(x(m.time), cy, 10);
      else {
        g.beginPath();
        g.arc(x(m.time), cy, 6.5, 0, 7);
        g.fill();
      }
      g.globalAlpha = 1;
    }

    // where the song starts and ends: handles on the ruler
    for (const [t, dir] of [[start, 1], [end, -1]]) {
      if (t === null) continue;
      g.fillStyle = COLORS.edge;
      g.fillRect(x(t) - 1, 0, 2, HEIGHT);
      poly([[x(t), 0], [x(t) + dir * 12, 0], [x(t) + dir * 12, 10], [x(t), 18]]);
    }
    if (drag?.what === 'box' && drag.moved) {
      g.fillStyle = 'rgba(255,255,255,0.12)';
      g.fillRect(Math.min(drag.x0, drag.x1), H.ruler, Math.abs(drag.x1 - drag.x0), H.marks + H.wave);
    }
    g.fillStyle = COLORS.play;
    g.fillRect(x(audio.currentTime || 0) - 0.5, 0, 1, HEIGHT);
  }
  function poly(points) {
    g.beginPath();
    points.forEach(([px, py], i) => (i ? g.lineTo(px, py) : g.moveTo(px, py)));
    g.closePath();
    g.fill();
  }
  const star = (cx, cy, r) => poly(Array.from({ length: 10 }, (_, i) => {
    const a = (i * Math.PI) / 5 - Math.PI / 2;
    const q = i % 2 ? r * 0.45 : r;
    return [cx + Math.cos(a) * q, cy + Math.sin(a) * q];
  }));

  // ---------- mouse and keys ----------
  /** The marker at a pixel: a drop wins over the beats beside it, then a mark, then the nearest. */
  function hit(px) {
    const weight = (t) => Math.abs(x(t.time) - px) - (t.kind === 'drop' ? 4 : marks.has(key(t.time)) ? 2 : 0);
    const near = targets.filter((t) => Math.abs(x(t.time) - px) <= 9);
    return near.sort((a, b) => weight(a) - weight(b))[0] ?? null;
  }
  const edgeAt = (px, py) => (py > H.ruler ? null : [['start', start], ['end', end]].find(([, t]) => t !== null && Math.abs(x(t) - px) < 13)?.[0] ?? null);
  const local = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  let drag = null;

  canvas.addEventListener('pointerdown', (e) => {
    if (!beats || e.button !== 0) return;
    const [px, py] = local(e);
    canvas.setPointerCapture(e.pointerId);
    const edge = edgeAt(px, py);
    const t = hit(px);
    if (edge) drag = { what: 'edge', edge };
    else if (py < H.ruler) drag = { what: 'seek' };
    else if (editing && t && !e.shiftKey) drag = { what: 'beat', time: t.time, x0: px };
    else drag = { what: 'box', x0: px, x1: px };
    if (drag.what === 'seek') seek(at(px));
  });
  canvas.addEventListener('pointermove', (e) => {
    const [px, py] = local(e);
    if (!drag) {
      canvas.style.cursor = edgeAt(px, py) ? 'ew-resize' : beats && py > H.ruler && hit(px) ? 'pointer' : 'default';
      return;
    }
    if (drag.what === 'edge') {
      const near = hit(px);
      const t = Math.min(duration, Math.max(0, near?.time ?? at(px)));
      if (drag.edge === 'start' ? t < (end ?? duration) : t > (start ?? 0)) {
        if (drag.edge === 'start') start = t;
        else end = t;
        dirty = true;
      }
    } else if (drag.what === 'seek') seek(at(px));
    else if (drag.what === 'beat') {
      if (!drag.moved && Math.abs(px - drag.x0) < 4) return;
      if (!drag.moved) beats = { ...beats };
      drag.moved = true;
      const from = key(drag.time);
      const to = Math.min(duration, Math.max(0, at(px)));
      if (!targets.some((t) => key(t.time) === key(to) && key(t.time) !== from)) {
        moveBeats((t) => (key(t) === from ? to : t));
        drag.time = to;
        rebuild();
      }
    } else {
      drag.x1 = px;
      drag.moved ||= Math.abs(px - drag.x0) > 5;
    }
    draw();
  });
  canvas.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    const more = e.shiftKey || e.ctrlKey || e.metaKey;
    if (d.what === 'beat' && d.moved) beats = { ...beats, ...Object.fromEntries(['beats', 'downbeats', 'accents', 'lifts', 'drops'].map((k) => [k, sorted(beats[k])])) };
    else if (d.what === 'box' && d.moved) {
      const [a, b] = [at(Math.min(d.x0, d.x1)), at(Math.max(d.x0, d.x1))];
      if (!more) selected.clear();
      for (const t of targets) if (t.time >= a && t.time <= b) selected.add(key(t.time));
    } else if (d.what === 'box' || d.what === 'beat') {
      const px = local(e)[0];
      const t = hit(px);
      if (!more) selected.clear();
      if (t) {
        const k = key(t.time);
        if (more && selected.has(k)) selected.delete(k);
        else selected.add(k);
      }
      if (!more) seek(t?.time ?? at(px));
    }
    refresh();
  });
  canvas.addEventListener('pointercancel', () => ((drag = null), refresh()));
  canvas.addEventListener('dblclick', (e) => {
    if (!editing || !beats) return;
    const [px, py] = local(e);
    if (py < H.ruler || hit(px)) return;
    const t = at(px);
    selected = new Set([key(t)]);
    editBeats((b) => (b.beats = [...b.beats, t]));
  });
  canvas.addEventListener('wheel', (e) => {
    if (!beats) return;
    e.preventDefault();
    const span = view.to - view.from;
    const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
    if (sideways) setView(view.from + (sideways / 800) * span, view.to + (sideways / 800) * span);
    else zoom(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) / 250), at(local(e)[0]));
    draw();
  }, { passive: false });
  scroll.addEventListener('input', () => {
    const span = view.to - view.from;
    const from = (scroll.value / 1000) * (duration - span);
    view = { from, to: from + span };
    draw();
  });
  addEventListener('keydown', (e) => {
    if (!beats || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    const el = document.activeElement;
    if (el?.matches('input:not([type=range]):not([type=checkbox]), select, textarea') || el?.closest('#dock')) return;
    const k = e.key.toLowerCase();
    if (k === 'k') mark(false);
    else if (k === 'i') mark(true);
    else if (k === 'delete' || k === 'backspace') clearMarks();
    else if (k === ' ' && !el?.matches('button, a, input')) toggle();
    else if ((k === 'arrowleft' || k === 'arrowright') && !el?.matches('input[type=range]')) {
      const now = picked()[0]?.time ?? audio.currentTime;
      const next = k === 'arrowright' ? targets.find((t) => key(t.time) > key(now)) : targets.findLast((t) => key(t.time) < key(now));
      if (next) pick(next.time);
    } else return;
    e.preventDefault();
  }, { signal: ctx.signal });

  // ---------- playing ----------
  function seek(t) {
    audio.currentTime = Math.min(duration, Math.max(0, t));
    draw();
  }
  function toggle() {
    if (audio.paused) audio.play().catch((err) => toast(`The song can't be played: ${err.message}`, 'error'));
    else audio.pause();
  }
  function tick() {
    if (ctx.signal.aborted || audio.paused) return;
    const t = audio.currentTime;
    const span = view.to - view.from;
    if (!drag && (t > view.to || t < view.from)) setView(t - span * 0.05, t + span * 0.95);
    paint();
    requestAnimationFrame(tick);
  }
  audio.addEventListener('play', () => ((playButton.textContent = 'Pause'), tick()));
  audio.addEventListener('pause', () => (playButton.textContent = 'Play'));
  audio.addEventListener('seeked', draw);
  const resize = new ResizeObserver(draw);
  resize.observe(canvas);
  ctx.signal.addEventListener('abort', () => {
    audio.pause();
    resize.disconnect();
  });
  on('changed', act(async ({ kind }) => {
    if (kind !== 'beats') return;
    const got = await api('GET', `songs/${enc(song)}/beats`);
    if (!got.beats) return;
    if (!beats) return load();
    beats = got.beats; // found again: the marks stay
    beatsDirty = false;
    refresh();
  }), ctx.signal);
  await load();
}
