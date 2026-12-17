// Camera move planning (src/record/camera.js) on made-up tracks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CAMERA, Track, keepNearPath, planCameras } from '../src/record/camera.js';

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
  const k = { tick: startTick + 160, victimSteamId: VICTIM, weapon: 'ak47', headshot: true, distance: 10, ...kill };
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
  const atKill = shot.keys.find((k) => k[0] === K);
  // stops short of the victim (eyes at x = 1400 + …): standOff units back along the line
  assert.ok(near(atKill[1], 800 + 600 - DEFAULT_CAMERA.bulletCam.standOff, 0.5), `at the kill: ${atKill}`);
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
