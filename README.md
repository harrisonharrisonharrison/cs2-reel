# cs2-reel

Turns each of your CS2 matches into a kill reel, automatically: it finds new matches, downloads the
demo, works out your kills, records them in CS2 and joins them into one video.

```
Steam Web API ──► share code ──► Game Coordinator (bot) ──► demo URL ──► download .dem ──► clips.json
   (new match?)                     (match info)                                              │
                                                                                               ▼
                 reel.mp4 ◄── ffmpeg: title card, labels, fades ◄── clip_NN.mp4 ◄── CS2 + HLAE records each clip
```

## Setup

Requires Node 20 or newer. Music in reels also needs Python 3 with librosa (see Music).

```bash
npm install
cp config.example.json config.json
```

Fill in `config.json`:

| Field | Where to get it |
|---|---|
| `steamId` | Your SteamID64 (the 7656… number, e.g. from your profile URL or steamid.io) |
| `steamApiKey` | https://steamcommunity.com/dev/apikey |
| `authCode` | https://help.steampowered.com/en/wizard/HelpWithGameIssue/?appid=730&issueid=128 → "Access to Your Match History" → create an authentication code |
| `lastShareCode` | Same page: "Your most recently completed match token". Also shown in CS2 under Watch → Your Matches → share |
| `bot.accountName` / `bot.password` | A **second** Steam account (CS2 is free; the tool adds the licence). It talks to Valve's Game Coordinator to look up demo URLs. Don't use your main account |

On first login the bot asks for its Steam Guard code in the terminal. After that a refresh token is saved
to `data/bot-refresh-token.txt` and the password is no longer used, so you can remove it from the config.

Any field can also come from the environment: `STEAM_ID`, `STEAM_API_KEY`, `STEAM_AUTH_CODE`,
`STEAM_LAST_SHARE_CODE`, `BOT_ACCOUNT_NAME`, `BOT_PASSWORD`.

## Use

```bash
# A demo you already have (CS2 saves downloaded ones in game/csgo/replays/)
node src/cli.js players match.dem              # who's in it, with SteamIDs
node src/cli.js parse match.dem --steamid 7656…

# One match by share code: GC lookup → download → parse
node src/cli.js fetch CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx

# Everything since the last match seen; first run also includes lastShareCode
node src/cli.js poll

# Keep checking every 5 minutes, like Scope.gg does after each game
node src/cli.js watch --interval 300
```

Output goes to `data/matches/<matchId>/`: `match.dem` and `clips.json`. `data/state.json` records the last
share code seen and the status of each match. Each step is skipped when its output already exists, so a failed
match can be retried with `fetch`.

## clips.json

```jsonc
{
  "matchId": "3230642215713767580",
  "map": "de_mirage",
  "tickRate": 64,
  "player": { "steamId": "7656…", "name": "you" },
  "summary": { "rounds": 24, "kills": 21, "headshots": 9, "clips": 15, "reelSeconds": 98.4, "multiKills": 4 },
  "clips": [
    {
      "index": 2, "round": 2, "startTick": 12253, "endTick": 12965, "durationSeconds": 11.13,
      "roundKills": 2, "tags": ["2K", "SMOKE"],
      "kills": [{ "tick": 12509, "victim": "…", "weapon": "ak47", "headshot": true, "wallbang": false,
                  "noscope": false, "throughSmoke": false, "whileBlind": false, "teamKill": false }]
    }
  ]
}
```

How clips are built (change these under `clip` in the config):
- Each kill gets `preSeconds` before and `postSeconds` after it.
- Kills in the same round less than `mergeGapSeconds` apart share one clip, so a quick spray-down stays one shot.
- A window never starts before freeze time ends, and never runs into the next round.
- Warmup kills, suicides and team kills (unless `includeTeamKills`) are left out.
- Tags: `2K`/`3K`/`4K`/`ACE` (your kills that round), `HS` (every kill in the clip a headshot), `NOSCOPE`, `WALLBANG`, `SMOKE`.
- You can add `"camera"` to a clip to choose its camera moves (see Camera moves).

**Leaving a clip out.** Add `"skip": true` to a clip, or let the `skip` command do it:

```bash
node src/cli.js skip 3230642215713767580 4 7
```

A skipped clip stays in clips.json (and its recording stays on disk), but `record` doesn't record
it, and `reel`, `render` and `fragmovie` leave it out. `highlights` still lists it, marked ✗
`[skipped]`. `skip <match> 4 --undo` puts it back; run `reel` again afterwards. `skip` has to be
`true` or `false` without quotes: `"true"` is refused rather than quietly ignored.

**Missing files.** `reel` also leaves out any clip whose video file is gone (say, deleted by hand),
and says which. A clip whose `.wav` is gone goes in without game sound.

## Recording the reel (Windows)

