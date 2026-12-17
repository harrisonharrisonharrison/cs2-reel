import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RULES, killPoints, rescorePlan, roundFacts, roundSegments, scoreClips, viewAngle } from '../src/highlights.js';
import { analyseDemo } from '../src/parse.js';

const ME = 'me';
const kill = (tick, extra = {}) => ({ tick, victimSteamId: `v${tick}`, weapon: 'ak47', headshot: false, noscope: false, wallbang: false, throughSmoke: false, whileBlind: false, distance: 10, ...extra });
const pts = (entries) => entries.reduce((s, [p]) => s + p, 0);

test('view angles wrap around', () => {
  assert.ok(Math.abs(viewAngle({ pitch: 0, yaw: 179 }, { pitch: 0, yaw: -179 }) - 2) < 1e-6);
  assert.ok(Math.abs(viewAngle({ pitch: 0, yaw: 0 }, { pitch: 0, yaw: 90 }) - 90) < 1e-6);
  assert.ok(Math.abs(viewAngle({ pitch: -45, yaw: 10 }, { pitch: 45, yaw: 10 }) - 90) < 1e-6);
});

test('round facts: entry, eco, clutch and the round-winning kill', () => {
  const roundEvents = [
    { event_name: 'round_freeze_end', tick: 100 },
    { event_name: 'round_end', tick: 2000, winner: 2 },
    { event_name: 'round_freeze_end', tick: 3000 },
  ];
  const segments = roundSegments(roundEvents);
  // me + 2 mates on T (2) on an eco, 3 bought CTs (3)
  const starts = [[
    { steamId: ME, team: 2, alive: true, equipValue: 800 },
    { steamId: 'm1', team: 2, alive: true, equipValue: 1000 },
    { steamId: 'm2', team: 2, alive: true, equipValue: 900 },
    { steamId: 'e1', team: 3, alive: true, equipValue: 5000 },
    { steamId: 'e2', team: 3, alive: true, equipValue: 4800 },
    { steamId: 'e3', team: 3, alive: true, equipValue: 5200 },
  ]];
  const d = (tick, attacker, victim) => ({ tick, attacker_steamid: attacker, user_steamid: victim, is_warmup_period: false });
  const deaths = [
    d(200, ME, 'e1'), // entry
    d(300, 'e2', 'm1'),
    d(400, 'e3', 'm2'), // now 1v2
    d(500, ME, 'e2'),
    d(600, ME, 'e3'), // wins it
    d(2100, 'x', 'y'), // after the round, someone else's
  ];
  const facts = roundFacts({ segments, starts, deaths, steamId: ME, rules: DEFAULT_RULES });
  assert.deepEqual(facts.get('200:e1'), { entry: true, finalKill: false, afterRoundEnd: false, eco: true, clutch: null });
  assert.deepEqual(facts.get('500:e2').clutch, { vs: 2, won: true });
  assert.equal(facts.get('600:e3').finalKill, true);
});

test('per-kill points', () => {
  assert.ok(killPoints(kill(1, { weapon: 'knife_karambit' })).some(([, , t]) => t === 'KNIFE'));
  const tap = killPoints(kill(1, { headshot: true }), { shots: 1 });
  assert.ok(tap.some(([, , t]) => t === 'ONE TAP'));
  assert.ok(!killPoints(kill(1, { headshot: true, weapon: 'awp' }), { shots: 1 }).some(([, , t]) => t === 'ONE TAP'), 'no one-taps for snipers');
  const jump = killPoints(kill(1, { weapon: 'ssg08' }), { airborne: true });
  assert.equal(pts(jump), 1 + 3 + 3);
  assert.ok(killPoints(kill(1, { weapon: 'awp', distance: 55 })).some(([, , t]) => t === 'LONG SHOT'));
  assert.ok(killPoints(kill(1), { flickDegrees: 80 }).some(([p, why]) => p === 5 && /80° flick/.test(why)));
  assert.equal(pts(killPoints(kill(1), { afterRoundEnd: true })), 1 - 2);
});

test('clip scores: multi-kill tier, follow-up speed, and whole rounds', () => {
  const clips = [
    { index: 1, round: 3, roundKills: 3, tags: ['3K'], kills: [kill(1000), kill(1040), kill(1100)] }, // 3 kills in ~1.6s
    { index: 2, round: 3, roundKills: 3, tags: ['3K'], kills: [] },
    { index: 3, round: 5, roundKills: 1, tags: [], kills: [kill(9000)] },
  ];
  clips[1].kills = [kill(4000)];
  const scored = scoreClips(clips, new Map(), { tickRate: 64 });
  // 3 kills + 6 for the 3K round + 2 fast follow-ups
  assert.equal(scored[0].score, 3 + 6 + 2 + 2);
  assert.equal(scored[0].highlight, true);
  assert.equal(scored[1].highlight, true, 'the rest of the 3K comes along');
  assert.equal(scored[1].highlightReason, 'same round as a highlight');
  assert.equal(scored[2].highlight, false);
  // weights are settings
  const knifey = scoreClips([{ index: 1, round: 1, roundKills: 1, tags: [], kills: [kill(5, { weapon: 'knife' })] }], new Map(), { weights: { knife: 20 } });
  assert.equal(knifey[0].score, 21);
  assert.deepEqual(knifey[0].tags, ['KNIFE']);
});

test('scores can be redone from clips.json with new settings', () => {
  const plan = {
    tickRate: 64,
    summary: {},
    clips: [{ index: 1, round: 1, roundKills: 1, tags: ['HS'], kills: [kill(5, { headshot: true, context: { clutch: { vs: 3, won: true } } })] }],
  };
  const first = rescorePlan(plan);
  assert.deepEqual(first.clips[0].tags, ['HS', 'CLUTCH 1v3']);
  assert.equal(first.clips[0].score, 1 + 1 + 13);
  const again = rescorePlan(first, { minScore: 20 });
  assert.deepEqual(again.clips[0].tags, ['HS', 'CLUTCH 1v3'], 'tags are not added twice');
  assert.equal(again.clips[0].highlight, false);
  assert.equal(again.summary.highlights, 0);
});

const demo = process.env.TEST_DEMO;
test('a real demo: the 3K at 5 HP is the highlight', { skip: !demo && 'set TEST_DEMO to the demoparser test demo' }, () => {
  const r = analyseDemo(demo, '76561197964020430');
  const hl = r.clips.filter((c) => c.highlight);
  assert.deepEqual(hl.map((c) => c.round), [7, 7, 7]);
  assert.ok(hl.every((c) => c.tags.includes('LOW HP')));
  assert.ok(r.clips.every((c) => c.kills.every((k) => k.context && 'flickDegrees' in k.context)), 'facts saved for re-scoring');
  assert.deepEqual(rescorePlan(r).clips.map((c) => c.score), r.clips.map((c) => c.score));
});
