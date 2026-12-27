#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, requireFields } from './config.js';
import { State } from './state.js';
import { decodeShareCode, isShareCode } from './sharecode.js';
import { getNewShareCodes } from './steamApi.js';
import { GameCoordinator } from './gc.js';
import { processShareCode } from './pipeline.js';
import { analyseDemo, listPlayers, readDemo } from './parse.js';
import { isSkipped, matchPaths, readPlan, recordTarget, reelTarget, renderTarget, setSkip } from './record/render.js';
import { buildFragMovie } from './fragmovie.js';
import { beatsFile, findSong, resolveMusic, songBeats, songsIn } from './music.js';
import { LOOKS, cubeFor, previewLook, resolveLook } from './record/look.js';
import { run } from './record/reel.js';
import { cameraTag, checkCameraChoices, planCameras } from './record/camera.js';
import { HlaeLink } from './record/hlaeLink.js';
import { hlaeArgs, writeAgent } from './record/launcher.js';
import { applyCleanup, formatBytes, parseAge, planCleanup } from './cleanup.js';
import { exportMatch, importCommand } from './unreal.js';
import readline from 'node:readline/promises';

const HELP = `cs2-reel: fetch your CS2 demos and work out which moments to clip

  decode  <share code>        show the match id, outcome id and token in a share code
  players <demo.dem>          list the players in a demo, with SteamIDs and kills
  parse   <demo.dem> [--steamid ID] [--out file.json]
                              write the kill clips for a local demo (default: next to the demo)
  fetch   <share code>        get one match: GC lookup, download, parse
  poll                        process every match newer than the last one seen, then exit
  watch   [--interval SEC]    run poll repeatedly

  record  <match id | x.clips.json> [more…]   play each demo in CS2 via HLAE and record its clips
          (Windows); the game is quit after each match and started fresh for the next
  reel    <match id | x.clips.json>   join the recorded clips into reel.mp4 (needs ffmpeg)
  render  <match id | x.clips.json> [more…]   record, then reel, match by match
          --best: only the highlight clips (reel-best.mp4 for reel and render)
          --music NAME: a song under the reel, with kills on the beat now and then; NAME is a
          file, or a file name (or its start) in the music folder; "none" for no music
          (default: music.file in config.json)

  highlights <match id | x.clips.json | demo.dem> [--steamid ID] [--all]
          rank a match's clips by score, with why, and the camera moves each gets [cam: …];
          --all lists clips below the bar too. Choose moves with "camera" in clips.json
  skip <match id | x.clips.json> <clip #…> [--undo]
          leave clips out of record, reel and fragmovie without deleting them ("skip": true
          in clips.json); --undo puts them back
  fragmovie [match ids…] [--top N] [--order build|date|score] [--since 30d]
            [--min-score N] [--title TEXT] [--out file.mp4] [--music NAME]
          the recorded highlights of all matches in one video; build (default) saves the
          best for last
  look [NAME | file.cube] [--preview clip.mp4] [--out FILE]
          the reel's color grade (reel.look: ${Object.keys(LOOKS).join(', ')}, or a .cube LUT):
          --preview writes a before/after picture of a clip (or a picture);
          otherwise it saves the look as a .cube LUT for Premiere, Resolve or OBS
  beats [song | folder] [--force]     find the beats of a song, or every song in the music
                                      folder (needs Python with librosa); cached per song
  hlae-command                        print the HLAE command line, to start CS2 yourself
  unreal <match id | x.clips.json | demo.dem> [more…] [--best] [--clip 3,7] [--pov] [--out DIR]
          each clip as data for Unreal Engine: every player's path and state, your eyes (with
          the camera moves), grenades and kills, read from the demo (no game needed). Prints
          the line to paste in Unreal's Output Log to turn them into Level Sequences

  cleanup [match ids…] [--older-than 30d] [--clips | --all] [--dry-run] [--yes]
          default: delete demos of matches that have a reel, plus leftovers from failed
          runs (raw HLAE takes, reel build files, half downloads, demo copies in CS2's folder)
          --clips  also the recorded clips (keeps reel.mp4, clips.json and the highlight
                   clips; add --include-highlights to delete those too)
          --all    the whole match folder, reel included (asks first unless --yes)

  poll and watch also record and build the reel for each new match when autoRender is true
  in config.json, or with --render.

Settings come from config.json (see config.example.json) or environment variables.`;

