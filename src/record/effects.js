// Motion blur and slow motion, done in ffmpeg on clips recorded at a high frame rate.
//
// Clips are recorded at record.fps (240 by default), several frames for every frame of the
// reel (reel.fps, 60). At normal speed those frames are blended into one: motion blur, like a
// camera shutter. Around kills where speed is the point (a flick, a one tap) the clip slows
// down, using the extra frames instead, so the slow motion is made of real recorded frames.
import { DEFAULT_RULES, DEFAULT_WEIGHTS, killPoints } from '../highlights.js';
import { TICK_RATE } from '../parse.js';

/**
 * Where a clip slows down, in seconds from the start of its recording: a window around each
 * kill tagged with one of effects.slowMotionTags. Overlapping windows merge.
 */
export function slowRanges(clip, { startedAtTick, duration, tickRate = TICK_RATE, effects, highlights = {}, camera = null }) {
  if (!clip) return [];
  const start = startedAtTick ?? clip.startTick;
  const ranges = [];
  // the bullet cam always plays slowed down, whatever effects.slowMotion says
  for (const r of camera?.slow ?? []) {
    const from = Math.max(0, (r.startTick - start) / tickRate);
    const to = Math.min(duration ?? Infinity, (r.endTick - start) / tickRate);
    if (to > from) ranges.push({ start: from, end: to });
  }
  if (effects?.slowMotion) ranges.push(...killRanges(clip, { start, duration, tickRate, effects, highlights }));
  ranges.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

function killRanges(clip, { start, duration, tickRate, effects, highlights }) {
  const { weights = {}, ...rules } = highlights;
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  const r = { ...DEFAULT_RULES, ...rules };
  const wanted = new Set(effects.slowMotionTags);
  const ranges = [];
  for (const k of clip.kills ?? []) {
    const tags = killPoints(k, k.context ?? {}, w, r).map(([, , tag]) => tag);
    if (!tags.some((t) => wanted.has(t))) continue;
    const at = (k.tick - start) / tickRate;
    const from = Math.max(0, at - effects.slowMotionBefore);
    const to = Math.min(duration ?? Infinity, at + effects.slowMotionAfter);
    if (to > from) ranges.push({ start: from, end: to });
  }
  return ranges;
}

/** The clip cut into normal and slow pieces, covering 0..duration. */
export function pieces(duration, ranges) {
  const out = [];
  let t = 0;
  for (const r of ranges) {
    if (r.start > t) out.push({ start: t, end: r.start, slow: false });
    out.push({ start: r.start, end: r.end, slow: true });
    t = r.end;
  }
  if (t < duration) out.push({ start: t, end: duration, slow: false });
  return out.filter((p) => p.end - p.start > 1e-3);
}

/** How many recorded frames go into one reel frame. */
export function blendFrames(captureFps, outputFps) {
  return Math.max(1, Math.round((captureFps || outputFps) / outputFps));
}

const n3 = (x) => Number(x.toFixed(3));

/**
 * Filters that take a clip's video [0:v] and audio [1:a] to [vfx] and [afx] with slow motion and
 * motion blur applied, and the length of the result.
 */
export function effectsGraph({ duration, ranges = [], captureFps, outputFps, speed = 0.25, motionBlur = true }) {
  const frames = blendFrames(captureFps, outputFps);
  const blur = (n) => (motionBlur && n > 1 ? `tmix=frames=${n},` : '');
  const parts = pieces(duration, ranges);
  const outDuration = parts.reduce((s, p) => s + (p.end - p.start) / (p.slow ? speed : 1), 0);

  // In slow motion each reel frame spans fewer recorded frames, so less of them get blended.
  const video = (p) => {
    const slow = p.slow ? `,setpts=PTS/${speed}` : '';
    const n = p.slow ? Math.max(1, Math.round(frames * speed)) : frames;
    return `trim=start=${n3(p.start)}:end=${n3(p.end)},setpts=PTS-STARTPTS${slow},${blur(n)}fps=${outputFps}`;
  };
  // Slowed sound drops in pitch with it, like slow motion in film.
  const audio = (p) => {
    const slow = p.slow ? `,asetrate=${48000 * speed},aresample=48000` : '';
    return `atrim=start=${n3(p.start)}:end=${n3(p.end)},asetpts=PTS-STARTPTS${slow}`;
  };

  if (parts.length <= 1) {
    const only = parts[0] ?? { start: 0, end: duration, slow: false };
    return {
      graph: [`[0:v]${video(only)}[vfx]`, `[1:a]aresample=48000,${audio(only)}[afx]`],
      outDuration,
    };
  }
  const k = parts.length;
  const vIn = parts.map((_, i) => `[vp${i}]`).join('');
  const aIn = parts.map((_, i) => `[ap${i}]`).join('');
  return {
    graph: [
      `[0:v]split=${k}${vIn}`,
      ...parts.map((p, i) => `[vp${i}]${video(p)}[vo${i}]`),
      `${parts.map((_, i) => `[vo${i}]`).join('')}concat=n=${k}:v=1:a=0[vfx]`,
      `[1:a]aresample=48000,asplit=${k}${aIn}`,
      ...parts.map((p, i) => `[ap${i}]${audio(p)}[ao${i}]`),
      `${parts.map((_, i) => `[ao${i}]`).join('')}concat=n=${k}:v=0:a=1[afx]`,
    ],
    outDuration,
  };
}
