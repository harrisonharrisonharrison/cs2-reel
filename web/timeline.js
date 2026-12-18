// The beat timeline: a match's reel laid over its song, as the reel step will cut it. The song's
// waveform with its beats, bars, phrase starts and drops on top; the clips below, each kill a
// marker. Drag a kill (or a whole clip, by its key kill) onto a beat to pin it there: while you
// drag, the parts of the song it can reach are lit and it snaps to the beats inside them. The
// planner (src/music.js) treats pins as fixed and plans the drops, phrase starts and cuts around
// them; the server sends back the new plan after every change.
import { api, attempt, confirmDialog, fill, h, queueJobs, secs, store, toast, on } from './app.js';

const C = {
  bg: '#0b0e12',
  lane: '#11161c',
  grid: 'rgba(255,255,255,0.05)',
  beat: 'rgba(255,255,255,0.10)',
  bar: 'rgba(255,255,255,0.22)',
  phrase: '#f5a623',
  drop: '#ff5a4e',
  lift: '#ff9f43',
  wave: '#3a4656',
  waveOn: '#7d8da3',
  text: '#c7ced8',
  muted: '#8b95a3',
  faint: '#5d6774',
  clip: '#2a3442',
  clipHi: '#4a3a1c',
  clipEdge: '#3b4757',
  clipHiEdge: '#f5a623',
  cine: '#35295a',
  kill: '#e6e9ee',
  pin: '#b48cff',
  reach: 'rgba(90,169,255,0.14)',
  reachEdge: 'rgba(90,169,255,0.55)',
  snap: '#5aa9ff',
  play: '#3ecf8e',
  slow: 'rgba(90,169,255,0.22)',
  bad: '#ff5a4e',
};
const KIND_COLOR = { drop: C.drop, lift: C.lift, phrase: C.phrase, downbeat: '#5aa9ff', accent: '#5aa9ff', beat: '#5aa9ff' };
const KIND_NAME = { drop: 'drop', lift: 'lift', phrase: 'phrase start', downbeat: 'bar', accent: 'accent', beat: 'beat' };

// lanes (CSS pixels)
const RULER = 22;
const MARKS = 18; // phrase / drop flags
const WAVE = 120;
const GAP = 16;
const REEL = 64;
const HEIGHT = RULER + MARKS + WAVE + GAP + REEL + 14;
const WAVE_Y = RULER + MARKS;
const REEL_Y = WAVE_Y + WAVE + GAP;

const fmt = (t) => {
  if (t == null || !Number.isFinite(t)) return '';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
};

