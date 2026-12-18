// The web interface's server: match list, deletes, the one-at-a-time job queue with live logs,
// media with seeking, and the guards (loopback Host only, a header on changes, no secrets out).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/web/server.js';
import { JobQueue, redactor } from '../src/web/jobs.js';
import { stageOf } from '../src/web/library.js';
import { fakeBeats, makeFixture } from './helpers/fixture.js';

const RENDERED = '3230642215713767580';
const PARTIAL = '3230599120476782211';
const PARSED = '3230511887652933120';
const FAILED = '3230488813002113024';

async function withServer(fn, { runners } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-web-'));
  const fx = makeFixture(dir, { videos: false });
  const ui = createServer({ loadCfg: () => loadConfig(fx.config), port: 0, runners });
  const base = await ui.listen();
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', ...(method === 'GET' ? {} : { 'x-cs2-reel': '1' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, data, text, headers: res.headers };
  };
  try {
    await fn({ base, call, ui, fx, dir });
  } finally {
    await ui.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A raw request, so the Host header can be anything. */
function rawGet(base, pathname, headers) {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

test('lists matches with where each one stands', async () => {
  await withServer(async ({ call }) => {
    const { status, data } = await call('GET', '/api/matches');
    assert.equal(status, 200);
    const by = Object.fromEntries(data.map((m) => [m.id, m]));
    assert.equal(by[RENDERED].stage, 'rendered');
    assert.equal(by[PARTIAL].stage, 'partial');
    assert.deepEqual([by[PARTIAL].recording.recorded, by[PARTIAL].recording.wanted], [1, 3], 'a skipped clip is not wanted');
    assert.equal(by[PARSED].stage, 'parsed');
    assert.equal(by[FAILED].stage, 'failed');
    assert.match(by[FAILED].state.error, /no demo URL/);
    assert.equal(data[0].id, RENDERED, 'newest first');

    const one = await call('GET', `/api/matches/${PARTIAL}`);
    assert.equal(one.data.clips.length, 4);
    assert.deepEqual(one.data.clips.map((c) => c.recorded), [true, false, false, false]);
    assert.equal(one.data.clips[2].skip, true);
    assert.equal((await call('GET', '/api/matches/..%2F..')).status, 400);
    assert.equal((await call('GET', '/api/matches/123')).status, 404);
  });
});

test('stages', () => {
  assert.equal(stageOf({ reel: {}, recording: { recorded: 1, wanted: 2 } }), 'rendered');
  assert.equal(stageOf({ recording: { recorded: 2, wanted: 2 }, parsed: true }), 'recorded');
  assert.equal(stageOf({ recording: { recorded: 0, wanted: 2 }, parsed: true }), 'parsed');
  assert.equal(stageOf({ demo: {}, state: { status: 'started' } }), 'fetched');
});

test('only answers requests addressed to the loopback name, and changes need the header', async () => {
  await withServer(async ({ base, call }) => {
    const { port } = new URL(base);
    assert.equal((await rawGet(base, '/api/status', { host: 'evil.example' })).status, 421, 'DNS rebinding');
    assert.equal((await rawGet(base, '/api/status', { host: `localhost:${port}` })).status, 200);
    const noHeader = await fetch(`${base}/api/jobs`, { method: 'POST', body: '{"type":"poll"}' });
    assert.equal(noHeader.status, 403);
    assert.equal((await call('POST', '/api/jobs', { type: 'poll' }, { origin: 'http://evil.example' })).status, 403);
  });
});

test('never hands out config.json or its secrets', async () => {
  const runners = {
    async poll(job, { log }) {
      const cfg = loadConfig(process.env.__CFG);
      log(`calling https://api.steampowered.com/?key=${cfg.steamApiKey}&steamidkey=${cfg.authCode}`);
      throw new Error(`login failed for password ${cfg.bot.password}`);
    },
  };
  await withServer(async ({ call, ui, fx, base }) => {
    process.env.__CFG = fx.config;
    const secrets = ['SECRET-API-KEY-0123456789', 'AAAA-BBBBB-SECRET', 'hunter2-secret-password'];
    for (const url of ['/config.json', '/..%2Fconfig.json', '/%2e%2e/config.json', '/media/songs/..%2F..%2Fconfig.json', '/media/matches/x/..%2F..%2F..%2Fconfig.json']) {
      const r = await rawGet(base, url, { host: new URL(base).host });
      assert.notEqual(r.status, 200, url);
      for (const s of secrets) assert.ok(!r.body.includes(s), url);
    }
    const status = await call('GET', '/api/status');
    for (const s of secrets) assert.ok(!status.text.includes(s));
    assert.equal(status.data.steamReady, true);

    const [job] = (await call('POST', '/api/jobs', { type: 'poll' })).data;
    await ui.queue.idle();
    const full = await call('GET', `/api/jobs/${job.id}`);
    assert.equal(full.data.status, 'failed');
    for (const s of secrets) assert.ok(!full.text.includes(s), `${s} is blanked out`);
    assert.match(full.text, /key=‹hidden›/);
  }, { runners });
  delete process.env.__CFG;
});

test('jobs run one at a time, in order, and stream their logs', async () => {
  const order = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const runners = {
    async reel(job, { log }) {
      order.push(`start ${job.params.matchId}`);
      log(`building ${job.params.matchId}`);
      if (order.length === 1) await gate;
      order.push(`end ${job.params.matchId}`);
      return { ok: true };
    },
  };
  await withServer(async ({ base, call, ui }) => {
    // listen to the event stream
    const events = [];
    const ctrl = new AbortController();
    const stream = fetch(`${base}/api/events`, { signal: ctrl.signal }).then(async (res) => {
      const reader = res.body.getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (ev) events.push({ ev, data: JSON.parse(data) });
        }
      }
    }).catch(() => {});

    const r = await call('POST', '/api/jobs', { type: 'reel', matchIds: [RENDERED, PARTIAL] });
    assert.equal(r.status, 202);
    assert.equal(r.data.length, 2, 'one job per match');
    await new Promise((res) => setTimeout(res, 50));
    const mid = (await call('GET', '/api/jobs')).data;
    assert.deepEqual(mid.map((j) => j.status), ['running', 'queued']);

    // a match with a job queued can't be deleted under it
    const del = await call('DELETE', `/api/matches/${PARTIAL}`, { what: 'match', confirm: PARTIAL });
    assert.equal(del.status, 409);
    // a queued job can be cancelled; the running one can't
    assert.equal((await call('POST', `/api/jobs/${mid[0].id}/cancel`)).status, 409);

    release();
    await ui.queue.idle();
    assert.deepEqual(order, [`start ${RENDERED}`, `end ${RENDERED}`, `start ${PARTIAL}`, `end ${PARTIAL}`]);
    const done = (await call('GET', '/api/jobs')).data;
    assert.deepEqual(done.map((j) => j.status), ['done', 'done']);
    await new Promise((res) => setTimeout(res, 50));
    ctrl.abort();
    await stream;
    assert.equal(events[0].ev, 'snapshot');
    assert.ok(events.some((e) => e.ev === 'log' && e.data.text === `building ${PARTIAL}`));
    assert.ok(events.some((e) => e.ev === 'job' && e.data.status === 'done'));
    assert.ok(events.some((e) => e.ev === 'matches'), 'the list refreshes after a job');
  }, { runners });
});

