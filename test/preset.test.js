import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { outBetween } from '../src/music.js';
import { planPreset, shareOut, sourceAt } from '../src/presetSync.js';
import { cleanPreset, movieStore, presetStore } from '../src/presets.js';
import { loadConfig } from '../src/config.js';
import { buildFragMovie } from '../src/fragmovie.js';
import { editClip, reelTarget } from '../src/record/render.js';
import { keepChoices } from '../src/pipeline.js';

const FPS = 60;
// 120 BPM: a beat every 0.5 s, a bar every 2 s
const beats = { duration: 120, beats: Array.from({ length: 240 }, (_, i) => i * 0.5), downbeats: Array.from({ length: 60 }, (_, i) => i * 2), drops: [16], tempo: 120 };
let next = 0;
/** A clip with 4 s before its first kill and 2 s after its last. */
const clip = (times = [4], { score = 5, important = [], slow = [], id = `c${next++}` } = {}) => ({
  duration: times.at(-1) + 2, slow, score, keyKill: times.at(-1), syncKills: [...new Set([times[0], times.at(-1)])],
  kills: times.map((t, i) => ({ t, id: `${id}:${i}`, important: important.includes(i) })),
});
const marks = (...list) => ({ start: null, end: null, marks: list.map((m) => (typeof m === 'number' ? { time: m, important: false } : { time: m[0], important: true })) });

/** Checks what has to hold for any plan, and returns it. */
function check(clips, preset, opts = {}) {
  const startAt = opts.startAt ?? 2.5;
  const p = planPreset(clips, preset, { fps: FPS, speed: 0.25, beats, startAt, ...opts });
  let frame = Math.round(startAt * FPS);
  for (const s of p.shots) {
    assert.equal(s.startFrame, frame, 'shots follow each other with no hole');
    frame += s.frames;
    if (s.cinematic) continue;
    const c = clips[s.clip];
    assert.ok(s.trimStart >= 0 && s.trimEnd >= 0);
    const out = outBetween(s.trimStart, c.duration - s.trimEnd, c.slow, 0.25);
    assert.ok(Math.abs(out - s.frames / FPS) < 1.5 / FPS, `footage fills the shot: ${out} for ${s.frames / FPS}`);
    if (!s.synced) continue;
    const reel = s.startFrame / FPS + outBetween(s.trimStart, s.synced.at, c.slow, 0.25);
    assert.ok(Math.abs(reel + p.offset - s.synced.beat) < 0.06, `kill at ${reel + p.offset}, mark at ${s.synced.beat}`);
  }
  // no footage is shown twice
  const shown = new Map();
  for (const s of p.shots.filter((x) => !x.cinematic)) shown.set(s.clip, [...(shown.get(s.clip) ?? []), [s.trimStart, clips[s.clip].duration - s.trimEnd]]);
  for (const list of shown.values()) {
    list.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < list.length; i++) assert.ok(list[i][0] >= list[i - 1][1] - 0.02, 'no footage twice');
  }
  return p;
}
const statuses = (p) => p.marks.map((m) => m.status);

test('shareOut: comfort goes first, then down to the minimum', () => {
  const two = [{ min: 0, pref: 1, max: 3 }, { min: 1, pref: 2, max: 2 }];
  assert.deepEqual(shareOut(two, 9), [3, 2]);
  assert.deepEqual(shareOut(two, 4), [2, 2]);
  assert.deepEqual(shareOut(two, 2), [0.5, 1.5]);
  assert.equal(shareOut(two, 0.9), null);
});

test('sourceAt undoes outBetween, through slow motion', () => {
  const slow = [{ start: 2, end: 2.7 }];
  for (const out of [0.1, 1, 2.5, 4]) {
    assert.ok(Math.abs(outBetween(sourceAt(4, out, slow, 0.25, -1), 4, slow, 0.25) - out) < 1e-6);
    assert.ok(Math.abs(outBetween(1, sourceAt(1, out, slow, 0.25, 1), slow, 0.25) - out) < 1e-6);
  }
});

