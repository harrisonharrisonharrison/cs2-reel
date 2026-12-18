// Camera moves for highlight clips, planned from the demo's record of where you were and where
// you looked on every tick. The in-game agent (hlae/cs2reel-agent.js) plays them back: it sets
// the camera on every rendered frame, and blends the end of a move into your live eye position
// and view, so the switch to first person is seamless.
//
// Lead-ins (one per clip, before its first kill, taken in turn from camera.leadInMoves):
//   flyIn         starts wide behind and above you, glides into your eyes
//   chase         follows behind and above you along the path you walked, drops into your eyes
//   orbit         half circle around you at a short radius, ends in your eyes
//   reverseChase  ahead of you on the path you're about to walk, looking back; whips into your eyes
// During the clip:
//   bulletCam     on a chosen kill: leaves your eyes along the bullet's line, in slow motion,
//                 and watches the body fall, then cuts back to first person
//   pullOut       after the last kill of a big highlight: leaves your eyes and rises
//
// There is no map geometry to test against, so the camera stays close to places known to be
// open: the path you walked (and will walk), and for the bullet cam the bullet's own line.
// Points further than maxDistanceFromPath from that path are pulled back to it.
import { createRequire } from 'node:module';
import { DEFAULT_RULES, DEFAULT_WEIGHTS, killPoints } from '../highlights.js';
import { TICK_RATE } from '../parse.js';

const require = createRequire(import.meta.url);
const demoparser = require('@laihoe/demoparser2');

export const DEFAULT_CAMERA = {
  enabled: true,
  onlyHighlights: true, // camera moves on highlight clips only; other clips stay first person
  leadInMoves: ['flyIn', 'chase', 'orbit', 'reverseChase'], // taken in turn, skipping ones that don't fit
  leadInSeconds: 1.75,
  blendSeconds: 0.45, // the last part of a lead-in glides into your live eye position and view
  maxDistanceFromPath: 160, // units; how far the camera may stray from where you walked
  maxHeightAboveEyes: 80, // units; how high above your eyes (ceilings)
  flyIn: { distance: 220, height: 110 },
  chase: { lagSeconds: 0.5, height: 36, minPathUnits: 90 },
  orbit: { radius: 90, height: 18, degrees: 180 },
  reverseChase: { aheadSeconds: 0.6, height: 16, minPathUnits: 70 },
  bulletCam: {
    enabled: true,
    tags: ['ONE TAP', 'LONG SHOT', 'NOSCOPE'], // kills that get it (at most one per clip)
    beforeSeconds: 0.15, // in your eyes, looking down the line, before the shot (game time; all of it plays slowed)
    speed: 3000, // units a second of game time the camera flies at, on average…
    minFlightSeconds: 0.12, // …taking at least this long…
    maxFlightSeconds: 0.45, // …and at most this long
    afterSeconds: 0.5, // watching the body fall after arriving
    standOff: 55, // stops this far short of the victim
    minDistance: 150,
  },
  pullOut: { enabled: true, minScore: 15, startAfterSeconds: 0.3, seconds: 1.1, rise: 85, back: 45 },
  // spectator modes during a move (free camera: your player model shows) and after it (first person)
  freeModeCommand: 'spec_mode 4',
  eyeModeCommand: 'spec_mode 2',
  freeLeadTicks: 16, // a move that opens a clip takes over this long before recording starts
  eyeSwitchTicks: 2, // first person is asked for this long before a move ends in the eyes
  smoothSeconds: 0.35, // camera paths and aim points are smoothed over about this long
};

const EYE_HEIGHT = 64; // standing; crouched is about 46
const CHEST = 46;
const KEY_STEP = 2; // a keyframe every 2 ticks; the agent interpolates between them

// ---------- small vector and angle helpers (Source: yaw around z, pitch positive = down) ----------
const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const mul = (a, s) => ({ x: a.x * s, y: a.y * s, z: a.z * s });
const len = (a) => Math.hypot(a.x, a.y, a.z);
const len2d = (a) => Math.hypot(a.x, a.y);
const lerp = (a, b, w) => add(a, mul(sub(b, a), w));
const up = (h) => ({ x: 0, y: 0, z: h });
const clamp01 = (u) => Math.min(1, Math.max(0, u));
export const smooth = (u) => {
  u = clamp01(u);
  return u * u * u * (u * (u * 6 - 15) + 10); // smootherstep: no jolt at either end
};
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export function flatForward(yaw) {
  return { x: Math.cos(rad(yaw)), y: Math.sin(rad(yaw)), z: 0 };
}

