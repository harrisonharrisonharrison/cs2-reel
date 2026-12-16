import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClips, extractKills } from '../src/parse.js';

const rounds = [
  { event_name: 'round_start', tick: 0 },
  { event_name: 'round_freeze_end', tick: 1000 },
  { event_name: 'round_end', tick: 5000 },
  { event_name: 'round_start', tick: 5400 },
  { event_name: 'round_freeze_end', tick: 6400 },
];
const kill = (tick, round, extra = {}) => ({ tick, round, headshot: false, noscope: false, wallbang: false, throughSmoke: false, ...extra });
const opts = { preSeconds: 4, postSeconds: 2, mergeGapSeconds: 2, tickRate: 64 };

test('one kill gives a pre/post window', () => {
  const [c] = buildClips([kill(3000, 1)], rounds, opts);
  assert.equal(c.startTick, 3000 - 256);
  assert.equal(c.endTick, 3000 + 128);
  assert.equal(c.durationSeconds, 6);
});

test('kills close together in a round merge and get a multi-kill tag', () => {
  const clips = buildClips([kill(3000, 1, { headshot: true }), kill(3300, 1, { headshot: true }), kill(4800, 1)], rounds, opts);
  assert.equal(clips.length, 2);
  assert.equal(clips[0].kills.length, 2);
  assert.deepEqual(clips[0].tags, ['3K', 'HS']);
  assert.equal(clips[0].endTick, 3300 + 128);
});

test('windows are clamped to freeze-time end and the next round start', () => {
  const clips = buildClips([kill(1100, 1), kill(5350, 1), kill(6450, 2)], rounds, opts);
  assert.equal(clips[0].startTick, 1000);
  assert.equal(clips[1].endTick, 5399);
  assert.equal(clips[2].startTick, 6400);
});

test('kills in different rounds never merge', () => {
  const clips = buildClips([kill(5390, 1), kill(6410, 2)], rounds, { ...opts, mergeGapSeconds: 60 });
  assert.equal(clips.length, 2);
});

test('extractKills drops warmup, suicides and team kills', () => {
  const me = '1';
  const d = (extra) => ({ attacker_steamid: me, user_steamid: '2', attacker_team_num: 2, user_team_num: 3, tick: 10, total_rounds_played: 0, is_warmup_period: false, ...extra });
  const deaths = [
    d({}),
    d({ is_warmup_period: true }),
    d({ user_steamid: me }),
    d({ user_team_num: 2 }),
    d({ attacker_steamid: '3' }),
  ];
  assert.equal(extractKills({ deaths }, me).length, 1);
  assert.equal(extractKills({ deaths }, me, { includeTeamKills: true }).length, 2);
});
