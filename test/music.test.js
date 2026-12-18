// Music under the reel: the sync plan (src/music.js), a kill landing on the beat in a real video,
// and the beat detector (tools/beats.py, when Python with librosa is around).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { buildVideo, masterFilter } from '../src/record/reel.js';
import { DEFAULT_MUSIC, beatTargets, findSong, flashFilters, outBetween, phraseStarts, planSync, songBeats, songOffset, syncInfo } from '../src/music.js';

const FPS = 30;
// a song at 120 BPM: beats every 0.5 s from 0.25 s, a bar every 2 s, a drop at 30.25 s
// (so 4-bar phrases start at 6.25, 14.25, 22.25, 30.25, ...)
function beats({ duration = 120 } = {}) {
  const b = [];
  for (let t = 0.25; t < duration; t += 0.5) b.push(+t.toFixed(3));
  return {
    version: 1, duration, tempo: 120, beats: b, strength: b.map(() => 0.5),
    downbeats: b.filter((_, i) => i % 4 === 0), accents: [], drops: [30.25],
  };
}
const seg = (o = {}) => ({ duration: 8, slow: [], kills: [5], keyKill: 5, score: 10, ...o });
const music = (o = {}) => ({ ...DEFAULT_MUSIC, startOnDownbeat: false, ...o });
const isBeat = (t, b, offset) => b.beats.some((x) => Math.abs(x - offset - t) < 1 / FPS);
const isPhrase = (songTime) => songTime >= 6.25 - 1e-6 && Math.abs(((songTime - 6.25) / 8) - Math.round((songTime - 6.25) / 8)) < 1e-6;
/** Where each cut between clips falls in the reel (from the frame counts). */
const cutTimes = (plan, startAt = 0) => {
  let t = startAt;
  return plan.segments.map((s) => (t += s.frames / FPS));
};

test('a kill is moved onto a phrase start by trimming the start of its clip', () => {
  const b = beats();
  const plan = planSync([seg({ duration: 9, kills: [7], keyKill: 7 })], b, { music: music(), fps: FPS });
  const [s] = plan.segments;
  assert.equal(s.synced?.kind, 'phrase');
  assert.equal(s.synced.beat, 6.25, 'the phrase start in reach');
  assert.ok(Math.abs(7 - s.trimStart - 6.25) < 1e-6, 'the kill is on it');
  assert.ok(s.trimStart <= 7 - DEFAULT_MUSIC.minLeadSeconds, 'keeping the lead-up');
  assert.equal(s.trimEnd, 0, 'the end (8.25 s) is on a beat already');
  assert.equal(s.frames, Math.round((9 - s.trimStart) * FPS));
});

test('phrase starts are every phraseBars bars, counted from the given time', () => {
  const b = beats();
  assert.deepEqual(phraseStarts(b, 30.25, 4).slice(0, 3), [6.25, 14.25, 22.25]);
  assert.deepEqual(phraseStarts(b, 30.25, 8).slice(0, 3), [14.25, 30.25, 46.25]);
  assert.deepEqual(phraseStarts(b, 2.3, 4).slice(0, 2), [2.25, 10.25], 'from the nearest bar');
  assert.deepEqual(phraseStarts(b, 0, 0), [], '0: no phrase hits');
});

test('kills land on phrase starts, at most one per phrase, skipping the ones out of reach', () => {
  const b = beats();
  const segments = Array.from({ length: 10 }, () => seg({ duration: 6, kills: [4], keyKill: 4 }));
  const plan = planSync(segments, b, { music: music(), fps: FPS });
  const hits = plan.segments.filter((s) => s.synced).map((s) => s.synced);
  assert.ok(hits.length >= 3, `${hits.length} synced`);
  for (const h of hits) assert.ok(isPhrase(h.beat), `on a phrase start: ${h.beat}`);
  assert.equal(new Set(hits.map((h) => h.beat)).size, hits.length, 'one kill per phrase');
  // and where each one lands, it really is there: count the frames of everything before it
  let t = 0;
  for (const [i, s] of plan.segments.entries()) {
    if (s.synced) assert.ok(Math.abs(t + 4 - s.trimStart - (s.synced.beat - plan.offset)) < 1 / FPS, `clip ${i}`);
    t += s.frames / FPS;
  }
});

