import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import unbzip2 from 'unbzip2-stream';

/** Downloads a demo (Valve serves them as .dem.bz2) and writes the decompressed .dem. */
export async function downloadDemo(url, destPath) {
  const res = await fetch(url);
  if (res.status === 404) throw new Error('The demo is gone from Valve\'s servers (404); they keep demos for a few weeks only.');
  if (!res.ok) throw new Error(`Demo download failed: HTTP ${res.status}`);

  const tmp = `${destPath}.part`;
  const body = Readable.fromWeb(res.body);
  const stages = url.split('?')[0].endsWith('.bz2') ? [body, unbzip2()] : [body];
  try {
    await pipeline(...stages, fs.createWriteStream(tmp));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  fs.renameSync(tmp, destPath);
  return destPath;
}
