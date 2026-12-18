import fs from 'node:fs';
import path from 'node:path';
import { recordMatch } from './recorder.js';
import { buildReel } from './reel.js';
import { cleanupAfterReel } from '../cleanup.js';
import { rescorePlan } from '../highlights.js';
import { resolveMusic } from '../music.js';

/**
 * Where a match's files live. `target` is a match id from data/matches, or a clips.json path
 * (from `parse`, then the recording and reel go next to it).
 */
export function matchPaths(target, cfg) {
  const matchDir = path.join(cfg.dataDir, 'matches', String(target));
  if (fs.existsSync(path.join(matchDir, 'clips.json'))) {
    return {
      clipsPath: path.join(matchDir, 'clips.json'),
      recordingDir: path.join(matchDir, 'recording'),
      reelPath: path.join(matchDir, 'reel.mp4'),
    };
  }
  if (String(target).endsWith('.json') && fs.existsSync(target)) {
    const base = String(target).replace(/(\.clips)?\.json$/, '');
    return { clipsPath: path.resolve(target), recordingDir: path.resolve(`${base}.recording`), reelPath: path.resolve(`${base}.reel.mp4`) };
  }
  throw new Error(`"${target}" is neither a match id in ${path.join(cfg.dataDir, 'matches')} nor a clips.json file.`);
}

/** clips.json, scored with the current highlights settings. */
export function readPlan(clipsPath, cfg) {
  const plan = rescorePlan(JSON.parse(fs.readFileSync(clipsPath, 'utf8')), cfg?.highlights);
  plan.demo = path.resolve(path.dirname(clipsPath), plan.demo);
  return plan;
}

export async function recordTarget(target, cfg, { onlyHighlights = false, ...opts } = {}) {
  const { clipsPath, recordingDir } = matchPaths(target, cfg);
  const plan = readPlan(clipsPath, cfg);
  if (!plan.clips.length) throw new Error('This match has no kills to record.');
  if (onlyHighlights) {
    plan.clips = plan.clips.filter((c) => c.highlight);
    if (!plan.clips.length) throw new Error('This match has no highlights to record (see "highlights" for its scores).');
  }
  if (!fs.existsSync(plan.demo)) {
    const again = plan.shareCode ? ` Run "fetch ${plan.shareCode}" to download it again (works while Valve still has it).` : '';
    throw new Error(`The demo ${plan.demo} is gone (deleted after the reel was built?).${again}`);
  }
  return recordMatch(plan, { cfg, outDir: recordingDir, ...opts });
}

export async function reelTarget(target, cfg, { log = console.log, onlyHighlights = false, music } = {}) {
  const paths = matchPaths(target, cfg);
  const { clipsPath, recordingDir, reelPath } = paths;
  const manifest = path.join(recordingDir, 'recording.json');
  if (!fs.existsSync(manifest)) throw new Error(`No recording yet for ${target}: run "record ${target}" first.`);
  const recording = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const out = onlyHighlights ? reelPath.replace(/\.mp4$/, '-best.mp4') : reelPath;
  const song = typeof music === 'object' ? music : resolveMusic(music, cfg, { log });
  const result = await buildReel(readPlan(clipsPath, cfg), recording, { recordingDir, out, reel: cfg.reel, effects: cfg.effects, highlights: cfg.highlights, music: song, log, onlyHighlights });
  await cleanupAfterReel(paths, cfg, { log });
  return result;
}

export async function renderTarget(target, cfg, opts = {}) {
  // the song first: a missing song or a beat-detection problem shows before a long recording
  const music = typeof opts.music === 'object' ? opts.music : resolveMusic(opts.music, cfg, { log: opts.log });
  await recordTarget(target, cfg, { ...opts, music: undefined });
  return reelTarget(target, cfg, { ...opts, music });
}
