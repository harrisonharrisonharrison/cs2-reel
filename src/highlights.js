// Scores each clip by how impressive it is, from what the demo recorded: multi-kills and how
// fast they came, clutches, flicks, jumpshots, one-taps, no-scopes and so on. Clips that score
// at least highlights.minScore are marked as highlights, for a frag movie.
//
// Two halves: killContext() reads the extra facts out of the demo, and scoreClips() turns
// clips plus those facts into points. The second is plain data in, data out, so the rules
// are easy to test and tune.
import { createRequire } from 'node:module';
import { TICK_RATE } from './parse.js';

const require = createRequire(import.meta.url);
const demoparser = require('@laihoe/demoparser2');

/** Points for each thing a clip can have. Override any of them under highlights.weights. */
export const DEFAULT_WEIGHTS = {
  kill: 1,
  headshot: 1,
  // your kills in the round; every clip of that round gets it
  multiKill: { 2: 2, 3: 6, 4: 12, 5: 22 },
  // each extra kill in the clip that came quickly after the one before
  fastFollowUp: 2, // within fastFollowUpSeconds
  quickFollowUp: 1, // within quickFollowUpSeconds
  // clutch you won, by how many enemies were alive when you became the last of your team
  clutch: { 1: 4, 2: 8, 3: 13, 4: 19, 5: 26 },
  lostClutchKill: 1, // a kill in a clutch you then lost
  flick: 2, // aim moved at least flickDegrees in the flickWindowSeconds before the kill
  bigFlick: 5, // at least bigFlickDegrees
  noscope: 4,
  jumpshot: 3,
  sniperJumpshot: 3, // on top of jumpshot, with an AWP or scout
  wallbang: 2,
  throughSmoke: 2,
  whileBlind: 3,
  longShot: 2, // sniper kill from at least longShotMeters
  lowHp: 2, // you had at most lowHpHealth
  oneTap: 2, // headshot with the first bullet (not snipers or shotguns)
  knife: 8,
  zeus: 6,
  deagleHeadshot: 1,
  entry: 1, // first kill of the round
  finalKill: 1, // last kill of a round your team won
  eco: 2, // per kill, when your team was on an eco and theirs had bought
  afterRoundEnd: -2, // kills after the round was already over
};

export const DEFAULT_RULES = {
  minScore: 10,
  fastFollowUpSeconds: 1,
  quickFollowUpSeconds: 2,
  flickDegrees: 35,
  bigFlickDegrees: 70,
  flickWindowSeconds: 0.2,
  longShotMeters: 40,
  lowHpHealth: 20,
  ecoTeamValue: 2000, // your team's average equipment value at most this…
  ecoEnemyValue: 3500, // …and theirs at least this
};

const SNIPERS = new Set(['awp', 'ssg08', 'scar20', 'g3sg1']);
const SHOTGUNS = new Set(['nova', 'xm1014', 'sawedoff', 'mag7']);
const isKnife = (w) => /knife|bayonet|karambit|butterfly|dagger/.test(w ?? '');

function viewVector(pitch, yaw) {
  const p = (pitch * Math.PI) / 180;
  const y = (yaw * Math.PI) / 180;
  return [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)];
}

/** Angle in degrees between two views, wrap-around safe. */
export function viewAngle(a, b) {
  const u = viewVector(a.pitch, a.yaw);
  const v = viewVector(b.pitch, b.yaw);
  const dot = Math.min(1, Math.max(-1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]));
  return (Math.acos(dot) * 180) / Math.PI;
}

/** Rounds as tick ranges from one freeze-time end to the next, with how they ended. */
export function roundSegments(roundEvents) {
  const freezeEnds = roundEvents.filter((e) => e.event_name === 'round_freeze_end').map((e) => e.tick).sort((a, b) => a - b);
  const ends = roundEvents.filter((e) => e.event_name === 'round_end').sort((a, b) => a.tick - b.tick);
  return freezeEnds.map((start, i) => {
    const next = freezeEnds[i + 1] ?? Infinity;
    const end = ends.find((e) => e.tick >= start && e.tick < next) ?? null;
    return { start, next, endTick: end?.tick ?? null, winner: end?.winner ?? null };
  });
}

