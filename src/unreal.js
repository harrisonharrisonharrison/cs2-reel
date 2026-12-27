// Unreal export: each clip of a match as a JSON file that tools/unreal/cs2reel_import.py turns into
// a Level Sequence in the Unreal Editor. The file has every player's path, view and state, your
// eyes as a camera (with cs2-reel's camera moves, if the clip has any), the grenades, the shots
// and kills, and the slow-motion stretches. All of it is read from the demo: no game, no SFM.
//
// Everything is already in Unreal's space: centimeters, Z up, X forward, Y to the right. Source
// has Y to the left, so Y and the angles are mirrored (unreal.mirrorY). Rotations are Unreal's
// [roll, pitch, yaw] in degrees, unwrapped so they never spin the long way round.
//
// The demo doesn't hold the players' body animation (only where they are and where they look), so
// each player gets "locomotion" segments: idle, walk, run, crouch, crouchWalk, jump. The importer
// lays your animations on them (unreal.animations), each sped up or slowed to match the movement.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { TICK_RATE } from './parse.js';
import { Track, angleDelta, planCameras } from './record/camera.js';

const require = createRequire(import.meta.url);
const demoparser = require('@laihoe/demoparser2');

export const DEFAULT_UNREAL = {
  scale: 2.54, // centimeters per game unit (Source maps are built in inches)
  mirrorY: true, // Source's Y points left, Unreal's right; turn off if players come out mirrored against the map
  offset: [0, 0, 0], // cm, added after scaling: where your map importer put the map's origin
  camera: 'director', // 'director': your eyes plus cs2-reel's camera moves; 'pov': your eyes only
  fov: 106.26, // horizontal degrees: CS2's 90 (a 4:3 value) seen on a 16:9 screen
  padSeconds: 0.5, // extra time kept before and after each clip
  grenades: true,
  shots: true,
  // locomotion (game units per second)
  idleSpeed: 20, // slower than this is standing still
  runSpeed: 160, // faster than this is running (shift-walking is about 130)
  crouchAt: 0.5, // duck amount (0 to 1) from which a player counts as crouched
  minSegmentSeconds: 0.25, // shorter locomotion segments merge into their neighbours
  // used by the importer (paths in your Unreal project); empty: players are plain cylinders
  contentPath: '/Game/CS2Reel',
  playerMesh: '', // a Skeletal Mesh, e.g. /Game/Characters/Mannequins/Meshes/SKM_Manny
  meshYawOffset: -90, // most Unreal characters face +Y; this turns them to face where the player looks
  animations: {}, // state → { asset: '/Game/…/MM_Run_Fwd', speed: 250 } (speed: units/s the animation is made for)
  keyStep: 1, // keep every Nth tick as a key (1: all 64 a second)
};

const LOCOMOTION_SPEEDS = { idle: 0, walk: 130, run: 250, crouch: 0, crouchWalk: 85, jump: 0 };
const TEAMS = { 2: 'T', 3: 'CT' };
const round = (v, d = 2) => +v.toFixed(d);

/** A game-space point in Unreal space (cm). */
export function toUnrealPoint({ x, y, z }, u = DEFAULT_UNREAL) {
  const s = u.scale ?? 2.54;
  const [ox, oy, oz] = u.offset ?? [0, 0, 0];
  return [round(x * s + ox), round((u.mirrorY === false ? y : -y) * s + oy), round(z * s + oz)];
}

/** Game view angles as Unreal [roll, pitch, yaw]: Source pitch is positive looking down. */
export function toUnrealRotation({ pitch, yaw }, u = DEFAULT_UNREAL) {
  const m = u.mirrorY === false ? 1 : -1;
  return [0, round(-pitch, 3), round(m * yaw, 3)];
}

/** Makes a list of angles continuous (no jump from 179 to -179), so interpolation turns the short way. */
export function unwrapAngles(values) {
  const out = [];
  for (const v of values) out.push(out.length ? round(out.at(-1) + angleDelta(out.at(-1), v), 3) : v);
  return out;
}

const smooth = (u) => {
  u = Math.min(1, Math.max(0, u));
  return u * u * u * (u * (u * 6 - 15) + 10);
};
const mix = (a, b, w) => ({
  x: a.x + (b.x - a.x) * w, y: a.y + (b.y - a.y) * w, z: a.z + (b.z - a.z) * w,
  pitch: a.pitch + (b.pitch - a.pitch) * w, yaw: a.yaw + angleDelta(a.yaw, b.yaw) * w,
});
const keyPose = (k) => ({ x: k[1], y: k[2], z: k[3], pitch: k[4], yaw: k[5] });

