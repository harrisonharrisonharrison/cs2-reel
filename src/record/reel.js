// Joins the recorded clips into one video: a title card, then each clip with a short
// label (round, multi-kill, headshot…) and quick fades, all at one size and frame rate.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { checkCancelled, isCancelled, onCancel } from '../cancel.js';
import { blendFrames, effectsGraph, slowRanges } from './effects.js';
import { cubeFor, lookFilters } from './look.js';
import { flashFilters, planSync, syncInfo, trimRanges } from '../music.js';
import { findCinematics, withCinematics } from '../cinematics.js';
import { clock, killList, presetTimeline } from '../presetSync.js';

const dropsIn = (beats, offset, length) => (beats.drops ?? []).filter((t) => t - offset > 0 && t - offset < length).length;

const FONT_CANDIDATES = [
  'C:/Windows/Fonts/arialbd.ttf',
  'C:/Windows/Fonts/segoeuib.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
];

export async function run(bin, args, { cwd, stderr = false } = {}) {
  checkCancelled();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const off = onCancel(() => child.kill());
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(`Could not run ${bin}: ${e.message}`)));
    child.on('close', (code) => (off(), isCancelled() ? reject(new Error('cancelled')) : code === 0 ? resolve(stderr ? err : out) : reject(new Error(`${bin} failed (${code}):\n${err.slice(-2000)}`))));
  });
}

async function hasAudio(ffprobe, file) {
  const out = await run(ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file]);
  return out.trim().length > 0;
}

/**
 * The filter graph that shortens a cinematic by `cut` seconds out of its middle, so its first
 * keepStart and last keepEnd seconds play untouched, with a short crossfade over the cut.
 * Reads [0:v] and `audioIn`, writes [vfx] and [afx].
 */
export function cinematicGraph({ duration: D, cut: X, keepStart = 1, keepEnd = 1, crossfade = 0.25, fps, audioIn = '[1:a]' }) {
  const a = `${audioIn}aresample=48000`;
  if (!(X > 0.5 / fps)) return { graph: ['[0:v]null[vfx]', `${a}[afx]`], crossfade: 0 };
  const middle = Math.max(0, D - keepStart - keepEnd);
  const c = keepStart + middle / 2;
  // the crossfade overlaps both sides, so it needs room in the middle too
  let f = Math.max(0, Math.min(crossfade, X, middle - X));
  if (f < 1 / fps) f = 0;
  const endA = c - X / 2 + f / 2;
  const startB = c + X / 2 - f / 2;
  const n = (x) => x.toFixed(4);
  const v = [
    '[0:v]split[c1][c2]',
    `[c1]trim=end=${n(endA)},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[ca]`,
    `[c2]trim=start=${n(startB)},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[cb]`,
    f ? `[ca][cb]xfade=transition=fade:duration=${n(f)}:offset=${n(endA - f)}[vfx]` : '[ca][cb]concat=n=2:v=1:a=0[vfx]',
  ];
  const au = [
    `${a},asplit[d1][d2]`,
    `[d1]atrim=end=${n(endA)},asetpts=PTS-STARTPTS[da]`,
    `[d2]atrim=start=${n(startB)},asetpts=PTS-STARTPTS[db]`,
    f ? `[da][db]acrossfade=d=${n(f)}[afx]` : '[da][db]concat=n=2:v=0:a=1[afx]',
  ];
  return { graph: [...v, ...au], crossfade: f };
}

