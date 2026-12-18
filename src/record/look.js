// The color grade: a frag-movie look as a 3D LUT (.cube), plus a vignette and a little sharpening.
//
// A look is a small color function (contrast curve, saturation, split toning) that is baked into a
// .cube file, which ffmpeg's lut3d applies to every frame. The same file opens in Premiere,
// DaVinci Resolve or OBS. A .cube of your own (from a LUT pack) can be used instead. A vignette
// and sharpening can't be part of a LUT (they depend on where a pixel is, not just its color),
// so they're separate ffmpeg filters after it.
import fs from 'node:fs';
import path from 'node:path';

/**
 * density: gamma before the curve (above 1 darkens the midtones, so bright maps get some weight)
 * contrast: steepness of the S-curve (0 = none); pivot: the level it turns around
 * saturation: overall color; vibrance: extra color for the dullest pixels (skin and the bright
 *   ones barely move)
 * shadows / highlights: RGB tint added to the dark / bright parts (split toning)
 * lift / cap: where black and white end up (a lift above 0 is a softer, filmic black)
 * vignette: how dark the corners get (0 to 1); sharpen: unsharp amount (0 = none)
 */
export const LOOKS = {
  // punchy: denser midtones, strong color, teal shadows, warm highlights, darker corners
  fragmovie: {
    density: 1.1, contrast: 5.5, pivot: 0.5, saturation: 1.05, vibrance: 0.8,
    shadows: [-0.035, 0.015, 0.06], highlights: [0.055, 0.02, -0.045],
    lift: 0.012, cap: 0.975, vignette: 0.45, sharpen: 0.45,
  },
  // the same weight and color, no tint
  clean: {
    density: 1.05, contrast: 4.5, pivot: 0.5, saturation: 1.05, vibrance: 0.5,
    shadows: [0, 0, 0], highlights: [0, 0, 0],
    lift: 0, cap: 1, vignette: 0.25, sharpen: 0.35,
  },
  // cold and moody: blue shadows, steel highlights, less color
  cold: {
    density: 1.15, contrast: 6, pivot: 0.5, saturation: 0.9, vibrance: 0.5,
    shadows: [-0.03, 0.01, 0.08], highlights: [-0.02, 0.01, 0.04],
    lift: 0.02, cap: 0.97, vignette: 0.5, sharpen: 0.45,
  },
};

const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** An S-curve through (0,0) and (1,1), turning around `pivot`. */
function sCurve(x, steep, pivot) {
  if (!(steep > 0)) return x;
  const s = (v) => 1 / (1 + Math.exp(-steep * (v - pivot)));
  const lo = s(0);
  const hi = s(1);
  return (s(x) - lo) / (hi - lo);
}

/** One color (RGB, 0 to 1) through a look. */
export function grade(rgb, look) {
  let c = rgb.map((v) => sCurve(clamp(v) ** (look.density ?? 1), look.contrast, look.pivot));
  // saturation, and vibrance: more for dull colors than for already strong ones
  const L = luma(c);
  const max = Math.max(...c);
  const min = Math.min(...c);
  const sat = max > 1e-6 ? (max - min) / max : 0;
  const k = look.saturation * (1 + look.vibrance * (1 - sat) * (1 - sat));
  c = c.map((v) => L + (v - L) * k);
  // split toning, by how dark or bright the pixel is
  const ws = (1 - L) ** 2;
  const wh = L ** 2;
  c = c.map((v, i) => v + look.shadows[i] * ws + look.highlights[i] * wh);
  return c.map((v) => look.lift + clamp(v) * (look.cap - look.lift));
}

/** A .cube file's text: `size`³ points of `fn` (RGB → RGB), red changing fastest. */
function cubeText(size, fn, title) {
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  const n = size - 1;
  for (let b = 0; b <= n; b++) {
    for (let g = 0; g <= n; g++) {
      for (let r = 0; r <= n; r++) lines.push(fn([r / n, g / n, b / n]).map((v) => v.toFixed(6)).join(' '));
    }
  }
  return `${lines.join('\n')}\n`;
}

/** A built-in look as .cube text, `strength` of the way from no change (0) to the full look (1). */
export function lookCube(look, { strength = 1, size = 33, title = 'cs2-reel' } = {}) {
  return cubeText(size, (x) => {
    const y = grade(x, look);
    return x.map((v, i) => clamp(v + (y[i] - v) * strength));
  }, title);
}

