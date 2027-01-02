// Beat presets: the beats of a song marked by hand for kills to land on (data/presets), and saved
// frag movies: which preset, which clips, and the kills swapped by hand (data/movies).
import path from 'node:path';
import { Store } from './store.js';

const time = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export const presetStore = (cfg) => new Store(path.join(cfg.dataDir, 'presets'), 'beat preset');
export const movieStore = (cfg) => new Store(path.join(cfg.dataDir, 'movies'), 'saved frag movie');

/** A mark's id: its time in milliseconds. Times, not beat numbers, so finding the beats again keeps it. */
export const markId = (t) => String(Math.round(t * 1000));

/** {name, song (file name in music.folder), start, end (song seconds or null), marks: [{time, important}]} */
export function cleanPreset(p) {
  if (!p || typeof p.song !== 'string' || !p.song || /[\\/]/.test(p.song)) throw new Error('A preset needs a song.');
  const edge = (v, what) => {
    if (v == null) return null;
    if (!time(v)) throw new Error(`The preset's ${what} has to be a time in seconds.`);
    return +v.toFixed(3);
  };
  const start = edge(p.start, 'start');
  const end = edge(p.end, 'end');
  if (end != null && end <= (start ?? 0)) throw new Error('The song has to end after it starts.');
  if (!Array.isArray(p.marks) || p.marks.length > 5000) throw new Error('A preset needs a list of marks.');
  const marks = new Map();
  for (const m of p.marks) {
    if (!time(m?.time)) throw new Error('Every mark needs a time in seconds.');
    const id = markId(m.time);
    marks.set(id, { time: +m.time.toFixed(3), important: m.important === true || marks.get(id)?.important === true });
  }
  return { version: 1, name: p.name, song: p.song, start, end, marks: [...marks.values()].sort((a, b) => a.time - b.time) };
}

const ORDERS = ['build', 'date', 'score'];

export function cleanMovie(m) {
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const out = {
    version: 1,
    name: m.name,
    preset: m.preset ? String(m.preset) : '',
    music: m.music ? String(m.music) : '',
    title: m.title ? String(m.title).slice(0, 200) : '',
    matchIds: Array.isArray(m.matchIds) ? m.matchIds.map(String) : [],
    order: m.order || 'build',
    top: num(m.top),
    minScore: num(m.minScore),
    since: m.since ? String(m.since) : '',
    fillGaps: m.fillGaps === true,
    swaps: {}, // mark id → "matchId:tick" of the kill that goes there
  };
  if (!ORDERS.includes(out.order)) throw new Error('order is build, date or score.');
  if (out.top !== null && !(Number.isInteger(out.top) && out.top > 0)) throw new Error('Number of clips has to be a whole number above 0.');
  if (out.minScore !== null && !Number.isFinite(out.minScore)) throw new Error('Minimum score has to be a number.');
  for (const [id, kill] of Object.entries(m.swaps ?? {})) if (/^\d+$/.test(id) && typeof kill === 'string') out.swaps[id] = kill;
  return out;
}
