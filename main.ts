// png-squeeze v3: lossless PNG recompressor, written from scratch.
// Strategy: colour-form reduction (palette / grey / grey+alpha / RGB / RGBA / tRNS key),
// per-row filter search (uniform, min-sum, fewest-pairs, brute-force by real zlib cost),
// and a zopfli-style DEFLATE: lazy matching with exact bit costs, iterated Huffman
// statistics, block-size trials, fixed-vs-dynamic choice, zlib level 9 fallback.
// Deterministic: all budgets are fixed amounts of work; no clock, no env, no randomness.

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const W = 1280, H = 720, NPIX = W * H;
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];

// ---------------------------------------------------------------- CRC32 / PNG writing
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data, out, at) {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(at, data.length);
  out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
  out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
  out.set(data, at + 8);
  view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
  return at + 12 + data.length;
}
function pngOf(chunks) {
  let size = 8;
  for (const c of chunks) size += 12 + c[1].length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const c of chunks) at = chunk(c[0], c[1], out, at);
  return out;
}
function ihdrOf(ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, W); v.setUint32(4, H);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------------------------------------------------------------- PNG decoding
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, ct = -1, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') ct = data[9];
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = W * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(H * stride);
  for (let y = 0; y < H; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const rgba = new Uint8Array(NPIX * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    for (let i = 0, s = 0, d = 0; i < NPIX; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255;
    }
  } else if (ct === 0) {
    for (let i = 0, d = 0; i < NPIX; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = 255; }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < NPIX; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const lut = new Uint8Array((palette.length / 3) * 4);
    for (let e = 0; e < palette.length / 3; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return rgba;
}

// ---------------------------------------------------------------- Image analysis & colour forms
function analyse(rgba) {
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, NPIX);
  for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(NPIX * ch);
  for (let i = 0, d = 0, s = 0; i < NPIX; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
// Palette orderings. 'count': most frequent first; 'luminance': by luminance;
// 'nn': greedy nearest-neighbour walk in weighted RGB space from the most frequent
// colour (keeps consecutive palette entries close, so index deltas stay small);
// 'nndark': same walk from the darkest colour.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const byAlpha = (x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    return 0;
  };
  if (order === 'count') return [...colours].sort((x, y) => byAlpha(x, y) || y.count - x.count || x.word - y.word);
  if (order === 'luminance') return [...colours].sort((x, y) => byAlpha(x, y) || lum(x) - lum(y) || x.word - y.word);
  // nearest-neighbour walk (transparent entries first, as in the other orders)
  const rest = [...colours].sort((x, y) => byAlpha(x, y) || y.count - x.count || x.word - y.word);
  const out = [];
  const used = new Uint8Array(rest.length);
  let cur;
  if (order === 'nndark') {
    let bi = 0, bv = Infinity;
    for (let i = 0; i < rest.length; i++) { const l = lum(rest[i]); if (l < bv) { bv = l; bi = i; } }
    cur = bi;
  } else cur = 0;
  for (let k = 0; k < rest.length; k++) {
    out.push(rest[cur]); used[cur] = 1;
    if (k === rest.length - 1) break;
    const c = rest[cur].rgba;
    let best = -1, bd = Infinity;
    for (let i = 0; i < rest.length; i++) {
      if (used[i]) continue;
      const r = rest[i].rgba;
      // weighted distance; alpha difference counts heavily (transparent first anyway)
      const dr = r[0] - c[0], dg = r[1] - c[1], db = r[2] - c[2], da = r[3] - c[3];
      const d = dr * dr * 3 + dg * dg * 4 + db * db + da * da * 8;
      if (d < bd || (d === bd && rest[i].count > rest[best].count)) { bd = d; best = i; }
    }
    cur = best;
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, NPIX);
  const indices = new Uint8Array(NPIX);
  for (let i = 0; i < NPIX; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, chunkOverhead: 12 + plte.length + (trns ? 12 + trns.length : 0) };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'nn', 'nndark']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, chunkOverhead: trns ? 12 + trns.length : 0 });
  return forms;
}