/** Catmull-Rom through a shot's keys [[tick, x, y, z, pitch, yaw]], as the HLAE agent plays them. */
export function shotPose(keys, t) {
  const last = keys.length - 1;
  if (t <= keys[0][0]) return keyPose(keys[0]);
  if (t >= keys[last][0]) return keyPose(keys[last]);
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  const k0 = keys[Math.max(0, lo - 1)];
  const k1 = keys[lo];
  const k2 = keys[hi];
  const k3 = keys[Math.min(last, hi + 1)];
  const u = (t - k1[0]) / (k2[0] - k1[0]);
  const cr = (a, b, c, d) => 0.5 * (2 * b + (c - a) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (3 * b - a - 3 * c + d) * u * u * u);
  const y1 = k1[5];
  const y0 = y1 + angleDelta(y1, k0[5]);
  const y2 = y1 + angleDelta(y1, k2[5]);
  const y3 = y2 + angleDelta(k2[5], k3[5]);
  return {
    x: cr(k0[1], k1[1], k2[1], k3[1]), y: cr(k0[2], k1[2], k2[2], k3[2]), z: cr(k0[3], k1[3], k2[3], k3[3]),
    pitch: cr(k0[4], k1[4], k2[4], k3[4]), yaw: cr(y0, y1, y2, y3),
  };
}

/**
 * Where the director camera is at a tick: in your eyes, except during a camera move, which blends
 * in from and out to your eyes like it does when recording. A move that opens the clip holds its
 * first pose before it starts; one that closes it holds its last pose after it ends.
 */
export function directorPose(t, eye, shots, { recStart, recEnd }) {
  const shot = shots.find((s) => (s.start <= recStart ? -Infinity : s.start) <= t && (s.end >= recEnd || t <= s.end));
  if (!shot) return eye;
  let pose = shotPose(shot.keys, t);
  if (eye && shot.blendIn > 0 && t > shot.start && t < shot.start + shot.blendIn) pose = mix(eye, pose, smooth((t - shot.start) / shot.blendIn));
  if (eye && shot.blendOut > 0 && t > shot.end - shot.blendOut && t <= shot.end) pose = mix(pose, eye, smooth((t - (shot.end - shot.blendOut)) / shot.blendOut));
  return pose;
}

/**
 * Locomotion segments from a player's samples [{t (s), x, y, z, duck, airborne, alive}]: idle,
 * walk, run, crouch, crouchWalk or jump, each with its average speed (units/s). Dead time is left
 * out. Segments shorter than minSegmentSeconds join the one before (or after) them.
 */
export function locomotion(samples, u = DEFAULT_UNREAL) {
  const o = { ...DEFAULT_UNREAL, ...u };
  if (samples.length < 2) return [];
  // horizontal speed over about ±4 ticks: per-tick positions are too jittery for a state
  const speedAt = (i) => {
    const a = samples[Math.max(0, i - 4)];
    const b = samples[Math.min(samples.length - 1, i + 4)];
    const dt = b.t - a.t;
    return dt > 0 ? Math.hypot(b.x - a.x, b.y - a.y) / dt : 0;
  };
  const stateOf = (s, v) => {
    if (s.airborne) return 'jump';
    const moving = v >= o.idleSpeed;
    if ((s.duck ?? 0) >= o.crouchAt) return moving ? 'crouchWalk' : 'crouch';
    if (!moving) return 'idle';
    return v >= o.runSpeed ? 'run' : 'walk';
  };
  const raw = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const next = samples[i + 1];
    const end = next ? next.t : s.t;
    if (!s.alive) continue;
    const v = speedAt(i);
    const state = stateOf(s, v);
    const last = raw.at(-1);
    if (last && last.state === state && Math.abs(last.end - s.t) < 1e-6) {
      last.end = end;
      last.speedSum += v * (end - s.t);
    } else {
      raw.push({ state, start: s.t, end, speedSum: v * (end - s.t) });
    }
  }
  // short segments join a neighbour (only one that touches it: a gap is death)
  const merged = [];
  for (const seg of raw) {
    const prev = merged.at(-1);
    const touches = prev && Math.abs(prev.end - seg.start) < 1e-6;
    if (touches && (seg.end - seg.start < o.minSegmentSeconds || prev.end - prev.start < o.minSegmentSeconds)) {
      const keep = prev.end - prev.start >= seg.end - seg.start ? prev.state : seg.state;
      prev.state = keep;
      prev.end = seg.end;
      prev.speedSum += seg.speedSum;
    } else {
      merged.push({ ...seg });
    }
  }
  // neighbours that ended up in the same state become one
  const out = [];
  for (const seg of merged) {
    const prev = out.at(-1);
    if (prev && prev.state === seg.state && Math.abs(prev.end - seg.start) < 1e-6) {
      prev.end = seg.end;
      prev.speedSum += seg.speedSum;
    } else out.push({ ...seg });
  }
  return out
    .filter((s) => s.end > s.start)
    .map((s) => ({ state: s.state, start: round(s.start, 3), end: round(s.end, 3), speed: Math.round(s.speedSum / (s.end - s.start)) }));
}

