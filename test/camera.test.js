// Camera move planning (src/record/camera.js) on made-up tracks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CAMERA, Track, cameraChoice, cameraTag, keepNearPath, planCameras } from '../src/record/camera.js';
import { rescorePlan } from '../src/highlights.js';

const ME = '1';
const VICTIM = '2';
const near = (a, b, eps = 0.05) => Math.abs(a - b) <= eps;

// I walk along +x at one unit a tick, looking along +x; the victim stands at x = 1400.
function tracks({ walk = 1 } = {}) {
  const me = [];
  const them = [];
  for (let t = 0; t <= 20_000; t++) {
    me.push({ tick: t, X: (t % 5000) * walk, Y: 0, Z: 0, yaw: 0, pitch: 0, duck_amount: 0 });
    them.push({ tick: t, X: (t % 5000) + 600, Y: 0, Z: 0, yaw: 180, pitch: 0, duck_amount: 0 });
  }
  return new Map([[ME, new Track(me)], [VICTIM, new Track(them)]]);
}

const roundEvents = [0, 5000, 10000, 15000].map((tick) => ({ event_name: 'round_start', tick }));

function clip(index, round, startTick, { score = 12, kill = {} } = {}) {
  const k = { tick: startTick + 160, victimSteamId: VICTIM, weapon: 'ak47', headshot: true, distance: 600 * 0.0254, ...kill };
  return { index, round, startTick, endTick: startTick + 260, highlight: true, score, kills: [k], tags: [] };
}

function plan(clips) {
  return { tickRate: 64, player: { steamId: ME }, demo: 'none.dem', clips };
}

const cam = (over = {}) => ({ ...DEFAULT_CAMERA, ...over });

test('fly-in ends exactly at the eyes and view on the clip\'s first tick', () => {
  const cams = planCameras(plan([clip(1, 1, 640)]), { camera: cam({ leadInMoves: ['flyIn'] }), roundEvents }, { tracks: tracks() });
  const c = cams.get(1);
  assert.deepEqual(c.moves, ['flyIn']);
  assert.equal(c.recordStartTick, 640 - 112, 'recording starts 1.75 s early');
  const shot = c.shots[0];
  assert.equal(shot.end, 640);
  const [t, x, y, z, pitch, yaw] = shot.keys.at(-1);
  assert.equal(t, 640);
  assert.ok(near(x, 640) && near(y, 0) && near(z, 64) && near(pitch, 0) && near(yaw, 0), `ends at ${shot.keys.at(-1)}`);
  const [, x0, , z0] = shot.keys[0];
  assert.ok(x0 < 528 - 100, 'starts well behind');
  assert.ok(z0 > 120 && z0 <= 64 + DEFAULT_CAMERA.maxHeightAboveEyes + 1e-6, 'starts above, under the height limit');
  // smooth: no jumps between keys
  for (let i = 1; i < shot.keys.length; i++) {
    const [, ax, ay, az] = shot.keys[i - 1];
    const [, bx, by, bz] = shot.keys[i];
    assert.ok(Math.hypot(bx - ax, by - ay, bz - az) < 20);
  }
});

test('keepNearPath pulls a camera point back toward the walked path and under the ceiling', () => {
  const path = [{ x: 0, y: 0, z: 64 }, { x: 100, y: 0, z: 64 }];
  const p = keepNearPath({ x: 100, y: 500, z: 400 }, path, DEFAULT_CAMERA);
  assert.ok(near(Math.hypot(p.x - 100, p.y), DEFAULT_CAMERA.maxDistanceFromPath, 1e-6));
  assert.equal(p.z, 64 + DEFAULT_CAMERA.maxHeightAboveEyes);
  assert.deepEqual(keepNearPath({ x: 50, y: 10, z: 70 }, path, DEFAULT_CAMERA), { x: 50, y: 10, z: 70 });
});

test('lead-ins take turns, one per round', () => {
  const clips = [clip(1, 1, 640), clip(2, 1, 1200), clip(3, 2, 5640), clip(4, 3, 10640), clip(5, 4, 15640), clip(6, 4, 16000)];
  const cams = planCameras(plan(clips), { camera: cam({ bulletCam: { ...DEFAULT_CAMERA.bulletCam, enabled: false } }), roundEvents }, { tracks: tracks() });
  assert.deepEqual([...cams.keys()], [1, 3, 4, 5]);
  assert.deepEqual([1, 3, 4, 5].map((i) => cams.get(i).moves[0]), ['flyIn', 'chase', 'orbit', 'reverseChase']);
});

