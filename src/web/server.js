// The local web interface: a small HTTP server on 127.0.0.1 that wraps the same functions as the
// CLI, plus a one-at-a-time job queue with live logs (server-sent events).
//
// Only ever listens on the loopback address. Requests must name it in their Host header (so a web
// page can't reach it through DNS rebinding), and anything that changes something needs the
// X-CS2-Reel header, which a page on another site can't send without the server agreeing to it.
// config.json is never served, and its secrets are blanked out of every log line and error.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { State } from '../state.js';
import { isShareCode } from '../sharecode.js';
import { processShareCode } from '../pipeline.js';
import { lazyGc, pollNewMatches } from '../poll.js';
import { recordTarget, reelTarget, renderTarget, setSkip } from '../record/render.js';
import { buildFragMovie } from '../fragmovie.js';
import { parseAge } from '../cleanup.js';
import { DEFAULT_MUSIC, findSong, songBeatsAsync, songsIn } from '../music.js';
import { HlaeLink } from '../record/hlaeLink.js';
import { JobQueue, redactor } from './jobs.js';
import { applyDelete, deletePlan, isMatchId, listFragMovies, listMatches, matchDir, matchSummary } from './library.js';
import { timelineRoutes } from './timeline.js';
import { readTimeline } from '../timeline.js';

export const WEB_DIR = fileURLToPath(new URL('../../web/', import.meta.url));
export const DEFAULT_PORT = 4317;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Every config value that must never reach the browser. */
export function secretsOf(cfg) {
  const out = [cfg.steamApiKey, cfg.authCode, cfg.bot?.password];
  try {
    out.push(fs.readFileSync(path.join(cfg.dataDir, 'bot-refresh-token.txt'), 'utf8').trim());
  } catch {
    // no saved bot login
  }
  return out;
}

const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';
const num = (v) => (v === '' || v == null ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);

/**
 * @param opts.loadCfg () => cfg (read again for every request and job, so config.json edits apply)
 * @param opts.port 0 for any free port (tests)
 * @param opts.runners replace job runners (tests)
 */
