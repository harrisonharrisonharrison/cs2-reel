import fs from 'node:fs';
import path from 'node:path';
import { recordMatch } from './recorder.js';
import { buildReel } from './reel.js';
import { cleanupAfterReel } from '../cleanup.js';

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

function readPlan(clipsPath) {
  const plan = JSON.parse(fs.readFileSync(clipsPath, 'utf8'));
  plan.demo = path.resolve(path.dirname(clipsPath), plan.demo);
  return plan;
}

export async function recordTarget(target, cfg, opts = {}) {
  const { clipsPath, recordingDir } = matchPaths(target, cfg);
  const plan = readPlan(clipsPath);
  if (!plan.clips.length) throw new Error('This match has no kills to record.');
  if (!fs.existsSync(plan.demo)) {
    const again = plan.shareCode ? ` Run "fetch ${plan.shareCode}" to download it again (works while Valve still has it).` : '';
    throw new Error(`The demo ${plan.demo} is gone (deleted after the reel was built?).${again}`);
  }
  return recordMatch(plan, { cfg, outDir: recordingDir, ...opts });
}

export async function reelTarget(target, cfg, { log = console.log } = {}) {
  const paths = matchPaths(target, cfg);
  const { clipsPath, recordingDir, reelPath } = paths;
  const manifest = path.join(recordingDir, 'recording.json');
  if (!fs.existsSync(manifest)) throw new Error(`No recording yet for ${target}: run "record ${target}" first.`);
  const recording = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const result = await buildReel(readPlan(clipsPath), recording, { recordingDir, out: reelPath, reel: cfg.reel, log });
  await cleanupAfterReel(paths, cfg, { log });
  return result;
}

export async function renderTarget(target, cfg, opts = {}) {
  await recordTarget(target, cfg, opts);
  return reelTarget(target, cfg, opts);
}
