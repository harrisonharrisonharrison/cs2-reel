// The Unreal export: coordinates, locomotion, the director camera, and the importer (run against
// a stand-in for Unreal's Python module).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_UNREAL, directorPose, exportClip, exportMatch, importCommand, locomotion, toUnrealPoint, toUnrealRotation, unwrapAngles,
} from '../src/unreal.js';
import { analyseDemo, listPlayers, readDemo } from '../src/parse.js';
import { loadConfig } from '../src/config.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const python = process.env.BEATS_PYTHON || 'python3';
const hasPython = spawnSync(python, ['--version']).status === 0;
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

test('game units become Unreal centimeters, with Y and the angles mirrored', () => {
  assert.deepEqual(toUnrealPoint({ x: 100, y: 10, z: -5 }), [254, -25.4, -12.7]);
  assert.deepEqual(toUnrealPoint({ x: 100, y: 10, z: -5 }, { scale: 1, mirrorY: false, offset: [1, 2, 3] }), [101, 12, -2]);
  // Source: yaw 90 looks along +Y (left), pitch 30 looks down; Unreal: yaw -90 is left, pitch -30 down
  assert.deepEqual(toUnrealRotation({ pitch: 30, yaw: 90 }), [0, -30, -90]);
  assert.deepEqual(toUnrealRotation({ pitch: 30, yaw: 90 }, { mirrorY: false }), [0, -30, 90]);
  assert.deepEqual(unwrapAngles([170, 179, -178, -170, 175]), [170, 179, 182, 190, 175]);
});

test('locomotion: idle, walk, run and crouch stretches, short blips merged, dead time left out', () => {
  const samples = [];
  let x = 0;
  const add = (seconds, speed, o = {}) => {
    for (let i = 0; i < seconds * 64; i++) {
      samples.push({ t: samples.length / 64, x, y: 0, z: 0, duck: 0, airborne: false, alive: true, ...o });
      x += speed / 64;
    }
  };
  add(1, 0);
  add(1, 100);
  add(0.1, 240); // a blip: too short for a state of its own
  add(1, 100);
  add(1, 240);
  add(1, 80, { duck: 1 });
  add(0.5, 240, { airborne: true });
  add(1, 0, { alive: false });
  const segs = locomotion(samples);
  assert.deepEqual(segs.map((s) => s.state), ['idle', 'walk', 'run', 'crouchWalk', 'jump']);
  const walk = segs[1];
  assert.ok(Math.abs(walk.end - walk.start - 2.1) < 0.15, `the blip joined the walk: ${walk.start}-${walk.end}`);
  assert.ok(Math.abs(walk.speed - 106) < 15, `walk speed ${walk.speed}`);
  assert.ok(segs.at(-1).end <= 5.62, `nothing after death: ${segs.at(-1).end}`);
  for (let i = 1; i < segs.length; i++) assert.ok(near(segs[i].start, segs[i - 1].end, 1e-3), 'no gaps while alive');
});

test('the director camera blends from your eyes into a move and holds the moves that open or close the clip', () => {
  const eye = { x: 0, y: 0, z: 64, pitch: 0, yaw: 0 };
  const shot = { start: 100, end: 164, blendIn: 0, blendOut: 16, keys: [[100, 500, 0, 200, 10, 90], [164, 0, 0, 64, 0, 0]] };
  // a lead-in that opens the clip: its first pose holds before it starts
  const held = directorPose(90, eye, [shot], { recStart: 100, recEnd: 400 });
  assert.equal(held.x, 500);
  assert.equal(directorPose(90, eye, [shot], { recStart: 50, recEnd: 400 }), eye, 'not opening the clip: your eyes');
  // the last 16 ticks blend into the eyes; after it, your eyes
  const mid = directorPose(160, { ...eye, x: 100 }, [shot], { recStart: 100, recEnd: 400 });
  assert.ok(mid.x > 0 && mid.x < 100);
  assert.equal(directorPose(170, eye, [shot], { recStart: 100, recEnd: 400 }), eye);
  // a pull-out that closes the clip holds its last pose
  const pull = { start: 300, end: 340, blendIn: 0, blendOut: 0, keys: [[300, 0, 0, 64, 0, 0], [340, 0, 0, 300, 0, 0]] };
  assert.equal(directorPose(380, eye, [pull], { recStart: 0, recEnd: 340 }).z, 300);
});

