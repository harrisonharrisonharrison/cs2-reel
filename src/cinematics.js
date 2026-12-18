// Cinematics: shots you recorded yourself, put before or after a clip.
//
// They go in a "cinematics" folder next to the match's recording, named after the clip they
// belong to (its number in clips.json, as "highlights" shows it):
//
//   clip07-before.mp4     plays right before clip 7
//   clip07-after.mp4      plays right after it
//   clip07-before-2.mp4   a second one, after clip07-before.mp4 (-1, -2, -3… set the order)
//
// With music, the sync can shorten a cinematic to put cuts and kills on the beat: it cuts time out
// of the middle, with a short crossfade over the cut, so its start and end always play out.
import fs from 'node:fs';
import path from 'node:path';

export const CINEMATIC_RE = /^clip[-_ ]?0*(\d+)[-_ ](before|after)(?:[-_ ](\d+))?\.(mp4|mov|mkv|avi|webm)$/i;
const VIDEO_EXT = /\.(mp4|mov|mkv|avi|webm)$/i;

/**
 * The cinematics in a folder, by clip number.
 * @returns {byClip: Map<number, {before: string[], after: string[]}>, ignored: string[]} (ignored:
 *          videos whose names don't follow the scheme)
 */
export function findCinematics(dir) {
  const byClip = new Map();
  const ignored = [];
  if (!dir || !fs.existsSync(dir)) return { byClip, ignored };
  const found = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const m = name.match(CINEMATIC_RE);
    if (!m) {
      if (VIDEO_EXT.test(name)) ignored.push(name);
      continue;
    }
    found.push({ clip: Number(m[1]), side: m[2].toLowerCase(), order: m[3] ? Number(m[3]) : 1, file: path.resolve(dir, name) });
  }
  found.sort((a, b) => a.clip - b.clip || a.order - b.order);
  for (const f of found) {
    if (!byClip.has(f.clip)) byClip.set(f.clip, { before: [], after: [] });
    byClip.get(f.clip)[f.side].push(f.file);
  }
  return { byClip, ignored };
}

/** A cinematic as a segment of the video: no kills, and only its middle may be cut. */
export function cinematicSegment(file, { clip, side }, reel = {}) {
  return {
    video: file,
    audio: null, // its own sound, if it has any (looked up when the video is made)
    label: null,
    captureFps: null,
    slow: [],
    cinematic: {
      name: path.basename(file),
      clip,
      side,
      keepStart: reel.cinematicKeepStartSeconds ?? 1,
      keepEnd: reel.cinematicKeepEndSeconds ?? 1,
      crossfade: reel.cinematicCrossfadeSeconds ?? 0.25,
      maxCut: reel.cinematicMaxCutSeconds ?? null, // null: all of the middle may go
    },
  };
}

/**
 * Puts each clip's cinematics around it. `segments` carry the clip number they show (`index`) and,
 * for a frag movie, `cinematics` (that match's findCinematics result); `found` is used otherwise.
 * Within a clip's group (its cinematics and the clip) the cuts are straight, with no fade.
 * @returns {segments, used: number, unused: string[]} (unused: cinematics of clips not in the video)
 */
export function withCinematics(segments, found, reel = {}, { matchOf = () => '' } = {}) {
  const out = [];
  const usedFiles = new Set();
  for (const seg of segments) {
    const lookup = seg.cinematics ?? found;
    const own = seg.index != null ? lookup?.byClip.get(seg.index) : null;
    if (!own) {
      out.push(seg);
      continue;
    }
    const group = [
      ...own.before.map((f) => cinematicSegment(f, { clip: seg.index, side: 'before' }, reel)),
      seg,
      ...own.after.map((f) => cinematicSegment(f, { clip: seg.index, side: 'after' }, reel)),
    ];
    for (const f of [...own.before, ...own.after]) usedFiles.add(f);
    group.forEach((g, i) => {
      out.push({ ...g, seamlessIn: i > 0 || g.seamlessIn, seamlessOut: i < group.length - 1 || g.seamlessOut });
    });
  }
  const unused = [];
  const lookups = new Set([found, ...segments.map((s) => s.cinematics)].filter(Boolean));
  for (const l of lookups) {
    for (const [clip, own] of l.byClip) {
      for (const f of [...own.before, ...own.after]) if (!usedFiles.has(f)) unused.push(`${matchOf(l)}${path.basename(f)} (clip ${clip})`);
    }
  }
  return { segments: out, used: usedFiles.size, unused };
}