test('every mark gets its kill, trimming far more than the usual 2 s', () => {
  const p = check([clip(), clip(), clip(), clip()], marks(10, 11, 12.5, 17));
  assert.deepEqual(statuses(p), ['hit', 'hit', 'hit', 'hit']);
  assert.equal(p.shots.length, 4);
});

test('slow motion around a kill still lands exactly', () => {
  const p = check([clip([4], { slow: [{ start: 3.6, end: 4.3 }] }), clip([4], { slow: [{ start: 3.6, end: 4.3 }] }), clip()], marks(10, 13, 15.5));
  assert.deepEqual(statuses(p), ['hit', 'hit', 'hit']);
});

test('important kills go on important marks, and clips without a mark are left out', () => {
  const clips = [clip([4], { important: [0], score: 1 }), clip([4], { score: 9 }), clip([4], { score: 30 }), clip([4], { score: 2 })];
  const p = check(clips, marks(10, [14], 18));
  assert.equal(p.marks[1].kill, clips[0].kills[0].id);
  const used = p.shots.map((s) => s.clip).sort();
  assert.deepEqual(used, [0, 1, 2], 'the lowest score is left out');
  assert.deepEqual(statuses(p), ['hit', 'hit', 'hit']);
});

test('two important kills of one clip each get a mark', () => {
  const p = check([clip([4, 8], { important: [0, 1] }), clip()], marks([10], [13], 17));
  assert.deepEqual(statuses(p), ['hit', 'hit', 'hit']);
  assert.equal(p.shots.filter((s) => s.clip === 0).length, 2);
  assert.equal(p.shots.filter((s) => s.clip === 0 && s.first).length, 1, 'one label');
});

test('a kill swapped onto a mark by hand stays there', () => {
  const clips = [clip([4], { score: 1 }), clip([4], { score: 9 }), clip([4], { score: 8 })];
  const p = check(clips, marks(10, 14), { swaps: { 14000: clips[0].kills[0].id } });
  assert.equal(p.marks[1].kill, clips[0].kills[0].id);
  const gone = check(clips, marks(10, 14), { swaps: { 14000: 'X:1' } });
  assert.match(gone.notes.join(), /isn't in this video/);
});

test('marks that can\'t be reached say why', () => {
  const close = check([clip(), clip(), clip()], marks(10, 10.5, [10.9], 15));
  assert.deepEqual(statuses(close).filter((s) => s === 'hit').length, 3);
  assert.match(close.marks[1].why, /need 0.8s between them/);
  // 6 s of footage for a 9 s gap: the kill is early, or an extra clip plays in between
  const clips = [clip(), clip(), clip()];
  const far = check(clips, marks(10, 19));
  assert.deepEqual(statuses(far), ['hit', 'early']);
  assert.match(far.marks[1].why, /3\.0s early/);
  const filled = check(clips, marks(10, 19), { fillGaps: true });
  assert.deepEqual(statuses(filled), ['hit', 'hit']);
  assert.equal(filled.shots.length, 3);
  // more marks than kills: the last ones stay empty
  const few = check([clip(), clip()], marks(10, 14, 18, 22));
  assert.deepEqual(statuses(few), ['hit', 'hit', 'none', 'none']);
  assert.match(few.marks[3].why, /no kill left/);
  const keepsDrop = check([clip(), clip()], marks(10, 13, [15]));
  assert.deepEqual(statuses(keepsDrop), ['hit', 'none', 'hit'], 'a plain mark goes before an important one');
  assert.match(check([clip()], { ...marks(3, 9), start: 2 }).marks[0].why, /title card/);
});

test('the start and end of the song', () => {
  const p = check([clip(), clip()], { ...marks(10, 14), start: 5, end: 15 });
  assert.equal(p.offset, 5);
  assert.ok(Math.abs(p.offset + p.length - 15) < 0.02);
  const late = check([clip(), clip()], { ...marks(30, 34), start: 5 });
  assert.equal(late.offset, 30 - 2.5 - 4, 'the song starts where the first clip can');
  assert.match(late.notes.join(), /song starts at/);
  const auto = check([clip(), clip()], marks(30, 34));
  assert.ok(beats.downbeats.includes(+(auto.offset + 2.5).toFixed(3)), 'the first clip starts on a bar');
});

test('cinematics take up time between marks, and give way when there is none', () => {
  const c = () => ({ ...clip(), before: [{ duration: 5, keepStart: 1, keepEnd: 1 }] });
  const p = check([clip(), c()], marks(10, 18));
  assert.deepEqual(statuses(p), ['hit', 'hit']);
  assert.ok(p.shots.some((s) => s.cinematic));
  const tight = check([clip(), c()], marks(10, 11.5));
  assert.deepEqual(statuses(tight), ['hit', 'hit']);
  assert.ok(!tight.shots.slice(1).some((s) => s.cinematic));
  assert.match(tight.notes.join(), /No time for 1 cinematic/);
});

test('random presets and clips always give a plan that holds together', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let n = 0; n < 150; n++) {
    const clips = Array.from({ length: 1 + Math.floor(rnd() * 14) }, () => {
      const times = [1.5 + rnd() * 3];
      while (rnd() < 0.35) times.push(times.at(-1) + 0.3 + rnd() * 3);
      const k = Math.floor(rnd() * times.length);
      return clip(times, { score: Math.round(rnd() * 30), important: rnd() < 0.3 ? [k] : [], slow: rnd() < 0.3 ? [{ start: times[k] - 0.4, end: times[k] + 0.3 }] : [] });
    });
    const list = [];
    let t = 1 + rnd() * 10;
    while (t < 118 && list.length < 20) {
      list.push(rnd() < 0.3 ? [+t.toFixed(3)] : +t.toFixed(3));
      t += 0.5 * (1 + Math.floor(rnd() * 14));
    }
    check(clips, { ...marks(...list), start: rnd() < 0.3 ? 2 : null }, { fillGaps: rnd() < 0.5 });
  }
});

