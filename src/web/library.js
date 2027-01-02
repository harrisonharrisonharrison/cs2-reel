// What's on disk, for the web page: songs with their beats and waveform, matches, videos.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { beatsFile, cachedBeats, songsIn } from '../music.js';
import { isSkipped, matchPaths, readPlan } from '../record/render.js';
import { planCameras } from '../record/camera.js';
import { sizeOf } from '../cleanup.js';
import { State } from '../state.js';

export class NotFound extends Error {}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

// ---------- songs ----------
export function songPath(cfg, file) {
  const song = songsIn(cfg.music.folder).find((s) => path.basename(s) === file);
  if (!song) throw new NotFound(`No song "${file}" in ${path.resolve(cfg.music.folder)}.`);
  return song;
}

export function listSongs(cfg) {
  return songsIn(cfg.music.folder).map((song) => {
    const b = cachedBeats(song);
    return { file: path.basename(song), analysed: Boolean(b), edited: Boolean(b?.edited), tempo: b?.tempo ?? null, duration: b?.duration ?? null, drops: b?.drops?.length ?? 0 };
  });
}

const PEAKS_PER_SECOND = 100;
const peaksCache = new Map();

/** The song's loudness 100 times a second, 0 to 255, for drawing its waveform. */
export async function songPeaks(song, ffmpeg) {
  const key = `${song}|${fs.statSync(song).mtimeMs}`;
  if (!peaksCache.has(key)) {
    if (peaksCache.size > 20) peaksCache.clear();
    const job = readPeaks(song, ffmpeg);
    peaksCache.set(key, job);
    job.catch(() => peaksCache.delete(key));
  }
  return peaksCache.get(key);
}

function readPeaks(song, ffmpeg) {
  const rate = 8000;
  const step = rate / PEAKS_PER_SECOND;
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-v', 'error', '-i', song, '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const peaks = [];
    let most = 0;
    let n = 0;
    let odd = null;
    let err = '';
    child.stdout.on('data', (d) => {
      if (odd) d = Buffer.concat([odd, d]);
      odd = d.length % 2 ? d.subarray(-1) : null;
      for (let i = 0; i + 1 < d.length; i += 2) {
        most = Math.max(most, Math.abs(d.readInt16LE(i)));
        if (++n === step) {
          peaks.push(most);
          most = 0;
          n = 0;
        }
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(`Could not run ffmpeg (reel.ffmpegPath): ${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg couldn't read the song: ${err.trim().slice(-300)}`));
      const top = peaks.reduce((a, b) => Math.max(a, b), 1);
      resolve({ perSecond: PEAKS_PER_SECOND, duration: peaks.length / PEAKS_PER_SECOND, peaks: peaks.map((p) => Math.round((p / top) * 255)) });
    });
  });
}

/** Beats corrected by hand, saved over the song's beats file (finding the beats again undoes it). */
export function saveBeats(song, edit) {
  const old = cachedBeats(song);
  if (!old) throw new Error('Find the beats of this song first.');
  const times = (list, what) => {
    if (!Array.isArray(list) || list.length > 20_000 || !list.every((t) => typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= old.duration + 1)) {
      throw new Error(`The ${what} have to be times inside the song.`);
    }
    return [...new Set(list.map((t) => +t.toFixed(4)))].sort((a, b) => a - b);
  };
  const beats = times(edit.beats, 'beats');
  const drops = times(edit.drops, 'drops');
  // how hard each one hits comes from the nearest one it was before
  const near = (from, values, t, reach) => {
    let best = -1;
    (from ?? []).forEach((x, i) => {
      if (Math.abs(x - t) <= reach && (best < 0 || Math.abs(x - t) < Math.abs(from[best] - t))) best = i;
    });
    return values?.[best] ?? 0.5;
  };
  const out = {
    ...old, edited: true, beats,
    strength: beats.map((t) => near(old.beats, old.strength, t, 0.3)),
    downbeats: times(edit.downbeats, 'bars'),
    accents: times(edit.accents, 'accents'),
    lifts: times(edit.lifts, 'lifts'),
    drops, dropStrength: drops.map((t) => near(old.drops, old.dropStrength, t, 1)),
  };
  const file = beatsFile(song);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(out));
  fs.renameSync(`${file}.tmp`, file);
  return out;
}

