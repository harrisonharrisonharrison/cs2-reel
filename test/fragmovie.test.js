import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { arrangeHighlights, buildFragMovie, collectHighlights } from '../src/fragmovie.js';
import { applyCleanup, planCleanup } from '../src/cleanup.js';
import { State } from '../src/state.js';

const k = (tick, extra = {}) => ({ tick, victimSteamId: `v${tick}`, weapon: 'ak47', headshot: true, ...extra });

// Two recorded matches; clip scores come from the kills, so they're easy to predict.
function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-frag-'));
  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.dataDir = path.join(tmp, 'data');
  cfg.reel = { ...cfg.reel, width: 320, height: 180, fps: 30, preset: 'ultrafast', titleSeconds: 1 };

  const match = (id, matchTime, clips, recorded) => {
    const dir = path.join(cfg.dataDir, 'matches', id);
    fs.mkdirSync(path.join(dir, 'recording'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify({ matchId: id, map: 'de_mirage', matchTime, tickRate: 64, demo: 'match.dem', player: { name: 'Tester' }, summary: {}, clips }));
    const recs = [];
    for (const index of recorded) {
      const video = `clip_0${index}.mp4`;
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x120:r=30:d=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(dir, 'recording', video)]);
      recs.push({ index, video, audio: null });
    }
    fs.writeFileSync(path.join(dir, 'recording', 'recording.json'), JSON.stringify({ clips: recs }));
    return dir;
  };
  const clip = (index, round, kills, roundKills = kills.length) => ({ index, round, roundKills, tags: [], startTick: index * 1000, kills });

  // match A: a 4K over two clips (a highlight round) and a lone kill
  const a = match('A', '2026-12-01T20:00:00Z', [
    clip(1, 4, [k(100), k(130), k(160)], 4),
    clip(2, 4, [k(900)], 4),
    clip(3, 9, [k(5000, { headshot: false })]),
  ], [1, 2, 3]);
  // match B: a knife kill (highlight), and an ACE that wasn't recorded
  const b = match('B', '2026-12-10T20:00:00Z', [
    clip(1, 2, [k(100, { weapon: 'knife', headshot: false }), k(200)]),
    clip(2, 6, [k(300), k(330), k(360), k(390), k(420)]),
  ], [1]);
  return { tmp, cfg, a, b, done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test('collects recorded highlights and notes the unrecorded ones', () => {
  const f = fixture();
  try {
    const { items, notRecorded } = collectHighlights(f.cfg);
    assert.deepEqual(items.map((it) => `${it.matchId}:${it.clip.index}`).sort(), ['A:1', 'A:2', 'B:1']);
    assert.deepEqual(notRecorded.map((n) => `${n.matchId}:${n.clip.index}`), ['B:2']);
    assert.equal(collectHighlights(f.cfg, { sinceMs: 10 * 86_400_000, now: Date.parse('2026-12-17') }).items.length, 1, '--since');
  } finally {
    f.done();
  }
});

test('clips marked "skip" stay out of the frag movie, recorded or not', async () => {
  const { setSkip } = await import('../src/record/render.js');
  const f = fixture();
  try {
    setSkip('A', f.cfg, [1]);
    setSkip('B', f.cfg, [2]);
    const { items, notRecorded } = collectHighlights(f.cfg);
    assert.deepEqual(items.map((it) => `${it.matchId}:${it.clip.index}`).sort(), ['A:2', 'B:1']);
    assert.deepEqual(notRecorded, [], 'a skipped clip is not "missing a recording"');
  } finally {
    f.done();
  }
});

test('ordering saves the best for last, and --top keeps rounds whole', () => {
  const f = fixture();
  try {
    const { items } = collectHighlights(f.cfg);
    const scores = Object.fromEntries(items.map((it) => [`${it.matchId}:${it.clip.index}`, it.clip.score]));
    assert.ok(scores['A:1'] > scores['B:1']);
    assert.deepEqual(arrangeHighlights(items).map((it) => `${it.matchId}:${it.clip.index}`), ['B:1', 'A:1', 'A:2']);
    assert.deepEqual(arrangeHighlights(items, { order: 'date' }).map((it) => `${it.matchId}:${it.clip.index}`), ['A:1', 'A:2', 'B:1']);
    // top 1 takes the best clip's whole round: both clips of the 4K
    assert.deepEqual(arrangeHighlights(items, { top: 1 }).map((it) => `${it.matchId}:${it.clip.index}`), ['A:1', 'A:2']);
  } finally {
    f.done();
  }
});

test('builds the frag movie', async () => {
  const f = fixture();
  try {
    const out = path.join(f.tmp, 'movie.mp4');
    const r = await buildFragMovie(f.cfg, { out, log: () => {} });
    assert.equal(r.clips, 3);
    assert.ok(Math.abs(r.seconds - (1 + 3 + f.cfg.reel.endHoldSeconds)) < 0.3, `${r.seconds}s`);
    assert.ok(!fs.existsSync(path.join(f.cfg.dataDir, 'fragmovies', 'work')));
  } finally {
    f.done();
  }
});

test('cleanup --clips keeps highlight clips, unless told not to', async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.a, 'reel.mp4'), 'x');
    const state = new State(f.cfg.dataDir);
    let plan = planCleanup(f.cfg, state, { level: 'clips', matchIds: ['A'] });
    assert.deepEqual(plan.items.map((it) => path.basename(it.path)), ['clip_03.mp4']);
    await applyCleanup(plan, state, { level: 'clips' });
    const rec = JSON.parse(fs.readFileSync(path.join(f.a, 'recording', 'recording.json')));
    assert.deepEqual(rec.clips.map((c) => c.index), [1, 2], 'recording.json lists what is left');
    assert.equal(collectHighlights(f.cfg, { matchIds: ['A'] }).items.length, 2, 'the frag movie still has them');

    plan = planCleanup(f.cfg, state, { level: 'clips', matchIds: ['A'], keepHighlights: false });
    assert.deepEqual(plan.items.map((it) => path.basename(it.path)), ['recording']);
  } finally {
    f.done();
  }
});
