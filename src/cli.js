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

const HELP = `cs2-reel: fetch your CS2 demos and work out which moments to clip

  decode  <share code>        show the match id, outcome id and token in a share code
  players <demo.dem>          list the players in a demo, with SteamIDs and kills
  parse   <demo.dem> [--steamid ID] [--out file.json]
                              write the kill clips for a local demo (default: next to the demo)
  fetch   <share code>        get one match: GC lookup, download, parse
  poll                        process every match newer than the last one seen, then exit
  watch   [--interval SEC]    run poll repeatedly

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

async function poll(cfg, state) {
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
    try {
      await processShareCode(code, { cfg, state, gc: lazyGc(cfg) });
    } catch (err) {
      console.error(`  failed: ${err.message} (retry with: fetch ${code})`);
    }
    state.lastShareCode = code;
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      steamid: { type: 'string' },
      out: { type: 'string' },
      interval: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, arg] = positionals;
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
      const result = analyseDemo(arg, steamId, cfg.clip);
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

    case 'poll':
      await poll(cfg, new State(cfg.dataDir));
      return;

    case 'watch': {
      const seconds = Number(values.interval ?? cfg.pollIntervalSeconds);
      const state = new State(cfg.dataDir);
      console.log(`watching for new matches every ${seconds}s (Ctrl+C to stop)`);
      for (;;) {
        try {
          await poll(cfg, state);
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
    })),
  );
}

main()
  .catch((err) => {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => gc?.close());
