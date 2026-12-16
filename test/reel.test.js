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
  const reel = { ...loadConfig('none.json').reel, width: 640, height: 360, fps: 30, preset: 'ultrafast', titleCard: false, labels: false, fadeSeconds: 0, stretch };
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