// a small made-up clip: you walking along X, an enemy who dies, a bot, a grenade and a camera move
function fakeClip() {
  const rows = [];
  for (let tick = 1000; tick <= 1300; tick++) {
    rows.push({ tick, steamid: 'ME', name: 'me', team_num: 3, X: (tick - 1000) * 2, Y: 100, Z: 0, yaw: 179 + (tick - 1000) * 0.05, pitch: 5, duck_amount: 0, is_alive: true, is_airborne: false, active_weapon_name: tick < 1100 ? 'Glock-18' : 'AK-47' });
    rows.push({ tick, steamid: 'EN', name: 'enemy', team_num: 2, X: 800, Y: -50, Z: 0, yaw: 0, pitch: 0, duck_amount: 0, is_alive: tick < 1200, is_airborne: false, active_weapon_name: 'AWP' });
    rows.push({ tick, steamid: '0', name: 'BOT Ted', team_num: 2, X: 0, Y: 0, Z: 0, yaw: 0, pitch: 0, duck_amount: 1, is_alive: true, is_airborne: false, active_weapon_name: null });
  }
  const grenades = [];
  for (let tick = 1050; tick <= 1250; tick++) {
    const moving = tick < 1100;
    grenades.push({ tick, grenade_entity_id: 7, grenade_type: 'CHEGrenadeProjectile', name: 'me', x: moving ? tick - 1050 : 50, y: 0, z: 10 });
  }
  grenades.push({ tick: 1060, grenade_entity_id: 8, grenade_type: 'CSmokeGrenadeProjectile', name: 'enemy', x: 5, y: 5, z: 5 }); // already landed
  const plan = { map: 'de_test', tickRate: 64, player: { steamId: 'ME', name: 'me' }, clips: [] };
  const clip = { index: 3, round: 2, startTick: 1032, endTick: 1268, score: 20, tags: ['HS'], highlight: true };
  const camera = {
    recordStartTick: 1032, recordEndTick: 1268, moves: ['bulletCam'], slow: [{ startTick: 1190, endTick: 1220 }],
    shots: [{ move: 'bulletCam', start: 1190, end: 1220, blendIn: 4, blendOut: 0, keys: [[1190, 300, 100, 64, 0, 0], [1220, 800, -50, 64, 0, 0]] }],
  };
  const deaths = [{ tick: 1200, attacker_steamid: 'ME', attacker_name: 'me', user_steamid: 'EN', user_name: 'enemy', weapon: 'ak47', headshot: true }, { tick: 5000, user_name: 'later' }];
  const shots = [{ tick: 1199, user_name: 'me', weapon: 'weapon_ak47' }, { tick: 10, user_name: 'early' }];
  return { plan, clip, data: { match: 'm1', rows, grenades, deaths, shots, camera, slowSpeed: 0.25 } };
}

test('a clip exports players, your camera, kills, shots, grenades and slow motion in Unreal space', () => {
  const { plan, clip, data } = fakeClip();
  const out = exportClip(plan, clip, data, { ...DEFAULT_UNREAL, padSeconds: 0.5 });
  assert.equal(out.kind, 'cs2reel-unreal-clip');
  assert.equal(out.startTick, 1000);
  assert.equal(out.endTick, 1300);
  assert.equal(out.duration, 300 / 64);
  assert.deepEqual(out.players.map((p) => p.name), ['me', 'BOT Ted', 'enemy'], 'you first, then by team');
  const me = out.players[0];
  assert.deepEqual(me.keys[0], [0, 0, -254, 0, -179, -5, 0]);
  assert.ok(me.keys.every((k, i) => i === 0 || k[4] - me.keys[i - 1][4] < 1), 'yaw unwrapped across 180');
  assert.deepEqual(me.weapons, [[0, 'Glock-18'], [100 / 64, 'AK-47']]);
  assert.deepEqual(me.locomotion.map((s) => s.state), ['walk']);
  const enemy = out.players.find((p) => p.name === 'enemy');
  assert.deepEqual(enemy.alive, [[0, true], [200 / 64, false]]);
  assert.equal(out.players.find((p) => p.name === 'BOT Ted').id, 'bot:BOT Ted');

  assert.equal(out.camera.mode, 'director');
  assert.equal(out.camera.keys.length, 301);
  const at = (tick) => out.camera.keys[tick - 1000];
  assert.deepEqual(at(1100).slice(1, 4), [508, -254, 162.56], 'in your eyes (64 units up)');
  assert.equal(at(1220)[1], 2032, 'on the bullet cam');

  assert.deepEqual(out.kills, [{ t: 200 / 64, attacker: 'me', victim: 'enemy', weapon: 'ak47', headshot: true, yours: true }]);
  assert.deepEqual(out.shots, [{ t: 199 / 64, player: 'me', weapon: 'weapon_ak47' }]);
  assert.equal(out.grenades.length, 1, 'the landed smoke is left out');
  assert.equal(out.grenades[0].type, 'HE');
  assert.equal(out.grenades[0].keys.at(-1)[0], (1100 + 64 - 1000) / 64, 'kept a second after its last move (tick 1100)');
  assert.deepEqual(out.slow, [{ start: 190 / 64, end: 220 / 64 }]);

  const pov = exportClip(plan, clip, data, { ...DEFAULT_UNREAL, camera: 'pov' });
  assert.equal(pov.camera.mode, 'pov');
  assert.deepEqual(pov.camera.moves, []);
});