export function lookAt(from, to) {
  const d = sub(to, from);
  return { yaw: deg(Math.atan2(d.y, d.x)), pitch: -deg(Math.atan2(d.z, len2d(d))) };
}

export function angleDelta(a, b) {
  return ((((b - a) % 360) + 540) % 360) - 180;
}

export function lerpView(a, b, w) {
  return { yaw: a.yaw + angleDelta(a.yaw, b.yaw) * w, pitch: a.pitch + (b.pitch - a.pitch) * w };
}

// ---------- tracks: a player's position and view, any tick ----------
export class Track {
  /** @param rows parseTicks rows for one player, any order */
  constructor(rows) {
    this.byTick = new Map(rows.map((r) => [r.tick, r]));
    this.ticks = [...this.byTick.keys()].sort((a, b) => a - b);
  }

  row(tick) {
    const t = Math.round(tick);
    if (this.byTick.has(t)) return this.byTick.get(t);
    // nearest known tick
    const ts = this.ticks;
    if (!ts.length) return null;
    let lo = 0;
    let hi = ts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ts[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    const a = ts[Math.max(0, lo - 1)];
    const b = ts[lo];
    return this.byTick.get(Math.abs(a - t) <= Math.abs(b - t) ? a : b);
  }

  origin(tick) {
    const r = this.row(tick);
    return r && { x: r.X, y: r.Y, z: r.Z };
  }

  eye(tick) {
    const r = this.row(tick);
    return r && { x: r.X, y: r.Y, z: r.Z + EYE_HEIGHT - 18 * (r.duck_amount ?? 0) };
  }

  chest(tick) {
    const r = this.row(tick);
    return r && { x: r.X, y: r.Y, z: r.Z + CHEST - 14 * (r.duck_amount ?? 0) };
  }

  view(tick) {
    const r = this.row(tick);
    return r && { yaw: r.yaw, pitch: r.pitch };
  }

  /**
   * fn (eye, chest, view: any of the above) averaged around a tick, gaussian-weighted over about
   * `seconds`, so the camera rides through strafing, crouch bobs and mouse twitches.
   */
  smoothed(fn, tick, seconds, tickRate = TICK_RATE) {
    const half = Math.max(1, Math.round((seconds * tickRate) / 2));
    const sigma = half / 2;
    let w = 0;
    let acc = null;
    let yaw0 = null;
    for (let d = -half; d <= half; d++) {
      const v = this[fn](tick + d);
      if (!v) continue;
      const k = Math.exp(-(d * d) / (2 * sigma * sigma));
      if (!acc) acc = Object.fromEntries(Object.keys(v).map((key) => [key, 0]));
      for (const key of Object.keys(v)) {
        let x = v[key];
        if (key === 'yaw') {
          yaw0 ??= x;
          x = yaw0 + angleDelta(yaw0, x);
        }
        acc[key] += k * x;
      }
      w += k;
    }
    if (!acc) return this[fn](tick);
    for (const key of Object.keys(acc)) acc[key] /= w;
    return acc;
  }

  /**
   * Alive on this tick? Once a player is dead, the demo's position for them can follow their
   * spectator camera around the map instead of their body, so nothing after death is used.
   */
  alive(tick) {
    const r = this.row(tick);
    return Boolean(r) && r.is_alive !== false && !(typeof r.health === 'number' && r.health <= 0);
  }

  /** The last tick at or before `tick` the player was alive (looking back up to `back` ticks). */
  lastAlive(tick, back = 128) {
    for (let t = Math.round(tick); t >= tick - back; t--) if (this.alive(t)) return t;
    return null;
  }

  /** The first tick in [from, to] the player is dead, or Infinity. */
  firstDead(from, to) {
    for (let t = Math.round(from); t <= to; t++) if (!this.alive(t)) return t;
    return Infinity;
  }

  /** Distance walked (horizontally) between two ticks. */
  walked(from, to) {
    let total = 0;
    let prev = null;
    for (let t = from; t <= to; t += 4) {
      const p = this.origin(t);
      if (prev && p) total += len2d(sub(p, prev));
      prev = p;
    }
    return total;
  }
}

/** Keeps a camera point near the walked path (no map geometry to test against). */
export function keepNearPath(point, pathEyes, cam) {
  if (!pathEyes.length) return point;
  let best = pathEyes[0];
  let bestD = Infinity;
  for (const e of pathEyes) {
    const d = len2d(sub(point, e));
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  let p = { ...point };
  if (bestD > cam.maxDistanceFromPath) {
    const off = sub(p, best);
    const s = cam.maxDistanceFromPath / bestD;
    p = { x: best.x + off.x * s, y: best.y + off.y * s, z: p.z };
  }
  p.z = Math.min(p.z, best.z + cam.maxHeightAboveEyes);
  p.z = Math.max(p.z, best.z - EYE_HEIGHT + 12); // not under the floor
  return p;
}

function pathEyes(track, from, to) {
  const out = [];
  for (let t = from; t <= to; t += 4) {
    const e = track.eye(t);
    if (e) out.push(e);
  }
  return out;
}

function keysFor(start, end, poseAt) {
  const keys = [];
  for (let t = start; t < end; t += KEY_STEP) keys.push(t);
  keys.push(end);
  return keys.map((t) => {
    const p = poseAt(t, end === start ? 1 : (t - start) / (end - start));
    return [t, +p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), +p.pitch.toFixed(3), +p.yaw.toFixed(3)];
  });
}

// ---------- the moves ----------
/** Each returns {keys} or null when it doesn't fit this moment. */
export const LEAD_INS = {
  flyIn(track, S, C, cam, near) {
    const endEye = track.eye(C);
    const endView = track.view(C);
    if (!endEye || !endView) return null;
    const w = cam.smoothSeconds;
    const back = mul(flatForward(endView.yaw), -cam.flyIn.distance);
    const A = near(add(add(endEye, back), up(cam.flyIn.height)));
    return {
      keys: smoothKeys(keysFor(S, C, (t, u) => {
        const e = smooth(u);
        // aims at the smoothed path, arriving on the exact eyes and view at the end
        const eye = lerp(track.smoothed('eye', t, w), track.eye(t), smooth((u - 0.5) / 0.5));
        const pos = lerp(A, eye, e);
        const chest = track.smoothed('chest', t, w);
        const toPlayer = len(sub(chest, pos)) > 8 ? lookAt(pos, chest) : track.view(t);
        return { ...pos, ...lerpView(toPlayer, arrivingView(track, t, u, w), smooth((u - 0.45) / 0.55)) };
      })),
    };
  },

  chase(track, S, C, cam, near, tickRate) {
    const lag = Math.round(cam.chase.lagSeconds * tickRate);
    if (track.walked(S - lag, C) < cam.chase.minPathUnits) return null;
    const w = cam.smoothSeconds;
    return {
      keys: smoothKeys(keysFor(S, C, (t, u) => {
        const pos = near(add(track.smoothed('eye', t - lag, w * 1.5), up(cam.chase.height)));
        const look = lookAt(pos, track.smoothed('chest', t, w));
        return { ...pos, ...lerpView(look, arrivingView(track, t, u, w), smooth((u - 0.6) / 0.4)) };
      })),
    };
  },

  orbit(track, S, C, cam, near) {
    const endView = track.view(C);
    if (!endView) return null;
    const w = cam.smoothSeconds;
    const endAngle = endView.yaw + 180; // finishes behind you, facing where you look
    return {
      keys: smoothKeys(keysFor(S, C, (t, u) => {
        const a = rad(endAngle - cam.orbit.degrees * (1 - smooth(u)));
        const c = track.smoothed('chest', t, w);
        const pos = near({ x: c.x + Math.cos(a) * cam.orbit.radius, y: c.y + Math.sin(a) * cam.orbit.radius, z: c.z + cam.orbit.height });
        return { ...pos, ...lerpView(lookAt(pos, c), arrivingView(track, t, u, w), smooth((u - 0.7) / 0.3)) };
      })),
    };
  },

  reverseChase(track, S, C, cam, near, tickRate) {
    const ahead = Math.round(cam.reverseChase.aheadSeconds * tickRate);
    if (track.walked(S, C + ahead) < cam.reverseChase.minPathUnits) return null;
    const w = cam.smoothSeconds;
    return {
      keys: smoothKeys(keysFor(S, C, (t) => {
        const pos = near(add(track.smoothed('eye', Math.min(t + ahead, C + ahead), w * 1.5), up(cam.reverseChase.height)));
        return { ...pos, ...lookAt(pos, track.smoothed('chest', t, w)) };
      })),
    };
  },
};

/** The player's view, smoothed until late in the move, then exactly theirs at the end. */
function arrivingView(track, t, u, w) {
  return lerpView(track.smoothed('view', t, w), track.view(t), smooth((u - 0.7) / 0.3));
}

/**
 * Evens out the kinks keepNearPath and the path leave in a list of keys: each key averaged with
 * its neighbours (radius keys either side, fewer near the ends, so the first and last keys stay
 * exactly where they are).
 */
export function smoothKeys(keys, radius = 3) {
  return keys.map((k, i) => {
    const r = Math.min(radius, i, keys.length - 1 - i);
    if (r === 0) return k;
    const out = [k[0], 0, 0, 0, 0, 0];
    let w = 0;
    for (let d = -r; d <= r; d++) {
      const q = keys[i + d];
      const wt = r + 1 - Math.abs(d);
      for (let j = 1; j <= 4; j++) out[j] += wt * q[j];
      out[5] += wt * (k[5] + angleDelta(k[5], q[5]));
      w += wt;
    }
    for (let j = 1; j <= 5; j++) out[j] = +(out[j] / w).toFixed(j >= 4 ? 3 : 2);
    return out;
  });
}

export function bulletCam(track, victim, K, cam, tickRate, { expectedDistance = null } = {}) {
  const bc = cam.bulletCam;
  // where the victim was when the shot hit: their last alive tick (on the kill tick itself they
  // are already dead, and from then on their position can be their spectator camera's)
  const Kv = victim.lastAlive(K, 16);
  const Ks = track.lastAlive(K, 16);
  if (Kv === null) return { skip: "the demo has the victim dead (or nowhere) for the 16 ticks before the kill" };
  if (Ks === null) return { skip: 'the demo has you dead (or nowhere) for the 16 ticks before the kill' };
  const from = track.eye(Ks);
  const head = victim.eye(Kv);
  const body = victim.origin(Kv);
  if (!from || !head || !body) return { skip: 'positions missing at the kill' };
  const line = sub(head, from);
  const dist = len(line);
  const m = (u) => `${(u * 0.0254).toFixed(1)} m`;
  if (dist < bc.minDistance) return { skip: `the shot is too short (${m(dist)}, camera.bulletCam.minDistance is ${m(bc.minDistance)})` };
  // the kill event says how far the shot went: if the positions disagree, don't fly anywhere
  if (expectedDistance != null && Math.abs(dist - expectedDistance) > Math.max(80, 0.2 * expectedDistance)) {
    return { skip: `the demo puts the victim ${m(dist)} away, but the kill says ${m(expectedDistance)}: not trusted` };
  }
  const dir = mul(line, 1 / dist);
  const stop = add(from, mul(dir, dist - bc.standOff));
  const side = mul({ x: -dir.y, y: dir.x, z: 0 }, 18); // a slight drift while the body falls
  const aim = lookAt(from, head);
  // in your eyes looking down the line until the shot, then off with the bullet: the flight
  // takes longer the farther it goes, and speeds up and brakes smoothly
  const pre = Math.max(2, Math.round(bc.beforeSeconds * tickRate));
  const flightSeconds = Math.min(bc.maxFlightSeconds, Math.max(bc.minFlightSeconds, (dist - bc.standOff) / bc.speed));
  const F = Math.max(4, Math.round(flightSeconds * tickRate));
  const post = Math.max(2, Math.round(bc.afterSeconds * tickRate));
  const wait = keysFor(K - pre, K, () => ({ ...from, ...aim }));
  const flight = keysFor(K, K + F, (t, u) => ({ ...lerp(from, stop, smooth(u)), ...aim }));
  // watching the body go down where it fell (the game's ragdoll falls from there)
  const fall = keysFor(K + F, K + F + post, (t, u) => {
    const pos = add(stop, mul(side, smooth(u)));
    const target = lerp(head, add(body, up(22)), smooth(u / 0.5));
    return { ...pos, ...lookAt(pos, target) };
  });
  return { keys: [...wait, ...flight.slice(1), ...fall.slice(1)], start: K - pre, end: K + F + post, arrive: K + F };
}

export function pullOut(track, K, cam, tickRate, limitTick) {
  const po = cam.pullOut;
  const S = K + Math.round(po.startAfterSeconds * tickRate);
  // not past your death: from then on your position can be your spectator camera's
  const E = Math.min(limitTick, S + Math.round(po.seconds * tickRate), track.firstDead(K, S + Math.round(po.seconds * tickRate)) - 1);
  if (E - S < tickRate / 4) return null;
  const eye0 = track.eye(S);
  const view0 = track.view(S);
  if (!eye0 || !view0) return null;
  const nearby = pathEyes(track, S - 2 * tickRate, E);
  const near = (p) => keepNearPath(p, nearby, cam);
  const target = near(add(add(eye0, up(po.rise)), mul(flatForward(view0.yaw), -po.back)));
  return {
    start: S,
    end: E,
    keys: keysFor(S, E, (t, u) => {
      const pos = lerp(eye0, target, smooth(u));
      return { ...pos, ...lerpView(view0, lookAt(pos, track.smoothed('chest', t, cam.smoothSeconds)), smooth(u * 1.4)) };
    }),
  };
}

// ---------- choosing moves in clips.json ----------
export const MOVES = ['flyIn', 'chase', 'orbit', 'reverseChase', 'bulletCam', 'pullOut'];
const OFF = new Set(['none', 'off', 'firstPerson']);

/**
 * A clip's "camera" field in clips.json: missing or "auto" lets the planner choose; "none" (or
 * false, or []) means no moves; a move name or a list of them means exactly those.
 * Returns null for automatic, else the list of moves (empty for none).
 */
export function cameraChoice(clip) {
  const v = clip.camera;
  if (v === undefined || v === null || v === 'auto' || v === true) return null;
  if (v === false) return [];
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 1 && OFF.has(list[0])) return [];
  for (const m of list) {
    if (!MOVES.includes(m)) {
      throw new Error(`clips.json, clip ${clip.index}: unknown camera move ${JSON.stringify(m)}. Use "auto", "none" or any of: ${MOVES.join(', ')}.`);
    }
  }
  return [...new Set(list)];
}

