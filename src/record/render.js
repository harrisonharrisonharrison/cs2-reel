import fs from 'node:fs';
import path from 'node:path';
import { outputsOf, recordMatch } from './recorder.js';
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
      cinematicsDir: path.join(matchDir, 'cinematics'),
    };
  }
  if (String(target).endsWith('.json') && fs.existsSync(target)) {
    const base = String(target).replace(/(\.clips)?\.json$/, '');
    return { clipsPath: path.resolve(target), recordingDir: path.resolve(`${base}.recording`), reelPath: path.resolve(`${base}.reel.mp4`), cinematicsDir: path.resolve(`${base}.cinematics`) };
  }
  throw new Error(`"${target}" is neither a match id in ${path.join(cfg.dataDir, 'matches')} nor a clips.json file.`);
}

/** A clip marked "skip": true in clips.json: kept there, but never recorded or put in a video. */
export const isSkipped = (clip) => clip?.skip === true;

function checkSkips(raw, clipsPath) {
  for (const c of raw.clips ?? []) {
    if ('skip' in c && typeof c.skip !== 'boolean') {
      throw new Error(`clip #${c.index} in ${clipsPath}: "skip" must be true or false (without quotes), not ${JSON.stringify(c.skip)}.`);
    }
  }
}

/** clips.json, scored with the current highlights settings. */
export function readPlan(clipsPath, cfg) {
  const raw = JSON.parse(fs.readFileSync(clipsPath, 'utf8'));
  checkSkips(raw, clipsPath);
  const plan = rescorePlan(raw, cfg?.highlights);
  plan.demo = path.resolve(path.dirname(clipsPath), plan.demo);
  return plan;
}

/**
 * Marks clips (by their index) as skipped in clips.json, or clears the mark (skip = false).
 * Everything else in the file stays as it is.
 * @returns {changed: number[], unknown: number[]}
 */
export function setSkip(target, cfg, indices, skip = true) {
  const { clipsPath } = matchPaths(target, cfg);
  const raw = JSON.parse(fs.readFileSync(clipsPath, 'utf8'));
  const changed = [];
  const unknown = [];
  for (const index of indices) {
    const clip = raw.clips.find((c) => c.index === index);
    if (!clip) unknown.push(index);
    else if (isSkipped(clip) !== skip) {
      if (skip) clip.skip = true;
      else delete clip.skip;
      changed.push(index);
    }
  }
  if (changed.length) fs.writeFileSync(clipsPath, `${JSON.stringify(raw, null, 2)}\n`);
  return { changed, unknown, clipsPath };
}

export async function recordTarget(target, cfg, { onlyHighlights = false, log = console.log, ...opts } = {}) {
  const { clipsPath, recordingDir } = matchPaths(target, cfg);
  const plan = readPlan(clipsPath, cfg);
  if (!plan.clips.length) throw new Error('This match has no kills to record.');
  const skipped = plan.clips.filter(isSkipped);
  if (skipped.length) {
    plan.clips = plan.clips.filter((c) => !isSkipped(c));
    log(`not recording ${skipped.length} clip(s) marked "skip" in clips.json: #${skipped.map((c) => c.index).join(', #')}`);
    if (!plan.clips.length) throw new Error('Every clip of this match is marked "skip" in clips.json.');
  }
  if (onlyHighlights) {
    plan.clips = plan.clips.filter((c) => c.highlight);
    if (!plan.clips.length) throw new Error('This match has no highlights to record (see "highlights" for its scores).');
  }
  if (!fs.existsSync(plan.demo)) {
    const again = plan.shareCode ? ` Run "fetch ${plan.shareCode}" to download it again (works while Valve still has it).` : '';
    throw new Error(`The demo ${plan.demo} is gone (deleted after the reel was built?).${again}`);
  }
  return recordMatch(plan, { cfg, outDir: recordingDir, log, ...opts });
}

export async function reelTarget(target, cfg, { log = console.log, onlyHighlights = false, music } = {}) {
  const paths = matchPaths(target, cfg);
  const { clipsPath, recordingDir, reelPath, cinematicsDir } = paths;
  const manifest = path.join(recordingDir, 'recording.json');
  if (!fs.existsSync(manifest)) throw new Error(`No recording yet for ${target}: run "record ${target}" first.`);
  const recording = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (recording.clips?.length && recording.clips.every((c) => !c.video)) {
    throw new Error(`${target} was recorded as AGR2 only (record.output "${recording.output ?? 'agr2'}"), so there's no video for a reel. ` +
      'Its .agr2 files are in ' + recordingDir + '. For a reel too, set record.output to "both" and record it again.');
  }
  const out = onlyHighlights ? reelPath.replace(/\.mp4$/, '-best.mp4') : reelPath;
  const song = typeof music === 'object' ? music : resolveMusic(music, cfg, { log });
  const result = await buildReel(readPlan(clipsPath, cfg), recording, { recordingDir, cinematicsDir, out, reel: cfg.reel, effects: cfg.effects, highlights: cfg.highlights, music: song, log, onlyHighlights });
  await cleanupAfterReel(paths, cfg, { log });
  return result;
}

export async function renderTarget(target, cfg, opts = {}) {
  // the song first: a missing song or a beat-detection problem shows before a long recording
  const video = outputsOf(cfg.record).video;
  const music = !video || typeof opts.music === 'object' ? opts.music : resolveMusic(opts.music, cfg, { log: opts.log });
  const recorded = await recordTarget(target, cfg, { ...opts, music: undefined });
  if (!video) {
    (opts.log ?? console.log)('record.output is "agr2": no video, so no reel (set it to "both" for AGR2 and a reel in one pass)');
    return recorded;
  }
  return reelTarget(target, cfg, { ...opts, music });
}
