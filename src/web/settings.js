// Every setting, described for the web page, and written back to config.json. The list is made from
// the defaults themselves, so a setting added to config.js shows up here on its own; the notes below
// only add a better name, help and limits. Secrets never leave this file: the page is told whether
// one is set, not what it is.
import fs from 'node:fs';
import { DEFAULTS, ENV, configPath, parseConfig } from '../config.js';
import { DEFAULT_RULES, DEFAULT_WEIGHTS } from '../highlights.js';
import { LOOKS } from '../record/look.js';
import { MOVES } from '../record/camera.js';

export const SECRETS = ['steamApiKey', 'authCode', 'bot.password'];

const SECTIONS = [
  ['account', 'Steam account', ['steamId', 'steamApiKey', 'authCode', 'lastShareCode', 'bot']],
  ['general', 'General', ['dataDir', 'pollIntervalSeconds', 'autoRender']],
  ['clip', 'Clips', ['clip']],
  ['highlights', 'Highlights', ['highlights']],
  ['fragmovie', 'Frag movie', ['fragmovie']],
  ['music', 'Music and beats', ['music']],
  ['reel', 'Video and look', ['reel']],
  ['effects', 'Motion blur and slow motion', ['effects']],
  ['camera', 'Camera moves', ['camera']],
  ['record', 'Recording', ['record']],
  ['cleanup', 'Cleanup', ['cleanup']],
];

const choice = (...options) => ({ type: 'choice', options: options.map((o) => (Array.isArray(o) ? o : [o, String(o)])) });
const num = (min, max) => ({ type: 'number', min, max });
const int = (min, max) => ({ type: 'number', integer: true, min, max });
const orEmpty = { nullable: true };
const unit = { type: 'number', min: 0, max: 1 };