test('moves that need walking are skipped while standing still', () => {
  const cams = planCameras(plan([clip(1, 1, 640)]), { camera: cam({ leadInMoves: ['chase', 'reverseChase', 'orbit'] }), roundEvents }, { tracks: tracks({ walk: 0 }) });
  assert.deepEqual(cams.get(1).moves, ['orbit']);
});

test('no lead-in when the round has only just started', () => {
  const cams = planCameras(plan([clip(1, 1, 20)]), { camera: cam(), roundEvents }, { tracks: tracks() });
  assert.equal(cams.get(1)?.moves.length ?? 0, 0);
});

test('bullet cam: follows a no-scope to the victim in slow motion, never through a wall', () => {
  const noscope = { weapon: 'awp', noscope: true, headshot: false, distance: 15 };
  const c = planCameras(plan([clip(1, 1, 640, { kill: noscope })]), { camera: cam({ leadInMoves: [] }), roundEvents }, { tracks: tracks() }).get(1);
  assert.deepEqual(c.moves, ['bulletCam']);
  const K = 800;
  const shot = c.shots[0];
  assert.deepEqual(c.slow, [{ startTick: shot.start, endTick: shot.end }]);
  assert.ok(shot.start < K && shot.end > K);
  // in the eyes until the shot (x = 800 at the kill)...
  const atKill = shot.keys.find((k) => k[0] === K);
  assert.ok(near(atKill[1], 800, 0.5), `at the kill: ${atKill}`);
  // ...then 545 units with the bullet: 545 / 3000 u/s ≈ 0.18 s ≈ 12 ticks, braking to a stop
  // standOff short of the victim's eyes (x = 1400 at the kill)
  const F = Math.round(((600 - DEFAULT_CAMERA.bulletCam.standOff) / DEFAULT_CAMERA.bulletCam.speed) * 64);
  const arrived = shot.keys.find((k) => k[0] === K + F);
  assert.ok(near(arrived[1], 1400 - DEFAULT_CAMERA.bulletCam.standOff, 0.5), `arrived: ${arrived}`);
  const speedAt = (t) => shot.keys.find((k) => k[0] === t + 2)[1] - shot.keys.find((k) => k[0] === t)[1];
  const mid = K + 2 * Math.floor(F / 4);
  assert.ok(speedAt(K) < speedAt(mid) / 2 && speedAt(K + F - 2) < speedAt(mid) / 2, 'speeds up and brakes smoothly');
  assert.ok(c.recordEndTick >= shot.end, 'recording runs until the body is down');

  const wall = planCameras(plan([clip(1, 1, 640, { kill: { ...noscope, wallbang: true } })]), { camera: cam({ leadInMoves: [] }), roundEvents }, { tracks: tracks() });
  assert.equal(wall.size, 0);
});

test('pull-out only after big highlights, and the clip ends with it', () => {
  const opts = { camera: cam({ leadInMoves: [] }), roundEvents };
  assert.equal(planCameras(plan([clip(1, 1, 640, { score: 12 })]), opts, { tracks: tracks() }).size, 0);
  const c = planCameras(plan([clip(1, 1, 640, { score: 20 })]), opts, { tracks: tracks() }).get(1);
  assert.deepEqual(c.moves, ['pullOut']);
  const shot = c.shots[0];
  assert.equal(shot.start, 800 + Math.round(0.3 * 64));
  assert.equal(c.recordEndTick, shot.end);
  const [, , , z0] = shot.keys[0];
  const [, , , z1] = shot.keys.at(-1);
  assert.ok(near(z0, 64) && z1 > z0 + 60, 'rises out of the eyes');
  assert.ok(shot.blendIn > 0, 'leaves the live eye view smoothly');
});

test('camera off, or clips that are not highlights, get no moves', () => {
  const t = tracks();
  assert.equal(planCameras(plan([clip(1, 1, 640)]), { camera: cam({ enabled: false }), roundEvents }, { tracks: t }).size, 0);
  const plain = { ...clip(1, 1, 640), highlight: false };
  assert.equal(planCameras(plan([plain]), { camera: cam(), roundEvents }, { tracks: t }).size, 0);
});

