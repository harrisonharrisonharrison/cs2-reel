// Turns a demo into the list of the player's kills and the clip windows to record.
import { createRequire } from 'node:module';

import { DEFAULT_RULES, killContext, scoreClips } from './highlights.js';

const require = createRequire(import.meta.url);
const demoparser = require('@laihoe/demoparser2');

export const TICK_RATE = 64; // CS2 demos record at 64 ticks per second

const MULTI_KILL_LABEL = { 2: '2K', 3: '3K', 4: '4K', 5: 'ACE' };

export function readDemo(demoPath) {
  const header = demoparser.parseHeader(demoPath);
  // team_num gives attacker_team_num / user_team_num, which the events don't carry otherwise
  const deaths = demoparser.parseEvent(demoPath, 'player_death', ['team_num'], ['total_rounds_played', 'is_warmup_period']);
  const roundEvents = demoparser.parseEvents(demoPath, ['round_start', 'round_freeze_end', 'round_end']);
  const players = demoparser.parsePlayerInfo(demoPath);
  return { header, deaths, roundEvents, players };
}

/** Everyone in the demo, with their kill count; handy for finding a SteamID. */
export function listPlayers({ deaths, players }) {
  const kills = {};
  for (const d of deaths) {
    if (d.attacker_steamid && d.attacker_steamid !== d.user_steamid) kills[d.attacker_steamid] = (kills[d.attacker_steamid] ?? 0) + 1;
  }
  const seen = new Map();
  for (const p of players) if (p.steamid && p.steamid !== '0') seen.set(p.steamid, p);
  return [...seen.values()]
    .map((p) => ({ steamId: p.steamid, name: p.name, team: p.team_number, kills: kills[p.steamid] ?? 0 }))
    .sort((a, b) => b.kills - a.kills);
}

function toKill(d) {
  return {
    tick: d.tick,
    round: (d.total_rounds_played ?? 0) + 1,
    victim: d.user_name,
    victimSteamId: d.user_steamid,
    weapon: d.weapon,
    headshot: Boolean(d.headshot),
    wallbang: (d.penetrated ?? 0) > 0,
    noscope: Boolean(d.noscope),
    throughSmoke: Boolean(d.thrusmoke),
    whileBlind: Boolean(d.attackerblind),
    distance: +(d.distance ?? 0).toFixed(1), // meters
    teamKill: d.attacker_team_num != null && d.attacker_team_num === d.user_team_num,
  };
}

/** The player's kills, in order, without warmup, suicides or (by default) team kills. */
export function extractKills({ deaths }, steamId, { includeTeamKills = false } = {}) {
  return deaths
    .filter((d) => d.attacker_steamid === steamId && d.user_steamid !== steamId && !d.is_warmup_period)
    .map(toKill)
    .filter((k) => includeTeamKills || !k.teamKill)
    .sort((a, b) => a.tick - b.tick);
}

/**
 * Groups kills into clip windows (in ticks). Kills in the same round whose windows touch,
 * or are less than mergeGapSeconds apart, share one clip. Windows never reach back
 * before the round's freeze time ended, or forward into the next round.
 */
export function buildClips(kills, roundEvents, { preSeconds = 4, postSeconds = 2, mergeGapSeconds = 2, tickRate = TICK_RATE } = {}) {
  const freezeEnds = roundEvents.filter((e) => e.event_name === 'round_freeze_end').map((e) => e.tick).sort((a, b) => a - b);
  const roundStarts = roundEvents.filter((e) => e.event_name === 'round_start').map((e) => e.tick).sort((a, b) => a - b);

  const killsPerRound = {};
  for (const k of kills) killsPerRound[k.round] = (killsPerRound[k.round] ?? 0) + 1;

  const pre = Math.round(preSeconds * tickRate);
  const post = Math.round(postSeconds * tickRate);
  const gap = Math.round(mergeGapSeconds * tickRate);

  const clips = [];
  for (const kill of kills) {
    const freezeEnd = freezeEnds.filter((t) => t <= kill.tick).at(-1) ?? 0;
    const nextRound = roundStarts.find((t) => t > kill.tick) ?? Infinity;
    const startTick = Math.max(kill.tick - pre, freezeEnd);
    const endTick = Math.min(kill.tick + post, nextRound - 1);

    const last = clips.at(-1);
    if (last && last.round === kill.round && startTick <= last.endTick + gap) {
      last.endTick = Math.max(last.endTick, endTick);
      last.kills.push(kill);
    } else {
      clips.push({ round: kill.round, startTick, endTick, kills: [kill] });
    }
  }

  return clips.map((c, i) => {
    const roundKills = killsPerRound[c.round];
    const tags = [];
    if (MULTI_KILL_LABEL[roundKills]) tags.push(MULTI_KILL_LABEL[roundKills]);
    if (c.kills.every((k) => k.headshot)) tags.push('HS');
    if (c.kills.some((k) => k.noscope)) tags.push('NOSCOPE');
    if (c.kills.some((k) => k.wallbang)) tags.push('WALLBANG');
    if (c.kills.some((k) => k.throughSmoke)) tags.push('SMOKE');
    return {
      index: i + 1,
      ...c,
      roundKills,
      durationSeconds: +((c.endTick - c.startTick) / tickRate).toFixed(2),
      tags,
    };
  });
}

/** Everything the recorder needs for one match and one player. */
export function analyseDemo(demoPath, steamId, clipOptions = {}, highlightOptions = {}) {
  const demo = readDemo(demoPath);
  const player = listPlayers(demo).find((p) => p.steamId === steamId);
  if (!player) throw new Error(`SteamID ${steamId} is not in this demo. Run "players <demo>" to list who is.`);

  const kills = extractKills(demo, steamId, clipOptions);
  const tickRate = clipOptions.tickRate ?? TICK_RATE;
  const { weights, ...rules } = highlightOptions;
  const context = killContext(demoPath, steamId, kills, demo, { ...DEFAULT_RULES, ...rules }, tickRate);
  for (const k of kills) k.context = context.get(`${k.tick}:${k.victimSteamId}`) ?? null;
  const clips = scoreClips(buildClips(kills, demo.roundEvents, clipOptions), context, { weights, tickRate, ...rules });
  const rounds = demo.roundEvents.filter((e) => e.event_name === 'round_end').length;

  return {
    demo: demoPath,
    map: demo.header.map_name,
    server: demo.header.server_name,
    tickRate: clipOptions.tickRate ?? TICK_RATE,
    player: { steamId, name: player.name },
    summary: {
      rounds,
      kills: kills.length,
      headshots: kills.filter((k) => k.headshot).length,
      clips: clips.length,
      reelSeconds: +clips.reduce((s, c) => s + c.durationSeconds, 0).toFixed(1),
      multiKills: clips.filter((c) => c.tags.some((t) => /K$|ACE/.test(t))).length,
      highlights: clips.filter((c) => c.highlight).length,
      bestScore: clips.reduce((m, c) => Math.max(m, c.score), 0),
    },
    clips,
  };
}
