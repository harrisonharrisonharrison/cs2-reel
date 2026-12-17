// Joins the recorded clips into one video: a title card, then each clip with a short
// label (round, multi-kill, headshot…) and quick fades, all at one size and frame rate.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const FONT_CANDIDATES = [
  'C:/Windows/Fonts/arialbd.ttf',
  'C:/Windows/Fonts/segoeuib.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
];

function run(bin, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(`Could not run ${bin}: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${bin} failed (${code}):\n${err.slice(-2000)}`))));
  });
}

async function durationOf(ffprobe, file) {
  const out = await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
  const d = parseFloat(out);
  if (!Number.isFinite(d)) throw new Error(`Could not read the length of ${file}`);
  return d;
}

export function findFont(configured) {
  for (const f of [configured, ...FONT_CANDIDATES].filter(Boolean)) if (fs.existsSync(f)) return f;
  return null;
}

/**
 * Scales a clip to the reel size. By default it keeps its shape (black bars where needed);
 * with reel.stretch it fills the frame, so 4:3 gameplay comes out "true stretched" at 16:9.
 */
export function fitFilter({ width: W, height: H, fps, stretch = false }) {
  const scale = stretch
    ? `scale=${W}:${H}:flags=lanczos`
    : `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`;
  return `${scale},setsar=1,fps=${fps}`;
}

// ffmpeg reads a fade of length 0 as "the default length", so no fade means no filter.
function fades(filter, seconds, total) {
  if (!(seconds > 0)) return [];
  return [`${filter}=in:st=0:d=${seconds}`, `${filter}=out:st=${Math.max(0, total - seconds)}:d=${seconds}`];
}

export function clipLabel(clip) {
  const kills = clip.kills.length === 1 ? '' : ` · ${clip.kills.length} kills`;
  const tags = clip.tags.length ? ` · ${clip.tags.join(' · ')}` : '';
  return `Round ${clip.round}${kills}${tags}`;
}

export function titleLines(plan) {
  const s = plan.summary;
  return [
    plan.player.name,
    `${plan.map}  ·  ${s.kills} kills  ·  ${s.headshots} HS`,
    plan.matchTime ? new Date(plan.matchTime).toDateString() : '',
  ].filter(Boolean);
}

// Text goes in through files, and ffmpeg runs inside the work folder, so no path or
// label ever needs filter-graph escaping (Windows drive colons included).
function drawText(file, { size, y, box = true }) {
  return [
    `drawtext=fontfile=font.ttf:textfile=${file}:fontsize=${size}:fontcolor=white`,
    `x=(w-text_w)/2:y=${y}`,
    box ? 'box=1:boxcolor=black@0.55:boxborderw=18' : 'shadowx=2:shadowy=2',
  ].join(':');
}

/**
 * Builds one video from a title card (optional) and segments.
 * @param title lines for the title card, or null for none
 * @param segments [{video, audio|null, label|null}] with absolute paths
 */
export async function buildVideo({ title, segments, workDir, out, reel, log = console.log }) {
  const { width: W, height: H, fps } = reel;
  if (!segments.length) throw new Error('Nothing to put in the video: no recorded clips.');
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  try {
    return await build();
  } finally {
    if (!reel.keepWork) fs.rmSync(workDir, { recursive: true, force: true });
  }

  async function build() {
    const font = findFont(reel.fontFile);
    const text = Boolean(font) && (reel.labels || reel.titleCard);
    if (font) fs.copyFileSync(font, path.join(workDir, 'font.ttf'));
    else log('no font found (set reel.fontFile): the video will have no text');

    const encode = ['-c:v', 'libx264', '-preset', reel.preset, '-crf', String(reel.crf), '-pix_fmt', 'yuv420p', '-r', String(fps),
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
    const fit = fitFilter(reel);
    const parts = [];

    if (reel.titleCard && text && title?.length) {
      const filters = title.map((line, i) => {
        fs.writeFileSync(path.join(workDir, `title_${i}.txt`), line);
        const size = i === 0 ? Math.round(H / 11) : Math.round(H / 24);
        const y = i === 0 ? `(h/2)-${Math.round(H / 8)}` : `(h/2)+${Math.round(H / 20) + (i - 1) * Math.round(H / 16)}`;
        return drawText(`title_${i}.txt`, { size, y, box: false });
      });
      const d = reel.titleSeconds;
      await run(reel.ffmpegPath, ['-y',
        '-f', 'lavfi', '-i', `color=c=0x101418:s=${W}x${H}:r=${fps}:d=${d}`,
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-vf', [...filters, ...fades('fade', reel.fadeSeconds, d)].join(',') || 'null',
        '-t', String(d), ...encode, 'seg_000.mp4'], { cwd: workDir });
      parts.push('seg_000.mp4');
    }

    for (const [i, segment] of segments.entries()) {
      const n = i + 1;
      const d = await durationOf(reel.ffprobePath, segment.video);
      const f = Math.min(reel.fadeSeconds, d / 4);
      log(`video: part ${n}/${segments.length} (${d.toFixed(1)}s)`);

      const vf = [fit];
      if (reel.labels && text && segment.label) {
        const name = `label_${n}.txt`;
        fs.writeFileSync(path.join(workDir, name), segment.label);
        vf.push(`${drawText(name, { size: Math.round(H / 30), y: `h-${Math.round(H / 7)}` })}:enable='lt(t,${reel.labelSeconds})'`);
      }
      vf.push(...fades('fade', f, d));
      const af = ['aresample=48000', ...fades('afade', f, d)].join(',');

      const seg = `seg_${String(n).padStart(3, '0')}.mp4`;
      await run(reel.ffmpegPath, ['-y', '-i', segment.video,
        ...(segment.audio ? ['-i', segment.audio] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
        '-map', '0:v:0', '-map', '1:a:0', '-vf', vf.join(','), '-af', af, '-t', d.toFixed(3), ...encode, seg], { cwd: workDir });
      parts.push(seg);
    }

    fs.writeFileSync(path.join(workDir, 'list.txt'), parts.map((p) => `file '${p}'`).join('\n'));
    const outAbs = path.resolve(out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    await run(reel.ffmpegPath, ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart', outAbs], { cwd: workDir });
    const total = await durationOf(reel.ffprobePath, outAbs);
    log(`video: ${outAbs} (${total.toFixed(1)}s)`);
    return { file: outAbs, seconds: total };
  }
}

/** The recorded clips of one match (only the highlights with onlyHighlights). */
export function reelSegments(plan, recording, recordingDir, { onlyHighlights = false } = {}) {
  return recording.clips
    .map((rec) => ({ rec, clip: plan.clips.find((c) => c.index === rec.index) }))
    .filter(({ clip }) => !onlyHighlights || clip?.highlight)
    .map(({ rec, clip }) => ({
      video: path.resolve(recordingDir, rec.video),
      audio: rec.audio ? path.resolve(recordingDir, rec.audio) : null,
      label: clip ? clipLabel(clip) : null,
    }));
}

/**
 * @param plan clips.json
 * @param recording recording.json (paths relative to recordingDir)
 */
export async function buildReel(plan, recording, { recordingDir, out, reel, log = console.log, onlyHighlights = false }) {
  const segments = reelSegments(plan, recording, recordingDir, { onlyHighlights });
  if (!segments.length) {
    throw new Error(onlyHighlights ? 'None of the recorded clips is a highlight.' : 'Nothing to put in the reel: no clips were recorded.');
  }
  return buildVideo({ title: titleLines(plan), segments, workDir: path.join(recordingDir, 'reel-work'), out, reel, log });
}