export function timelineView(root, matchId) {
  let data = null; // the server's plan
  let peaks = null;
  let pps = Number(localStorage.getItem('cs2reel.pps')) || 40; // pixels per second of song
  let hover = null; // {seg, moment} | {seg} | {pin}
  let drag = null; // {seg, moment, grabDx, x, snap, moved}
  let saving = false;
  let disposed = false;
  let best = localStorage.getItem('cs2reel.tl.best') === '1';
  const audio = new Audio();
  audio.preload = 'auto';

  // ---------- page ----------
  const matchPick = h('select', { 'aria-label': 'Match' });
  const songPick = h('select', { 'aria-label': 'Song' });
  const bestBox = Object.assign(h('input', { type: 'checkbox' }), { checked: best });
  const playBtn = h('button', { class: 'btn', title: 'Play the song from the reel\'s start (space)' }, '▶ Play');
  const timeLabel = h('span', { class: 'mono dim tl-time' }, '0:00.00');
  const zoom = h('input', { type: 'range', min: 8, max: 240, value: pps, 'aria-label': 'Zoom', class: 'tl-zoom' });
  const fitBtn = h('button', { class: 'btn ghost small', title: 'Fit the reel in view' }, 'Fit');
  const buildBtn = h('button', { class: 'btn primary' }, 'Build reel');
  const clearBtn = h('button', { class: 'btn ghost' }, 'Clear pins');
  const info = h('div', { class: 'tl-info' });
  const scroller = h('div', { class: 'tl-scroll', tabindex: 0, 'aria-label': 'Timeline. Drag a kill onto a beat to pin it.' });
  const spacer = h('div', { class: 'tl-spacer' });
  const canvas = h('canvas', { class: 'tl-canvas' });
  const tip = h('div', { class: 'tl-tip', hidden: true });
  const body = h('div', { class: 'tl-body' });
  const pinsCard = h('div', { class: 'card' });
  const preview = h('div', { class: 'card' });
  spacer.append(canvas);
  scroller.append(spacer, tip);

  fill(root,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Beat timeline'), h('div', { class: 'sub' }, 'Drag a kill onto a beat to pin it there. The lit parts of the song are where it can go; the rest of the reel is planned around your pins.')),
      h('div', { class: 'actions' }, h('label', { class: 'small-check' }, 'Match'), matchPick)),
    body);

  // ---------- data ----------
  async function load({ song } = {}) {
    if (!matchId) return drawEmpty();
    const q = new URLSearchParams();
    if (song) q.set('song', song);
    if (best) q.set('best', '1');
    try {
      data = await api('GET', `/api/matches/${encodeURIComponent(matchId)}/timeline?${q}`);
    } catch (err) {
      fill(body, h('div', { class: 'empty' }, h('h2', {}, 'Can\'t show this match'), h('p', {}, err.message)));
      return;
    }
    if (disposed) return;
    if (data.song?.name && (!peaks || peaks.song !== data.song.name)) {
      peaks = await api('GET', `/api/songs/${encodeURIComponent(data.song.name)}/peaks`).then((p) => ({ ...p, song: data.song.name })).catch(() => null);
      audio.src = `/media/songs/${encodeURIComponent(data.song.name)}`;
    }
    layout();
  }

  async function save(pins, song = data.song?.name) {
    saving = true;
    draw();
    const q = best ? '?best=1' : '';
    const r = await attempt(() => api('PUT', `/api/matches/${encodeURIComponent(matchId)}/timeline${q}`, { song, pins: pins.map(({ clip, tick, beat }) => ({ clip, tick, beat })) }));
    saving = false;
    if (r) {
      data = r;
      if (data.song?.name && peaks?.song !== data.song.name) return load();
      const lost = r.pins.filter((p) => !p.kept);
      if (lost.length) toast(`${lost.length} pin(s) can't be reached together with the others`, 'error');
    }
    layout();
  }

  function matchOptions() {
    const ms = store.matches.filter((m) => m.recording?.recorded);
    fill(matchPick,
      h('option', { value: '' }, ms.length ? 'Choose a recorded match…' : 'No recorded matches yet'),
      ms.map((m) => h('option', { value: m.id }, `${(m.map ?? '?').replace(/^de_/, '')} · ${m.id}${m.timeline ? ' · pinned' : ''}`)));
    matchPick.value = matchId ?? '';
  }
  matchPick.addEventListener('change', () => (location.hash = matchPick.value ? `#/timeline/${matchPick.value}` : '#/timeline'));

  function drawEmpty() {
    fill(body, h('div', { class: 'card' }, h('div', { class: 'empty' }, h('h2', {}, 'Pick a match'), h('p', {}, 'Choose a match with recorded clips above to lay its reel over a song.'))));
  }

  // ---------- page layout around the canvas ----------
  function layout() {
    if (!data) return;
    fill(songPick,
      h('option', { value: '' }, 'Choose a song…'),
      data.songs.map((s) => h('option', { value: s.name }, `${s.name}${s.beats ? ` · ${Math.round(s.tempo)} BPM` : ' · beats not found yet'}`)));
    songPick.value = data.song?.name ?? '';

    if (data.needs === 'recording' || data.needs === 'clips') {
      fill(body, h('div', { class: 'card' }, h('div', { class: 'empty' }, h('h2', {}, data.needs === 'recording' ? 'Nothing recorded yet' : 'No clips to show'),
        h('p', {}, data.needs === 'recording' ? 'Record this match first: the timeline lays out the recorded clips.' : best ? 'None of the recorded clips is a highlight. Untick "highlights only".' : 'Every recorded clip is skipped or missing.'))));
      return;
    }
    const controls = h('div', { class: 'toolbar tl-controls' },
      h('label', { class: 'small-check' }, 'Song'), songPick,
      h('label', { class: 'small-check', title: 'Lay out only the highlight clips (reel-best.mp4)' }, bestBox, 'highlights only'),
      h('span', { class: 'spacer' }),
      data.song?.duration ? [playBtn, timeLabel, h('span', { class: 'dim', style: { marginLeft: '8px' } }, 'zoom'), zoom, fitBtn] : null,
      h('span', { class: 'spacer' }),
      clearBtn, buildBtn);
    clearBtn.disabled = !data.pins?.length;
    buildBtn.disabled = !data.song?.duration;

    if (data.needs === 'song' || data.needs === 'beats') {
      const songs = data.songs.length;
      fill(body, h('div', { class: 'card' }, controls,
        h('div', { class: 'empty' },
          data.needs === 'song'
            ? [h('h2', {}, 'Choose a song'), h('p', {}, songs ? 'Pick a song above to lay this reel over it.' : 'Put an mp3 in the music folder first.')]
            : [h('h2', {}, `No beats for ${data.song.name} yet`), h('p', {}, 'Finding them takes Python with librosa, and up to a minute.'),
              h('button', { class: 'btn primary', onclick: () => queueJobs({ type: 'beats', song: data.song.name }) }, 'Find the beats')])));
      return;
    }

    const s = data.summary;
    const keptPins = data.pins.filter((p) => p.kept).length;
    fill(info,
      chip(`${data.song.tempo.toFixed(0)} BPM`),
      chip(`song from ${fmt(data.offset)}`, 'Where the song starts under the reel (the title card included)'),
      chip(`${s.synced} of ${s.kills} clips on the beat`),
      data.song.drops.length ? chip(`${s.drops} of ${data.song.drops.length} drops on a kill`, '', s.drops ? 'drop' : '') : null,
      s.cuts ? chip(`${s.cutsOnBeat} of ${s.cuts} cuts on the beat`) : null,
      chip(`${keptPins} pin${keptPins === 1 ? '' : 's'}${data.pins.length > keptPins ? ` · ${data.pins.length - keptPins} out of reach` : ''}`, '', data.pins.length > keptPins ? 'bad' : keptPins ? 'pin' : ''),
      saving ? chip('saving…') : null,
      h('span', { class: 'spacer' }),
      h('span', { class: 'faint tl-legend' }, legend()));

    fill(body,
      h('div', { class: 'card tl-card' }, controls, info, scroller,
        h('div', { class: 'tl-help faint' }, 'Drag a kill (or a clip) onto a beat to pin it · double-click or right-click a pin to remove it · click the song to play from there · ctrl+scroll to zoom · space plays')),
      h('div', { class: 'grid-2 tl-under' }, pinsCard, preview));
    drawPins();
    drawPreview();
    resize();
    if (!placed) {
      placed = true;
      const visible = scroller.clientWidth / pps;
      if (data.offset < scroller.scrollLeft / pps || data.offset > scroller.scrollLeft / pps + visible * 0.8) scroller.scrollLeft = Math.max(0, (data.offset - 1) * pps);
    }
  }
  let placed = false;

  function chip(text, title = '', cls = '') {
    return h('span', { class: `tl-chip ${cls}`, title }, text);
  }
  function legend() {
    const dot = (color, text) => h('span', { class: 'tl-key' }, h('i', { style: { background: color } }), text);
    return [dot(C.drop, 'drop'), dot(C.phrase, 'phrase'), dot(C.snap, 'beat'), dot(C.pin, 'pin')];
  }

  function pinLabel(seg, pin) {
    const kill = seg?.kills.find((k) => k.tick === pin.tick);
    return kill ? `kill ${kill.n}${seg.kills.length > 1 ? ` of ${seg.kills.length}` : ''} (${kill.weapon} → ${kill.victim})` : `moment at ${(pin.at ?? 0).toFixed(2)}s`;
  }

  function drawPins() {
    const rows = data.pins.map((p) => {
      const seg = data.segments.find((x) => x.index === p.clip);
      const kind = seg?.synced?.pinned ? seg.synced.kind : null;
      return h('li', { class: `tl-pin ${p.kept ? '' : 'bad'}` },
        h('span', { class: 'tl-pin-dot', style: { background: p.kept ? C.pin : C.bad } }),
        h('div', { class: 'name' },
          h('div', {}, h('strong', {}, `Clip #${p.clip}`), ' ', h('span', { class: 'dim' }, seg ? pinLabel(seg, { ...p, at: seg.pin?.at }) : 'not in this reel')),
          h('div', { class: p.kept ? 'faint' : 'tl-bad' }, p.kept ? `on the ${KIND_NAME[kind] ?? 'beat'} at ${fmt(p.beat)}` : `at ${fmt(p.beat)}: can't be reached with the other pins, left out`)),
        h('button', { class: 'btn ghost small', title: 'Jump there', onclick: () => scrollTo(p.beat) }, 'Show'),
        h('button', { class: 'btn ghost small', 'aria-label': `Remove the pin on clip ${p.clip}`, onclick: () => save(data.pins.filter((x) => x !== p)) }, '✕'));
    });
    fill(pinsCard,
      h('div', { class: 'toolbar' }, h('h2', {}, 'Pins'), h('span', { class: 'spacer' }), h('span', { class: 'dim' }, data.song.name)),
      rows.length ? h('ul', { class: 'tl-pins' }, rows) : h('div', { class: 'empty', style: { padding: '24px' } }, 'No pins yet. Every kill that lands is chosen by the planner; drag one onto a beat to fix it there.'));
  }

  let previewSeg = null;
  function drawPreview() {
    const seg = previewSeg != null ? data.segments.find((x) => x === previewSeg || (x.index != null && x.index === previewSeg.index && x.kind === previewSeg.kind)) : null;
    if (!seg) {
      fill(preview, h('div', { class: 'toolbar' }, h('h2', {}, 'Clip')), h('div', { class: 'empty', style: { padding: '24px' } }, 'Click a clip on the timeline to watch it here, trimmed as the reel will be.'));
      return;
    }
    const src = `/media/matches/${encodeURIComponent(matchId)}/${seg.video}`;
    const video = h('video', { controls: true, preload: 'metadata', src: `${src}#t=${seg.trimStart.toFixed(2)},${(seg.duration - seg.trimEnd).toFixed(2)}` });
    fill(preview,
      h('div', { class: 'toolbar' }, h('h2', {}, seg.kind === 'clip' ? `Clip #${seg.index}` : `Cinematic ${seg.name}`), h('span', { class: 'spacer' }),
        h('span', { class: 'dim' }, `${seg.trimStart > 0.01 ? `${seg.trimStart.toFixed(2)}s off the start` : 'start kept'} · ${seg.trimEnd > 0.01 ? `${seg.trimEnd.toFixed(2)}s off the end` : 'end kept'}`)),
      h('div', { class: 'player', style: { border: 0, borderRadius: 0 } }, video),
      seg.kind === 'clip' && h('div', { class: 'tl-clipinfo' }, h('span', {}, seg.label), seg.synced ? h('span', { class: 'dim' }, ` · ${seg.synced.pinned ? 'pinned on' : 'kill on'} the ${KIND_NAME[seg.synced.kind]} at ${fmt(seg.synced.song)}`) : h('span', { class: 'dim' }, ' · no kill on a beat')));
  }

  // ---------- geometry ----------
  const view = () => ({ start: scroller.scrollLeft / pps, width: scroller.clientWidth });
  const xOf = (t) => (t - view().start) * pps;
  const tOf = (x) => view().start + x / pps;
  const songX = (reelT) => xOf(reelT + data.offset);

  function resize() {
    if (!data?.song) return;
    const total = (data.song.duration + 2) * pps;
    spacer.style.width = `${Math.max(total, scroller.clientWidth)}px`;
    spacer.style.height = `${HEIGHT}px`;
    const dpr = devicePixelRatio || 1;
    const w = scroller.clientWidth;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(HEIGHT * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${HEIGHT}px`;
    draw();
  }

  function scrollTo(t, { center = true } = {}) {
    const x = t * pps - (center ? scroller.clientWidth / 2 : 40);
    scroller.scrollTo({ left: Math.max(0, x), behavior: 'smooth' });
  }

  // ---------- drawing ----------
  function draw() {
    if (!data?.song || !canvas.isConnected) return;
    const ctx = canvas.getContext('2d');
    const dpr = devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = scroller.clientWidth;
    const { start } = view();
    const end = start + W / pps;
    const song = data.song;
    ctx.clearRect(0, 0, W, HEIGHT);
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, HEIGHT);
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';

    // ruler
    const step = [1, 2, 5, 10, 15, 30, 60].find((s) => s * pps >= 60) ?? 60;
    ctx.fillStyle = C.muted;
    ctx.strokeStyle = C.grid;
    for (let t = Math.floor(start / step) * step; t <= end; t += step) {
      const x = xOf(t);
      ctx.fillRect(x, RULER - 6, 1, 6);
      ctx.fillText(secs(t), x + 3, RULER / 2);
    }

    // the reel's span, lit in the waveform
    const reelFrom = data.offset;
    const reelTo = data.offset + data.reelLength;
    ctx.fillStyle = C.lane;
    ctx.fillRect(0, WAVE_Y, W, WAVE);

    // reach of whatever is hovered or dragged
    const active = drag ?? (hover?.moment ? hover : null);
    const ranges = active ? reachRanges(active.seg, active.moment) : [];
    for (const [a, b] of ranges) {
      if (b < start || a > end) continue;
      ctx.fillStyle = C.reach;
      ctx.fillRect(xOf(a), WAVE_Y, (b - a) * pps, WAVE);
      ctx.fillStyle = C.reachEdge;
      ctx.fillRect(xOf(a), WAVE_Y, 1, WAVE);
      ctx.fillRect(xOf(b), WAVE_Y, 1, WAVE);
    }

    // waveform
    if (peaks?.peaks) {
      const mid = WAVE_Y + WAVE / 2;
      const per = peaks.rate / pps; // peaks per pixel
      for (let x = 0; x < W; x++) {
        const t = start + x / pps;
        if (t > song.duration) break;
        const i0 = Math.floor(t * peaks.rate);
        let v = 0;
        for (let i = i0; i < i0 + Math.max(1, per); i++) v = Math.max(v, peaks.peaks[i] ?? 0);
        const hgt = (v / 255) * (WAVE / 2 - 6);
        ctx.fillStyle = t >= reelFrom && t <= reelTo ? C.waveOn : C.wave;
        ctx.fillRect(x, mid - hgt, 1, Math.max(1, hgt * 2));
      }
    }

    // beats, bars, phrases, drops
    const visible = (t) => t >= start - 1 && t <= end + 1;
    const showBeats = pps * (60 / song.tempo) >= 5;
    const inReach = (t) => ranges.some(([a, b]) => t >= a - 1e-6 && t <= b + 1e-6);
    if (showBeats) {
      for (const t of song.beats) {
        if (!visible(t)) continue;
        const lit = ranges.length && inReach(t);
        ctx.fillStyle = lit ? 'rgba(90,169,255,0.75)' : C.beat;
        ctx.fillRect(Math.round(xOf(t)), WAVE_Y, 1, WAVE);
      }
    }
    for (const t of song.downbeats) {
      if (!visible(t)) continue;
      ctx.fillStyle = C.bar;
      ctx.fillRect(Math.round(xOf(t)), WAVE_Y, 1, WAVE);
    }
    const flag = (t, color, label, row = 0) => {
      const x = Math.round(xOf(t));
      ctx.fillStyle = color;
      ctx.fillRect(x, RULER + row, 2, MARKS + WAVE - row);
      if (label && pps >= 12) {
        ctx.font = '600 10px system-ui, sans-serif';
        const w = ctx.measureText(label).width + 8;
        ctx.fillRect(x, RULER + 2 + row, w, 13);
        ctx.fillStyle = '#111';
        ctx.fillText(label, x + 4, RULER + 9 + row);
        ctx.font = '11px system-ui, sans-serif';
      }
    };
    const under = (t) => song.drops.concat(song.lifts).some((d) => Math.abs(d - t) < 0.05); // a drop starts a phrase too: its flag wins
    for (const [n, t] of song.phrases.entries()) if (visible(t) && !under(t)) flag(t, 'rgba(245,166,35,0.55)', pps >= 25 ? `P${n + 1}` : '');
    for (const t of song.lifts) if (visible(t)) flag(t, C.lift, 'lift');
    for (const t of song.drops) if (visible(t)) flag(t, C.drop, 'DROP');

    // reel lane
    ctx.fillStyle = C.lane;
    ctx.fillRect(0, REEL_Y, W, REEL);
    if (data.startAt > 0) block(data.offset, data.offset + data.startAt, '#1c222b', '#2a323d', 'title');
    for (const seg of data.segments) drawSegment(ctx, seg, start, end);

    // synced kills: a line from the kill up through the song to its beat
    for (const seg of data.segments) {
      if (!seg.synced || drag?.seg === seg) continue;
      const x = songX(seg.synced.kill);
      if (x < -20 || x > W + 20) continue;
      const color = seg.synced.pinned ? C.pin : KIND_COLOR[seg.synced.kind] ?? C.snap;
      ctx.strokeStyle = color;
      ctx.lineWidth = seg.synced.pinned ? 2 : 1.5;
      ctx.setLineDash(seg.synced.pinned ? [] : [3, 3]);
      ctx.beginPath();
      ctx.moveTo(x + 0.5, WAVE_Y);
      ctx.lineTo(x + 0.5, REEL_Y + 10);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
      if (seg.synced.pinned) pinGlyph(ctx, x, WAVE_Y + 8, C.pin);
    }
    // pins that couldn't be kept: a red mark on their beat
    for (const p of data.pins.filter((x) => !x.kept)) {
      const x = xOf(p.beat);
      ctx.strokeStyle = C.bad;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(x + 0.5, WAVE_Y);
      ctx.lineTo(x + 0.5, WAVE_Y + WAVE);
      ctx.stroke();
      ctx.setLineDash([]);
      pinGlyph(ctx, x, WAVE_Y + 8, C.bad);
    }

    // dragging: where it would land
    if (drag) {
      const seg = drag.seg;
      const at = drag.snap ?? tOf(drag.x);
      const delta = at - (data.offset + killReel(seg, drag.moment));
      ctx.globalAlpha = 0.55;
      drawSegment(ctx, seg, start, end, delta, true);
      ctx.globalAlpha = 1;
      const x = xOf(at);
      ctx.strokeStyle = drag.snap != null ? C.pin : C.bad;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, WAVE_Y);
      ctx.lineTo(x, REEL_Y + REEL);
      ctx.stroke();
      ctx.lineWidth = 1;
      pinGlyph(ctx, x, WAVE_Y + 8, drag.snap != null ? C.pin : C.bad);
    }

    // playhead
    if (!audio.paused || audio.currentTime > 0) {
      const x = xOf(audio.currentTime);
      ctx.fillStyle = C.play;
      ctx.fillRect(x, RULER, 2, HEIGHT - RULER);
    }
    timeLabel.textContent = fmt(audio.currentTime);

    function block(a, b, fillColor, edge, label) {
      const x = xOf(a);
      const w = (b - a) * pps;
      if (x + w < 0 || x > W) return;
      ctx.fillStyle = fillColor;
      roundRect(ctx, x + 1, REEL_Y + 8, Math.max(1, w - 2), REEL - 16, 4);
      ctx.fill();
      ctx.strokeStyle = edge;
      ctx.stroke();
      if (w > 30) {
        ctx.fillStyle = C.muted;
        ctx.fillText(label, x + 6, REEL_Y + REEL / 2);
      }
    }
  }

  function drawSegment(ctx, seg, start, end, delta = 0, ghost = false) {
    const a = data.offset + seg.start + delta;
    const b = a + seg.length;
    if (b < start - 5 || a > end + 5) return;
    const x = xOf(a);
    const w = seg.length * pps;
    const y = REEL_Y + 8;
    const hgt = REEL - 16;
    const isHover = (hover?.seg === seg && !drag) || (previewSeg && previewSeg.kind === seg.kind && previewSeg.index === seg.index && previewSeg.name === seg.name);
    // what the sync trimmed off, as a faint ghost on either side
    if (!ghost && seg.kind === 'clip') {
      ctx.fillStyle = 'rgba(255,255,255,0.035)';
      if (seg.trimStart > 0.01) ctx.fillRect(x - seg.trimStart * pps, y + 6, seg.trimStart * pps, hgt - 12);
      if (seg.trimEnd > 0.01) ctx.fillRect(x + w, y + 6, seg.trimEnd * pps, hgt - 12);
    }
    const cine = seg.kind === 'cinematic';
    ctx.fillStyle = cine ? C.cine : seg.highlight ? C.clipHi : C.clip;
    roundRect(ctx, x + 1, y, Math.max(2, w - 2), hgt, 5);
    ctx.fill();
    ctx.strokeStyle = isHover || ghost ? '#fff' : seg.highlight ? 'rgba(245,166,35,0.6)' : C.clipEdge;
    ctx.stroke();
    // slow motion
    for (const [s0, s1] of seg.slow ?? []) {
      ctx.fillStyle = C.slow;
      ctx.fillRect(xOf(data.offset + s0 + delta), y + hgt - 6, (s1 - s0) * pps, 4);
    }
    // label
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 4, y, Math.max(0, w - 8), hgt);
    ctx.clip();
    ctx.fillStyle = C.text;
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.fillText(cine ? `🎬 ${seg.name}` : `#${seg.index}${seg.highlight ? ' ★' : ''}`, x + 7, y + 11);
    ctx.font = '11px system-ui, sans-serif';
    if (!cine) {
      ctx.fillStyle = C.muted;
      ctx.fillText(seg.tags.join(' ') || `round ${seg.round}`, x + 7, y + 25);
    }
    ctx.restore();
    // kills
    for (const k of seg.kills ?? []) {
      if (k.reel == null) continue;
      const kx = xOf(data.offset + k.reel + delta);
      const pinned = seg.pin?.kept && seg.pin.tick === k.tick;
      const synced = seg.synced && Math.abs(seg.synced.at - k.at) < 1e-3;
      const hot = hover?.seg === seg && hover.moment === k.at;
      ctx.fillStyle = pinned ? C.pin : synced ? KIND_COLOR[seg.synced.kind] ?? C.snap : C.kill;
      ctx.fillRect(kx - 1, y + 2, 2, hgt - 4);
      ctx.beginPath();
      ctx.arc(kx, y + hgt - 9, hot ? 5.5 : 4, 0, Math.PI * 2);
      ctx.fill();
      if (k.headshot) {
        ctx.strokeStyle = C.bg;
        ctx.beginPath();
        ctx.arc(kx, y + hgt - 9, 1.6, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    // a pinned moment that isn't a kill
    if (seg.pin?.kept && !(seg.kills ?? []).some((k) => k.tick === seg.pin.tick) && seg.synced) {
      const px = xOf(data.offset + seg.synced.kill + delta);
      ctx.fillStyle = C.pin;
      ctx.fillRect(px - 1, y + 2, 2, hgt - 4);
    }
  }

  function pinGlyph(ctx, x, y, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(x, y, 1.8, 0, Math.PI * 2);
    ctx.fill();
  }

  function roundRect(ctx, x, y, w, hh, r) {
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, w, hh, r) : ctx.rect(x, y, w, hh);
  }

  // ---------- moments, reach and snapping ----------
  const killReel = (seg, at) => {
    const k = seg.kills.find((x) => Math.abs(x.at - at) < 1e-3);
    if (k?.reel != null) return k.reel;
    if (seg.synced && Math.abs(seg.synced.at - at) < 1e-3) return seg.synced.kill;
    return seg.start;
  };
  const reachRanges = (seg, at) => seg.reach?.find((r) => Math.abs(r.at - at) < 1e-3)?.ranges ?? [];

  /** The moment a whole clip is dragged by: its pinned or synced kill, else its key kill, else its first. */
  function handleMoment(seg) {
    if (seg.pin?.kept) return seg.pin.at;
    if (seg.synced) return seg.synced.at;
    if (seg.keyKill != null) return seg.keyKill;
    return seg.kills[0]?.at ?? null;
  }

  /** The beat nearest song time t that's in reach (beats only: pins go on beats). */
  function snapBeat(seg, at, t) {
    const ranges = reachRanges(seg, at);
    let best = null;
    for (const b of data.song.beats) {
      if (!ranges.some(([a, z]) => b >= a - 1e-4 && b <= z + 1e-4)) continue;
      if (best == null || Math.abs(b - t) < Math.abs(best - t)) best = b;
    }
    return best;
  }

  function hit(x, y) {
    if (!data?.segments) return null;
    if (y >= WAVE_Y && y < WAVE_Y + 20) {
      // a pin glyph on top of the waveform
      for (const seg of data.segments) {
        if (seg.synced?.pinned && Math.abs(songX(seg.synced.kill) - x) <= 7) return { seg, moment: seg.synced.at, pin: true };
      }
      for (const p of data.pins.filter((q) => !q.kept)) if (Math.abs(xOf(p.beat) - x) <= 7) return { lostPin: p };
    }
    if (y < REEL_Y || y > REEL_Y + REEL) return null;
    let near = null;
    for (const seg of data.segments) {
      for (const k of seg.kills ?? []) {
        if (k.reel == null) continue;
        const d = Math.abs(songX(k.reel) - x);
        if (d <= 6 && (!near || d < near.d)) near = { seg, moment: k.at, d, pin: seg.pin?.kept && seg.pin.tick === k.tick };
      }
    }
    if (near) return near;
    for (const seg of data.segments) {
      const a = songX(seg.start);
      if (x >= a && x <= a + seg.length * pps) return { seg };
    }
    return null;
  }

  // ---------- pointer ----------
  canvas.addEventListener('pointerdown', (e) => {
    if (!data?.segments || e.button !== 0) return;
    const r = hit(e.offsetX, e.offsetY);
    if (r?.seg?.kind === 'clip') {
      const moment = r.moment ?? handleMoment(r.seg);
      if (moment == null) return;
      drag = { seg: r.seg, moment, x: e.offsetX, x0: e.offsetX, moved: false, snap: null, grab: e.offsetX - songX(killReel(r.seg, moment)) };
      canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
    } else if (e.offsetY < REEL_Y) {
      audio.currentTime = Math.max(0, Math.min(data.song.duration, tOf(e.offsetX)));
      draw();
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      drag.x = e.offsetX - drag.grab;
      drag.moved ||= Math.abs(e.offsetX - drag.x0) > 3;
      drag.snap = drag.moved ? snapBeat(drag.seg, drag.moment, tOf(drag.x)) : null;
      // scroll at the edges
      if (e.offsetX > scroller.clientWidth - 30) scroller.scrollLeft += 12;
      if (e.offsetX < 30) scroller.scrollLeft -= 12;
      showTip(e, dragTip());
      draw();
      return;
    }
    const r = hit(e.offsetX, e.offsetY);
    const same = r?.seg === hover?.seg && r?.moment === hover?.moment && r?.lostPin === hover?.lostPin;
    hover = r;
    canvas.style.cursor = r?.seg?.kind === 'clip' ? 'grab' : e.offsetY < REEL_Y ? 'pointer' : 'default';
    if (r) showTip(e, hoverTip(r));
    else tip.hidden = true;
    if (!same) draw();
  });
  canvas.addEventListener('pointerleave', () => {
    if (drag) return;
    hover = null;
    tip.hidden = true;
    draw();
  });
  canvas.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    tip.hidden = true;
    if (!d.moved) {
      previewSeg = d.seg;
      drawPreview();
      draw();
      return;
    }
    if (d.snap == null) {
      toast('Out of reach: drop it on a lit beat', 'error');
      draw();
      return;
    }
    const tick = d.seg.reach.find((r) => Math.abs(r.at - d.moment) < 1e-3)?.tick;
    const pins = data.pins.filter((p) => p.clip !== d.seg.index).concat([{ clip: d.seg.index, tick, beat: d.snap }]);
    save(pins);
  });
  canvas.addEventListener('dblclick', (e) => removePinAt(e));
  canvas.addEventListener('contextmenu', (e) => {
    if (removePinAt(e)) e.preventDefault();
  });
  function removePinAt(e) {
    const r = hit(e.offsetX, e.offsetY);
    const pin = r?.lostPin ?? (r?.pin ? data.pins.find((p) => p.clip === r.seg.index) : null);
    if (!pin) return false;
    save(data.pins.filter((p) => p !== pin));
    toast(`Unpinned clip #${pin.clip}`);
    return true;
  }

  function showTip(e, content) {
    if (!content) {
      tip.hidden = true;
      return;
    }
    fill(tip, content);
    tip.hidden = false;
    const box = scroller.getBoundingClientRect();
    const x = Math.min(e.clientX - box.left + 14, scroller.clientWidth - tip.offsetWidth - 8);
    tip.style.left = `${scroller.scrollLeft + Math.max(4, x)}px`;
    tip.style.top = `${Math.min(e.clientY - box.top + 14, HEIGHT - tip.offsetHeight - 4)}px`;
  }
  function rangesText(ranges) {
    if (!ranges.length) return 'nowhere: the pins around it hold it in place';
    return ranges.map(([a, b]) => `${fmt(a)}–${fmt(b)}`).join(', ');
  }
  function hoverTip(r) {
    if (r.lostPin) return [h('strong', {}, `Pin on clip #${r.lostPin.clip}`), h('div', { class: 'tl-bad' }, `${fmt(r.lostPin.beat)}: out of reach with the other pins`), h('div', { class: 'faint' }, 'double-click to remove')];
    const seg = r.seg;
    if (seg.kind === 'cinematic') return [h('strong', {}, seg.name), h('div', { class: 'dim' }, `${seg.side} clip #${seg.clip}${seg.trimEnd > 0.01 ? ` · ${seg.trimEnd.toFixed(2)}s cut from its middle` : ''}`)];
    const kill = r.moment != null ? seg.kills.find((k) => Math.abs(k.at - r.moment) < 1e-3) : null;
    const lines = [h('strong', {}, `Clip #${seg.index} · ${seg.label}`)];
    if (kill) {
      lines.push(h('div', {}, `Kill ${kill.n}: ${kill.weapon}${kill.headshot ? ' (HS)' : ''} → ${kill.victim}`));
      lines.push(h('div', { class: 'dim' }, `at ${fmt(data.offset + kill.reel)} in the song`));
      if (seg.synced && Math.abs(seg.synced.at - kill.at) < 1e-3) lines.push(h('div', { style: { color: seg.synced.pinned ? C.pin : KIND_COLOR[seg.synced.kind] } }, `${seg.synced.pinned ? 'pinned on' : 'on'} the ${KIND_NAME[seg.synced.kind]}`));
      lines.push(h('div', { class: 'faint' }, `can reach ${rangesText(reachRanges(seg, kill.at))}`));
      lines.push(h('div', { class: 'faint' }, r.pin ? 'drag to move the pin · double-click to remove' : 'drag onto a beat to pin it'));
    } else {
      lines.push(h('div', { class: 'dim' }, `${seg.length.toFixed(2)}s in the reel · score ${seg.score}`));
      lines.push(h('div', { class: 'faint' }, 'drag to pin its key kill onto a beat · click to watch'));
    }
    return lines;
  }
  function dragTip() {
    const seg = drag.seg;
    const kill = seg.kills.find((k) => Math.abs(k.at - drag.moment) < 1e-3);
    if (!drag.moved) return null;
    return [
      h('strong', {}, `Clip #${seg.index}${kill ? ` · kill ${kill.n}` : ''}`),
      drag.snap != null
        ? h('div', { style: { color: C.pin } }, `→ ${fmt(drag.snap)}${beatKind(drag.snap) ? ` (${beatKind(drag.snap)})` : ''}`)
        : h('div', { class: 'tl-bad' }, 'out of reach'),
      h('div', { class: 'faint' }, `reach: ${rangesText(reachRanges(seg, drag.moment))}`),
    ];
  }
  function beatKind(t) {
    const near = (list) => list.some((x) => Math.abs(x - t) < 1e-3);
    if (near(data.song.drops)) return 'drop';
    if (near(data.song.lifts)) return 'lift';
    if (near(data.song.phrases)) return 'phrase start';
    if (near(data.song.downbeats)) return 'bar';
    return '';
  }

  // ---------- controls ----------
  songPick.addEventListener('change', async () => {
    const name = songPick.value || null;
    if (data.pins?.length && name !== data.song?.name) {
      const ok = await confirmDialog({ title: 'Change the song?', body: [h('p', {}, `The ${data.pins.length} pin(s) are on ${data.song.name}'s beats, so they'll be cleared.`)], ok: 'Change song' });
      if (!ok) {
        songPick.value = data.song?.name ?? '';
        return;
      }
    }
    audio.pause();
    await save([], name);
  });
  bestBox.addEventListener('change', () => {
    best = bestBox.checked;
    localStorage.setItem('cs2reel.tl.best', best ? '1' : '0');
    load();
  });
  zoom.addEventListener('input', () => setZoom(Number(zoom.value)));
  fitBtn.addEventListener('click', fit);
  /** The whole reel (and a little either side) in view. */
  function fit() {
    if (!data?.song) return;
    pps = Math.max(8, Math.min(240, (scroller.clientWidth - 40) / (data.reelLength + 2)));
    zoom.value = pps;
    localStorage.setItem('cs2reel.pps', String(pps));
    resize();
    scroller.scrollLeft = Math.max(0, (data.offset - 1) * pps);
    draw();
  }
  function setZoom(v, anchorX = scroller.clientWidth / 2) {
    const t = tOf(anchorX);
    pps = Math.max(8, Math.min(240, v));
    zoom.value = pps;
    localStorage.setItem('cs2reel.pps', String(pps));
    resize();
    scroller.scrollLeft = Math.max(0, t * pps - anchorX);
    draw();
  }
  scroller.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    setZoom(pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.offsetX);
  }, { passive: false });
  scroller.addEventListener('scroll', () => requestAnimationFrame(draw));
  playBtn.addEventListener('click', togglePlay);
  function togglePlay() {
    if (!data?.song) return;
    if (audio.paused) {
      if (audio.currentTime < 0.01 || audio.ended) audio.currentTime = data.offset;
      audio.play().catch((err) => toast(err.message, 'error'));
    } else audio.pause();
  }
  audio.addEventListener('play', () => {
    playBtn.textContent = '❚❚ Pause';
    tick();
  });
  audio.addEventListener('pause', () => {
    playBtn.textContent = '▶ Play';
    draw();
  });
  function tick() {
    if (audio.paused || disposed) return;
    draw();
    // keep the playhead in view
    const x = xOf(audio.currentTime);
    if (x > scroller.clientWidth - 60) scroller.scrollLeft += x - 120;
    requestAnimationFrame(tick);
  }
  const onKey = (e) => {
    if (e.target.closest?.('input, select, textarea, dialog')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    }
  };
  document.addEventListener('keydown', onKey);
  buildBtn.addEventListener('click', () => queueJobs({ type: 'reel', matchIds: [matchId], music: data.song.name, best }));
  clearBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({ title: 'Clear every pin?', body: [h('p', {}, `The ${data.pins.length} pin(s) on this reel go; the planner picks the beats again.`)], ok: 'Clear pins' });
    if (ok) save([]);
  });
  const ro = new ResizeObserver(() => resize());
  ro.observe(scroller);

  // ---------- start ----------
  matchOptions();
  if (matchId) {
    fill(body, h('div', { class: 'card' }, h('div', { class: 'empty' }, 'Laying out the reel…')));
    load();
  } else drawEmpty();
  const off = on((what) => {
    if (what === 'matches') {
      matchOptions();
      // beats found, or the recording changed: show the new plan (unless a drag is going on)
      if (matchId && !drag && !saving) load();
    }
  });
  return () => {
    disposed = true;
    audio.pause();
    audio.removeAttribute('src');
    document.removeEventListener('keydown', onKey);
    ro.disconnect();
    off();
  };
}
