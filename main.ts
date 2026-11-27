// png-squeeze-01 entry: lossless PNG recompression.
//
// For each 1280x720 RGBA screenshot it picks the smallest of several exact
// forms (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key where the
// image allows one), filters every row under all five PNG filters plus the
// minimum-signed-sum and fewest-distinct-pairs per-row choices, weighs every
// candidate by a real zlib deflate, and writes the winner with zlib level 9.
// Deterministic: no clock, no randomness, fixed candidate order, first wins ties.
//
// The PNG primitives (decodePng, filterRow, signedSum, pngOf, ihdrOf) come
// from the kit's own codec (program/scorer/checker/png.mjs, MIT), as the
// starter invites; the analysis, the forms, the filter search and the
// weighing below are this entry's own.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDeflateRaw, constants, deflateSync } from 'node:zlib';
import { deflateOptimal } from './deflate.mjs';
import { adler32, decodePng, filterRow, ihdrOf, pngOf, signedSum } from './png.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Screening deflate (fast, ranks candidates the way the final one does). */
const SCREEN = Object.freeze({ level: 6, memLevel: 8 });

/** What the image holds: opacity, greyness, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      key,
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey sample or RGB triple) the image may
 * key by tRNS instead of carrying an alpha channel: every non-opaque pixel
 * is that exact value at alpha 0, and no opaque pixel uses the value.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

const lumOf = (c) => 299 * c.r + 587 * c.g + 114 * c.b;

/** A palette's entries in trial order: transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours, order) {
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

/** The palette form: { plte, trns, indices }. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { plte, trns, indices };
}

/** How many distinct neighbouring byte pairs a filtered row holds. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * Every filter candidate's raw data for an image of `samples`: the five
 * fixed filters, 'minsum' (each row the filter with the least signed sum)
 * and 'pairs' (each row the filter with the fewest distinct byte pairs).
 * One pass over the rows computes all five filtered variants, so the fixed
 * candidates cost no extra filtering.
 */
function filterCandidates(samples, width, height, bpp) {
  const stride = width * bpp;
  const rawLen = height * (stride + 1);
  const raws = {
    0: new Uint8Array(rawLen),
    1: new Uint8Array(rawLen),
    2: new Uint8Array(rawLen),
    3: new Uint8Array(rawLen),
    4: new Uint8Array(rawLen),
    minsum: new Uint8Array(rawLen),
    pairs: new Uint8Array(rawLen),
  };
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestSum = Infinity;
    let bestSumType = 0;
    let bestPairs = Infinity;
    let bestPairsType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      raws[t][at] = t;
      raws[t].set(trial[t], at + 1);
      const s = signedSum(trial[t]);
      if (s < bestSum) {
        bestSum = s;
        bestSumType = t;
      }
      const p = pairsOf(trial[t], seen, ++stamp);
      if (p < bestPairs) {
        bestPairs = p;
        bestPairsType = t;
      }
    }
    raws.minsum[at] = bestSumType;
    raws.minsum.set(trial[bestSumType], at + 1);
    raws.pairs[at] = bestPairsType;
    raws.pairs.set(trial[bestPairsType], at + 1);
  }
  return raws;
}

/** The bytes a form's PLTE and tRNS chunks add to its file. */
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The forms an image can be written in, each with its filter candidates. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        choices: [0, 'minsum', 'pairs'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    choices: [0, 1, 2, 3, 4, 'minsum', 'pairs'],
  });
  return forms;
}

/** How many bytes written before a row brute force weighs its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/**
 * The raw data of an image of `samples`, each row behind the filter whose
 * trial compresses smallest after the 32 KiB written before it (zlib level 4
 * with that context as its dictionary), the lower type on a tie.
 */
function bruteFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const opts = before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before };
      const cost = deflateSync(trial[t], opts).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The smallest PNG of one RGBA image: screen every form and filter, keep the winner. */
async function squeeze(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const raws = filterCandidates(form.samples, width, height, form.bpp);
    const chunks = chunkBytes(form);
    for (const choice of form.choices) {
      const data = raws[choice];
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  // Brute force on the winning form: keep it only when it weighs smaller.
  const brute = bruteFiltered(best.form.samples, width, height, best.form.bpp);
  const bruteZlib = deflateSync(brute, SCREEN);
  if (bruteZlib.length + chunkBytes(best.form) < best.bytes) {
    best = { form: best.form, data: brute, bytes: bruteZlib.length + chunkBytes(best.form) };
  }
  const zlibIdat = await bestEncode(best.data, height);
  // Optimal-parse DEFLATE in 90-row blocks: keep whichever stream is smaller.
  const optIdat = deflateOptimal(best.data, 90 * (best.data.length / height));
  const idat = optIdat.length < zlibIdat.length ? optIdat : zlibIdat;
  return pngOfForm(width, height, best.form, idat);
}

/** Split points (every N rows) the final encode tries, 0 meaning one block. */
const SPLIT_ROWS = Object.freeze([0, 90]);
/** Final-encode strategies tried, memLevel 8 throughout (it beats 9 here). */
const FINAL_STRATEGIES = Object.freeze([constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]);

/**
 * One zlib stream of `raw`, its raw deflate split into blocks at `cuts`
 * (byte offsets, row-aligned) with a sync flush between blocks, so each block
 * gets a fresh dynamic Huffman tree while the window is kept. Deterministic:
 * the bytes depend only on the input and the cut points.
 */
function encodeSplit(raw, cuts, strategy) {
  return new Promise((resolve, reject) => {
    const d = createDeflateRaw({ level: 9, memLevel: 8, strategy });
    const out = [];
    d.on('data', (c) => out.push(c));
    d.on('error', reject);
    d.on('end', () => {
      const body = Buffer.concat(out);
      const zlib = Buffer.alloc(2 + body.length + 4);
      zlib[0] = 0x78;
      zlib[1] = 0xda;
      body.copy(zlib, 2);
      zlib.writeUInt32BE(adler32(raw), 2 + body.length);
      resolve(new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length));
    });
    let prev = 0;
    const writeCut = (i) => {
      if (i >= cuts.length) {
        d.write(raw.subarray(prev));
        d.end();
        return;
      }
      d.write(raw.subarray(prev, cuts[i]), () => {
        d.flush(constants.Z_SYNC_FLUSH, () => {
          prev = cuts[i];
          writeCut(i + 1);
        });
      });
    };
    writeCut(0);
  });
}

/** The smallest zlib stream of `raw` over the tried strategies and splits. */
async function bestEncode(raw, height) {
  const rowLen = raw.length / height;
  let best = null;
  for (const strategy of FINAL_STRATEGIES) {
    for (const rows of SPLIT_ROWS) {
      const cuts = [];
      if (rows > 0) for (let r = rows; r < height; r += rows) cuts.push(r * rowLen);
      const zlib = await encodeSplit(raw, cuts, strategy);
      if (best === null || zlib.length < best.length) best = zlib;
    }
  }
  return best;
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), await squeeze(image.rgba, image.width, image.height));
}
