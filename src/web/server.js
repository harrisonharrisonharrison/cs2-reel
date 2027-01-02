// The web page: a plain Node server on 127.0.0.1, the files in public/ as they are, and a small
// JSON API over the same functions the CLI uses. Long work (recording, rendering, fetching, finding
// beats) goes through the job queue (jobs.js); everything else is answered straight away.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { applyCleanup, deletePlan, parseAge } from '../cleanup.js';
import { buildFragMovie } from '../fragmovie.js';
import { cachedBeats, DEFAULT_MUSIC } from '../music.js';
import { cleanMovie, cleanPreset, movieStore, presetStore } from '../presets.js';
import { editClip } from '../record/render.js';
import { isShareCode } from '../sharecode.js';
import { State } from '../state.js';
import { slugOf } from '../store.js';
import { Jobs } from './jobs.js';
import * as lib from './library.js';
import { readSettings, redactor, writeSettings } from './settings.js';

const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const SHARED = { 'phrases.js': fileURLToPath(new URL('../phrases.js', import.meta.url)) };
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
};
const MAX_BODY = 2_000_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Starts the page. Port 0 picks a free one. @returns {url, server, jobs, close} */
export async function startServer({ port = 8123, jobs = null, handleSignals = true } = {}) {
  const redact = redactor(loadConfig);
  jobs ??= new Jobs({ redact });
  const clients = new Set();
  const send = (event, data) => {
    for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  jobs.on('job', (j) => send('job', j));
  jobs.on('line', (l) => send('line', l));
  jobs.on('reset', () => send('jobs', jobs.list()));
  // the page reloads what a job may have changed
  jobs.on('finished', (j) => send('changed', { kind: j.kind, matchId: j.matchId }));
  const beat = setInterval(() => clients.forEach((res) => res.write(': still here\n\n')), 25_000);
  beat.unref();

  const routes = makeRoutes({ jobs });
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      guard(req, server.address().port);
      const url = new URL(req.url, 'http://x');
      const parts = url.pathname.split('/').slice(1).map(decodePart);
      if (parts[0] === 'api') {
        if (url.pathname === '/api/events' && req.method === 'GET') return events(req, res);
        return await api(req, res, url, parts.slice(1));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Not allowed.');
      if (parts[0] === 'media') return sendFile(req, res, mediaFile(parts.slice(1)));
      return page(req, res, parts);
    } catch (err) {
      fail(res, err);
    }
  });

  function fail(res, err) {
    if (res.headersSent) return res.destroy();
    const status = err.status ?? (err instanceof lib.NotFound ? 404 : 400);
    json(res, status, { error: redact(err.message ?? 'Something went wrong.') });
  }

  function events(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: jobs\ndata: ${JSON.stringify(jobs.list())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  }

  async function api(req, res, url, parts) {
    for (const [method, pattern, handler] of routes) {
      if (method !== req.method || pattern.length !== parts.length) continue;
      const args = [];
      if (!pattern.every((p, i) => (p === ':' ? (args.push(parts[i]), true) : p === parts[i]))) continue;
      const body = method === 'GET' ? {} : await readBody(req);
      const out = await handler(...args, { body, query: url.searchParams, cfg: () => loadConfig() });
      return json(res, 200, out ?? { ok: true });
    }
    throw new HttpError(404, 'No such address.');
  }

  await new Promise((resolve, reject) => {
    server.once('error', (err) => reject(err.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use: is cs2-reel's page already open? Try --port ${port + 1}.`) : err));
    server.listen(port, '127.0.0.1', resolve);
  });

  let closing = null;
  const close = () => (closing ??= (async () => {
    clearInterval(beat);
    await jobs.close();
    for (const res of clients) res.end();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  })());
  if (handleSignals) {
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => {
        if (closing) process.exit(1); // asked twice: don't wait for the job
        if (jobs.current) console.log('stopping the running job (Ctrl+C again to quit right now)…');
        close().then(() => process.exit(0));
      });
    }
  }
  return { url: `http://127.0.0.1:${server.address().port}`, server, jobs, close };
}

/**
 * Only this PC's own page may talk to the server: a web page elsewhere can send requests to
 * 127.0.0.1 too, directly or by pointing its own domain here, so both are turned away.
 */
function guard(req, port) {
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) throw new HttpError(403, 'Open this page at http://127.0.0.1.');
  const site = req.headers['sec-fetch-site'];
  const opened = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate';
  if (site && !['same-origin', 'none'].includes(site) && !opened) throw new HttpError(403, 'Not from this page.');
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const { origin } = req.headers;
  if (origin && origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Not from this page.');
  // a form can't send this, and a script elsewhere would need permission it doesn't get
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
}