// ---------------------------------------------------------------- Filtering
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
// Filter one form's samples by `choice`: a fixed type, 'minsum', 'pairs', or 'brute'
// (per row, the filter whose zlib-level-4 stream after the previous 32 KiB is smallest).
function filtered(samples, bpp, choice) {
  const stride = W * bpp;
  const raw = new Uint8Array(H * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
const Z6 = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const Z9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };

// ---------------------------------------------------------------- DEFLATE tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Int32Array(259), LEN_EX = new Int32Array(259);
for (let l = 3; l <= 258; l++) {
  let k = 0; while (k < 28 && LEN_BASE[k + 1] <= l) k++;
  LEN_CODE[l] = 257 + k; LEN_EX[l] = l - LEN_BASE[k];
}
const DIST_CODE = new Int32Array(32769);
for (let d = 1; d <= 32768; d++) {
  let k = 0; while (k < 29 && DIST_BASE[k + 1] <= d) k++;
  DIST_CODE[d] = k;
}
function lenCostOf(len, litCost) { return litCost[LEN_CODE[len]] + LEN_EXTRA[LEN_CODE[len] - 257]; }
function distCostOf(d, distCost) { const c = DIST_CODE[d]; return distCost[c] + DIST_EXTRA[c]; }

// ---------------------------------------------------------------- Huffman lengths (length-limited, zlib-style overflow fix)
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  let count = 0, only = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { count++; only = i; }
  if (count === 0) return lengths;
  if (count === 1) { lengths[only] = 1; return lengths; }
  // two-queue Huffman: leaves sorted by (freq, symbol); merged nodes appended in
  // nondecreasing frequency order, so both queues stay sorted.
  const parent = new Int32Array(2 * n).fill(-1);
  const nodeFreq = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) nodeFreq[i] = freq[i];
  const q1 = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) q1.push(i);
  q1.sort((a, b) => freq[a] - freq[b] || a - b);
  const q2 = [];
  let i1 = 0, i2 = 0, next = n;
  const takeSmallest = () => {
    const a = i1 < q1.length ? q1[i1] : -1;
    const b = i2 < q2.length ? q2[i2] : -1;
    if (b === -1 || (a !== -1 && (nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b)))) { i1++; return a; }
    i2++; return b;
  };
  while ((q1.length - i1) + (q2.length - i2) > 1) {
    const a = takeSmallest(), b = takeSmallest();
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    parent[a] = next; parent[b] = next;
    q2.push(next);
    next++;
  }
  const root = next - 1;
  for (let i = 0; i < n; i++) {
    if (freq[i] === 0) continue;
    let d = 0, x = i;
    while (x !== root) { x = parent[x]; d++; }
    lengths[i] = d;
  }
  // length limiting, zlib gen_bitlen style
  let overflow = 0;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    if (lengths[i] === 0) continue;
    if (lengths[i] > maxBits) { overflow++; lengths[i] = maxBits; }
    blCount[lengths[i]]++;
  }
  if (overflow > 0) {
    do {
      let m = maxBits - 1;
      while (blCount[m] === 0) m--;
      blCount[m]--; blCount[m + 1] += 2; blCount[maxBits]--; overflow -= 2;
    } while (overflow > 0);
    // reassign: shortest lengths to highest frequencies
    const syms = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
    syms.sort((a, b) => freq[b] - freq[a] || a - b);
    let p = 0;
    for (let b = 1; b <= maxBits; b++) {
      for (let k = 0; k < blCount[b]; k++) lengths[syms[p++]] = b;
    }
  }
  return lengths;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const max = Math.max(...lengths);
  const blCount = new Int32Array(max + 1);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) if (lengths[i] !== 0) codes[i] = nextCode[lengths[i]]++;
  return { codes, max };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---------------------------------------------------------------- Bit writer
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.nbits = 0; }
  ensure(nbytes) {
    if (this.pos + nbytes + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + nbytes + 8));
      nb.set(this.buf); this.buf = nb;
    }
  }
  bits(value, len) {
    this.ensure(4);
    this.acc |= (value << this.nbits) >>> 0;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  huff(code, len) { // code is stored MSB-first canonical; emit reversed
    this.bits(reverseBits(code, len), len);
  }
  align() {
    if (this.nbits > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 255;
      this.acc = 0; this.nbits = 0;
    }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_LIT_LEN = (() => {
  const l = new Int32Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Int32Array(30).fill(5);

// Encode one block's tokens. syms: lit byte (<256) or len code (257..285); lens: match
// length (0 for literal); dists: match distance (0 for literal). ntok tokens; end code appended.
function encodeBlock(w, syms, lens, dists, ntok, isLast, litFreq, distFreq) {
  // decide fixed vs dynamic by header+payload estimate; try dynamic first when matches exist
  let useFixed = true;
  let litLen = FIXED_LIT_LEN, distLen = FIXED_DIST_LEN, litCode, distCode;
  let litC = canonicalCodes(litLen), distC = canonicalCodes(distLen);
  litCode = litC.codes; distCode = distC.codes;
  const hasMatch = distFreq.some((f) => f > 0);
  let dynLitLen = null, dynDistLen = null, dynLitCode = null, dynDistCode = null;
  if (hasMatch) {
    dynLitLen = buildLengths(litFreq, 15);
    dynDistLen = buildLengths(distFreq, 15);
    // ensure at least two lit codes and one dist code for a valid dynamic block
    const litUsed = dynLitLen.reduce((a, l) => a + (l > 0 ? 1 : 0), 0);
    if (litUsed < 2) { dynLitLen[0] = dynLitLen[0] || 1; dynLitLen[1] = dynLitLen[1] || 1; }
    const dl = canonicalCodes(dynLitLen), dd = canonicalCodes(dynDistLen);
    dynLitCode = dl.codes; dynDistCode = dd.codes;
    // rough size comparison: dynamic header cost vs fixed payload saving
    let dynBits = 0, fixBits = 0;
    for (let i = 0; i < ntok; i++) {
      const s = syms[i];
      fixBits += litLen[s];
      if (s >= 257) {
        const le = LEN_EXTRA[s - 257];
        fixBits += le + 5 + DIST_EXTRA[DIST_CODE[dists[i]]];
        dynBits += dynLitLen[s] + le + dynDistLen[DIST_CODE[dists[i]]] + DIST_EXTRA[DIST_CODE[dists[i]]];
      } else dynBits += dynLitLen[s];
    }
    dynBits += litLen[256]; fixBits += litLen[256];
    // dynamic header ~ 14 + 3*HCLEN + cl payload + lit/dist lengths RLE; estimate 300 bits
    useFixed = fixBits <= dynBits + 320;
    if (!useFixed) { litLen = dynLitLen; distLen = dynDistLen; litCode = dynLitCode; distCode = dynDistCode; }
  }
  w.bits(isLast ? 1 : 0, 1);
  if (useFixed) {
    w.bits(1, 2);
    for (let i = 0; i < ntok; i++) {
      const s = syms[i];
      w.huff(litCode[s], litLen[s]);
      if (s >= 257) {
        const le = LEN_EXTRA[s - 257];
        if (le) w.bits(lens[i] - LEN_BASE[s - 257], le);
        const dc = DIST_CODE[dists[i]];
        w.huff(distCode[dc], 5);
        const de = DIST_EXTRA[dc];
        if (de) w.bits(dists[i] - DIST_BASE[dc], de);
      }
    }
    w.huff(litCode[256], litLen[256]);
    return;
  }
  // dynamic block
  w.bits(2, 2);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Int32Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  // RLE the code lengths with 16/17/18
  const clSeq = [];
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clSeq.push([18, take]); r -= take; }
      if (r >= 3) { clSeq.push([17, r]); r = 0; }
      while (r > 0) { clSeq.push([0, 0]); r--; }
    } else {
      clSeq.push([v, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clSeq.push([16, take]); r -= take; }
      while (r > 0) { clSeq.push([v, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const [s] of clSeq) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  // a single-symbol code-length code is not a complete code; give a second symbol length 1
  let clUsed = 0, clOnly = -1;
  for (let s = 0; s < 19; s++) if (clLen[s] > 0) { clUsed++; clOnly = s; }
  if (clUsed === 1) { const other = clOnly === 0 ? 1 : 0; clLen[other] = 1; }
  const clC = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
  for (const [s, extra] of clSeq) {
    w.huff(clC.codes[s], clLen[s]);
    if (s === 16) w.bits(extra - 3, 2);
    else if (s === 17) w.bits(extra - 3, 3);
    else if (s === 18) w.bits(extra - 11, 7);
  }
  for (let i = 0; i < ntok; i++) {
    const s = syms[i];
    w.huff(litCode[s], litLen[s]);
    if (s >= 257) {
      const le = LEN_EXTRA[s - 257];
      if (le) w.bits(lens[i] - LEN_BASE[s - 257], le);
      const dc = DIST_CODE[dists[i]];
      w.huff(distCode[dc], distLen[dc]);
      const de = DIST_EXTRA[dc];
      if (de) w.bits(dists[i] - DIST_BASE[dc], de);
    }
  }
  w.huff(litCode[256], litLen[256]);
}

// ---------------------------------------------------------------- LZ77 match finding (hash chains)
function hash3(data, i) {
  const v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
  return (Math.imul(v, 2654435761) >>> 17) & 32767;
}
// Longest match at position i (the first candidate to reach each new maximum length
// is the closest one at that length, since chains run most-recent-first).
// Chains hold only positions < i (inserted as the parse advances), so no skip loop.
// Returns {len, dist} or null. Longest wins over cheapest: a short close match may
// cost fewer bits than a long far one, but the long one covers far more bytes.
function findMatch(data, i, be, maxChain, head, prev, ws) {
  if (i + 2 >= be) return null;
  const limit = Math.max(ws, i - 32768);
  const maxLenCap = Math.min(258, be - i);
  let cur = head[hash3(data, i)];
  let bestLen = 2, bestDist = 0;
  let steps = 0, budget = maxChain;
  while (cur >= limit && cur !== -1 && steps < budget) {
    steps++;
    if (bestLen < maxLenCap && data[cur + bestLen] === data[i + bestLen]) {
      let len = 0;
      while (len < maxLenCap && data[cur + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = i - cur;
        if (len >= 258) break;
        if (len >= 32) budget = maxChain >> 2;
      }
    }
    cur = prev[cur - ws];
  }
  if (bestLen < 3) return null;
  return { len: bestLen, dist: bestDist };
}
function parseBlock(data, bs, be, litCost, distCost, maxChain) {
  const ws = Math.max(0, bs - 32768);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(be - ws).fill(-1);
  const insert = (pos) => {
    if (pos + 2 >= be) return;
    const h = hash3(data, pos);
    prev[pos - ws] = head[h];
    head[h] = pos;
  };
  let ins = ws;
  const cap = be - bs + 1;
  const syms = new Int32Array(cap), lens = new Int32Array(cap), dists = new Int32Array(cap);
  const litFreq = new Int32Array(288), distFreq = new Int32Array(30);
  let ntok = 0, i = bs;
  let cached = null, cachedPos = -1;
  const getMatch = (pos) => {
    if (pos === cachedPos) return cached;
    const m = findMatch(data, pos, be, maxChain, head, prev, ws);
    cached = m; cachedPos = pos;
    return m;
  };
  while (i < be) {
    while (ins < i) { insert(ins); ins++; }
    if (i > be - 3) {
      syms[ntok] = data[i]; lens[ntok] = 0; dists[ntok] = 0; litFreq[data[i]]++; ntok++; i++;
      continue;
    }
    const m1 = getMatch(i);
    if (!m1) {
      syms[ntok] = data[i]; lens[ntok] = 0; dists[ntok] = 0; litFreq[data[i]]++; ntok++; i++;
      continue;
    }
    // lazy matching, zlib-style: a longer match starting one byte later wins.
    // (Skipped when the current match is already long: the next start cannot beat it
    // by enough to matter, and the extra search costs a full chain walk.)
    if (m1.len < 32) {
      const m2 = getMatch(i + 1);
      if (m2 && m2.len > m1.len) {
        syms[ntok] = data[i]; lens[ntok] = 0; dists[ntok] = 0; litFreq[data[i]]++; ntok++; i++;
        continue;
      }
    }
    // a 3-byte match must still beat three literals on bits
    if (m1.len === 3) {
      const m1cost = lenCostOf(m1.len, litCost) + distCostOf(m1.dist, distCost);
      if (m1cost > litCost[data[i]] + litCost[data[i + 1]] + litCost[data[i + 2]]) {
        syms[ntok] = data[i]; lens[ntok] = 0; dists[ntok] = 0; litFreq[data[i]]++; ntok++; i++;
        continue;
      }
    }
    const lc = LEN_CODE[m1.len];
    syms[ntok] = lc; lens[ntok] = m1.len; dists[ntok] = m1.dist;
    litFreq[lc]++; distFreq[DIST_CODE[m1.dist]]++;
    ntok++; i += m1.len;
    cachedPos = -1;
  }
  litFreq[256]++;
  return { syms, lens, dists, ntok, litFreq, distFreq };
}
function costsFromFreq(litFreq, distFreq) {
  const ll = buildLengths(litFreq, 15), dl = buildLengths(distFreq, 15);
  const litCost = new Float64Array(288), distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = ll[i] > 0 ? ll[i] : 15;
  for (let i = 0; i < 30; i++) distCost[i] = dl[i] > 0 ? dl[i] : 15;
  return { litCost, distCost };
}
function encodeWithCosts(data, blockSize, litCost, distCost, maxChain) {
  const w = new BitWriter(data.length + 4096);
  w.bits(0x78, 8); w.bits(0x9c, 8);
  const aggLit = new Int32Array(288), aggDist = new Int32Array(30);
  for (let bs = 0; bs < data.length; bs += blockSize) {
    const be = Math.min(data.length, bs + blockSize);
    const p = parseBlock(data, bs, be, litCost, distCost, maxChain);
    for (let i = 0; i < 288; i++) aggLit[i] += p.litFreq[i];
    for (let i = 0; i < 30; i++) aggDist[i] += p.distFreq[i];
    encodeBlock(w, p.syms, p.lens, p.dists, p.ntok, be === data.length, p.litFreq, p.distFreq);
  }
  w.align();
  const body = w.bytes();
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  const ad = adler32(data);
  out[body.length] = (ad >>> 24) & 255; out[body.length + 1] = (ad >>> 16) & 255;
  out[body.length + 2] = (ad >>> 8) & 255; out[body.length + 3] = ad & 255;
  return { out, aggLit, aggDist };
}
// Full custom DEFLATE: iterate Huffman stats, then try other block sizes once each.
function deflateCustom(data, maxChain, iterations, blockSizes) {
  let litCost = new Float64Array(288), distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) distCost[i] = 5;
  let best = null;
  for (let t = 0; t < blockSizes.length; t++) {
    const bs = blockSizes[t];
    const iters = t === 0 ? iterations : 1;
    for (let it = 0; it < iters; it++) {
      const r = encodeWithCosts(data, bs, litCost, distCost, maxChain);
      if (best === null || r.out.length < best.length) best = r.out;
      const c = costsFromFreq(r.aggLit, r.aggDist);
      litCost = c.litCost; distCost = c.distCost;
    }
  }
  return best;
}

// ---------------------------------------------------------------- Per-image orchestration
const FILTER_CHOICES = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
function compressImage(rgba) {
  const forms = formsOf(rgba);
  const all = [];
  for (const form of forms) {
    const palette = form.colourType === 3;
    // brute-force filtering costs ~0.5 s a form and never won on palette images
    const choices = palette ? [0, 1, 2, 4, 'minsum', 'pairs'] : FILTER_CHOICES;
    for (const ch of choices) {
      const raw = filtered(form.samples, form.bpp, ch);
      const z = deflateSync(raw, Z6);
      all.push({ form, raw, bytes: z.length + form.chunkOverhead });
    }
  }
  all.sort((a, b) => a.bytes - b.bytes);
  const small = all[0].raw.length <= 1000000;
  // DP optimal parsing wins big on every theme; lazy matching is a cheap second opinion.
  // The second candidate only earns its run when zlib ranks it close to the first:
  // on grey images the runner-up trails by ~4% and never wins.
  const keep2 = all.length > 1 && all[1].bytes <= all[0].bytes * 1.02;
  const nDP = small ? (keep2 ? 2 : 1) : 1;
  const nLazy = small ? (keep2 ? 2 : 1) : 1;
  const dpChain = small ? 1024 : 256;
  const lazyChain = small ? 1024 : 8192;
  let best = null;
  const consider = (stream, form) => {
    const total = stream.length + form.chunkOverhead + 45;
    if (best === null || total < best.total) best = { total, stream, form };
  };
  for (let k = 0; k < nDP && k < all.length; k++) {
    const cand = all[k];
    consider(deflateDP(cand.raw, dpChain, small ? 3 : 4, 262144), cand.form);
    consider(deflateSync(cand.raw, Z9), cand.form);
  }
  for (let k = 0; k < nLazy && k < all.length; k++) {
    const cand = all[k];
    consider(deflateCustom(cand.raw, lazyChain, 1, [262144]), cand.form);
  }
  const chunks = [['IHDR', ihdrOf(best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function main() {
  // the harness passes its mounts as env vars (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR),
  // falling back to the container paths /input and /output; the paths are mounts, never
  // a source of variation
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of IDS) {
    const input = readFileSync(inputDir + '/' + id + '/image.png');
    const rgba = decodePng(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    const png = compressImage(rgba);
    mkdirSync(outputDir + '/' + id, { recursive: true });
    writeFileSync(outputDir + '/' + id + '/image.png', png);
  }
}
main();

// ---------------------------------------------------------------- Optimal-parsing (DP) DEFLATE
// For each position, the chain walk's records: every candidate strictly longer than
// all closer ones (first = closest, last = longest). The DP then picks, per position,
// literal or one of a few match lengths at a recorded distance, minimising exact bit
// cost under the current Huffman tables. Match data is computed once per block and
// reused across cost iterations.
function computeMatches(data, bs, be, maxChain) {
  const n = be - bs;
  const ws = Math.max(0, bs - 32768);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(be - ws).fill(-1);
  const recLen = new Int32Array(4 * n);
  const recDist = new Int32Array(4 * n);
  const recCount = new Uint8Array(n);
  const tmpLen = new Int32Array(16), tmpDist = new Int32Array(16);
  for (let i = bs; i < be; i++) {
    // insert every position before i exactly once: the window prefix at the first
    // position, then just i-1 as i advances
    if (i === bs) {
      for (let p = ws; p < bs; p++) {
        if (p + 2 < be) {
          const h = hash3(data, p);
          prev[p - ws] = head[h];
          head[h] = p;
        }
      }
    } else {
      const p = i - 1;
      if (p + 2 < be) {
        const h = hash3(data, p);
        prev[p - ws] = head[h];
        head[h] = p;
      }
    }
    const rel = i - bs;
    if (i + 2 >= be) { recCount[rel] = 0; continue; }
    const limit = Math.max(ws, i - 32768);
    const maxLenCap = Math.min(258, be - i);
    let cur = head[hash3(data, i)];
    let bestLen = 2, cnt = 0;
    let steps = 0, budget = maxChain;
    while (cur >= limit && cur !== -1 && steps < budget) {
      steps++;
      if (bestLen < maxLenCap && data[cur + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < maxLenCap && data[cur + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          if (cnt < 16) { tmpLen[cnt] = len; tmpDist[cnt] = i - cur; cnt++; }
          if (len >= 258) break;
          if (len >= 32) budget = maxChain >> 2;
        }
      }
      cur = prev[cur - ws];
    }
    // keep the closest record plus the longest three (dedup by length)
    const keep = [];
    if (cnt > 0) keep.push(0);
    for (let k = Math.max(1, cnt - 3); k < cnt; k++) keep.push(k);
    let w = 0;
    for (const k of keep) {
      if (w > 0 && tmpLen[k] === recLen[4 * rel + w - 1]) continue;
      recLen[4 * rel + w] = tmpLen[k];
      recDist[4 * rel + w] = tmpDist[k];
      w++;
    }
    recCount[rel] = w;
  }
  return { recLen, recDist, recCount, n };
}
function dpParse(data, bs, be, matches, litCost, distCost) {
  const { recLen, recDist, recCount, n } = matches;
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === INF) continue;
    const pos = bs + i;
    // literal
    const cl = ci + litCost[data[pos]];
    if (cl < cost[i + 1]) { cost[i + 1] = cl; choiceLen[i + 1] = 0; }
    const cnt = recCount[i];
    const remain = n - i;
    for (let r = 0; r < cnt; r++) {
      const len0 = recLen[4 * i + r];
      const dist = recDist[4 * i + r];
      const dc = distCostOf(dist, distCost);
      // the record's length and two shorter (boundary granularity)
      for (let l = len0; l >= len0 - 2; l--) {
        if (l < 3 || l > remain) continue;
        const c = ci + lenCostOf(l, litCost) + dc;
        if (c < cost[i + l]) { cost[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = dist; }
      }
      // closest record only: short lengths too (boundary flexibility)
      if (r === 0) {
        const top = Math.min(8, len0, remain);
        for (let l = 3; l <= top; l++) {
          const c = ci + lenCostOf(l, litCost) + dc;
          if (c < cost[i + l]) { cost[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = dist; }
        }
      }
    }
  }
  // backtrack
  const syms = new Int32Array(n + 1), lens = new Int32Array(n + 1), dists = new Int32Array(n + 1);
  const litFreq = new Int32Array(288), distFreq = new Int32Array(30);
  let ntok = 0, i = n;
  const rev = [];
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) { rev.push([data[bs + i - 1], 0, 0]); i--; }
    else { rev.push([LEN_CODE[l], l, choiceDist[i]]); i -= l; }
  }
  rev.reverse();
  for (const [s, l, d] of rev) {
    syms[ntok] = s; lens[ntok] = l; dists[ntok] = d;
    if (l === 0) litFreq[s]++;
    else { litFreq[s]++; distFreq[DIST_CODE[d]]++; }
    ntok++;
  }
  litFreq[256]++;
  return { syms, lens, dists, ntok, litFreq, distFreq };
}
function deflateDP(data, maxChain, iterations, blockSize) {
  // match data is computed once per block and reused across cost iterations
  const blocks = [];
  for (let bs = 0; bs < data.length; bs += blockSize) {
    const be = Math.min(data.length, bs + blockSize);
    blocks.push({ bs, be, matches: computeMatches(data, bs, be, maxChain) });
  }
  let litCost = new Float64Array(288), distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) distCost[i] = 5;
  let best = null;
  for (let it = 0; it < iterations; it++) {
    const w = new BitWriter(data.length + 4096);
    w.bits(0x78, 8); w.bits(0x9c, 8);
    const aggLit = new Int32Array(288), aggDist = new Int32Array(30);
    for (const b of blocks) {
      const p = dpParse(data, b.bs, b.be, b.matches, litCost, distCost);
      for (let i = 0; i < 288; i++) aggLit[i] += p.litFreq[i];
      for (let i = 0; i < 30; i++) aggDist[i] += p.distFreq[i];
      encodeBlock(w, p.syms, p.lens, p.dists, p.ntok, b.be === data.length, p.litFreq, p.distFreq);
    }
    w.align();
    const body = w.bytes();
    const out = new Uint8Array(body.length + 4);
    out.set(body, 0);
    const ad = adler32(data);
    out[body.length] = (ad >>> 24) & 255; out[body.length + 1] = (ad >>> 16) & 255;
    out[body.length + 2] = (ad >>> 8) & 255; out[body.length + 3] = ad & 255;
    if (best === null || out.length < best.length) best = out;
    const c = costsFromFreq(aggLit, aggDist);
    litCost = c.litCost; distCost = c.distCost;
  }
  return best;
}
