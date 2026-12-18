// Finding new matches: the Steam Web API's match history, then fetch → download → parse for each.
// Shared by the CLI (poll / watch) and the web interface.
import { requireFields } from './config.js';
import { isShareCode } from './sharecode.js';
import { getNewShareCodes } from './steamApi.js';
import { GameCoordinator } from './gc.js';
import { processShareCode } from './pipeline.js';

/**
 * A stand-in for the Game Coordinator that only logs the bot in when a demo actually has to be
 * looked up. close() logs it off again (if it was logged in).
 */
export function lazyGc(cfg, opts = {}) {
  let gc = null;
  return {
    getMatchInfo: (parts) => {
      gc ??= new GameCoordinator(cfg, opts);
      return gc.getMatchInfo(parts);
    },
    close: () => gc?.close(),
    get started() {
      return gc !== null;
    },
  };
}

/**
 * Processes every match newer than the last one seen (on the first run, lastShareCode from the
 * config too). onMatch(matchId) runs after each match is parsed, e.g. to render it.
 * @returns {{codes: string[], matchIds: string[], failed: string[]}}
 */
export async function pollNewMatches(cfg, state, { gc, log = console.log, logError = log, onMatch } = {}) {
  requireFields(cfg, ['steamId', 'steamApiKey', 'authCode']);
  const firstRun = !state.lastShareCode;
  const known = state.lastShareCode ?? cfg.lastShareCode;
  if (!isShareCode(known)) throw new Error('Set lastShareCode in config.json to the share code of one of your recent matches.');

  const codes = await getNewShareCodes(cfg, known);
  if (firstRun) codes.unshift(known); // the configured match counts too
  const matchIds = [];
  const failed = [];
  if (!codes.length) {
    log(`${new Date().toLocaleTimeString()} no new matches`);
    return { codes, matchIds, failed };
  }

  log(`${codes.length} match(es) to process`);
  for (const code of codes) {
    let matchId = null;
    try {
      ({ matchId } = await processShareCode(code, { cfg, state, gc, log }));
      matchIds.push(matchId);
    } catch (err) {
      failed.push(code);
      logError(`  failed: ${err.message} (retry with: fetch ${code})`);
    }
    state.lastShareCode = code;
    if (matchId && onMatch) await onMatch(matchId);
  }
  return { codes, matchIds, failed };
}
