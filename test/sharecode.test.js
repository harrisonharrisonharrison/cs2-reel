import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { decodeShareCode, encodeShareCode, isShareCode } from '../src/sharecode.js';

const { ShareCode } = createRequire(import.meta.url)('globaloffensive-sharecode');

test('decodes a known share code', () => {
  assert.deepEqual(decodeShareCode('CSGO-GADqf-jjyJ8-cSP2r-smZRo-TO2xK'), {
    matchId: '3230642215713767580',
    outcomeId: '3230647599455273103',
    token: '55788',
  });
});

test('round-trips and agrees with the decoder globaloffensive uses', () => {
  const rand64 = () => (BigInt(Math.floor(Math.random() * 2 ** 32)) << 32n) | BigInt(Math.floor(Math.random() * 2 ** 32));
  for (let i = 0; i < 500; i++) {
    const parts = { matchId: rand64().toString(), outcomeId: rand64().toString(), token: String(Math.floor(Math.random() * 65536)) };
    const code = encodeShareCode(parts);
    assert.ok(isShareCode(code), code);
    assert.deepEqual(decodeShareCode(code), parts);
    assert.deepEqual(new ShareCode(code).decode(), parts);
  }
});

test('rejects malformed codes', () => {
  for (const bad of ['', 'CSGO-abc', 'CSGO-GADqf-jjyJ8-cSP2r-smZRo-TO2x0', 'XXXX-GADqf-jjyJ8-cSP2r-smZRo-TO2xK']) {
    assert.equal(isShareCode(bad), false, bad);
    assert.throws(() => decodeShareCode(bad));
  }
});
