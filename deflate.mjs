// Optimal-parse DEFLATE (zopfli-style), written for this entry.
//
// Given already-filtered PNG data it finds LZ77 matches with hash chains,
// picks the tokens by forward dynamic programming under a Huffman cost model
// (one fixed-cost pass, one dynamic-cost pass), and writes the tokens as
// dynamic-Huffman blocks, one per segment, each with its own tables. The
// sliding window spans the blocks, so matches may reach into earlier ones.
// Deterministic: fixed parameters, no clock, no randomness. Falls back to
// the fixed Huffman tables if a dynamic table ever comes out invalid.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_MAX = [4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint8Array(259);
for (let l = 3; l <= 258; l++) { let s = 0; while (s < 28 && LEN_BASE[s + 1] <= l) s++; LEN_SYM[l] = s; }
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) { let s = 0; while (s < 29 && DIST_BASE[s + 1] <= d) s++; DIST_SYM[d] = s; }

/** Length-limited Huffman code lengths (zlib's tree build + overflow repair). */
export function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const symbols = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) symbols.push(i);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) { lengths[symbols[0]] = 1; return lengths; }
  const nodes = symbols.map((s) => ({ w: freqs[s], sym: s, left: -1, right: -1 }));
  const alive = nodes.map((_, i) => i);
  const depth = new Uint8Array(n);
  while (alive.length > 1) {
    alive.sort((a, b) => nodes[a].w - nodes[b].w || a - b);
    const a = alive.shift();
    const b = alive.shift();
    nodes.push({ w: nodes[a].w + nodes[b].w, sym: -1, left: a, right: b });
    alive.push(nodes.length - 1);
  }
  const walk = (idx, d) => {
    const nd = nodes[idx];
    if (nd.sym >= 0) { depth[nd.sym] = d; return; }
    walk(nd.left, d + 1);
    walk(nd.right, d + 1);
  };
  walk(alive[0], 0);
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (const s of symbols) {
    let l = depth[s];
    if (l === 0) l = 1;
    if (l > maxBits) { overflow++; l = maxBits; }
    depth[s] = l;
    blCount[l]++;
  }
  if (overflow > 0) {
    // Repair until the Kraft sum is back at or under 1 (zlib's move, driven
    // by the Kraft sum rather than by the overflow count).
    const kraft = () => { let s = 0; for (let b = 1; b <= maxBits; b++) s += blCount[b] * 2 ** -b; return s; };
    let guard = 0;
    while (kraft() > 1 + 1e-12 && guard++ < 10000) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0 || blCount[maxBits] === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
    }
    const byFreq = [...symbols].sort((a, b) => freqs[b] - freqs[a] || a - b);
    let k = 0;
    for (let b = 1; b <= maxBits; b++) {
      for (let j = 0; j < blCount[b]; j++) depth[byFreq[k++]] = b;
    }
  }
  for (const s of symbols) lengths[s] = depth[s];
  return lengths;
}

function kraftValid(lengths, freqs) {
  let s = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (freqs[i] > 0 && lengths[i] === 0) return false;
    if (lengths[i]) s += 2 ** -lengths[i];
  }
  return s <= 1 + 1e-12;
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

function codesFromLengths(lengths) {
  const maxBits = Math.max(...lengths);
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const codes = new Uint32Array(lengths.length);
  let code = 0;
  const next = new Uint32Array(maxBits + 2);
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i]) { codes[i] = next[lengths[i]]; next[lengths[i]]++; }
  }
  return { codes, maxBits };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

/** Bit writer, LSB-first (DEFLATE's packing); grows as needed. */
class BitWriter {
  constructor(capacity) { this.buf = new Uint8Array(capacity); this.pos = 0; this.bitbuf = 0; this.bitlen = 0; }
  write(code, len) {
    if (this.pos + 8 >= this.buf.length) {
      const bigger = new Uint8Array(this.buf.length * 2);
      bigger.set(this.buf.subarray(0, this.pos));
      this.buf = bigger;
    }
    this.bitbuf |= code << this.bitlen;
    this.bitlen += len;
    while (this.bitlen >= 8) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitlen -= 8;
    }
  }
  writeReversed(code, len) { this.write(reverseBits(code, len), len); }
  finish() {
    if (this.bitlen > 0) { this.buf[this.pos++] = this.bitbuf & 0xff; this.bitbuf = 0; this.bitlen = 0; }
    return this.buf.subarray(0, this.pos);
  }
}

const MAX_CHAIN = 128;
const HASH_SIZE = 1 << 15;
const HASH_MASK = HASH_SIZE - 1;

