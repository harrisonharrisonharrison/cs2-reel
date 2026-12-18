// The reel step on its own: a 4:3 clip in a 16:9 reel, kept in shape or stretched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { buildReel, fitFilter } from '../src/record/reel.js';

// RGB of the first frame at (x, y): a 2x2 crop on even coordinates, since 4:2:0 video can't crop finer
function pixel(file, x, y) {
  const even = (n) => n - (n % 2);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `crop=2:2:${even(x)}:${even(y)}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  return [...raw.subarray(0, 3)];
}

async function reelOf4by3Clip(stretch) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-reel-'));
  // 4:3, solid red: anything black in the output is padding
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(tmp, 'clip_01.mp4')]);
  const reel = { ...loadConfig('none.json').reel, width: 640, height: 360, fps: 30, preset: 'ultrafast', titleCard: false, labels: false, fadeSeconds: 0, startFadeSeconds: 0, stretch, look: false };
  const plan = { player: { name: 'x' }, map: 'de_x', summary: {}, clips: [{ index: 1, round: 1, kills: [{}], tags: [] }] };
  const recording = { clips: [{ index: 1, video: 'clip_01.mp4', audio: null }] };
  const out = path.join(tmp, 'reel.mp4');
  await buildReel(plan, recording, { recordingDir: tmp, out, reel, log: () => {} });
  return { tmp, out };
}

const isRed = ([r, g, b]) => r > 200 && g < 60 && b < 60;
const isBlack = ([r, g, b]) => r < 30 && g < 30 && b < 30;

test('by default a 4:3 clip keeps its shape, with black bars', async () => {
  const { tmp, out } = await reelOf4by3Clip(false);
  try {
    assert.ok(isBlack(pixel(out, 5, 180)), 'left edge is a bar');
    assert.ok(isRed(pixel(out, 320, 180)), 'middle is the clip');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reel.stretch fills the 16:9 frame edge to edge', async () => {
  const { tmp, out } = await reelOf4by3Clip(true);
  try {
    const dims = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height,sample_aspect_ratio', '-of', 'csv=p=0', out]).toString().trim();
    assert.equal(dims, '640,360,1:1');
    for (const x of [0, 4, 320, 634, 638]) assert.ok(isRed(pixel(out, x, 180)), `pixel ${x} is the clip`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fit filters', () => {
  assert.equal(fitFilter({ width: 1920, height: 1080, fps: 60, stretch: true }), 'scale=1920:1080:flags=lanczos,setsar=1,fps=60');
  assert.match(fitFilter({ width: 1920, height: 1080, fps: 60 }), /force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080/);
});

test('reel leaves out clips marked "skip" and clips whose video is missing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-skip-'));
  try {
    // clips 1-3 are recorded; clip 2 is skipped, clip 3's video was deleted, clip 4's sound is gone
    const colors = { 1: 'red', 2: 'green', 4: 'blue' };
    for (const [i, c] of Object.entries(colors)) {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${c}:s=160x90:r=30:d=1`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(tmp, `clip_0${i}.mp4`)]);
    }
    const reel = { ...loadConfig('none.json').reel, width: 160, height: 90, fps: 30, preset: 'ultrafast', titleCard: false, labels: false, fadeSeconds: 0, startFadeSeconds: 0, endHoldSeconds: 0, endFadeSeconds: 0, look: false };
    const clip = (index, o = {}) => ({ index, round: index, kills: [{}], tags: [], ...o });
    const plan = { player: { name: 'x' }, map: 'de_x', summary: {}, clips: [clip(1), clip(2, { skip: true }), clip(3), clip(4)] };
    const recording = { clips: [1, 2, 3, 4].map((index) => ({ index, video: `clip_0${index}.mp4`, audio: index === 4 ? 'clip_04.wav' : null })) };
    const out = path.join(tmp, 'reel.mp4');
    const lines = [];
    const { seconds } = await buildReel(plan, recording, { recordingDir: tmp, out, reel, log: (l) => lines.push(l) });
    assert.ok(Math.abs(seconds - 2) < 0.1, `two clips: ${seconds}s`);
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-vf', 'fps=2,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const frames = Array.from({ length: rgb.length / 3 }, (_, i) => [...rgb.subarray(i * 3, i * 3 + 3)]);
    assert.ok(isRed(frames[0]) && frames.at(-1)[2] > 200, 'red, then blue');
    assert.ok(!frames.some(([r, g, b]) => g > 100 && r < 60 && b < 60), 'no green: the skipped clip is left out');
    assert.ok(lines.some((l) => /marked "skip".*#2/.test(l)));
    assert.ok(lines.some((l) => /video is missing.*#3/.test(l)));
    assert.ok(lines.some((l) => /no game sound.*#4/.test(l)));

    const allGone = { clips: [{ index: 3, video: 'clip_03.mp4' }] };
    await assert.rejects(buildReel(plan, allGone, { recordingDir: tmp, out, reel, log: () => {} }), /every recorded clip is skipped or missing/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('skip marks clips in clips.json, --undo clears it, and a quoted "true" is caught', async () => {
  const { setSkip, readPlan, recordTarget } = await import('../src/record/render.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-skipcmd-'));
  try {
    const file = path.join(tmp, 'm.clips.json');
    const k = { tick: 100, victim: 'v', weapon: 'ak47', headshot: true };
    const clips = [1, 2, 3].map((index) => ({ index, round: index, startTick: 0, endTick: 200, durationSeconds: 3, kills: [k], tags: [], camera: 'auto' }));
    fs.writeFileSync(file, JSON.stringify({ demo: 'gone.dem', player: { name: 'x' }, map: 'de_x', tickRate: 64, summary: {}, clips }, null, 2));
    const cfg = loadConfig(path.join(tmp, 'none.json'));
    assert.deepEqual(setSkip(file, cfg, [2, 3, 9]).changed, [2, 3]);
    assert.deepEqual(setSkip(file, cfg, [2, 9]).unknown, [9]);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.clips.map((c) => c.skip), [undefined, true, true]);
    assert.equal(saved.clips[0].camera, 'auto', 'the rest of the file is kept');
    assert.deepEqual(setSkip(file, cfg, [3], false).changed, [3]);
    assert.equal('skip' in JSON.parse(fs.readFileSync(file, 'utf8')).clips[2], false);
    // record leaves skipped clips out before anything else (here: before noticing the demo is gone)
    const lines = [];
    await assert.rejects(recordTarget(file, cfg, { log: (l) => lines.push(l) }), /demo .* is gone/);
    assert.ok(lines.some((l) => /not recording 1 clip.*#2/.test(l)));
    setSkip(file, cfg, [1, 3]);
    await assert.rejects(recordTarget(file, cfg, { log: () => {} }), /Every clip .* "skip"/);

    saved.clips[0].skip = 'true';
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.throws(() => readPlan(file, cfg), /"skip" must be true or false/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