test('job requests are checked before they are queued', async () => {
  await withServer(async ({ call }) => {
    assert.equal((await call('POST', '/api/jobs', { type: 'fetch', shareCode: 'nope' })).status, 400);
    assert.equal((await call('POST', '/api/jobs', { type: 'record', matchIds: [FAILED] })).status, 404, 'not parsed');
    assert.equal((await call('POST', '/api/jobs', { type: 'record', matchIds: [] })).status, 400);
    assert.equal((await call('POST', '/api/jobs', { type: 'reel', matchIds: [PARSED] })).status, 409, 'nothing recorded');
    assert.match((await call('POST', '/api/jobs', { type: 'reel', matchIds: [RENDERED], music: 'no-such-song' })).data.error, /No song/);
    assert.equal((await call('POST', '/api/jobs', { type: 'fragmovie', since: 'yesterday' })).status, 400);
    assert.equal((await call('POST', '/api/jobs', { type: 'rm -rf' })).status, 400);
  });
});

test('deletes a demo, recordings or a whole match, only with confirmation', async () => {
  await withServer(async ({ call, fx }) => {
    const dir = (id) => path.join(fx.dataDir, 'matches', id);
    const plan = await call('GET', `/api/matches/${PARTIAL}/delete-plan?what=demo`);
    assert.deepEqual(plan.data.items.map((i) => i.name), [path.join('matches', PARTIAL, 'match.dem')]);
    assert.ok(!JSON.stringify(plan.data).includes(fx.dataDir), 'no absolute paths');

    assert.equal((await call('DELETE', `/api/matches/${PARTIAL}`, { what: 'demo' })).status, 400, 'no confirmation');
    assert.ok(fs.existsSync(path.join(dir(PARTIAL), 'match.dem')));
    assert.equal((await call('DELETE', `/api/matches/${PARTIAL}`, { what: 'demo', confirm: PARTIAL })).status, 200);
    assert.ok(!fs.existsSync(path.join(dir(PARTIAL), 'match.dem')));
    assert.ok(fs.existsSync(path.join(dir(PARTIAL), 'clips.json')));
    assert.equal((await call('DELETE', `/api/matches/${PARTIAL}`, { what: 'demo', confirm: PARTIAL })).status, 404, 'nothing left');

    assert.equal((await call('DELETE', `/api/matches/${RENDERED}`, { what: 'recording', confirm: RENDERED })).status, 200);
    assert.ok(!fs.existsSync(path.join(dir(RENDERED), 'recording')));
    assert.ok(fs.existsSync(path.join(dir(RENDERED), 'reel.mp4')), 'the reel stays');

    assert.equal((await call('DELETE', `/api/matches/${PARSED}`, { what: 'everything', confirm: PARSED })).status, 400);
    assert.equal((await call('DELETE', `/api/matches/${PARSED}`, { what: 'match', confirm: PARSED })).status, 200);
    assert.ok(!fs.existsSync(dir(PARSED)));
    const state = JSON.parse(fs.readFileSync(path.join(fx.dataDir, 'state.json'), 'utf8'));
    assert.equal(state.matches[PARSED].status, 'deleted');
    assert.equal(state.matches[PARTIAL].demoDeleted, true);
  });
});

