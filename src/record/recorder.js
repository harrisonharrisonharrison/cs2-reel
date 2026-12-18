// Plays a match's demo in CS2 (through HLAE) and records every clip in clips.json,
// starting and stopping on the exact demo ticks.
import fs from 'node:fs';
import path from 'node:path';
import { HlaeLink } from './hlaeLink.js';
import { cs2Paths, launchGame, playdemoCommand, stageDemo, waitForCs2Exit, writeAgent } from './launcher.js';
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

export function setupCommands(record, takesDir) {
  if (record.ffmpegArgs.includes('"')) throw new Error('record.ffmpegArgs must not contain double quotes.');
  const options = `${record.ffmpegArgs} {QUOTE}{AFX_OUTPUT_FILE}{QUOTE}`;
  return [
    `mirv_streams record name "${fwd(takesDir)}"`,
    `mirv_streams settings add ffmpeg cs2reel "${options}"`,
    `mirv_streams settings edit cs2reel options "${options}"`, // in case it already existed
    'mirv_streams record screen settings cs2reel',
    'mirv_streams record screen enabled 1',
    `mirv_streams record fps ${record.fps}`,
    'mirv_streams record startMovieWav 1',
    'r_show_build_info 0', // the build/date text in the bottom-left corner
    ...record.gameCommands,
  ];
}

/**
 * @param plan the parsed clips.json
 * @param opts.outDir where clip_NN.mp4 / clip_NN.wav and recording.json go
 * @param opts.link an HlaeLink (tests pass one in; otherwise one is created)
 * @param opts.launch starts the game (tests replace it)
 * @param opts.cameras Map of clip index → camera plan (tests pass one; otherwise planned from the demo)
 */
export async function recordMatch(plan, { cfg, outDir, link, launch, stage = stageDemo, log = console.log, cameras, waitForExit = waitForCs2Exit }) {
  const record = cfg.record;
  const tickRate = plan.tickRate ?? 64;
  const startedAt = Date.now();
  const ownLink = !link;
  link ??= await new HlaeLink({ port: record.port }).listen();
  launch ??= (opts) => launchGame(record, opts);

  const takesDir = path.join(outDir, 'takes');
  fs.mkdirSync(takesDir, { recursive: true });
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

      const started = link.waitForEvent('recordStart', 600_000, `${label}: recording never started.`);
      const ended = link.waitForEvent('recordEnd', 600_000 + clip.durationSeconds * 30_000, `${label}: recording never ended.`);
      const startAt = link.at(recStart, ['mirv_streams record start'], 600_000);
      const endAt = link.at(recEnd, ['mirv_streams record end', 'demo_pause'], 600_000 + clip.durationSeconds * 30_000);
      await link.exec('demo_resume');
      log(`${label}: recording${cam ? ` (${cam.moves.join(', ')})` : ''}`);

      const startedAtTick = (await startAt).tick;
      const { takeFolder } = await started;
      const endedAtTick = (await endAt).tick;
      await ended;
      if (cam) await link.request('camera', { program: null });

      const video = await waitForFile(takeFolder, VIDEO_RE);
      const audio = findFile(takeFolder, /^audio\.wav$/i);
      const base = `clip_${String(clip.index).padStart(2, '0')}`;
      const videoOut = path.join(outDir, `${base}${path.extname(video)}`);
      fs.copyFileSync(video, videoOut);
      let audioOut = null;
      if (audio) {
        audioOut = path.join(outDir, `${base}.wav`);
        fs.copyFileSync(audio, audioOut);
      }
      const entry = { index: clip.index, video: path.basename(videoOut), audio: audioOut && path.basename(audioOut), startedAtTick, endedAtTick, takeFolder };
      if (cam) entry.camera = { moves: cam.moves, slow: cam.slow };
      entry.recordSeconds = +((Date.now() - clipStartedAt) / 1000).toFixed(1);
      results.push(entry);

      doneFootage += footage[n];
      const spent = (Date.now() - clipsStartedAt) / 1000;
      const left = n + 1 < plan.clips.length && doneFootage > 0 ? spent * ((totalFootage - doneFootage) / doneFootage) : 0;
      log(`${label}: done in ${formatDuration(entry.recordSeconds)} · ${formatDuration(spent)} so far${left ? ` · about ${formatDuration(left)} left` : ''}`);
    }

    const recordSeconds = +((Date.now() - startedAt) / 1000).toFixed(1);
    const manifest = {
      matchId: plan.matchId ?? null,
      recordedAt: new Date().toISOString(),
      fps: record.fps,
      recordSeconds, // wall time for the whole run: launch, loading, seeking and every clip
      footageSeconds: +totalFootage.toFixed(2),
      clips: results,
    };
    fs.writeFileSync(path.join(outDir, 'recording.json'), JSON.stringify(manifest, null, 2));
    log(`recorded ${results.length} clips (${formatDuration(totalFootage)} of game time) in ${formatDuration(recordSeconds)} → ${outDir}`);
    return manifest;
  } finally {
    if (cameras.size && link.connected) await link.request('camera', { program: null }).catch(() => {});
    await link.lock(null).catch(() => {});
    if (!record.keepTakes) await removeWithRetry(takesDir, { attempts: 5 });
    if (record.quitAfterMatch) await quitGame(link, record, { log, waitForExit });
    if (cfg.cleanup?.deleteStagedDemo) {
      // CS2 keeps the demo file open while it's loaded; leave the demo first.
      if (link.connected) await link.exec('disconnect').catch(() => {});
      if (!(await removeWithRetry(stagedFile, { attempts: 15 }))) {
        log(`cleanup: CS2 is still holding ${stagedFile}; it will be deleted on the next run`);
      }
    }
    if (ownLink) await link.close();
  }
}