const N = {
  steamId: ['SteamID64', 'The 7656… number of your main account.'],
  steamApiKey: ['Steam Web API key', 'From steamcommunity.com/dev/apikey.'],
  authCode: ['Match history code', 'From Steam support: CS2, Access to Your Match History.'],
  lastShareCode: ['First share code', 'Where the match history starts: one of your recent matches. Only used until the first fetch.'],
  'bot.accountName': ['Bot account name', 'A second Steam account, which looks up demo addresses. Not your main account.'],
  'bot.password': ['Bot password', 'Only needed for the first login.'],
  dataDir: ['Data folder', 'Matches, recordings, presets and videos.'],
  pollIntervalSeconds: ['Seconds between checks', 'For the watch command.', int(10)],
  autoRender: ['Record and build new matches', 'Fetching new matches also records them and builds their reel.'],
  'clip.preSeconds': ['Seconds before a kill', 'More gives a beat preset more room to reach marks that are far apart. Applies to matches fetched from now on.', num(0, 60)],
  'clip.postSeconds': ['Seconds after a kill', null, num(0, 60)],
  'clip.mergeGapSeconds': ['Join kills closer than (seconds)', null, num(0, 60)],
  'clip.includeTeamKills': ['Include team kills', null],
  'highlights.minScore': ['Score of a highlight', 'Clips with at least this many points count as highlights.'],
  'fragmovie.top': ['Number of clips', 'Only the best ones. Empty for all.', { ...int(1), ...orEmpty }],
  'fragmovie.order': ['Order', null, choice(['build', 'Best last'], ['date', 'As played'], ['score', 'Best first'])],
  'fragmovie.since': ['Only matches from the last', 'Like 30d, 2w or 12h. Empty for all.', { pattern: '^$|^\\d+(\\.\\d+)?\\s*[hdw]$' }],
  'fragmovie.minScore': ['Minimum score', 'Instead of the score of a highlight. Empty to use that.', { ...num(), ...orEmpty }],
  'fragmovie.title': ['Title', 'Empty for the player\'s name.'],
  'fragmovie.preset': ['Beat preset', 'Used when the fragmovie command names none.'],
  'fragmovie.fillGaps': ['Fill long gaps with extra clips', 'With a preset: where two marks are too far apart for the clips around them.'],
  'music.file': ['Default song', 'Empty for no music.'],
  'music.folder': ['Music folder', null],
  'music.python': ['Python', 'The Python with librosa, which finds the beats.'],
  'music.volume': ['Music volume', null, num(0, 4)],
  'music.gameVolume': ['Game volume under music', null, num(0, 4)],
  'music.offsetSeconds': ['Skip the song\'s first seconds', null, num(0)],
  'music.startOnDownbeat': ['Start the song on a bar', null],
  'music.fadeOutSeconds': ['Fade out (seconds)', null, num(0)],
  'music.sync': ['Put kills on beats', 'Without a preset. Off plays the song without moving anything.'],
  'music.phraseBars': ['Bars in a phrase', 'The phrase lines on the timeline, and how often a kill lands without a preset. 0 for drops only.', int(0, 64)],
  'music.cutOn': ['Cut between clips on', null, choice(['beat', 'A beat'], ['bar', 'A bar'], [false, 'Anywhere'])],
  'music.minScore': ['Only sync clips scoring at least', 'Without a preset.'],
  'music.minLeadSeconds': ['Kept before a first kill (seconds)', null, num(0)],
  'music.minTailSeconds': ['Kept after a last kill (seconds)', null, num(0)],
  'music.maxTrimSeconds': ['Most trimmed off a clip\'s end (seconds)', 'Without a preset.', num(0)],
  'music.dropsFirst': ['Plan around the drops', 'Without a preset.'],
  'music.dropFlash': ['Flash on drops and important marks', null],
  'music.beatFlash': ['Flash on other marks and beats', '0 for none.', unit],
  'music.presetMinLeadSeconds': ['With a preset: shortest before a kill (seconds)', 'Clips are cut this tight when a mark needs it.', num(0.1, 10)],
  'music.presetMinTailSeconds': ['With a preset: shortest after a kill (seconds)', null, num(0.1, 10)],
  'reel.ffmpegPath': ['FFmpeg', null],
  'reel.ffprobePath': ['FFprobe', null],
  'reel.width': ['Width', null, int(16, 7680)],
  'reel.height': ['Height', null, int(16, 4320)],
  'reel.fps': ['Frames a second', null, int(1, 240)],
  'reel.crf': ['Quality (CRF)', 'Lower is better and bigger. 18 looks lossless.', int(0, 51)],
  'reel.preset': ['Encoder speed', 'Slower makes smaller files.', choice('ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow')],
  'reel.titleCard': ['Title card', null],
  'reel.titleSeconds': ['Title card (seconds)', null, num(0.1, 60)],
  'reel.labels': ['Labels on clips', null],
  'reel.labelSeconds': ['Labels show for (seconds)', null, num(0)],
  'reel.fadeSeconds': ['Fade between clips (seconds)', null, num(0, 5)],
  'reel.fontFile': ['Font file', 'Empty to find one.'],
  'reel.keepWork': ['Keep build files', null],
  'reel.stretch': ['Stretch 4:3 to fill the frame', null],
  'reel.look': ['Color grade', 'A look, the path of a .cube LUT, or off.', { type: 'text', suggestions: [...Object.keys(LOOKS), 'off'], off: true }],
  'reel.lookStrength': ['Color grade strength', null, unit],
  'reel.vignette': ['Dark corners', 'Empty for the look\'s own.', { ...unit, ...orEmpty }],
  'reel.sharpen': ['Sharpening', 'Empty for the look\'s own.', { ...num(0, 5), ...orEmpty }],
  'reel.loudness': ['Loudness (LUFS)', 'Empty leaves the mix as it is.', { ...num(-70, 0), ...orEmpty }],
  'reel.truePeak': ['Highest peak (dB)', null, num(-20, 0)],
  'reel.endHoldSeconds': ['Hold the last frame (seconds)', null, num(0)],
  'reel.endFadeSeconds': ['Fade to black at the end (seconds)', null, num(0)],
  'reel.startFadeSeconds': ['Fade in at the start (seconds)', null, num(0)],
  'reel.cinematicKeepStartSeconds': ['Cinematics: always keep at the start (seconds)', null, num(0)],
  'reel.cinematicKeepEndSeconds': ['Cinematics: always keep at the end (seconds)', null, num(0)],
  'reel.cinematicCrossfadeSeconds': ['Cinematics: crossfade (seconds)', null, num(0)],
  'reel.cinematicMaxCutSeconds': ['Cinematics: most cut from one (seconds)', 'Empty for no limit.', { ...num(0), ...orEmpty }],
  'effects.motionBlur': ['Motion blur', null],
  'effects.slowMotion': ['Slow motion', null],
  'effects.slowMotionTags': ['Slow down kills tagged', 'One a line.'],
  'effects.slowMotionSpeed': ['Slow motion speed', null, num(0.05, 1)],
  'effects.slowMotionBefore': ['Slow before the kill (seconds)', null, num(0)],
  'effects.slowMotionAfter': ['Slow after the kill (seconds)', null, num(0)],
  'camera.enabled': ['Camera moves', null],
  'camera.leadInMoves': ['Opening moves', `One a line: ${MOVES.slice(0, 4).join(', ')}.`, { allowed: MOVES.slice(0, 4) }],
  'record.hlaePath': ['HLAE.exe', null],
  'record.cs2Path': ['CS2 folder', null],
  'record.output': ['Record as', 'Previews, reels and frag movies need video.', choice(['agr2', 'AGR2 (Unreal)'], ['video', 'Video'], ['both', 'Both'])],
  'record.agr2.killfeed': ['AGR2 kill feed', null, choice([0, 'Off'], [1, 'Your kills'], [2, 'Every kill'])],
  'record.agr2.fps': ['AGR2 samples a second', null, int(1, 1000)],
  'record.fps': ['Recording frames a second', '240 gives motion blur and smooth slow motion, and takes longest.', int(1, 1000)],
  'record.width': ['Recording width', null, int(16, 7680)],
  'record.height': ['Recording height', null, int(16, 4320)],
  'record.port': ['Port for the game', null, int(1, 65535)],
  'record.launchOptions': ['CS2 launch options', '-insecure is always added.'],
  'record.quitAfterMatch': ['Quit CS2 after each match', null],
  'record.gameCommands': ['Console commands', 'One a line.'],
  'record.demoLoadedCommands': ['Console commands once a demo is loaded', 'One a line.'],
  'record.ffmpegArgs': ['FFmpeg options for clips', null],
  'cleanup.deleteStagedDemo': ['Delete the demo copy in CS2\'s folder', 'As soon as recording ends.'],
  'cleanup.deleteDemoAfterReel': ['Delete a match\'s demo once its reel is built', 'Off keeps demos, so single clips can be recorded again later.'],
  'cleanup.deleteClipsAfterReel': ['Delete recorded clips once the reel is built', null],
  'cleanup.keepHighlightClips': ['…but keep highlight clips', null],
};

