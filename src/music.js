// Music under the reel, with a kill landing on a beat every now and then.
//
// tools/beats.py (librosa) finds the song's beats, bars (downbeats), accents and drops once;
// the result is cached next to the song as <song>.beats.json. While the reel is put together,
// planSync walks through the clips and, now and then (music.minGapSeconds apart at least),
// moves a clip's key kill onto a strong beat. It does that only by trimming the dead time
// around kills: the start of the clip (keeping minLeadSeconds before the kill) and the end
// of the clip before it (keeping minTailSeconds after its last kill). Nothing is sped up,
// slowed down or cut between kills, so the clips still play out.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pieces } from './record/effects.js';

export const BEATS_SCRIPT = fileURLToPath(new URL('../tools/beats.py', import.meta.url));
export const BEATS_VERSION = 1;
const SONG_RE = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i;

export const DEFAULT_MUSIC = {
  file: '', // a song to use by default: a path, or a file name in folder ("" = no music unless --music)
  folder: 'music', // where songs go; relative paths are relative to the working directory
  python: process.platform === 'win32' ? 'python' : 'python3',
  volume: 0.9,
  gameVolume: 0.45, // the game sound under the music
  offsetSeconds: 0, // skip this much of the song's start
  startOnDownbeat: true, // then start the song so a bar begins exactly when the first clip does
  fadeOutSeconds: 2.5,
  sync: true,
  minGapSeconds: 10, // at most one kill on the beat per this many seconds of video
  minScore: 0, // only clips scoring at least this get synced
  minLeadSeconds: 1.5, // of a clip, always kept before its key kill
  minTailSeconds: 1.0, // of a clip, always kept after its last kill
  maxTrimSeconds: 2.0, // most taken off either end of a clip
  onlyStrongBeats: false, // true: only bars, accents and drops; false: any beat if no strong one fits
};

// ---------- finding songs and their beats ----------
export function songsIn(folder) {
  if (!folder || !fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter((f) => SONG_RE.test(f)).sort().map((f) => path.resolve(folder, f));
}

/** A song by path, by file name in music.folder (extension optional), or the only song there. */
export function findSong(name, music) {
  const folder = music.folder || 'music';
  const songs = songsIn(folder);
  if (!name) {
    if (songs.length === 1) return songs[0];
    throw new Error(songs.length ? `Which song? ${folder} has ${songs.length}: ${songs.map((s) => path.basename(s)).join(', ')}` : `No songs in ${path.resolve(folder)}: put an mp3 there.`);
  }
  if (fs.existsSync(name) && fs.statSync(name).isFile()) return path.resolve(name);
  const lower = name.toLowerCase();
  const match = songs.find((s) => path.basename(s).toLowerCase() === lower) ?? songs.filter((s) => path.basename(s).toLowerCase().startsWith(lower))[0];
  if (match) return match;
  throw new Error(`No song "${name}" (looked for the file, and in ${path.resolve(folder)}${songs.length ? `: ${songs.map((s) => path.basename(s)).join(', ')}` : ', which has no songs'}).`);
}

export function beatsFile(song) {
  return song.replace(/\.[^.\\/]+$/, '') + '.beats.json';
}

/** The song's beats, from the cache or by running tools/beats.py. */
export function songBeats(song, { music, ffmpegPath = 'ffmpeg', log = console.log, force = false }) {
  const cache = beatsFile(song);
  const stat = fs.statSync(song);
  const source = { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
  if (!force && fs.existsSync(cache)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (cached.version === BEATS_VERSION && cached.source?.size === source.size && cached.source?.mtimeMs === source.mtimeMs) return cached;
    } catch {
      // analyse again
    }
  }
  log(`music: finding the beats in ${path.basename(song)}…`);
  const tmp = `${cache}.part`;
  const r = spawnSync(music.python, [BEATS_SCRIPT, song, '--out', tmp, '--ffmpeg', ffmpegPath], { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') {
    throw new Error(`Python not found ("${music.python}"). Install Python 3 and run "pip install librosa", or set music.python.`);
  }
  if (r.status !== 0) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`Beat detection failed: ${(r.stderr || r.stdout || '').trim().split('\n').at(-1)}`);
  }
  const beats = { ...JSON.parse(fs.readFileSync(tmp, 'utf8')), source };
  fs.writeFileSync(cache, JSON.stringify(beats));
  fs.rmSync(tmp, { force: true });
  return beats;
}