/** The longest match (and its distance) at every position: hash chains. */
export function findMatches(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matchLen = new Uint16Array(n);
  const matchDist = new Int32Array(n);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
    let best = 0, bestDist = 0;
    let cand = head[h];
    let steps = 0;
    const limit = Math.max(0, i - 32768);
    while (cand >= limit && steps < MAX_CHAIN) {
      if (best === 0 || (data[cand + best] === data[i + best] && data[cand + best - 1] === data[i + best - 1])) {
        let len = 0;
        while (len < 258 && i + len < n && data[cand + len] === data[i + len]) len++;
        if (len > best && len >= 3) {
          best = len; bestDist = i - cand;
          if (len >= 128) break; // long enough: stop searching
        }
      }
      cand = prev[cand];
      steps++;
    }
    if (best >= 3) { matchLen[i] = best; matchDist[i] = bestDist; }
    prev[i] = head[h];
    head[h] = i;
  }
  return { matchLen, matchDist };
}

/** Per-length and per-distance bit costs under a pair of Huffman tables. */
function makeCosts(litLen, distLen) {
  const litCost = new Float64Array(288);
  const lenCostByLen = new Float64Array(259);
  const distCostByDist = new Float64Array(32769);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] || 15;
  for (let l = 3; l <= 258; l++) lenCostByLen[l] = (litLen[257 + LEN_SYM[l]] || 15) + LEN_EXTRA[LEN_SYM[l]];
  for (let d = 1; d <= 32768; d++) distCostByDist[d] = (distLen[DIST_SYM[d]] || 15) + DIST_EXTRA[DIST_SYM[d]];
  return { litCost, lenCostByLen, distCostByDist };
}

const FIXED_COSTS = makeCosts(FIXED_LIT_LEN, FIXED_DIST_LEN);

/** The optimal-parse tokens of data[from, to) under `costs` (forward DP). */
function optimalParseRange(data, matchLen, matchDist, costs, from, to, scratch) {
  const { cost, fromArr, tokLen, tokDist } = scratch;
  const n = to - from;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  const { litCost, lenCostByLen, distCostByDist } = costs;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const gi = from + i;
    const lc = c + litCost[data[gi]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; fromArr[i + 1] = i; tokLen[i + 1] = 1; tokDist[i + 1] = 0; }
    const L = matchLen[gi];
    if (L >= 3) {
      const d = matchDist[gi];
      const dc = distCostByDist[d];
      let lastL = 0;
      for (let s = 0; s < 29; s++) {
        if (LEN_BASE[s] > L) break;
        const l = L < LEN_MAX[s] ? L : LEN_MAX[s];
        if (l === lastL) continue;
        lastL = l;
        const nc = c + lenCostByLen[l] + dc;
        if (nc < cost[i + l]) { cost[i + l] = nc; fromArr[i + l] = i; tokLen[i + l] = l; tokDist[i + l] = d; }
      }
      if (L - 1 > 2 && L - 1 !== lastL) {
        const l = L - 1;
        const nc = c + lenCostByLen[l] + dc;
        if (nc < cost[i + l]) { cost[i + l] = nc; fromArr[i + l] = i; tokLen[i + l] = l; tokDist[i + l] = d; }
      }
      if (L - 2 > 2 && L - 2 !== lastL && L - 2 !== L - 1) {
        const l = L - 2;
        const nc = c + lenCostByLen[l] + dc;
        if (nc < cost[i + l]) { cost[i + l] = nc; fromArr[i + l] = i; tokLen[i + l] = l; tokDist[i + l] = d; }
      }
    }
  }
  const tokens = [];
  let p = n;
  while (p > 0) {
    const f = fromArr[p];
    const l = tokLen[p];
    if (l === 1) tokens.push({ lit: data[from + f] });
    else tokens.push({ len: l, dist: tokDist[p] });
    p = f;
  }
  tokens.reverse();
  return tokens;
}

function tokenFrequencies(tokens) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else { litFreq[257 + LEN_SYM[t.len]]++; distFreq[DIST_SYM[t.dist]]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

function rleLengths(lengths) {
  const syms = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); syms.push([18, take]); left -= take; }
      if (left >= 3) { syms.push([17, left]); left = 0; }
      while (left > 0) { syms.push([0, 0]); left--; }
    } else {
      syms.push([v, 0]);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); syms.push([16, take]); left -= take; }
      while (left > 0) { syms.push([v, 0]); left--; }
    }
    i += run;
  }
  return syms;
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * A complete Huffman code (Kraft exactly 1) for the used symbols, most
 * frequent shortest: L = ceil(log2 k) levels, the (2^L - k) most frequent
 * one level shorter. Used for the code-length alphabet, which inflate
 * requires complete.
 */
