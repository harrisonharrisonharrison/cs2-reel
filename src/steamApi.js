// Steam Web API: walk the user's match history one share code at a time.
// https://developer.valvesoftware.com/wiki/Counter-Strike:_Global_Offensive_Access_Match_History
const ENDPOINT = 'https://api.steampowered.com/ICSGOPlayers_730/GetNextMatchSharingCode/v1';

/** @returns {Promise<string|null>} the share code after `knownCode`, or null when there is none yet */
export async function getNextShareCode({ steamApiKey, steamId, authCode }, knownCode) {
  const url = new URL(ENDPOINT);
  url.search = new URLSearchParams({ key: steamApiKey, steamid: steamId, steamidkey: authCode, knowncode: knownCode });

  const res = await fetch(url);
  if (res.status === 202) return null; // no newer match yet
  if (res.status === 403) throw new Error('Steam API refused the request (403): check steamApiKey, steamId and authCode.');
  if (res.status === 412) {
    throw new Error(`Steam API does not recognise knowncode ${knownCode} (412): it must be one of your own recent share codes.`);
  }
  if (res.status === 429) throw new Error('Steam API rate limit hit (429): poll less often.');
  if (!res.ok) throw new Error(`Steam API error ${res.status}: ${await res.text()}`);

  const body = await res.json();
  const next = body?.result?.nextcode;
  return next && next !== 'n/a' ? next : null;
}

/** Collects every share code newer than `knownCode`, oldest first. */
export async function getNewShareCodes(cfg, knownCode, { max = 50 } = {}) {
  const codes = [];
  let current = knownCode;
  while (codes.length < max) {
    const next = await getNextShareCode(cfg, current);
    if (!next) break;
    codes.push(next);
    current = next;
  }
  return codes;
}