function decodePart(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, 'Bad address.');
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Too much data.');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // said below, without quoting what was sent
  }
  throw new HttpError(400, 'That isn\'t a JSON object.');
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

// ---------- files ----------
function page(req, res, parts) {
  const name = parts.join('/') || 'index.html';
  const file = parts[0] === 'shared' ? SHARED[parts[1]] : path.join(PUBLIC, name);
  if (!file || (parts[0] !== 'shared' && (!/^[\w-]+\.(html|js|css|svg)$/.test(name) || !fs.existsSync(file)))) throw new HttpError(404, 'No such page.');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  sendFile(req, res, file);
}

function mediaFile([kind, a, b, c]) {
  const cfg = loadConfig();
  if (kind === 'song' && a) return lib.songPath(cfg, a);
  if (kind === 'fragmovie' && a) return lib.videoPath(cfg, a);
  if (kind === 'match' && a) {
    lib.knownMatch(cfg, a);
    if (b === 'clip') {
      const [, index, what] = /^(\d+)\.(video|audio)$/.exec(c ?? '') ?? [];
      if (index) return lib.clipFile(cfg, a, index, what);
    } else if (Object.hasOwn(lib.VIDEOS, b ?? '')) {
      const file = path.join(cfg.dataDir, 'matches', a, lib.VIDEOS[b]);
      if (fs.existsSync(file)) return file;
    }
  }
  throw new HttpError(404, 'No such file.');
}

/** A file, or the part of it a player asks for when it seeks. */
function sendFile(req, res, file) {
  const { size, mtimeMs } = fs.statSync(file);
  const headers = { 'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', 'Last-Modified': new Date(mtimeMs).toUTCString() };
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else start = Math.max(0, size - Number(range[2]));
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = Math.max(0, end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !size) return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy()); // (Windows can't delete a file that's still open)
  stream.pipe(res);
}

