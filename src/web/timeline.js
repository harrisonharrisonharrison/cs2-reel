// The beat timeline's server side: lays a match's reel over its song exactly as the reel step will
// cut it (record/reel.js planVideo, music.js planSync), with every kill's reach for pinning, and
// saves the pins (src/timeline.js). Also the song list and each song's waveform.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readPlan } from '../record/render.js';
import { addCinematics, durationOf, planVideo, reelSegments, titleLines } from '../record/reel.js';
import { findCinematics } from '../cinematics.js';
import { DEFAULT_MUSIC, cachedBeats, findSong, outBetween, phraseStarts, songsIn } from '../music.js';
import { readTimeline, sameSong, writeTimeline } from '../timeline.js';
import { matchDir } from './library.js';

const PEAKS_PER_SECOND = 100;

/** Waveform peaks (0-255, PEAKS_PER_SECOND of them a second) of a song, decoded by ffmpeg. */
function decodePeaks(ffmpeg, song) {
  return new Promise((resolve, reject) => {
    const rate = 8000;
    const child = spawn(ffmpeg, ['-v', 'error', '-i', song, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(`Could not run ${ffmpeg}: ${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg could not read ${path.basename(song)}: ${err.trim().split('\n').at(-1)}`));
      const buf = Buffer.concat(chunks);
      const samples = Math.floor(buf.length / 2);
      const per = rate / PEAKS_PER_SECOND;
      const peaks = new Array(Math.ceil(samples / per)).fill(0);
      let top = 1;
      for (let i = 0; i < samples; i++) {
        const v = Math.abs(buf.readInt16LE(i * 2));
        const k = Math.floor(i / per);
        if (v > peaks[k]) peaks[k] = v;
        if (v > top) top = v;
      }
      resolve({ rate: PEAKS_PER_SECOND, peaks: peaks.map((v) => Math.round((255 * v) / top)) });
    });
  });
}

