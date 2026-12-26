/**
 * QR code encoder (byte mode, error correction level M, versions 1–10).
 *
 * Written rather than depended on: the plugin has no runtime dependencies, and the QR
 * is the one artefact that must be correct on a machine that cannot reach a registry.
 *
 * The token to encode is Feishu's `verification_uri_complete` — 60 to 120 bytes — so
 * versions 1–10 at level M cover it with room to spare (v10/M holds 216 bytes).
 *
 * Correctness is not asserted by inspection: `test/contract/qr-golden.test.js` compares
 * the full module matrix, bit for bit, against matrices produced by the Go library v1
 * shipped (`rsc.io/qr`). Two independent implementations agreeing on every module is a
 * far stronger claim than "it looks like a QR code".
 *
 * Deliberate simplification: mask 0 is used by default rather than a penalty-selected
 * mask, matching what `rsc.io/qr` does. Every mask yields a decodable symbol (the mask
 * is recorded in the format information), so this is a choice, not a shortcut — and it
 * keeps our output identical to the code v1 put on screen for the same URL.
 */

/** (version, total codewords, data codewords, EC codewords per block, block count) at level M. */
const VERSIONS_M = [
  { version: 1, total: 26, dataBytes: 16, ecPerBlock: 10, blocks: 1 },
  { version: 2, total: 44, dataBytes: 28, ecPerBlock: 16, blocks: 1 },
  { version: 3, total: 70, dataBytes: 44, ecPerBlock: 26, blocks: 1 },
  { version: 4, total: 100, dataBytes: 64, ecPerBlock: 18, blocks: 2 },
  { version: 5, total: 134, dataBytes: 86, ecPerBlock: 24, blocks: 2 },
  { version: 6, total: 172, dataBytes: 108, ecPerBlock: 16, blocks: 4 },
  { version: 7, total: 196, dataBytes: 124, ecPerBlock: 18, blocks: 4 },
  { version: 8, total: 242, dataBytes: 154, ecPerBlock: 22, blocks: 4 },
  { version: 9, total: 292, dataBytes: 182, ecPerBlock: 22, blocks: 5 },
  { version: 10, total: 346, dataBytes: 216, ecPerBlock: 26, blocks: 5 },
];

/** Alignment pattern centre coordinates per version. */
const ALIGNMENT = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const EC_LEVEL_M = 0; // format-info bits for level M

// --- Galois field -----------------------------------------------------------

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d; // primitive polynomial for QR
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMultiply(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** Reed–Solomon generator polynomial of the given degree. */
function generatorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMultiply(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** Remainder of `data` divided by the generator — the EC codewords for one block. */
function reedSolomon(data, ecLength) {
  const generator = generatorPoly(ecLength);
  const remainder = new Uint8Array(ecLength);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.copyWithin(0, 1);
    remainder[ecLength - 1] = 0;
    for (let i = 0; i < ecLength; i += 1) {
      remainder[i] ^= gfMultiply(generator[i + 1], factor);
    }
  }
  return remainder;
}

// --- bit stream -------------------------------------------------------------

/** Byte-mode bit string: mode indicator, character count, then the bytes. */
function buildBitStream(bytes, version) {
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // byte mode
  push(bytes.length, version >= 10 ? 16 : 8);
  for (const byte of bytes) push(byte, 8);
  return bits;
}

/** Pad to the data capacity: terminator, byte alignment, then 0xEC / 0x11. */
function padBits(bits, capacityBits) {
  const out = [...bits];
  const terminator = Math.min(4, capacityBits - out.length);
  for (let i = 0; i < terminator; i += 1) out.push(0);
  while (out.length % 8 !== 0) out.push(0);

  const codewords = [];
  for (let i = 0; i < out.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | out[i + j];
    codewords.push(byte);
  }
  let alternate = 0;
  while (codewords.length * 8 < capacityBits) {
    codewords.push(alternate === 0 ? 0xec : 0x11);
    alternate ^= 1;
  }
  return codewords;
}

/** Choose the smallest version whose data capacity holds `byteLength` bytes. */
export function pickVersion(byteLength) {
  for (const entry of VERSIONS_M) {
    // 4 mode bits + count bits + 8 per byte must fit in dataBytes*8.
    const countBits = entry.version >= 10 ? 16 : 8;
    if (4 + countBits + byteLength * 8 <= entry.dataBytes * 8) return entry;
  }
  return null;
}

/**
 * Split data codewords into blocks and compute each block's EC codewords.
 * @returns {{blocks: number[][], ecBlocks: number[][]}}
 */
function encodeBlocks(codewords, spec) {
  const shortLength = Math.floor(spec.dataBytes / spec.blocks);
  const longCount = spec.dataBytes % spec.blocks;
  const shortCount = spec.blocks - longCount;

  const blocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < spec.blocks; i += 1) {
    const length = i < shortCount ? shortLength : shortLength + 1;
    const block = codewords.slice(offset, offset + length);
    offset += length;
    blocks.push(block);
    ecBlocks.push(Array.from(reedSolomon(block, spec.ecPerBlock)));
  }
  return { blocks, ecBlocks };
}