const isGroup = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const get = (o, p) => p.split('.').reduce((x, k) => x?.[k], o);
const words = (key) => {
  const s = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return s[0].toUpperCase() + s.slice(1);
};

/** The defaults with the scoring rules and weights filled in, which config.js leaves to highlights.js. */
const ALL = { ...DEFAULTS, highlights: { ...DEFAULT_RULES, ...DEFAULTS.highlights, weights: DEFAULT_WEIGHTS } };

/** Every setting there is: {path, section, label, help, type, …}. */
export const FIELDS = SECTIONS.flatMap(([section, , roots]) => roots.flatMap((root) => leaves(root, ALL[root], section)));

function leaves(p, value, section) {
  if (isGroup(value)) return Object.entries(value).flatMap(([k, v]) => leaves(`${p}.${k}`, v, section));
  const [label, help, extra = {}] = N[p] ?? [];
  const parts = p.split('.');
  const group = parts.length > 2 ? words(parts.slice(1, -1).join(' ').replace('weights', 'points')) : null;
  const type = SECRETS.includes(p) ? 'secret' : typeof value === 'boolean' ? 'bool' : Array.isArray(value) ? 'list' : typeof value === 'number' ? 'number' : 'text';
  const tier = parts.at(-2) === 'clutch' ? `1v${parts.at(-1)}` : parts.at(-2) === 'multiKill' ? `${parts.at(-1)}K` : words(parts.at(-1));
  return [{ path: p, section, group, label: label ?? tier, help: help ?? null, type, default: type === 'secret' ? null : value, ...extra }];
}

function readFile(file) {
  return fs.existsSync(file) ? parseConfig(fs.readFileSync(file, 'utf8'), file) : {};
}