/**
 * Who was alive on which team at the start of each round, worked forward through the deaths:
 * entry kills, final kills, clutches and ecos for every one of `steamId`'s kills.
 *
 * @param starts per segment: [{steamId, team, alive, equipValue}] at its freeze-time end
 * @returns Map keyed by `${tick}:${victimSteamId}`
 */
export function roundFacts({ segments, starts, deaths, steamId, rules = DEFAULT_RULES }) {
  const facts = new Map();
  segments.forEach((seg, i) => {
    const players = starts[i] ?? [];
    const me = players.find((p) => p.steamId === steamId);
    if (!me || !me.alive) return;
    const myTeam = me.team;

    const teamValue = (team) => {
      const ps = players.filter((p) => p.team === team);
      return ps.length ? ps.reduce((s, p) => s + p.equipValue, 0) / ps.length : 0;
    };
    const enemyTeam = myTeam === 2 ? 3 : 2;
    const eco = teamValue(myTeam) <= rules.ecoTeamValue && teamValue(enemyTeam) >= rules.ecoEnemyValue;

    const alive = new Map(players.filter((p) => p.alive && (p.team === 2 || p.team === 3)).map((p) => [p.steamId, p.team]));
    const inRound = deaths
      .filter((d) => d.tick >= seg.start && d.tick < seg.next && !d.is_warmup_period)
      .sort((a, b) => a.tick - b.tick);
    const lastBeforeEnd = inRound.filter((d) => seg.endTick === null || d.tick <= seg.endTick).at(-1);

    let clutch = null;
    inRound.forEach((d, n) => {
      const mine = d.attacker_steamid === steamId && d.user_steamid !== steamId;
      if (mine) {
        facts.set(`${d.tick}:${d.user_steamid}`, {
          entry: n === 0,
          finalKill: d === lastBeforeEnd && seg.winner === myTeam,
          afterRoundEnd: seg.endTick !== null && d.tick > seg.endTick,
          eco,
          clutch: clutch ? { vs: clutch.vs, won: seg.winner === myTeam } : null,
        });
      }
      alive.delete(d.user_steamid);
      const mates = [...alive.values()].filter((t) => t === myTeam).length;
      const enemies = [...alive.values()].filter((t) => t === enemyTeam).length;
      if (!clutch && alive.has(steamId) && mates === 1 && enemies >= 1 && (seg.endTick === null || d.tick <= seg.endTick)) {
        clutch = { vs: enemies };
      }
    });
  });
  return facts;
}

/**
 * Reads what scoring needs from the demo for the given kills of `steamId`.
 * @returns Map keyed by `${tick}:${victimSteamId}` of per-kill facts
 */
export function killContext(demoPath, steamId, kills, { deaths, roundEvents }, rules = DEFAULT_RULES, tickRate = TICK_RATE) {
  const segments = roundSegments(roundEvents);
  const window = Math.max(1, Math.round(rules.flickWindowSeconds * tickRate));
  const step = Math.max(1, Math.round(window / 3));

  // One pass over the demo for every tick we need: round starts, and a few ticks before each kill.
  const killTicks = new Set();
  for (const k of kills) for (let t = k.tick - window; t <= k.tick; t += step) killTicks.add(t);
  for (const k of kills) killTicks.add(k.tick);
  const wanted = [...new Set([...segments.map((s) => s.start), ...killTicks])].filter((t) => t > 0).sort((a, b) => a - b);
  const rows = wanted.length
    ? demoparser.parseTicks(demoPath, ['yaw', 'pitch', 'is_airborne', 'health', 'team_num', 'is_alive', 'current_equip_value'], wanted)
    : [];
  const at = new Map();
  for (const r of rows) at.set(`${r.tick}:${r.steamid}`, r);

  const starts = segments.map((s) =>
    rows
      .filter((r) => r.tick === s.start && r.steamid && r.steamid !== '0')
      .map((r) => ({ steamId: r.steamid, team: r.team_num, alive: Boolean(r.is_alive), equipValue: r.current_equip_value ?? 0 })),
  );
  const facts = roundFacts({ segments, starts, deaths, steamId, rules });

  const fires = demoparser
    .parseEvent(demoPath, 'weapon_fire', [], [])
    .filter((f) => f.user_steamid === steamId)
    .map((f) => f.tick);

  const context = new Map();
  let previousKillTick = -Infinity;
  for (const k of kills) {
    const key = `${k.tick}:${k.victimSteamId}`;
    const now = at.get(`${k.tick}:${steamId}`);
    let flick = 0;
    for (let t = k.tick - window; t < k.tick; t += step) {
      const before = at.get(`${t}:${steamId}`);
      if (now && before) flick = Math.max(flick, viewAngle(before, now));
    }
    // shots since the previous kill, looking back at most 2 seconds
    const from = Math.max(previousKillTick + 1, k.tick - 2 * tickRate);
    const shots = fires.filter((t) => t >= from && t <= k.tick).length;
    previousKillTick = k.tick;

    context.set(key, {
      ...(facts.get(key) ?? {}),
      flickDegrees: +flick.toFixed(1),
      airborne: Boolean(now?.is_airborne),
      health: now?.health ?? null,
      shots,
    });
  }
  return context;
}

