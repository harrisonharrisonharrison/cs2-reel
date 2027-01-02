// The recorder and reel builder end to end, against FakeCs2 running the real in-game agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { HlaeLink } from '../src/record/hlaeLink.js';
import { agr2Commands, formatDuration, outputsOf, quitGame, readAgr2Header, recordMatch } from '../src/record/recorder.js';
import { reelTarget, renderTarget } from '../src/record/render.js';
import { buildReel, clipLabel } from '../src/record/reel.js';
import { hlaeArgs, waitForCs2Exit } from '../src/record/launcher.js';
import { FakeCs2 } from './helpers/fakeCs2.js';

const ME = '76561197964020430';
const duration = (f) => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());

function plan(demo) {
  const clip = (index, round, startTick, endTick, tags = []) => ({
    index, round, startTick, endTick, tags, roundKills: 1,
    durationSeconds: (endTick - startTick) / 64,
    kills: [{ tick: endTick - 128, victim: 'x', weapon: 'ak47', headshot: true }],
  });
  return {
    matchId: '123',
    demo,
    map: 'de_mirage',
    tickRate: 64,
    player: { steamId: ME, name: 'Tester' },
    summary: { kills: 3, headshots: 3, rounds: 3, clips: 3 },
    // the third clip comes before the second, so the recorder has to seek backwards
    clips: [clip(1, 1, 2000, 2384, ['HS']), clip(2, 3, 30000, 30448, ['2K']), clip(3, 2, 9000, 9256)],
  };
}