test('every cut lands on a beat, the synced kills stay put, and no clip loses more than its slack', () => {
  const b = { ...beats(), drops: [30.25], dropStrength: [1] };
  // uneven lengths, so cuts fall between beats unless they're moved
  const segments = [6.3, 7.1, 5.9, 8.4, 6.7, 7.6, 5.2, 6.9].map((d, i) => seg({ duration: d, kills: [3.4 + (i % 3) * 0.3], keyKill: 3.4 + (i % 3) * 0.3, score: i === 4 ? 30 : 5 }));
  const plan = planSync(segments, b, { music: music({ offsetSeconds: 0 }), fps: FPS });
  assert.equal(plan.cuts, segments.length);
  // a cut stays off the beat only when reaching one would take a synced kill off its phrase
  assert.ok(plan.cutsOnBeat >= segments.length - 1, `${plan.cutsOnBeat} of ${plan.cuts}`);
  for (const [i, t] of cutTimes(plan).entries()) if (plan.segments[i].cutOnBeat) assert.ok(isBeat(t, b, plan.offset), `cut at ${t}`);
  assert.equal(plan.drops, 1);
  let t = 0;
  for (const [i, s] of plan.segments.entries()) {
    const k = segments[i].keyKill;
    if (s.synced) assert.ok(Math.abs(t + k - s.trimStart - (s.synced.beat - plan.offset)) < 1 / FPS, `clip ${i} kill`);
    assert.ok(s.trimStart <= 2 + 1 / FPS && s.trimEnd <= 2 + 1 / FPS);
    assert.ok(k - s.trimStart >= DEFAULT_MUSIC.minLeadSeconds - 1 / FPS, 'lead-up kept');
    assert.ok(segments[i].duration - s.trimEnd - k >= DEFAULT_MUSIC.minTailSeconds - 1e-6, 'tail kept');
    t += s.frames / FPS;
  }
});

test('with nothing synced, a cut moves back at most one beat; cutOn bar and false', () => {
  const b = beats();
  const segments = [6.3, 7.1, 5.9].map((d) => seg({ duration: d, kills: [2], keyKill: 2 }));
  const plan = planSync(segments, b, { music: music({ phraseBars: 0 }), fps: FPS });
  assert.equal(plan.synced, 0);
  assert.equal(plan.cutsOnBeat, 3);
  for (const s of plan.segments) assert.ok(s.trimStart + s.trimEnd <= 0.5 + 1e-6, 'at most a beat');
  const bars = planSync(segments, b, { music: music({ phraseBars: 0, cutOn: 'bar' }), fps: FPS });
  for (const t of cutTimes(bars).filter((_, i) => bars.segments[i].cutOnBeat)) assert.ok(b.downbeats.some((d) => Math.abs(d - t) < 1 / FPS), `bar cut at ${t}`);
  const off = planSync(segments, b, { music: music({ phraseBars: 0, cutOn: false }), fps: FPS });
  assert.deepEqual(off.segments.map((s) => s.trimStart + s.trimEnd), [0, 0, 0]);
});

test('the clip before gives up some of its tail when a camera lead-in has to stay whole', () => {
  const b = beats();
  // the first clip ends 3 s after its kill; the second starts with a fly-in, its kill 1.25 s
  // after the phrase start at 14.25
  const segments = [seg({ duration: 12, kills: [9], keyKill: 9, score: 0 }), seg({ duration: 6, kills: [3.5], keyKill: 3.5, protectStart: true })];
  const plan = planSync(segments, b, { music: music({ minScore: 5 }), fps: FPS });
  const [a, c] = plan.segments;
  assert.equal(a.synced, null, 'below minScore');
  assert.equal(c.trimStart, 0, 'the lead-in is untouched');
  assert.ok(c.synced, 'synced from the tail of the clip before');
  assert.ok(a.trimEnd > 0 && a.trimEnd <= 12 - 9 - DEFAULT_MUSIC.minTailSeconds + 1e-9);
  assert.ok(Math.abs(a.frames / FPS + 3.5 - 14.25) < 1 / FPS);
});