test('clips.json "camera" picks the moves, over the score and the rotation', () => {
  const t = tracks();
  const opts = { camera: cam(), roundEvents };
  const clips = [
    { ...clip(1, 1, 640), camera: 'none' },
    { ...clip(2, 2, 5640), highlight: false, score: 2, camera: ['orbit', 'pullOut'] },
    { ...clip(3, 3, 10640), camera: 'bulletCam' }, // an AK headshot: no bullet-cam tag, but asked for
    clip(4, 4, 15640),
  ];
  const cams = planCameras(plan(clips), opts, { tracks: t });
  assert.equal(cams.has(1), false, '"none" keeps it first person');
  assert.deepEqual(cams.get(2).moves, ['orbit', 'pullOut'], 'chosen moves even below the bar');
  assert.equal(cams.get(2).source, 'clips.json');
  assert.deepEqual(cams.get(3).moves, ['bulletCam'], 'no lead-in unless chosen');
  assert.deepEqual(cams.get(4).moves, ['flyIn'], 'automatic clips start the rotation as usual');
  assert.equal(cams.get(4).source, 'auto');
});

test('a chosen move that does not fit is reported', () => {
  const c = planCameras(plan([{ ...clip(1, 1, 640), camera: ['chase', 'pullOut'] }]), { camera: cam(), roundEvents }, { tracks: tracks({ walk: 0 }) }).get(1);
  assert.deepEqual(c.moves, ['pullOut']);
  assert.deepEqual(c.missing, ['chase']);
  assert.equal(cameraTag({ camera: ['chase', 'pullOut'] }, c), "[cam: pullOut; chase doesn't fit (clips.json)]");
});

test('camera choices: values and tags', () => {
  assert.equal(cameraChoice({}), null);
  assert.equal(cameraChoice({ camera: 'auto' }), null);
  assert.deepEqual(cameraChoice({ camera: 'none' }), []);
  assert.deepEqual(cameraChoice({ camera: false }), []);
  assert.deepEqual(cameraChoice({ camera: [] }), []);
  assert.deepEqual(cameraChoice({ camera: 'orbit' }), ['orbit']);
  assert.throws(() => cameraChoice({ index: 4, camera: ['orbt'] }), /clip 4: unknown camera move "orbt"/);

  assert.equal(cameraTag({}, undefined), '');
  assert.equal(cameraTag({}, { moves: ['flyIn', 'bulletCam'], missing: [], source: 'auto' }), '[cam: flyIn, bulletCam]');
  assert.equal(cameraTag({ camera: 'none' }, undefined), '[cam: none (clips.json)]');
  assert.equal(cameraTag({ camera: 'orbit' }, { moves: ['orbit'], missing: [], source: 'clips.json' }), '[cam: orbit (clips.json)]');
});

test('rescoring keeps the camera choice', () => {
  const p = { tickRate: 64, clips: [{ ...clip(1, 1, 640), camera: ['orbit'] }] };
  assert.deepEqual(rescorePlan(p).clips[0].camera, ['orbit']);
});

test('parsing a match again keeps the camera choices made in clips.json', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { keepCameraChoices } = await import('../src/pipeline.js');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-cam-')), 'clips.json');
  fs.writeFileSync(file, JSON.stringify({ clips: [{ ...clip(1, 1, 640), camera: 'orbit' }, clip(2, 2, 5640)] }));
  // new clip windows (other settings), same kills
  const fresh = [{ ...clip(1, 1, 600), kills: clip(1, 1, 640).kills }, clip(2, 2, 5640)];
  assert.equal(keepCameraChoices(file, fresh), 1);
  assert.equal(fresh[0].camera, 'orbit');
  assert.equal(fresh[1].camera, undefined);
  fs.rmSync(path.dirname(file), { recursive: true });
});

