// The web page's server: who may talk to it, secrets, settings, jobs, files and deleting.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULTS, loadConfig } from '../src/config.js';
import { startServer } from '../src/web/server.js';
import { Jobs } from '../src/web/jobs.js';
import { FIELDS, readSettings, redactor, writeSettings } from '../src/web/settings.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-web-'));
const configFile = path.join(tmp, 'config.json');
process.env.CS2_REEL_CONFIG = configFile;
const SECRET = { steamApiKey: 'KEY-abc123', authCode: 'AUTH-zz99', password: 'pa$$ w0rd&x' };
const base = {
  steamId: '765', steamApiKey: SECRET.steamApiKey, authCode: SECRET.authCode, bot: { accountName: 'bot', password: SECRET.password },
  dataDir: path.join(tmp, 'data'), music: { folder: path.join(tmp, 'music') }, mine: { kept: true }, record: { output: 'video' },
};
const resetConfig = () => fs.writeFileSync(configFile, JSON.stringify(base));

// a stand-in for the CLI, so jobs can be watched without a game
const fakeCli = path.join(tmp, 'fake.mjs');
fs.writeFileSync(fakeCli, `
import readline from 'node:readline/promises';
const [cmd] = process.argv.slice(2);
console.log('args ' + JSON.stringify(process.argv.slice(2)));
if (cmd === 'poll') {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const code = await rl.question('Steam Guard code for the bot (from your Steam Mobile app): ');
  rl.close();
  console.log('got ' + code.length + ' characters, key ${SECRET.steamApiKey}');
  process.exit(0);
}
if (cmd === 'fetch') { console.error('error: no such match'); process.exit(1); }
process.on('message', () => { console.log('cleaned up'); process.exit(130); });
console.log('clip 2/5 (#3): recording');
setInterval(() => {}, 1000);
`);

function match(id, { recorded = true } = {}) {
  const dir = path.join(base.dataDir, 'matches', id);
  fs.mkdirSync(path.join(dir, 'recording'), { recursive: true });
  const clip = (index, tick) => ({ index, round: index, roundKills: 1, tags: [], startTick: tick - 256, endTick: tick + 128, durationSeconds: 6, kills: [{ tick, victim: 'v', victimSteamId: 'v', weapon: 'ak47' }] });
  fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify({ matchId: id, map: 'de_nuke', tickRate: 64, demo: 'match.dem', player: { name: 'T' }, summary: {}, clips: [clip(1, 1000), clip(2, 5000)] }));
  fs.writeFileSync(path.join(dir, 'match.dem'), 'demo');
  if (recorded) {
    fs.writeFileSync(path.join(dir, 'recording', 'clip_01.mp4'), '0123456789');
    fs.writeFileSync(path.join(dir, 'recording', 'recording.json'), JSON.stringify({ fps: 60, clips: [{ index: 1, video: 'clip_01.mp4', startedAtTick: 744 }, { index: 2, video: '../../../../config.json', startedAtTick: 1 }] }));
  }
  return dir;
}