function tierPoints(table, n) {
  const keys = Object.keys(table).map(Number).filter((k) => k <= n);
  return keys.length ? table[Math.max(...keys)] : 0;
}

/** Points for one kill on its own, as [points, reason, tag?] entries. */
export function killPoints(k, ctx = {}, w = DEFAULT_WEIGHTS, rules = DEFAULT_RULES) {
  const out = [[w.kill, 'kill']];
  const add = (points, why, tag) => points && out.push([points, why, tag]);
  const weapon = k.weapon ?? '';
  const sniper = SNIPERS.has(weapon);

  if (k.headshot) add(w.headshot, 'headshot');
  if (isKnife(weapon)) add(w.knife, 'knife kill', 'KNIFE');
  if (weapon === 'taser') add(w.zeus, 'zeus kill', 'ZEUS');
  if (weapon === 'deagle' && k.headshot) add(w.deagleHeadshot, 'deagle headshot');
  if (k.noscope) add(w.noscope, 'no-scope', 'NOSCOPE');
  if (k.wallbang) add(w.wallbang, 'wallbang', 'WALLBANG');
  if (k.throughSmoke) add(w.throughSmoke, 'through smoke', 'SMOKE');
  if (k.whileBlind) add(w.whileBlind, 'while flashed', 'BLIND');
  if (sniper && (k.distance ?? 0) >= rules.longShotMeters) add(w.longShot, `${Math.round(k.distance)} m sniper shot`, 'LONG SHOT');

  if (ctx.flickDegrees >= rules.bigFlickDegrees) add(w.bigFlick, `${Math.round(ctx.flickDegrees)}° flick`, 'FLICK');
  else if (ctx.flickDegrees >= rules.flickDegrees) add(w.flick, `${Math.round(ctx.flickDegrees)}° flick`, 'FLICK');
  if (ctx.airborne && !isKnife(weapon)) {
    add(w.jumpshot, 'jumpshot', 'JUMPSHOT');
    if (sniper) add(w.sniperJumpshot, 'sniper jumpshot');
  }
  if (ctx.health != null && ctx.health > 0 && ctx.health <= rules.lowHpHealth) add(w.lowHp, `${ctx.health} HP left`, 'LOW HP');
  if (k.headshot && ctx.shots === 1 && !sniper && !SHOTGUNS.has(weapon) && !isKnife(weapon) && weapon !== 'taser') {
    add(w.oneTap, 'one tap', 'ONE TAP');
  }
  if (ctx.entry) add(w.entry, 'entry kill', 'ENTRY');
  if (ctx.finalKill) add(w.finalKill, 'round-winning kill');
  if (ctx.eco) add(w.eco, 'eco kill', 'ECO');
  if (ctx.afterRoundEnd) add(w.afterRoundEnd, 'after the round ended');
  if (ctx.clutch && !ctx.clutch.won) add(w.lostClutchKill, `kill in a lost 1v${ctx.clutch.vs}`);
  return out;
}

/**
 * Adds score, reasons and highlight to every clip, and the extra tags (CLUTCH 1v3, FLICK…)
 * to clip.tags. `context` comes from killContext(); without it only what the kill events
 * themselves say is scored.
 */