/** Checks every clip's "camera" field, so a typo stops the recording before it starts. */
export function checkCameraChoices(plan) {
  for (const clip of plan.clips) cameraChoice(clip);
}

// ---------- planning a clip ----------
function bulletCamKill(clip, cam, highlights, force = false) {
  if (!cam.bulletCam.enabled && !force) return null;
  const { weights = {}, ...rules } = highlights ?? {};
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  const r = { ...DEFAULT_RULES, ...rules };
  const wanted = new Set(cam.bulletCam.tags);
  const candidates = clip.kills.filter((k) => {
    if (k.wallbang) return false; // the bullet went through a wall: so would the camera
    if (force) return true;
    const tags = killPoints(k, k.context ?? {}, w, r).map(([, , tag]) => tag);
    return tags.some((t) => wanted.has(t));
  });
  // the longest shot looks best
  return candidates.sort((a, b) => (b.distance ?? 0) - (a.distance ?? 0))[0] ?? null;
}

/**
 * The camera plan for one clip: when recording starts and ends, the shots for the agent, and the
 * slow-motion stretches the bullet cam needs.
 */
export function planClipCamera(clip, { track, victims, leadIn, cam, tickRate = TICK_RATE, roundStartTick = 0, nextRoundTick = Infinity, highlights, bullet = 'auto', pull = 'auto' }) {
  const shots = [];
  const slow = [];
  const moves = [];
  let recordStartTick = clip.startTick;
  let recordEndTick = clip.endTick;
  const lead = Math.round(cam.leadInSeconds * tickRate);
  const blend = Math.round(cam.blendSeconds * tickRate);
  const C = clip.startTick;
  const S = Math.max(roundStartTick, C - lead);

  if (leadIn && C - S >= tickRate / 2) {
    const nearby = pathEyes(track, S - 2 * tickRate, C + tickRate);
    const near = (p) => keepNearPath(p, nearby, cam);
    const move = LEAD_INS[leadIn]?.(track, S, C, cam, near, tickRate);
    if (move) {
      shots.push({ move: leadIn, start: S, end: C, blendIn: 0, blendOut: Math.min(blend, C - S), keys: move.keys });
      moves.push(leadIn);
      recordStartTick = S;
    }
  }

  const notes = [];
  const bk = bullet === 'off' ? null : bulletCamKill(clip, cam, highlights, bullet === 'force');
  if (bullet === 'force' && !bk) notes.push('bulletCam: no kill to follow (wallbangs are left out)');
  // bots all share steamid 0, so a bot victim's track would be every bot at once: no bullet cam
  const isBot = bk && (!bk.victimSteamId || bk.victimSteamId === '0');
  const victimTrack = bk && !isBot ? victims.get(bk.victimSteamId) : null;
  if (isBot) notes.push('bulletCam: the victim is a bot (bots share one id, so the demo can\'t tell where this one was)');
  else if (bk && !victimTrack) notes.push('bulletCam: the demo has no positions for the victim');
  else if (victimTrack?.ambiguous) notes.push('bulletCam: the demo has several players under the victim\'s id');
  if (bk && victimTrack && !victimTrack.ambiguous) {
    const expectedDistance = typeof bk.distance === 'number' ? bk.distance / 0.0254 : null; // meters → units
    const shot = bulletCam(track, victimTrack, bk.tick, cam, tickRate, { expectedDistance });
    if (shot?.skip) notes.push(`bulletCam: ${shot.skip}`);
    else if (shot && shot.start < recordStartTick) notes.push('bulletCam: it would start before the clip does');
    if (shot && !shot.skip && shot.start >= recordStartTick) {
      // starts in your eyes: a short blend from the live view, then off down the line
      shots.push({ move: 'bulletCam', start: shot.start, end: shot.end, blendIn: Math.round((shot.end - shot.start) / 8), blendOut: 0, keys: shot.keys });
      slow.push({ startTick: shot.start, endTick: shot.end });
      moves.push('bulletCam');
      recordEndTick = Math.max(recordEndTick, Math.min(shot.end + Math.round(tickRate / 2), nextRoundTick - 1));
    }
  }

  const wantPull = pull === 'force' || (pull === 'auto' && cam.pullOut.enabled && (clip.score ?? 0) >= cam.pullOut.minScore);
  if (wantPull && clip.kills.length) {
    const last = clip.kills.at(-1).tick;
    const shot = pullOut(track, last, cam, tickRate, nextRoundTick - 1);
    if (shot && !shots.some((s) => s.end > shot.start)) {
      shots.push({ move: 'pullOut', start: shot.start, end: shot.end, blendIn: Math.round(tickRate / 5), blendOut: 0, keys: shot.keys });
      moves.push('pullOut');
      recordEndTick = shot.end; // the pull-out is the clip's last shot
    }
  }

  return { recordStartTick, recordEndTick, shots, slow, moves, notes };
}

