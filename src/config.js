import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CAMERA } from './record/camera.js';
import { DEFAULT_MUSIC } from './music.js';

export const DEFAULTS = {
  steamId: '',
  steamApiKey: '',
  authCode: '',
  lastShareCode: '',
  bot: { accountName: '', password: '' },
  dataDir: './data',
  pollIntervalSeconds: 300,
  clip: {
    preSeconds: 4, // footage kept before a kill
    postSeconds: 2, // footage kept after a kill
    mergeGapSeconds: 2, // kills whose windows are this close become one clip
    includeTeamKills: false,
  },
  // Clip scoring for frag movies: minScore, the rules in src/highlights.js (DEFAULT_RULES),
  // and weights to override any of DEFAULT_WEIGHTS, e.g. { "weights": { "knife": 12 } }.
  highlights: { minScore: 10, weights: {} },
  // Motion blur, and slow motion on kills where speed is the impressive part (src/record/effects.js)
  effects: {
    motionBlur: true, // blend the extra recorded frames (record.fps / reel.fps of them)
    slowMotion: true,
    slowMotionTags: ['FLICK', 'ONE TAP'], // kills with any of these tags slow down
    slowMotionSpeed: 0.25,
    slowMotionBefore: 0.4, // seconds of the clip before the kill that play slowed…
    slowMotionAfter: 0.3, // …and after it
  },
  // Camera moves around highlight clips (src/record/camera.js has every setting)
  camera: DEFAULT_CAMERA,
  // A song under reels and frag movies, with a kill on the beat now and then (src/music.js)
  music: DEFAULT_MUSIC,
  // What `fragmovie` does when its options aren't given
  fragmovie: {
    top: null, // only the N best clips
    order: 'build', // 'build' (best last), 'date' or 'score'
    since: '', // only matches from the last 30d, 2w, 12h…
    minScore: null, // instead of highlights.minScore
    title: '', // the title card's first line (empty: the player's name)
    preset: '', // a beat preset made on the web page's timeline: its marks decide where kills land
    fillGaps: false, // with a preset: play extra clips where two marks are too far apart for two
  },
  autoRender: false,
  cleanup: {
    deleteStagedDemo: true, // the demo copy in game/csgo/cs2reel, as soon as recording ends
    deleteDemoAfterReel: true, // data/matches/<id>/match.dem once reel.mp4 is built
    deleteClipsAfterReel: false, // data/matches/<id>/recording once reel.mp4 is built…
    keepHighlightClips: true, // …except the highlight clips, the frag movie's footage
  }, // record and build the reel as soon as poll/watch finds a match
  record: {
    // HLAE.exe of the AGR2 fork (github.com/adenexvfx/advancedfx-agr2), which adds mirv_agr2
    hlaePath: 'C:\\Program Files (x86)\\HLAE\\HLAE.exe',
    // what each clip is recorded as: 'agr2' (animation for Unreal's AGR2 importer: players, bones,
    // weapons, grenades, the camera and the kill feed), 'video' (mp4 + wav, for reel and fragmovie)
    // or 'both' in one pass
    output: 'agr2',
    agr2: {
      fps: 60, // animation samples per second (mirv_agr2 fps)
      // agr2 only: the game steps exactly 1/fps per frame (host_framerate), so samples are evenly
      // spaced instead of following the real frame rate; playback goes as fast as the PC renders
      lockFrameRate: true,
      killfeed: 1, // 0 off, 1 kills by the player you watch, 2 every kill
      players: true,
      weapons: true,
      projectiles: true, // grenades
      camera: true, // the rendered camera, camera moves included
      viewmodels: true, // first-person arms and weapon
    },
    cs2Path: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Counter-Strike Global Offensive',
    port: 31337,
    width: 1920,
    height: 1080,
    // Recording frame rate: 4 frames per reel frame (reel.fps 60) gives effects.js its motion
    // blur and smooth 0.25× slow motion. Recording takes about 4× longer than at 60.
    fps: 240,
    launchOptions: '-steam -insecure +sv_lan 1 -window -console -novid',
    launchTimeoutSeconds: 240,
    quitAfterMatch: true, // quit CS2 after each match, so every demo is recorded in a fresh game
    quitTimeoutSeconds: 60, // a game still closing after this long is closed by force
    prerollSeconds: 2, // demo plays this long before each clip so the camera settles
    maxPlayThroughSeconds: 15, // closer than this, play to the next clip instead of seeking
    ffmpegArgs: '-c:v libx264 -preset fast -crf 16 -pix_fmt yuv420p',
    keepTakes: false,
    gameCommands: [
      'cl_draw_only_deathnotices 1', // hide the HUD except the kill feed
      'demo_ui_mode 0', // no demo playback bar (timeline) on screen
      'spec_show_xray 0',
      'voice_enable 0',
      'volume 0.5',
      'snd_musicvolume 0',
    ],
    // Run once each demo has loaded, after gameCommands are sent again. For toggles such as
    // "demoui", which flips the playback bar: use it only if the bar still shows on load.
    demoLoadedCommands: [],
  },
  reel: {
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    width: 1920,
    height: 1080,
    fps: 60,
    crf: 18,
    preset: 'medium',
    titleCard: true,
    titleSeconds: 2.5,
    labels: true,
    labelSeconds: 2.5,
    fadeSeconds: 0.25,
    fontFile: '',
    keepWork: false,
    stretch: false, // fill the frame instead of adding black bars (4:3 recordings → stretched 16:9)
    look: 'fragmovie', // color grade: 'fragmovie', 'clean', 'cold', a .cube LUT file, or false
    lookStrength: 1, // 0 to 1: how much of the look
    vignette: null, // 0 to 1: darker corners (null: the look's own)
    sharpen: null, // unsharp amount, 0 = none (null: the look's own)
    loudness: -14, // LUFS of the finished sound (YouTube's level); null leaves the mix as it is
    truePeak: -1, // dB: a limiter keeps peaks under this, so nothing clips
    endHoldSeconds: 1, // the last frame holds this long at the very end...
    endFadeSeconds: 1.5, // ...while the picture fades to black over this long
    startFadeSeconds: 1, // the video fades in from black over this long (0: no fade in)
    // cinematics (see cinematics.js): with music, time may be cut out of their middle; this much of
    // their start and end always plays, and a crossfade this long covers the cut
    cinematicKeepStartSeconds: 1,
    cinematicKeepEndSeconds: 1,
    cinematicCrossfadeSeconds: 0.25,
    cinematicMaxCutSeconds: null, // the most the sync may cut from one cinematic (null: all of its middle)
  },
};

