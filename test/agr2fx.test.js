// The Unreal weapon effects for AGR2 recordings (unreal/agr2fx): reading shots and planning effects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const python = process.env.BEATS_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');

test('AGR2 shots: blood on player hits, bullet holes on the map, muzzle flashes', () => {
  const out = execFileSync(python, ['test/helpers/agr2fx_check.py'], { encoding: 'utf8' });
  assert.equal(out.trim(), 'ok');
});