Recording plays the demo in CS2 and captures it with [HLAE](https://www.advancedfx.org/), which
records frame by frame at a fixed frame rate, so clips come out smooth whatever your PC can manage
and start and stop on the exact demo tick.

You need:
- **HLAE**, a recent release (2.190 or newer), from https://github.com/advancedfx/advancedfx/releases
- **FFmpeg**, twice over: HLAE looks for it at `<HLAE folder>\ffmpeg\bin\ffmpeg.exe` (unpack an
  FFmpeg Windows build there, e.g. from https://www.gyan.dev/ffmpeg/builds/). The reel step also
  needs `ffmpeg` and `ffprobe` on your PATH, or set `reel.ffmpegPath` / `reel.ffprobePath`.
- Set `record.hlaePath` and `record.cs2Path` in `config.json` if they're not in the default places.

```bash
node src/cli.js render <match id>             # record, then build data/matches/<id>/reel.mp4
node src/cli.js record <match id>             # only record: data/matches/<id>/recording/clip_NN.mp4
node src/cli.js reel <match id>               # only (re)build the reel from the recording
node src/cli.js render match.clips.json       # a demo you parsed yourself
node src/cli.js render <id> <id> <id>         # several matches, one after the other
node src/cli.js watch --render                # fetch AND render every new match (or "autoRender": true)
```

What happens:
1. cs2-reel copies the demo to `game/csgo/cs2reel/`, starts a local websocket on
   `record.port` (31337), and launches CS2 through HLAE with `-insecure` and its in-game agent
   script (`hlae/cs2reel-agent.js`, loaded with `mirv_script_load`).
2. The agent connects back and takes orders: it runs console commands, reports the demo tick,
   keeps the camera on you (`spec_player`), and fires `mirv_streams record start` / `end`
   on the exact clip ticks.
3. For each clip the demo seeks to `prerollSeconds` before it (or just plays on, if the next
   clip is close), records, pauses. Each HLAE take is copied out as `clip_NN.mp4` + `clip_NN.wav`.
4. `reel` normalises every clip to one size and frame rate, adds a title card and a short label
   (`Round 7 · 3K · HS`) and fades, and joins it all into `reel.mp4`.
5. CS2 is quit once the match is recorded (`record.quitAfterMatch`), even if recording failed, so
   each demo is recorded in a fresh game. cs2-reel waits until `cs2.exe` has actually exited; a
   game still closing after `record.quitTimeoutSeconds` (60) is closed by force.

**Several matches.** `record` and `render` take any number of match ids (or clips.json files) and
go through them one after the other: start the game, record, quit, and with `render` build that
match's reel before starting the game for the next one. A match that fails doesn't stop the rest;
the end says which failed. With `"quitAfterMatch": false` the game stays open between matches
instead, and `poll`/`watch --render` follow the same setting.

If CS2 is already open with the agent connected, `record` uses it instead of starting another
(and quits it at the end, unless `quitAfterMatch` is off).
Run `node src/cli.js hlae-command` to print the launch command and start it yourself.

**How long it takes.** `record` says how much game time it's about to record, then after each clip
how long that clip took, the time so far and about how long is left (worked out from how fast
the clips so far went, so the guess settles after the first two or three):

```
recording 12 clips, 1m48s of game time
clip 1/12 (#2, round 2, ticks 12141-12965): done in 1m20s · 1m20s so far · about 14m40s left
…
recorded 12 clips (1m48s of game time) in 16m02s → data/matches/…/recording
```

At 240 fps expect several minutes of recording for every minute of game time; it depends on your
PC. `recording.json` keeps the times: `recordSeconds` for the whole run (launching CS2 and
loading the demo included), `footageSeconds`, and `recordSeconds` on each clip.
**Stretched 4:3.** To record in 4:3 and get the stretched look in a 16:9 reel, set the recording
to a 4:3 resolution and turn on `reel.stretch`:

```json
"record": { "width": 1440, "height": 1080 },
"reel":   { "width": 1920, "height": 1080, "stretch": true }
```

Each clip is then scaled to fill 1920×1080 edge to edge, the way stretched res looks in game. Without
`stretch`, a 4:3 clip keeps its shape with black bars at the sides. The title card and labels are
drawn after scaling, so their text is never stretched.

`record.gameCommands` sets up how the game looks while recording; the default hides the HUD apart
from the kill feed and the demo playback bar (`demo_ui_mode 0`), turns X-ray and voice off, and
mutes music. They're sent again once the demo has loaded. If the playback bar still shows up in
your clips, add `"demoui"` to `record.demoLoadedCommands`: it toggles the bar, so it hides it
when the demo opens with the bar showing. The build and date text CS2 draws in the bottom-left
corner is always turned off (`r_show_build_info 0`), whatever `gameCommands` says.

**Sound and the ending.** The finished sound is brought to `reel.loudness` (−14 LUFS, the level
YouTube plays at) with one gain for the whole reel, and a limiter keeps peaks under `reel.truePeak`
(−1 dB), so loud moments like gunfire over a drop never clip. Set `"loudness": null` to leave the mix
as it is. At the very end, the last frame holds for `reel.endHoldSeconds` (1 s) while the picture
fades to black over `reel.endFadeSeconds` (1.5 s), together with the music. The video, reels and
frag movies alike, also starts with a fade in from black over `reel.startFadeSeconds` (1 s), picture
and sound together (`0` turns it off).

**`-insecure` matters:** HLAE injects into the game, so CS2 must run with `-insecure` (cs2-reel
always adds it), which keeps it off VAC-secured servers. Close this CS2 before you go back to
matchmaking and start the game normally from Steam.

## Highlights and frag movies

Every clip gets a score for how impressive it is, worked out from the demo. Clips at or above
`highlights.minScore` (10) are highlights, marked ★.

```bash
node src/cli.js highlights <match id>            # this match's highlights, and why they scored
node src/cli.js highlights <match id> --all      # every clip, ranked
node src/cli.js record --best <match id>         # record only the highlights (much quicker)
node src/cli.js reel --best <match id>           # reel-best.mp4: only the highlights
node src/cli.js fragmovie                        # all recorded highlights of all matches
node src/cli.js fragmovie --top 20 --since 30d --title "December"
```

```
★  13  clip 8, round 7  3K NOSCOPE LOW HP
        +6 3K round, +4 no-scope, +2 5 HP left, +1 kill
```

What scores (all points are settings, under `highlights.weights`):

| | Points |
|---|---|
| Each kill / headshot | 1 / +1 |
| Your kills in the round: 2K, 3K, 4K, ACE | 2, 6, 12, 22 (for every clip of the round) |
| Each extra kill within 1 s / 2 s of the one before | 2 / 1 |
| Won clutch, by enemies left when you became the last alive: 1v1 … 1v5 | 4, 8, 13, 19, 26 |
| Flick: aim moved 35° / 70° in the 0.2 s before the kill | 2 / 5 |
| Knife, zeus | 8, 6 |
| No-scope, jumpshot (+3 more with a sniper), while flashed | 4, 3, 3 |
| Wallbang, through smoke, sniper kill from 40 m+, 20 HP or less | 2 each |
| One tap (headshot with the first bullet), eco kill vs a full buy | 2 each |
| Entry kill, round-winning kill, deagle headshot | 1 each |
| Kill in a clutch you lost / after the round was over | 1 / −2 |

The thresholds (35°, 40 m, 20 HP, eco values…) are settings too: see `DEFAULT_RULES` in
`src/highlights.js`, and set any of them under `highlights`. Two examples:

```json
"highlights": { "minScore": 8, "flickDegrees": 45, "weights": { "knife": 15, "multiKill": { "2": 3, "3": 8, "4": 15, "5": 30 } } }
```

A highlight brings the other clips of its round along, so a 3K split over three clips stays whole.
The facts each score is built from (flick angle, clutch, eco…) are saved in `clips.json`, so
changing the settings re-scores every match, even ones whose demo is deleted.

`fragmovie` takes the recorded highlight clips of every match (or the match ids you name) into one
video, saved as `data/fragmovies/fragmovie-<date>.mp4`. `--order build` (default) goes from good
to best, so the best round comes last; `date` keeps the order you played them in; `score` puts the
best first. `--top N` keeps the N best clips, whole rounds at a time. Highlights that were never
recorded are listed so you can record them with `record --best`.

## Motion blur and slow motion

Clips are recorded at 240 fps (`record.fps`), four frames for every frame of the 60 fps reel, and
the reel step uses the extra frames two ways:

- **Motion blur:** at normal speed, each reel frame blends four recorded frames, like a film
  camera's shutter (`effects.motionBlur`).
- **Slow motion on the kills where speed is the point:** around a kill tagged `FLICK` or `ONE TAP`
  (see Highlights), the clip drops to 0.25× from 0.4 s before the kill to 0.3 s after it. At that
  speed every recorded frame is shown once, so slow motion is made of real frames, not
  in-between ones ffmpeg guesses. The game sound slows with it and drops in pitch.

Both apply to match reels and frag movies. Settings, under `effects`:

```json
"effects": {
  "motionBlur": true,
  "slowMotion": true,
  "slowMotionTags": ["FLICK", "ONE TAP"],
  "slowMotionSpeed": 0.25,
  "slowMotionBefore": 0.4,
  "slowMotionAfter": 0.3
}
```

Recording at 240 fps takes about four times as long as at 60, and the clip files are bigger. For
smooth slow motion, `record.fps` must be at least `reel.fps / slowMotionSpeed` (60 / 0.25 = 240).
Clips recorded at 60 fps get no blur, and their slow motion repeats frames (the reel step warns).
Re-record them to get both.

## The look (color grade)

Every clip gets a color grade right after it's scaled, so labels and beat flashes stay clean on
top. `reel.look` picks it:

- `"fragmovie"` (default): denser midtones, more contrast and color, teal shadows, warm highlights,
  darker corners and a little sharpening. CS2 maps are bright and flat, so this gives them weight.
- `"clean"`: the same contrast and color, without the tint.
- `"cold"`: blue shadows, steel highlights, less color.
- a `.cube` file: a LUT of your own (from a LUT pack, or exported from Resolve or Premiere).
- `false`: no grade.

```json
"reel": { "look": "fragmovie", "lookStrength": 1, "vignette": null, "sharpen": null }
```

`lookStrength` (0 to 1) blends the look with the original, so 0.6 is a lighter version of any look,
your own LUTs included. `vignette` (0 to 1) and `sharpen` (an unsharp amount, around 0.3 to 0.8)
override the look's own; a `.cube` of your own gets neither unless you set them.

The looks are real LUTs: a small color function (`src/record/look.js`) is baked into a 33×33×33
`.cube` that ffmpeg's `lut3d` applies. To see one on your footage, or use it elsewhere:

```bash
node src/cli.js look --preview matches/<match id>/recording/clip_03.mp4 --at 4
```

```bash
node src/cli.js look cold --out cold.cube
```

The first writes a before/after picture (`--at` is the second of the clip to show). The second
saves the look as a `.cube` for Premiere, DaVinci Resolve or OBS. The vignette and sharpening
aren't part of the exported `.cube`: a LUT can't hold them, since they depend on where a pixel is,
not its color. The grade adds about 12 ms per 1080p frame on four cores, about a minute for a
75 s reel, and less with more cores.

## Cinematics

Shots you record yourself (a flythrough of the site, a slow pan over the team before the round)
can go right before or right after a clip. Put them in a `cinematics` folder in the match's folder,
`data/matches/<match id>/cinematics/` (next to `recording/`), named after the clip they belong to.
The number is the clip's number in clips.json, as `highlights` shows it:

```
clip07-before.mp4     plays right before clip 7
clip07-after.mp4      plays right after it
clip07-before-2.mp4   a second one before clip 7, after clip07-before.mp4 (-2, -3… set the order)
```

The leading zero, `-` or `_`, and capitals don't matter (`clip7_after.MOV` works); mp4, mov, mkv,
avi and webm are read. A video in the folder that doesn't follow the scheme is listed when the reel is
built, and so is a cinematic whose clip isn't in the video (skipped, or not a highlight in a
`--best` reel or a frag movie). For a match you parsed from a clips.json file, the folder is
`<name>.cinematics` next to `<name>.recording`. Frag movies use each match's own folder.

- **Straight cuts:** a clip and its cinematics play as one piece, with no fade between them. The
  usual quick fades sit at the outer edges of the group.
- **Fit to the beat:** with music, the sync may shorten a cinematic to put the cuts and kills around
  it on the beat. It only cuts time out of the middle, so its first `reel.cinematicKeepStartSeconds`
  (1 s) and last `reel.cinematicKeepEndSeconds` (1 s) always play out, and a
  `reel.cinematicCrossfadeSeconds` (0.25 s) crossfade covers the cut, picture and sound. A cinematic
  isn't limited by `music.maxTrimSeconds`: all of its middle may go. To keep more of it, set
  `reel.cinematicMaxCutSeconds` (say `2`), or make the kept start and end longer. The log says how
  much was cut: `cinematic clip07-before.mp4, before clip #7, 2.40s cut from its middle`.
- **Without music**, cinematics play whole.
- **Look and sound:** they get the same size, frame rate and color grade as the clips, and keep their
  own sound if they have any (it's mixed under the music like game sound). They get no label, flash
  or slow motion.

## Camera moves

Highlight clips (see Highlights) get camera moves while they are recorded. The camera is moved by
the in-game agent (HLAE's `mirv_script`), keyframe by keyframe, from a plan made from the demo:
where you walked, where you looked and where the people you killed stood. Each round with a
highlight gets one lead-in, taken in turn from this list, skipping ones that don't fit:

| Move | What it does | Skipped when |
|---|---|---|
| `flyIn` | Starts wide, behind and above you, 1.75 s before the clip, and glides in. It ends exactly at your eye position and view angle on the clip's first tick, then switches to first person, so the cut can't be seen. | the round started less than 0.5 s earlier |
| `chase` | Follows a little behind and above you along the path you actually walked, then drops into your eyes. | you walked less than 90 units |
| `orbit` | A slow half circle around you at a short radius (90 units, because of walls), ending behind you. | |
| `reverseChase` | Ahead of you, looking back at you as you come, then into first person right before the clip. | you walked less than 70 units |

And during or after the clip:

- **Bullet cam:** on the longest `ONE TAP`, `LONG SHOT` or `NOSCOPE` kill of a clip (more than
  150 units away), the camera leaves your eyes as the shot is fired, flies down the line of the
  bullet, stops short of the victim and watches the body fall, in slow motion
  (`effects.slowMotionSpeed`, even with `effects.slowMotion` off). Never for wallbangs: the camera
  would fly through the wall. It flies to where the victim was on their last alive tick and stays
  on that spot: once a player is dead, a demo's position for them can follow their spectator
  camera around the map. It is skipped when those positions disagree with the distance in the kill
  event, and for bot victims (bots all share one ID in a demo, so their positions can't be told
  apart). When it's skipped, `highlights` says why under the clip (`[cam: no bulletCam]`, then e.g.
  `no bulletCam: the victim is a bot …`), and so does the recording log. The pull-out likewise
  stops if you die.
- **Pull-out:** after the last kill of a big highlight (score 15 or more), the camera leaves your
  eyes and rises for a second before the next clip.

The recording starts at the lead-in, so clips with camera moves are a little longer. The moves only
know where players walked, not the map's walls, so the camera is kept within 160 units of your
path and at most 80 units above your eyes. In tight spots a move can still clip into a wall; turn
that move off, or shorten it (`flyIn.distance`, `orbit.radius`).

During a move the spectator camera is switched to free camera (`spec_mode 4`), so your player
model shows and the first-person gun doesn't, and back to first person (`spec_mode 2`) after it.
The game takes a frame or two to switch, so the agent works around the switches:

- A move that opens a clip takes over during the pre-roll (`freeLeadTicks`, 16 ticks), so the
  free camera is in place on the first recorded frame.
- First person is asked for `eyeSwitchTicks` (2) before a move ends in your eyes, while the
  camera is all but there, so no frame shows the free camera from inside your head.
- A move that closes a clip (the pull-out) holds its last pose until the recording stops.

The camera runs on the game's interpolated time, so it moves every frame at 240 fps instead of
once a tick, and glides through its keyframes on a smooth curve. Paths and aim points are
smoothed over about a third of a second (`smoothSeconds`), so the camera rides through strafing,
crouching and mouse twitches; each lead-in still ends exactly on your eyes and view. The bullet
cam waits in your eyes until the shot, then flies with the bullet, speeding up and braking
smoothly (about 3000 units a second of game time, 0.12–0.45 s), and watches the body fall.

Settings, under `camera` (every setting is in `src/record/camera.js`):

```json
"camera": {
  "enabled": true,
  "onlyHighlights": true,
  "leadInMoves": ["flyIn", "chase", "orbit", "reverseChase"],
  "leadInSeconds": 1.75,
  "bulletCam": { "enabled": true, "tags": ["ONE TAP", "LONG SHOT", "NOSCOPE"] },
  "pullOut": { "enabled": true, "minScore": 15 }
}
```

### Choosing the moves for a clip

`highlights <match>` shows which moves each clip will get, as a `[cam: …]` tag after its tags:

```
★  13  clip 8, round 7  3K NOSCOPE LOW HP  [cam: flyIn, bulletCam]
★  11  clip 9, round 7  3K HS LOW HP  [cam: orbit, pullOut (clips.json)]
★   9  clip 7, round 7  3K LOW HP  [cam: none (clips.json)]
    5  clip 1, round 1  HS ONE TAP ENTRY  [cam: chase; bulletCam doesn't fit (clips.json)]
```

No tag means first person all the way. To choose a clip's moves yourself, add `"camera"` to that
clip in the match's `clips.json` (`data/matches/<match id>/clips.json`):

| `"camera"` | Moves |
|---|---|
| missing, or `"auto"` | chosen automatically, as above |
| `"none"` | none: first person all the way |
| `"orbit"` | exactly this one |
| `["flyIn", "bulletCam", "pullOut"]` | exactly these: a lead-in (the first of the four that fits), the bullet cam, the pull-out |

```jsonc
{ "index": 9, "round": 7, "startTick": 43712, …, "camera": ["orbit", "pullOut"] }
```

A choice made in `clips.json` wins over the automatic rules: the bullet cam can be used on any kill
(not only one taps, long shots and no-scopes) and the pull-out after any clip, whatever its score.
It still needs the moment to fit (the bullet cam needs a victim more than 150 units away and no
wall in between; a chase needs you to have walked), so check `highlights` after editing: a
chosen move that doesn't fit shows as "doesn't fit". A misspelled move stops `record` before
the game starts. Choosing moves doesn't make a clip a highlight: `--best` still records only
highlights. The choices survive fetching the match again.

`"leadInMoves": ["flyIn"]` uses the fly-in every time; `"enabled": false` records every clip in
first person as before. If the spectator modes are numbered differently in your CS2 build (the
player's gun stays on screen during a move, or the view doesn't go back to first person), change
`freeModeCommand` and `eyeModeCommand`.

## Music

A song can go under a match reel or a frag movie, and every now and then a kill lands exactly on a
beat. Not every kill: most clips play out as they were recorded, and the beat hits stay special.

**Setup (once):** install Python 3, then the beat detector's one library:

```bash
pip install -r tools/requirements.txt
```

**Use:** put an mp3 (or m4a, wav, flac, ogg) in the `music/` folder, then:

```bash
node src/cli.js beats                          # find the beats of every song in music/
node src/cli.js reel 3230642215713767580 --music phonk
node src/cli.js fragmovie --top 20 --music "drift.mp3"
```

`--music` takes a file path, a file name in `music/`, or just the start of one. Set `music.file` in
`config.json` to use a song every time (`--music none` turns it off once). `render` checks the
song before it starts recording, so a missing song or Python problem shows up right away.

`beats` prints what it found, like `drift.mp3: 128.0 BPM, 2:47 long, 356 beats, 89 bars, 31 accents,
drops at 0:45, 1:52`, and saves it next to the song as `drift.beats.json`. Reels do this on their own
the first time a song is used; after that it comes from that file.

**What the beat detector finds** (`tools/beats.py`, using librosa):

- **Beats.** Most frag-movie music (house, EDM, hip-hop, phonk) is made on a fixed grid, so the
  detector fits one steady grid (tempo and phase) to the whole song, placed by where the kicks
  hit. That keeps every beat within a few milliseconds from the first bar to the last; a beat
  tracker on its own drifts and can settle on the off-beat. Songs that don't keep a steady tempo
  fall back to the tracker's beats (`"steady": false` in the beats file).
- **Bars**: the first beat of every 4, from where the bass comes in and the chords change.
- **Accents**: the hardest-hitting beats.
- **Drops**: bars after which the next two bars carry much more bass than the two before, each
  with a strength (0–1). Smaller steps up are **lifts**.

`beats` prints them, e.g. `eotn.mp3: 154.0 BPM, 2:09 long, 334 beats, 84 bars, 41 accents, drops at
0:12, 0:50, 1:40`. If a drop sits a beat early or late to your ear, edit `drops` in the song's
`.beats.json`: it is only rewritten if the song file changes (or `beats --force`).

**How kills get onto beats.** Drops come first, then phrases, then cuts:

1. **Where the song starts.** Every bar of the song is tried as the starting point (it plays from
   there as the first clip starts). The one chosen puts the song's drops on the best kills in
   reach: a drop goes to a high-scoring clip if the timeline can get its kill there. Starting on a
   phrase start is preferred when it costs nothing.
2. **Drops on kills.** To get a kill onto a drop, dead time comes off the clips before it (as many
   as it takes), so the kill hits exactly on the drop.
3. **Kills on phrase starts.** Songs are built in phrases of 4 or 8 bars, and a phrase start is
   where the music resets. Between drops, a kill goes onto each phrase start (every `phraseBars`
   bars, 4) that one is in reach of; a phrase that no kill can reach is skipped. Phrases are
   counted from the song's first drop, since a drop starts a phrase in the song itself (or, with
   no drops, from where the music starts). At most one kill per phrase, and never at the cost of a
   drop.
4. **Cuts on the beat.** Then every cut between clips (and the reel's end) is moved onto a beat
   (`cutOn`). Between two synced kills the amount trimmed is already fixed, so this only spreads
   it differently over the clip ends in between: the synced kills stay exactly where they are.
   After the last one, a cut moves back at most one beat (about 0.4 s at 154 BPM). A cut stays
   where it is only when reaching a beat would take a kill off its phrase.

**Which kills can land on a beat.** Only a clip's first kill, its last kill, or an HE grenade kill;
the kills in the middle of a multi-kill play out as they happened. When more than one could land,
the clip's key kill gets a little preference: the slowed-down one (a flick or a one tap), else the
last (the end of a multi-kill).

**The flash.** Every kill that lands gets a quick white flash: on a drop a strong one (0.7 for about
two frames, fading over two more; `dropFlash: false` turns it off), on any other beat a short, faint
one (`beatFlash`, 0.35, for one frame and half that for the next; `0` turns it off).

Kills are only moved by trimming dead time:

- the start of a clip, always keeping `minLeadSeconds` (1.5 s) before its first kill, and
- the end of a clip, always keeping `minTailSeconds` (1 s) after its last kill.

At most `maxTrimSeconds` (2 s) comes off either end of a clip. Nothing is sped up or slowed down
for the music, nothing between kills is cut, a camera lead-in or pull-out is never trimmed, and if
nothing is in reach the clip stays as it was. The song fades out at the end, and the game sound
stays under it, quieter. Picture and sound are put together frame-exact, so a kill on a beat is
within a few milliseconds of it in the finished video.

The log says which kills landed where:

```
video: part 3/12 (6.2s, kill on the drop at 11.85s)
video: part 4/12 (7.0s, kill on the phrase start at 18.09s)
music: eotn.mp3 (154 BPM, from 1.1s): 5 of 12 kills on the beat, 2 of 2 drop(s) on a kill, 9 of 12 cuts on the beat
```

Settings, under `music`:

```json
"music": {
  "file": "",
  "folder": "music",
  "python": "python",
  "volume": 0.9,
  "gameVolume": 0.45,
  "offsetSeconds": 0,
  "startOnDownbeat": true,
  "fadeOutSeconds": 2.5,
  "sync": true,
  "phraseBars": 4,
  "cutOn": "beat",
  "minScore": 0,
  "minLeadSeconds": 1.5,
  "minTailSeconds": 1.0,
  "maxTrimSeconds": 2.0,
  "dropsFirst": true,
  "dropFlash": true,
  "beatFlash": 0.35
}
```

- Fewer kills on the beat: `phraseBars: 8` (every 8 bars). `phraseBars: 0` leaves only the drops.
- `cutOn`: `"beat"`, `"bar"` (fewer cuts land, since a bar is 4 beats away), or `false` to leave
  the cuts where they fall.
- `offsetSeconds` skips the song's intro; `minScore` keeps phrase hits for the bigger clips.
- `python`: the Python to run (`python` on Windows, `python3` elsewhere, or a full path).
- `sync: false` keeps the music but doesn't move any kill or cut.
- `dropsFirst: false` starts the song on its first bar after `offsetSeconds` and doesn't plan
  around drops (they still count as the best beats to land on).
- `dropFlash: false` turns off the drop flash; `beatFlash` sets how strong the beat flash is (0 to 1;
  0.3–0.4 reads as a flicker, 0 turns it off).

## Unreal Engine

`unreal` turns a match's clips into Level Sequences for Unreal Engine 5, for a better-looking
render of the same moments. Everything comes from the demo, so it doesn't need CS2, HLAE or
Source 2 Filmmaker, and it runs on any computer:

```bash
node src/cli.js unreal <match id>                 # every clip
node src/cli.js unreal <match id> --best          # only the highlights
node src/cli.js unreal <match id> --clip 3,7      # these clips
node src/cli.js unreal demo.dem --steamid <id>    # a demo you have
```

It writes `data/matches/<id>/unreal/clipNN.json` (or `<demo>.unreal/`, or `--out DIR`) and prints
a line to paste into Unreal's Output Log, with the console switched to **Cmd**:

```
py "C:/…/cs2-reel/tools/unreal/cs2reel_import.py" "C:/…/data/matches/<id>/unreal"
```

That makes `/Game/CS2Reel/<id>/clipNN` for each clip. Importing a clip again replaces its sequence.
Each sequence holds:

- **The camera:** a CineCamera in your eyes, or flying the clip's camera moves (fly-in, chase,
  orbit, bullet cam, pull-out), as `highlights` lists them. A camera cut points at it, so Movie
  Render Queue renders it as is. `--pov` (or `unreal.camera: "pov"`) keeps it in your eyes.
- **Every player**, moving and turning as in the demo, crouching, and hidden while dead. They're
  cylinders (blue CT, orange T) unless you set a character (below). You're marked with ★.
- **Grenades in flight**, as small spheres.
- **A marker on every kill** in the timeline (★ for yours), and a Play Rate track that slows the
  bullet cam down like the reel does.

The file also has every player's weapon changes, everyone's shots and the clip's tags, for anything
you add yourself.

**One-time setup:**

1. Unreal Engine 5 with the **Python Editor Script Plugin** on (Edit > Plugins).
2. A map importer for the CS2 map: [Source2Unreal](https://github.com/Keanoski/Source2Unreal)
   (free, beta, Unreal 5.7), or Adenex's S2 Maps Tool (paid, Unreal Marketplace).
3. Optionally a character: set `unreal.playerMesh` to a Skeletal Mesh, and `unreal.animations` to
   one animation per movement state. The demo has no body animation, only where each player is and
   how fast they move, so the export splits each player's time into `idle`, `walk`, `run`,
   `crouch`, `crouchWalk` and `jump` stretches. The importer puts your animation on each one, sped
   up or slowed to the player's speed. `speed` is how fast (game units per second) the animation was
   made to move; running is about 250 and walking about 130. A missing state falls back to a close
   one, for example crouch to idle. With the Third Person template's mannequin, the setting looks
   something like this (check the asset paths in your project):

   ```json
   "unreal": {
     "playerMesh": "/Game/Characters/Mannequins/Meshes/SKM_Manny",
     "meshYawOffset": -90,
     "animations": {
       "idle": { "asset": "/Game/Characters/Mannequins/Anims/Unarmed/MM_Idle" },
       "walk": { "asset": "/Game/Characters/Mannequins/Anims/Unarmed/Walk/MF_Unarmed_Walk_Fwd", "speed": 160 },
       "run": { "asset": "/Game/Characters/Mannequins/Anims/Unarmed/Jog/MF_Unarmed_Jog_Fwd", "speed": 300 },
       "jump": { "asset": "/Game/Characters/Mannequins/Anims/Unarmed/Jump/MM_Jump" }
     }
   }
   ```

**Lining up with the map.** Positions are converted to Unreal's space: game units × `unreal.scale`
(2.54, since maps are built in inches) in centimeters, with Y mirrored (`unreal.mirrorY`), because
Source's Y points left and Unreal's right. If your importer placed the map differently, the players
float or stand mirrored. Fix it with `unreal.offset` (centimeters, `[x, y, z]`), `scale` or
`mirrorY: false`, and export again. A quick check: open a clip, pause on a frame where you stand in
a doorway, and see that your cylinder is in it.

**Smooth renders.** The keys are the demo's 64 ticks a second, and Unreal blends between them. Keep
the sequence at 60 fps (add `--fps=30`, say, after the folder in the `py` line for another rate), render with Movie Render Queue (not
a screen recording), and use its temporal samples for motion blur.

**Settings** (`unreal` in config.json): `camera` (`director` or `pov`), `fov` (106.26: CS2's 90
on a 16:9 screen), `padSeconds` (0.5 s before and after each clip), `grenades`, `shots`,
`contentPath`, `keyStep` (keep every Nth tick: 2 halves the import time), and the locomotion
thresholds `idleSpeed`, `runSpeed`, `crouchAt` and `minSegmentSeconds`.

**Not in the export:** aiming up and down (bodies only turn), weapon models, muzzle flashes, smoke
clouds and fire. The demo has to still be on disk: like recording, the export reads it, so set
`cleanup.deleteDemoAfterReel` to false for matches you want to bring into Unreal later.

## Disk space and cleanup

A demo is 100–300 MB, and cs2-reel briefly holds two copies of each one. Here is what each file is
and when it goes:

| What | Where | Deleted |
|---|---|---|
| Demo copy CS2 plays | `game\csgo\cs2reel\cs2reel_<id>.dem` | Automatically when recording ends (`cleanup.deleteStagedDemo`, on by default). If CS2 still holds it, the next recording or `cleanup` removes it |
| Raw HLAE takes | `data/matches/<id>/recording/takes/` | Automatically, even when recording fails (unless `record.keepTakes`) |
| Reel build files | `data/matches/<id>/recording/reel-work/` | Automatically, even when the reel fails (unless `reel.keepWork`) |
| Half-finished download | `data/matches/<id>/match.dem.part` | Automatically when the download fails |
| Downloaded demo | `data/matches/<id>/match.dem` | Automatically once the reel is built (`cleanup.deleteDemoAfterReel`, on by default), or with `cleanup` |
| Recorded clips | `data/matches/<id>/recording/` | With `cleanup --clips`, or automatically with `cleanup.deleteClipsAfterReel: true`. Both keep the highlight clips for `fragmovie`: add `--include-highlights`, or set `cleanup.keepHighlightClips: false`, to delete those too |
| The reel | `data/matches/<id>/reel.mp4` | Only with `cleanup --all` |

```bash
node src/cli.js cleanup --dry-run           # see what would go, and how much space it frees
node src/cli.js cleanup                     # demos of matches that have a reel + leftovers
node src/cli.js cleanup --clips             # ...and their recorded clips, except highlights (keeps reel.mp4)
node src/cli.js cleanup --all --older-than 30d   # whole match folders, reels included (asks first)
node src/cli.js cleanup 3230642215713767580 # just this match
```

`cleanup` keeps the demo and clips of any match without a `reel.mp4`, so you can still render it;
use `--all` to delete those too. It only touches files cs2-reel made: the match folders under
`data/` and `cs2reel_*.dem` copies in CS2's folder. A demo you parsed yourself is never deleted.
Once a match's demo is gone, re-recording it means downloading it again with `fetch <share code>`,
which only works while Valve still has it (a few weeks). Set `cleanup.deleteDemoAfterReel: false`
to keep demos instead.

## Limits

- Valve keeps matchmaking demos for only a few weeks, so run `watch` (or `poll` on a schedule) to fetch them soon after each match.
- Only official Valve matchmaking (Premier, Competitive, Wingman) has share codes. FACEIT demos come from the FACEIT Data API instead (not built yet).
- The bot account can't be in a CS2 game at the same time, since it would take over the GC session.
- Recording only runs on Windows. The fetch, parse and reel steps run anywhere with Node and ffmpeg.
- The recorder has been tested against a simulated game (see `test/helpers/fakeCs2.js`), not yet
  against a real CS2 + HLAE install. CS2 updates sometimes break HLAE until a new HLAE release arrives.
  The same goes for the camera moves: the plans are checked on a real demo, and the agent's camera
  control on the simulated game, so the first real recording is where to check them.

## Tests

```bash
npm test
TEST_DEMO=/path/to/any/cs2.dem npm test   # also runs the end-to-end download + parse test
```

`test/record.test.js` runs the real in-game agent script against a fake CS2/HLAE
(`test/helpers/fakeCs2.js`) and checks every clip is recorded on its ticks, the camera follows the
player, and the reel comes out the right length (needs ffmpeg).
