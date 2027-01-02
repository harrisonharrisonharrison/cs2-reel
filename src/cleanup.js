// Deleting what cs2-reel no longer needs. Only ever touches files it made itself: the match
// folders under dataDir and the demo copies in CS2's game/csgo/cs2reel folder. Demos you
// pass in yourself (`parse my.dem`) are never deleted.
import fs from 'node:fs';
import path from 'node:path';
import { cs2Paths, DEMO_FOLDER } from './record/launcher.js';
import { rescorePlan } from './highlights.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sizeOf(p) {
  if (!fs.existsSync(p)) return 0;
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((sum, name) => sum + sizeOf(path.join(p, name)), 0);
}

export function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

/** Deletes a file or folder, retrying while Windows still has it locked (CS2 letting go of a demo). */
export async function removeWithRetry(p, { attempts = 10, delayMs = 1000 } = {}) {
  for (let i = 1; ; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
      return true;
    } catch (err) {
      if (i >= attempts || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(err.code)) return false;
      await sleep(delayMs);
    }
  }
}

export function stagedDemoDir(cs2Path) {
  return path.join(cs2Paths(cs2Path).csgoDir, DEMO_FOLDER);
}

/** The demo copies cs2-reel put in game/csgo/cs2reel, except `keep` (a file name). */
export function stagedDemos(cs2Path, { keep } = {}) {
  const dir = stagedDemoDir(cs2Path);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^cs2reel_.*\.dem$/i.test(f) && f !== keep)
    .map((f) => path.join(dir, f));
}