export function timelineRoutes({ HttpError }) {
  const durations = new Map(); // file:size:mtime → seconds
  const peaks = new Map(); // song:size:mtime → {rate, peaks}

  const statKey = (file) => {
    const st = fs.statSync(file);
    return `${file}:${st.size}:${st.mtimeMs}`;
  };

  function durationFn(cfg) {
    return async (file) => {
      const key = statKey(file);
      if (!durations.has(key)) durations.set(key, await durationOf(cfg.reel.ffprobePath, file));
      return durations.get(key);
    };
  }

  function songList(cfg) {
    const music = { ...DEFAULT_MUSIC, ...cfg.music };
    return songsIn(music.folder).map((s) => {
      const { beats } = cachedBeats(s);
      return { name: path.basename(s), beats: Boolean(beats), tempo: beats?.tempo ?? null, duration: beats?.duration ?? null };
    });
  }

  /** The song a match's timeline shows: the one asked for, else the timeline's, else music.file. */
  function pickSong(cfg, timeline, asked) {
    const music = { ...DEFAULT_MUSIC, ...cfg.music };
    const name = asked || timeline.song || (music.file ? path.basename(music.file) : null);
    if (!name || name === 'none') return null;
    return findSong(name, music);
  }

  /**
   * The reel of a match laid over a song, as the reel step will cut it.
   * @param asked a song name (a file in the music folder) or null for the default
   */
  async function compute(cfg, id, { song: asked, best = false } = {}) {
    const dir = matchDir(cfg, id);
    const clipsPath = path.join(dir, 'clips.json');
    if (!fs.existsSync(clipsPath)) throw new HttpError(404, `No parsed match ${id}`);
    const plan = readPlan(clipsPath, cfg);
    const recordingDir = path.join(dir, 'recording');
    const manifest = path.join(recordingDir, 'recording.json');
    const timeline = readTimeline(clipsPath);
    const base = { matchId: id, map: plan.map, timelineSong: timeline.song, songs: songList(cfg), best };
    if (!fs.existsSync(manifest)) return { ...base, needs: 'recording' };
    const recording = JSON.parse(fs.readFileSync(manifest, 'utf8'));

    const songPath = pickSong(cfg, timeline, asked);
    if (!songPath) return { ...base, needs: 'song' };
    const { beats } = cachedBeats(songPath);
    const songName = path.basename(songPath);
    if (!beats) return { ...base, needs: 'beats', song: { name: songName } };

    const music = { song: songPath, beats, settings: { ...DEFAULT_MUSIC, ...cfg.music } };
    const pins = sameSong(songName, timeline.song) ? timeline.pins : [];
    const { segments } = reelSegments(plan, recording, recordingDir, { onlyHighlights: best, effects: cfg.effects, highlights: cfg.highlights, pins });
    if (!segments.length) return { ...base, needs: 'clips' };
    const all = addCinematics(segments, findCinematics(path.join(dir, 'cinematics')), cfg.reel, () => {});
    const { clips, sync, speed, startAt } = await planVideo({ title: titleLines(plan), segments: all, reel: cfg.reel, effects: cfg.effects, music, durations: durationFn(cfg), reach: true });
    const fps = cfg.reel.fps;
    const offset = sync.offset;
    const recs = new Map(recording.clips.map((r) => [r.index, r]));
    const keptBySegment = new Map(sync.pins.map((p) => [p.segment, p.kept]));

    const out = all.map((seg, i) => {
      const p = sync.segments[i];
      const start = p.startFrame / fps;
      const length = p.frames / fps;
      const toReel = (t) => +(start + outBetween(p.trimStart, t, clips[i].slow, speed)).toFixed(4);
      const common = { start: +start.toFixed(4), length: +length.toFixed(4), duration: clips[i].duration, trimStart: p.trimStart, trimEnd: p.trimEnd };
      if (seg.cinematic) {
        return { ...common, kind: 'cinematic', name: seg.cinematic.name, side: seg.cinematic.side, clip: seg.cinematic.clip, video: `cinematics/${seg.cinematic.name}` };
      }
      const clip = plan.clips.find((c) => c.index === seg.index);
      const rec = recs.get(seg.index);
      const t0 = rec.startedAtTick ?? clip.startTick;
      const kills = clip.kills.map((k, n) => {
        const at = (k.tick - t0) / plan.tickRate;
        const inside = at >= p.trimStart - 1e-6 && at <= clips[i].duration - p.trimEnd + 1e-6;
        return { n: n + 1, tick: k.tick, at: +at.toFixed(4), reel: inside ? toReel(at) : null, weapon: k.weapon, victim: k.victim, headshot: Boolean(k.headshot) };
      });
      const pin = pins.find((x) => x.clip === seg.index) ?? null;
      const tickAt = (at) => kills.find((k) => Math.abs(k.at - at) < 1e-3)?.tick ?? (pin && Math.abs((pin.tick - t0) / plan.tickRate - at) < 1e-3 ? pin.tick : Math.round(t0 + at * plan.tickRate));
      return {
        ...common,
        kind: 'clip',
        index: seg.index,
        round: clip.round,
        label: seg.label,
        score: clip.score,
        highlight: Boolean(clip.highlight),
        tags: clip.tags,
        video: `recording/${rec.video}`,
        startedAtTick: t0,
        tickRate: plan.tickRate,
        kills,
        keyKill: seg.sync?.keyKill ?? null,
        slow: clips[i].slow.map((r) => [toReel(Math.max(r.start, p.trimStart)), toReel(Math.min(r.end, clips[i].duration - p.trimEnd))]).filter(([a, b]) => b > a),
        synced: p.synced ? { ...p.synced, song: +(p.synced.kill + offset).toFixed(4) } : null,
        pin: pin ? { ...pin, at: +((pin.tick - t0) / plan.tickRate).toFixed(4), kept: keptBySegment.get(i) ?? false } : null,
        reach: (p.reach ?? []).map((r) => ({ ...r, tick: tickAt(r.at) })),
      };
    });
    const last = sync.segments.at(-1);
    const phase = beats.drops?.length && music.settings.dropsFirst !== false ? beats.drops[0] : offset + startAt;
    return {
      ...base,
      song: {
        name: songName,
        duration: beats.duration,
        tempo: beats.tempo,
        steady: beats.steady ?? null,
        beats: beats.beats,
        downbeats: beats.downbeats,
        drops: beats.drops ?? [],
        dropStrength: beats.dropStrength ?? [],
        lifts: beats.lifts ?? [],
        phrases: phraseStarts(beats, phase, music.settings.phraseBars),
      },
      offset,
      startAt,
      fps,
      reelLength: (last.startFrame + last.frames) / fps,
      segments: out,
      pins: pins.map((pin) => ({ ...pin, kept: out.some((s) => s.index === pin.clip && s.pin?.kept) })),
      summary: { synced: sync.synced, drops: sync.drops, cuts: sync.cuts, cutsOnBeat: sync.cutsOnBeat, kills: out.filter((s) => s.kills?.length).length },
    };
  }

  return {
    async handle(req, res, { id, cfg, url, readBody, json, method }) {
      const best = url.searchParams.get('best') === '1';
      if (method === 'GET') return json(res, 200, await compute(cfg, id, { song: url.searchParams.get('song'), best }));
      if (method === 'PUT') {
        const body = await readBody(req);
        const clipsPath = path.join(matchDir(cfg, id), 'clips.json');
        if (!fs.existsSync(clipsPath)) throw new HttpError(404, `No parsed match ${id}`);
        const plan = readPlan(clipsPath, cfg);
        const music = { ...DEFAULT_MUSIC, ...cfg.music };
        let song = null;
        if (body.song) {
          song = songsIn(music.folder).find((s) => path.basename(s) === body.song);
          if (!song) throw new HttpError(400, `No song "${body.song}" in the music folder.`);
        }
        const pins = Array.isArray(body.pins) ? body.pins : [];
        if (pins.length && !song) throw new HttpError(400, 'Pins need a song.');
        const duration = song ? cachedBeats(song).beats?.duration ?? Infinity : Infinity;
        for (const p of pins) {
          const clip = plan.clips.find((c) => c.index === Number(p?.clip));
          if (!clip) throw new HttpError(400, `No clip #${p?.clip} in this match.`);
          if (!Number.isInteger(Number(p.tick))) throw new HttpError(400, 'A pin needs the tick of its moment.');
          if (!(Number(p.beat) >= 0 && Number(p.beat) <= duration)) throw new HttpError(400, `A pin's beat must be inside the song (0 to ${duration}s).`);
        }
        writeTimeline(clipsPath, { song: song ? path.basename(song) : null, pins });
        return json(res, 200, await compute(cfg, id, { song: song ? path.basename(song) : 'none', best }));
      }
      throw new HttpError(405, 'GET or PUT');
    },

    async songs(req, res, { cfg, json, name, sub }) {
      if (!name) return json(res, 200, songList(cfg));
      const music = { ...DEFAULT_MUSIC, ...cfg.music };
      const song = songsIn(music.folder).find((s) => path.basename(s) === name);
      if (!song) throw new HttpError(404, 'No such song');
      if (sub !== 'peaks') throw new HttpError(404, 'Not found');
      const key = statKey(song);
      if (!peaks.has(key)) peaks.set(key, await decodePeaks(cfg.reel.ffmpegPath, song));
      return json(res, 200, peaks.get(key));
    },
  };
}
