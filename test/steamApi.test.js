import test from 'node:test';
import assert from 'node:assert/strict';
import { getNewShareCodes, getNextShareCode } from '../src/steamApi.js';

const cfg = { steamApiKey: 'k', steamId: '765', authCode: 'AAAA-AAAAA-AAAA' };

function mockFetch(chain) {
  return async (url) => {
    const known = new URL(url).searchParams.get('knowncode');
    if (known === 'bad') return new Response('', { status: 412 });
    const next = chain[known];
    if (!next) return Response.json({ result: { nextcode: 'n/a' } }, { status: 202 });
    return Response.json({ result: { nextcode: next } });
  };
}

test('walks the chain of share codes until there are no more', async (t) => {
  t.mock.method(globalThis, 'fetch', mockFetch({ A: 'B', B: 'C' }));
  assert.deepEqual(await getNewShareCodes(cfg, 'A'), ['B', 'C']);
  assert.equal(await getNextShareCode(cfg, 'C'), null);
});

test('explains an unknown known-code', async (t) => {
  t.mock.method(globalThis, 'fetch', mockFetch({}));
  await assert.rejects(getNextShareCode(cfg, 'bad'), /412/);
});