/** A .cube file read into {size, min, max, data: [[r,g,b], ...]} (red fastest). */
export function readCube(file) {
  const text = fs.readFileSync(file, 'utf8');
  let size = 0;
  let min = [0, 0, 0];
  let max = [1, 1, 1];
  const data = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [key, ...rest] = line.split(/\s+/);
    if (key === 'LUT_3D_SIZE') size = Number(rest[0]);
    else if (key === 'LUT_1D_SIZE') throw new Error(`${file} is a 1D LUT; a 3D one (LUT_3D_SIZE) is needed.`);
    else if (key === 'DOMAIN_MIN') min = rest.map(Number);
    else if (key === 'DOMAIN_MAX') max = rest.map(Number);
    else if (/^[-+.\d]/.test(key)) data.push([key, ...rest].slice(0, 3).map(Number));
  }
  if (!size || data.length !== size ** 3 || data.some((p) => p.some((v) => !Number.isFinite(v)))) {
    throw new Error(`${file} doesn't look like a 3D .cube LUT (expected LUT_3D_SIZE and size³ rows).`);
  }
  return { size, min, max, data };
}

/** A .cube of your own, `strength` of the way from no change to the full LUT, as .cube text. */
export function blendCube(cube, strength = 1) {
  const { size, min, max, data } = cube;
  let i = 0;
  return cubeText(size, (x) => {
    const y = data[i++];
    // the identity at this grid point, in the LUT's own domain
    return x.map((v, c) => {
      const id = min[c] + v * (max[c] - min[c]);
      return clamp((id + (y[c] - id) * strength - min[c]) / (max[c] - min[c] || 1));
    });
  }, `cs2-reel (${Math.round(strength * 100)}%)`);
}

/** The look reel settings ask for: {name, settings, file} or null for no grade. */
export function resolveLook(reel) {
  const look = reel?.look;
  if (!look) return null;
  if (LOOKS[look]) return { name: look, settings: { ...LOOKS[look] }, file: null };
  if (String(look).toLowerCase().endsWith('.cube')) {
    if (!fs.existsSync(look)) throw new Error(`reel.look: no LUT file at ${path.resolve(look)}.`);
    return { name: path.basename(look), settings: { vignette: 0, sharpen: 0 }, file: path.resolve(look) };
  }
  throw new Error(`reel.look is "${look}": use ${Object.keys(LOOKS).map((k) => `"${k}"`).join(', ')}, a .cube file, or false.`);
}

/**
 * The .cube text for the reel's look (written next to the reel's work files), or null.
 */
export function cubeFor(reel) {
  const look = resolveLook(reel);
  if (!look) return null;
  const strength = clamp(reel.lookStrength ?? 1);
  return look.file ? blendCube(readCube(look.file), strength) : lookCube(look.settings, { strength, title: `cs2-reel ${look.name}` });
}

/**
 * A before/after picture of one frame of a video (or a picture), the look on the right half.
 * @returns the output path
 */
export async function previewLook(reel, input, out, { at = 1, run }) {
  const cube = cubeFor(reel);
  if (!cube) throw new Error('No look to preview: reel.look is off.');
  const dir = path.dirname(path.resolve(out));
  fs.mkdirSync(dir, { recursive: true });
  const cubeFile = `${path.basename(out, path.extname(out))}.look.cube`;
  fs.writeFileSync(path.join(dir, cubeFile), cube);
  const w = reel.width ?? 1920;
  const h = reel.height ?? 1080;
  const fit = reel.stretch ? `scale=${w}:${h}` : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;
  const isPicture = /\.(png|jpe?g|bmp|webp)$/i.test(input);
  try {
    await run(reel.ffmpegPath ?? 'ffmpeg', ['-y', ...(isPicture ? [] : ['-ss', String(at)]), '-i', path.resolve(input), '-frames:v', '1',
      '-filter_complex', `[0:v]${fit},setsar=1,split[a][b];[b]${lookFilters(reel, cubeFile).join(',')}[g];[a][g]hstack=2`,
      path.resolve(out)], { cwd: dir });
  } finally {
    fs.rmSync(path.join(dir, cubeFile), { force: true });
  }
  return path.resolve(out);
}

/**
 * ffmpeg filters for the look, for a chain whose working directory holds `cubeName`: the LUT,
 * then the vignette and sharpening (reel.vignette / reel.sharpen override the look's own).
 */
export function lookFilters(reel, cubeName = 'look.cube') {
  const look = resolveLook(reel);
  if (!look) return [];
  const vignette = clamp(reel.vignette ?? look.settings.vignette ?? 0);
  const sharpen = Math.max(0, reel.sharpen ?? look.settings.sharpen ?? 0);
  const out = [`lut3d=file=${cubeName}:interp=tetrahedral`];
  // ffmpeg's vignette darkens by angle: up to about PI/4 still looks natural
  if (vignette > 0) out.push(`vignette=angle=${(vignette * Math.PI / 3).toFixed(4)}`);
  if (sharpen > 0) out.push(`unsharp=5:5:${sharpen.toFixed(2)}:5:5:0`);
  return out;
}
