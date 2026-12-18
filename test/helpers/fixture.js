// A data folder with a few made-up matches for the web interface's tests (and for trying the
// interface without CS2): clips.json files, short generated recordings (ffmpeg test patterns with a
// tone), a reel, a failed fetch in state.json, and a song with a beats file.
//
//   node test/helpers/fixture.js <folder>      then: CS2_REEL_CONFIG=<folder>/config.json node src/cli.js ui
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TICK = 64;
const NAMES = ['Shroud', 'karrigan', 'apEX', 'NiKo', 'm0NESY', 'ropz', 'device'];

function kill(tick, o = {}) {
  return { tick, victim: NAMES[tick % NAMES.length], victimSteamId: `7656119800000${tick % 1000}`, weapon: 'ak47', headshot: tick % 3 === 0, wallbang: false, noscope: false, throughSmoke: false, whileBlind: false, teamKill: false, ...o };
}

/** A clip whose kills sit `killAt` seconds into a `duration`-second window. */
function clip(index, round, startTick, duration, killAt, o = {}) {
  const kills = killAt.map((s, i) => kill(startTick + Math.round(s * TICK), o.kills?.[i]));
  return {
    index, round, startTick, endTick: startTick + Math.round(duration * TICK), durationSeconds: duration,
    roundKills: o.roundKills ?? kills.length, tags: o.tags ?? (kills.length > 1 ? [`${kills.length}K`] : []), kills,
    ...(o.skip ? { skip: true } : {}),
  };
}

const MATCHES = [
  {
    id: '3230642215713767580', map: 'de_mirage', daysAgo: 0.2, record: 'all', reel: true,
    clips: [
      clip(1, 2, 12000, 7, [4.2]),
      clip(2, 5, 30000, 9, [4.0, 5.1, 6.0], { roundKills: 3, tags: ['3K', 'HS'] }),
      clip(3, 9, 52000, 6.5, [4.1], { kills: [{ weapon: 'awp', noscope: true }], tags: ['NOSCOPE'] }),
      clip(4, 14, 81000, 8, [4.0, 5.5], { roundKills: 2 }),
      clip(5, 18, 99000, 7, [4.3], { kills: [{ weapon: 'deagle', headshot: true }] }),
      clip(6, 21, 120000, 10, [4.0, 4.8, 5.9, 6.5], { roundKills: 4, tags: ['4K'] }),
    ],
  },
  {
    id: '3230599120476782211', map: 'de_inferno', daysAgo: 1.3, record: 'some', demo: true,
    clips: [
      clip(1, 3, 15000, 7, [4.0]),
      clip(2, 7, 40000, 8, [4.0, 5.2], { roundKills: 2 }),
      clip(3, 11, 61000, 6, [4.2], { skip: true }),
      clip(4, 16, 90000, 9, [4.0, 5.0, 6.1], { roundKills: 3 }),
    ],
  },
  {
    id: '3230511887652933120', map: 'de_ancient', daysAgo: 3, demo: true,
    clips: [clip(1, 4, 18000, 7, [4.1]), clip(2, 12, 66000, 8, [4.0, 5.3], { roundKills: 2 })],
  },
  { id: '3230488813002113024', failed: 'The Game Coordinator returned no demo URL (the demo may have expired).', daysAgo: 6 },
];

function video(file, seconds, hue, { width = 320, height = 180, fps = 30 } = {}) {
  execFileSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${fps}:d=${seconds},hue=h=${hue}`,
    '-f', 'lavfi', '-i', `sine=f=${220 + hue}:d=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file]);
}