export function createServer({ loadCfg = () => loadConfig(), port = DEFAULT_PORT, runners: runnerOverrides = {} } = {}) {
  const clients = new Set();
  const prompts = new Map(); // Steam Guard questions waiting for an answer from the browser
  let nextPrompt = 1;
  let link = null;

  const broadcast = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  };
  const redactNow = (text) => redactor(secretsOf(loadCfg()))(text);

  async function gameLink(cfg) {
    link ??= await new HlaeLink({ port: cfg.record.port }).listen().catch((err) => {
      throw new Error(`Could not listen for the game on port ${cfg.record.port} (is the CLI recording at the same time?): ${err.message}`);
    });
    return link;
  }

  /** Asks the browser for a Steam Guard code (the CLI asks in the terminal). */
  function askBrowser(question) {
    return new Promise((resolve) => {
      const id = nextPrompt++;
      prompts.set(id, { id, question, resolve });
      broadcast('prompt', { id, question });
    });
  }

  /**
   * Finds a song's beats without blocking the server (Python can take a minute), so the reel step
   * after it reads them from the cache. name: the job's song; undefined falls back to the match's
   * timeline song, then music.file.
   */
  async function warmBeats(name, cfg, log, matchId) {
    const music = { ...DEFAULT_MUSIC, ...cfg.music };
    const fromTimeline = matchId ? readTimeline(path.join(matchDir(cfg, matchId), 'clips.json')).song : null;
    const wanted = name ?? fromTimeline ?? music.file;
    if (!wanted || wanted === 'none') return;
    await songBeatsAsync(findSong(wanted, music), { music, ffmpegPath: cfg.reel.ffmpegPath, log });
  }

  const runners = {
    async poll(job, { log, logError }) {
      const cfg = loadCfg();
      const gc = lazyGc(cfg, { ask: askBrowser, log });
      try {
        const r = await pollNewMatches(cfg, new State(cfg.dataDir), { gc, log, logError });
        return { matchIds: r.matchIds, failed: r.failed };
      } finally {
        gc.close();
      }
    },
    async fetch(job, { log }) {
      const cfg = loadCfg();
      const gc = lazyGc(cfg, { ask: askBrowser, log });
      try {
        const out = await processShareCode(job.params.shareCode, { cfg, state: new State(cfg.dataDir), gc, log });
        job.matchIds = [out.matchId];
        return { matchId: out.matchId };
      } finally {
        gc.close();
      }
    },
    async record(job, { log }) {
      const cfg = loadCfg();
      const { matchId, best } = job.params;
      const r = await recordTarget(matchId, cfg, { onlyHighlights: best, link: await gameLink(cfg), log });
      return { clips: r?.clips?.length ?? null };
    },
    async render(job, { log }) {
      const cfg = loadCfg();
      const { matchId, best } = job.params;
      await warmBeats(job.params.music, cfg, log, matchId);
      const state = new State(cfg.dataDir);
      try {
        const r = await renderTarget(matchId, cfg, { onlyHighlights: best, music: job.params.music, link: await gameLink(cfg), log });
        state.updateMatch(matchId, { status: 'rendered', reel: r.file });
        return { file: path.relative(cfg.dataDir, r.file), seconds: r.seconds, music: r.music && { synced: r.music.synced, drops: r.music.drops } };
      } catch (err) {
        state.updateMatch(matchId, { status: 'render-failed', error: err.message });
        throw err;
      }
    },
    async reel(job, { log }) {
      const cfg = loadCfg();
      const { matchId, best } = job.params;
      await warmBeats(job.params.music, cfg, log, matchId);
      const r = await reelTarget(matchId, cfg, { onlyHighlights: best, music: job.params.music, log });
      return { file: path.relative(cfg.dataDir, r.file), seconds: r.seconds, music: r.music && { synced: r.music.synced, drops: r.music.drops } };
    },
    async fragmovie(job, { log }) {
      const cfg = loadCfg();
      const p = job.params;
      const r = await buildFragMovie(cfg, {
        matchIds: p.matchIds,
        top: p.top,
        order: p.order,
        sinceMs: p.since ? parseAge(p.since) : undefined,
        minScore: p.minScore,
        title: p.title || undefined,
        music: await warmBeats(p.music, cfg, log).then(() => p.music),
        log,
      });
      return { file: path.relative(cfg.dataDir, r.file), name: path.basename(r.file), seconds: r.seconds, clips: r.clips };
    },
    async beats(job, { log }) {
      const cfg = loadCfg();
      const music = { ...DEFAULT_MUSIC, ...cfg.music };
      const song = findSong(job.params.song, music);
      const b = await songBeatsAsync(song, { music, ffmpegPath: cfg.reel.ffmpegPath, log, force: job.params.force });
      log(`${path.basename(song)}: ${b.tempo.toFixed(1)} BPM, ${b.beats.length} beats, ${b.downbeats.length} bars, ${b.drops.length} drop(s)`);
      return { song: path.basename(song) };
    },
    ...runnerOverrides,
  };

  const queue = new JobQueue(runners, {
    redact: redactNow,
    onIdle: async () => {
      const l = link;
      link = null;
      await l?.close();
    },
  });
  queue.on('job', (j) => broadcast('job', j));
  queue.on('log', (l) => broadcast('log', l));
  queue.on('cleared', () => broadcast('jobs', queue.list()));
  queue.on('finished', () => broadcast('matches', {}));

  const timeline = timelineRoutes({ loadCfg, queue, broadcast, HttpError });

  /** Turns a POST /api/jobs body into jobs (one per match for bulk record/render/reel). */
  function addJobs(body) {
    const cfg = loadCfg();
    const type = body.type;
    const music = typeof body.music === 'string' && body.music ? body.music : undefined;
    if (music && music !== 'none') findSong(music, { ...DEFAULT_MUSIC, ...cfg.music }); // fail now, not in the queue
    const ids = (Array.isArray(body.matchIds) ? body.matchIds : [body.matchId]).filter(Boolean);
    switch (type) {
      case 'poll':
        return [queue.add('poll', {}, { label: 'Fetch new matches' })];
      case 'fetch': {
        const code = String(body.shareCode ?? '').trim();
        if (!isShareCode(code)) throw new HttpError(400, 'That is not a share code (CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx).');
        return [queue.add('fetch', { shareCode: code }, { label: `Fetch ${code}` })];
      }
      case 'record':
      case 'render':
      case 'reel': {
        if (!ids.length) throw new HttpError(400, 'Choose at least one match.');
        for (const id of ids) {
          if (!isMatchId(id) || !fs.existsSync(path.join(matchDir(cfg, id), 'clips.json'))) throw new HttpError(404, `No parsed match ${id}`);
          if (type === 'reel' && !fs.existsSync(path.join(matchDir(cfg, id), 'recording', 'recording.json'))) throw new HttpError(409, `Nothing recorded yet for ${id}: record it first.`);
        }
        const best = truthy(body.best);
        const verb = { record: 'Record', render: 'Render', reel: 'Build reel' }[type];
        return ids.map((id) => queue.add(type, { matchId: id, best, music }, { label: `${verb}${best ? ' (best)' : ''} ${id}`, matchIds: [id] }));
      }
      case 'fragmovie': {
        const order = body.order || 'build';
        if (!['build', 'date', 'score'].includes(order)) throw new HttpError(400, 'order is build, date or score.');
        if (body.since) parseAge(body.since);
        const p = { order, top: num(body.top), minScore: num(body.minScore), since: body.since || undefined, title: body.title ? String(body.title).slice(0, 120) : undefined, music, matchIds: ids.filter(isMatchId) };
        return [queue.add('fragmovie', p, { label: `Frag movie${p.title ? `: ${p.title}` : ''}` })];
      }
      case 'beats': {
        const song = String(body.song ?? '');
        findSong(song, { ...DEFAULT_MUSIC, ...cfg.music });
        return [queue.add('beats', { song, force: truthy(body.force) }, { label: `Find beats: ${song}` })];
      }
      default:
        throw new HttpError(400, `Unknown job type "${type}"`);
    }
  }

  function status() {
    const cfg = loadCfg();
    const music = { ...DEFAULT_MUSIC, ...cfg.music };
    return {
      platform: process.platform,
      recordingSupported: process.platform === 'win32',
      configFile: fs.existsSync(process.env.CS2_REEL_CONFIG || 'config.json'),
      // whether the fields are filled in, never what they hold
      steamReady: Boolean(cfg.steamId && cfg.steamApiKey && cfg.authCode),
      botReady: Boolean(cfg.bot?.accountName || fs.existsSync(path.join(cfg.dataDir, 'bot-refresh-token.txt'))),
      songs: songsIn(music.folder).map((s) => path.basename(s)),
      defaultSong: music.file ? path.basename(music.file) : null,
      minScore: cfg.highlights.minScore,
    };
  }

  // ---------- HTTP ----------
  async function readBody(req) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 1_000_000) throw new HttpError(413, 'Request too large');
      chunks.push(c);
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'Send JSON');
    }
  }

  function json(res, status, data) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  function sendFile(req, res, file, { cache = false } = {}) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw new HttpError(404, 'Not found');
    }
    if (!st.isFile()) throw new HttpError(404, 'Not found');
    const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': cache ? 'max-age=60' : 'no-cache', 'last-modified': st.mtime.toUTCString() };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
      start = Math.max(0, start);
      end = Math.min(end, st.size - 1);
      if (start > end) {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }

  /** A file under `root`, refusing anything that would step outside it. */
  function inside(root, rel) {
    root = path.resolve(root);
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new HttpError(403, 'Outside the folder');
    return abs;
  }

  function checkRequest(req, server) {
    const { port: p } = server.address();
    const allowed = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
    if (!allowed.has(req.headers.host ?? '')) throw new HttpError(421, 'Use http://127.0.0.1 to reach cs2-reel.');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers['x-cs2-reel'] !== '1') throw new HttpError(403, 'Missing X-CS2-Reel header');
      const origin = req.headers.origin;
      if (origin && !allowed.has(origin.replace(/^http:\/\//, ''))) throw new HttpError(403, 'Wrong origin');
    }
  }

  function events(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`retry: 2000\n\n`);
    const snapshot = {
      jobs: queue.list(),
      // the log of whatever is running, so a page opened mid-job sees it from the start
      running: queue.running ? queue.view(queue.running, { withLog: true }) : null,
      prompts: [...prompts.values()].map(({ id, question }) => ({ id, question })),
    };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    clients.add(res);
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    req.on('close', () => {
      clearInterval(beat);
      clients.delete(res);
    });
  }

  async function route(req, res, server) {
    checkRequest(req, server);
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    const cfg = loadCfg();

    // static files of the interface: web/<name>
    if (m === 'GET' || m === 'HEAD') {
      if (parts.length === 0) return sendFile(req, res, path.join(WEB_DIR, 'index.html'));
      if (parts.length === 1 && /^[a-z0-9_-]+\.(html|js|css|svg)$/i.test(parts[0])) return sendFile(req, res, inside(WEB_DIR, parts[0]));
    }

    // videos and songs, with Range support for seeking
    if (parts[0] === 'media' && (m === 'GET' || m === 'HEAD')) {
      if (parts[1] === 'matches' && isMatchId(parts[2])) {
        const rel = parts.slice(3).join('/');
        if (!/^(reel(-best)?\.mp4|recording\/[A-Za-z0-9_.-]+\.mp4|cinematics\/[A-Za-z0-9_. -]+\.(mp4|mov|webm))$/i.test(rel)) throw new HttpError(404, 'Not found');
        return sendFile(req, res, inside(matchDir(cfg, parts[2]), rel));
      }
      if (parts[1] === 'fragmovies' && parts.length === 3 && /^[^/\\]+\.mp4$/i.test(parts[2])) {
        return sendFile(req, res, inside(path.join(cfg.dataDir, 'fragmovies'), parts[2]));
      }
      if (parts[1] === 'songs' && parts.length === 3) {
        const music = { ...DEFAULT_MUSIC, ...cfg.music };
        const song = songsIn(music.folder).find((s) => path.basename(s) === parts[2]);
        if (!song) throw new HttpError(404, 'No such song');
        return sendFile(req, res, song, { cache: true });
      }
      throw new HttpError(404, 'Not found');
    }

    if (parts[0] !== 'api') throw new HttpError(404, 'Not found');
    const [, what, id, action] = parts;
    const state = new State(cfg.dataDir);

    if (what === 'events' && m === 'GET') return events(req, res);
    if (what === 'status' && m === 'GET') return json(res, 200, status());

    if (what === 'matches') {
      if (!id && m === 'GET') {
        const list = listMatches(cfg, state).map((x) => ({ ...x, busy: queue.busyWith(x.id) }));
        return json(res, 200, list);
      }
      if (id && !action && m === 'GET') {
        if (!fs.existsSync(matchDir(cfg, id))) throw new HttpError(404, `No match ${id}`);
        return json(res, 200, { ...matchSummary(cfg, state, id, { clips: true }), busy: queue.busyWith(id) });
      }
      if (id && action === 'delete-plan' && m === 'GET') {
        const plan = deletePlan(cfg, id, url.searchParams.get('what'));
        return json(res, 200, { ...plan, items: plan.items.map(({ name, bytes }) => ({ name, bytes })) });
      }
      if (id && !action && m === 'DELETE') {
        const body = await readBody(req);
        if (body.confirm !== id) throw new HttpError(400, 'Confirm the delete by sending the match id as "confirm".');
        if (queue.busyWith(id)) throw new HttpError(409, 'A job for this match is queued or running: wait for it, or cancel it, first.');
        const plan = deletePlan(cfg, id, body.what);
        if (!plan.items.length) throw new HttpError(404, `Nothing to delete: this match has no ${body.what}.`);
        const r = await applyDelete(cfg, state, plan);
        broadcast('matches', {});
        return json(res, r.failed.length ? 500 : 200, { ...r, error: r.failed.length ? `Could not delete ${r.failed.join(', ')} (in use?)` : null });
      }
      if (id && action === 'skip' && m === 'POST') {
        const body = await readBody(req);
        const indices = (body.clips ?? []).map(Number);
        if (!indices.length || indices.some((n) => !Number.isInteger(n))) throw new HttpError(400, 'clips: clip numbers');
        if (typeof body.skip !== 'boolean') throw new HttpError(400, 'skip: true or false');
        matchDir(cfg, id);
        const r = setSkip(id, cfg, indices, body.skip);
        broadcast('matches', {});
        return json(res, 200, { changed: r.changed, unknown: r.unknown });
      }
      if (id && action === 'timeline') return timeline.handle(req, res, { id, cfg, state, url, readBody, json, method: m, sub: parts[4] });
    }

    if (what === 'jobs') {
      if (!id && m === 'GET') return json(res, 200, queue.list());
      if (!id && m === 'POST') {
        const body = await readBody(req);
        let jobs;
        try {
          jobs = addJobs(body);
        } catch (err) {
          throw err.status ? err : new HttpError(400, err.message); // a bad song name, age…
        }
        return json(res, 202, jobs.map((j) => queue.view(j)));
      }
      if (id === 'clear' && m === 'POST') {
        queue.clearFinished();
        return json(res, 200, { ok: true });
      }
      if (id && !action && m === 'GET') {
        const job = queue.get(id);
        if (!job) throw new HttpError(404, `No job ${id}`);
        return json(res, 200, queue.view(job, { withLog: true }));
      }
      if (id && action === 'cancel' && m === 'POST') return json(res, 200, queue.view(queue.cancel(id)));
    }

    if (what === 'prompts' && id && m === 'POST') {
      const p = prompts.get(Number(id));
      if (!p) throw new HttpError(404, 'That question was already answered.');
      const body = await readBody(req);
      prompts.delete(p.id);
      p.resolve(String(body.answer ?? '').trim());
      broadcast('prompt-done', { id: p.id });
      return json(res, 200, { ok: true });
    }

    if (what === 'fragmovies') {
      if (!id && m === 'GET') return json(res, 200, listFragMovies(cfg));
      if (id && m === 'DELETE') {
        const body = await readBody(req);
        if (body.confirm !== id) throw new HttpError(400, 'Confirm the delete by sending the file name as "confirm".');
        const file = inside(path.join(cfg.dataDir, 'fragmovies'), id);
        if (!/\.mp4$/i.test(id) || !fs.existsSync(file)) throw new HttpError(404, 'No such frag movie');
        fs.rmSync(file);
        broadcast('matches', {});
        return json(res, 200, { ok: true });
      }
    }

    if (what === 'songs' && m === 'GET') return timeline.songs(req, res, { cfg, json, name: id, sub: action });

    throw new HttpError(404, 'Not found');
  }

  const server = http.createServer((req, res) => {
    route(req, res, server).catch((err) => {
      const status = err.status ?? 500;
      if (res.headersSent) return res.end();
      json(res, status, { error: redactNow(err.message) });
    });
  });

  return {
    server,
    queue,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
      }),
    close: async () => {
      for (const res of clients) res.end();
      clients.clear();
      await new Promise((r) => server.close(r));
      await link?.close();
    },
  };
}