/** Deletes old staged demo copies; ones CS2 still holds are left for next time. */
export async function sweepStagedDemos(cs2Path, { keep, log = console.log } = {}) {
  let freed = 0;
  for (const file of stagedDemos(cs2Path, { keep })) {
    const size = sizeOf(file);
    if (await removeWithRetry(file, { attempts: 1 })) freed += size;
    else log(`cleanup: ${file} is still in use, will try again next time`);
  }
  return freed;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The recorded clips of a match that can go. Highlight clips stay (they're frag movie
 * footage) unless keepHighlights is false; when nothing stays, it's the whole folder.
 */
export function recordingItems(matchDir, { highlights, keepHighlights = true } = {}) {
  const recordingDir = path.join(matchDir, 'recording');
  if (!fs.existsSync(recordingDir)) return [];
  const plan = readJson(path.join(matchDir, 'clips.json'));
  const recording = readJson(path.join(recordingDir, 'recording.json'));
  const scored = keepHighlights && plan?.clips && recording?.clips ? rescorePlan(plan, highlights) : null;
  const keep = new Set(scored ? scored.clips.filter((c) => c.highlight).map((c) => c.index) : []);
  const kept = recording?.clips?.filter((rec) => keep.has(rec.index)) ?? [];
  if (!kept.length) return [{ path: recordingDir, bytes: sizeOf(recordingDir), reason: 'recorded clips (reel is done)' }];

  const items = [];
  for (const rec of recording.clips.filter((r) => !keep.has(r.index))) {
    for (const f of [rec.video, rec.audio].filter(Boolean)) {
      const p = path.join(recordingDir, f);
      if (fs.existsSync(p)) items.push({ path: p, bytes: sizeOf(p), reason: `clip ${rec.index} (not a highlight)` });
    }
  }
  return items;
}

/** After clip files are deleted, recording.json lists only the clips still there. */
export function pruneRecording(recordingDir) {
  const file = path.join(recordingDir, 'recording.json');
  const recording = readJson(file);
  if (!recording?.clips) return;
  const clips = recording.clips.filter((rec) => [rec.video, rec.agr2].some((f) => f && fs.existsSync(path.join(recordingDir, f))));
  if (clips.length !== recording.clips.length) fs.writeFileSync(file, JSON.stringify({ ...recording, clips }, null, 2));
}

/** What `cleanup` would delete for one match folder, at the given level. */
export function matchCleanupItems(matchDir, { level = 'demos', highlights, keepHighlights = true } = {}) {
  const rel = (...p) => path.join(matchDir, ...p);
  const hasReel = fs.existsSync(rel('reel.mp4'));
  const items = [];
  const add = (p, reason) => fs.existsSync(p) && items.push({ path: p, bytes: sizeOf(p), reason });

  if (level === 'all') {
    add(matchDir, 'whole match folder');
    return { items, skipped: null };
  }

  // Leftovers from runs that failed part way: always safe to delete.
  add(rel('match.dem.part'), 'unfinished download');
  add(rel('recording', 'takes'), 'raw HLAE takes');
  add(rel('recording', 'reel-work'), 'reel build files');

  if (!hasReel) return { items, skipped: 'no reel yet' };
  add(rel('match.dem'), 'demo (reel is done)');
  if (level === 'clips') items.push(...recordingItems(matchDir, { highlights, keepHighlights }));
  return { items, skipped: null };
}

/** What deleting part of one match by hand removes: its 'demo', its 'recording', or 'all' of it. */
export function deletePlan(cfg, matchId, what) {
  const dir = path.join(cfg.dataDir, 'matches', matchId);
  const targets = {
    demo: [['match.dem', 'demo'], ['match.dem.part', 'unfinished download']],
    recording: [['recording', 'recorded clips']],
    all: [['', 'whole match folder']],
  }[what];
  if (!targets) throw new Error(`Can't delete "${what}": it's demo, recording or all.`);
  const items = targets
    .map(([name, reason]) => ({ path: path.join(dir, name), reason, matchId }))
    .filter((it) => fs.existsSync(it.path))
    .map((it) => ({ ...it, bytes: sizeOf(it.path) }));
  return { items, skipped: [], bytes: items.reduce((s, it) => s + it.bytes, 0) };
}

export function parseAge(text) {
  const m = /^(\d+(?:\.\d+)?)\s*([hdw])$/i.exec(String(text).trim());
  if (!m) throw new Error(`Can't read age "${text}": use e.g. 12h, 30d or 2w.`);
  const hours = { h: 1, d: 24, w: 24 * 7 }[m[2].toLowerCase()];
  return Number(m[1]) * hours * 3_600_000;
}

function matchDate(matchDir, stateEntry) {
  const when = stateEntry?.matchTime ?? stateEntry?.updatedAt;
  if (when) return new Date(when).getTime();
  return fs.statSync(matchDir).mtimeMs;
}

/**
 * Plans a cleanup of data/matches (and the CS2 demo folder).
 * @param opts.matchIds limit to these matches
 * @param opts.olderThanMs only matches played longer ago than this
 * @param opts.level 'demos' (default), 'clips' or 'all'
 */
export function planCleanup(cfg, state, { matchIds, olderThanMs, level = 'demos', keepHighlights = true, now = Date.now() } = {}) {
  const matchesDir = path.join(cfg.dataDir, 'matches');
  const ids = fs.existsSync(matchesDir)
    ? fs.readdirSync(matchesDir).filter((d) => fs.statSync(path.join(matchesDir, d)).isDirectory())
    : [];
  if (matchIds?.length) {
    const unknown = matchIds.filter((id) => !ids.includes(id));
    if (unknown.length) throw new Error(`No such match folder: ${unknown.join(', ')}`);
  }

  const items = [];
  const skipped = [];
  for (const id of matchIds?.length ? matchIds : ids) {
    const dir = path.join(matchesDir, id);
    if (olderThanMs != null && now - matchDate(dir, state.match(id)) < olderThanMs) continue;
    const plan = matchCleanupItems(dir, { level, highlights: cfg.highlights, keepHighlights });
    items.push(...plan.items.map((it) => ({ ...it, matchId: id })));
    if (plan.skipped) skipped.push({ matchId: id, reason: plan.skipped });
  }

  // A recording that crashed can leave its demo copy in CS2's folder.
  if (cfg.record?.cs2Path) {
    for (const file of stagedDemos(cfg.record.cs2Path)) items.push({ path: file, bytes: sizeOf(file), reason: 'demo copy in CS2 folder' });
  }
  return { items, skipped, bytes: items.reduce((s, it) => s + it.bytes, 0) };
}

export async function applyCleanup(plan, state, { level } = {}) {
  let freed = 0;
  const failed = [];
  for (const it of plan.items) {
    if (await removeWithRetry(it.path, { attempts: 3, delayMs: 500 })) freed += it.bytes;
    else failed.push(it);
  }
  const ids = new Set(plan.items.map((it) => it.matchId).filter(Boolean));
  const deleted = (it) => !failed.includes(it);
  for (const id of ids) {
    if (!state.match(id)) continue;
    const mine = plan.items.filter((it) => it.matchId === id && deleted(it));
    const patch = { cleanedAt: new Date().toISOString() };
    if (level === 'all') patch.status = 'deleted';
    if (mine.some((it) => path.basename(it.path) === 'match.dem')) patch.demoDeleted = true;
    if (mine.some((it) => path.basename(it.path) === 'recording')) patch.clipsDeleted = true;
    if (mine.some((it) => it.reason.endsWith('(not a highlight)'))) patch.clipsDeleted = 'all but highlights';
    state.updateMatch(id, patch);
  }
  for (const it of plan.items) if (/not a highlight/.test(it.reason)) pruneRecording(path.dirname(it.path));
  return { freed, failed };
}

/** Called after a reel is built, according to cfg.cleanup. */
export async function cleanupAfterReel(paths, cfg, { log = console.log } = {}) {
  const c = cfg.cleanup;
  const matchDir = path.dirname(paths.clipsPath);
  const inData = path.resolve(matchDir).startsWith(path.resolve(cfg.dataDir) + path.sep);
  let freed = 0;
  // Only demos cs2-reel downloaded itself; a demo you parsed from elsewhere stays.
  if (c.deleteDemoAfterReel && inData) {
    const demo = path.join(matchDir, 'match.dem');
    const size = sizeOf(demo);
    if (size && (await removeWithRetry(demo))) freed += size;
  }
  if (c.deleteClipsAfterReel) {
    for (const it of recordingItems(matchDir, { highlights: cfg.highlights, keepHighlights: c.keepHighlightClips !== false })) {
      if (await removeWithRetry(it.path)) freed += it.bytes;
    }
    pruneRecording(paths.recordingDir);
  }
  if (freed) log(`cleanup: freed ${formatBytes(freed)}`);
  return freed;
}
