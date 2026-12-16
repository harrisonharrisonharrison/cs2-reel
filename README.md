# cs2-reel

Finds your new CS2 matches, downloads their demos and works out which moments to clip.
This is the first half of an automatic kill-reel pipeline:

```
Steam Web API ──► share code ──► Game Coordinator (bot) ──► demo URL ──► download .dem ──► clips.json
   (new match?)                     (match info)                                              │
                                                                         recorder (next step) ◄┘
```

`clips.json` lists every one of your kills, grouped into clip windows in demo ticks, ready for a recorder
(HLAE, or CS2 driven over netcon with OBS) to play back and capture.

## Setup

Requires Node 20 or newer.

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

## Limits

- Valve keeps matchmaking demos for only a few weeks, so run `watch` (or `poll` on a schedule) to fetch them soon after each match.
- Only official Valve matchmaking (Premier, Competitive, Wingman) has share codes. FACEIT demos come from the FACEIT Data API instead (not built yet).
- The bot account can't be in a CS2 game at the same time, since it would take over the GC session.

## Tests

```bash
npm test
TEST_DEMO=/path/to/any/cs2.dem npm test   # also runs the end-to-end download + parse test
```