/**
 * The music for a video: name is --music's value (a path, a file name or the start of one in
 * music.folder, or "none"); undefined falls back to music.file. Null for no music.
 */
export function resolveMusic(name, cfg, { log = console.log } = {}) {
  const music = { ...DEFAULT_MUSIC, ...cfg.music };
  const wanted = name ?? music.file;
  if (!wanted || wanted === 'none') return null;
  const song = findSong(wanted, music);
  return { song, beats: songBeats(song, { music, ffmpegPath: cfg.reel?.ffmpegPath, log }), settings: music };
}

// ---------- timing inside a clip ----------
/** Seconds of video between source times a and b of a clip, with its slow-motion ranges. */
export function outBetween(a, b, ranges, speed) {
  if (b <= a) return 0;
  let total = b - a;
  for (const r of ranges) {
    const overlap = Math.min(b, r.end) - Math.max(a, r.start);
    if (overlap > 0) total += overlap * (1 / speed - 1);
  }
  return total;
}

/** A clip's slow ranges after trimming its start and end, relative to the trimmed start. */
export function trimRanges(ranges, trimStart, duration) {
  return ranges
    .map((r) => ({ start: Math.max(0, r.start - trimStart), end: Math.min(duration, r.end - trimStart) }))
    .filter((r) => r.end > r.start);
}

export function outLength(duration, ranges, speed) {
  return pieces(duration, ranges).reduce((s, p) => s + (p.end - p.start) / (p.slow ? speed : 1), 0);
}

/**
 * What the sync needs to know about a clip, in seconds from the start of its recording:
 * its kills, its key kill (the first slowed-down kill, else the last kill: the payoff of a
 * multi-kill), and whether a camera move must stay whole at either end.
 */
export function syncInfo(clip, { startedAtTick, tickRate = 64, camera, slow = [] }) {
  if (!clip?.kills?.length) return { kills: [], keyKill: null, score: clip?.score ?? 0 };
  const start = startedAtTick ?? clip.startTick;
  const kills = clip.kills.map((k) => (k.tick - start) / tickRate).filter((t) => t >= 0).sort((a, b) => a - b);
  const slowKill = kills.find((t) => slow.some((r) => r.start <= t && t <= r.end));
  const moves = camera?.moves ?? [];
  return {
    kills,
    keyKill: slowKill ?? kills.at(-1) ?? null,
    score: clip.score ?? 0,
    protectStart: moves.some((m) => ['flyIn', 'chase', 'orbit', 'reverseChase'].includes(m)),
    protectEnd: moves.includes('pullOut'),
  };
}

// ---------- the plan ----------
const PRIORITY = { drop: 3, downbeat: 2, accent: 1.5, beat: 0.5 };
const TRIM_COST = 0.75; // per second trimmed: a strong beat is worth trimming a little more for

/** Every beat with its kind (the strongest one when it's several). */
export function beatTargets(beats, { onlyStrongBeats = false } = {}) {
  const kind = new Map();
  const mark = (list, k) => {
    for (const t of list ?? []) {
      const key = Math.round(t * 1000);
      if (!kind.has(key) || PRIORITY[k] > PRIORITY[kind.get(key)]) kind.set(key, k);
    }
  };
  if (!onlyStrongBeats) mark(beats.beats, 'beat');
  mark(beats.accents, 'accent');
  mark(beats.downbeats, 'downbeat');
  mark(beats.drops, 'drop');
  return [...kind].map(([ms, k]) => ({ time: ms / 1000, kind: k })).sort((a, b) => a.time - b.time);
}

/** Where in the song the reel starts (reel time 0). */
export function songOffset(beats, music, startAt) {
  const base = music.offsetSeconds ?? 0;
  if (!music.startOnDownbeat) return base;
  const first = (beats.downbeats ?? []).find((d) => d >= base + startAt - 1e-6);
  return first === undefined ? base : first - startAt;
}

/**
 * @param segments [{duration, slow, kills, keyKill, score, protectStart, protectEnd}] (seconds of recording)
 * @param beats the song's analysis
 * @param startAt reel time where the first clip starts (the title card's length)
 * @returns {offset, segments: [{trimStart, trimEnd, frames, synced: {kill, beat, kind}|null}], synced}
 */