test('slow motion before the kill counts at its slowed length, and is never trimmed', () => {
  const b = beats();
  // the kill at 5.5 s comes out at 5.1 + 0.4 * 4 = 6.7 s: 0.45 s past the phrase start at 6.25
  const slow = [{ start: 5.1, end: 5.8 }];
  const plan = planSync([seg({ slow, kills: [5.5], keyKill: 5.5 })], b, { music: music(), fps: FPS, speed: 0.25 });
  const [s] = plan.segments;
  assert.ok(s.synced);
  assert.ok(s.trimStart <= 4);
  const killAt = outBetween(s.trimStart, 5.5, slow, 0.25);
  assert.ok(Math.abs(killAt - 6.25) < 1 / FPS, `kill at ${killAt}`);
  assert.ok(Math.abs(outBetween(0, 5.5, slow, 0.25) - (5.1 + 0.4 * 4)) < 1e-9);
});

test('no music, sync off, or no beat in reach: the clips stay as they are', () => {
  const b = beats();
  for (const p of [
    planSync([seg()], { beats: [] }, { music: music(), fps: FPS }),
    planSync([seg()], b, { music: music({ sync: false }), fps: FPS }),
    planSync([seg({ kills: [1.6], keyKill: 1.6 })], { ...b, beats: [1.0], downbeats: [], drops: [] }, { music: music(), fps: FPS }),
  ]) {
    assert.deepEqual(p.segments.map((s) => [s.trimStart, s.trimEnd, s.synced]), [[0, 0, null]]);
    assert.equal(p.segments[0].frames, 8 * FPS);
  }
});

test('drops first: the song starts where its drop lands on the best kill in reach', () => {
  const b = { ...beats({ duration: 120 }), drops: [40.25], dropStrength: [0.8] };
  // the 4th clip is the big one
  const segments = [6, 8, 7, 25, 9, 5, 7].map((score) => seg({ score }));
  const plan = planSync(segments, b, { music: music({ startOnDownbeat: true }), fps: FPS, startAt: 2.5 });
  const drop = plan.segments.findIndex((s) => s.synced?.kind === 'drop');
  assert.equal(drop, 3, 'the drop goes on the best clip');
  assert.equal(plan.drops, 1);
  const s = plan.segments[drop];
  assert.ok(Math.abs(s.synced.kill - (40.25 - plan.offset)) < 1e-6, 'exactly on the drop');
  assert.ok(b.downbeats.some((d) => Math.abs(d - plan.offset - 2.5) < 1e-6), 'the song still starts on a bar');
  // and the kill really is there: count the frames before it
  assert.ok(Math.abs(s.startFrame / FPS + 5 - s.trimStart - s.synced.kill) < 1e-3);
});

test('to reach a drop, dead time comes off several clips', () => {
  // song fixed to start at 0: the drop at 27.25 s needs the big clip (kill at 4*8 + 5 = 37 s
  // untrimmed) 9.75 s earlier, more than any one or two clips can give
  const b = { ...beats(), drops: [27.25], dropStrength: [1] };
  const segments = [5, 5, 5, 5, 30].map((score) => seg({ score }));
  const plan = planSync(segments, b, { music: music({ offsetSeconds: 0, phraseBars: 0 }), fps: FPS });
  assert.equal(plan.offset, 0);
  const s = plan.segments[4];
  assert.equal(s.synced?.kind, 'drop');
  assert.ok(Math.abs(s.startFrame / FPS + 5 - s.trimStart - 27.25) < 1e-3);
  const trimmed = plan.segments.filter((x) => x.trimStart > 0 || x.trimEnd > 0).length;
  assert.ok(trimmed >= 3, `${trimmed} clips trimmed`);
  // (a synced clip's start may move a fraction of a frame more, to land exactly)
  for (const x of plan.segments) assert.ok(x.trimStart <= 2 + 1 / FPS && x.trimEnd <= 2 + 1e-6, 'never more than maxTrimSeconds an end');
});