export function scoreClips(clips, context = new Map(), { weights = {}, tickRate = TICK_RATE, ...ruleOverrides } = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  const rules = { ...DEFAULT_RULES, ...ruleOverrides };
  // facts saved on the kill (clips.json) stand in when there's no demo to read them from
  const ctxOf = (k) => context.get(`${k.tick}:${k.victimSteamId}`) ?? k.context;
  clips = clips.map((c) => ({ ...c, kills: c.kills ?? [] }));

  // clutches are per round: the biggest one in a round counts once, on each clip of that round
  const clutchByRound = {};
  for (const c of clips) {
    for (const k of c.kills) {
      const cl = ctxOf(k)?.clutch;
      if (cl?.won && cl.vs > (clutchByRound[c.round]?.vs ?? 0)) clutchByRound[c.round] = cl;
    }
  }

  const scored = clips.map((clip) => {
    const entries = [];
    const tags = new Set(clip.baseTags ?? clip.tags ?? []);
    for (const k of clip.kills) {
      for (const [points, why, tag] of killPoints(k, ctxOf(k), w, rules)) {
        entries.push([points, why]);
        if (tag) tags.add(tag);
      }
    }

    const roundTier = tierPoints(w.multiKill, clip.roundKills ?? clip.kills.length);
    if (roundTier) entries.push([roundTier, `${clip.roundKills}K round`]);
    for (let i = 1; i < clip.kills.length; i++) {
      const gap = (clip.kills[i].tick - clip.kills[i - 1].tick) / tickRate;
      if (gap <= rules.fastFollowUpSeconds) entries.push([w.fastFollowUp, `kill ${i + 1} ${gap.toFixed(1)}s after the last`]);
      else if (gap <= rules.quickFollowUpSeconds) entries.push([w.quickFollowUp, `kill ${i + 1} ${gap.toFixed(1)}s after the last`]);
    }
    const clutch = clutchByRound[clip.round];
    if (clutch && clip.kills.some((k) => ctxOf(k)?.clutch?.won)) {
      entries.push([tierPoints(w.clutch, clutch.vs), `won a 1v${clutch.vs} clutch`]);
      tags.add(`CLUTCH 1v${clutch.vs}`);
    }

    // merge repeated reasons: "headshot ×3"
    const merged = new Map();
    for (const [points, why] of entries) {
      const m = merged.get(why) ?? { points: 0, count: 0 };
      merged.set(why, { points: m.points + points, count: m.count + 1 });
    }
    const reasons = [...merged].map(([why, m]) => ({ points: m.points, why: m.count > 1 ? `${why} ×${m.count}` : why }))
      .sort((a, b) => b.points - a.points);
    const score = reasons.reduce((s, r) => s + r.points, 0);
    const { highlightReason, ...rest } = clip;
    return { ...rest, baseTags: clip.baseTags ?? clip.tags ?? [], tags: [...tags], score, highlight: score >= rules.minScore, reasons };
  });

  // A multi-kill split over several clips stays whole: a highlight brings in the rest of its round.
  const highlightRounds = new Set(scored.filter((c) => c.highlight).map((c) => c.round));
  return scored.map((c) => {
    if (c.highlight) return c;
    // a kill marked important by hand makes its clip a highlight, whatever it scored
    if (c.kills.some((k) => k.important === true)) return { ...c, highlight: true, highlightReason: 'marked important' };
    return highlightRounds.has(c.round) ? { ...c, highlight: true, highlightReason: 'same round as a highlight' } : c;
  });
}

/** Scores a clips.json again with the current settings, from the facts saved on its kills. */
export function rescorePlan(plan, highlightOptions = {}) {
  const { weights, ...rules } = highlightOptions;
  const clips = scoreClips(plan.clips, new Map(), { weights, tickRate: plan.tickRate ?? TICK_RATE, ...rules });
  return {
    ...plan,
    clips,
    summary: {
      ...plan.summary,
      highlights: clips.filter((c) => c.highlight).length,
      bestScore: clips.reduce((m, c) => Math.max(m, c.score), 0),
    },
  };
}
