// Plays a match's demo in CS2 (through HLAE) and records every clip in clips.json, starting and
// stopping on the exact demo ticks. Each clip is recorded as AGR2 (record.output "agr2": the
// animation of the players, their weapons, grenades, the camera and the kill feed, for an Unreal
// importer; needs the AGR2 fork of HLAE), as video (mp4 + wav, for the reel), or both at once.
import fs from 'node:fs';
import path from 'node:path';
import { HlaeLink } from './hlaeLink.js';
import { cs2Paths, launchGame, playdemoCommand, stageDemo, waitForCs2Exit, writeAgent } from './launcher.js';
import { checkCancelled } from '../cancel.js';
import { removeWithRetry, sweepStagedDemos } from '../cleanup.js';
import { checkCameraChoices, planCameras } from './camera.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fwd = (p) => p.replaceAll('\\', '/');
const VIDEO_RE = /^video\.(mp4|mov|avi|mkv)$/i;

/**
 * Quits CS2 and waits until it's gone, so the next match starts in a fresh game. A game that hangs
 * on the way out is closed by force after record.quitTimeoutSeconds.
 */
export async function quitGame(link, record, { log = console.log, waitForExit = waitForCs2Exit } = {}) {
  const timeoutMs = (record.quitTimeoutSeconds ?? 60) * 1000;
  if (link.connected) {
    log('quitting CS2…');
    const gone = link.waitForEvent('disconnected', timeoutMs, 'CS2 did not close in time.').catch(() => {});
    await link.exec('quit').catch(() => {}); // the game may go before it answers
    await gone;
  }
  const how = await waitForExit(timeoutMs);
  if (how === 'killed') log(`CS2 didn't close within ${record.quitTimeoutSeconds ?? 60}s, so it was closed by force`);
}

/** 75 → "1m15s", 3725 → "1h02m05s", 9.4 → "9s" */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  if (h) return `${h}h${pad(m)}m${pad(s % 60)}s`;
  if (m) return `${m}m${pad(s % 60)}s`;
  return `${s}s`;
}

function findFile(dir, re) {
  if (!dir || !fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(p, re);
      if (found) return found;
    } else if (re.test(entry.name)) return p;
  }
  return null;
}

