// Music under the reel: kills on the song's drops and phrase starts, cuts on its beats.
//
// tools/beats.py (librosa) finds the song's beats, bars (downbeats), accents and drops once;
// the result is cached next to the song as <song>.beats.json. While the reel is put together,
// planSync puts the drops on the best kills in reach, then a kill on each phrase start
// (every music.phraseBars bars) it can reach, then every cut between clips onto a beat. It does
// that only by trimming dead time: the start of a clip (keeping minLeadSeconds before its first
// kill) and its end (keeping minTailSeconds after its last kill). Nothing is sped up, slowed
// down or cut between kills, so the clips still play out.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pieces } from './record/effects.js';

export const BEATS_SCRIPT = fileURLToPath(new URL('../tools/beats.py', import.meta.url));
export const BEATS_VERSION = 2;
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
  phraseBars: 4, // kills land on phrase starts: every this many bars (8 for fewer hits)
  cutOn: 'beat', // cuts between clips land on a 'beat', a 'bar', or anywhere (false)
  minScore: 0, // only clips scoring at least this get synced
  minLeadSeconds: 1.5, // of a clip, always kept before its first kill
  minTailSeconds: 1.0, // of a clip, always kept after its last kill
  maxTrimSeconds: 2.0, // most taken off either end of a clip
  dropsFirst: true, // start the song where its drops land on the best kills in reach
  dropFlash: true, // a strong white flash (0.7, fading) on a kill that lands on a drop
  beatFlash: 0.35, // strength of the short flash on a kill that lands on any other beat (0 = none)
};

/** How strong the beat flash is: a number from 0 to 1 (true means the default, false none). */
export function beatFlashStrength(settings) {
  const v = settings?.beatFlash;
  if (v === false) return 0;
  if (v === true || v == null) return DEFAULT_MUSIC.beatFlash;
  return Math.max(0, Math.min(1, Number(v) || 0));
}

/**
 * The white flash on a synced kill, as ffmpeg drawbox filters, `at` seconds into the part.
 * Drops: 0.7 for about two frames, then 0.3 for two more (dropFlash turns it off).
 * Other beats: beatFlash for one frame, half that for the next.
 */
export function flashFilters(kind, at, fps, settings) {
  const box = (alpha, from, to) =>
    `drawbox=x=0:y=0:w=iw:h=ih:color=white@${+alpha.toFixed(3)}:t=fill:enable='between(t,${from.toFixed(4)},${to.toFixed(4)})'`;
  if (kind === 'drop') {
    if (settings?.dropFlash === false) return [];
    return [box(0.7, at, at + 1.5 / fps), box(0.3, at + 1.5 / fps, at + 3.5 / fps)];
  }
  const s = beatFlashStrength(settings);
  if (!kind || s <= 0) return [];
  return [box(s, at - 0.5 / fps, at + 0.5 / fps), box(s / 2, at + 0.5 / fps, at + 1.5 / fps)];
}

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

