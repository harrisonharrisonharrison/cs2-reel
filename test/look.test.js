// The color grade (src/record/look.js): the LUT it bakes, a .cube of your own, and the reel with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { buildVideo } from '../src/record/reel.js';
import { LOOKS, blendCube, cubeFor, grade, lookCube, lookFilters, readCube, resolveLook } from '../src/record/look.js';

const near = (a, b, eps = 1e-6) => a.every((v, i) => Math.abs(v - b[i]) < eps);

test('the fragmovie grade: more contrast and color, teal shadows, warm highlights', () => {
  const look = LOOKS.fragmovie;
  const dark = grade([0.12, 0.12, 0.12], look);
  const light = grade([0.85, 0.85, 0.85], look);
  assert.ok(dark[2] > dark[0], 'grey shadows lean blue');
  assert.ok(light[0] > light[2], 'grey highlights lean warm');
  const mid = grade([0.6, 0.35, 0.3], look);
  const sat = (c) => (Math.max(...c) - Math.min(...c)) / Math.max(...c);
  assert.ok(sat(mid) > sat([0.6, 0.35, 0.3]), 'more color');
  assert.ok(grade([0.25, 0.25, 0.25], look)[1] < 0.25 && grade([0.8, 0.8, 0.8], look)[1] > 0.75, 'an S-curve');
  for (const c of [[0, 0, 0], [1, 1, 1], [1, 0, 0], [0, 0, 1]]) assert.ok(grade(c, look).every((v) => v >= 0 && v <= 1));
});

test('a baked LUT is a valid .cube; strength 0 changes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-look-'));
  try {
    const file = path.join(dir, 'x.cube');
    fs.writeFileSync(file, lookCube(LOOKS.fragmovie, { size: 9 }));
    const cube = readCube(file);
    assert.equal(cube.size, 9);
    assert.equal(cube.data.length, 729);
    assert.ok(near(cube.data.at(-1), grade([1, 1, 1], LOOKS.fragmovie), 1e-5), 'last row is white, graded');
    assert.ok(near(cube.data[1], grade([1 / 8, 0, 0], LOOKS.fragmovie), 1e-5), 'red changes fastest');
    fs.writeFileSync(file, lookCube(LOOKS.fragmovie, { size: 9, strength: 0 }));
    assert.ok(readCube(file).data.every((c, i) => near(c, [(i % 9) / 8, (Math.floor(i / 9) % 9) / 8, Math.floor(i / 81) / 8], 1e-6)));
    // ffmpeg reads it
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=32x32:d=0.1', '-vf', 'lut3d=file=x.cube', '-f', 'null', '-'], { cwd: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a .cube of your own is used, at lookStrength, in its own domain; bad ones are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-lut-'));
  try {
    // an inverting LUT, size 2, with a 0..255 domain
    const own = path.join(dir, 'invert.cube');
    fs.writeFileSync(own, ['# a comment', 'TITLE "invert"', 'LUT_3D_SIZE 2', 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 255 255 255',
      ...[0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => [r, g, b].map((v) => 255 * (1 - v)).join(' '))))].join('\n'));
    const half = path.join(dir, 'half.cube');
    fs.writeFileSync(half, cubeFor({ look: own, lookStrength: 0.5 }));
    assert.ok(readCube(half).data.every((c) => near(c, [0.5, 0.5, 0.5])), 'halfway to inverted is grey');
    assert.deepEqual(lookFilters({ look: own }), ['lut3d=file=look.cube:interp=tetrahedral'], 'your LUT alone: no vignette or sharpening unless asked');
    assert.equal(lookFilters({ look: own, vignette: 0.3 }).length, 2);

    fs.writeFileSync(path.join(dir, 'short.cube'), 'LUT_3D_SIZE 2\n0 0 0\n');
    assert.throws(() => readCube(path.join(dir, 'short.cube')), /doesn't look like a 3D .cube/);
    fs.writeFileSync(path.join(dir, 'oned.cube'), 'LUT_1D_SIZE 2\n0 0 0\n1 1 1\n');
    assert.throws(() => readCube(path.join(dir, 'oned.cube')), /1D LUT/);
    assert.throws(() => resolveLook({ look: 'sepia' }), /use "fragmovie"/);
    assert.throws(() => resolveLook({ look: path.join(dir, 'nope.cube') }), /no LUT file/);
    assert.equal(resolveLook({ look: false }), null);
    assert.deepEqual(lookFilters({ look: false }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the reel is graded, while the flash on top stays ungraded white', { timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-graded-'));
  try {
    const cfg = loadConfig(path.join(tmp, 'none.json'));
    const FPS = 30;
    const base = { ...cfg.reel, width: 160, height: 90, fps: FPS, preset: 'ultrafast', crf: 0, titleCard: false, labels: false, fadeSeconds: 0, startFadeSeconds: 0, endHoldSeconds: 0, endFadeSeconds: 0 };
    const video = path.join(tmp, 'c.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x5a7a96:s=160x90:r=60:d=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', video]);
    const b = [];
    for (let t = 0.25; t < 30; t += 0.5) b.push(t);
    const beats = { duration: 30, tempo: 120, beats: b, strength: b.map(() => 0.5), downbeats: b.filter((_, i) => i % 4 === 0), accents: [], drops: [2.25], dropStrength: [1] };
    const song = path.join(tmp, 's.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=220:d=30', song]);
    const centre = async (reel, name) => {
      const out = path.join(tmp, name);
      const r = await buildVideo({
        title: null, segments: [{ video, audio: null, label: null, captureFps: 60, slow: [], sync: { kills: [2.25], syncKills: [2.25], keyKill: 2.25, score: 10 } }],
        workDir: path.join(tmp, `w-${name}`), out, reel, effects: { ...cfg.effects, motionBlur: false },
        music: { song, beats, settings: { offsetSeconds: 0, startOnDownbeat: false } }, log: () => {},
      });
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-vf', 'crop=8:8:76:40', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      const frame = (f) => [0, 1, 2].map((c) => raw[f * 192 + 27 * 3 + c]);
      return { r, frame };
    };
    const plain = await centre({ ...base, look: false }, 'plain.mp4');
    const graded = await centre({ ...base, look: 'fragmovie' }, 'graded.mp4');
    const before = plain.frame(10);
    const after = graded.frame(10);
    assert.ok(after.some((v, i) => Math.abs(v - before[i]) > 8), `graded: ${before} → ${after}`);
    const sat = (c) => (Math.max(...c) - Math.min(...c)) / Math.max(...c);
    assert.ok(sat(after) > sat(before), 'more color');
    const kill = Math.round(graded.r.music.kills[0].kill * FPS);
    // the drop flash is 70% white over the graded picture: drawn on top, not graded itself
    // (drawbox blends in YUV, so compare brightness: 70% of the way from the picture to white)
    const flash = graded.frame(kill);
    const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    assert.ok(Math.abs(luma(flash) - (luma(after) + 0.7 * (255 - luma(after)))) < 8, `flash ${flash} over ${after}`);
    assert.ok(Math.abs(flash[0] - flash[2]) < 12, 'and not tinted warm like the graded highlights');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