/** HLAE's FFmpeg keeps writing for a moment after the recording ends. */
async function waitForFile(dir, re, { timeoutMs = 120_000, stableMs = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastSize = -1;
  let stableSince = 0;
  while (Date.now() < deadline) {
    checkCancelled();
    const file = findFile(dir, re);
    if (file) {
      const size = fs.statSync(file).size;
      if (size > 0 && size === lastSize) {
        if (Date.now() - stableSince >= stableMs) return file;
      } else {
        lastSize = size;
        stableSince = Date.now();
      }
    }
    await sleep(250);
  }
  throw new Error(`No finished recording appeared in ${dir}.`);
}

async function waitUntil(link, test, { timeoutMs, what, intervalMs = 250 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await link.status();
    if (test(s)) return s;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what} (last status: ${JSON.stringify(s)}).`);
    await sleep(intervalMs);
  }
}

export const OUTPUTS = ['agr2', 'video', 'both'];

/** What record.output asks for: {agr2, video}. */
export function outputsOf(record) {
  const o = record.output ?? 'agr2';
  if (!OUTPUTS.includes(o)) throw new Error(`record.output is "${o}": use "agr2", "video" or "both".`);
  return { agr2: o !== 'video', video: o !== 'agr2' };
}

/** The AGR2 recorder's settings (mirv_agr2 in the AGR2 fork of HLAE). */
export function agr2Commands(record) {
  const a = record.agr2 ?? {};
  const on = (v) => (v === false ? 0 : 1);
  const killfeed = a.killfeed ?? 1;
  if (![0, 1, 2].includes(killfeed)) throw new Error('record.agr2.killfeed is 0 (off), 1 (kills by the player you watch) or 2 (every kill).');
  return [
    `mirv_agr2 fps ${a.fps ?? 60}`,
    `mirv_agr2 killfeed ${killfeed}`,
    `mirv_agr2 players ${on(a.players)}`,
    `mirv_agr2 weapons ${on(a.weapons)}`,
    `mirv_agr2 projectiles ${on(a.projectiles)}`,
    `mirv_agr2 camera ${on(a.camera)}`,
    `mirv_agr2 viewmodels ${on(a.viewmodels)}`,
  ];
}

/**
 * With AGR2 only, the game steps exactly one AGR2 frame per rendered frame, so every sample is
 * 1/fps apart (with video, mirv_streams fixes the frame rate already).
 */
const lockedFrameRate = (record) => {
  const out = outputsOf(record);
  return out.agr2 && !out.video && record.agr2?.lockFrameRate !== false ? record.agr2?.fps ?? 60 : null;
};

export function setupCommands(record, takesDir) {
  const out = outputsOf(record);
  const cmds = [];
  if (out.video) {
    if (record.ffmpegArgs.includes('"')) throw new Error('record.ffmpegArgs must not contain double quotes.');
    const options = `${record.ffmpegArgs} {QUOTE}{AFX_OUTPUT_FILE}{QUOTE}`;
    cmds.push(
      `mirv_streams record name "${fwd(takesDir)}"`,
      `mirv_streams settings add ffmpeg cs2reel "${options}"`,
      `mirv_streams settings edit cs2reel options "${options}"`, // in case it already existed
      'mirv_streams record screen settings cs2reel',
      'mirv_streams record screen enabled 1',
      `mirv_streams record fps ${record.fps}`,
      'mirv_streams record startMovieWav 1',
    );
  }
  if (out.agr2) cmds.push(...agr2Commands(record));
  const locked = lockedFrameRate(record);
  if (locked) cmds.push(`host_framerate ${locked}`);
  cmds.push('r_show_build_info 0', ...record.gameCommands); // build/date text in the bottom-left corner
  return cmds;
}

/** The 32-byte header of an AGR2 file (see the fork's AfxHookSource2/Agr2Format.md), or null. */
export function readAgr2Header(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(32);
    if (fs.readSync(fd, b, 0, 32, 0) < 32 || b.toString('latin1', 0, 4) !== 'AGR2') return null;
    return {
      version: b.readUInt16LE(4),
      fps: +b.readFloatLE(12).toFixed(3),
      frames: b.readUInt32LE(16),
      startTick: b.readInt32LE(20),
      endTick: b.readInt32LE(24),
      tickRate: b.readFloatLE(28),
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The recorder writes the AGR2 header's frame count when it stops; waits for that and a steady size. */
async function waitForAgr2(file, { timeoutMs = 60_000, stableMs = 1000, missingMs = 3000 } = {}) {
  const began = Date.now();
  const deadline = began + timeoutMs;
  let lastSize = -1;
  let stableSince = 0;
  while (Date.now() < deadline) {
    // the file opens when recording starts, so by the end of the clip it's there or never will be
    if (!fs.existsSync(file) && Date.now() - began > missingMs) break;
    if (fs.existsSync(file)) {
      const size = fs.statSync(file).size;
      const header = readAgr2Header(file);
      if (header && header.endTick !== -1 && size === lastSize) {
        if (Date.now() - stableSince >= stableMs) return header;
      } else if (size !== lastSize) {
        lastSize = size;
        stableSince = Date.now();
      }
    }
    await sleep(250);
  }
  if (!fs.existsSync(file)) {
    throw new Error(`No AGR2 file appeared at ${file}. record.hlaePath has to be the HLAE.exe of the AGR2 fork ` +
      '(github.com/adenexvfx/advancedfx-agr2): the regular HLAE has no mirv_agr2.');
  }
  throw new Error(`The AGR2 recording ${file} never finished (mirv_agr2 stop didn't complete it).`);
}

/**
 * Recordings from earlier runs that are still good, so recording one clip again (or only the
 * highlights) keeps the rest. Ones that no longer hold their clip's kills (the match was parsed
 * again with other clip settings) or whose file is gone are dropped.
 */
export function earlierClips(outDir, allClips) {
  let old;
  try {
    old = JSON.parse(fs.readFileSync(path.join(outDir, 'recording.json'), 'utf8'));
  } catch {
    return [];
  }
  return (old.clips ?? [])
    .filter((rec) => {
      const clip = allClips.find((c) => c.index === rec.index);
      if (!clip) return false;
      if (!clip.kills.every((k) => k.tick >= rec.startedAtTick && k.tick <= (rec.endedAtTick ?? Infinity))) return false;
      return [rec.video, rec.agr2].some((f) => f && fs.existsSync(path.join(outDir, f)));
    })
    .map((rec) => (rec.video && rec.fps == null && old.fps ? { ...rec, fps: old.fps } : rec));
}

/**
 * @param plan the parsed clips.json
 * @param opts.outDir where clip_NN.mp4 / clip_NN.wav and recording.json go
 * @param opts.link an HlaeLink (tests pass one in; otherwise one is created)
 * @param opts.launch starts the game (tests replace it)
 * @param opts.cameras Map of clip index → camera plan (tests pass one; otherwise planned from the demo)
 */
export async function recordMatch(plan, { cfg, outDir, link, launch, allClips = null, stage = stageDemo, log = console.log, cameras, waitForExit = waitForCs2Exit }) {
  const record = cfg.record;
  const tickRate = plan.tickRate ?? 64;
  const startedAt = Date.now();
  const ownLink = !link;
  link ??= await new HlaeLink({ port: record.port }).listen();
  launch ??= (opts) => launchGame(record, opts);

  const out = outputsOf(record);
  const takesDir = path.join(outDir, 'takes');
  fs.mkdirSync(out.video ? takesDir : outDir, { recursive: true });
  if (out.agr2 && /"/.test(path.resolve(outDir))) throw new Error(`The recording folder ${outDir} has a double quote in its path, which the console can't take.`);
  const demoName = `cs2reel_${plan.matchId ?? path.basename(plan.demo, '.dem')}`;
  // Copies left behind by earlier runs that crashed (or that CS2 was still holding).
  if (cfg.cleanup?.deleteStagedDemo) await sweepStagedDemos(record.cs2Path, { keep: `${demoName}.dem`, log });
  const demoArg = stage(record.cs2Path, path.resolve(plan.demo), demoName);
  const stagedFile = path.join(cs2Paths(record.cs2Path).csgoDir, `${demoArg}.dem`);
  const camera = cfg.camera;
  if (!cameras && camera?.enabled) {
    checkCameraChoices(plan); // a typo in clips.json stops here, before the game starts
    try {
      cameras = planCameras(plan, { camera, highlights: cfg.highlights });
      const planned = [...cameras.values()].filter((c) => c.shots.length).length;
      if (planned) log(`camera moves planned for ${planned} clip(s)`);
      for (const [index, c] of cameras) {
        if (c.missing?.length) log(`clip #${index}: ${c.missing.join(', ')} from clips.json didn't fit this moment (see "highlights")`);
        for (const note of c.notes ?? []) log(`clip #${index}: no ${note}`);
      }
    } catch (err) {
      log(`camera moves skipped: ${err.message}`);
    }
  }
  cameras ??= new Map();

  try {
    // 1. Get a game with the agent connected and this demo loaded.
    if (!link.connected) {
      log('waiting for CS2 (launching it through HLAE)…');
      const agentPath = writeAgent(cfg.dataDir, link.port);
      const connected = link.waitForConnection(record.launchTimeoutSeconds * 1000);
      connected.catch(() => {}); // (the launch may fail first)
      await launch({ agentPath, demoArg });
      await connected;
    }
    for (const cmd of setupCommands(record, takesDir)) await link.exec(cmd);

    let s = await link.status();
    if (!s.playing || !fwd(s.demo ?? '').includes(demoName)) {
      log(`loading demo ${demoArg}…`);
      await link.exec(playdemoCommand(demoArg));
    }
    await waitUntil(link, (st) => st.playing && fwd(st.demo ?? '').includes(demoName) && st.tick > 0, {
      timeoutMs: record.launchTimeoutSeconds * 1000,
      what: 'the demo to load',
      intervalMs: 1000,
    });
    await link.exec('demo_pause');
    // Loading a demo can bring the playback bar back, so settings go in again now.
    for (const cmd of [...record.gameCommands, ...record.demoLoadedCommands]) await link.exec(cmd);
    await link.lock(plan.player.steamId);

    // 2. Each clip: seek a little before it, play, record between its ticks.
    const preroll = Math.round(record.prerollSeconds * tickRate);
    const results = [];
    // game time to record per clip (lead-ins and pull-outs included), for the time left
    const footage = plan.clips.map((c) => {
      const p = cameras.get(c.index);
      const ticks = p?.shots.length ? p.recordEndTick - p.recordStartTick : c.endTick - c.startTick;
      return ticks / tickRate;
    });
    const totalFootage = footage.reduce((a, b) => a + b, 0);
    log(`recording ${plan.clips.length} clips, ${formatDuration(totalFootage)} of game time`);
    const earlier = allClips ? earlierClips(outDir, allClips) : [];
    const place = (rec) => allClips.findIndex((c) => c.index === rec.index); // in the order they were played
    const writeManifest = () => {
      const kept = earlier.filter((e) => !results.some((r) => r.index === e.index));
      const manifest = {
        matchId: plan.matchId ?? null,
        recordedAt: new Date().toISOString(),
        output: record.output ?? 'agr2',
        fps: out.video ? record.fps : null, // video frames a second
        agr2Fps: out.agr2 ? record.agr2?.fps ?? 60 : null,
        // wall time for the whole run: launch, loading, seeking and every clip
        recordSeconds: +((Date.now() - startedAt) / 1000).toFixed(1),
        footageSeconds: +totalFootage.toFixed(2),
        clips: kept.length ? [...kept, ...results].sort((a, b) => place(a) - place(b)) : [...results],
      };
      fs.writeFileSync(path.join(outDir, 'recording.json'), JSON.stringify(manifest, null, 2));
      return manifest;
    };
    const clipsStartedAt = Date.now();
    let doneFootage = 0;
    for (const [n, clip] of plan.clips.entries()) {
      const clipStartedAt = Date.now();
      // position in this recording, then the clip's own number from clips.json (its file name)
      const planned = cameras.get(clip.index);
      const cam = planned?.shots.length ? planned : null;
      const recStart = cam?.recordStartTick ?? clip.startTick;
      const recEnd = cam?.recordEndTick ?? clip.endTick;
      const label = `clip ${n + 1}/${plan.clips.length} (#${clip.index}, round ${clip.round}, ticks ${recStart}-${recEnd})`;
      const target = Math.max(1, recStart - preroll);
      s = await link.status();
      // Seek unless the clip is a short play-through ahead of where the demo is.
      if (s.tick > target || recStart - s.tick > record.maxPlayThroughSeconds * tickRate) {
        log(`${label}: seeking to tick ${target}`);
        await link.exec(`demo_gototick ${target}`);
        await waitUntil(link, (st) => st.tick !== null && Math.abs(st.tick - target) <= tickRate * 2, {
          timeoutMs: 60_000,
          what: `the seek to tick ${target}`,
        });
      }
      await link.lock(plan.player.steamId);
      const base = `clip_${String(clip.index).padStart(2, '0')}`;
      if (cam) {
        await link.request('camera', {
          program: {
            steamId: plan.player.steamId,
            tickRate,
            freeMode: camera?.freeModeCommand,
            eyeMode: camera?.eyeModeCommand,
            freeLeadTicks: camera?.freeLeadTicks,
            eyeSwitchTicks: camera?.eyeSwitchTicks,
            // a shot that opens or closes the recording holds the camera across the cut
            shots: cam.shots.map(({ start, end, blendIn, blendOut, keys }) => ({
              start, end, blendIn, blendOut, keys, holdStart: start <= recStart, holdEnd: end >= recEnd,
            })),
          },
        });
      }

      // start and stop on the clip's ticks: the AGR2 recorder and/or the video stream
      const startCmds = [];
      const endCmds = [];
      const agr2File = out.agr2 ? path.resolve(outDir, `${base}.agr2`) : null;
      if (agr2File) {
        fs.rmSync(agr2File, { force: true }); // from an earlier run
        startCmds.push(`mirv_agr2 start "${fwd(agr2File)}"`);
        endCmds.push('mirv_agr2 stop');
      }
      if (out.video) {
        startCmds.push('mirv_streams record start');
        endCmds.push('mirv_streams record end');
      }
      endCmds.push('demo_pause');
      const endWait = 600_000 + clip.durationSeconds * 30_000;
      const started = out.video ? link.waitForEvent('recordStart', 600_000, `${label}: recording never started.`) : null;
      const ended = out.video ? link.waitForEvent('recordEnd', endWait, `${label}: recording never ended.`) : null;
      const startAt = link.at(recStart, startCmds, 600_000);
      const endAt = link.at(recEnd, endCmds, endWait);
      // when the game goes (or the job is cancelled) all of these fail at once, but only one is being
      // waited for: without this, the others would end the process before it cleans up
      for (const wait of [started, ended, startAt, endAt]) wait?.catch(() => {});
      await link.exec('demo_resume');
      const what = [cam && cam.moves.join(', '), out.agr2 && out.video && 'AGR2 + video'].filter(Boolean);
      log(`${label}: recording${what.length ? ` (${what.join('; ')})` : ''}`);

      const startedAtTick = (await startAt).tick;
      const takeFolder = started ? (await started).takeFolder : null;
      const endedAtTick = (await endAt).tick;
      if (ended) await ended;
      if (cam) await link.request('camera', { program: null });

      const entry = { index: clip.index, startedAtTick, endedAtTick };
      if (agr2File) {
        const header = await waitForAgr2(agr2File);
        entry.agr2 = path.basename(agr2File);
        entry.agr2Frames = header.frames;
        if (!header.frames) log(`${label}: the AGR2 recording has no frames`);
      }
      if (out.video) {
        const video = await waitForFile(takeFolder, VIDEO_RE);
        const audio = findFile(takeFolder, /^audio\.wav$/i);
        const videoOut = path.join(outDir, `${base}${path.extname(video)}`);
        fs.copyFileSync(video, videoOut);
        let audioOut = null;
        if (audio) {
          audioOut = path.join(outDir, `${base}.wav`);
          fs.copyFileSync(audio, audioOut);
        }
        Object.assign(entry, { video: path.basename(videoOut), audio: audioOut && path.basename(audioOut), takeFolder });
      }
      if (out.video) entry.fps = record.fps;
      if (cam) entry.camera = { moves: cam.moves, slow: cam.slow };
      entry.recordSeconds = +((Date.now() - clipStartedAt) / 1000).toFixed(1);
      results.push(entry);
      writeManifest(); // after every clip: one that fails later doesn't lose the ones done

      doneFootage += footage[n];
      const spent = (Date.now() - clipsStartedAt) / 1000;
      const left = n + 1 < plan.clips.length && doneFootage > 0 ? spent * ((totalFootage - doneFootage) / doneFootage) : 0;
      log(`${label}: done in ${formatDuration(entry.recordSeconds)} · ${formatDuration(spent)} so far${left ? ` · about ${formatDuration(left)} left` : ''}`);
    }

    const manifest = writeManifest();
    const { recordSeconds } = manifest;
    log(`recorded ${results.length} clips (${formatDuration(totalFootage)} of game time) in ${formatDuration(recordSeconds)} → ${outDir}`);
    return manifest;
  } finally {
    link.cleaningUp = true;
    if (cameras.size && link.connected) await link.request('camera', { program: null }).catch(() => {});
    if (link.connected && out.agr2) await link.exec('mirv_agr2 stop').catch(() => {}); // after an error mid-clip
    if (link.connected && lockedFrameRate(record)) await link.exec('host_framerate 0').catch(() => {});
    await link.lock(null).catch(() => {});
    if (!record.keepTakes && out.video) await removeWithRetry(takesDir, { attempts: 5 });
    if (record.quitAfterMatch) await quitGame(link, record, { log, waitForExit });
    if (cfg.cleanup?.deleteStagedDemo) {
      // CS2 keeps the demo file open while it's loaded; leave the demo first.
      if (link.connected) await link.exec('disconnect').catch(() => {});
      if (!(await removeWithRetry(stagedFile, { attempts: 15 }))) {
        log(`cleanup: CS2 is still holding ${stagedFile}; it will be deleted on the next run`);
      }
    }
    link.cleaningUp = false;
    if (ownLink) await link.close();
  }
}