test('skip from the interface writes clips.json', async () => {
  await withServer(async ({ call, fx }) => {
    const r = await call('POST', `/api/matches/${PARSED}/skip`, { clips: [2], skip: true });
    assert.deepEqual(r.data.changed, [2]);
    const plan = JSON.parse(fs.readFileSync(path.join(fx.dataDir, 'matches', PARSED, 'clips.json'), 'utf8'));
    assert.equal(plan.clips[1].skip, true);
    assert.equal((await call('POST', `/api/matches/${PARSED}/skip`, { clips: [2], skip: 'true' })).status, 400);
  });
});

test('serves videos with seeking, and only videos', async () => {
  await withServer(async ({ base, call, fx }) => {
    const full = await fetch(`${base}/media/matches/${RENDERED}/reel.mp4`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal((await full.arrayBuffer()).byteLength, 2048);
    const part = await fetch(`${base}/media/matches/${RENDERED}/reel.mp4`, { headers: { range: 'bytes=100-199' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 100-199/2048');
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    assert.equal((await fetch(`${base}/media/matches/${RENDERED}/clips.json`)).status, 404);
    assert.equal((await fetch(`${base}/media/matches/${RENDERED}/recording/clip_01.mp4`)).status, 200);
    assert.equal((await fetch(`${base}/media/songs/test-120bpm.wav`)).status, 200);

    fs.mkdirSync(path.join(fx.dataDir, 'fragmovies'));
    fs.writeFileSync(path.join(fx.dataDir, 'fragmovies', 'fragmovie-x.mp4'), 'x');
    assert.deepEqual((await call('GET', '/api/fragmovies')).data.map((f) => f.name), ['fragmovie-x.mp4']);
    assert.equal((await call('DELETE', '/api/fragmovies/fragmovie-x.mp4', { confirm: 'fragmovie-x.mp4' })).status, 200);
    assert.equal((await call('GET', '/')).status, 200);
    assert.match((await call('GET', '/')).text, /<title>cs2-reel<\/title>/);
  });
});

test('the queue keeps going after a failure, and cancels queued jobs', async () => {
  const ran = [];
  const q = new JobQueue({
    async a(job) {
      ran.push(job.id);
      if (job.params.fail) throw new Error('boom');
    },
  });
  const j1 = q.add('a', { fail: true });
  const j2 = q.add('a');
  const j3 = q.add('a');
  q.cancel(j3.id);
  await q.idle();
  assert.deepEqual(ran, [j1.id, j2.id]);
  assert.deepEqual([j1, j2, j3].map((j) => j.status), ['failed', 'done', 'cancelled']);
  assert.equal(j1.error, 'boom');
  q.clearFinished();
  assert.equal(q.list().length, 0);
});

test('redactor blanks out every secret, longest first', () => {
  const r = redactor(['abcd', 'abcdef', '', undefined, 'xy']);
  assert.equal(r('key=abcdef and abcd and xy'), 'key=‹hidden› and ‹hidden› and xy');
});

// ---------- the beat timeline ----------
test('timeline: the reel laid over its song, pins saved and planned as fixed syncs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-tl-'));
  const fx = makeFixture(dir); // real (tiny) videos: the plan needs their lengths
  const ui = createServer({ loadCfg: () => loadConfig(fx.config), port: 0 });
  const base = await ui.listen();
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-cs2-reel': '1' }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try {
    const url = `/api/matches/${RENDERED}/timeline`;
    assert.equal((await call('GET', url)).data.needs, 'song', 'no song chosen yet, and no music.file');
    assert.equal((await call('GET', `/api/matches/${PARSED}/timeline`)).data.needs, 'recording');

    const t = (await call('GET', `${url}?song=test-120bpm.wav`)).data;
    assert.equal(t.song.name, 'test-120bpm.wav');
    assert.equal(t.segments.length, 6);
    assert.ok(t.song.beats.length > 50 && t.song.phrases.length > 0);
    const s4 = t.segments.find((s) => s.index === 4);
    assert.equal(s4.kills.length, 2);
    assert.ok(s4.kills.every((k) => Number.isFinite(k.reel)));
    assert.ok(s4.reach[0].ranges.length > 0, 'the first kill can go somewhere');
    assert.equal(s4.reach[0].tick, s4.kills[0].tick);

    // pin clip 4's first kill onto a beat in its reach
    const [lo, hi] = s4.reach[0].ranges[0];
    const beat = t.song.beats.find((b) => b > lo + 0.3 && b < hi);
    const saved = await call('PUT', url, { song: 'test-120bpm.wav', pins: [{ clip: 4, tick: s4.kills[0].tick, beat }] });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.pins.map((p) => [p.clip, p.kept]), [[4, true]]);
    const p4 = saved.data.segments.find((s) => s.index === 4);
    assert.equal(p4.synced.pinned, true);
    assert.ok(Math.abs(p4.synced.song - beat) < 1 / 30 + 1e-6, `${p4.synced.song} vs ${beat}`);
    const file = JSON.parse(fs.readFileSync(path.join(fx.dataDir, 'matches', RENDERED, 'timeline.json'), 'utf8'));
    assert.equal(file.song, 'test-120bpm.wav');
    assert.deepEqual(file.pins, [{ clip: 4, tick: s4.kills[0].tick, beat }]);
    // the saved song is now the timeline's default
    assert.equal((await call('GET', url)).data.song.name, 'test-120bpm.wav');
    assert.ok((await call('GET', '/api/matches')).data.find((m) => m.id === RENDERED).timeline);

    // bad pins are refused
    assert.equal((await call('PUT', url, { song: 'test-120bpm.wav', pins: [{ clip: 99, tick: 1, beat: 1 }] })).status, 400);
    assert.equal((await call('PUT', url, { song: 'test-120bpm.wav', pins: [{ clip: 4, tick: 1, beat: 999 }] })).status, 400);
    assert.equal((await call('PUT', url, { song: null, pins: [{ clip: 4, tick: 1, beat: 1 }] })).status, 400);
    assert.equal((await call('PUT', url, { song: '../config.json', pins: [] })).status, 400);

    const peaks = (await call('GET', '/api/songs/test-120bpm.wav/peaks')).data;
    assert.equal(peaks.rate, 100);
    assert.ok(peaks.peaks.length >= 3100 && Math.max(...peaks.peaks) === 255);
  } finally {
    await ui.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the timeline\'s pins go to the reel with its song, not with another', async () => {
  const { musicAndPins } = await import('../src/record/render.js');
  const { writeTimeline, cleanPins, timelinePath } = await import('../src/timeline.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs2reel-pins-'));
  try {
    const fx = makeFixture(dir, { videos: false });
    const cfg = loadConfig(fx.config);
    const clipsPath = path.join(fx.dataDir, 'matches', RENDERED, 'clips.json');
    writeTimeline(clipsPath, { song: 'test-120bpm.wav', pins: [{ clip: 2, tick: 30256, beat: 8.8 }] });
    const logs = [];
    const same = musicAndPins(clipsPath, cfg, undefined, { log: (l) => logs.push(l) });
    assert.match(same.music.song, /test-120bpm\.wav$/, 'no --music: the timeline\'s song');
    assert.deepEqual(same.pins, [{ clip: 2, tick: 30256, beat: 8.8 }]);
    assert.deepEqual(musicAndPins(clipsPath, cfg, 'none').pins, [], '--music none: no music, no pins');
    assert.equal(musicAndPins(clipsPath, cfg, 'none').music, null);
    fs.copyFileSync(path.join(fx.musicDir, 'test-120bpm.wav'), path.join(fx.musicDir, 'other.wav'));
    fs.writeFileSync(path.join(fx.musicDir, 'other.beats.json'), JSON.stringify(fakeBeats(path.join(fx.musicDir, 'other.wav'), { duration: 32 })));
    const other = musicAndPins(clipsPath, cfg, 'other', { log: (l) => logs.push(l) });
    assert.deepEqual(other.pins, []);
    assert.ok(logs.some((l) => /pin\(s\) are for test-120bpm\.wav, not other\.wav/.test(l)));

    assert.deepEqual(cleanPins([{ clip: 1, tick: 5, beat: 2 }, { clip: 1, tick: 6, beat: 3 }, { clip: 'x' }, { clip: 0, tick: 1, beat: -1 }]), [{ clip: 1, tick: 6, beat: 3 }]);
    assert.equal(path.basename(timelinePath('/a/b/match.clips.json')), 'match.timeline.json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
