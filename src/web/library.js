// What the web interface shows about data/matches and data/fragmovies, and the deletes it offers.
// Reads the same files the CLI writes (clips.json, recording/recording.json, reel.mp4, state.json).
import fs from 'node:fs';
import path from 'node:path';
import { isSkipped, readPlan } from '../record/render.js';
import { removeWithRetry, sizeOf } from '../cleanup.js';
import { findCinematics } from '../cinematics.js';

const MATCH_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const isMatchId = (id) => typeof id === 'string' && MATCH_ID.test(id);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function fileInfo(file) {
  try {
    const st = fs.statSync(file);
    return { bytes: st.isDirectory() ? sizeOf(file) : st.size, mtime: st.mtime.toISOString() };
  } catch {
    return null;
  }
}

export function matchesDir(cfg) {
  return path.join(cfg.dataDir, 'matches');
}

export function matchDir(cfg, id) {
  if (!isMatchId(id)) throw Object.assign(new Error(`Not a match id: ${JSON.stringify(id)}`), { status: 400 });
  return path.join(matchesDir(cfg), id);
}

export function matchIds(cfg) {
  const dir = matchesDir(cfg);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((d) => isMatchId(d) && fs.statSync(path.join(dir, d)).isDirectory());
}

/**
 * Where a match stands, from its files (and state.json for fetch errors):
 * failed → fetched (demo, not parsed) → parsed → partial (some clips recorded) → recorded → rendered.
 */
export function stageOf(m) {
  if (m.reel) return 'rendered';
  if (m.recording && m.recording.recorded > 0) return m.recording.recorded >= m.recording.wanted ? 'recorded' : 'partial';
  if (m.parsed) return 'parsed';
  if (m.state?.status === 'failed') return 'failed';
  if (m.demo) return 'fetched';
  return m.state?.status === 'started' ? 'fetching' : 'empty';
}

/** One match, summarised for the list. With `clips`, every clip too (for the match's page). */
export function matchSummary(cfg, state, id, { clips = false } = {}) {
  const dir = matchDir(cfg, id);
  const clipsPath = path.join(dir, 'clips.json');
  const st = state?.match(id) ?? null;
  let plan = null;
  let planError = null;
  if (fs.existsSync(clipsPath)) {
    try {
      plan = readPlan(clipsPath, cfg);
    } catch (err) {
      planError = err.message;
    }
  }
  const recordingDir = path.join(dir, 'recording');
  const recording = readJson(path.join(recordingDir, 'recording.json'));
  const recorded = new Set(
    (recording?.clips ?? []).filter((r) => r.video && fs.existsSync(path.join(recordingDir, r.video))).map((r) => r.index),
  );
  const live = plan?.clips.filter((c) => !isSkipped(c)) ?? [];

  const m = {
    id,
    map: plan?.map ?? st?.map ?? null,
    matchTime: plan?.matchTime ?? st?.matchTime ?? null,
    shareCode: plan?.shareCode ?? st?.shareCode ?? null,
    player: plan?.player?.name ?? null,
    summary: plan
      ? {
          rounds: plan.summary.rounds,
          kills: plan.summary.kills,
          headshots: plan.summary.headshots,
          clips: plan.clips.length,
          highlights: plan.clips.filter((c) => c.highlight).length,
          skipped: plan.clips.length - live.length,
          reelSeconds: plan.summary.reelSeconds,
        }
      : null,
    parsed: Boolean(plan),
    planError,
    demo: fileInfo(path.join(dir, 'match.dem')),
    recording: fs.existsSync(recordingDir)
      ? {
          recorded: live.filter((c) => recorded.has(c.index)).length,
          wanted: live.length,
          highlights: live.filter((c) => c.highlight && recorded.has(c.index)).length,
          ...fileInfo(recordingDir),
        }
      : null,
    reel: fileInfo(path.join(dir, 'reel.mp4')),
    reelBest: fileInfo(path.join(dir, 'reel-best.mp4')),
    timeline: fs.existsSync(path.join(dir, 'timeline.json')),
    cinematics: findCinematics(path.join(dir, 'cinematics')).byClip.size,
    state: st ? { status: st.status ?? null, error: st.error ?? null, updatedAt: st.updatedAt ?? null } : null,
    bytes: sizeOf(dir),
  };
  m.stage = stageOf(m);
  if (clips && plan) {
    const recs = new Map((recording?.clips ?? []).map((r) => [r.index, r]));
    m.clips = plan.clips.map((c) => ({
      index: c.index,
      round: c.round,
      score: c.score,
      highlight: Boolean(c.highlight),
      skip: isSkipped(c),
      tags: c.tags,
      kills: c.kills.length,
      durationSeconds: c.durationSeconds,
      reasons: (c.reasons ?? []).map((r) => `${r.points > 0 ? '+' : ''}${r.points} ${r.why}`),
      recorded: recorded.has(c.index),
      video: recorded.has(c.index) ? `recording/${recs.get(c.index).video}` : null,
    }));
  }
  return m;
}

export function listMatches(cfg, state) {
  const list = matchIds(cfg).map((id) => matchSummary(cfg, state, id));
  const when = (m) => (m.matchTime ? Date.parse(m.matchTime) : Date.parse(m.state?.updatedAt ?? '') || 0);
  return list.sort((a, b) => when(b) - when(a) || b.id.localeCompare(a.id));
}

/** What deleting `what` (match | recording | demo | reel) of a match removes. */
export function deletePlan(cfg, id, what) {
  const dir = matchDir(cfg, id);
  if (!fs.existsSync(dir)) throw Object.assign(new Error(`No match ${id}`), { status: 404 });
  const paths = {
    match: [dir],
    recording: [path.join(dir, 'recording')],
    demo: [path.join(dir, 'match.dem'), path.join(dir, 'match.dem.part')],
    reel: [path.join(dir, 'reel.mp4'), path.join(dir, 'reel-best.mp4')],
  }[what];
  if (!paths) throw Object.assign(new Error(`Can't delete "${what}": use match, recording, demo or reel.`), { status: 400 });
  const items = paths.filter((p) => fs.existsSync(p)).map((p) => ({ path: p, name: path.relative(cfg.dataDir, p), bytes: sizeOf(p) }));
  return { id, what, items, bytes: items.reduce((s, it) => s + it.bytes, 0) };
}

export async function applyDelete(cfg, state, plan) {
  const failed = [];
  let freed = 0;
  for (const it of plan.items) {
    if (await removeWithRetry(it.path, { attempts: 3, delayMs: 300 })) freed += it.bytes;
    else failed.push(it.name);
  }
  if (state?.match(plan.id) && !failed.length) {
    const patch = { cleanedAt: new Date().toISOString() };
    if (plan.what === 'match') patch.status = 'deleted';
    if (plan.what === 'demo') patch.demoDeleted = true;
    if (plan.what === 'recording') patch.clipsDeleted = true;
    state.updateMatch(plan.id, patch);
  }
  return { freed, failed };
}

/** The frag movies in data/fragmovies, newest first. */
export function listFragMovies(cfg) {
  const dir = path.join(cfg.dataDir, 'fragmovies');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.mp4$/i.test(f))
    .map((f) => ({ name: f, ...fileInfo(path.join(dir, f)) }))
    .sort((a, b) => b.mtime.localeCompare(a.mtime));
}