let gc = null;
function lazyGc(cfg) {
  // Only log the bot in when a demo actually has to be looked up.
  return {
    getMatchInfo: (parts) => {
      gc ??= new GameCoordinator(cfg);
      return gc.getMatchInfo(parts);
    },
  };
}

async function poll(cfg, state, { render = cfg.autoRender, link } = {}) {
  requireFields(cfg, ['steamId', 'steamApiKey', 'authCode']);
  const firstRun = !state.lastShareCode;
  const known = state.lastShareCode ?? cfg.lastShareCode;
  if (!isShareCode(known)) throw new Error('Set lastShareCode in config.json to the share code of one of your recent matches.');

  const codes = await getNewShareCodes(cfg, known);
  if (firstRun) codes.unshift(known); // the configured match counts too
  if (!codes.length) {
    console.log(`${new Date().toLocaleTimeString()} no new matches`);
    return;
  }

  console.log(`${codes.length} match(es) to process`);
  for (const code of codes) {
    let matchId = null;
    try {
      ({ matchId } = await processShareCode(code, { cfg, state, gc: lazyGc(cfg) }));
    } catch (err) {
      console.error(`  failed: ${err.message} (retry with: fetch ${code})`);
    }
    state.lastShareCode = code;
    if (render && matchId) {
      try {
        const reel = await renderTarget(matchId, cfg, { link });
        state.updateMatch(matchId, { status: 'rendered', reel: reel.file });
      } catch (err) {
        state.updateMatch(matchId, { status: 'render-failed', error: err.message });
        console.error(`  render failed: ${err.message} (retry with: render ${matchId})`);
      }
    }
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      steamid: { type: 'string' },
      out: { type: 'string' },
      interval: { type: 'string' },
      render: { type: 'boolean' },
      'older-than': { type: 'string' },
      clips: { type: 'boolean' },
      all: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'include-highlights': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      best: { type: 'boolean' },
      top: { type: 'string' },
      order: { type: 'string' },
      since: { type: 'string' },
      'min-score': { type: 'string' },
      title: { type: 'string' },
      music: { type: 'string' },
      force: { type: 'boolean' },
      undo: { type: 'boolean' },
      preview: { type: 'string' },
      at: { type: 'string' },
      clip: { type: 'string' },
      pov: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, arg, ...moreArgs] = positionals;
  if (!command || values.help) return console.log(HELP);

  const cfg = loadConfig();

  switch (command) {
    case 'decode':
      console.log(decodeShareCode(arg));
      return;

    case 'players': {
      if (!arg) throw new Error('Usage: players <demo.dem>');
      console.table(listPlayers(readDemo(arg)));
      return;
    }

    case 'parse': {
      if (!arg) throw new Error('Usage: parse <demo.dem> [--steamid ID]');
      const steamId = values.steamid ?? cfg.steamId;
      if (!steamId) throw new Error('Pass --steamid or set steamId in config.json.');
      const result = analyseDemo(arg, steamId, cfg.clip, cfg.highlights);
      const out = values.out ?? path.join(path.dirname(arg), `${path.basename(arg, '.dem')}.clips.json`);
      fs.writeFileSync(out, JSON.stringify(result, null, 2));
      printClips(result);
      console.log(`\nwrote ${out}`);
      return;
    }

    case 'fetch': {
      requireFields(cfg, ['steamId']);
      const state = new State(cfg.dataDir);
      const result = await processShareCode(arg, { cfg, state, gc: lazyGc(cfg) });
      printClips(result);
      return;
    }

    case 'poll': {
      const render = values.render ?? cfg.autoRender;
      const link = render ? await new HlaeLink({ port: cfg.record.port }).listen() : undefined;
      try {
        await poll(cfg, new State(cfg.dataDir), { render, link });
      } finally {
        await link?.close();
      }
      return;
    }

    case 'record':
      need(arg, 'record <match id | clips.json> [more…]');
      await eachMatch([arg, ...moreArgs], cfg, (target, link) => recordTarget(target, cfg, { onlyHighlights: values.best, link }));
      return;

    case 'reel':
      await reelTarget(need(arg, 'reel <match id | clips.json>'), cfg, { onlyHighlights: values.best, music: values.music });
      return;

    case 'highlights': {
      need(arg, 'highlights <match id | clips.json | demo.dem>');
      let plan;
      if (arg.endsWith('.dem')) {
        const steamId = values.steamid ?? cfg.steamId;
        if (!steamId) throw new Error('Pass --steamid or set steamId in config.json.');
        plan = analyseDemo(arg, steamId, cfg.clip, cfg.highlights);
      } else {
        plan = readPlan(matchPaths(arg, cfg).clipsPath, cfg);
      }
      printHighlights(plan, { all: values.all, minScore: cfg.highlights.minScore, ...listCameras(plan, cfg) });
      return;
    }

    case 'look': {
      const reel = { ...cfg.reel, ...(arg ? { look: arg } : {}) };
      const look = resolveLook(reel);
      if (!look) throw new Error('reel.look is off in config.json: name one, e.g. "look fragmovie".');
      if (values.preview) {
        const out = values.out ?? `look-${path.basename(look.name, '.cube')}.png`;
        console.log(`before | after: ${await previewLook(reel, values.preview, out, { at: Number(values.at ?? 1), run })}`);
      } else {
        const out = values.out ?? `${path.basename(look.name, '.cube')}${look.file ? '-blended' : ''}.cube`;
        fs.writeFileSync(out, cubeFor(reel));
        console.log(`${look.name} at ${Math.round((reel.lookStrength ?? 1) * 100)}% → ${path.resolve(out)}` +
          (look.file ? '' : ` (the LUT only: vignette and sharpening are separate filters in the reel)`));
      }
      return;
    }

    case 'skip': {
      need(arg, 'skip <match id | clips.json> <clip #…> [--undo]');
      const indices = moreArgs.map((a) => Number(String(a).replace(/^#/, '')));
      if (!indices.length || indices.some((n) => !Number.isInteger(n))) throw new Error('Usage: skip <match id | clips.json> <clip #…> [--undo] (clip numbers as "highlights" shows them)');
      const { changed, unknown, clipsPath } = setSkip(arg, cfg, indices, !values.undo);
      if (unknown.length) console.error(`no clip #${unknown.join(', #')} in ${clipsPath}`);
      console.log(changed.length
        ? `${values.undo ? 'put back' : 'skipping'}: clip #${changed.join(', #')} (${clipsPath})`
        : `nothing to change: ${values.undo ? 'not skipped' : 'already skipped'}`);
      if (!values.undo && changed.length) console.log('Run reel (or fragmovie) again to leave them out; skip --undo puts them back.');
      return;
    }

    case 'fragmovie': {
      const order = values.order ?? 'build';
      if (!['build', 'date', 'score'].includes(order)) throw new Error('--order is build, date or score.');
      const { file, clips, seconds } = await buildFragMovie(cfg, {
        matchIds: [arg, ...moreArgs].filter(Boolean),
        top: values.top ? Number(values.top) : undefined,
        order,
        sinceMs: values.since ? parseAge(values.since) : undefined,
        minScore: values['min-score'] != null ? Number(values['min-score']) : undefined,
        title: values.title,
        out: values.out,
        music: values.music,
      });
      console.log(`done: ${file} (${clips} clips, ${seconds.toFixed(0)}s)`);
      return;
    }

    case 'beats': {
      const music = cfg.music;
      const songs = arg && fs.existsSync(arg) && fs.statSync(arg).isDirectory() ? songsIn(arg) : arg ? [findSong(arg, music)] : songsIn(music.folder);
      if (!songs.length) throw new Error(`No songs in ${path.resolve(arg ?? music.folder)}: put an mp3 there.`);
      for (const song of songs) {
        const b = songBeats(song, { music, ffmpegPath: cfg.reel.ffmpegPath, force: values.force });
        const at = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
        console.log(`${path.basename(song)}: ${b.tempo.toFixed(1)} BPM, ${at(b.duration)} long, ${b.beats.length} beats, ${b.downbeats.length} bars, ${b.accents.length} accents` +
          (b.drops.length ? `, drops at ${b.drops.map(at).join(', ')}` : ', no drops'));
        console.log(`  → ${beatsFile(song)}`);
      }
      return;
    }

    case 'render': {
      need(arg, 'render <match id | clips.json> [more…]');
      // the song first: a missing song or a beat-detection problem shows before any recording
      const music = resolveMusic(values.music, cfg);
      await eachMatch([arg, ...moreArgs], cfg, async (target, link) => {
        const { file } = await renderTarget(target, cfg, { onlyHighlights: values.best, music, link });
        console.log(`done: ${file}`);
      });
      return;
    }

    case 'cleanup': {
      if (values.clips && values.all) throw new Error('Use --clips or --all, not both.');
      const level = values.all ? 'all' : values.clips ? 'clips' : 'demos';
      const state = new State(cfg.dataDir);
      const plan = planCleanup(cfg, state, {
        matchIds: [arg, ...moreArgs].filter(Boolean),
        olderThanMs: values['older-than'] ? parseAge(values['older-than']) : undefined,
        level,
        keepHighlights: !values['include-highlights'],
      });

      for (const it of plan.items) console.log(`${formatBytes(it.bytes).padStart(9)}  ${it.reason.padEnd(30)}  ${it.path}`);
      if (plan.skipped.length) {
        console.log(`\nkept the demos of ${plan.skipped.length} match(es) with no reel yet: ${plan.skipped.map((m) => m.matchId).join(', ')}`);
        console.log('(render them first, or use --all to delete them anyway)');
      }
      if (!plan.items.length) return console.log('nothing to clean up');
      console.log(`\n${plan.items.length} item(s), ${formatBytes(plan.bytes)}`);
      if (values['dry-run']) return console.log('dry run: nothing deleted');

      if (level === 'all' && !values.yes) {
        if (!process.stdin.isTTY) throw new Error('--all deletes reels too: add --yes to confirm.');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await rl.question('Delete these match folders, reels included? [y/N] ');
        rl.close();
        if (!/^y(es)?$/i.test(answer.trim())) return console.log('nothing deleted');
      }

      const { freed, failed } = await applyCleanup(plan, state, { level });
      console.log(`freed ${formatBytes(freed)}`);
      for (const f of failed) console.error(`could not delete ${f.path} (in use?)`);
      if (failed.length) process.exitCode = 1;
      return;
    }

    case 'unreal': {
      need(arg, 'unreal <match id | clips.json | demo.dem> [more…]');
      const only = values.clip ? values.clip.split(',').map((n) => Number(n.trim().replace(/^#/, ''))) : null;
      if (only?.some((n) => !Number.isInteger(n))) throw new Error('--clip takes clip numbers, e.g. --clip 3,7');
      const ucfg = values.pov ? { ...cfg, unreal: { ...cfg.unreal, camera: 'pov' } } : cfg;
      const dirs = [];
      const targets = [arg, ...moreArgs];
      for (const target of targets) {
        if (targets.length > 1) console.log(`\n=== ${target} ===`);
        try {
          let plan;
          let outDir;
          if (target.endsWith('.dem')) {
            const steamId = values.steamid ?? cfg.steamId;
            if (!steamId) throw new Error('Pass --steamid or set steamId in config.json.');
            plan = analyseDemo(target, steamId, cfg.clip, cfg.highlights);
            outDir = path.resolve(target.replace(/\.dem$/i, '.unreal'));
          } else {
            const paths = matchPaths(target, cfg);
            plan = readPlan(paths.clipsPath, cfg);
            checkCameraChoices(plan);
            outDir = paths.unrealDir;
          }
          if (values.out) outDir = targets.length > 1 ? path.join(path.resolve(values.out), path.basename(String(target), '.dem')) : path.resolve(values.out);
          exportMatch(plan, ucfg, { outDir, match: path.basename(String(target)).replace(/(\.clips)?\.(json|dem)$/i, ''), onlyHighlights: values.best, only });
          dirs.push(outDir);
        } catch (err) {
          console.error(`error (${target}): ${err.message}`);
          process.exitCode = 1;
        }
      }
      if (dirs.length) {
        console.log('\nIn Unreal (Output Log, console set to Cmd), with your map open:');
        for (const d of dirs) console.log(`  ${importCommand(d)}`);
      }
      return;
    }

    case 'hlae-command': {
      const agentPath = writeAgent(cfg.dataDir, cfg.record.port);
      const quote = (a) => (/[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a);
      console.log([cfg.record.hlaePath, ...hlaeArgs(cfg.record, { agentPath })].map(quote).join(' '));
      console.log('\nThen run record/render: they use the open game instead of starting another.');
      return;
    }

    case 'watch': {
      const seconds = Number(values.interval ?? cfg.pollIntervalSeconds);
      const state = new State(cfg.dataDir);
      const render = values.render ?? cfg.autoRender;
      // One link for the whole session, so CS2 stays open between matches.
      const link = render ? await new HlaeLink({ port: cfg.record.port }).listen() : undefined;
      console.log(`watching for new matches every ${seconds}s (Ctrl+C to stop)`);
      for (;;) {
        try {
          await poll(cfg, state, { render, link });
        } catch (err) {
          console.error(err.message);
        }
        await new Promise((r) => setTimeout(r, seconds * 1000));
      }
    }

    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

/**
 * Runs `fn` for each match in turn, with one connection to the game for all of them (with
 * record.quitAfterMatch the game is quit after each and started again for the next). A match that
 * fails doesn't stop the others; the summary at the end says which failed.
 */
async function eachMatch(targets, cfg, fn) {
  const link = await new HlaeLink({ port: cfg.record.port }).listen();
  const failed = [];
  try {
    for (const [n, target] of targets.entries()) {
      if (targets.length > 1) console.log(`\n=== match ${n + 1}/${targets.length}: ${target} ===`);
      try {
        await fn(target, link);
      } catch (err) {
        failed.push(target);
        console.error(`error (${target}): ${err.message}`);
      }
    }
  } finally {
    await link.close();
  }
  if (targets.length > 1) {
    console.log(`\n${targets.length - failed.length} of ${targets.length} matches done${failed.length ? `; failed: ${failed.join(', ')}` : ''}`);
  }
  if (failed.length) process.exitCode = 1;
}

function need(arg, usage) {
  if (!arg) throw new Error(`Usage: ${usage}`);
  return arg;
}

/** The camera moves recording would use, for the "highlights" listing. */
function listCameras(plan, cfg) {
  checkCameraChoices(plan);
  if (!cfg.camera?.enabled) return { cameras: new Map(), cameraNote: 'Camera moves are off (camera.enabled in config.json).' };
  if (!fs.existsSync(plan.demo)) return { cameras: new Map(), cameraNote: `Camera moves can't be planned: the demo ${plan.demo} is gone.` };
  return { cameras: planCameras(plan, { camera: cfg.camera, highlights: cfg.highlights }) };
}

function printHighlights(plan, { all, minScore, cameras = new Map(), cameraNote }) {
  const ranked = [...plan.clips].sort((a, b) => b.score - a.score || a.index - b.index);
  const shown = all ? ranked : ranked.filter((c) => c.highlight);
  const skipped = plan.clips.filter(isSkipped).length;
  console.log(`${plan.player.name} on ${plan.map}: ${plan.summary.highlights} highlight clip(s) of ${plan.clips.length} (bar: ${minScore} points)` +
    `${skipped ? `, ${skipped} skipped (✗)` : ''}\n`);
  for (const c of shown) {
    const mark = isSkipped(c) ? '✗' : c.highlight ? '★' : ' ';
    const cam = cameraNote || isSkipped(c) ? '' : cameraTag(c, cameras.get(c.index));
    const skip = isSkipped(c) ? '  [skipped]' : '';
    console.log(`${mark} ${String(c.score).padStart(3)}  clip ${c.index}, round ${c.round}  ${c.tags.join(' ')}${cam ? `  ${cam}` : ''}${skip}`);
    const why = c.reasons.map((r) => `${r.points > 0 ? '+' : ''}${r.points} ${r.why}`).join(', ');
    console.log(`        ${why}${c.highlightReason ? `  (in: ${c.highlightReason})` : ''}`);
    if (!cameraNote && !isSkipped(c)) for (const note of cameras.get(c.index)?.notes ?? []) console.log(`        no ${note}`);
  }
  if (!all && ranked.length > shown.length) {
    const next = ranked.find((c) => !c.highlight);
    console.log(`\n${ranked.length - shown.length} more below the bar (best: ${next.score} points). --all lists them.`);
  }
  console.log(`\n${cameraNote ?? 'Choose a clip\'s camera moves with "camera" in clips.json: "auto", "none", or moves like ["orbit", "pullOut"].'}`);
}

function printClips(r) {
  const s = r.summary;
  console.log(`${r.player.name} on ${r.map}: ${s.kills} kills (${s.headshots} HS) in ${s.rounds} rounds`);
  console.log(`${s.clips} clips, ${s.reelSeconds}s of footage\n`);
  console.table(
    r.clips.map((c) => ({
      clip: c.index,
      round: c.round,
      ticks: `${c.startTick}-${c.endTick}`,
      secs: c.durationSeconds,
      kills: c.kills.map((k) => `${k.weapon}${k.headshot ? '(hs)' : ''} → ${k.victim}`).join(', '),
      tags: c.tags.join(' '),
      score: `${c.score}${c.highlight ? ' ★' : ''}`,
    })),
  );
  if (r.summary.highlights != null) console.log(`★ highlight: ${r.summary.highlights} clip(s). "highlights" shows why.`);
}

main()
  .catch((err) => {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => gc?.close());
