/**
 * Quiet-hour editor contract.
 *
 * The page renders windows as rows of time pickers but stores v1's
 * `HH:MM-HH:MM,...` string, so the two halves must agree on that format. The editor
 * lives in the browser bundle and cannot be imported here, so its helpers are lifted
 * out of the source and exercised against the host's real parser — the only pairing
 * that matters, and the one a typo would silently break.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseWindows } from '../../src/host/quiet/hours.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const source = readFileSync(join(root, 'src/client/index.js'), 'utf8');

/** Pull `const NAME = …` / `function NAME(…)` blocks out of the client source. */
function lift(names) {
  const pieces = [];
  for (const name of names) {
    const declaration = source.indexOf(`const ${name} =`) !== -1
      ? source.indexOf(`const ${name} =`)
      : source.indexOf(`function ${name}(`);
    assert.notEqual(declaration, -1, `${name} not found in the client bundle`);
    // Walk to the matching closing brace of the declaration.
    let depth = 0;
    let started = false;
    let end = declaration;
    for (let index = declaration; index < source.length; index += 1) {
      const char = source[index];
      if (char === '{') { depth += 1; started = true; }
      else if (char === '}') { depth -= 1; if (started && depth === 0) { end = index + 1; break; } }
      else if (char === ';' && !started && source.slice(declaration, index).includes('=')) { end = index + 1; break; }
    }
    pieces.push(source.slice(declaration, end));
  }
  return pieces.join('\n');
}

const body = lift(['TIME', 'splitWindows', 'joinWindows', 'countIncomplete']);
// eslint-disable-next-line no-new-func -- evaluating the exact bundle source is the point
const helpers = new Function(`${body.replace(/\bexport\b/g, '')}
  return { splitWindows, joinWindows, countIncomplete, TIME };`)();

const { splitWindows, joinWindows, countIncomplete, TIME } = helpers;

// --- parsing ----------------------------------------------------------------

test('a v1 window string splits into editable rows', () => {
  assert.deepEqual(splitWindows('08:00-11:30,19:00-21:00'), [
    { start: '08:00', end: '11:30' },
    { start: '19:00', end: '21:00' },
  ]);
});

test('an empty string is no rows, not one broken row', () => {
  assert.deepEqual(splitWindows(''), []);
  assert.deepEqual(splitWindows(undefined), []);
  assert.deepEqual(splitWindows('   '), []);
});

test('stray entries are dropped instead of blanking the field', () => {
  // A migrated config may carry an array-ish or padded value; losing the good rows
  // because one is odd would silently disable quiet hours.
  assert.deepEqual(splitWindows('08:00-11:30, nonsense ,19:00-21:00'), [
    { start: '08:00', end: '11:30' },
    { start: '19:00', end: '21:00' },
  ]);
  assert.deepEqual(splitWindows('8:00-11:30'), [], 'unpadded hours are not a time');
  assert.deepEqual(splitWindows('25:00-26:00'), [], 'out-of-range hours are not a time');
});

test('crossing midnight survives a round trip', () => {
  assert.deepEqual(splitWindows('22:00-07:00'), [{ start: '22:00', end: '07:00' }]);
});

// --- serialising ------------------------------------------------------------

test('rows serialise back into the stored format', () => {
  assert.equal(joinWindows([{ start: '08:00', end: '11:30' }, { start: '19:00', end: '21:00' }]), '08:00-11:30,19:00-21:00');
  assert.equal(joinWindows([]), '');
});

test('the number of ranges is unbounded', () => {
  const many = Array.from({ length: 12 }, (_, index) => ({
    start: `${String(index).padStart(2, '0')}:00`,
    end: `${String(index).padStart(2, '0')}:30`,
  }));
  assert.equal(splitWindows(joinWindows(many)).length, 12);
});

test('a half-filled row is dropped rather than saved as garbage', () => {
  assert.equal(joinWindows([{ start: '08:00', end: '' }]), '');
  assert.equal(joinWindows([{ start: '', end: '' }]), '');
  assert.equal(countIncomplete([{ start: '08:00', end: '' }]), 1);
  assert.equal(countIncomplete([{ start: '', end: '' }]), 0, 'an untouched row is not an error');
  assert.equal(countIncomplete([{ start: '08:00', end: '09:00' }]), 0);
});

// --- agreement with the host ------------------------------------------------

test('what the editor writes, the host reads back unchanged', () => {
  // This is the whole contract: the page and the daemon must not disagree about what a
  // window means, or quiet hours look enabled and do nothing.
  const cases = [
    '08:00-11:30',
    '08:00-11:30,19:00-21:00',
    '00:00-23:59',
    '22:00-07:00',
    '00:00-00:01',
  ];
  for (const text of cases) {
    const host = parseWindows(text);
    const roundTrip = joinWindows(splitWindows(text));
    const hostAgain = parseWindows(roundTrip);
    assert.deepEqual(hostAgain.windows, host.windows, `host disagrees after a round trip of ${text}`);
    assert.deepEqual(hostAgain.invalid, [], `the editor produced an invalid window for ${text}`);
  }
});

test('a zero-length window is refused by both halves', () => {
  // `23:59-23:59` looks like a range and restricts nothing; saving it would leave the
  // user believing quiet hours were configured.
  assert.deepEqual(parseWindows('23:59-23:59').windows, [], 'the host rejects it');
  assert.equal(joinWindows([{ start: '23:59', end: '23:59' }]), '', 'so the editor must not emit it');
  assert.equal(countIncomplete([{ start: '23:59', end: '23:59' }]), 1, 'and must flag it for the user');
});

test('the editor and the host agree on what is invalid', () => {
  for (const bad of ['8:00-9:00', '24:00-01:00', '08:00', '08:00-', '-09:00', 'ab-cd']) {
    assert.deepEqual(splitWindows(bad), [], `the editor accepted ${bad}`);
    assert.equal(parseWindows(bad).windows.length, 0, `the host accepted ${bad}`);
  }
});