/** Reads the tracks a match's camera moves need, in one pass over the demo. */
export function readTracks(demoPath, ranges, steamIds) {
  const wanted = new Set();
  for (const [a, b] of ranges) for (let t = Math.max(1, Math.floor(a)); t <= b; t++) wanted.add(t);
  if (!wanted.size) return new Map();
  const rows = demoparser.parseTicks(demoPath, ['X', 'Y', 'Z', 'yaw', 'pitch', 'duck_amount', 'is_alive'], [...wanted].sort((x, y) => x - y), [...steamIds]);
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.steamid)) by.set(r.steamid, []);
    by.get(r.steamid).push(r);
  }
  return new Map([...by].map(([id, rs]) => {
    const track = new Track(rs);
    track.ambiguous = track.ticks.length < rs.length; // several players under one id (bots)
    return [id, track];
  }));
}

/**
 * Camera plans for the clips of a match: Map of clip index → plan. Lead-in moves are handed out
 * in turn (camera.leadInMoves), each clip taking the next one that fits; a clip whose "camera"
 * field in clips.json names its moves gets those instead. Each plan says where its moves came
 * from (source "auto" or "clips.json") and which chosen moves didn't fit (missing).
 */
export function planCameras(plan, { camera, highlights, roundEvents }, { tracks } = {}) {
  const cam = { ...DEFAULT_CAMERA, ...camera };
  for (const k of ['flyIn', 'chase', 'orbit', 'reverseChase', 'bulletCam', 'pullOut']) cam[k] = { ...DEFAULT_CAMERA[k], ...camera?.[k] };
  const out = new Map();
  if (!cam.enabled) return out;
  const tickRate = plan.tickRate ?? TICK_RATE;
  const chosen = new Map(plan.clips.map((c) => [c.index, cameraChoice(c)]));
  const clips = plan.clips.filter((c) => {
    const choice = chosen.get(c.index);
    return choice ? choice.length > 0 : !cam.onlyHighlights || c.highlight;
  });
  if (!clips.length) return out;

  roundEvents ??= demoparser.parseEvents(plan.demo, ['round_start']);
  const starts = roundEvents.filter((e) => e.event_name === 'round_start').map((e) => e.tick).sort((a, b) => a - b);
  const margin = 3 * tickRate;
  if (!tracks) {
    const ranges = clips.map((c) => [c.startTick - Math.round(cam.leadInSeconds * tickRate) - margin, c.endTick + margin]);
    const ids = new Set([plan.player.steamId, ...clips.flatMap((c) => c.kills.map((k) => k.victimSteamId))]);
    tracks = readTracks(plan.demo, ranges, ids);
  }
  const track = tracks.get(plan.player.steamId);
  if (!track) return out;

  const rotation = cam.leadInMoves.filter((m) => LEAD_INS[m]);
  let turn = 0;
  const roundsWithLeadIn = new Set();
  for (const clip of clips) {
    const roundStartTick = starts.filter((t) => t <= clip.startTick).at(-1) ?? 0;
    const nextRoundTick = starts.find((t) => t > clip.startTick) ?? Infinity;
    const base = { track, victims: tracks, cam, tickRate, roundStartTick, nextRoundTick, highlights };
    const choice = chosen.get(clip.index);
    let result = null;

    if (choice) {
      // chosen in clips.json: exactly these moves, whatever the score or the rotation
      const opts = { ...base, bullet: choice.includes('bulletCam') ? 'force' : 'off', pull: choice.includes('pullOut') ? 'force' : 'off' };
      for (const leadIn of choice.filter((m) => LEAD_INS[m])) {
        const r = planClipCamera(clip, { ...opts, leadIn });
        if (r.moves.includes(leadIn)) {
          result = r;
          break;
        }
      }
      result ??= planClipCamera(clip, { ...opts, leadIn: null });
      result.source = 'clips.json';
      result.missing = choice.filter((m) => !result.moves.includes(m));
    } else {
      // one lead-in per round: the later clips of a multi-kill carry straight on
      if (!roundsWithLeadIn.has(clip.round)) {
        for (let i = 0; i < rotation.length && !result; i++) {
          const leadIn = rotation[(turn + i) % rotation.length];
          const r = planClipCamera(clip, { ...base, leadIn });
          if (r.moves.includes(leadIn)) {
            result = r;
            turn = (turn + i + 1) % rotation.length;
          }
        }
      }
      result ??= planClipCamera(clip, { ...base, leadIn: null });
      result.source = 'auto';
      result.missing = [];
    }
    if (result.moves.some((m) => LEAD_INS[m])) roundsWithLeadIn.add(clip.round);
    if (result.shots.length || result.missing.length || result.notes?.length) out.set(clip.index, result);
  }
  return out;
}

/**
 * The camera tag "highlights" prints for a clip: the moves it gets, "(clips.json)" when they were
 * chosen there, and chosen moves that don't fit. Empty when the clip stays in first person by default.
 */
export function cameraTag(clip, planned) {
  const choice = cameraChoice(clip);
  if (choice && !choice.length) return '[cam: none (clips.json)]';
  if (!planned) return choice ? `[cam: ${choice.join(', ')} don't fit (clips.json)]` : '';
  const parts = [];
  if (planned.moves.length) parts.push(planned.moves.join(', '));
  if (planned.missing?.length) parts.push(`${planned.missing.join(', ')} ${planned.missing.length > 1 ? "don't" : "doesn't"} fit`);
  else if (planned.notes?.some((n) => n.startsWith('bulletCam:'))) parts.push('no bulletCam');
  if (!parts.length) return '';
  return `[cam: ${parts.join('; ')}${planned.source === 'clips.json' ? ' (clips.json)' : ''}]`;
}