// ---------- matches ----------
const matchesDir = (cfg) => path.join(cfg.dataDir, 'matches');

/** Every match folder's id. Ids from the page are only ever looked up in this list. */
export function matchIds(cfg) {
  const dir = matchesDir(cfg);
  return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
}

export function knownMatch(cfg, id) {
  if (!matchIds(cfg).includes(id)) throw new NotFound(`No match ${id}.`);
  return id;
}

function recordingOf(cfg, id) {
  const dir = path.join(matchesDir(cfg), id, 'recording');
  const rec = readJson(path.join(dir, 'recording.json'));
  const clips = new Map();
  for (const r of rec?.clips ?? []) {
    const has = (f) => Boolean(f) && path.basename(f) === f && fs.existsSync(path.join(dir, f));
    clips.set(r.index, { video: has(r.video) ? r.video : null, audio: has(r.audio) ? r.audio : null, agr2: has(r.agr2), startedAtTick: r.startedAtTick, fps: r.fps ?? rec.fps ?? null });
  }
  return { dir, clips };
}

export const VIDEOS = { reel: 'reel.mp4', best: 'reel-best.mp4', preview: 'reel-preview.mp4', 'best-preview': 'reel-best-preview.mp4' };

function videosOf(dir) {
  return Object.entries(VIDEOS).flatMap(([kind, f]) => {
    const file = path.join(dir, f);
    return fs.existsSync(file) ? [{ kind, file: f, modified: fs.statSync(file).mtimeMs, bytes: fs.statSync(file).size }] : [];
  });
}

export function matchSummary(cfg, state, id) {
  const dir = path.join(matchesDir(cfg), id);
  const known = state.match(id) ?? {};
  const base = {
    id, map: known.map ?? null, date: known.matchTime ?? null, shareCode: known.shareCode ?? null,
    hasDemo: fs.existsSync(path.join(dir, 'match.dem')), bytes: sizeOf(dir), videos: videosOf(dir),
    clips: 0, kills: 0, highlights: 0, important: 0, recorded: 0, skipped: 0, agr2Only: false, problem: null,
  };
  const clipsPath = path.join(dir, 'clips.json');
  if (!fs.existsSync(clipsPath)) return { ...base, status: known.status === 'failed' ? 'failed' : 'not fetched', problem: known.error ?? null };
  let plan;
  try {
    plan = readPlan(clipsPath, cfg);
  } catch (err) {
    return { ...base, status: 'failed', problem: err.message };
  }
  const { clips: recs } = recordingOf(cfg, id);
  const wanted = plan.clips.filter((c) => !isSkipped(c));
  const recorded = wanted.filter((c) => recs.get(c.index)?.video).length;
  const anyVideo = [...recs.values()].some((r) => r.video);
  const agr2 = [...recs.values()].some((r) => r.agr2);
  const reel = base.videos.some((v) => v.kind === 'reel' || v.kind === 'best');
  return {
    ...base,
    map: plan.map ?? base.map,
    date: plan.matchTime ?? base.date ?? fs.statSync(clipsPath).mtime.toISOString(),
    shareCode: plan.shareCode ?? base.shareCode,
    clips: plan.clips.length,
    kills: plan.clips.reduce((s, c) => s + c.kills.length, 0),
    highlights: wanted.filter((c) => c.highlight).length,
    important: plan.clips.flatMap((c) => c.kills).filter((k) => k.important).length,
    bestScore: plan.summary.bestScore,
    recorded, skipped: plan.clips.length - wanted.length,
    agr2Only: agr2 && !anyVideo,
    status: reel ? 'reel ready' : recorded ? (recorded < wanted.length ? 'partly recorded' : 'recorded') : agr2 ? 'recorded (AGR2)' : 'ready to record',
    problem: known.status === 'render-failed' ? known.error : null,
  };
}

