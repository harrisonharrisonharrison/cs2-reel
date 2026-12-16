// End to end without Steam: a fake Game Coordinator points at a local server serving a bz2'd demo.
// Set TEST_DEMO=/path/to/a/cs2.dem to run it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { processShareCode } from '../src/pipeline.js';
import { State } from '../src/state.js';

const demo = process.env.TEST_DEMO;

test('share code → download → clips.json', { skip: !demo && 'set TEST_DEMO to a CS2 .dem' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-'));
  const bz = path.join(tmp, 'served.dem.bz2');
  fs.writeFileSync(bz, execFileSync('bzip2', ['-c', demo], { maxBuffer: 1 << 30 }));

  const server = http.createServer((req, res) => fs.createReadStream(bz).pipe(res)).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/730/003.dem.bz2`;
  const cfg = { dataDir: tmp, steamId: '76561197964020430', clip: {} };
  const gc = { getMatchInfo: async () => ({ demoUrl: url, matchTime: '2024-01-01T00:00:00.000Z' }) };

  try {
    const code = 'CSGO-GADqf-jjyJ8-cSP2r-smZRo-TO2xK';
    const out = await processShareCode(code, { cfg, state: new State(tmp), gc, log: () => {} });
    const dir = path.join(tmp, 'matches', '3230642215713767580');
    assert.equal(fs.statSync(path.join(dir, 'match.dem')).size, fs.statSync(demo).size);
    assert.ok(out.summary.kills > 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'clips.json'))).clips, out.clips);
    assert.equal(new State(tmp).match('3230642215713767580').status, 'parsed');
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
