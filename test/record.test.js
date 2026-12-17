// The recorder and reel builder end to end, against FakeCs2 running the real in-game agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { HlaeLink } from '../src/record/hlaeLink.js';
import { recordMatch } from '../src/record/recorder.js';
import { buildReel, clipLabel } from '../src/record/reel.js';
import { hlaeArgs } from '../src/record/launcher.js';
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
    assert.ok(game.commands.some((c) => c.startsWith('demo_gototick 8872')), 'seeks back for the earlier clip');
    assert.ok(!fs.existsSync(path.join(outDir, 'takes')), 'take folders are cleaned up');
    assert.deepEqual(game.playedDemos, [path.join(stagedDir, 'cs2reel_123.dem')], 'played the staged copy');
    assert.deepEqual(fs.readdirSync(stagedDir), [], 'staged copy and old leftovers deleted');
    assert.ok(game.commands.includes('disconnect'), 'left the demo before deleting it');
    assert.ok(fs.existsSync(demo), 'the original demo is untouched');

    const reelFile = path.join(tmp, 'reel.mp4');
    const { seconds } = await buildReel(p, manifest, { recordingDir: outDir, out: reelFile, reel: cfg.reel, log: () => {} });
    const expected = cfg.reel.titleSeconds + p.clips.reduce((s, c) => s + c.durationSeconds, 0);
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
