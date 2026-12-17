import fs from 'node:fs';
import path from 'node:path';
import { decodeShareCode } from './sharecode.js';
import { downloadDemo } from './download.js';
import { analyseDemo } from './parse.js';

/**
 * Share code → demo URL (via the GC) → downloaded .dem → clips.json.
 * Every step is skipped when its output already exists, so a failed run can be retried.
 */
export async function processShareCode(shareCode, { cfg, state, gc, log = console.log }) {
  const parts = decodeShareCode(shareCode);
  const { matchId } = parts;
  const dir = path.join(cfg.dataDir, 'matches', matchId);
  fs.mkdirSync(dir, { recursive: true });
  state.updateMatch(matchId, { shareCode, status: 'started', error: null });

  try {
    const demoPath = path.join(dir, 'match.dem');
    let info = state.match(matchId);

    if (!fs.existsSync(demoPath)) {
      if (!info.demoUrl) {
        log(`[${matchId}] asking the Game Coordinator for the demo URL…`);
        const { demoUrl, matchTime } = await gc.getMatchInfo(parts);
        if (!demoUrl) throw new Error('The Game Coordinator returned no demo URL (the demo may have expired).');
        state.updateMatch(matchId, { demoUrl, matchTime });
        info = state.match(matchId);
      }
      log(`[${matchId}] downloading ${info.demoUrl}`);
      await downloadDemo(info.demoUrl, demoPath);
      state.updateMatch(matchId, { status: 'downloaded' });
    }

    log(`[${matchId}] parsing kills…`);
    const result = analyseDemo(demoPath, cfg.steamId, cfg.clip, cfg.highlights);
    const out = { matchId, shareCode, matchTime: info.matchTime ?? null, ...result };
    const clipsPath = path.join(dir, 'clips.json');
    keepCameraChoices(clipsPath, out.clips);
    fs.writeFileSync(clipsPath, JSON.stringify(out, null, 2));

    state.updateMatch(matchId, { status: 'parsed', map: result.map, summary: result.summary, clipsPath });
    log(`[${matchId}] ${result.map}: ${result.summary.kills} kills → ${result.summary.clips} clips (${result.summary.reelSeconds}s)`);
    return out;
  } catch (err) {
    state.updateMatch(matchId, { status: 'failed', error: err.message });
    throw err;
  }
}

/**
 * Camera moves chosen by hand in an existing clips.json ("camera" on a clip) survive parsing the
 * match again: they go to the new clip holding the same kills.
 */
export function keepCameraChoices(clipsPath, clips) {
  let old;
  try {
    old = JSON.parse(fs.readFileSync(clipsPath, 'utf8'));
  } catch {
    return 0;
  }
  let kept = 0;
  for (const prev of old.clips ?? []) {
    if (prev.camera === undefined) continue;
    const ticks = new Set((prev.kills ?? []).map((k) => k.tick));
    const now = clips.find((c) => c.camera === undefined && c.kills.some((k) => ticks.has(k.tick)));
    if (now) {
      now.camera = prev.camera;
      kept++;
    }
  }
  return kept;
}
