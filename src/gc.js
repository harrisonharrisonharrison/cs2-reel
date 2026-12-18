// Asks CS2's Game Coordinator, through a Steam bot account, for a match's details,
// which include the URL of the demo on Valve's replay servers.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import SteamUser from 'steam-user';
import GlobalOffensive from 'globaloffensive';

const CS2_APP_ID = 730;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export class GameCoordinator {
  /** @param opts.ask (question) => Promise<string>: how to ask for a Steam Guard code (default: the terminal) */
  constructor({ bot, dataDir }, { ask: askFn = ask, log = console.log } = {}) {
    this.bot = bot;
    this.ask = askFn;
    this.log = log;
    this.tokenFile = path.join(dataDir, 'bot-refresh-token.txt');
    this.user = new SteamUser({ autoRelogin: true });
    this.csgo = new GlobalOffensive(this.user);
    this.ready = null;
  }

  connect() {
    if (this.ready) return this.ready;

    this.user.on('refreshToken', (token) => {
      fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
      fs.writeFileSync(this.tokenFile, token, { mode: 0o600 });
    });
    this.user.on('steamGuard', async (domain, callback, lastCodeWrong) => {
      if (lastCodeWrong) this.log('That Steam Guard code was wrong.');
      const where = domain ? `the email sent to ${domain}` : 'your Steam Mobile app';
      callback(await this.ask(`Steam Guard code for the bot (from ${where}): `));
    });

    const loggedOn = new Promise((resolve, reject) => {
      this.user.once('loggedOn', resolve);
      this.user.once('error', reject);
    });
    const gcReady = new Promise((resolve) => this.csgo.once('connectedToGC', resolve));

    const savedToken = fs.existsSync(this.tokenFile) ? fs.readFileSync(this.tokenFile, 'utf8').trim() : '';
    if (savedToken) {
      this.user.logOn({ refreshToken: savedToken });
    } else {
      if (!this.bot.accountName || !this.bot.password) {
        throw new Error('No saved bot login: set bot.accountName and bot.password in config.json for the first login.');
      }
      this.user.logOn({ accountName: this.bot.accountName, password: this.bot.password });
    }

    this.ready = (async () => {
      await withTimeout(loggedOn, 60_000, 'Timed out logging the bot on to Steam.');
      // CS2 is free; this makes sure the bot account has the licence the GC requires.
      await this.user.requestFreeLicense([CS2_APP_ID]).catch(() => {});
      this.user.gamesPlayed([CS2_APP_ID]);
      await withTimeout(
        gcReady,
        60_000,
        'Timed out connecting to the CS2 Game Coordinator. Does the bot account own CS2 and is it not in game elsewhere?',
      );
    })();
    return this.ready;
  }

  /**
   * @param {{matchId: string, outcomeId: string, token: string}} codeParts from decodeShareCode
   * @returns {Promise<{demoUrl: string|null, matchTime: string|null, raw: object}>}
   */
  async getMatchInfo(codeParts) {
    await this.connect();

    const response = new Promise((resolve) => {
      const onList = (matches) => {
        const match = matches?.find((m) => String(m.matchid) === codeParts.matchId);
        if (!match) return; // a reply to some other request
        this.csgo.off('matchList', onList);
        resolve(match);
      };
      this.csgo.on('matchList', onList);
    });
    this.csgo.requestGame(codeParts);

    const match = await withTimeout(response, 30_000, `The Game Coordinator did not answer for match ${codeParts.matchId}.`);
    const rounds = match.roundstatsall?.length ? match.roundstatsall : [match.roundstats_legacy].filter(Boolean);
    const demoUrl = rounds.map((r) => r.map).filter(Boolean).at(-1) ?? null;
    const matchTime = match.matchtime ? new Date(match.matchtime * 1000).toISOString() : null;
    return { demoUrl, matchTime, raw: match };
  }

  close() {
    this.user.logOff();
  }
}