test('records every clip on its ticks, then builds the reel', { timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-rec-'));
  const cs2Path = path.join(tmp, 'cs2');
  const demo = path.join(tmp, 'match.dem');
  fs.writeFileSync(demo, 'not really a demo');

  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.dataDir = path.join(tmp, 'data');
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20, output: 'video' };
  cfg.reel = { ...cfg.reel, width: 640, height: 360, fps: 30, preset: 'ultrafast' };

  const game = new FakeCs2({ csgoDir: path.join(cs2Path, 'game', 'csgo'), players: [{ index: 3, steamId: '1' }, { index: 7, steamId: ME }] });
  const link = await new HlaeLink({ port: 0 }).listen();
  const outDir = path.join(tmp, 'recording');
  const p = plan(demo);
  const stagedDir = path.join(cs2Path, 'game', 'csgo', 'cs2reel');
  fs.mkdirSync(stagedDir, { recursive: true });
  fs.writeFileSync(path.join(stagedDir, 'cs2reel_999.dem'), 'left over from a crashed run');

  try {
    const lines = [];
    const manifest = await recordMatch(p, { cfg, outDir, link, launch: (opts) => game.start(opts), log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => l.startsWith('clip 3/3 (#3, round 2')), 'progress counts this recording');
    const footage = (384 + 448 + 256) / 64;
    assert.equal(manifest.footageSeconds, footage);
    assert.ok(manifest.recordSeconds > 0 && manifest.clips.every((c) => c.recordSeconds >= 0));
    assert.ok(lines.includes(`recording 3 clips, ${formatDuration(footage)} of game time`));
    assert.match(lines.find((l) => l.startsWith('clip 1/3') && l.includes('done in')), /done in \d+s · \d+s so far · about \d+s left$/);
    assert.match(lines.find((l) => l.startsWith('clip 3/3') && l.includes('done in')), /so far$/, 'nothing left after the last clip');
    assert.match(lines.find((l) => l.startsWith('recorded ')), /^recorded 3 clips \(17s of game time\) in \d+s → /);
    assert.equal(lines.at(-1), 'quitting CS2…', 'and then the game is quit');

    assert.equal(manifest.clips.length, 3);
    for (const [i, rec] of manifest.clips.entries()) {
      const clip = p.clips[i];
      // triggers fire on the first frame at or past the tick (4 ticks a frame here)
      assert.ok(rec.startedAtTick >= clip.startTick && rec.startedAtTick < clip.startTick + 4, `start ${rec.startedAtTick}`);
      assert.ok(rec.endedAtTick >= clip.endTick && rec.endedAtTick < clip.endTick + 4, `end ${rec.endedAtTick}`);
      assert.ok(fs.existsSync(path.join(outDir, rec.video)));
      assert.ok(fs.existsSync(path.join(outDir, rec.audio)));
    }
    assert.equal(game.observed, 7, 'spectates the player');
    assert.ok(game.commands.includes('cl_draw_only_deathnotices 1'));
    const loaded = game.commands.indexOf('demo_pause'); // first pause: the demo has just loaded
    const firstRecord = game.commands.indexOf('mirv_streams record start');
    assert.ok(game.commands.slice(loaded, firstRecord).includes('demo_ui_mode 0'), 'playback bar hidden again after the demo loads');
    assert.ok(game.commands.slice(0, firstRecord).includes('r_show_build_info 0'), 'build info text hidden');
    assert.ok(game.commands.some((c) => c.startsWith('demo_gototick 8872')), 'seeks back for the earlier clip');
    assert.ok(!fs.existsSync(path.join(outDir, 'takes')), 'take folders are cleaned up');
    assert.deepEqual(game.playedDemos, [path.join(stagedDir, 'cs2reel_123.dem')], 'played the staged copy');
    assert.deepEqual(fs.readdirSync(stagedDir), [], 'staged copy and old leftovers deleted');
    assert.equal(game.quits, 1, 'quit the game after the match (so it let go of the demo)');
    assert.ok(!game.running);
    assert.ok(fs.existsSync(demo), 'the original demo is untouched');

    const reelFile = path.join(tmp, 'reel.mp4');
    const { seconds } = await buildReel(p, manifest, { recordingDir: outDir, out: reelFile, reel: cfg.reel, log: () => {} });
    const expected = cfg.reel.titleSeconds + p.clips.reduce((s, c) => s + c.durationSeconds, 0) + cfg.reel.endHoldSeconds;
    assert.ok(Math.abs(seconds - expected) < 0.5, `reel is ${seconds}s, expected about ${expected}s`);
    assert.ok(Math.abs(duration(reelFile) - seconds) < 0.01);
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'csv=p=0', reelFile]).toString();
    assert.match(streams, /video,640,360/);
    assert.match(streams, /audio/);
  } finally {
    game.stop();
    await link.close();
    if (process.env.KEEP_TEST_OUTPUT) console.log(`kept ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('labels read like the reel overlay', () => {
  assert.equal(clipLabel({ round: 7, kills: [{}, {}], tags: ['3K', 'HS'] }), 'Round 7 · 2 kills · 3K · HS');
  assert.equal(clipLabel({ round: 1, kills: [{}], tags: [] }), 'Round 1');
});

test('HLAE is started with the custom loader and the agent', () => {
  const record = loadConfig('none.json').record;
  const args = hlaeArgs(record, { agentPath: 'C:\\x\\agent.js', demoArg: 'cs2reel/cs2reel_1' });
  assert.deepEqual(args.slice(0, 3), ['-customLoader', '-noGui', '-autoStart']);
  assert.equal(args[args.indexOf('-hookDllPath') + 1], 'C:\\Program Files (x86)\\HLAE\\x64\\AfxHookSource2.dll');
  assert.match(args[args.indexOf('-programPath') + 1], /game\\bin\\win64\\cs2\.exe$/);
  const cmdLine = args[args.indexOf('-cmdLine') + 1];
  assert.match(cmdLine, /-insecure/);
  assert.match(cmdLine, /\+mirv_script_load "C:\/x\/agent\.js" \+playdemo cs2reel\/cs2reel_1$/);
});

test('recording only some clips counts them from 1', { timeout: 60_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-rec-'));
  const cs2Path = path.join(tmp, 'cs2');
  const demo = path.join(tmp, 'match.dem');
  fs.writeFileSync(demo, 'not really a demo');
  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.dataDir = path.join(tmp, 'data');
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20, output: 'video' };
  const game = new FakeCs2({ csgoDir: path.join(cs2Path, 'game', 'csgo'), players: [{ index: 7, steamId: ME }] });
  const link = await new HlaeLink({ port: 0 }).listen();
  const p = plan(demo);
  p.clips = [p.clips[2], p.clips[1]]; // e.g. only the highlights: clips #3 and #2
  const lines = [];
  try {
    const manifest = await recordMatch(p, { cfg, outDir: path.join(tmp, 'rec'), link, launch: (o) => game.start(o), log: (l) => lines.push(l) });
    const progress = lines.filter((l) => /^clip \d/.test(l) && l.endsWith('recording'));
    assert.deepEqual(progress.map((l) => l.split(' (')[0]), ['clip 1/2', 'clip 2/2']);
    assert.ok(progress[0].includes('(#3,') && progress[1].includes('(#2,'));
    assert.deepEqual(manifest.clips.map((c) => c.video), ['clip_03.mp4', 'clip_02.mp4'], 'files keep the clip number');
  } finally {
    game.stop();
    await link.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('camera moves: the agent flies the shots and hands over to first person at the eye', { timeout: 60_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-rec-'));
  const cs2Path = path.join(tmp, 'cs2');
  const demo = path.join(tmp, 'match.dem');
  fs.writeFileSync(demo, 'not really a demo');
  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.dataDir = path.join(tmp, 'data');
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20, output: 'video' };
  const game = new FakeCs2({ csgoDir: path.join(cs2Path, 'game', 'csgo'), players: [{ index: 7, steamId: ME }] });
  const link = await new HlaeLink({ port: 0 }).listen();
  const p = plan(demo);
  p.clips = [p.clips[0], p.clips[2]];
  // the fake player's eyes are at (tick, 700, 64), looking along +y (yaw 90)
  const keys = [];
  for (let t = 1888; t <= 2000; t += 2) keys.push([t, 1700 + (t - 1888) * 2, 500, 200 - (t - 1888), 30, 0]);
  const rise = [];
  for (let t = 2300; t <= 2384; t += 2) rise.push([t, t, 700, 64 + (t - 2300), 20, 90]);
  const cameras = new Map([[1, {
    recordStartTick: 1888,
    recordEndTick: 2384,
    moves: ['flyIn', 'pullOut'],
    slow: [],
    shots: [
      { move: 'flyIn', start: 1888, end: 2000, blendIn: 0, blendOut: 28, keys },
      { move: 'pullOut', start: 2300, end: 2384, blendIn: 12, blendOut: 0, keys: rise },
    ],
  }]]);
  try {
    const manifest = await recordMatch(p, { cfg, outDir: path.join(tmp, 'rec'), link, launch: (o) => game.start(o), log: () => {}, cameras });
    const [first, second] = manifest.clips;
    assert.ok(first.startedAtTick >= 1888 && first.startedAtTick < 1892, 'recording starts with the lead-in');
    assert.deepEqual(first.camera, { moves: ['flyIn', 'pullOut'], slow: [] });
    assert.equal(second.camera, undefined);

    // only the pass that was recorded: while loading, the demo may already have played past these ticks
    const pass = game.views.slice(game.views.findLastIndex((v) => v.tick < 1800));
    const during = (a, b) => pass.filter((v) => v.tick >= a && v.tick <= b);
    const flyIn = during(1888, 1960);
    assert.ok(flyIn.length > 5 && flyIn.every((v) => v.view), 'the agent sets the view through the fly-in');
    assert.ok(flyIn.every((v) => v.mode === 4), 'free camera from the first recorded frame: it took over during the pre-roll');
    const prerollView = pass.filter((v) => v.tick < 1888 && v.view);
    assert.ok(prerollView.length && prerollView.every((v) => v.view.x === 1700), 'holding the first pose before recording starts');
    assert.ok(flyIn[0].view.x > 1650 && flyIn[0].view.z > 150, 'starts wide and high');
    // arriving: the camera is exactly in the eyes, then the game's own first-person view takes over
    for (const v of during(2000, 2040)) {
      if (v.view) {
        assert.ok(Math.abs(v.view.x - v.tick) < 1e-6 && v.view.y === 700 && v.view.z === 64, `eye pose at ${v.tick}: ${JSON.stringify(v.view)}`);
        assert.equal(v.view.rY, 90);
      }
    }
    const back = during(2004, 2299);
    assert.ok(back.length && back.at(-1).view === null && back.at(-1).mode === 2, 'back in first person');
    const firstNull = back.find((v) => v.view === null);
    assert.equal(firstNull.mode, 2, 'stops overriding only once the game is in first person');
    assert.ok(firstNull.tick <= 2040, 'hands over quickly');
    const pull = during(2304, 2380);
    assert.ok(pull.length && pull.every((v) => v.view), 'pull-out after the last kill');
    assert.ok(pull.at(-1).view.z > 130);
    assert.ok(game.views.filter((v) => v.tick >= 8900 && v.tick <= 9300).every((v) => v.view === null), 'the next clip has no camera');
    assert.ok(game.commands.includes('spec_mode 4') && game.commands.includes('spec_mode 2'));
    // first person is asked for just before the fly-in ends, so it's showing when the clip starts
    const eyeAt = game.commandTicks[game.commands.findIndex((c, i) => c === 'spec_mode 2' && game.commandTicks[i] > 1888)];
    assert.ok(eyeAt <= 2000 && eyeAt >= 1990, `first person asked for at tick ${eyeAt}`);
    // the pull-out closes the clip: its last pose holds until the recording stops, no eye frame
    const last = rise.at(-1);
    const stopAt = pass.findIndex((v) => v.tick >= first.endedAtTick); // the frame recording stopped on
    const tail = pass.slice(pass.findIndex((v) => v.tick >= 2384), stopAt + 1);
    assert.ok(tail.length && tail.every((v) => v.view && v.view.z === last[3] && v.view.x === last[1]), `held to the end: ${JSON.stringify(tail.map((v) => v.view))}`);
  } finally {
    game.stop();
    await link.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('several matches in a row: the game quits after each and starts fresh for the next', { timeout: 90_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-multi-'));
  const cs2Path = path.join(tmp, 'cs2');
  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.dataDir = path.join(tmp, 'data');
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20, output: 'video' };
  const game = new FakeCs2({ csgoDir: path.join(cs2Path, 'game', 'csgo'), players: [{ index: 7, steamId: ME }] });
  const link = await new HlaeLink({ port: 0 }).listen();
  const match = (id) => {
    const demo = path.join(tmp, `${id}.dem`);
    fs.writeFileSync(demo, 'not really a demo');
    return { ...plan(demo), matchId: id, clips: [plan(demo).clips[0]] };
  };
  const waits = [];
  const run = (id) => recordMatch(match(id), {
    cfg, outDir: path.join(tmp, id), link, launch: (o) => game.start(o), log: () => {},
    waitForExit: async () => (waits.push(id), 'exited'),
  });
  try {
    const a = await run('A');
    assert.equal(game.quits, 1);
    assert.ok(!link.connected && !game.running, 'the game is gone after the first match');
    const b = await run('B');
    assert.equal(game.starts, 2, 'started again for the second match');
    assert.equal(game.quits, 2);
    assert.deepEqual(waits, ['A', 'B'], 'waited for the game to exit each time');
    assert.deepEqual(game.playedDemos.map((d) => path.basename(d)), ['cs2reel_A.dem', 'cs2reel_B.dem']);
    for (const [id, m] of [['A', a], ['B', b]]) assert.ok(fs.existsSync(path.join(tmp, id, m.clips[0].video)));

    // quitAfterMatch off: one game for both
    cfg.record.quitAfterMatch = false;
    await run('C');
    await run('D');
    assert.equal(game.starts, 3);
    assert.equal(game.quits, 2);
    assert.ok(link.connected);
  } finally {
    game.stop();
    await link.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a game that hangs on quit is closed by force', async () => {
  let alive = 5;
  const killed = [];
  assert.equal(await waitForCs2Exit(1000, { running: () => alive-- > 0, intervalMs: 1 }), 'exited');
  assert.equal(await waitForCs2Exit(30, { running: () => killed.length === 0, kill: () => killed.push(1), intervalMs: 5 }), 'killed');
  assert.equal(await waitForCs2Exit(30, { running: () => false }), 'none');
  const lines = [];
  const link = { connected: false };
  await quitGame(link, { quitTimeoutSeconds: 1 }, { log: (l) => lines.push(l), waitForExit: async () => 'killed' });
  assert.match(lines.join('\n'), /closed by force/);
});

test('durations read like 1m15s', () => {
  assert.equal(formatDuration(9.4), '9s');
  assert.equal(formatDuration(75), '1m15s');
  assert.equal(formatDuration(3725), '1h02m05s');
});

// ---------- AGR2 (record.output) ----------

async function agr2Run({ output, agr2 = true, extra = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-agr2-'));
  const cs2Path = path.join(tmp, 'cs2');
  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.dataDir = path.join(tmp, 'data');
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20, ...(output ? { output } : {}), ...extra };
  const matchDir = path.join(cfg.dataDir, 'matches', '123');
  fs.mkdirSync(matchDir, { recursive: true });
  const demo = path.join(matchDir, 'match.dem');
  fs.writeFileSync(demo, 'not really a demo');
  const p = plan(demo);
  fs.writeFileSync(path.join(matchDir, 'clips.json'), JSON.stringify({ ...p, demo: 'match.dem' }));
  const game = new FakeCs2({ csgoDir: path.join(cs2Path, 'game', 'csgo'), players: [{ index: 7, steamId: ME }], agr2 });
  const link = await new HlaeLink({ port: 0 }).listen();
  const lines = [];
  const outDir = path.join(matchDir, 'recording');
  const done = () => {
    game.stop();
    return link.close().then(() => fs.rmSync(tmp, { recursive: true, force: true }));
  };
  const run = () => recordMatch(p, { cfg, outDir, link, launch: (o) => game.start(o), log: (l) => lines.push(l) });
  return { tmp, cfg, p, game, link, lines, outDir, run, done };
}

test('AGR2 by default: each clip recorded on its ticks with mirv_agr2, at a locked frame rate', { timeout: 60_000 }, async () => {
  const t = await agr2Run();
  try {
    assert.equal(t.cfg.record.output, 'agr2', 'the default');
    const manifest = await t.run();
    assert.equal(manifest.output, 'agr2');
    assert.equal(manifest.fps, null);
    assert.equal(manifest.agr2Fps, 60);
    assert.deepEqual(manifest.clips.map((c) => c.agr2), ['clip_01.agr2', 'clip_02.agr2', 'clip_03.agr2']);
    for (const [i, rec] of manifest.clips.entries()) {
      const clip = t.p.clips[i];
      assert.equal(rec.video, undefined, 'no video');
      assert.ok(rec.startedAtTick >= clip.startTick && rec.startedAtTick < clip.startTick + 4, `start ${rec.startedAtTick}`);
      assert.ok(rec.endedAtTick >= clip.endTick && rec.endedAtTick < clip.endTick + 4, `end ${rec.endedAtTick}`);
      const header = readAgr2Header(path.join(t.outDir, rec.agr2));
      assert.equal(header.version, 11);
      assert.equal(header.frames, rec.agr2Frames);
      assert.ok(Math.abs(header.frames - clip.durationSeconds * 60) <= 4, `${header.frames} frames for ${clip.durationSeconds}s`);
      assert.equal(header.startTick, rec.startedAtTick);
    }
    const cmds = t.game.commands;
    const firstStart = cmds.findIndex((c) => c.startsWith('mirv_agr2 start'));
    assert.match(cmds[firstStart], /^mirv_agr2 start ".*\/recording\/clip_01\.agr2"$/, 'straight into the recording folder, forward slashes, quoted');
    for (const c of ['mirv_agr2 fps 60', 'mirv_agr2 killfeed 1', 'mirv_agr2 players 1', 'mirv_agr2 weapons 1', 'mirv_agr2 projectiles 1', 'mirv_agr2 camera 1', 'mirv_agr2 viewmodels 1', 'host_framerate 60']) {
      assert.ok(cmds.slice(0, firstStart).includes(c), c);
    }
    assert.ok(!cmds.some((c) => c.startsWith('mirv_streams')), 'no video stream set up');
    const stop = cmds.indexOf('mirv_agr2 stop');
    assert.equal(cmds[stop + 1], 'demo_pause', 'stopped before the pause, so no paused frames get in');
    assert.equal(cmds.filter((c) => c === 'host_framerate 0').length, 1, 'frame rate unlocked at the end');
    assert.equal(t.game.hostFramerate, 0);
    assert.ok(!fs.existsSync(path.join(t.outDir, 'takes')));
    assert.match(t.lines.find((l) => l.startsWith('recorded ')), /^recorded 3 clips/);

    // the reel needs video: a clear message, and render records and stops there
    await assert.rejects(reelTarget('123', t.cfg, { log: () => {} }), /recorded as AGR2 only[\s\S]*"both"/);
    const lines = [];
    const again = await renderTarget('123', t.cfg, { log: (l) => lines.push(l), music: 'none', link: t.link, launch: (o) => t.game.start(o) });
    assert.equal(again.clips.length, 3);
    assert.ok(lines.some((l) => /no video, so no reel/.test(l)));
  } finally {
    await t.done();
  }
});

test('AGR2 and video in one pass with output "both"', { timeout: 90_000 }, async () => {
  const t = await agr2Run({ output: 'both', extra: { agr2: { fps: 30, killfeed: 2, viewmodels: false } } });
  try {
    t.p.clips = [t.p.clips[0]];
    const manifest = await t.run();
    const [rec] = manifest.clips;
    assert.ok(fs.existsSync(path.join(t.outDir, rec.agr2)) && fs.existsSync(path.join(t.outDir, rec.video)));
    assert.equal(manifest.fps, t.cfg.record.fps);
    assert.equal(manifest.agr2Fps, 30);
    assert.ok(Math.abs(rec.agr2Frames - 6 * 30) <= 2, `${rec.agr2Frames}`);
    const cmds = t.game.commands;
    assert.ok(cmds.includes('mirv_agr2 killfeed 2') && cmds.includes('mirv_agr2 viewmodels 0') && cmds.includes('mirv_agr2 fps 30'));
    assert.ok(!cmds.some((c) => c.startsWith('host_framerate')), 'mirv_streams already fixes the frame rate');
    const start = cmds.findIndex((c) => c.startsWith('mirv_agr2 start'));
    assert.equal(cmds[start + 1], 'mirv_streams record start', 'both start on the same tick');
    assert.ok(t.lines.some((l) => l.includes('(AGR2 + video)')));
  } finally {
    await t.done();
  }
});

test('regular HLAE (no mirv_agr2) is caught on the first clip, and settings are checked', { timeout: 60_000 }, async () => {
  const t = await agr2Run({ agr2: false });
  try {
    t.p.clips = [t.p.clips[0]];
    await assert.rejects(t.run(), /No AGR2 file appeared[\s\S]*AGR2 fork/);
    assert.equal(t.game.quits, 1, 'and the game is still quit');
  } finally {
    await t.done();
  }
  assert.throws(() => outputsOf({ output: 'mp4' }), /"agr2", "video" or "both"/);
  assert.throws(() => agr2Commands({ agr2: { killfeed: 3 } }), /killfeed/);
  assert.deepEqual(outputsOf({}), { agr2: true, video: false });
});

test('a game that can\'t be started doesn\'t keep the process waiting', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-rec-'));
  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.dataDir = path.join(tmp, 'data');
  cfg.record = { ...cfg.record, cs2Path: path.join(tmp, 'cs2'), port: 0, launchTimeoutSeconds: 200, output: 'video' };
  const demo = path.join(tmp, 'match.dem');
  fs.writeFileSync(demo, 'x');
  const link = await new HlaeLink({ port: 0 }).listen();
  const run = recordMatch(plan(demo), { cfg, outDir: path.join(tmp, 'rec'), link, launch: () => { throw new Error('no HLAE'); }, log: () => {}, waitForExit: async () => 'gone' });
  await assert.rejects(run, /no HLAE/);
  assert.equal(link.listenerCount('connected'), 1);
  await link.close();
  assert.equal(link.listenerCount('connected'), 0, 'the wait for the game is over');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('recording one clip again keeps the others, and cancelling quits the game', { timeout: 60_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-rec-'));
  const cs2Path = path.join(tmp, 'cs2');
  const demo = path.join(tmp, 'match.dem');
  fs.writeFileSync(demo, 'not really a demo');
  const cfg = loadConfig(path.join(tmp, 'none.json'));
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20, output: 'video' };
  cfg.dataDir = path.join(tmp, 'data');
  const outDir = path.join(tmp, 'rec');
  fs.mkdirSync(outDir);
  const p = plan(demo);
  const allClips = p.clips;
  // clips 1 and 3 were recorded before, at 60 fps; clip 2's old recording holds other ticks
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(outDir, `clip_0${n}.mp4`), 'x');
  const old = (index, startedAtTick, endedAtTick) => ({ index, video: `clip_0${index}.mp4`, startedAtTick, endedAtTick });
  fs.writeFileSync(path.join(outDir, 'recording.json'), JSON.stringify({ fps: 60, clips: [old(1, 2000, 2384), old(2, 5, 10), old(3, 9000, 9256)] }));
  const players = [{ index: 7, steamId: ME }];
  const game = new FakeCs2({ csgoDir: path.join(cs2Path, 'game', 'csgo'), players });
  let link = await new HlaeLink({ port: 0 }).listen();
  try {
    p.clips = [allClips[2]];
    const m = await recordMatch(p, { cfg, outDir, allClips, link, launch: (o) => game.start(o), log: () => {} });
    assert.deepEqual(m.clips.map((c) => [c.index, c.fps]), [[1, 60], [3, cfg.record.fps]]);
    await link.close();

    link = await new HlaeLink({ port: 0 }).listen();
    p.clips = allClips;
    const log = (l) => l.endsWith(': recording') && l.startsWith('clip 2/3') && setTimeout(() => link.cancel(), 50);
    await assert.rejects(recordMatch(p, { cfg, outDir, allClips, link, launch: (o) => game.start(o), log }), /cancelled/);
    assert.equal(game.quits, 2, 'the game is quit after a cancel too');
    assert.ok(!fs.existsSync(path.join(outDir, 'takes')));
    const left = JSON.parse(fs.readFileSync(path.join(outDir, 'recording.json'), 'utf8'));
    assert.deepEqual(left.clips.map((c) => c.index), [1, 3], 'what was done is kept');
  } finally {
    game.stop();
    await link.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