function audio(file, seconds) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=f=330:d=${seconds}`, '-ar', '48000', '-ac', '2', file]);
}

/** Beats for a song at `bpm`, in the format tools/beats.py writes, stamped for `song`. */
export function fakeBeats(song, { bpm = 120, duration, first = 0.3, drops = [] } = {}) {
  const step = 60 / bpm;
  const beats = [];
  for (let t = first; t < duration - 0.1; t += step) beats.push(+t.toFixed(3));
  const downbeats = beats.filter((_, i) => i % 4 === 1);
  const st = fs.statSync(song);
  return {
    version: 2, duration, tempo: bpm, steady: true, beats, strength: beats.map((_, i) => (i % 4 === 1 ? 1 : 0.5)),
    downbeats, accents: downbeats.filter((_, i) => i % 2 === 0), drops, dropStrength: drops.map(() => 0.9), lifts: [],
    source: { size: st.size, mtimeMs: Math.round(st.mtimeMs) },
  };
}

/** A 120 BPM song (test/helpers/gensong.py when numpy is around, else a click track) and its beats. */
export function makeSong(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const song = path.join(dir, 'test-120bpm.wav');
  const gen = fileURLToPath(new URL('./gensong.py', import.meta.url));
  try {
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', [gen, song], { stdio: 'ignore' });
  } catch {
    // no numpy: clicks on the beat, louder from 16 s
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
      "aevalsrc='(0.3+0.5*gte(t,16))*sin(2*PI*60*t)*exp(-30*mod(t-0.3,0.5))':s=44100:d=32", song]);
  }
  fs.writeFileSync(song.replace(/\.wav$/, '.beats.json'), JSON.stringify(fakeBeats(song, { duration: 32, drops: [16.3] })));
  return song;
}

/**
 * Writes the fixture into `dir` (data/, music/, config.json) and returns {config, dataDir, matches}.
 * @param opts.videos false skips generating the recordings (fast tests)
 */
export function makeFixture(dir, { videos = true, song = true } = {}) {
  const dataDir = path.join(dir, 'data');
  const musicDir = path.join(dir, 'music');
  fs.mkdirSync(path.join(dataDir, 'matches'), { recursive: true });
  const state = { lastShareCode: null, matches: {} };
  const now = Date.now();

  for (const [n, m] of MATCHES.entries()) {
    const mdir = path.join(dataDir, 'matches', m.id);
    fs.mkdirSync(mdir, { recursive: true });
    const matchTime = new Date(now - m.daysAgo * 86400000).toISOString();
    if (m.failed) {
      state.matches[m.id] = { shareCode: 'CSGO-AAAAA-BBBBB-CCCCC-DDDDD-EEEEE', status: 'failed', error: m.failed, updatedAt: matchTime };
      continue;
    }
    const kills = m.clips.reduce((s, c) => s + c.kills.length, 0);
    const plan = {
      matchId: m.id, shareCode: null, matchTime, demo: 'match.dem', map: m.map, tickRate: TICK,
      player: { steamId: '76561198000000001', name: 'you' },
      summary: { rounds: 24, kills, headshots: Math.floor(kills / 2), clips: m.clips.length, reelSeconds: m.clips.reduce((s, c) => s + c.durationSeconds, 0) },
      clips: m.clips,
    };
    fs.writeFileSync(path.join(mdir, 'clips.json'), JSON.stringify(plan, null, 2));
    if (m.demo) fs.writeFileSync(path.join(mdir, 'match.dem'), Buffer.alloc(256 * 1024));
    state.matches[m.id] = { status: 'parsed', map: m.map, matchTime, updatedAt: matchTime };

    if (m.record) {
      const rdir = path.join(mdir, 'recording');
      fs.mkdirSync(rdir, { recursive: true });
      const recorded = m.clips.filter((c, i) => !c.skip && (m.record === 'all' || i % 2 === 0));
      const clips = recorded.map((c) => {
        const name = `clip_${String(c.index).padStart(2, '0')}`;
        if (videos) {
          video(path.join(rdir, `${name}.mp4`), c.durationSeconds, (n * 90 + c.index * 37) % 360);
          audio(path.join(rdir, `${name}.wav`), c.durationSeconds);
        } else {
          fs.writeFileSync(path.join(rdir, `${name}.mp4`), Buffer.alloc(1024));
        }
        return { index: c.index, video: `${name}.mp4`, audio: videos ? `${name}.wav` : null, startedAtTick: c.startTick, endedAtTick: c.endTick };
      });
      fs.writeFileSync(path.join(rdir, 'recording.json'), JSON.stringify({ matchId: m.id, recordedAt: matchTime, fps: 30, clips }, null, 2));
    }
    if (m.reel) {
      if (videos) video(path.join(mdir, 'reel.mp4'), 6, 200, { width: 640, height: 360 });
      else fs.writeFileSync(path.join(mdir, 'reel.mp4'), Buffer.alloc(2048));
    }
  }
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(state, null, 2));
  if (song) makeSong(musicDir);

  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    steamId: '76561198000000001',
    steamApiKey: 'SECRET-API-KEY-0123456789',
    authCode: 'AAAA-BBBBB-SECRET',
    bot: { accountName: 'botaccount', password: 'hunter2-secret-password' },
    dataDir,
    music: { folder: musicDir },
    reel: { width: 640, height: 360, fps: 30, preset: 'ultrafast', look: false },
    record: { fps: 30 },
  }, null, 2));
  return { config, dataDir, musicDir, matches: MATCHES };
}

// (node --test also loads this file, without a folder: then it does nothing)
if (process.argv[2] && path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const dir = path.resolve(process.argv[2]);
  const { config } = makeFixture(dir);
  console.log(`fixture in ${dir}\nrun: CS2_REEL_CONFIG=${config} node src/cli.js ui`);
}
