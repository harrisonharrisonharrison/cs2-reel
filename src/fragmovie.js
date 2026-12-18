// A frag movie: the highlight clips of every recorded match in one video.
import fs from 'node:fs';
import path from 'node:path';
import { isSkipped, readPlan } from './record/render.js';
import { addCinematics, buildVideo, clipLabel } from './record/reel.js';
import { findCinematics } from './cinematics.js';
import { slowRanges } from './record/effects.js';
import { resolveMusic, syncInfo } from './music.js';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Every highlight across data/matches, with its recorded files.
 * @returns {{items: Array, notRecorded: Array}} notRecorded: highlights without a recording
 */
export function collectHighlights(cfg, { sinceMs, matchIds, minScore, now = Date.now() } = {}) {
  const matchesDir = path.join(cfg.dataDir, 'matches');
  const ids = fs.existsSync(matchesDir) ? fs.readdirSync(matchesDir) : [];
  const highlights = minScore != null ? { ...cfg.highlights, minScore } : cfg.highlights;
  const items = [];
  const notRecorded = [];

  for (const id of matchIds?.length ? matchIds : ids) {
    const dir = path.join(matchesDir, id);
    const clipsPath = path.join(dir, 'clips.json');
    if (!fs.existsSync(clipsPath)) continue;
    const plan = readPlan(clipsPath, { highlights });
    const when = plan.matchTime ? new Date(plan.matchTime).getTime() : fs.statSync(clipsPath).mtimeMs;
    if (sinceMs != null && now - when > sinceMs) continue;

    const recordingDir = path.join(dir, 'recording');
    const recording = readJson(path.join(recordingDir, 'recording.json'));
    for (const clip of plan.clips.filter((c) => c.highlight && !isSkipped(c))) {
      const rec = recording?.clips.find((r) => r.index === clip.index);
      const video = rec && path.join(recordingDir, rec.video);
      if (!video || !fs.existsSync(video)) {
        notRecorded.push({ matchId: id, clip });
        continue;
      }
      const audio = rec.audio && path.join(recordingDir, rec.audio);
      items.push({
        matchId: id, map: plan.map, player: plan.player, when, clip, video,
        audio: audio && fs.existsSync(audio) ? audio : null,
        captureFps: recording.fps,
        startedAtTick: rec.startedAtTick,
        camera: rec.camera ?? null,
        tickRate: plan.tickRate,
      });
    }
  }
  return { items, notRecorded };
}

/**
 * @param order 'build' (default): best clips last, saving the best for the end;
 *              'date': in the order they were played; 'score': best first
 */
export function arrangeHighlights(items, { top, order = 'build' } = {}) {
  let chosen = [...items].sort((a, b) => b.clip.score - a.clip.score);
  if (top) {
    // `top` counts clips, but a round's clips go in or out together
    const roundKey = (it) => `${it.matchId}:${it.clip.round}`;
    const perRound = new Map();
    for (const it of chosen) perRound.set(roundKey(it), (perRound.get(roundKey(it)) ?? 0) + 1);
    const keep = new Set();
    let count = 0;
    for (const it of chosen) {
      const k = roundKey(it);
      if (keep.has(k)) continue;
      if (count >= top) break;
      keep.add(k);
      count += perRound.get(k);
    }
    chosen = chosen.filter((it) => keep.has(roundKey(it)));
  }
  const roundScore = new Map();
  for (const it of chosen) {
    const k = `${it.matchId}:${it.clip.round}`;
    roundScore.set(k, Math.max(roundScore.get(k) ?? 0, it.clip.score));
  }
  const byPlay = (a, b) => a.when - b.when || a.clip.startTick - b.clip.startTick;
  const byRound = (dir) => (a, b) =>
    dir * (roundScore.get(`${a.matchId}:${a.clip.round}`) - roundScore.get(`${b.matchId}:${b.clip.round}`)) || byPlay(a, b);
  if (order === 'date') return chosen.sort(byPlay);
  if (order === 'score') return chosen.sort(byRound(-1));
  return chosen.sort(byRound(1));
}

export function fragMovieLabel(item) {
  return `${item.map.replace(/^de_/, '')} · ${clipLabel(item.clip)}`;
}

export async function buildFragMovie(cfg, { out, top, order, sinceMs, matchIds, minScore, title, music, log = console.log } = {}) {
  const { items, notRecorded } = collectHighlights(cfg, { sinceMs, matchIds, minScore });
  if (notRecorded.length) {
    const matches = [...new Set(notRecorded.map((n) => n.matchId))];
    log(`${notRecorded.length} highlight(s) aren't recorded, so they're left out (record them with "record --best <match id>": ${matches.join(', ')})`);
  }
  const chosen = arrangeHighlights(items, { top, order });
  if (!chosen.length) throw new Error('No recorded highlights to put in a frag movie yet.');

  const players = [...new Set(chosen.map((it) => it.player.name))];
  const dates = chosen.map((it) => it.when);
  const span = [Math.min(...dates), Math.max(...dates)].map((d) => new Date(d).toDateString());
  const lines = [title ?? players.join(' / '), `${chosen.length} highlights`, span[0] === span[1] ? span[0] : `${span[0]} – ${span[1]}`];

  const stamp = new Date().toISOString().slice(0, 10);
  const file = out ?? path.join(cfg.dataDir, 'fragmovies', `fragmovie-${stamp}.mp4`);
  // each match's own cinematics folder (data/matches/<id>/cinematics)
  const cinematics = new Map();
  const lookup = (id) => {
    if (!cinematics.has(id)) cinematics.set(id, Object.assign(findCinematics(path.join(cfg.dataDir, 'matches', id, 'cinematics')), { matchId: id }));
    return cinematics.get(id);
  };
  const segments = chosen.map((it) => {
    const slow = slowRanges(it.clip, { startedAtTick: it.startedAtTick, tickRate: it.tickRate, effects: cfg.effects, highlights: cfg.highlights, camera: it.camera });
    return {
      index: it.clip.index,
      cinematics: lookup(it.matchId),
      video: it.video,
      audio: it.audio,
      label: fragMovieLabel(it),
      captureFps: it.captureFps,
      slow,
      sync: syncInfo(it.clip, { startedAtTick: it.startedAtTick, tickRate: it.tickRate, camera: it.camera, slow }),
    };
  });
  const result = await buildVideo({
    title: lines,
    segments: addCinematics(segments, null, cfg.reel, log, { matchOf: (l) => `${l.matchId}/` }),
    music: typeof music === 'object' ? music : resolveMusic(music, cfg, { log }),
    effects: cfg.effects,
    workDir: path.join(cfg.dataDir, 'fragmovies', 'work'),
    out: file,
    reel: cfg.reel,
    log,
  });
  return { ...result, clips: chosen.length };
}