export const ENV = {
  STEAM_ID: ['steamId'],
  STEAM_API_KEY: ['steamApiKey'],
  STEAM_AUTH_CODE: ['authCode'],
  STEAM_LAST_SHARE_CODE: ['lastShareCode'],
  BOT_ACCOUNT_NAME: ['bot', 'accountName'],
  BOT_PASSWORD: ['bot', 'password'],
  HLAE_PATH: ['record', 'hlaePath'],
  CS2_PATH: ['record', 'cs2Path'],
};

/** JSON.parse, but the error never quotes the file: what's around a typo may be a password. */
export function parseConfig(text, file = 'config.json') {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    const at = /position (\d+)/.exec(err.message);
    const line = at ? ` (near line ${text.slice(0, Number(at[1])).split('\n').length})` : '';
    throw new Error(`${file} isn't valid JSON${line}: look for a missing comma or quote, or a single \\ in a path.`);
  }
}

export function configPath() {
  return process.env.CS2_REEL_CONFIG || 'config.json';
}

export function loadConfig(file = configPath()) {
  let fromFile = {};
  if (fs.existsSync(file)) fromFile = parseConfig(fs.readFileSync(file, 'utf8'), file);

  const cfg = {
    ...DEFAULTS,
    ...fromFile,
    bot: { ...DEFAULTS.bot, ...fromFile.bot },
    clip: { ...DEFAULTS.clip, ...fromFile.clip },
    record: { ...DEFAULTS.record, ...fromFile.record, agr2: { ...DEFAULTS.record.agr2, ...fromFile.record?.agr2 } },
    reel: { ...DEFAULTS.reel, ...fromFile.reel },
    effects: { ...DEFAULTS.effects, ...fromFile.effects },
    cleanup: { ...DEFAULTS.cleanup, ...fromFile.cleanup },
    camera: mergeCamera(fromFile.camera),
    music: { ...DEFAULT_MUSIC, ...fromFile.music },
    fragmovie: { ...DEFAULTS.fragmovie, ...fromFile.fragmovie },
    highlights: {
      ...DEFAULTS.highlights,
      ...fromFile.highlights,
      weights: { ...DEFAULTS.highlights.weights, ...fromFile.highlights?.weights },
    },
  };
  for (const [name, keyPath] of Object.entries(ENV)) {
    if (!process.env[name]) continue;
    let target = cfg;
    for (const k of keyPath.slice(0, -1)) target = target[k];
    target[keyPath.at(-1)] = process.env[name];
  }
  cfg.dataDir = path.resolve(cfg.dataDir);
  return cfg;
}

export function requireFields(cfg, fields) {
  const missing = fields.filter((f) => !f.split('.').reduce((o, k) => o?.[k], cfg));
  if (missing.length) {
    throw new Error(`Missing config: ${missing.join(', ')} (set them in config.json, see config.example.json)`);
  }
}

function mergeCamera(c = {}) {
  const out = { ...DEFAULT_CAMERA, ...c };
  for (const [k, v] of Object.entries(DEFAULT_CAMERA)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = { ...v, ...c[k] };
  }
  return out;
}