test('presets are checked, saved by name and found again', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-preset-'));
  try {
    const store = presetStore({ dataDir: tmp });
    store.save(cleanPreset({ name: 'Drift: night', song: 'a.mp3', marks: [{ time: 5 }, { time: 2, important: true }, { time: 5, important: true }] }));
    store.save(cleanPreset({ name: 'drift night', song: 'a.mp3', marks: [] }));
    assert.equal(store.list().length, 2, 'names that look alike as files stay apart');
    assert.deepEqual(store.find('Drift:').marks, [{ time: 2, important: true }, { time: 5, important: true }]);
    assert.throws(() => store.find('dri'), /Which beat preset/);
    assert.throws(() => store.save(cleanPreset({ name: ' ', song: 'a.mp3', marks: [] })), /name/);
    assert.throws(() => cleanPreset({ name: 'x', song: '../a.mp3', marks: [] }), /song/);
    assert.ok(fs.readdirSync(path.join(tmp, 'presets')).every((f) => /^[a-z0-9-]+\.json$/.test(f)));
  } finally {
    fs.rmSync(tmp, { recursive: true });
  }
});

test('hand-made choices survive parsing a match again', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-keep-'));
  const file = path.join(tmp, 'clips.json');
  const k = (tick) => ({ tick, victimSteamId: 'v' });
  fs.writeFileSync(file, JSON.stringify({ clips: [{ index: 1, kills: [k(1), { ...k(2), important: true }] }, { index: 2, skip: true, kills: [k(9)] }] }));
  const fresh = [{ index: 1, kills: [k(1)] }, { index: 2, kills: [k(2)] }, { index: 3, kills: [k(9)] }];
  keepChoices(file, fresh);
  assert.deepEqual(fresh.map((c) => [c.skip, c.kills[0].important]), [[undefined, undefined], [undefined, true], [true, undefined]]);
  fs.rmSync(tmp, { recursive: true });
});

