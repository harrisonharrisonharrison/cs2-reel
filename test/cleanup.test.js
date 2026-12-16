import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyCleanup, cleanupAfterReel, formatBytes, matchCleanupItems, parseAge, planCleanup } from '../src/cleanup.js';
import { State } from '../src/state.js';

const DAY = 86_400_000;

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-clean-'));
  const dataDir = path.join(tmp, 'data');
  const cs2Path = path.join(tmp, 'cs2');
  const write = (p, bytes = 10) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x'.repeat(bytes));
  };
  const match = (id, { reel = true, leftovers = false } = {}) => {
    const dir = path.join(dataDir, 'matches', id);
    write(path.join(dir, 'clips.json'));
    write(path.join(dir, 'match.dem'), 1000);
    write(path.join(dir, 'recording', 'clip_01.mp4'), 300);
    write(path.join(dir, 'recording', 'recording.json'));
    if (reel) write(path.join(dir, 'reel.mp4'), 200);
    if (leftovers) {
      write(path.join(dir, 'match.dem.part'), 50);
      write(path.join(dir, 'recording', 'takes', 'take0000', 'screen', 'video.mp4'), 400);
      write(path.join(dir, 'recording', 'reel-work', 'seg_001.mp4'), 100);
    }
    return dir;
  };
  const cfg = { dataDir, record: { cs2Path } };
  return { tmp, dataDir, cs2Path, write, match, cfg, state: new State(dataDir), done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}


test('default level: demos of rendered matches and failed-run leftovers', () => {
  const t = setup();
  try {
    const dir = t.match('1', { leftovers: true });
    const { items, skipped } = matchCleanupItems(dir);
    assert.equal(skipped, null);
    assert.deepEqual(
      items.map((it) => path.relative(dir, it.path).replaceAll('\\', '/')).sort(),
      ['match.dem', 'match.dem.part', 'recording/reel-work', 'recording/takes'],
    );
  } finally {
    t.done();
  }
});

test('a match with no reel keeps its demo and clips', () => {
  const t = setup();
  try {
    const dir = t.match('2', { reel: false, leftovers: true });
    const { items, skipped } = matchCleanupItems(dir, { level: 'clips' });
    assert.equal(skipped, 'no reel yet');
    assert.ok(!items.some((it) => it.path.endsWith('match.dem') || it.path.endsWith('recording')));
  } finally {
    t.done();
  }
});

test('--clips also removes recordings, keeping reel and clips.json', async () => {
  const t = setup();
  try {
    const dir = t.match('3');
    t.state.updateMatch('3', { status: 'rendered' });
    const plan = planCleanup(t.cfg, t.state, { level: 'clips' });
    const { freed } = await applyCleanup(plan, t.state, { level: 'clips' });
    assert.equal(freed, 1000 + 300 + 10);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['clips.json', 'reel.mp4']);
    assert.equal(t.state.match('3').demoDeleted, true);
    assert.equal(t.state.match('3').clipsDeleted, true);
  } finally {
    t.done();
  }
});

test('--all with --older-than deletes only old match folders', async () => {
  const t = setup();
  try {
    t.match('old');
    t.match('new');
    const now = Date.now();
    t.state.updateMatch('old', { matchTime: new Date(now - 40 * DAY).toISOString() });
    t.state.updateMatch('new', { matchTime: new Date(now - 2 * DAY).toISOString() });
    const plan = planCleanup(t.cfg, t.state, { level: 'all', olderThanMs: parseAge('30d'), now });
    assert.deepEqual(plan.items.map((it) => it.matchId), ['old']);
    await applyCleanup(plan, t.state, { level: 'all' });
    assert.deepEqual(fs.readdirSync(path.join(t.dataDir, 'matches')), ['new']);
    assert.equal(t.state.match('old').status, 'deleted');
  } finally {
    t.done();
  }
});

test('only the named matches, and only cs2reel_ copies in the CS2 folder', () => {
  const t = setup();
  try {
    t.match('a');
    t.match('b');
    const staged = path.join(t.cs2Path, 'game', 'csgo', 'cs2reel');
    t.write(path.join(staged, 'cs2reel_a.dem'));
    t.write(path.join(staged, 'someone-elses.dem'));
    const plan = planCleanup(t.cfg, t.state, { matchIds: ['a'] });
    assert.ok(plan.items.every((it) => it.matchId === 'a' || it.reason === 'demo copy in CS2 folder'));
    assert.deepEqual(plan.items.filter((it) => !it.matchId).map((it) => path.basename(it.path)), ['cs2reel_a.dem']);
    assert.throws(() => planCleanup(t.cfg, t.state, { matchIds: ['nope'] }), /No such match/);
  } finally {
    t.done();
  }
});

test('after a reel: deletes downloaded demos, never one you parsed yourself', async () => {
  const t = setup();
  try {
    const dir = t.match('9');
    const cfg = { ...t.cfg, cleanup: { deleteDemoAfterReel: true, deleteClipsAfterReel: false } };
    const paths = { clipsPath: path.join(dir, 'clips.json'), recordingDir: path.join(dir, 'recording') };
    assert.equal(await cleanupAfterReel(paths, cfg, { log: () => {} }), 1000);
    assert.ok(!fs.existsSync(path.join(dir, 'match.dem')));
    assert.ok(fs.existsSync(path.join(dir, 'recording')));

    const own = path.join(t.tmp, 'mine', 'match.dem');
    t.write(own);
    t.write(path.join(t.tmp, 'mine', 'x.clips.json'));
    const ownPaths = { clipsPath: path.join(t.tmp, 'mine', 'x.clips.json'), recordingDir: path.join(t.tmp, 'mine', 'x.recording') };
    await cleanupAfterReel(ownPaths, cfg, { log: () => {} });
    assert.ok(fs.existsSync(own));
  } finally {
    t.done();
  }
});

test('ages and sizes', () => {
  assert.equal(parseAge('12h'), 12 * 3_600_000);
  assert.equal(parseAge('2w'), 14 * DAY);
  assert.throws(() => parseAge('soon'));
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(3 * 1024 ** 3), '3.0 GB');
});

test('re-recording a match whose demo was cleaned up says how to get it back', async () => {
  const t = setup();
  try {
    const dir = t.match('5');
    fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify({ demo: 'match.dem', shareCode: 'CSGO-aaaaa-bbbbb-ccccc-ddddd-eeeee', clips: [{}] }));
    fs.rmSync(path.join(dir, 'match.dem'));
    const { recordTarget } = await import('../src/record/render.js');
    await assert.rejects(recordTarget('5', t.cfg), /fetch CSGO-aaaaa-bbbbb-ccccc-ddddd-eeeee/);
  } finally {
    t.done();
  }
});