/** Changes of a value over the samples: [[t, value], …], the first sample included. */
function changes(samples, get) {
  const out = [];
  for (const s of samples) {
    const v = get(s);
    if (!out.length || out.at(-1)[1] !== v) out.push([s.t, v]);
  }
  return out;
}

/** A player's id in the export: bots all share steamid 0, so they go by name. */
const playerKey = (r) => (!r.steamid || r.steamid === '0' ? `bot:${r.name}` : r.steamid);

/**
 * The export of one clip.
 * @param data {rows: parseTicks rows (all players, the clip's ticks), grenades, deaths, shots: events,
 *        camera: planClipCamera result or null}
 */
export function exportClip(plan, clip, data, u = DEFAULT_UNREAL) {
  const o = { ...DEFAULT_UNREAL, ...u };
  const tickRate = plan.tickRate ?? TICK_RATE;
  const pad = Math.round(o.padSeconds * tickRate);
  const cam = data.camera?.shots?.length ? data.camera : null;
  const recStart = cam?.recordStartTick ?? clip.startTick;
  const recEnd = cam?.recordEndTick ?? clip.endTick;
  const from = Math.max(1, recStart - pad);
  const to = recEnd + pad;
  const time = (tick) => round((tick - from) / tickRate, 6);
  const step = Math.max(1, Math.round(o.keyStep));
  const inClip = (tick) => tick >= from && tick <= to;

  const byPlayer = new Map();
  for (const r of data.rows) {
    if (!inClip(r.tick) || r.X == null) continue;
    const k = playerKey(r);
    if (!byPlayer.has(k)) byPlayer.set(k, []);
    byPlayer.get(k).push(r);
  }

  const players = [];
  let you = null;
  for (const [key, rows] of byPlayer) {
    rows.sort((a, b) => a.tick - b.tick);
    // several bots under one name would be one jumpy track: keep the first row per tick
    const seen = new Set();
    const unique = rows.filter((r) => (seen.has(r.tick) ? false : seen.add(r.tick)));
    const samples = unique.map((r) => ({
      t: time(r.tick), tick: r.tick, x: r.X, y: r.Y, z: r.Z, yaw: r.yaw ?? 0, pitch: r.pitch ?? 0,
      duck: r.duck_amount ?? 0, airborne: Boolean(r.is_airborne), alive: r.is_alive !== false, weapon: r.active_weapon_name ?? null,
    }));
    const kept = samples.filter((_, i) => i % step === 0 || i === samples.length - 1);
    const yaws = unwrapAngles(kept.map((s) => toUnrealRotation(s, o)[2]));
    const last = unique.at(-1);
    const isYou = key === plan.player.steamId;
    const p = {
      id: key,
      name: last.name,
      team: TEAMS[last.team_num] ?? String(last.team_num ?? ''),
      you: isYou,
      // feet position and body facing: [t, x, y, z, yaw, pitch, duck]
      keys: kept.map((s, i) => [s.t, ...toUnrealPoint(s, o), yaws[i], toUnrealRotation(s, o)[1], round(s.duck, 3)]),
      alive: changes(samples, (s) => s.alive),
      weapons: changes(samples, (s) => s.weapon),
      locomotion: locomotion(samples, o),
    };
    players.push(p);
    if (isYou) you = { track: new Track(unique), samples };
  }
  players.sort((a, b) => Number(b.you) - Number(a.you) || a.team.localeCompare(b.team) || a.name.localeCompare(b.name));

  // the camera: your eyes, with the clip's camera moves in director mode
  let camera = null;
  if (you) {
    const shots = o.camera === 'pov' || !cam ? [] : cam.shots;
    const poses = [];
    for (let tick = from; tick <= to; tick += step) {
      const r = you.track.row(tick);
      const eye = r && { ...you.track.eye(tick), pitch: r.pitch ?? 0, yaw: r.yaw ?? 0 };
      const pose = directorPose(tick, eye, shots, { recStart, recEnd });
      if (pose) poses.push([time(tick), pose]);
    }
    const yaws = unwrapAngles(poses.map(([, p]) => toUnrealRotation(p, o)[2]));
    camera = {
      mode: shots.length ? 'director' : 'pov',
      moves: shots.length ? cam.moves : [],
      fov: o.fov,
      // [t, x, y, z, roll, pitch, yaw]
      keys: poses.map(([t, p], i) => [t, ...toUnrealPoint(p, o), 0, toUnrealRotation(p, o)[1], yaws[i]]),
    };
  }

  const names = new Map(players.map((p) => [p.id, p.name]));
  const kills = (data.deaths ?? [])
    .filter((d) => inClip(d.tick))
    .map((d) => ({
      t: time(d.tick),
      attacker: d.attacker_name ?? names.get(d.attacker_steamid) ?? null,
      victim: d.user_name ?? names.get(d.user_steamid) ?? null,
      weapon: d.weapon ?? null,
      headshot: Boolean(d.headshot),
      yours: d.attacker_steamid === plan.player.steamId,
    }));
  const shots = o.shots
    ? (data.shots ?? []).filter((s) => inClip(s.tick)).map((s) => ({ t: time(s.tick), player: s.user_name ?? null, weapon: s.weapon ?? null }))
    : [];

  const grenades = [];
  if (o.grenades) {
    const byId = new Map();
    for (const g of data.grenades ?? []) {
      if (!inClip(g.tick) || g.x == null) continue;
      if (!byId.has(g.grenade_entity_id)) byId.set(g.grenade_entity_id, []);
      byId.get(g.grenade_entity_id).push(g);
    }
    for (const [id, rows] of byId) {
      rows.sort((a, b) => a.tick - b.tick);
      // a landed grenade sits still (a smoke for 20 s): keep it until it stops, plus a second
      let lastMove = 0;
      for (let i = 1; i < rows.length; i++) {
        if (Math.hypot(rows[i].x - rows[i - 1].x, rows[i].y - rows[i - 1].y, rows[i].z - rows[i - 1].z) > 0.5) lastMove = i;
      }
      if (lastMove === 0) continue; // already lying still when the clip starts
      const until = rows[lastMove].tick + tickRate;
      const kept = rows.filter((r, i) => r.tick <= until && (i % step === 0 || i === rows.length - 1));
      grenades.push({
        id,
        type: String(rows[0].grenade_type ?? '').replace(/^C|Projectile$/g, '').replace(/Grenade$/, '') || 'grenade',
        thrower: rows[0].name ?? null,
        keys: kept.map((r) => [time(r.tick), ...toUnrealPoint(r, o)]),
      });
    }
  }

  const slow = (cam?.slow ?? []).map((s) => ({ start: time(s.startTick), end: time(s.endTick) }));

  return {
    version: 1,
    kind: 'cs2reel-unreal-clip',
    match: data.match ?? null,
    map: plan.map,
    player: plan.player.name,
    clip: { index: clip.index, round: clip.round, score: clip.score ?? null, tags: clip.tags ?? [], highlight: Boolean(clip.highlight) },
    tickRate,
    startTick: from,
    endTick: to,
    duration: time(to),
    coordinates: { units: 'cm', scale: o.scale, mirrorY: o.mirrorY !== false, offset: o.offset, rotation: '[roll, pitch, yaw] degrees, Unreal axes' },
    importer: {
      contentPath: o.contentPath,
      playerMesh: o.playerMesh,
      meshYawOffset: o.meshYawOffset,
      animations: Object.fromEntries(Object.entries(o.animations ?? {}).map(([k, v]) => [k, {
        asset: typeof v === 'string' ? v : v.asset,
        speed: (typeof v === 'object' && v.speed) || LOCOMOTION_SPEEDS[k] || 0,
      }])),
    },
    camera,
    players,
    kills,
    shots,
    grenades,
    slow,
    slowSpeed: data.slowSpeed ?? 0.25,
  };
}