export function planSync(segments, beats, { music, fps, speed = 0.25, startAt = 0 }) {
  const m = { ...DEFAULT_MUSIC, ...music };
  const offset = songOffset(beats, m, startAt);
  const targets = beatTargets(beats, m).filter((b) => b.time - offset >= startAt && b.time <= (beats.duration ?? Infinity) - 0.25);
  const frameCount = (seg, trimStart, trimEnd) => {
    const d = seg.duration - trimStart - trimEnd;
    return Math.max(1, Math.round(outLength(d, trimRanges(seg.slow ?? [], trimStart, d), speed) * fps));
  };

  const out = [];
  let frame = Math.round(startAt * fps); // where the current clip starts, in frames
  let lastSync = -Infinity;
  for (const seg of segments) {
    const slow = seg.slow ?? [];
    const res = { trimStart: 0, trimEnd: 0, frames: 0, synced: null, endSlack: 0 };
    const K = seg.keyKill;
    if (m.sync && K != null && (seg.score ?? 0) >= m.minScore) {
      const k0 = frame / fps + outBetween(0, K, slow, speed); // the kill, untrimmed, in reel time
      if (k0 - lastSync >= m.minGapSeconds) {
        // what can go: the clip's start up to minLead before the kill (never into slow motion or
        // a lead-in camera move), and the end of the clip before (its endSlack)
        const firstSlow = Math.min(K, ...slow.map((r) => r.start));
        const startSlack = seg.protectStart ? 0 : Math.max(0, Math.min(K - m.minLeadSeconds, firstSlow, m.maxTrimSeconds));
        const prev = out.at(-1);
        const prevSlack = prev ? prev.endSlack : 0;
        let best = null;
        for (const b of targets) {
          const t = b.time - offset;
          const shift = k0 - t;
          if (shift < 0 || shift > startSlack + prevSlack + 1e-9) continue;
          const value = PRIORITY[b.kind] - TRIM_COST * shift;
          if (!best || value > best.value) best = { ...b, t, shift, value };
        }
        if (best) {
          // share the trim between the two ends, in proportion to what each can give
          let fromPrev = prevSlack ? (best.shift * prevSlack) / (startSlack + prevSlack) : 0;
          if (prev && fromPrev > 0) {
            const drop = Math.min(prev.frames - 1, Math.round(fromPrev * fps));
            fromPrev = drop / fps; // whole frames: the end of a clip is at normal speed
            prev.trimEnd += fromPrev;
            prev.frames -= drop;
            prev.endSlack -= fromPrev;
            frame -= drop;
          } else fromPrev = 0;
          // the start takes the rest, to the exact time (the clip starts wherever it needs to)
          const kNow = frame / fps + outBetween(0, K, slow, speed);
          res.trimStart = Math.min(startSlack, Math.max(0, kNow - best.t));
          res.synced = { kill: +(frame / fps + outBetween(res.trimStart, K, slow, speed)).toFixed(3), beat: best.time, kind: best.kind };
          lastSync = res.synced.kill;
        }
      }
    }
    // what a later sync may take off this clip's end
    const lastKill = seg.kills?.length ? seg.kills.at(-1) : 0;
    const lastSlowEnd = Math.max(0, ...slow.map((r) => r.end));
    const keep = Math.max(lastKill + m.minTailSeconds, lastSlowEnd, res.trimStart + 0.5);
    res.endSlack = seg.protectEnd ? 0 : Math.max(0, Math.min(m.maxTrimSeconds, seg.duration - keep));
    res.frames = frameCount(seg, res.trimStart, res.trimEnd);
    frame += res.frames;
    out.push(res);
  }
  // the trims of a clip's end were taken in whole frames above; recount every clip's frames now
  for (const [i, r] of out.entries()) {
    r.frames = frameCount(segments[i], r.trimStart, r.trimEnd);
    r.trimStart = +r.trimStart.toFixed(4);
    r.trimEnd = +r.trimEnd.toFixed(4);
    delete r.endSlack;
  }
  return { offset: +offset.toFixed(3), segments: out, synced: out.filter((r) => r.synced).length };
}