// ---------- the API: [method, path (":" is a value), handler] ----------
function makeRoutes({ jobs }) {
  const movieOptions = (cfg, m) => ({
    preset: m.preset || undefined, music: m.music || undefined, title: m.title || undefined, matchIds: m.matchIds, order: m.order,
    top: m.top ?? undefined, minScore: m.minScore ?? undefined, sinceMs: m.since ? parseAge(m.since) : undefined, swaps: m.swaps, fillGaps: m.fillGaps,
  });
  const notBusy = (id) => {
    const busy = jobs.using(id)[0];
    if (busy) throw new HttpError(409, `"${busy.title}" is using this match: wait for it, or cancel it first.`);
  };
  const movieFile = (name, draft) => `${slugOf(name)}${draft ? '-preview' : ''}.mp4`;

  return [
    // songs and beats
    ['GET', ['songs'], ({ cfg }) => {
      const c = cfg();
      return { folder: path.resolve(c.music.folder), phraseBars: c.music.phraseBars, songs: lib.listSongs(c) };
    }],
    ['GET', ['songs', ':', 'beats'], (file, { cfg }) => {
      const c = cfg();
      const m = { ...DEFAULT_MUSIC, ...c.music };
      // what one clip with one kill covers, for warnings about marks too near or too far apart
      const reach = { closest: m.presetMinLeadSeconds + m.presetMinTailSeconds, farthest: c.clip.preSeconds + c.clip.postSeconds };
      return { beats: cachedBeats(lib.songPath(c, file)), phraseBars: c.music.phraseBars, reach };
    }],
    ['PUT', ['songs', ':', 'beats'], (file, { cfg, body }) => ({ beats: lib.saveBeats(lib.songPath(cfg(), file), body) })],
    ['GET', ['songs', ':', 'peaks'], (file, { cfg }) => {
      const c = cfg();
      return lib.songPeaks(lib.songPath(c, file), c.reel.ffmpegPath);
    }],

    // beat presets
    ['GET', ['presets'], ({ cfg }) => ({ presets: presetStore(cfg()).list() })],
    ['POST', ['presets'], ({ cfg, body }) => {
      const store = presetStore(cfg());
      const clean = cleanPreset(body.preset ?? {});
      if (!body.replace && typeof clean.name === 'string' && store.list().some((p) => p.name === clean.name.trim())) throw new HttpError(409, `There is already a preset "${clean.name.trim()}".`);
      return { preset: store.save(clean) };
    }],
    ['DELETE', ['presets', ':'], (name, { cfg }) => presetStore(cfg()).remove(name)],

    // matches
    ['GET', ['matches'], ({ cfg }) => ({ matches: lib.listMatches(cfg()), output: cfg().record.output })],
    ['GET', ['matches', ':'], (id, { cfg }) => lib.matchDetail(cfg(), lib.knownMatch(cfg(), id))],
    ['GET', ['matches', ':', 'cameras'], (id, { cfg }) => lib.matchCameras(cfg(), lib.knownMatch(cfg(), id))],
    ['PATCH', ['matches', ':', 'clips', ':'], (id, index, { cfg, body }) => {
      const c = cfg();
      // a fetch rewrites clips.json at the end, from what it read at the start
      const fetching = jobs.using(id).find((j) => ['fetch', 'poll'].includes(j.kind) && j.status === 'running');
      if (fetching) throw new HttpError(409, `"${fetching.title}" is running: change clips when it's done.`);
      editClip(lib.knownMatch(c, id), c, Number(index), { skip: body.skip, camera: body.camera, kill: body.kill });
      return lib.matchDetail(c, id);
    }],
    ['GET', ['matches', ':', 'delete', ':'], (id, what, { cfg }) => {
      const plan = deletePlan(cfg(), lib.knownMatch(cfg(), id), what);
      return { bytes: plan.bytes, items: plan.items.map((it) => it.reason) };
    }],
    ['DELETE', ['matches', ':', ':'], async (id, what, { cfg, body }) => {
      const c = cfg();
      lib.knownMatch(c, id);
      if (body.confirm !== id) throw new HttpError(400, 'Not confirmed.');
      notBusy(id);
      const { freed, failed } = await applyCleanup(deletePlan(c, id, what), new State(c.dataDir), { level: what === 'all' ? 'all' : undefined });
      if (failed.length) throw new HttpError(409, `Could not delete ${failed.map((f) => f.reason).join(', ')}: something still has it open.`);
      return { freed };
    }],

    // frag movies
    ['GET', ['movies'], ({ cfg }) => {
      const c = cfg();
      const movies = movieStore(c).list();
      const named = new Map(movies.flatMap((m) => [[movieFile(m.name, false), m.name], [movieFile(m.name, true), m.name]]));
      return { movies, defaults: c.fragmovie, videos: lib.listVideos(c).map((v) => ({ ...v, movie: named.get(v.file) ?? null })) };
    }],
    ['POST', ['movies'], ({ cfg, body }) => {
      const store = movieStore(cfg());
      const movie = cleanMovie(body.movie ?? {});
      if (!body.replace && typeof movie.name === 'string' && store.list().some((m) => m.name === movie.name.trim())) throw new HttpError(409, `There is already a frag movie "${movie.name.trim()}".`);
      return { movie: store.save(movie) };
    }],
    ['DELETE', ['movies', ':'], (name, { cfg }) => movieStore(cfg()).remove(name)],
    ['POST', ['movies', 'plan'], async ({ cfg, body }) => {
      const c = cfg();
      const movie = cleanMovie({ name: 'plan', ...body.movie });
      if (!movie.preset) throw new HttpError(400, 'Pick a beat preset to see which kill goes where.');
      const preset = presetStore(c).find(movie.preset);
      if (!cachedBeats(lib.songPath(c, preset.song))) throw new HttpError(409, `Find the beats of ${preset.song} first, on the timeline.`);
      const { plan, chosen, notRecorded } = await buildFragMovie(c, { ...movieOptions(c, movie), planOnly: true, log: () => {} });
      const used = new Set(plan.marks.map((m) => m.kill).filter(Boolean));
      const kills = chosen.flatMap((it) => it.clip.kills.map((k) => ({
        id: `${it.matchId}:${k.tick}`, matchId: it.matchId, clip: it.clip.index, round: it.clip.round, map: it.map, tags: it.clip.tags, score: it.clip.score,
        weapon: k.weapon ?? null, victim: k.victim ?? null, important: k.important === true, at: (k.tick - (it.startedAtTick ?? it.clip.startTick)) / (it.tickRate ?? 64), used: used.has(`${it.matchId}:${k.tick}`),
      })));
      return { offset: plan.offset, length: plan.length, marks: plan.marks, notes: plan.notes, cuts: plan.cuts, cutsOnBeat: plan.cutsOnBeat, kills, notRecorded: [...new Set(notRecorded.map((n) => n.matchId))].map((id) => ({ matchId: id, clips: notRecorded.filter((n) => n.matchId === id).map((n) => n.clip.index) })) };
    }],
    ['DELETE', ['videos', ':'], (file, { cfg, body }) => {
      if (body.confirm !== file) throw new HttpError(400, 'Not confirmed.');
      if (jobs.list().some((j) => j.status === 'running' && j.file === file)) throw new HttpError(409, 'This video is being built right now.');
      fs.rmSync(lib.videoPath(cfg(), file));
    }],

    // jobs
    ['GET', ['jobs', ':', 'log'], (id) => {
      const job = jobs.get(id);
      if (!job) throw new HttpError(404, 'That job is gone.');
      return { lines: job.lines };
    }],
    ['POST', ['jobs'], ({ cfg, body }) => ({ jobs: jobsFor(body, cfg()).map((j) => jobs.add(j)) })],
    ['POST', ['jobs', ':', 'cancel'], (id) => {
      if (!jobs.cancel(id)) throw new HttpError(409, 'That job is already over.');
    }],
    ['POST', ['jobs', ':', 'answer'], (id, { body }) => {
      if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, 'Type the code first.');
      if (!jobs.answer(id, body.text.trim())) throw new HttpError(409, 'That job isn\'t asking for anything.');
    }],
    ['DELETE', ['jobs'], () => jobs.clearFinished()],

    // settings
    ['GET', ['settings'], () => readSettings()],
    ['PUT', ['settings'], ({ body }) => {
      writeSettings({ set: body.set ?? {}, reset: body.reset ?? [] });
      return readSettings();
    }],
  ];

  /** The CLI commands for what the page asked for. Everything that reaches one is checked here. */
  function jobsFor(b, cfg) {
    const short = (id) => lib.matchSummary(cfg, new State(cfg.dataDir), id);
    const nameOf = (id) => {
      const s = short(id);
      return [s.map?.replace(/^de_/, ''), s.date && new Date(s.date).toISOString().slice(0, 10)].filter(Boolean).join(' ') || id;
    };
    const ids = () => {
      const list = Array.isArray(b.matchIds) ? b.matchIds.map(String) : [];
      if (!list.length) throw new HttpError(400, 'Pick a match first.');
      return list.map((id) => lib.knownMatch(cfg, id));
    };
    const needVideo = () => {
      if (!['video', 'both'].includes(cfg.record.output)) throw new HttpError(409, 'Recording is set to AGR2 only, which makes no video. Set "Record as" to Video or Both in Settings first.');
    };
    const songArgs = () => {
      const args = [];
      // --name=value, so a name that starts with a dash stays a name
      if (b.preset) args.push(`--preset=${presetStore(cfg).find(String(b.preset)).name}`);
      else if (b.music) args.push(`--music=${b.music === 'none' ? 'none' : path.basename(lib.songPath(cfg, String(b.music)))}`);
      return args;
    };
    const best = b.best ? ['--best'] : [];
    const bestName = b.best ? ' (highlights)' : '';
    switch (b.kind) {
      case 'poll':
        return [{ kind: 'poll', title: 'Fetch new matches', args: ['poll'] }];
      case 'fetch': {
        const code = String(b.shareCode ?? '').trim();
        if (!isShareCode(code)) throw new HttpError(400, 'That isn\'t a share code (CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx).');
        return [{ kind: 'fetch', title: 'Fetch a match', args: ['fetch', code] }];
      }
      case 'beats':
        return [{ kind: 'beats', title: `Find the beats of ${b.song}`, args: ['beats', ...(b.force ? ['--force'] : []), '--', lib.songPath(cfg, String(b.song))] }];
      case 'record': {
        const list = ids();
        if (b.clips) {
          if (list.length !== 1 || !Array.isArray(b.clips) || !b.clips.length || !b.clips.every(Number.isInteger)) throw new HttpError(400, 'Pick clips of one match.');
          return [{ kind: 'record', matchId: list[0], title: `Record clip ${b.clips.map((c) => `#${c}`).join(', ')} of ${nameOf(list[0])}`, args: ['record', `--clips=${b.clips.join(',')}`, '--', list[0]] }];
        }
        return list.map((id) => ({ kind: 'record', matchId: id, title: `Record ${nameOf(id)}${bestName}`, args: ['record', ...best, '--', id] }));
      }
      case 'render': {
        needVideo();
        const song = songArgs();
        return ids().map((id) => ({ kind: 'render', matchId: id, title: `Record and build ${nameOf(id)}${bestName}`, args: ['render', ...best, ...song, '--', id] }));
      }
      case 'reel': {
        const song = songArgs();
        const draft = b.draft ? ['--draft'] : [];
        return ids().map((id) => ({ kind: 'reel', matchId: id, title: `${b.draft ? 'Preview' : 'Build'} the reel of ${nameOf(id)}${bestName}`, args: ['reel', ...best, ...draft, ...song, '--', id] }));
      }
      case 'movie': {
        const movie = movieStore(cfg).find(String(b.movie ?? ''));
        const file = movieFile(movie.name, b.draft);
        return [{ kind: 'movie', file, title: `${b.draft ? 'Preview' : 'Build'} "${movie.name}"`, args: ['fragmovie', `--movie=${movie.name}`, `--out=${path.join(cfg.dataDir, 'fragmovies', file)}`, ...(b.draft ? ['--draft'] : [])] }];
      }
      default:
        throw new HttpError(400, 'No such job.');
    }
  }
}