export function listMatches(cfg) {
  const state = new State(cfg.dataDir);
  return matchIds(cfg).map((id) => matchSummary(cfg, state, id)).sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')) || b.id.localeCompare(a.id));
}

const camerasCache = new Map(); // planning reads the demo, which takes seconds

export function matchDetail(cfg, id) {
  const summary = matchSummary(cfg, new State(cfg.dataDir), id);
  const clipsPath = path.join(matchesDir(cfg), id, 'clips.json');
  if (!fs.existsSync(clipsPath) || summary.status === 'failed') return { ...summary, list: [] };
  const plan = readPlan(clipsPath, cfg);
  const { clips: recs } = recordingOf(cfg, id);
  return {
    ...summary,
    player: plan.player?.name ?? null,
    list: plan.clips.map((c) => {
      const rec = recs.get(c.index);
      const start = rec?.startedAtTick ?? c.startTick;
      return {
        index: c.index, round: c.round, seconds: c.durationSeconds, tags: c.tags, score: c.score, highlight: c.highlight,
        highlightReason: c.highlightReason ?? null, reasons: c.reasons, skip: isSkipped(c), camera: c.camera ?? 'auto',
        video: Boolean(rec?.video), audio: Boolean(rec?.audio), agr2: Boolean(rec?.agr2), stamp: rec?.video ? Math.round(fs.statSync(path.join(matchesDir(cfg), id, 'recording', rec.video)).mtimeMs) : null,
        kills: c.kills.map((k, position) => ({
          position, tick: k.tick, at: (k.tick - start) / (plan.tickRate ?? 64), victim: k.victim ?? null, weapon: k.weapon ?? null, important: k.important === true,
          tags: [k.headshot && 'HS', k.noscope && 'NOSCOPE', k.wallbang && 'WALLBANG', k.throughSmoke && 'SMOKE', k.whileBlind && 'BLIND'].filter(Boolean),
        })),
      };
    }),
  };
}

/** The camera moves each clip would get, and why one is left out. Needs the demo. */
export function matchCameras(cfg, id) {
  const { clipsPath } = matchPaths(id, cfg);
  const plan = readPlan(clipsPath, cfg);
  if (!cfg.camera?.enabled) return { note: 'Camera moves are turned off in Settings.', clips: {} };
  if (!fs.existsSync(plan.demo)) return { note: 'The demo is deleted, so camera moves can\'t be worked out.', clips: {} };
  const key = JSON.stringify([id, fs.statSync(clipsPath).mtimeMs, cfg.camera, cfg.highlights]);
  if (!camerasCache.has(key)) {
    if (camerasCache.size > 20) camerasCache.clear();
    const clips = {};
    let planned;
    try {
      planned = planCameras(plan, { camera: cfg.camera, highlights: cfg.highlights });
    } catch (err) {
      return { note: `Camera moves can't be worked out from this demo (${err.message}).`, clips: {} };
    }
    for (const [index, c] of planned) clips[index] = { moves: c.moves ?? [], missing: c.missing ?? [], notes: c.notes ?? [] };
    camerasCache.set(key, { note: null, clips });
  }
  return camerasCache.get(key);
}

/** A clip's file on disk, for previewing it. */
export function clipFile(cfg, id, index, what) {
  const { dir, clips } = recordingOf(cfg, id);
  const f = clips.get(Number(index))?.[what];
  if (!f) throw new NotFound(`Clip #${index} has no ${what}.`);
  const file = path.resolve(dir, f);
  if (path.dirname(file) !== path.resolve(dir)) throw new NotFound('Not a recorded clip.');
  return file;
}

// ---------- frag movies ----------
export function listVideos(cfg) {
  const dir = path.join(cfg.dataDir, 'fragmovies');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.mp4')).map((file) => {
    const st = fs.statSync(path.join(dir, file));
    return { file, bytes: st.size, modified: st.mtimeMs, preview: file.endsWith('-preview.mp4') };
  }).sort((a, b) => b.modified - a.modified);
}

export function videoPath(cfg, file) {
  if (!listVideos(cfg).some((v) => v.file === file)) throw new NotFound(`No video ${file}.`);
  return path.join(cfg.dataDir, 'fragmovies', file);
}
