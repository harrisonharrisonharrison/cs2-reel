import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { blendFrames, effectsGraph, pieces, slowRanges } from '../src/record/effects.js';
import { buildVideo } from '../src/record/reel.js';

const effects = loadConfig('none.json').effects;
const k = (tick, extra = {}, context = {}) => ({ tick, victimSteamId: `v${tick}`, weapon: 'ak47', headshot: false, ...extra, context });

test('slow motion only around flicks and one taps', () => {
  const clip = {
    startTick: 1000,
    kills: [
      k(1256, {}, { flickDegrees: 50 }), // flick, 4 s in
      k(1400, { headshot: true }, { shots: 3 }), // a spray headshot: normal speed
      k(1600, { headshot: true }, { shots: 1 }), // one tap, 9.4 s in
    ],
  };
  assert.deepEqual(slowRanges(clip, { startedAtTick: 1000, tickRate: 64, effects }), [
    { start: 3.6, end: 4.3 },
    { start: 9.375 - 0.4, end: 9.375 + 0.3 },
  ]);
  assert.deepEqual(slowRanges(clip, { startedAtTick: 1000, tickRate: 64, effects: { ...effects, slowMotion: false } }), []);
  assert.deepEqual(slowRanges(clip, { startedAtTick: 1000, tickRate: 64, effects: { ...effects, slowMotionTags: ['JUMPSHOT'] } }), []);
});

test('kills close together share one slow stretch', () => {
  const clip = { startTick: 0, kills: [k(64, {}, { flickDegrees: 80 }), k(96, {}, { flickDegrees: 40 })] };
  assert.deepEqual(slowRanges(clip, { startedAtTick: 0, tickRate: 64, effects }), [{ start: 0.6, end: 1.8 }]);
});

test('pieces and lengths', () => {
  assert.deepEqual(pieces(5, [{ start: 1, end: 2 }]), [
    { start: 0, end: 1, slow: false },
    { start: 1, end: 2, slow: true },
    { start: 2, end: 5, slow: false },
  ]);
  assert.equal(effectsGraph({ duration: 5, ranges: [{ start: 1, end: 2 }], captureFps: 240, outputFps: 60, speed: 0.25 }).outDuration, 8);
  assert.equal(blendFrames(240, 60), 4);
  assert.equal(blendFrames(60, 60), 1);
  const plain = effectsGraph({ duration: 3, captureFps: 60, outputFps: 60 }).graph.join(';');
  assert.ok(!plain.includes('tmix') && !plain.includes('split'), 'nothing to do at 60 fps without slow motion');
});

// A white bar crossing a black frame at 240 fps: blur shows up as greys between the two.
function greyPixels(file, atSeconds) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(atSeconds), '-i', file, '-frames:v', '1', '-vf', 'format=gray', '-f', 'rawvideo', '-']);
  return [...raw].filter((v) => v > 40 && v < 215).length;
}

async function render(fx, slow) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-fx-'));
  const clip = path.join(tmp, 'clip.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=240:d=2', '-f', 'lavfi', '-i', 'color=white:s=16x180:r=240:d=2',
    '-filter_complex', "[0][1]overlay=x='t*600':y=0", '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p', clip]);
  const reel = { ...loadConfig('none.json').reel, width: 320, height: 180, fps: 60, preset: 'ultrafast', crf: 0, titleCard: false, labels: false, fadeSeconds: 0, startFadeSeconds: 0, endHoldSeconds: 0, endFadeSeconds: 0, look: false };
  const out = path.join(tmp, 'out.mp4');
  const r = await buildVideo({ title: null, segments: [{ video: clip, audio: null, captureFps: 240, slow }], workDir: path.join(tmp, 'w'), out, reel, effects: fx, log: () => {} });
  return { tmp, out, r };
}

test('motion blur blends the extra frames; slow motion stays sharp and stretches the clip', async () => {
  const blurred = await render({ ...effects, motionBlur: true }, [{ start: 1, end: 1.5 }]);
  const sharp = await render({ ...effects, motionBlur: false }, []);
  try {
    // 2 s, of which 0.5 s at 0.25× → 1.5 + 2 = 3.5 s
    assert.ok(Math.abs(blurred.r.seconds - 3.5) < 0.05, `${blurred.r.seconds}s`);
    const fps = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', blurred.out]).toString().trim();
    assert.equal(fps, '60/1');
    assert.ok(greyPixels(blurred.out, 0.5) > 500, 'normal speed is blurred');
    assert.ok(greyPixels(blurred.out, 2.0) < 200, 'slow motion is sharp (one recorded frame per reel frame)');
    assert.ok(greyPixels(sharp.out, 0.5) < 200, 'no blur when it is off');
    assert.ok(Math.abs(sharp.r.seconds - 2) < 0.05);
  } finally {
    fs.rmSync(blurred.tmp, { recursive: true, force: true });
    fs.rmSync(sharp.tmp, { recursive: true, force: true });
  }
});

test('the bullet cam is slowed down even with slow motion off, merged with kill windows', () => {
  const clip = { startTick: 1000, kills: [] };
  const camera = { slow: [{ startTick: 1064, endTick: 1096 }] };
  const off = { slowMotion: false, slowMotionTags: [] };
  assert.deepEqual(slowRanges(clip, { startedAtTick: 1000, effects: off, camera }), [{ start: 1, end: 1.5 }]);
  assert.deepEqual(slowRanges(clip, { startedAtTick: 1000, effects: off }), []);
  // recording started early for a lead-in: times count from the recording's first tick
  assert.deepEqual(slowRanges(clip, { startedAtTick: 936, effects: off, camera }), [{ start: 2, end: 2.5 }]);
});