const EXAMPLE = new URL('../../config.example.json', import.meta.url);
let example = null;
/** The text config.example.json has in place of a secret doesn't count as one. */
function isPlaceholder(p, v) {
  example ??= fs.existsSync(EXAMPLE) ? JSON.parse(fs.readFileSync(EXAMPLE, 'utf8')) : {};
  return get(example, p) === v;
}

const envFor = (p) => Object.entries(ENV).find(([name, keys]) => process.env[name] && keys.join('.') === p)?.[0] ?? null;

/** For the page: the sections, and every setting with its value now. Secrets: only whether they're set. */
export function readSettings(file = configPath()) {
  const own = readFile(file);
  return {
    file, exists: fs.existsSync(file),
    sections: SECTIONS.map(([id, label]) => ({ id, label })),
    fields: FIELDS.map((f) => {
      const mine = get(own, f.path);
      const env = envFor(f.path);
      if (f.type === 'secret') return { ...f, set: Boolean(env || (mine && !isPlaceholder(f.path, mine))), env };
      return { ...f, value: mine === undefined ? f.default : mine, changed: mine !== undefined && JSON.stringify(mine) !== JSON.stringify(f.default), env };
    }),
  };
}

function check(f, v) {
  const no = (why) => {
    throw new Error(`${f.label}: ${why}`);
  };
  if (f.nullable && (v === null || v === '')) return null;
  if (f.type === 'choice') return f.options.some(([o]) => o === v) ? v : no('pick one of the choices.');
  if (f.type === 'bool') return typeof v === 'boolean' ? v : no('has to be on or off.');
  if (f.type === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v)) no('has to be a number.');
    if (f.integer && !Number.isInteger(v)) no('has to be a whole number.');
    if (f.min != null && v < f.min) no(`can't be under ${f.min}.`);
    if (f.max != null && v > f.max) no(`can't be over ${f.max}.`);
    return v;
  }
  if (f.type === 'list') {
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) no('has to be a list of lines.');
    const list = v.map((x) => x.trim()).filter(Boolean);
    const odd = f.allowed && list.find((x) => !f.allowed.includes(x));
    if (odd) no(`there is no "${odd}".`);
    return list;
  }
  if (f.off && (v === false || v === 'off')) return false;
  if (typeof v !== 'string' || v.length > 2000 || /[\x00-\x1f]/.test(v)) no('has to be one line of text.');
  if (f.pattern && !new RegExp(f.pattern, 'i').test(v)) no('can\'t be read.');
  return v.trim();
}

/** Saves {path: value} to config.json; paths in `reset` go back to their default. The rest of the file stays. */
export function writeSettings({ set = {}, reset = [] }, file = configPath()) {
  const own = readFile(file);
  const field = (p) => FIELDS.find((f) => f.path === p) ?? (() => {
    throw new Error(`There is no setting "${p}".`);
  })();
  // everything is checked before anything is written
  const changes = [
    ...Object.entries(set).map(([p, v]) => [field(p), check(field(p), v)]),
    ...reset.map((p) => [field(p), undefined]),
  ];
  for (const [f, value] of changes) {
    const keys = f.path.split('.');
    // points by number of kills are a table that config.json replaces whole: write all of it
    const table = /^highlights\.weights\.\w+\.\d+$/.test(f.path);
    let at = own;
    for (const [i, k] of keys.slice(0, -1).entries()) {
      if (!isGroup(at[k])) at[k] = table && i === keys.length - 2 ? { ...get(ALL, keys.slice(0, -1).join('.')) } : {};
      at = at[k];
    }
    if (value !== undefined) at[keys.at(-1)] = value;
    else if (table) at[keys.at(-1)] = f.default;
    else delete at[keys.at(-1)];
  }
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(own, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

/** Takes the secrets in use out of a line of text. */
export function redactor(loadConfig) {
  return (text) => {
    let cfg;
    try {
      cfg = loadConfig();
    } catch {
      return text;
    }
    for (const p of SECRETS) {
      const v = get(cfg, p);
      if (typeof v !== 'string' || v.length < 4) continue;
      for (const form of new Set([v, encodeURIComponent(v)])) text = text.replaceAll(form, '•••');
    }
    return text;
  };
}