/** The song's cached beats, if the cache is there and was made from this version of the song. */
export function cachedBeats(song) {
  const cache = beatsFile(song);
  const stat = fs.statSync(song);
  const source = { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
  if (!fs.existsSync(cache)) return { beats: null, source };
  try {
    const cached = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (cached.version === BEATS_VERSION && cached.source?.size === source.size && cached.source?.mtimeMs === source.mtimeMs) return { beats: cached, source };
  } catch {
    // analyse again
  }
  return { beats: null, source };
}

function beatsArgs(song, ffmpegPath) {
  return [BEATS_SCRIPT, song, '--out', `${beatsFile(song)}.part`, '--ffmpeg', ffmpegPath];
}

function pythonMissing(music) {
  return new Error(`Python not found ("${music.python}"). Install Python 3 and run "pip install librosa", or set music.python.`);
}

function saveBeats(song, source) {
  const cache = beatsFile(song);
  const tmp = `${cache}.part`;
  const beats = { ...JSON.parse(fs.readFileSync(tmp, 'utf8')), source };
  fs.writeFileSync(cache, JSON.stringify(beats));
  fs.rmSync(tmp, { force: true });
  return beats;
}

/** The song's beats, from the cache or by running tools/beats.py. */
export function songBeats(song, { music, ffmpegPath = 'ffmpeg', log = console.log, force = false }) {
  const { beats, source } = cachedBeats(song);
  if (beats && !force) return beats;
  log(`music: finding the beats in ${path.basename(song)}…`);
  const r = spawnSync(music.python, beatsArgs(song, ffmpegPath), { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') throw pythonMissing(music);
  if (r.status !== 0) {
    fs.rmSync(`${beatsFile(song)}.part`, { force: true });
    throw new Error(`Beat detection failed: ${(r.stderr || r.stdout || '').trim().split('\n').at(-1)}`);
  }
  return saveBeats(song, source);
}

/** songBeats without blocking: for the web interface, which keeps serving while Python works. */
export function songBeatsAsync(song, { music, ffmpegPath = 'ffmpeg', log = console.log, force = false }) {
  const { beats, source } = cachedBeats(song);
  if (beats && !force) return Promise.resolve(beats);
  log(`music: finding the beats in ${path.basename(song)}…`);
  return new Promise((resolve, reject) => {
    const child = spawn(music.python, beatsArgs(song, ffmpegPath), { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => reject(e.code === 'ENOENT' ? pythonMissing(music) : e));
    child.on('close', (code) => {
      if (code !== 0) {
        fs.rmSync(`${beatsFile(song)}.part`, { force: true });
        return reject(new Error(`Beat detection failed: ${out.trim().split('\n').at(-1)}`));
      }
      try {
        resolve(saveBeats(song, source));
      } catch (err) {
        reject(err);
      }
    });
  });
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

export const isHeKill = (kill) => /^(weapon_)?hegrenade$/i.test(kill?.weapon ?? '');

/**
 * What the sync needs to know about a clip, in seconds from the start of its recording:
 * its kills; the kills that may land on a beat (syncKills: the first, the last, and any HE
 * grenade kill); its key kill, preferred when several fit (the first slowed-down one of those,
 * else the last); and whether a camera move must stay whole at either end.
 */
export function syncInfo(clip, { startedAtTick, tickRate = 64, camera, slow = [] }) {
  if (!clip?.kills?.length) return { kills: [], syncKills: [], keyKill: null, score: clip?.score ?? 0 };
  const start = startedAtTick ?? clip.startTick;
  const all = clip.kills.map((k) => ({ t: (k.tick - start) / tickRate, he: isHeKill(k) })).filter((k) => k.t >= 0).sort((a, b) => a.t - b.t);
  const kills = all.map((k) => k.t);
  const syncKills = [...new Set(all.filter((k, i) => i === 0 || i === all.length - 1 || k.he).map((k) => k.t))];
  const slowKill = syncKills.find((t) => slow.some((r) => r.start <= t && t <= r.end));
  const moves = camera?.moves ?? [];
  return {
    kills,
    syncKills,
    keyKill: slowKill ?? syncKills.at(-1) ?? null,
    score: clip.score ?? 0,
    protectStart: moves.some((m) => ['flyIn', 'chase', 'orbit', 'reverseChase'].includes(m)),
    protectEnd: moves.includes('pullOut'),
  };
}

// ---------- the plan ----------
const PRIORITY = { drop: 3, lift: 2.5, phrase: 2, downbeat: 2, accent: 1.5, beat: 0.5 };
const TRIM_COST = 0.75; // per second trimmed: a strong beat is worth trimming a little more for
const KEY_BONUS = 0.25; // when two of a clip's kills could land, a little extra for its key kill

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
  mark(beats.lifts, 'lift');
  mark(beats.drops, 'drop');
  return [...kind].map(([ms, k]) => ({ time: ms / 1000, kind: k })).sort((a, b) => a.time - b.time);
}

/**
 * Phrase starts (song times): every `bars` bars, counted from `phase` (a song time; the downbeat
 * nearest it starts a phrase).
 */
export function phraseStarts(beats, phase, bars = 4) {
  const d = beats.downbeats ?? [];
  if (!d.length || !(bars >= 1)) return [];
  let i0 = 0;
  for (let i = 1; i < d.length; i++) if (Math.abs(d[i] - phase) < Math.abs(d[i0] - phase)) i0 = i;
  const step = Math.round(bars);
  return d.filter((_, i) => (((i - i0) % step) + step) % step === 0);
}

/** The song's drops, strongest first in value, in song order. */
export function dropList(beats) {
  return (beats.drops ?? []).map((time, i) => ({ time, strength: beats.dropStrength?.[i] ?? 0.5 }));
}

/** Where in the song the reel starts (reel time 0), when no drop decides it. */
export function songOffset(beats, music, startAt) {
  const base = music.offsetSeconds ?? 0;
  if (!music.startOnDownbeat) return base;
  const first = (beats.downbeats ?? []).find((d) => d >= base + startAt - 1e-6);
  return first === undefined ? base : first - startAt;
}

/** What each clip can give up, and where the kills that may land fall with nothing trimmed. */
function clipFacts(segments, m, speed, startAt) {
  let at = startAt;
  return segments.map((seg) => {
    if (seg.cinematic) {
      // a cinematic: no kills, and everything between its kept start and end may be cut out
      const c = seg.cinematic;
      const cut = Math.min(c.maxCut ?? Infinity, Math.max(0, seg.duration - (c.keepStart ?? 1) - (c.keepEnd ?? 1)));
      const f = { slow: [], length: seg.duration, startSlack: 0, endSlack: cut, score: 0, first: null, start: at, cands: [], eligible: false };
      at += seg.duration;
      return f;
    }
    const slow = seg.slow ?? [];
    const K = seg.keyKill ?? null;
    const times = [...new Set(seg.syncKills ?? (K == null ? [] : [K]))].sort((a, b) => a - b);
    const length = outLength(seg.duration, slow, speed);
    // never trim into the lead-up of the clip's first kill, or into a slow-motion moment
    const first = Math.min(seg.kills?.[0] ?? Infinity, times[0] ?? Infinity);
    const firstSlow = Math.min(first, ...slow.map((r) => r.start));
    const startSlack = first === Infinity || seg.protectStart ? 0 : Math.max(0, Math.min(first - m.minLeadSeconds, firstSlow, m.maxTrimSeconds));
    const lastKill = Math.max(seg.kills?.length ? seg.kills.at(-1) : 0, times.at(-1) ?? 0);
    const lastSlowEnd = Math.max(0, ...slow.map((r) => r.end));
    const keep = Math.max(lastKill + m.minTailSeconds, lastSlowEnd);
    const endSlack = seg.protectEnd ? 0 : Math.max(0, Math.min(m.maxTrimSeconds, seg.duration - keep));
    const f = {
      slow, length, startSlack, endSlack, score: seg.score ?? 0,
      first: first === Infinity ? null : first,
      start: at, // reel time, nothing trimmed
      // the kills that may land on a beat, with their reel time when nothing is trimmed
      cands: times.map((t) => ({ t, reel: at + outBetween(0, t, slow, speed), bonus: t === K ? KEY_BONUS : 0 })),
      eligible: times.length > 0 && (seg.score ?? 0) >= m.minScore,
    };
    at += length;
    return f;
  });
}

/**
 * Trim available between two synced clips: the tail of the first (after its kills), everything
 * trimmable in the clips between, and the start of the second. p = null: from the first clip.
 */
function slackBetween(facts, p, a) {
  let total = facts[a].startSlack;
  if (p !== null) total += facts[p].endSlack;
  for (let j = p === null ? 0 : p + 1; j < a; j++) total += facts[j].startSlack + facts[j].endSlack;
  return total;
}

/** The best clip for each drop at this song offset (greedy, in song order), and what it's worth. */
function anchorsAt(offset, facts, drops, { startAt, maxScore }) {
  const anchors = new Map();
  let compressed = 0;
  let prev = null;
  let value = 0;
  for (const d of drops) {
    const R = d.time - offset; // reel time of the drop
    if (R < startAt + 0.5) continue;
    let best = null;
    for (let a = prev === null ? 0 : prev + 1; a < facts.length; a++) {
      if (!facts[a].eligible) continue;
      for (const c of facts[a].cands) {
        const need = c.reel - compressed - R;
        if (need < -1e-9 || need > slackBetween(facts, prev, a) + 1e-9) continue;
        const v = (2 + 2 * d.strength) * (0.5 + facts[a].score / maxScore) - 0.3 * need + c.bonus;
        if (!best || v > best.v) best = { a, c, need: Math.max(0, need), v };
      }
    }
    if (!best) continue;
    anchors.set(best.a, { R, time: d.time, c: best.c });
    compressed += best.need;
    prev = best.a;
    value += best.v;
  }
  return { anchors, value };
}

/**
 * Moves each cut between clips (and the reel's end) onto a beat, by how the trim is spread.
 *
 * Between two synced kills the total trimmed is fixed: it's what puts the second kill on its beat.
 * Here it is only redistributed over the clip ends and starts in between, so the synced kills stay
 * exactly where they are while each cut lands on the latest beat it can reach. After the last
 * synced kill nothing is fixed, and each cut moves back to the beat before it (at most one beat).
 * Nothing is trimmed past a clip's own slack. Marks plan[i].cutOnBeat.
 */
function alignCuts(plan, facts, beatsReel, startAt) {
  const n = facts.length;
  let total = 0;
  let onBeat = 0;
  if (!n) return { total, onBeat };
  const syncs = plan.map((p, i) => (p.synced ? i : -1)).filter((i) => i >= 0);
  let before = 0; // trimmed in the blocks already done
  let prev = -1;
  for (const b of [...syncs, null]) {
    // the trimmable ends and starts of this block, with the cut after each clip's end
    const items = [];
    const entry = (i, side) => ({ i, side, avail: side === 'start' ? facts[i].startSlack : facts[i].endSlack });
    if (prev >= 0) items.push(entry(prev, 'end'), { cut: prev });
    for (let j = prev + 1; j < (b ?? n); j++) items.push(entry(j, 'start'), entry(j, 'end'), { cut: j });
    if (b !== null) items.push(entry(b, 'start'));
    const entries = items.filter((x) => !('cut' in x));
    const T = b === null ? null : entries.reduce((s, e) => s + plan[e.i][e.side === 'start' ? 'trimStart' : 'trimEnd'], 0);
    for (const e of entries) plan[e.i][e.side === 'start' ? 'trimStart' : 'trimEnd'] = 0;

    let cum = 0;
    let since = []; // entries since the last cut
    const give = (amount) => {
      // end of the clip first (dead time after its kills), then its start
      for (const e of [...since].sort((x, y) => (x.side === 'end' ? -1 : 0) - (y.side === 'end' ? -1 : 0))) {
        const take = Math.min(e.avail, amount);
        if (take <= 0) continue;
        plan[e.i][e.side === 'start' ? 'trimStart' : 'trimEnd'] += take;
        e.avail -= take;
        amount -= take;
      }
    };
    for (let k = 0; k < items.length; k++) {
      const it = items[k];
      if (!('cut' in it)) {
        since.push(it);
        continue;
      }
      const cap = since.reduce((s, e) => s + e.avail, 0);
      const after = items.slice(k + 1).filter((x) => !('cut' in x)).reduce((s, e) => s + e.avail, 0);
      const lb = T === null ? cum : Math.max(cum, T - after);
      const ub = T === null ? cum + cap : Math.min(T, cum + cap);
      const base = facts[it.cut].start + facts[it.cut].length - before; // this cut with nothing trimmed here
      let target = null;
      for (const y of beatsReel) {
        if (y > base - lb + 1e-9) break;
        if (y >= base - ub - 1e-9 && y > startAt) target = y; // the latest beat in reach
      }
      const next = target === null ? (T === null ? cum : lb) : base - target;
      give(next - cum);
      cum = next;
      since = [];
      total++;
      plan[it.cut].cutOnBeat = target !== null;
      if (target !== null) onBeat++;
    }
    if (T !== null) give(T - cum); // the synced clip's own start takes the rest
    before += T ?? cum;
    prev = b;
  }
  return { total, onBeat };
}

/**
 * @param segments [{duration, slow, kills, syncKills, keyKill, score, protectStart, protectEnd}] (seconds of recording)
 * @param beats the song's analysis
 * @param startAt reel time where the first clip starts (the title card's length)
 * @returns {offset, segments: [{trimStart, trimEnd, frames, startFrame, synced: {kill, beat, kind, at}|null}], synced, drops}
 *          (synced.kill: reel time of the kill; synced.at: the kill's time in its recording)
 */
export function planSync(segments, beats, { music, fps, speed = 0.25, startAt = 0 }) {
  const m = { ...DEFAULT_MUSIC, ...music };
  const facts = clipFacts(segments, m, speed, startAt);
  const n = facts.length;
  const reelLength = facts.length ? facts.at(-1).start + facts.at(-1).length : startAt;
  const maxScore = Math.max(1, ...facts.map((f) => f.score));

  // 1. Where the song starts: on a bar, chosen so the drops land on the best kills in reach.
  let offset = songOffset(beats, m, startAt);
  let anchors = new Map();
  const drops = m.sync && m.dropsFirst !== false ? dropList(beats) : [];
  if (drops.length && n) {
    const base = m.offsetSeconds ?? 0;
    const starts = m.startOnDownbeat
      ? (beats.downbeats ?? []).filter((b) => b >= base + startAt - 1e-6 && b <= (beats.duration ?? Infinity) - 5).map((b) => b - startAt)
      : [base];
    const songPhrases = phraseStarts(beats, drops[0].time, m.phraseBars);
    const onPhrase = (t) => songPhrases.some((x) => Math.abs(x - t) < 0.05);
    let best = { value: 0, offset, anchors };
    for (const off of starts) {
      const { anchors: an, value } = anchorsAt(off, facts, drops, { startAt, maxScore });
      if (!an.size) continue;
      const songLeft = (beats.duration ?? Infinity) - off;
      const v = value - 0.01 * (off - (starts[0] ?? 0)) - 0.2 * Math.max(0, reelLength - songLeft) -
        (m.startOnDownbeat && !onPhrase(off + startAt) ? 0.75 : 0); // the music starts a phrase, if it can
      if (v > best.value + 1e-9) best = { value: v, offset: off, anchors: an };
    }
    ({ offset, anchors } = best);
  }

  // 2. Clip by clip: drops on their kills, and in between a kill on a phrase start where one is in
  //    reach. Phrases are counted from the song's first drop (where the song itself starts one),
  //    or else from where the reel's music starts.
  const kindAt = new Map(beatTargets(beats).map((b) => [Math.round(b.time * 1000), b.kind]));
  const phase = drops.length ? drops[0].time : offset + startAt;
  const targets = phraseStarts(beats, phase, m.phraseBars)
    .map((time) => {
      const k = kindAt.get(Math.round(time * 1000));
      return { time, kind: k === 'drop' || k === 'lift' ? k : 'phrase', reel: time - offset };
    })
    .filter((b) => b.reel >= startAt && b.time <= (beats.duration ?? Infinity) - 0.25);
  const plan = facts.map(() => ({ trimStart: 0, trimEnd: 0, synced: null }));
  const anchorIdx = [...anchors.keys()].sort((a, b) => a - b);
  let compressed = 0;
  let pool = []; // what may still be trimmed since the last synced kill, oldest first
  let lastSync = -Infinity;
  for (let i = 0; i < n; i++) {
    const f = facts[i];
    if (f.startSlack > 0) pool.push({ i, side: 'start', avail: f.startSlack });
    let target = null;
    if (f.cands.length) {
      const anchor = anchors.get(i);
      const next = anchorIdx.find((a) => a > i);
      if (anchor) {
        target = { reel: anchor.R, time: anchor.time, kind: 'drop', c: anchor.c };
      } else if (m.sync && f.eligible) {
        const poolTotal = pool.reduce((s, e) => s + e.avail, 0);
        let best = null;
        for (const c of f.cands) {
          const K = c.reel - compressed;
          let lo = Math.max(K - poolTotal, lastSync + 1e-3); // a phrase after the last hit
          if (next !== undefined && K >= anchors.get(next).R) continue;
          let hi = K;
          if (next !== undefined) {
            // whatever this takes, the next drop must still be reachable afterwards
            const left = facts[next].cands.length ? anchors.get(next).c.reel - compressed - anchors.get(next).R : 0;
            lo = Math.max(lo, K - left);
            hi = Math.min(hi, K - (left - slackBetween(facts, i, next)));
            hi = Math.min(hi, anchors.get(next).R - 1e-3); // and before that drop
          }
          for (const b of targets) {
            if (b.reel < lo - 1e-9 || b.reel > hi + 1e-9) continue;
            const value = PRIORITY[b.kind] - TRIM_COST * (K - b.reel) + c.bonus;
            if (!best || value > best.value) best = { ...b, c, value };
          }
        }
        if (best) target = best;
      }
      if (target) {
        // trim from the closest dead time first: this clip's start, then the tail before, ...
        let need = Math.max(0, target.c.reel - compressed - target.reel);
        for (let e = pool.length - 1; e >= 0 && need > 1e-9; e--) {
          const take = Math.min(pool[e].avail, need);
          if (take <= 0) continue;
          const entry = pool[e];
          if (entry.side === 'start') plan[entry.i].trimStart += take;
          else plan[entry.i].trimEnd += take;
          compressed += take; // everything after moves up by what's taken (and so does this kill)
          entry.avail -= take;
          need -= take;
        }
        if (need > 1e-6) target = null; // can't happen by construction; stay safe
        else {
          plan[i].synced = { kill: target.reel, beat: target.time, kind: target.kind, at: target.c.t };
          lastSync = target.reel;
          pool = [];
        }
      }
    }
    if (f.endSlack > 0) pool.push({ i, side: 'end', avail: f.endSlack });
  }

  // 2b. Cuts on the beat (see alignCuts).
  const cutBeats = !m.sync ? [] : m.cutOn === 'bar' ? beats.downbeats ?? [] : m.cutOn ? beats.beats ?? [] : [];
  const cuts = alignCuts(plan, facts, cutBeats.map((t) => t - offset).filter((t) => t > startAt), startAt);

  // 3. Whole frames: each clip gets an exact frame count, and a synced clip's start is nudged by
  //    the fraction of a frame that rounding left, so its kill lands on the beat exactly. Frame
  //    counts follow the exact cut times, so rounding never adds up along the reel.
  let frame = Math.round(startAt * fps);
  let exact = startAt; // where the next clip starts, before rounding to frames
  for (let i = 0; i < n; i++) {
    const f = facts[i];
    const p = plan[i];
    const seg = segments[i];
    if (p.synced) {
      const at = () => frame / fps + outBetween(p.trimStart, p.synced.at, f.slow, speed);
      const off = at() - p.synced.kill;
      if (!seg.protectStart) {
        p.trimStart = Math.max(0, Math.min((f.first ?? p.synced.at) - 0.25, p.trimStart + off));
      } else if (i > 0) {
        // move the cut instead: whole frames off (or back onto) the clip before
        const prev = plan[i - 1];
        // (a cinematic only gives up its middle: its end always plays)
        const most = segments[i - 1].cinematic ? Math.floor((facts[i - 1].endSlack - prev.trimEnd) * fps + 1e-9) : prev.frames - 1;
        const k = Math.max(-Math.floor(prev.trimEnd * fps + 1e-9), Math.min(most, Math.round(off * fps)));
        prev.trimEnd += k / fps;
        prev.frames -= k;
        frame -= k;
      }
      p.synced.kill = +at().toFixed(3);
      exact = frame / fps; // the nudge put this clip where its frames start
    }
    const d = seg.duration - p.trimStart - p.trimEnd;
    p.startFrame = frame;
    exact += outLength(d, trimRanges(f.slow, p.trimStart, d), speed);
    p.frames = Math.max(1, Math.round(exact * fps) - frame);
    frame += p.frames;
  }
  for (const p of plan) {
    p.trimStart = +p.trimStart.toFixed(4);
    p.trimEnd = +Math.max(0, p.trimEnd).toFixed(4);
  }
  const synced = plan.filter((p) => p.synced);
  return {
    offset: +offset.toFixed(3), segments: plan, synced: synced.length,
    drops: synced.filter((p) => p.synced.kind === 'drop').length,
    cuts: cuts.total, cutsOnBeat: cuts.onBeat,
  };
}