test('a real frag movie: white flashes exactly where the marks are', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-pmovie-'));
  try {
    const cfg = loadConfig(path.join(tmp, 'none.json'));
    cfg.dataDir = path.join(tmp, 'data');
    cfg.music = { ...cfg.music, folder: path.join(tmp, 'music') };
    cfg.reel = { ...cfg.reel, width: 160, height: 90, fps: 30, preset: 'ultrafast', titleCard: false, labels: false, look: false, fadeSeconds: 0, startFadeSeconds: 0, loudness: null };
    const dir = path.join(cfg.dataDir, 'matches', '1');
    fs.mkdirSync(path.join(dir, 'recording'), { recursive: true });
    fs.mkdirSync(cfg.music.folder);
    const song = path.join(cfg.music.folder, 'song.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=220:d=40', song]);
    const st = fs.statSync(song);
    fs.writeFileSync(path.join(cfg.music.folder, 'song.beats.json'), JSON.stringify({ version: 2, ...beats, duration: 40, accents: [], lifts: [], source: { size: st.size, mtimeMs: Math.round(st.mtimeMs) } }));
    const recs = [];
    const clips = [1, 2, 3].map((index) => {
      const video = `clip_0${index}.mp4`;
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=30:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(dir, 'recording', video)]);
      recs.push({ index, video, startedAtTick: index * 1000, endedAtTick: index * 1000 + 384 });
      // one plain kill, 4 s in: nowhere near a highlight
      return { index, round: index, roundKills: 1, tags: [], startTick: index * 1000, endTick: index * 1000 + 384, durationSeconds: 6, kills: [{ tick: index * 1000 + 256, victimSteamId: 'v', weapon: 'm4a1' }] };
    });
    fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify({ matchId: '1', map: 'de_nuke', tickRate: 64, demo: 'match.dem', player: { name: 'T' }, summary: {}, clips }));
    fs.writeFileSync(path.join(dir, 'recording', 'recording.json'), JSON.stringify({ fps: 30, clips: recs }));
    for (const index of [1, 2, 3]) editClip('1', cfg, index, { kill: { position: 0, tick: index * 1000 + 256, important: true } });
    assert.throws(() => editClip('1', cfg, 1, { camera: 'spin' }), /unknown camera move/);

    presetStore(cfg).save(cleanPreset({ name: 'p', song: 'song.wav', start: 2, marks: [{ time: 6, important: true }, { time: 8, important: true }, { time: 9.5, important: true }] }));
    assert.equal(movieStore(cfg).list().length, 0);
    const opts = { preset: 'p', log: () => {} };
    const { plan } = await buildFragMovie(cfg, { ...opts, planOnly: true });
    assert.deepEqual(statuses(plan), ['hit', 'hit', 'hit']);
    assert.ok(!fs.existsSync(path.join(cfg.dataDir, 'fragmovies')), 'planning makes nothing');

    const flashesIn = (file) => {
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1e7 });
      return [...raw].flatMap((v, i) => (v > 120 && !(raw[i - 1] > 120) ? [i / 30] : []));
    };
    const r = await buildFragMovie(cfg, { ...opts, out: path.join(tmp, 'm.mp4') });
    const at = flashesIn(r.file);
    assert.equal(at.length, 3);
    [4, 6, 7.5].forEach((t, i) => assert.ok(Math.abs(at[i] - t) <= 1.01 / 30, `flash at ${at[i]}, mark at ${t}`));
    // the same preset on the match's own reel, as a quick preview: nothing is cleaned up after it
    fs.writeFileSync(path.join(dir, 'match.dem'), 'demo');
    const reel = await reelTarget('1', cfg, { ...opts, draft: true });
    assert.equal(path.basename(reel.file), 'reel-preview.mp4');
    assert.ok(fs.existsSync(path.join(dir, 'match.dem')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