let app;
test.before(async () => {
  resetConfig();
  fs.mkdirSync(base.music.folder);
  app = await startServer({ port: 0, handleSignals: false, jobs: new Jobs({ cli: fakeCli, redact: redactor(loadConfig) }) });
});
test.after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (method, url, body, headers = {}) => {
  const res = await fetch(`${app.url}${url}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, data: text.startsWith('{') ? JSON.parse(text) : null };
};
/** fetch() won't send a made-up Host header or an unnormalised path, so these go by hand. */
const raw = (url, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: app.server.address().port, path: url, headers }, (res) => {
    let body = '';
    res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode, body }));
  }).on('error', reject);
});
const until = async (fn) => {
  for (let i = 0; i < 200; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waited too long');
};

test('only this PC\'s own page may talk to it', async () => {
  assert.equal(app.server.address().address, '127.0.0.1');
  assert.equal((await raw('/api/settings', { Host: 'evil.example' })).status, 403, 'a domain pointed at 127.0.0.1');
  assert.equal((await raw('/api/settings', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await call('POST', '/api/jobs', { kind: 'poll' }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await fetch(`${app.url}/api/jobs`, { method: 'POST', body: '{"kind":"poll"}' })).status, 415, 'what a form could send');
  assert.deepEqual(app.jobs.list(), []);
  const page = await call('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
});

test('files outside the page and the library can\'t be reached', async () => {
  match('11');
  for (const url of ['/../server.js', '/..%2fserver.js', '/%2e%2e/server.js', '/media/song/..%2f..%2fconfig.json', '/media/match/..%2f..%2f/reel', '/media/match/11/clip/2.video', '/media/fragmovie/..%2fconfig.json', '/shared/constructor', '/media/match/11/constructor']) {
    const r = await raw(url);
    assert.ok(r.status >= 400, `${url}: ${r.status}`);
    assert.ok(!r.body.includes(SECRET.authCode));
  }
});

test('a player can seek in a clip', async () => {
  match('11');
  const url = `${app.url}/media/match/11/clip/1.video`;
  const part = await fetch(url, { headers: { Range: 'bytes=3-5' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 3-5/10');
  assert.equal(await part.text(), '345');
  assert.equal(await (await fetch(url, { headers: { Range: 'bytes=-2' } })).text(), '89');
  assert.equal((await fetch(url, { headers: { Range: 'bytes=50-' } })).status, 416);
  assert.equal(await (await fetch(url)).text(), '0123456789');
});

test('every setting can be changed, and secrets are never sent', async () => {
  const leaf = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? leaf(v, `${p}${k}.`) : [`${p}${k}`]));
  const paths = new Set(FIELDS.map((f) => f.path));
  assert.deepEqual(leaf(DEFAULTS).filter((p) => !paths.has(p)), []);
  for (const f of readSettings(path.join(tmp, 'none.json')).fields.filter((x) => x.type === 'choice')) assert.ok(f.options.some(([v]) => v === f.default), f.path);

  const { text, data } = await call('GET', '/api/settings');
  for (const s of Object.values(SECRET)) assert.ok(!text.includes(s));
  assert.deepEqual(data.fields.filter((f) => f.type === 'secret').map((f) => [f.path, f.set, 'value' in f]), [['steamApiKey', true, false], ['authCode', true, false], ['bot.password', true, false]]);
});

test('saving settings keeps everything else in config.json', async () => {
  const put = await call('PUT', '/api/settings', { set: { 'reel.crf': 20, 'bot.password': 'newpass', 'highlights.weights.multiKill.3': 9, 'reel.look': 'off', 'music.cutOn': false } });
  assert.equal(put.status, 200);
  assert.ok(!put.text.includes('newpass'));
  const file = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.deepEqual(file.mine, { kept: true });
  assert.equal(file.steamApiKey, SECRET.steamApiKey);
  assert.deepEqual([file.reel, file.bot.password, file.music.cutOn], [{ crf: 20, look: false }, 'newpass', false]);
  assert.deepEqual(file.highlights.weights.multiKill, { 2: 2, 3: 9, 4: 12, 5: 22 }, 'the other tiers stay');
  await call('PUT', '/api/settings', { reset: ['reel.crf'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).reel, { look: false });

  const before = fs.readFileSync(configFile, 'utf8');
  for (const set of [{ 'reel.crf': 99 }, { 'reel.crf': '20' }, { nope: 1 }, { '__proto__.x': 1 }, { 'reel.fps': 30, 'reel.preset': 'warp' }, { 'camera.leadInMoves': ['spin'] }]) {
    assert.equal((await call('PUT', '/api/settings', { set })).status, 400, JSON.stringify(set));
  }
  assert.equal(fs.readFileSync(configFile, 'utf8'), before, 'a change that isn\'t right writes nothing');
  resetConfig();
});

test('a typo in config.json never shows what\'s around it', async () => {
  fs.writeFileSync(configFile, `{ "bot": { "password": "${SECRET.password}" "x" }`);
  const { status, text } = await call('GET', '/api/settings');
  assert.equal(status, 400);
  assert.match(text, /isn't valid JSON/);
  assert.ok(!text.includes('w0rd'));
  assert.throws(() => writeSettings({ set: { 'reel.crf': 20 } }), /isn't valid JSON/, 'and it is never overwritten');
  resetConfig();
});

test('jobs run one at a time, can ask, fail and be cancelled', async () => {
  match('11');
  match('12');
  const add = async (job) => (await call('POST', '/api/jobs', job)).data;
  assert.match((await add({ kind: 'fetch', shareCode: 'CSGO-x' })).error, /share code/);
  assert.match((await add({ kind: 'record', matchIds: ['../x'] })).error, /No match/);
  assert.match((await add({ kind: 'beats', song: '--force' })).error, /No song/);

  const [poll] = (await add({ kind: 'poll' })).jobs;
  const two = (await add({ kind: 'record', matchIds: ['11', '12'], best: true })).jobs;
  const [fetchJob] = (await add({ kind: 'fetch', shareCode: 'CSGO-GADqf-jjyJ8-cSP2r-smZRo-TO2xK' })).jobs;
  await until(() => app.jobs.get(poll.id).prompt);
  assert.equal(app.jobs.get(two[0].id).status, 'queued');
  await call('POST', `/api/jobs/${poll.id}/answer`, { text: 'AB12C' });
  await until(() => app.jobs.get(poll.id).status === 'done');
  const { text } = await call('GET', `/api/jobs/${poll.id}/log`);
  assert.match(text, /got 5 characters, key •••/);
  assert.ok(!text.includes('AB12C') && !text.includes(SECRET.steamApiKey));

  const first = app.jobs.get(two[0].id);
  await until(() => first.progress);
  assert.deepEqual([first.progress.n, first.progress.of, app.jobs.get(two[1].id).status], [2, 5, 'queued']);
  assert.equal(first.lines[0].text, 'args ["record","--best","--","11"]');
  assert.equal((await call('DELETE', '/api/matches/11/all', { confirm: '11' })).status, 409, 'in use');
  await call('POST', `/api/jobs/${two[1].id}/cancel`, {});
  await call('POST', `/api/jobs/${first.id}/cancel`, {});
  await until(() => first.status === 'cancelled');
  assert.ok(first.lines.some((l) => l.text === 'cleaned up'));
  await until(() => app.jobs.get(fetchJob.id).status === 'failed');
  assert.equal(app.jobs.get(fetchJob.id).error, 'error: no such match');
});

test('marking kills, and deleting only what was confirmed', async () => {
  const dir = match('13');
  const marked = await call('PATCH', '/api/matches/13/clips/2', { kill: { position: 0, tick: 5000, important: true } });
  assert.equal(marked.data.list[1].highlight, true);
  assert.equal(marked.data.important, 1);
  assert.equal((await call('PATCH', '/api/matches/13/clips/2', { kill: { position: 0, tick: 1, important: true } })).status, 400);
  assert.equal((await call('GET', '/api/matches')).data.matches.find((m) => m.id === '13').recorded, 1, 'a path outside the folder is not looked up as a clip');

  assert.equal((await call('DELETE', '/api/matches/13/demo', {})).status, 400);
  assert.ok(fs.existsSync(path.join(dir, 'match.dem')));
  await call('DELETE', '/api/matches/13/demo', { confirm: '13' });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['clips.json', 'recording']);
  await call('DELETE', '/api/matches/13/recording', { confirm: '13' });
  assert.deepEqual(fs.readdirSync(dir), ['clips.json']);
  await call('DELETE', '/api/matches/13/all', { confirm: '13' });
  assert.ok(!fs.existsSync(dir));
  assert.equal((await call('DELETE', '/api/matches/..%2f..%2fdata/all', { confirm: '../../data' })).status, 404);
});

test('a song\'s waveform, corrected beats and presets', async () => {
  const song = path.join(base.music.folder, 'a b.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=200:d=5', song]);
  assert.equal((await call('GET', '/api/songs')).data.songs[0].analysed, false);
  const st = fs.statSync(song);
  fs.writeFileSync(path.join(base.music.folder, 'a b.beats.json'), JSON.stringify({ version: 2, tempo: 120, duration: 5, beats: [1, 2, 3], strength: [0.1, 0.2, 0.3], downbeats: [1], accents: [], drops: [2], dropStrength: [0.9], lifts: [], source: { size: st.size, mtimeMs: Math.round(st.mtimeMs) } }));
  const { peaks } = (await call('GET', '/api/songs/a%20b.wav/peaks')).data;
  assert.ok(Math.abs(peaks.length - 500) < 3 && Math.max(...peaks) === 255);
  const saved = await call('PUT', '/api/songs/a%20b.wav/beats', { beats: [1.01, 2.01, 4], downbeats: [1.01], accents: [], lifts: [], drops: [2.01] });
  assert.deepEqual([saved.data.beats.strength, saved.data.beats.dropStrength, saved.data.beats.edited], [[0.1, 0.2, 0.5], [0.9], true]);
  assert.equal((await call('PUT', '/api/songs/a%20b.wav/beats', { beats: [99], downbeats: [], accents: [], lifts: [], drops: [] })).status, 400);

  const preset = { name: 'p/1', song: 'a b.wav', marks: [{ time: 2.01, important: true }] };
  assert.equal((await call('POST', '/api/presets', { preset })).status, 200);
  assert.equal((await call('POST', '/api/presets', { preset })).status, 409, 'asks before replacing');
  assert.equal((await call('POST', '/api/presets', { preset, replace: true })).status, 200);
  await call('DELETE', '/api/presets/p%2F1', {});
  assert.deepEqual((await call('GET', '/api/presets')).data.presets, []);
});