function balancedCompleteLengths(freqs) {
  const symbols = [];
  for (let i = 0; i < freqs.length; i++) if (freqs[i] > 0) symbols.push(i);
  const lengths = new Uint8Array(freqs.length);
  const k = symbols.length;
  if (k === 0) return lengths;
  if (k === 1) {
    lengths[symbols[0]] = 1;
    for (let i = 0; i < freqs.length; i++) {
      if (freqs[i] === 0) { lengths[i] = 1; break; }
    }
    return lengths;
  }
  const L = Math.ceil(Math.log2(k));
  const m = (1 << L) - k;
  const byFreq = [...symbols].sort((a, b) => freqs[b] - freqs[a] || a - b);
  for (let i = 0; i < m; i++) lengths[byFreq[i]] = L - 1;
  for (let i = m; i < k; i++) lengths[byFreq[i]] = L;
  return lengths;
}

function emitDynamicBlock(w, tokens, litLen, distLen, isFinal) {
  const { codes: litCodes } = codesFromLengths(litLen);
  const { codes: distCodes } = codesFromLengths(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const allLens = [...litLen.subarray(0, hlit), ...distLen.subarray(0, hdist)];
  const rle = rleLengths(allLens);
  const clenFreq = new Uint32Array(19);
  for (const [s] of rle) clenFreq[s]++;
  let clenLen = huffmanLengths(clenFreq, 7);
  const clenKraft = (() => { let s = 0; for (const l of clenLen) if (l) s += 2 ** -l; return s; })();
  if (Math.abs(clenKraft - 1) > 1e-12) clenLen = balancedCompleteLengths(clenFreq);
  const { codes: clenCodes } = codesFromLengths(clenLen);
  let hclen = 19;
  while (hclen > 4 && clenLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clenLen[CLEN_ORDER[i]], 3);
  for (const [s, extra] of rle) {
    w.writeReversed(clenCodes[s], clenLen[s]);
    if (s === 16) w.write(extra - 3, 2);
    else if (s === 17) w.write(extra - 3, 3);
    else if (s === 18) w.write(extra - 11, 7);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) {
      w.writeReversed(litCodes[t.lit], litLen[t.lit]);
    } else {
      const ls = LEN_SYM[t.len];
      w.writeReversed(litCodes[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls]) w.write(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM[t.dist];
      w.writeReversed(distCodes[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) w.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeReversed(litCodes[256], litLen[256]);
}

function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Optimal-parse DEFLATE of `raw` as a zlib stream. `segmentBytes` splits the
 * input into dynamic-Huffman blocks of that many bytes (0 = one block).
 */
export function deflateOptimal(raw, segmentBytes = 0) {
  const { matchLen, matchDist } = findMatches(raw);
  const segments = [];
  if (segmentBytes > 0) {
    for (let s = 0; s < raw.length; s += segmentBytes) segments.push([s, Math.min(raw.length, s + segmentBytes)]);
  } else segments.push([0, raw.length]);
  const maxSeg = Math.max(...segments.map(([a, b]) => b - a));
  const scratch = {
    cost: new Float64Array(maxSeg + 1),
    fromArr: new Int32Array(maxSeg + 1),
    tokLen: new Uint16Array(maxSeg + 1),
    tokDist: new Int32Array(maxSeg + 1),
  };
  const w = new BitWriter(raw.length + 65536);
  for (let si = 0; si < segments.length; si++) {
    const [from, to] = segments[si];
    const isFinal = si === segments.length - 1;
    let tokens = optimalParseRange(raw, matchLen, matchDist, FIXED_COSTS, from, to, scratch);
    const f1 = tokenFrequencies(tokens);
    let litLen = huffmanLengths(f1.litFreq, 15);
    let distLen = huffmanLengths(f1.distFreq, 15);
    if (!kraftValid(litLen, f1.litFreq)) litLen = FIXED_LIT_LEN;
    if (!kraftValid(distLen, f1.distFreq)) distLen = FIXED_DIST_LEN;
    tokens = optimalParseRange(raw, matchLen, matchDist, makeCosts(litLen, distLen), from, to, scratch);
    const f2 = tokenFrequencies(tokens);
    litLen = huffmanLengths(f2.litFreq, 15);
    distLen = huffmanLengths(f2.distFreq, 15);
    if (!kraftValid(litLen, f2.litFreq)) litLen = FIXED_LIT_LEN;
    if (!kraftValid(distLen, f2.distFreq)) distLen = FIXED_DIST_LEN;
    emitDynamicBlock(w, tokens, litLen, distLen, isFinal);
  }
  const body = w.finish();
  const out = Buffer.alloc(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  Buffer.from(body).copy(out, 2);
  out.writeUInt32BE(adler32(raw), 2 + body.length);
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}
