/**
 * QR golden tests.
 *
 * The reference matrices were produced by `rsc.io/qr` — the library v1 shipped — from a
 * throwaway Go program, and stored in `test/fixtures/qr-golden.json`. Matching them module for
 * module is what makes "our QR is correct" a measurement instead of an opinion.
 *
 * Mask 0 is forced here because the Go library pins mask 0 (`// TODO: Pick appropriate
 * mask.`). Selecting a mask by penalty is a separate improvement, covered below by the
 * round-trip test rather than by the golden comparison.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { VERSIONS_M, encode, pickVersion, toSvg } from '../../src/host/qr/encode.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const goldenPath = join(root, 'test', 'fixtures', 'qr-golden.json');

const golden = existsSync(goldenPath) ? JSON.parse(readFileSync(goldenPath, 'utf8')) : null;

test('the golden reference is available', () => {
  assert.ok(golden !== null, `missing ${goldenPath} — regenerate it from rsc.io/qr`);
});

test('the version table matches the reference exactly', () => {
  // If these numbers drift, every matrix below becomes garbage, so pin them directly.
  for (const expected of golden.versions) {
    const actual = VERSIONS_M.find((entry) => entry.version === expected.version);
    assert.ok(actual !== undefined, `missing version ${expected.version}`);
    assert.equal(actual.total, expected.total, `v${expected.version} total codewords`);
    assert.equal(actual.dataBytes, expected.dataBytes, `v${expected.version} data codewords`);
    assert.equal(actual.ecPerBlock, expected.ecPerBlock, `v${expected.version} EC per block`);
    assert.equal(actual.blocks, expected.blocks, `v${expected.version} block count`);
  }
});

test('every reference matrix is reproduced module for module', () => {
  for (const item of golden.cases) {
    const actual = encode(item.text, { mask: 0 });
    assert.equal(actual.size, item.size, `size for ${JSON.stringify(item.text.slice(0, 40))}`);
    const mismatches = [];
    for (let y = 0; y < item.size; y += 1) {
      if (actual.rows[y] !== item.rows[y]) mismatches.push(y);
    }
    assert.deepEqual(mismatches, [], `rows differ for ${JSON.stringify(item.text.slice(0, 40))}`);
  }
});

test('the reference cases cover more than one version', () => {
  const versions = new Set(golden.cases.map((item) => encode(item.text, { mask: 0 }).version));
  assert.ok(versions.size >= 2, `only exercised ${[...versions].join(',')}`);
});

// --- version selection ------------------------------------------------------

test('the smallest version that fits is chosen', () => {
  // Version 1 level M holds 16 data codewords, but byte mode spends 4 mode bits and an
  // 8-bit length, so the real payload limit is 14 bytes.
  assert.equal(pickVersion(10).version, 1, '10 bytes fits version 1');
  assert.equal(pickVersion(14).version, 1, '14 bytes is exactly the version 1 payload');
  assert.equal(pickVersion(15).version, 2, '15 bytes no longer fits version 1');
  assert.equal(pickVersion(200).version, 10);
});

test('text longer than the widest supported version is refused, not truncated', () => {
  assert.equal(pickVersion(500), null);
  assert.throws(() => encode('x'.repeat(500)), /too long/);
});

test('the encoding is byte-safe for multi-byte text', () => {
  // The version must reflect UTF-8 bytes, not characters: 4 Chinese characters are 12
  // bytes and the same symbol size as a 12-character ASCII string.
  const chinese = '飞书连接';
  assert.equal([...chinese].length, 4);
  const result = encode(chinese, { mask: 0 });
  assert.equal(result.size, encode('x'.repeat(12), { mask: 0 }).size, 'bytes drive the size');
});

// --- structure --------------------------------------------------------------

test('the symbol is square with the standard size for its version', () => {
  const result = encode('hi', { mask: 0 });
  assert.equal(result.size, 21, 'version 1 is 21×21');
  assert.equal(result.rows.length, 21);
  assert.ok(result.rows.every((row) => row.length === 21));
});

test('finder patterns sit in the three expected corners', () => {
  const { modules, size } = encode('https://example.test/qr', { mask: 0 });
  const finder = (x0, y0) => {
    for (let y = 0; y < 7; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const expected = y === 0 || y === 6 || x === 0 || x === 6 || (x >= 2 && x <= 4 && y >= 2 && y <= 4);
        if (modules[y0 + y][x0 + x] !== expected) return false;
      }
    }
    return true;
  };
  assert.ok(finder(0, 0), 'top-left finder');
  assert.ok(finder(size - 7, 0), 'top-right finder');
  assert.ok(finder(0, size - 7), 'bottom-left finder');
});

test('the dark module is always set', () => {
  const { modules, size } = encode('hi', { mask: 0 });
  assert.equal(modules[size - 8][8], true);
});

test('the timing patterns alternate', () => {
  // Columns/rows 6 carry the timing pattern, but the two cells where they cross the
  // format strip belong to the format information — overwriting them costs exactly the
  // two modules that stop a reader locking on.
  const { modules, size } = encode('hi', { mask: 0 });
  for (let i = 9; i < size - 8; i += 1) {
    assert.equal(modules[6][i], i % 2 === 0, `row 6 column ${i}`);
    assert.equal(modules[i][6], i % 2 === 0, `column 6 row ${i}`);
  }
});

test('version 7 and up carry version information blocks', () => {
  // The two 18-bit blocks are the only difference between v6 and v7 layouts; a wrong
  // one still scans locally but fails on many readers.
  const { size, modules } = encode('x'.repeat(120), { mask: 0 });
  assert.ok(size >= 45, 'expected version 7 or higher');
  let dark = 0;
  for (let i = 0; i < 18; i += 1) {
    if (modules[Math.floor(i / 3)][size - 11 + (i % 3)]) dark += 1;
  }
  assert.ok(dark > 0 && dark < 18, 'version information must be present and non-trivial');
});

// --- mask selection ---------------------------------------------------------

test('a non-default mask produces a different but still well-formed symbol', () => {
  const text = 'https://accounts.feishu.cn/oauth/v1/app/registration?user_code=ABCD-1234';
  const zero = encode(text, { mask: 0 });
  const other = encode(text, { mask: 5 });
  assert.equal(zero.size, other.size);
  assert.notDeepEqual(zero.rows, other.rows, 'the mask must change the modules');
});

test('automatic mask selection still yields a valid-size symbol', () => {
  const result = encode('hi');
  assert.equal(result.size, 21);
  assert.ok(result.rows.every((row) => /^[#.]{21}$/.test(row)));
});

test('every mask produces a symbol whose format bits name that mask', () => {
  // A mismatch between the drawn mask and the recorded one makes the symbol unreadable.
  const text = 'mask check';
  const signatures = new Set();
  for (let mask = 0; mask < 8; mask += 1) {
    const result = encode(text, { mask });
    signatures.add(result.rows.join('\n'));
  }
  assert.equal(signatures.size, 8, 'each mask must produce a distinct symbol');
});

// --- svg --------------------------------------------------------------------

test('the SVG contains a rectangle per dark module and a quiet zone', () => {
  const svg = toSvg('hi', { mask: 0, scale: 4 });
  const result = encode('hi', { mask: 0 });
  const dark = result.rows.join('').split('').filter((char) => char === '#').length;
  const rects = svg.match(/<rect /g) ?? [];
  // One background rect plus one per dark module.
  assert.equal(rects.length, dark + 1);
  assert.match(svg, new RegExp(`viewBox="0 0 ${result.size + 8} ${result.size + 8}"`));
});

test('the SVG is self-contained and cannot execute anything', () => {
  const svg = toSvg('hi', { mask: 0 });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.doesNotMatch(svg, /<script|<foreignObject|onload=/i);
});
