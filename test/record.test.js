// The recorder and reel builder end to end, against FakeCs2 running the real in-game agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { HlaeLink } from '../src/record/hlaeLink.js';
import { formatDuration, quitGame, recordMatch } from '../src/record/recorder.js';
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
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20 };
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
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20 };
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
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20 };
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
  cfg.record = { ...cfg.record, cs2Path, port: 0, launchTimeoutSeconds: 20 };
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