const lengths = new Map(); // planning a video again (the web page does, a lot) needn't probe every clip again
async function clipLength(ffprobe, file) {
  const st = fs.statSync(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (!lengths.has(key)) lengths.set(key, await durationOf(ffprobe, file));
  return lengths.get(key);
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

/** Integrated loudness (LUFS) of an audio file, or null for silence. */
async function loudnessOf(ffmpeg, file, cwd) {
  const err = await run(ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'], { cwd, stderr: true });
  const m = [...err.matchAll(/\bI:\s+(-?[\d.]+|-inf)\s+LUFS/g)].at(-1);
  const v = m ? Number(m[1]) : NaN;
  return Number.isFinite(v) && v > -60 ? v : null;
}

/**
 * The finishing filter for the mixed sound: a fixed gain to reel.loudness (LUFS, measured over the
 * whole reel, so quiet and loud moments keep their difference), then a limiter that keeps peaks
 * under reel.truePeak (dB). Nothing changes if loudness is null.
 */
export function masterFilter(measured, { loudness = -14, truePeak = -1 } = {}) {
  if (loudness == null || loudness === false) return 'anull';
  const gain = measured == null ? 0 : loudness - measured;
  // a little under the ceiling: AAC encoding overshoots sample peaks by up to ~0.5 dB
  const limit = Math.min(1, Math.max(0.0625, 10 ** ((truePeak - 0.5) / 20)));
  // level=0: no auto gain (alimiter's default would push it back up); latency=1: no delay
  return `volume=${gain.toFixed(2)}dB,alimiter=limit=${limit.toFixed(4)}:level=0:latency=1:attack=5:release=50`;
}

// ffmpeg reads a fade of length 0 as "the default length", so no fade means no filter.
function fadeInOut(filter, inSeconds, outSeconds, total) {
  return [
    inSeconds > 0 && `${filter}=in:st=0:d=${inSeconds}`,
    outSeconds > 0 && `${filter}=out:st=${Math.max(0, total - outSeconds)}:d=${outSeconds}`,
  ].filter(Boolean);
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
 * @param segments [{video, audio|null, label|null, slow?: [{start, end}], captureFps?, sync?}] with absolute
 *        paths; sync is what the music sync needs to know (music.js syncInfo)
 * @param effects cfg.effects: motion blur and slow motion (see effects.js)
 * @param title the title card's lines, or a function giving them for the segments that made it in
 * @param music null, or {song, beats, settings: cfg.music}: the song goes under the video, and now
 *        and then a kill is moved onto a beat (music.js). With {preset, swaps, fillGaps} the
 *        preset's marks decide which clips play and where their kills land (presetSync.js)
 * @param planOnly work out the preset's plan and return it, without making anything
 */
export async function buildVideo({ title, segments, workDir, out, reel, effects, music = null, log = console.log, planOnly = false }) {
  const { width: W, height: H, fps } = reel;
  if (!segments.length) throw new Error('Nothing to put in the video: no recorded clips.');
  const font = findFont(reel.fontFile);
  const text = Boolean(font) && (reel.labels || reel.titleCard);
  const withTitle = Boolean(reel.titleCard && text && title?.length !== 0 && title);
  const speed = effects?.slowMotionSpeed ?? 0.25;
  const startAt = withTitle ? reel.titleSeconds : 0;

  // every clip's length first: the music sync plans the whole video before any of it is made
  let clips = [];
  for (let i = 0; i < segments.length; i += 8) {
    const batch = await Promise.all(segments.slice(i, i + 8).map((segment) => clipLength(reel.ffprobePath, segment.video)));
    batch.forEach((src, k) => {
      const segment = segments[i + k];
      const slow = (segment.slow ?? [])
        .map((r) => ({ start: Math.min(r.start, src), end: Math.min(r.end, src) }))
        .filter((r) => r.end > r.start);
      if (segment.cinematic) clips.push({ duration: src, slow: [], kills: [], syncKills: [], keyKill: null, score: 0, cinematic: segment.cinematic });
      else clips.push({ duration: src, slow, ...(segment.sync ?? { kills: [], keyKill: null }) });
    });
  }
  let sync;
  let plan = null;
  if (music?.preset) {
    ({ segments, clips, sync, plan } = presetTimeline(segments, clips, music, { fps, speed, startAt }));
    if (planOnly) return { plan, segments };
    for (const note of plan.notes) log(`preset: ${note}`);
    for (const k of plan.marks.filter((x) => x.status !== 'hit')) log(`preset: no kill on ${clock(k.time)}: ${k.why}`);
    if (!segments.length) throw new Error(`None of the marks in the preset "${music.preset.name}" can get a kill: see the lines above.`);
  } else {
    const settings = { ...music?.settings, sync: Boolean(music && music.settings?.sync !== false) };
    sync = planSync(clips, music?.beats ?? { beats: [] }, { music: settings, fps, speed, startAt });
  }
  const titleText = typeof title === 'function' ? title(segments) : title;

  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  try {
    return await build();
  } finally {
    if (!reel.keepWork) fs.rmSync(workDir, { recursive: true, force: true });
  }

  async function build() {
    if (font) fs.copyFileSync(font, path.join(workDir, 'font.ttf'));
    else log('no font found (set reel.fontFile): the video will have no text');

    // Picture and sound are made and joined separately, the sound as PCM: joined AAC parts carry
    // encoder priming that pushes the picture ~21 ms behind the sound, enough to miss a beat.
    const videoEnc = ['-c:v', 'libx264', '-preset', reel.preset, '-crf', String(reel.crf), '-pix_fmt', 'yuv420p', '-r', String(fps), '-an'];
    const audioEnc = ['-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-vn'];
    const fit = fitFilter(reel);
    // the color grade, right after scaling: labels and flashes on top stay ungraded
    const cube = cubeFor(reel);
    if (cube) fs.writeFileSync(path.join(workDir, 'look.cube'), cube);
    const look = cube ? lookFilters(reel, 'look.cube') : [];
    const parts = [];

    // the whole video fades in from black (title card or first clip), sound included
    const startFade = Math.max(0, reel.startFadeSeconds ?? 0);
    if (withTitle) {
      const filters = titleText.map((line, i) => {
        fs.writeFileSync(path.join(workDir, `title_${i}.txt`), line);
        const size = i === 0 ? Math.round(H / 11) : Math.round(H / 24);
        const y = i === 0 ? `(h/2)-${Math.round(H / 8)}` : `(h/2)+${Math.round(H / 20) + (i - 1) * Math.round(H / 16)}`;
        return drawText(`title_${i}.txt`, { size, y, box: false });
      });
      const d = reel.titleSeconds;
      await run(reel.ffmpegPath, ['-y',
        '-f', 'lavfi', '-i', `color=c=0x101418:s=${W}x${H}:r=${fps}:d=${d}`,
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-map', '0:v', '-vf', [...filters, ...fadeInOut('fade', Math.min(Math.max(reel.fadeSeconds, startFade), d / 2), reel.fadeSeconds, d)].join(',') || 'null', '-t', String(d), ...videoEnc, 'seg_000.mp4',
        '-map', '1:a', '-t', String(d), ...audioEnc, 'seg_000.wav'], { cwd: workDir });
      parts.push('seg_000');
    }

    let warnedChoppy = false;
    for (const [i, segment] of segments.entries()) {
      const n = i + 1;
      const { trimStart, trimEnd, frames, synced } = sync.segments[i];
      if (segment.cinematic) {
        await cinematicPart(i, segment);
        continue;
      }
      const src = clips[i].duration - trimStart - trimEnd;
      const ranges = trimRanges(clips[i].slow, trimStart, src);
      const { graph } = effectsGraph({
        duration: src,
        ranges,
        captureFps: segment.captureFps,
        outputFps: fps,
        speed,
        motionBlur: Boolean(effects?.motionBlur),
      });
      if (ranges.length && blendFrames(segment.captureFps, fps) * speed < 1 && !warnedChoppy) {
        warnedChoppy = true;
        log(`slow motion at ${speed}× needs record.fps of at least ${Math.ceil(fps / speed)} to stay smooth (this clip: ${segment.captureFps ?? '?'} fps)`);
      }
      // exactly this many frames, so the clips after it start where the music sync planned
      const last = i === segments.length - 1;
      // the reel's end: the last frame holds while the picture fades to black
      const hold = last ? Math.max(0, Math.round((reel.endHoldSeconds ?? 0) * fps)) : 0;
      const d = (frames + hold) / fps;
      const { fadeIn, fadeOut } = partFades(i, segment, d);
      const notes = [ranges.length && `${ranges.length} slow-motion moment(s)`, synced && `kill on the ${{ phrase: 'phrase start', important: 'important mark' }[synced.kind] ?? synced.kind} at ${synced.kill.toFixed(2)}s`].filter(Boolean);
      log(`video: part ${n}/${segments.length} (${d.toFixed(1)}s${notes.length ? `, ${notes.join(', ')}` : ''})`);

      const vf = [fit, ...look, `tpad=stop_mode=clone:stop_duration=${(1 + hold / fps).toFixed(3)}`];
      if (reel.labels && text && segment.label) {
        const name = `label_${n}.txt`;
        fs.writeFileSync(path.join(workDir, name), segment.label);
        vf.push(`${drawText(name, { size: Math.round(H / 30), y: `h-${Math.round(H / 7)}` })}:enable='lt(t,${reel.labelSeconds})'`);
      }
      if (synced) {
        // a quick white flash on the kill: strong on a drop, short and faint on other beats
        vf.push(...flashFilters(synced.kind, synced.kill - sync.segments[i].startFrame / fps, fps, music?.settings));
      }
      for (const hit of sync.segments[i].also ?? []) {
        vf.push(...flashFilters(hit.kind, hit.kill - sync.segments[i].startFrame / fps, fps, music?.settings));
      }
      vf.push(...fadeInOut('fade', fadeIn, fadeOut, d));
      const af = ['apad', ...fadeInOut('afade', fadeIn, fadeOut, d)].join(',');
      const filter = [...graph, `[vfx]${vf.join(',')}[v]`, `[afx]${af}[a]`].join(';');

      const seg = `seg_${String(n).padStart(3, '0')}`;
      const cut = ['-ss', trimStart.toFixed(4), '-t', src.toFixed(4)];
      await run(reel.ffmpegPath, ['-y', ...cut, '-i', segment.video,
        ...(segment.audio ? [...cut, '-i', segment.audio] : ['-f', 'lavfi', '-t', src.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo']),
        '-filter_complex', filter,
        '-map', '[v]', '-frames:v', String(frames + hold), '-t', d.toFixed(4), ...videoEnc, `${seg}.mp4`,
        '-map', '[a]', '-t', d.toFixed(4), ...audioEnc, `${seg}.wav`], { cwd: workDir });
      parts.push(seg);
    }

    // The fades of part i: quick ones between clips, none inside a clip's group of cinematics,
    // a fade in from black at the very start and a longer fade out at the end.
    function partFades(i, segment, d) {
      const f = Math.min(reel.fadeSeconds, d / 4);
      const last = i === segments.length - 1;
      let fadeIn = segment.seamlessIn ? 0 : f;
      if (i === 0 && !withTitle) fadeIn = Math.min(Math.max(fadeIn, startFade), d / 2);
      const fadeOut = last ? Math.min(Math.max(f, reel.endFadeSeconds ?? 0), d / 2) : segment.seamlessOut ? 0 : f;
      return { fadeIn, fadeOut };
    }

    async function cinematicPart(i, segment) {
      const n = i + 1;
      const { trimEnd: cut, frames } = sync.segments[i];
      const c = segment.cinematic;
      const D = clips[i].duration;
      const last = i === segments.length - 1;
      const hold = last ? Math.max(0, Math.round((reel.endHoldSeconds ?? 0) * fps)) : 0;
      const d = (frames + hold) / fps;
      const sound = await hasAudio(reel.ffprobePath, segment.video);
      const { graph } = cinematicGraph({ duration: D, cut, keepStart: c.keepStart, keepEnd: c.keepEnd, crossfade: c.crossfade, fps, audioIn: sound ? '[0:a]' : '[1:a]' });
      const what = `cinematic ${c.name}, ${c.side} clip #${c.clip}`;
      log(`video: part ${n}/${segments.length} (${d.toFixed(1)}s, ${what}${cut > 0.5 / fps ? `, ${cut.toFixed(2)}s cut from its middle` : ''})`);
      const { fadeIn, fadeOut } = partFades(i, segment, d);
      const vf = [fit, ...look, `tpad=stop_mode=clone:stop_duration=${(1 + hold / fps).toFixed(3)}`, ...fadeInOut('fade', fadeIn, fadeOut, d)];
      const af = ['apad', ...fadeInOut('afade', fadeIn, fadeOut, d)].join(',');
      const filter = [...graph, `[vfx]${vf.join(',')}[v]`, `[afx]${af}[a]`].join(';');
      const seg = `seg_${String(n).padStart(3, '0')}`;
      await run(reel.ffmpegPath, ['-y', '-i', segment.video,
        ...(sound ? [] : ['-f', 'lavfi', '-t', D.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo']),
        '-filter_complex', filter,
        '-map', '[v]', '-frames:v', String(frames + hold), '-t', d.toFixed(4), ...videoEnc, `${seg}.mp4`,
        '-map', '[a]', '-t', d.toFixed(4), ...audioEnc, `${seg}.wav`], { cwd: workDir });
      parts.push(seg);
    }

    fs.writeFileSync(path.join(workDir, 'video.txt'), parts.map((p) => `file '${p}.mp4'`).join('\n'));
    fs.writeFileSync(path.join(workDir, 'audio.txt'), parts.map((p) => `file '${p}.wav'`).join('\n'));
    const outAbs = path.resolve(out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    await run(reel.ffmpegPath, ['-y', '-f', 'concat', '-safe', '0', '-i', 'video.txt', '-c', 'copy', 'joined.mp4'], { cwd: workDir });
    await run(reel.ffmpegPath, ['-y', '-f', 'concat', '-safe', '0', '-i', 'audio.txt', '-c', 'copy', 'joined.wav'], { cwd: workDir });
    const length = await durationOf(reel.ffprobePath, path.join(workDir, 'joined.mp4'));
    // the sound is mixed as 32-bit float (it can't clip there), measured, then mastered once
    const mixed = ['-map', '[a]', '-c:a', 'pcm_f32le', '-ar', '48000', '-ac', '2', '-t', length.toFixed(4), 'mix.wav'];
    let musicInfo = null;
    if (!music) {
      await run(reel.ffmpegPath, ['-y', '-i', 'joined.wav', '-filter_complex', '[0:a]anull[a]', ...mixed], { cwd: workDir });
    } else {
      const m = music.settings ?? {};
      const fadeOut = Math.min(Math.max(m.fadeOutSeconds ?? 2.5, reel.endFadeSeconds ?? 0), length / 2);
      const songAudio = [`[1:a]aresample=48000,volume=${m.volume ?? 0.9}`, fadeOut > 0 && `afade=t=out:st=${(length - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`].filter(Boolean).join(',');
      await run(reel.ffmpegPath, ['-y', '-i', 'joined.wav', '-ss', String(sync.offset), '-i', music.song,
        '-filter_complex', `[0:a]volume=${m.gameVolume ?? 0.45}[g];${songAudio}[m];[g][m]amix=inputs=2:duration=first:normalize=0[a]`, ...mixed], { cwd: workDir });
    }
    const measured = reel.loudness == null || reel.loudness === false ? null : await loudnessOf(reel.ffmpegPath, 'mix.wav', workDir);
    await run(reel.ffmpegPath, ['-y', '-i', 'joined.mp4', '-i', 'mix.wav', '-map', '0:v', '-map', '1:a',
      '-af', [startFade > 0 && `afade=t=in:st=0:d=${Math.min(startFade, length / 2).toFixed(3)}`, masterFilter(measured, reel)].filter(Boolean).join(','),
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-t', length.toFixed(4), '-movflags', '+faststart', outAbs], { cwd: workDir });
    if (measured != null) log(`sound: ${measured.toFixed(1)} LUFS mixed → ${reel.loudness} LUFS, peaks held under ${reel.truePeak ?? -1} dB`);
    if (music) {
      const kills = sync.segments.filter((s) => s.synced).map((s) => s.synced);
      musicInfo = { song: music.song, tempo: music.beats.tempo, offset: sync.offset, synced: kills.length, drops: sync.drops, kills, cuts: sync.cuts, cutsOnBeat: sync.cutsOnBeat };
      const withKill = segments.filter((s) => s.sync?.keyKill != null).length;
      const inReel = dropsIn(music.beats, sync.offset, length);
      if (plan) {
        const marked = plan.marks.length;
        const imp = plan.marks.filter((k) => k.important).length;
        log(`music: ${path.basename(music.song)} (${Math.round(music.beats.tempo)} BPM, from ${sync.offset.toFixed(1)}s), preset "${music.preset.name}": ` +
          `${sync.synced} of ${marked} marks have their kill${imp ? `, ${sync.drops} of ${imp} important` : ''}, ${sync.cutsOnBeat} of ${sync.cuts} cuts on the beat`);
      } else log(`music: ${path.basename(music.song)} (${Math.round(music.beats.tempo)} BPM, from ${sync.offset.toFixed(1)}s): ${kills.length} of ${withKill} kills on the beat` +
        (inReel ? `, ${sync.drops} of ${inReel} drop(s) on a kill` : '') +
        (sync.cuts ? `, ${sync.cutsOnBeat} of ${sync.cuts} cuts on the beat` : ''));
    }
    const total = await durationOf(reel.ffprobePath, outAbs);
    log(`video: ${outAbs} (${total.toFixed(1)}s)`);
    return { file: outAbs, seconds: total, music: musicInfo, shots: segments.length, plan };
  }
}

/**
 * The recorded clips of one match (only the highlights with onlyHighlights), leaving out the ones
 * marked "skip" in clips.json and the ones whose video file is gone.
 * @returns {segments, skipped: number[], missing: number[], noSound: number[]} (clip indexes)
 */
export function reelSegments(plan, recording, recordingDir, { onlyHighlights = false, effects, highlights } = {}) {
  const skipped = [];
  const missing = [];
  const noSound = [];
  const segments = recording.clips
    .map((rec) => ({ rec, clip: plan.clips.find((c) => c.index === rec.index) }))
    .filter(({ clip }) => !onlyHighlights || clip?.highlight)
    .filter(({ rec, clip }) => {
      if (clip?.skip === true) skipped.push(rec.index);
      else if (!rec.video || !fs.existsSync(path.resolve(recordingDir, rec.video))) missing.push(rec.index);
      else return true;
      return false;
    })
    .map(({ rec, clip }) => {
      const slow = slowRanges(clip, { startedAtTick: rec.startedAtTick, tickRate: plan.tickRate, effects, highlights, camera: rec.camera });
      const audio = rec.audio ? path.resolve(recordingDir, rec.audio) : null;
      if (rec.audio && !fs.existsSync(audio)) noSound.push(rec.index);
      return {
        index: rec.index,
        video: path.resolve(recordingDir, rec.video),
        audio: audio && fs.existsSync(audio) ? audio : null,
        label: clip ? clipLabel(clip) : null,
        captureFps: rec.fps ?? recording.fps,
        slow,
        killList: clip ? killList(clip, { matchId: plan.matchId, startedAtTick: rec.startedAtTick, tickRate: plan.tickRate }) : [],
        sync: syncInfo(clip, { startedAtTick: rec.startedAtTick, tickRate: plan.tickRate, camera: rec.camera, slow }),
      };
    });
  return { segments, skipped, missing, noSound };
}

/** Puts the cinematics around their clips, and says which were used and which weren't. */
export function addCinematics(segments, found, reel, log, opts) {
  const { segments: out, used, unused } = withCinematics(segments, found, reel, opts);
  const ignored = [found, ...segments.map((s) => s.cinematics)].filter(Boolean).flatMap((f) => f.ignored);
  if (used) log(`cinematics: ${used} put around their clips`);
  if (ignored.length) log(`cinematics: ignoring ${ignored.length} video(s) not named like clip07-before.mp4 / clip07-after.mp4: ${[...new Set(ignored)].join(', ')}`);
  if (unused.length) log(`cinematics: ${unused.length} not used, their clip isn't in this video: ${unused.join(', ')}`);
  return out;
}

/**
 * @param plan clips.json
 * @param recording recording.json (paths relative to recordingDir)
 */
export async function buildReel(plan, recording, { recordingDir, cinematicsDir = null, out, reel, effects, highlights, music = null, log = console.log, onlyHighlights = false }) {
  const { segments, skipped, missing, noSound } = reelSegments(plan, recording, recordingDir, { onlyHighlights, effects, highlights });
  const list = (xs) => `#${xs.join(', #')}`;
  if (skipped.length) log(`leaving out ${skipped.length} clip(s) marked "skip" in clips.json: ${list(skipped)}`);
  if (missing.length) log(`leaving out ${missing.length} clip(s) whose video is missing from ${recordingDir}: ${list(missing)} (record the match again to get them back)`);
  if (noSound.length) log(`${noSound.length} clip(s) have no game sound (the .wav is missing): ${list(noSound)}`);
  if (!segments.length) {
    if (skipped.length || missing.length) throw new Error('Nothing left to put in the reel: every recorded clip is skipped or missing.');
    throw new Error(onlyHighlights ? 'None of the recorded clips is a highlight.' : 'Nothing to put in the reel: no clips were recorded.');
  }
  const found = findCinematics(cinematicsDir);
  const withCine = addCinematics(segments, found, reel, log);
  return buildVideo({ title: titleLines(plan), segments: withCine, workDir: path.join(recordingDir, 'reel-work'), out, reel, effects, music, log });
}
