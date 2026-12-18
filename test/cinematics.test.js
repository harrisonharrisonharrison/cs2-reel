// Cinematics: found by name, put around their clips, and shortened only in the middle.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { findCinematics, withCinematics } from '../src/cinematics.js';
import { buildReel, cinematicGraph } from '../src/record/reel.js';
import { DEFAULT_MUSIC, planSync } from '../src/music.js';

const FPS = 30;
const touch = (dir, names) => names.forEach((n) => fs.writeFileSync(path.join(dir, n), ''));

// one value per frame (the mean of a 1x1 scale), in RGB
function frames(file, fps = FPS) {
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `fps=${fps},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  return Array.from({ length: rgb.length / 3 }, (_, i) => [...rgb.subarray(i * 3, i * 3 + 3)]);
}
const colorOf = ([r, g, b]) => {
  if (r < 40 && g < 40 && b < 40) return 'black';
  if (r > 180 && g > 180 && b < 80) return 'yellow';
  if (r > 180 && g < 80 && b < 80) return 'red';
  if (r < 80 && g > 100 && b < 80) return 'green';
  if (r < 80 && g < 80 && b > 180) return 'blue';
  return 'mixed';
};
// a video of solid colors, one after another: [[color, seconds], ...]
function colors(file, parts, { sound = false } = {}) {
  const inputs = parts.flatMap(([c, d]) => ['-f', 'lavfi', '-i', `color=c=${c}:s=160x90:r=${FPS}:d=${d}`]);
  const total = parts.reduce((s, [, d]) => s + d, 0);
  const audio = sound ? ['-f', 'lavfi', '-t', String(total), '-i', 'sine=f=440:r=48000'] : [];
  const concat = `${parts.map((_, i) => `[${i}:v]`).join('')}concat=n=${parts.length}:v=1:a=0[v]`;
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...inputs, ...audio, '-filter_complex', concat, '-map', '[v]',
    ...(sound ? ['-map', `${parts.length}:a`, '-c:a', 'aac'] : []), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
}

test('cinematics are found by name: clip number, before or after, then their order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-cine-'));
  try {
    touch(dir, ['clip07-after.mp4', 'clip7-before-2.mov', 'clip07-before.mp4', 'Clip_12_AFTER.mkv', 'clip 3 before 10.mp4', 'clip 3 before 2.mp4',
      'intro.mp4', 'clip07.mp4', 'notes.txt']);
    const { byClip, ignored } = findCinematics(dir);
    const names = (xs) => xs.map((f) => path.basename(f));
    assert.deepEqual([...byClip.keys()], [3, 7, 12]);
    assert.deepEqual(names(byClip.get(7).before), ['clip07-before.mp4', 'clip7-before-2.mov']);
    assert.deepEqual(names(byClip.get(7).after), ['clip07-after.mp4']);
    assert.deepEqual(names(byClip.get(3).before), ['clip 3 before 2.mp4', 'clip 3 before 10.mp4'], 'ordered by number, not by name');
    assert.deepEqual(names(byClip.get(12).after), ['Clip_12_AFTER.mkv']);
    assert.deepEqual(ignored.sort(), ['clip07.mp4', 'intro.mp4'], 'videos that miss the scheme are reported; other files are not');
    assert.deepEqual(findCinematics(path.join(dir, 'nope')).byClip.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('each clip gets its cinematics around it, joined without fades inside the group', () => {
  const found = { byClip: new Map([[2, { before: ['/c/clip02-before.mp4'], after: ['/c/clip02-after.mp4', '/c/clip02-after-2.mp4'] }], [9, { before: ['/c/clip09-before.mp4'], after: [] }]]), ignored: [] };
  const { segments, used, unused } = withCinematics([{ index: 1, video: 'a' }, { index: 2, video: 'b' }, { index: 3, video: 'c' }], found, { cinematicKeepStartSeconds: 0.5 });
  assert.deepEqual(segments.map((s) => s.cinematic ? `${s.cinematic.side}:${s.cinematic.name}` : s.video),
    ['a', 'before:clip02-before.mp4', 'b', 'after:clip02-after.mp4', 'after:clip02-after-2.mp4', 'c']);
  assert.deepEqual(segments.map((s) => [Boolean(s.seamlessIn), Boolean(s.seamlessOut)]),
    [[false, false], [false, true], [true, true], [true, true], [true, false], [false, false]]);
  assert.equal(segments[1].cinematic.keepStart, 0.5);
  assert.equal(segments[1].cinematic.keepEnd, 1);
  assert.equal(used, 3);
  assert.deepEqual(unused, ['clip09-before.mp4 (clip 9)']);
});

test('the music sync only cuts the middle of a cinematic, never its start or end', () => {
  const b = [];
  for (let t = 0.25; t < 120; t += 0.5) b.push(+t.toFixed(3));
  const beats = { version: 1, duration: 120, tempo: 120, beats: b, strength: b.map(() => 0.5), downbeats: b.filter((_, i) => i % 4 === 0), accents: [], drops: [30.25] };
  const cine = (d) => ({ duration: d, slow: [], kills: [], syncKills: [], keyKill: null, score: 0, cinematic: { keepStart: 1, keepEnd: 1 } });
  let cutMoreThanClipsMay = false;
  for (const d of [2.5, 4, 6, 9, 12.3]) {
    // the clip after the cinematic starts with a camera move, so its start can't be trimmed
    const segs = [{ duration: 8, slow: [], kills: [5], keyKill: 5, score: 10 }, cine(d), { duration: 8, slow: [], kills: [5], keyKill: 5, score: 10, protectStart: true }];
    const plan = planSync(segs, beats, { music: { ...DEFAULT_MUSIC, startOnDownbeat: false }, fps: FPS });
    const c = plan.segments[1];
    assert.equal(c.trimStart, 0, `${d}s: the start plays`);
    assert.ok(c.trimEnd <= d - 2 + 1e-6, `${d}s: at most the middle is cut (${c.trimEnd})`);
    assert.equal(c.synced, null);
    if (c.trimEnd > DEFAULT_MUSIC.maxTrimSeconds) cutMoreThanClipsMay = true;
  }
  assert.ok(cutMoreThanClipsMay, 'a long middle may be cut by more than maxTrimSeconds');

  // reel.cinematicMaxCutSeconds limits it
  const segs = [{ duration: 8, slow: [], kills: [5], keyKill: 5, score: 10 }, { ...cine(9), cinematic: { keepStart: 1, keepEnd: 1, maxCut: 1.5 } }, { duration: 8, slow: [], kills: [5], keyKill: 5, score: 10, protectStart: true }];
  const plan = planSync(segs, beats, { music: { ...DEFAULT_MUSIC, startOnDownbeat: false }, fps: FPS });
  assert.ok(plan.segments[1].trimEnd <= 1.5 + 1e-6, `capped: ${plan.segments[1].trimEnd}`);
});

test('cutting the middle keeps the first and last second, with a crossfade over the cut', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-cine-'));
  try {
    const src = path.join(dir, 'in.mp4');
    colors(src, [['red', 1], ['green', 4], ['blue', 1]], { sound: true });
    const { graph, crossfade } = cinematicGraph({ duration: 6, cut: 3, keepStart: 1, keepEnd: 1, crossfade: 0.25, fps: FPS, audioIn: '[0:a]' });
    assert.equal(crossfade, 0.25);
    const out = path.join(dir, 'out.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-filter_complex', graph.join(';'), '-map', '[vfx]', '-map', '[afx]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out]);
    const f = frames(out).map(colorOf);
    assert.ok(Math.abs(f.length - 3 * FPS) <= 1, `3 s left: ${f.length} frames`);
    assert.ok(f.slice(0, FPS - 1).every((c) => c === 'red'), 'the first second plays untouched');
    assert.ok(f.slice(-FPS + 1).every((c) => c === 'blue'), 'the last second plays untouched');
    assert.ok(f.includes('green'), 'some of the middle is left');
    const audio = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]));
    assert.ok(Math.abs(audio - 3) < 0.1, `the sound is cut the same way: ${audio}s`);

    // nothing to cut: the graph passes it through
    assert.deepEqual(cinematicGraph({ duration: 6, cut: 0, fps: FPS }).graph, ['[0:v]null[vfx]', '[1:a]aresample=48000[afx]']);
    // all of the middle cut: a straight cut, since there's nothing left to crossfade
    assert.equal(cinematicGraph({ duration: 6, cut: 4, fps: FPS }).crossfade, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a reel plays the cinematics around their clip and starts with a fade in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-cine-'));
  try {
    const rec = path.join(dir, 'recording');
    const cin = path.join(dir, 'cinematics');
    fs.mkdirSync(rec);
    fs.mkdirSync(cin);
    colors(path.join(rec, 'clip_01.mp4'), [['red', 1.5]]);
    colors(path.join(rec, 'clip_02.mp4'), [['green', 1.5]]);
    colors(path.join(cin, 'clip02-before.mp4'), [['yellow', 1.5]], { sound: true });
    colors(path.join(cin, 'clip02-after.mp4'), [['blue', 1.5]]);
    colors(path.join(cin, 'clip05-after.mp4'), [['blue', 1]]);
    const reel = { ...loadConfig(path.join(dir, 'none.json')).reel, width: 160, height: 90, fps: FPS, preset: 'ultrafast', titleCard: false, labels: false,
      fadeSeconds: 0.25, startFadeSeconds: 0.5, endHoldSeconds: 0, endFadeSeconds: 0.25, look: false };
    const clip = (index) => ({ index, round: index, kills: [{}], tags: [] });
    const plan = { player: { name: 'x' }, map: 'de_x', summary: {}, clips: [clip(1), clip(2)] };
    const recording = { clips: [1, 2].map((index) => ({ index, video: `clip_0${index}.mp4`, audio: null })) };
    const lines = [];
    const out = path.join(dir, 'reel.mp4');
    const { seconds } = await buildReel(plan, recording, { recordingDir: rec, cinematicsDir: cin, out, reel, log: (l) => lines.push(l) });
    assert.ok(Math.abs(seconds - 6) < 0.1, `four parts of 1.5 s: ${seconds}s`);

    const raw = frames(out);
    const f = raw.map(colorOf);
    const at = (t) => f[Math.round(t * FPS)];
    assert.equal(at(0), 'black', 'fades in from black');
    assert.equal(at(1), 'red');
    assert.equal(at(2.25), 'yellow');
    assert.equal(at(3.75), 'green');
    assert.equal(at(5.25), 'blue');
    // inside clip 2's group the cuts are straight: no dip to black around them
    for (const t of [3, 4.5]) {
      assert.ok([-2, -1, 1, 2].every((k) => f[t * FPS + k] !== 'black'), `no fade at ${t}s`);
    }
    assert.ok(raw[Math.round(1.5 * FPS) - 1][0] < 80, 'clip 1 fades out as usual');
    assert.ok(lines.some((l) => /cinematics: 2 put around their clips/.test(l)));
    assert.ok(lines.some((l) => /not used.*clip05-after\.mp4 \(clip 5\)/.test(l)));
    assert.ok(lines.some((l) => /cinematic clip02-before\.mp4, before clip #2/.test(l)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