/**
 * Exports the clips of a match (only the highlights with onlyHighlights, or the clips numbered in
 * `only`) to outDir/clipNN.json. Reads the demo in one pass for the players, plus once for grenades.
 * @returns {files: string[], clips: number[]}
 */
export function exportMatch(plan, cfg, { outDir, match = null, onlyHighlights = false, only = null, log = console.log, readers = {} } = {}) {
  const u = { ...DEFAULT_UNREAL, ...cfg.unreal };
  if (!fs.existsSync(plan.demo)) throw new Error(`The demo ${plan.demo} is gone (deleted after the reel was built?). The export reads it: fetch the match again, or set cleanup.deleteDemoAfterReel to false.`);
  let clips = plan.clips.filter((c) => c.skip !== true);
  if (onlyHighlights) clips = clips.filter((c) => c.highlight);
  // the camera moves take turns over these clips, as when recording them: a clip picked with
  // `only` gets the same moves it would get in a full export
  const planned = clips;
  if (only?.length) {
    const unknown = only.filter((n) => !plan.clips.some((c) => c.index === n));
    if (unknown.length) throw new Error(`No clip #${unknown.join(', #')} in this match (see "highlights <match> --all").`);
    clips = plan.clips.filter((c) => only.includes(c.index));
  }
  if (!clips.length) throw new Error(onlyHighlights ? 'None of the clips is a highlight.' : 'No clips to export.');

  const tickRate = plan.tickRate ?? TICK_RATE;
  const cameras = u.camera === 'pov' || !cfg.camera?.enabled
    ? new Map()
    : (readers.cameras ?? ((p) => planCameras(p, { camera: cfg.camera, highlights: cfg.highlights })))({ ...plan, clips: planned.length ? planned : clips });
  const pad = Math.round(u.padSeconds * tickRate);
  const windows = clips.map((c) => {
    const cam = cameras.get(c.index);
    const has = cam?.shots?.length;
    return [Math.max(1, (has ? cam.recordStartTick : c.startTick) - pad), (has ? cam.recordEndTick : c.endTick) + pad];
  });
  const ticks = [...new Set(windows.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)))].sort((a, b) => a - b);

  log(`reading ${clips.length} clip(s) from ${path.basename(plan.demo)}…`);
  const read = readers.ticks ?? ((t) => demoparser.parseTicks(plan.demo, ['X', 'Y', 'Z', 'yaw', 'pitch', 'duck_amount', 'is_alive', 'is_airborne', 'active_weapon_name', 'team_num'], t));
  const rows = read(ticks);
  const deaths = (readers.deaths ?? (() => demoparser.parseEvent(plan.demo, 'player_death')))();
  const shots = u.shots ? (readers.shots ?? (() => demoparser.parseEvent(plan.demo, 'weapon_fire')))() : [];
  const grenades = u.grenades ? (readers.grenades ?? (() => demoparser.parseGrenades(plan.demo)))() : [];

  fs.mkdirSync(outDir, { recursive: true });
  const files = [];
  for (const clip of clips) {
    const out = exportClip(plan, clip, { match, rows, deaths, shots, grenades, camera: cameras.get(clip.index) ?? null, slowSpeed: cfg.effects?.slowMotionSpeed }, u);
    const file = path.join(outDir, `clip${String(clip.index).padStart(2, '0')}.json`);
    fs.writeFileSync(file, JSON.stringify(out));
    files.push(file);
    const extras = [out.camera?.moves.length && out.camera.moves.join(', '), out.grenades.length && `${out.grenades.length} grenade(s)`].filter(Boolean);
    log(`clip #${clip.index} (round ${clip.round}): ${out.duration.toFixed(1)}s, ${out.players.length} players${extras.length ? `, ${extras.join(', ')}` : ''} → ${path.basename(file)}`);
  }
  return { files, clips: clips.map((c) => c.index) };
}

/** The line to paste into Unreal's Output Log (Cmd) to import an export folder. */
export function importCommand(dir) {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'unreal', 'cs2reel_import.py');
  const slash = (p) => p.replace(/\\/g, '/');
  return `py "${slash(script)}" "${slash(path.resolve(dir))}"`;
}