test('phrase hits between drops leave the drops on their kills', () => {
  const b = { ...beats(), drops: [30.25, 70.25], dropStrength: [0.7, 0.9] };
  const segments = Array.from({ length: 14 }, (_, i) => seg({ duration: 7, kills: [4.5], keyKill: 4.5, score: 5 + ((i * 7) % 11) }));
  const plan = planSync(segments, b, { music: music({ startOnDownbeat: true }), fps: FPS, startAt: 2.5 });
  const synced = plan.segments.filter((s) => s.synced);
  assert.equal(plan.drops, 2, 'both drops on a kill');
  assert.ok(synced.length > 2, 'and some phrase hits besides');
  for (const s of synced) assert.ok(isPhrase(s.synced.beat), `${s.synced.kind} at ${s.synced.beat} is a phrase start`);
  assert.ok(plan.cutsOnBeat >= plan.cuts - 2, `${plan.cutsOnBeat} of ${plan.cuts} cuts on the beat`);
  for (const s of synced) {
    const at = s.startFrame / FPS + 4.5 - s.trimStart;
    assert.ok(Math.abs(at - (s.synced.beat - plan.offset)) <= 0.5 / FPS + 1e-3, `${s.synced.kind} at ${at}`);
  }
});

test('beat kinds and where the song starts', () => {
  const b = beats();
  const kinds = beatTargets(b);
  assert.equal(kinds.find((k) => k.time === 30.25).kind, 'drop');
  assert.equal(kinds.find((k) => k.time === 2.25).kind, 'downbeat');
  assert.equal(kinds.find((k) => k.time === 2.75).kind, 'beat');
  assert.ok(beatTargets(b, { onlyStrongBeats: true }).every((k) => k.kind !== 'beat'));
  // a bar starts exactly when the first clip does, after a 2.5 s title
  assert.equal(songOffset(b, { offsetSeconds: 0, startOnDownbeat: true }, 2.5), 4.25 - 2.5);
  assert.equal(songOffset(b, { offsetSeconds: 10, startOnDownbeat: false }, 2.5), 10);
});

test('only the first kill, the last kill or an HE kill may land; the key kill is the slowed one of those, else the last', () => {
  const clip = { startTick: 1000, score: 12, kills: [{ tick: 1128 }, { tick: 1192 }, { tick: 1256 }] };
  const info = syncInfo(clip, { startedAtTick: 1000 });
  assert.deepEqual(info.syncKills, [2, 4], 'the middle kill plays out as it happened');
  assert.equal(info.keyKill, 4);
  assert.equal(syncInfo(clip, { startedAtTick: 1000, slow: [{ start: 1.8, end: 2.2 }] }).keyKill, 2);
  assert.equal(syncInfo(clip, { startedAtTick: 1000, slow: [{ start: 2.8, end: 3.2 }] }).keyKill, 4, 'a slowed middle kill is not a candidate');
  const he = { ...clip, kills: [clip.kills[0], { tick: 1192, weapon: 'hegrenade' }, clip.kills[2]] };
  assert.deepEqual(syncInfo(he, { startedAtTick: 1000 }).syncKills, [2, 3, 4]);
  assert.deepEqual(syncInfo({ startTick: 0, kills: [{ tick: 64 }] }, { startedAtTick: 0 }).syncKills, [1]);
  const cam = syncInfo(clip, { startedAtTick: 1000, camera: { moves: ['flyIn', 'pullOut'] } });
  assert.ok(cam.protectStart && cam.protectEnd);
});

test('a middle kill never lands on a beat, unless it is an HE kill', () => {
  // the only beat in reach is 0.25 s before the middle kill
  const b = { duration: 60, tempo: 120, beats: [3.15], strength: [0.5], downbeats: [3.15], accents: [], drops: [] };
  const base = { duration: 9, slow: [], kills: [2, 3.4, 6.5], keyKill: 6.5, score: 10 };
  const plain = planSync([{ ...base, syncKills: [2, 6.5] }], b, { music: music({ phraseBars: 1 }), fps: FPS });
  assert.equal(plain.segments[0].synced, null);
  assert.equal(plain.segments[0].trimStart, 0);
  const he = planSync([{ ...base, syncKills: [2, 3.4, 6.5] }], b, { music: music({ phraseBars: 1 }), fps: FPS });
  const [s] = he.segments;
  assert.equal(s.synced?.at, 3.4);
  assert.ok(Math.abs(3.4 - s.trimStart - 3.15) < 1 / FPS, `trims ${s.trimStart}s`);
  assert.ok(s.trimStart <= 2 - DEFAULT_MUSIC.minLeadSeconds + 1 / FPS, 'the first kill keeps its lead-up');
});