test('bullet cam: pinned to where the victim died, even when the demo moves them afterwards', () => {
  // from the kill tick on, the demo has the victim at their spectator camera, far away
  const t = tracks();
  const victimRows = [];
  for (let tick = 0; tick <= 3000; tick++) {
    const dead = tick >= 800;
    victimRows.push({ tick, X: dead ? 4000 : tick + 600, Y: dead ? 3000 : 0, Z: dead ? 500 : 0, yaw: 180, pitch: 0, duck_amount: 0, is_alive: !dead });
  }
  t.set(VICTIM, new Track(victimRows));
  const noscope = { weapon: 'awp', noscope: true, headshot: false, distance: 599 * 0.0254 };
  const c = planCameras(plan([clip(1, 1, 640, { kill: noscope })]), { camera: cam({ leadInMoves: [] }), roundEvents }, { tracks: t }).get(1);
  assert.deepEqual(c.moves, ['bulletCam']);
  for (const [, x, y, z] of c.shots[0].keys) {
    assert.ok(x >= 790 && x <= 1400 && Math.abs(y) < 20 && z < 80, `camera stays on the line to where the victim died: ${[x, y, z]}`);
  }
  // pointed at the death spot (x = 1399, at eye height) to the end
  const [, x, y, z, pitch, yaw] = c.shots[0].keys.at(-1);
  assert.ok(Math.abs(yaw) < 20 && pitch > -5, `looking at the body: yaw ${yaw}, pitch ${pitch} from ${[x, y, z]}`);
});

test('bullet cam: skipped when the positions disagree with the kill event, or the victim is a bot, and says why', () => {
  const opts = { camera: cam({ leadInMoves: [] }), roundEvents };
  const why = (clips, t = tracks()) => {
    const c = planCameras(plan(clips), opts, { tracks: t }).get(1);
    assert.deepEqual(c.moves, [], 'no bullet cam');
    assert.equal(cameraTag(clips[0], c), '[cam: no bulletCam]');
    return c.notes.join(' / ');
  };
  const noscope = { weapon: 'awp', noscope: true, headshot: false, distance: 599 * 0.0254 };
  const far = { ...noscope, distance: 40 }; // 40 m = 1575 units, not 600
  assert.match(why([clip(1, 1, 640, { kill: far })]), /victim 15\.2 m away, but the kill says 40\.0 m/);
  const t = tracks();
  t.get(VICTIM).ambiguous = true;
  assert.match(why([clip(1, 1, 640, { kill: noscope })], t), /several players under the victim's id/);
  assert.match(why([clip(1, 1, 640, { kill: { ...noscope, victimSteamId: '0' } })]), /victim is a bot/);
  assert.match(why([clip(1, 1, 640, { kill: { ...noscope, victimSteamId: '77' } })]), /no positions for the victim/);
  assert.match(why([clip(1, 1, 640, { kill: { ...noscope, distance: 2 } })], tracks()), /but the kill says 2\.0 m/);
  const close = tracks();
  close.set(VICTIM, new Track([...Array(3001).keys()].map((tick) => ({ tick, X: tick + 100, Y: 0, Z: 0, yaw: 180, pitch: 0, duck_amount: 0 }))));
  assert.match(why([clip(1, 1, 640, { kill: { ...noscope, distance: 100 * 0.0254 } })], close), /too short \(2\.5 m/);
});

test('pull-out stops where you die', () => {
  const t = tracks();
  const me = [];
  for (let tick = 0; tick <= 3000; tick++) {
    const dead = tick >= 830; // traded 30 ticks after the last kill (800)
    me.push({ tick, X: dead ? -3000 : tick, Y: 0, Z: dead ? 900 : 0, yaw: 0, pitch: 0, duck_amount: 0, is_alive: !dead });
  }
  t.set(ME, new Track(me));
  const c = planCameras(plan([clip(1, 1, 640, { score: 20 })]), { camera: cam({ leadInMoves: [], pullOut: { ...DEFAULT_CAMERA.pullOut, startAfterSeconds: 0.1 } }), roundEvents }, { tracks: t }).get(1);
  if (c) {
    const shot = c.shots.find((s) => s.move === 'pullOut');
    assert.ok(!shot || shot.end < 830, 'not past the death');
    for (const [, x, , z] of shot?.keys ?? []) assert.ok(x > 0 && z < 300, 'never at the spectator camera');
  }
  // with the default start (0.3 s = 19 ticks after the kill) only 10 ticks are left: skipped
  const d = planCameras(plan([clip(1, 1, 640, { score: 20 })]), { camera: cam({ leadInMoves: [] }), roundEvents }, { tracks: t }).get(1);
  assert.equal(d, undefined);
});