test('the importer builds a sequence: camera and cut, players hidden while dead, markers, slow motion', { skip: !hasPython && 'no python' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-ue-'));
  try {
    const { plan, clip, data } = fakeClip();
    const write = (name, u) => fs.writeFileSync(path.join(tmp, name), JSON.stringify(exportClip(plan, { ...clip, index: Number(name.match(/\d+/)[0]) }, data, { ...DEFAULT_UNREAL, ...u })));
    write('clip03.json', {});
    write('clip04.json', {
      playerMesh: '/Game/Manny',
      animations: { idle: { asset: '/Game/Idle' }, walk: { asset: '/Game/Walk', speed: 200 }, jump: { asset: '/Game/MissingJump' } },
    });
    fs.writeFileSync(path.join(tmp, 'notes.txt'), 'not a clip');
    const res = spawnSync(python, [path.join(ROOT, 'test/helpers/run_unreal_import.py'), tmp], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const { sequences, opened, logs, levelActorsLeft } = JSON.parse(res.stdout);
    assert.equal(levelActorsLeft, 0, 'the actors made to set up spawnables are gone from the level');
    assert.ok(!logs.some(([kind, msg]) => kind === 'warning' && /skipped/.test(msg)), JSON.stringify(logs));
    assert.ok(!/DeprecationWarning/.test(res.stderr), res.stderr);
    assert.deepEqual(sequences.map((s) => s.path), ['/Game/CS2Reel/m1/clip03', '/Game/CS2Reel/m1/clip04']);
    assert.equal(opened, '/Game/CS2Reel/m1/clip04');

    const s = sequences[0];
    assert.equal(s.rate, 60);
    assert.deepEqual(s.playback, [0, 300 / 64]);
    const cam = s.bindings[0];
    assert.equal(cam.template.type, 'CineCameraActor');
    assert.equal(cam.name, 'Camera (bulletCam)');
    assert.ok(Math.abs(cam.template.focal - 8.91) < 0.01, `focal ${cam.template.focal}`);
    assert.equal(cam.template.focus, 'DISABLE');
    const cut = s.tracks.find((t) => t.type === 'MovieSceneCameraCutTrack').sections[0];
    assert.equal(cut.camera, cam.guid, 'the camera cut looks through the camera');
    const camKeys = cam.tracks[0].sections[0].channels;
    assert.equal(camKeys[0].name, 'Location.X');
    assert.equal(camKeys[0].keys.length, 301);
    assert.deepEqual(camKeys[0].keys[60], [60 / 64 * 60, 120 * 2.54], 'keys at display-rate frames, with the sub-frame');

    const enemy = s.bindings.find((b) => b.name === 'enemy (T)');
    assert.equal(enemy.template.mesh, '/Engine/BasicShapes/Cylinder');
    assert.ok(enemy.template.movable && enemy.template.material);
    const spawn = enemy.tracks.find((t) => t.type === 'MovieSceneSpawnTrack').sections[0].channels[0].keys;
    assert.deepEqual(spawn, [[0, true], [200 / 64 * 60, false]], 'hidden from its death');
    const ez = enemy.tracks[0].sections[0].channels[2].keys[0][1];
    assert.ok(Math.abs(ez - 72 * 2.54 / 2) < 1e-6, 'cylinder raised by half its height (feet on the ground)');
    assert.ok(s.bindings.some((b) => b.name === '★ me (CT)'));
    assert.ok(s.bindings.some((b) => b.name === 'HE (me)'));

    assert.deepEqual(s.marks, [['★ me → enemy, ak47 (HS)', Math.round(200 / 64 * 24000)]]);
    const slomo = s.tracks.find((t) => t.type === 'MovieSceneSlomoTrack').sections[0].channels[0].keys;
    assert.deepEqual(slomo.map((k) => k[1]), [1, 0.25, 1]);

    // with a character: a skeletal mesh, facing turned by meshYawOffset, animations on the stretches
    const me = sequences[1].bindings.find((b) => b.name === '★ me (CT)');
    assert.deepEqual(me.template, { type: 'SkeletalMeshActor', mesh: '/Game/Manny' });
    assert.equal(me.tracks[0].sections[0].channels[5].keys[0][1], -179 - 90);
    const anims = me.tracks.find((t) => t.type === 'MovieSceneSkeletalAnimationTrack').sections;
    assert.equal(anims.length, 1);
    assert.equal(anims[0].anim, '/Game/Walk');
    assert.ok(Math.abs(anims[0].rate - 128 / 200) < 0.05, `walk sped to the movement: ${anims[0].rate}`);
    const bot = sequences[1].bindings.find((b) => b.name === 'BOT Ted (T)');
    const botAnim = bot.tracks.find((t) => t.type === 'MovieSceneSkeletalAnimationTrack').sections;
    assert.equal(botAnim[0].anim, '/Game/Idle', 'crouch falls back to idle');
    assert.ok(logs.some(([kind, msg]) => kind === 'warning' && /MissingJump/.test(msg)), 'a missing asset is reported');

    // importing again replaces the sequences
    const again = spawnSync(python, [path.join(ROOT, 'test/helpers/run_unreal_import.py'), path.join(tmp, 'clip03.json')], { encoding: 'utf8' });
    assert.equal(again.status, 0, again.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the import command points at the script and the folder, with forward slashes', () => {
  const cmd = importCommand('/x/data/matches/123/unreal');
  assert.match(cmd, /^py ".*\/tools\/unreal\/cs2reel_import\.py" "\/x\/data\/matches\/123\/unreal"$/);
  assert.ok(fs.existsSync(path.join(ROOT, 'tools/unreal/cs2reel_import.py')));
});

const demo = process.env.TEST_DEMO;
test('exports the highlights of a real demo', { skip: !demo && 'set TEST_DEMO to a .dem file' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-ue-'));
  try {
    const cfg = loadConfig(path.join(tmp, 'none.json'));
    const me = listPlayers(readDemo(demo))[0];
    const plan = analyseDemo(demo, me.steamId, cfg.clip, cfg.highlights);
    const lines = [];
    const { files, clips } = exportMatch(plan, cfg, { outDir: tmp, match: 'test', onlyHighlights: true, log: (l) => lines.push(l) });
    assert.equal(files.length, plan.clips.filter((c) => c.highlight).length);
    for (const [i, f] of files.entries()) {
      const out = JSON.parse(fs.readFileSync(f, 'utf8'));
      assert.equal(out.clip.index, clips[i]);
      assert.equal(out.players.length, 10);
      assert.equal(out.players.filter((p) => p.you).length, 1);
      assert.equal(out.camera.keys.length, out.endTick - out.startTick + 1);
      for (const p of out.players) assert.ok(p.keys.every((k, j) => j === 0 || k[0] > p.keys[j - 1][0]), 'keys in order');
      assert.ok(out.kills.some((k) => k.yours));
    }
    assert.ok(lines.some((l) => /bulletCam|flyIn|chase|orbit/.test(l)), 'camera moves came along');
    assert.throws(() => exportMatch(plan, cfg, { outDir: tmp, only: [999], log: () => {} }), /No clip #999/);
    assert.throws(() => exportMatch({ ...plan, demo: path.join(tmp, 'gone.dem') }, cfg, { outDir: tmp, log: () => {} }), /is gone/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