test('drops get the strong flash, other beats a short faint one', () => {
  const alphas = (f) => f.map((x) => Number(x.match(/white@([\d.]+)/)[1]));
  assert.deepEqual(alphas(flashFilters('drop', 1, 30, DEFAULT_MUSIC)), [0.7, 0.3]);
  assert.deepEqual(alphas(flashFilters('downbeat', 1, 30, DEFAULT_MUSIC)), [0.35, 0.175]);
  assert.deepEqual(alphas(flashFilters('beat', 1, 30, { ...DEFAULT_MUSIC, beatFlash: 0.4 })), [0.4, 0.2]);
  assert.match(flashFilters('beat', 1, 30, DEFAULT_MUSIC).join(), /between\(t,0\.9833,1\.0167\)/, 'one frame, on the kill');
  assert.deepEqual(flashFilters('drop', 1, 30, { ...DEFAULT_MUSIC, dropFlash: false }), []);
  assert.deepEqual(flashFilters('beat', 1, 30, { ...DEFAULT_MUSIC, beatFlash: 0 }), []);
  assert.deepEqual(flashFilters('drop', 1, 30, { ...DEFAULT_MUSIC, beatFlash: 0 }).length, 2, 'beatFlash leaves drops alone');
});

test('in the finished video, the synced kills land on the beat', { timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-music-'));
  try {
    const cfg = loadConfig(path.join(tmp, 'none.json'));
    const reel = { ...cfg.reel, width: 160, height: 90, fps: FPS, preset: 'ultrafast', titleCard: false, labels: false, fadeSeconds: 0 };
    const effects = { ...cfg.effects, motionBlur: false, slowMotion: false };
    // clips that flash white for a moment at their kill
    const kills = [5, 4.2, 6.1, 3.7, 5.5];
    const segments = kills.map((k, i) => {
      const video = path.join(tmp, `clip${i}.mp4`);
      const d = k + 3;
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=160x90:r=60:d=${d}`,
        '-vf', `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(t,${k},${k + 0.1})'`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', video]);
      return { video, audio: null, label: null, captureFps: 60, slow: [], sync: { kills: [k], keyKill: k, score: 10 } };
    });
    const song = path.join(tmp, 'song.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=220:d=60', song]);
    const b = beats({ duration: 60 });
    const out = path.join(tmp, 'out.mp4');
    const result = await buildVideo({
      title: null, segments, workDir: path.join(tmp, 'work'), out, reel, effects,
      music: { song, beats: b, settings: { ...DEFAULT_MUSIC, phraseBars: 1 } }, log: () => {},
    });
    assert.ok(result.music.synced >= 2, `${result.music.synced} synced`);

    // where the flashes are in the finished video
    const gray = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    const flashes = [];
    for (let i = 0; i < gray.length; i++) if (gray[i] > 128 && (i === 0 || gray[i - 1] <= 128)) flashes.push(i / FPS);
    assert.equal(flashes.length, kills.length);
    for (const k of result.music.kills) {
      const flash = flashes.find((f) => Math.abs(f - k.kill) <= 1.5 / FPS);
      assert.ok(flash !== undefined, `a flash at ${k.kill}s (flashes: ${flashes.join(', ')})`);
      assert.ok(Math.abs(flash - (k.beat - result.music.offset)) <= 1.5 / FPS, `kill at ${flash}s, beat at ${k.beat - result.music.offset}s`);
    }
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', out]).toString();
    assert.match(streams, /video/);
    assert.match(streams, /audio/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the finished sound is brought to the target loudness, with peaks limited and no delay', () => {
  assert.equal(masterFilter(-6.1, { loudness: -14, truePeak: -1 }), 'volume=-7.90dB,alimiter=limit=0.8414:level=0:latency=1:attack=5:release=50');
  assert.match(masterFilter(null, { loudness: -14 }), /^volume=0\.00dB,/, 'silence: no gain');
  assert.equal(masterFilter(-20, { loudness: null }), 'anull');
});

