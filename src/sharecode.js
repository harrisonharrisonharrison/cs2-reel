// CS2 match share codes ("CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx") pack three numbers:
// matchId (u64), outcomeId / reservation id (u64) and token (u16).
// They are encoded as a base-57 number over this alphabet, least-significant char first.
const DICTIONARY = 'ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789';
const BASE = BigInt(DICTIONARY.length);
const SHARE_CODE_RE = /^CSGO(-[ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789]{5}){5}$/;

export function isShareCode(code) {
  return typeof code === 'string' && SHARE_CODE_RE.test(code.trim());
}

function readLE(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

function writeLE(value, length) {
  const out = [];
  for (let i = 0; i < length; i++) {
    out.push(Number(value & 0xffn));
    value >>= 8n;
  }
  return out;
}

/** @returns {{matchId: string, outcomeId: string, token: string}} */
export function decodeShareCode(code) {
  if (!isShareCode(code)) throw new Error(`Not a valid share code: ${code}`);
  const chars = code.trim().slice(5).replaceAll('-', '');

  let big = 0n;
  for (const c of [...chars].reverse()) big = big * BASE + BigInt(DICTIONARY.indexOf(c));

  // 18 bytes, big-endian
  const bytes = new Array(18);
  for (let i = 17; i >= 0; i--) {
    bytes[i] = Number(big & 0xffn);
    big >>= 8n;
  }

  return {
    matchId: readLE(bytes.slice(0, 8)).toString(),
    outcomeId: readLE(bytes.slice(8, 16)).toString(),
    token: readLE(bytes.slice(16, 18)).toString(),
  };
}

export function encodeShareCode({ matchId, outcomeId, token }) {
  const bytes = [
    ...writeLE(BigInt(matchId), 8),
    ...writeLE(BigInt(outcomeId), 8),
    ...writeLE(BigInt(token), 2),
  ];
  let big = 0n;
  for (const b of bytes) big = (big << 8n) | BigInt(b);

  let chars = '';
  for (let i = 0; i < 25; i++) {
    chars += DICTIONARY[Number(big % BASE)];
    big /= BASE;
  }
  return `CSGO-${chars.match(/.{5}/g).join('-')}`;
}
