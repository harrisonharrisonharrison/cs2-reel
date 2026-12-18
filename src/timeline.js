// A match's timeline: the song chosen for its reel in the web interface's beat timeline, and the
// moments pinned onto beats. Saved as data/matches/<id>/timeline.json:
//
//   { "song": "drift.mp3", "pins": [{ "clip": 4, "tick": 81290, "beat": 52.48 }] }
//
// clip: the clip's number in clips.json; tick: the demo tick of the moment (a kill, usually);
// beat: the song time (seconds) it lands on. Ticks rather than seconds, so a pin survives
// recording the match again. reel and render use the song and pins unless --music names another
// song (then the pins don't apply: they were placed on this one's beats).
import fs from 'node:fs';
import path from 'node:path';

export const TIMELINE_FILE = 'timeline.json';

export function timelinePath(clipsPath) {
  const dir = path.dirname(clipsPath);
  // a clips.json you parsed yourself (x.clips.json) gets x.timeline.json next to it
  const base = path.basename(clipsPath);
  return base === 'clips.json' ? path.join(dir, TIMELINE_FILE) : path.join(dir, base.replace(/(\.clips)?\.json$/, '.timeline.json'));
}

export function readTimeline(clipsPath) {
  try {
    const t = JSON.parse(fs.readFileSync(timelinePath(clipsPath), 'utf8'));
    return { song: typeof t.song === 'string' && t.song ? t.song : null, pins: cleanPins(t.pins) };
  } catch {
    return { song: null, pins: [] };
  }
}

/** Pins with the right shape, one per clip (the last one wins), in clip order. */
export function cleanPins(pins) {
  const byClip = new Map();
  for (const p of Array.isArray(pins) ? pins : []) {
    const clip = Number(p?.clip);
    const tick = Number(p?.tick);
    const beat = Number(p?.beat);
    if (Number.isInteger(clip) && Number.isInteger(tick) && Number.isFinite(beat) && beat >= 0) byClip.set(clip, { clip, tick, beat: +beat.toFixed(4) });
  }
  return [...byClip.values()].sort((a, b) => a.clip - b.clip);
}

export function writeTimeline(clipsPath, { song, pins }) {
  const file = timelinePath(clipsPath);
  const data = { song: song || null, pins: cleanPins(pins), updatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return data;
}

/** Same song? Compares file names, so a path and a bare name of the same song match. */
export const sameSong = (a, b) => Boolean(a && b) && path.basename(a).toLowerCase() === path.basename(b).toLowerCase();