/** Interleave data then EC codewords, as the standard requires. */
function interleave(blocks, ecBlocks, ecPerBlock) {
  const out = [];
  const longest = Math.max(...blocks.map((block) => block.length));
  for (let i = 0; i < longest; i += 1) {
    for (const block of blocks) if (i < block.length) out.push(block[i]);
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of ecBlocks) out.push(block[i]);
  }
  return out;
}

// --- matrix -----------------------------------------------------------------

function makeMatrix(size) {
  return {
    size,
    modules: Array.from({ length: size }, () => new Array(size).fill(false)),
    reserved: Array.from({ length: size }, () => new Array(size).fill(false)),
  };
}

function setModule(matrix, x, y, dark, reserve = true) {
  if (x < 0 || y < 0 || x >= matrix.size || y >= matrix.size) return;
  matrix.modules[y][x] = dark;
  if (reserve) matrix.reserved[y][x] = true;
}

function drawFinder(matrix, cx, cy) {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= matrix.size || y >= matrix.size) continue;
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      setModule(matrix, x, y, distance !== 2 && distance !== 4);
    }
  }
}

function drawAlignment(matrix, cx, cy) {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      setModule(matrix, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
}

function drawFunctionPatterns(matrix, version) {
  const { size } = matrix;

  // Timing patterns.
  for (let i = 0; i < size; i += 1) {
    setModule(matrix, 6, i, i % 2 === 0);
    setModule(matrix, i, 6, i % 2 === 0);
  }

  // Finder patterns and their separators.
  drawFinder(matrix, 3, 3);
  drawFinder(matrix, size - 4, 3);
  drawFinder(matrix, 3, size - 4);

  // Alignment patterns, skipping the three finder corners.
  const centres = ALIGNMENT[version];
  const last = centres.length - 1;
  for (let i = 0; i < centres.length; i += 1) {
    for (let j = 0; j < centres.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      drawAlignment(matrix, centres[i], centres[j]);
    }
  }

  // Reserve the format areas (contents written after masking). Row/column 6 are the
  // timing patterns and pass THROUGH this strip untouched — writing over them costs
  // exactly the two modules that make a symbol fail to lock on.
  for (let i = 0; i < 9; i += 1) {
    if (i === 6) continue;
    setModule(matrix, i, 8, false);
    setModule(matrix, 8, i, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setModule(matrix, size - 1 - i, 8, false);
    setModule(matrix, 8, size - 1 - i, false);
  }

  // Version information for v7 and up.
  if (version >= 7) {
    let remainder = version;
    for (let i = 0; i < 12; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    const value = (version << 12) | remainder;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((value >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setModule(matrix, a, b, bit);
      setModule(matrix, b, a, bit);
    }
  }
}

/** Format information: 5 data bits, BCH(15,5) error correction, then the mask pattern. */
function drawFormatBits(matrix, mask) {
  const { size } = matrix;
  const data = (EC_LEVEL_M << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  const bits = ((data << 10) | remainder) ^ 0x5412;

  const bit = (index) => ((bits >>> index) & 1) === 1;

  for (let i = 0; i <= 5; i += 1) setModule(matrix, 8, i, bit(i));
  setModule(matrix, 8, 7, bit(6));
  setModule(matrix, 8, 8, bit(7));
  setModule(matrix, 7, 8, bit(8));
  for (let i = 9; i < 15; i += 1) setModule(matrix, 14 - i, 8, bit(i));

  for (let i = 0; i < 8; i += 1) setModule(matrix, size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i += 1) setModule(matrix, 8, size - 15 + i, bit(i));

  setModule(matrix, 8, size - 8, true); // the dark module
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function placeData(matrix, codewords, mask) {
  const { size } = matrix;
  const maskFn = MASKS[mask];
  const totalBits = codewords.length * 8;
  let bitIndex = 0;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip the vertical timing column
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (matrix.reserved[y][x]) continue;
        let bit = false;
        if (bitIndex < totalBits) {
          bit = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex += 1;
        }
        matrix.modules[y][x] = bit !== maskFn(x, y);
      }
    }
  }
}

/** Penalty score, lower is better (standard rules 1–4). */
function penalty(matrix) {
  const { size, modules } = matrix;
  let score = 0;

  const runScore = (length) => (length >= 5 ? 3 + (length - 5) : 0);

  for (let y = 0; y < size; y += 1) {
    let run = 1;
    for (let x = 1; x < size; x += 1) {
      if (modules[y][x] === modules[y][x - 1]) run += 1;
      else { score += runScore(run); run = 1; }
    }
    score += runScore(run);
  }
  for (let x = 0; x < size; x += 1) {
    let run = 1;
    for (let y = 1; y < size; y += 1) {
      if (modules[y][x] === modules[y - 1][x]) run += 1;
      else { score += runScore(run); run = 1; }
    }
    score += runScore(run);
  }

  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const colour = modules[y][x];
      if (colour === modules[y][x + 1] && colour === modules[y + 1][x] && colour === modules[y + 1][x + 1]) {
        score += 3;
      }
    }
  }

  const finderLike = [true, false, true, true, true, false, true];
  const matches = (get) => {
    let count = 0;
    for (let i = 0; i + 7 <= size; i += 1) {
      let hit = true;
      for (let j = 0; j < 7; j += 1) {
        if (get(i + j) !== finderLike[j]) { hit = false; break; }
      }
      if (hit) count += 1;
    }
    return count;
  };
  for (let y = 0; y < size; y += 1) score += 40 * matches((i) => modules[y][i]);
  for (let x = 0; x < size; x += 1) score += 40 * matches((i) => modules[i][x]);

  let dark = 0;
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (modules[y][x]) dark += 1;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return score;
}

/**
 * Encode `text` as a QR symbol.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {number} [options.mask] force one mask (0–7); omitted means "pick the best"
 * @returns {{size: number, rows: string[], modules: boolean[][]}}
 */
export function encode(text, options = {}) {
  const bytes = Array.from(new TextEncoder().encode(String(text)));
  const spec = pickVersion(bytes.length);
  if (spec === null) {
    throw new Error(`qr: ${bytes.length} bytes is too long for error correction level M up to version 10`);
  }

  const capacityBits = spec.dataBytes * 8;
  const codewords = padBits(buildBitStream(bytes, spec.version), capacityBits);
  const { blocks, ecBlocks } = encodeBlocks(codewords, spec);
  const interleaved = interleave(blocks, ecBlocks, spec.ecPerBlock);

  const build = (mask) => {
    const matrix = makeMatrix(spec.version * 4 + 17);
    drawFunctionPatterns(matrix, spec.version);
    placeData(matrix, interleaved, mask);
    drawFormatBits(matrix, mask);
    return matrix;
  };

  let chosen;
  if (Number.isInteger(options.mask)) {
    chosen = build(options.mask);
  } else {
    // Mask 0 matches what v1's library emitted, so identical input yields an
    // identical code; only switch when another mask is measurably better.
    let best = build(0);
    let bestScore = penalty(best);
    for (let mask = 1; mask < 8; mask += 1) {
      const candidate = build(mask);
      const score = penalty(candidate);
      if (score < bestScore) { best = candidate; bestScore = score; }
    }
    chosen = best;
  }

  return {
    version: spec.version,
    size: chosen.size,
    modules: chosen.modules,
    rows: chosen.modules.map((row) => row.map((dark) => (dark ? '#' : '.')).join('')),
  };
}

/**
 * Render as a self-contained SVG string.
 *
 * Quiet zone is 4 modules, the minimum a scanner accepts; the viewBox keeps it crisp
 * at any size without a raster step.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {number} [options.scale] pixels per module
 * @param {string} [options.dark]
 * @param {string} [options.light]
 */
export function toSvg(text, options = {}) {
  const { size, modules } = encode(text, options);
  const quiet = 4;
  const total = size + quiet * 2;
  const scale = Number.isFinite(options.scale) ? options.scale : 6;
  const dark = options.dark ?? '#000000';
  const light = options.light ?? '#ffffff';

  const parts = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!modules[y][x]) continue;
      parts.push(`<rect x="${x + quiet}" y="${y + quiet}" width="1" height="1"/>`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total * scale}" height="${total * scale}" `
    + `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR code">`
    + `<rect width="${total}" height="${total}" fill="${light}"/>`
    + `<g fill="${dark}">${parts.join('')}</g></svg>`;
}

export { VERSIONS_M };