test('a loud mix comes out at -14 LUFS without clipping, in sync, and the picture fades out at the end', { timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-master-'));
  try {
    const cfg = loadConfig(path.join(tmp, 'none.json'));
    const reel = { ...cfg.reel, width: 160, height: 90, fps: FPS, preset: 'ultrafast', titleCard: false, labels: false, fadeSeconds: 0 };
    // a bright clip whose sound is a loud tone with one click at 2 s
    const video = path.join(tmp, 'c.mp4');
    const audio = path.join(tmp, 'c.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=160x90:r=60:d=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', video]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*200*t)+if(between(t,2,2.002),0.9,0)':s=48000:d=4", '-ac', '2', audio]);
    const song = path.join(tmp, 's.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=330:d=30', '-af', 'volume=8', song]);
    const out = path.join(tmp, 'o.mp4');
    const result = await buildVideo({
      title: null, segments: [{ video, audio, label: null, captureFps: 60, slow: [], sync: { kills: [], syncKills: [], keyKill: null } }],
      workDir: path.join(tmp, 'w'), out, reel, effects: { ...cfg.effects, motionBlur: false },
      music: { song, beats: beats({ duration: 30 }), settings: { ...DEFAULT_MUSIC, sync: false } }, log: () => {},
    });
    assert.ok(Math.abs(result.seconds - (4 + reel.endHoldSeconds)) < 0.05, `${result.seconds}s`);
    const err = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', out, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const lufs = Number(err.match(/I:\s+(-?[\d.]+) LUFS/)[1]);
    const peak = Number([...err.matchAll(/Peak:\s+(-?[\d.]+) dBFS/g)].at(-1)[1]);
    assert.ok(Math.abs(lufs + 14) < 1, `${lufs} LUFS`);
    assert.ok(peak <= -0.5, `true peak ${peak} dBFS`);
    // the click (game sound) is still at 2 s: mastering adds no delay
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-af', 'highpass=f=3000', '-ac', '1', '-f', 's16le', '-']);
    const s = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
    let at = 0;
    for (let i = 1; i < s.length; i++) if (Math.abs(s[i]) > Math.abs(s[at])) at = i;
    assert.ok(Math.abs(at / 48000 - 2) < 0.01, `click at ${at / 48000}s`);
    // bright through the clip, black at the very end
    const gray = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    assert.ok(gray[Math.round(2 * FPS)] > 200, 'clip untouched');
    assert.ok(gray.at(-1) < 20, `ends dark (${gray.at(-1)})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('songs are found by name, start of name, or as the only one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-songs-'));
  try {
    const m = { ...DEFAULT_MUSIC, folder: dir };
    assert.throws(() => findSong('', m), /No songs/);
    fs.writeFileSync(path.join(dir, 'Phonk Drift.mp3'), '');
    assert.equal(findSong('', m), path.join(dir, 'Phonk Drift.mp3'));
    fs.writeFileSync(path.join(dir, 'other.m4a'), '');
    assert.throws(() => findSong('', m), /Which song\?/);
    assert.equal(findSong('phonk', m), path.join(dir, 'Phonk Drift.mp3'));
    assert.equal(findSong('other.m4a', m), path.join(dir, 'other.m4a'));
    assert.throws(() => findSong('nope', m), /No song "nope"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The beat detector needs Python with librosa: set BEATS_PYTHON to one, or have python3 with it.
const python = process.env.BEATS_PYTHON || 'python3';
const hasLibrosa = spawnSync(python, ['-c', 'import librosa'], { encoding: 'utf8' }).status === 0;

test('tools/beats.py finds the beats, bars and drop of a song', { skip: !hasLibrosa && 'needs Python with librosa (BEATS_PYTHON)', timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-beats-'));
  try {
    const wav = path.join(dir, 'song.wav');
    const song = path.join(dir, 'song.mp3');
    execFileSync(python, [path.join(import.meta.dirname, 'helpers', 'gensong.py'), wav]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', wav, '-b:a', '192k', song]);
    const b = songBeats(song, { music: { ...DEFAULT_MUSIC, python }, log: () => {} });
    assert.ok(Math.abs(b.tempo - 120) < 1, `tempo ${b.tempo}`);
    const truth = (t) => Math.abs(((t - 0.3) / 0.5) - Math.round((t - 0.3) / 0.5)) * 0.5;
    assert.ok(b.beats.length > 55);
    assert.ok(b.beats.every((t) => truth(t) < 0.02), 'every beat within 20 ms');
    assert.ok(b.downbeats.every((t) => Math.abs(((t - 0.8) / 2) - Math.round((t - 0.8) / 2)) * 2 < 0.02), 'bars start on the right beat');
    assert.equal(b.steady, true, 'a steady grid');
    assert.equal(b.drops.length, 1);
    assert.ok(Math.abs(b.drops[0] - 16.8) < 0.02, `drop at ${b.drops[0]}`);
    assert.ok(b.dropStrength[0] > 0.35 && b.dropStrength[0] <= 1);
    assert.ok(Array.isArray(b.lifts));
    assert.ok(fs.existsSync(path.join(dir, 'song.beats.json')), 'cached next to the song');
    const again = songBeats(song, { music: { ...DEFAULT_MUSIC, python: 'no-such-python' }, log: () => {} });
    assert.deepEqual(again.beats, b.beats, 'the second time comes from the cache');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- pins: moments fixed onto beats by hand (the timeline) ----------
test('a pin puts a kill on the beat it names, even a plain beat', () => {
  const b = beats();
  // left alone the kill at 7 s would go to the phrase start at 6.25; pinned, it goes to 6.75
  const plan = planSync([seg({ duration: 9, kills: [7], keyKill: 7, pin: { at: 7, beat: 6.75 } })], b, { music: music(), fps: FPS });
  const [s] = plan.segments;
  assert.equal(s.synced.beat, 6.75);
  assert.equal(s.synced.pinned, true);
  assert.equal(s.synced.kind, 'beat');
  assert.ok(Math.abs(s.synced.kill - 6.75) < 1 / FPS, `kill at ${s.synced.kill}`);
  assert.deepEqual(plan.pins, [{ segment: 0, beat: 6.75, kept: true }]);
});

test('reach: how far a moment can move, from trimming everything before it to nothing', () => {
  const b = beats();
  // kill at 7 s: at most 2 s (maxTrimSeconds) comes off the start, so it can land from 5 to 7
  const plan = planSync([seg({ duration: 9, kills: [7], keyKill: 7 })], b, { music: music(), fps: FPS, reach: true });
  assert.deepEqual(plan.segments[0].reach, [{ at: 7, ranges: [[5, 7]] }]);
  // a pin out of reach is left out and said so; the clip is planned as if it weren't there
  const out = planSync([seg({ duration: 9, kills: [7], keyKill: 7, pin: { at: 7, beat: 3.25 } })], b, { music: music(), fps: FPS });
  assert.equal(out.pins[0].kept, false);
  assert.notEqual(out.segments[0].synced?.pinned, true);
});

test('pins are fixed: the clips around them only reach what keeps them in place', () => {
  const b = beats();
  const segments = [
    seg({ duration: 8, kills: [5], keyKill: 5 }),
    seg({ duration: 8, kills: [5], keyKill: 5, pin: { at: 5, beat: 11.25 } }), // 13 s untrimmed
    seg({ duration: 8, kills: [5], keyKill: 5 }),
  ];
  const plan = planSync(segments, b, { music: music(), fps: FPS, reach: true });
  assert.equal(plan.pins[0].kept, true);
  const s1 = plan.segments[1];
  assert.equal(s1.synced.beat, 11.25);
  assert.ok(Math.abs(s1.synced.kill - 11.25) < 1 / FPS);
  // 1.75 s has to come off before the pin: the first clip can only give the rest of its slack
  const [[lo0, hi0]] = plan.segments[0].reach[0].ranges;
  assert.ok(lo0 >= 3 - 1e-6 && hi0 <= 5 + 1e-6, `${lo0}-${hi0}`);
  // the third clip can't move before the pin, nor gain more than its own and the pinned clip's slack
  const [[lo2, hi2]] = plan.segments[2].reach[0].ranges;
  assert.ok(lo2 > 11.25 && hi2 <= 21 - 1.75 + 1e-6, `${lo2}-${hi2}`);
  // the pinned clip's own reach ignores its pin, so it can be dragged anywhere the others allow
  const [[lo1, hi1]] = plan.segments[1].reach[0].ranges;
  assert.ok(lo1 <= 11.25 && hi1 >= 11.25, `${lo1}-${hi1}`);
});

test('two pins in the wrong order: the later one is dropped, not the earlier', () => {
  const b = beats();
  const segments = [
    seg({ duration: 8, kills: [5], keyKill: 5, pin: { at: 5, beat: 4.25 } }),
    seg({ duration: 8, kills: [5], keyKill: 5, pin: { at: 5, beat: 3.25 } }),
  ];
  const plan = planSync(segments, b, { music: music(), fps: FPS });
  assert.deepEqual(plan.pins.map((p) => p.kept), [true, false]);
});

test('a pin decides where the song starts, and a drop still finds another kill', () => {
  const b = beats();
  // three clips; the drop at 30.25 s; pin the last clip's kill to the beat at 40.75 s
  const segments = [
    seg({ duration: 8, kills: [5], keyKill: 5, score: 20 }),
    seg({ duration: 8, kills: [5], keyKill: 5, score: 5 }),
    seg({ duration: 8, kills: [5], keyKill: 5, score: 5, pin: { at: 5, beat: 40.75 } }),
  ];
  const plan = planSync(segments, b, { music: music({ startOnDownbeat: true }), fps: FPS });
  assert.equal(plan.pins[0].kept, true);
  const s2 = plan.segments[2];
  assert.equal(s2.synced.beat, 40.75);
  assert.ok(Math.abs(s2.synced.kill + plan.offset - 40.75) < 1 / FPS, 'the kill is on the pinned beat in the song');
  assert.ok(plan.segments.slice(0, 2).every((s) => !s.synced?.pinned));
});

test('a pin can hold a moment that is not a kill', () => {
  const b = beats();
  const plan = planSync([seg({ duration: 9, kills: [7], keyKill: 7, pin: { at: 5.5, beat: 4.25 } })], b, { music: music(), fps: FPS, reach: true });
  const [s] = plan.segments;
  assert.equal(s.synced.at, 5.5);
  assert.ok(Math.abs(s.synced.kill - 4.25) < 1 / FPS);
  // 1.5 s of lead before the pinned moment is kept, like before a kill
  assert.ok(s.trimStart <= 5.5 - 1.5 + 1e-6);
  assert.deepEqual(s.reach.map((r) => r.at), [5.5, 7]);
});

test('reach with the song free to start on any bar: a first pin can go far, later ones less', () => {
  const b = beats();
  const segments = [seg({ duration: 8, kills: [5], keyKill: 5 }), seg({ duration: 8, kills: [5], keyKill: 5 })];
  const free = planSync(segments, b, { music: music({ startOnDownbeat: true }), fps: FPS, reach: true });
  const span = (r) => r.ranges.reduce((s, [a, z]) => s + z - a, 0);
  assert.ok(span(free.segments[1].reach[0]) > 60, 'the song can start on any bar, so most of it is in reach');
  // pinned: the other clip's reach is what keeps that pin, whatever bar the song starts on
  const pinned = planSync([segments[0], { ...segments[1], pin: { at: 5, beat: 40.25 } }], b, { music: music({ startOnDownbeat: true }), fps: FPS, reach: true });
  assert.equal(pinned.pins[0].kept, true);
  const r = pinned.segments[0].reach[0];
  // its kill is 8 s before the pinned one untrimmed; 2 s of its tail and 2 s of the pinned clip's
  // start can go, so it lands 4 to 8 s before the pin, wherever the song starts
  assert.deepEqual(r.ranges, [[32.25, 36.25]]);
});
