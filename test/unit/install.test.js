/**
 * Installer tests.
 *
 * Runs against a throwaway profile, so it can never touch the real one. The important
 * assertions are about *shape*: the plugin must be registered the way a DSH bundle is
 * registered (manifest + node_modules link + its own patch), because the earlier
 * file-URL-insert form silently registered nothing.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import {
  addToManifest,
  install,
  linkPackage,
  readManifest,
  removeFromManifest,
  resolveProfile,
  stripLegacyInsert,
  stripV1Inserts,
  uninstall,
} from '../../install.mjs';

const PACKAGE_NAME = '@cc-connect/dsh-feishu';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-install-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A fake checkout to link from, so the test never points at the real one. */
function fakeSource(t) {
  const dir = sandbox(t);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '2.0.0' }));
  return dir;
}

function profile(t, { patch = '[]\n' } = {}) {
  const root = sandbox(t);
  const dir = join(root, 'profiles', 'desktop');
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies: { '@deepseek-ai/dsh-base': '1.0.0' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dshswitch'] } },
  }, null, 2));
  writeFileSync(join(dir, 'cordis.patch.yml'), patch);
  return dir;
}

// --- manifest --------------------------------------------------------------

test('the package is added to dependencies and to profile bundles', () => {
  const next = addToManifest(
    { dependencies: { base: '1' }, dsh: { profile: { bundles: ['base'] } } },
    'D:\\work\\dsh-feishu',
  );
  assert.equal(next.dependencies[PACKAGE_NAME], 'link:D:/work/dsh-feishu');
  assert.deepEqual(next.dsh.profile.bundles, ['base', PACKAGE_NAME]);
});

test('adding twice does not duplicate the bundle entry', () => {
  const once = addToManifest({ dependencies: {}, dsh: { profile: { bundles: [] } } }, '/x');
  const twice = addToManifest(once, '/x');
  assert.equal(twice.dsh.profile.bundles.filter((entry) => entry === PACKAGE_NAME).length, 1);
});

test('removal cleans both places and leaves the rest alone', () => {
  const next = removeFromManifest({
    dependencies: { [PACKAGE_NAME]: 'link:/x', other: '2' },
    dsh: { profile: { bundles: ['base', PACKAGE_NAME] } },
  });
  assert.equal(PACKAGE_NAME in next.dependencies, false);
  assert.equal(next.dependencies.other, '2');
  assert.deepEqual(next.dsh.profile.bundles, ['base']);
});

test('the manifest is not mutated in place', () => {
  const original = { dependencies: {}, dsh: { profile: { bundles: [] } } };
  addToManifest(original, '/x');
  assert.deepEqual(original.dsh.profile.bundles, [], 'the caller keeps its own copy');
});

// --- profile validation ----------------------------------------------------

test('a directory that is not a DSH profile is refused', (t) => {
  const empty = sandbox(t);
  assert.throws(() => readManifest(empty), /not an initialized DSH profile/);

  const wrong = sandbox(t);
  writeFileSync(join(wrong, 'package.json'), JSON.stringify({ name: 'something-else' }));
  assert.throws(() => readManifest(wrong), /does not look like a DSH profile/);
});

test('the profile location honours DSH_HOME', () => {
  assert.equal(
    resolveProfile({ home: join('/', 'home', 'u'), environment: {} }),
    resolve(join('/', 'home', 'u'), '.dsh', 'profiles', 'desktop'),
  );
  assert.equal(
    resolveProfile({ home: join('/', 'home', 'u'), environment: { DSH_HOME: join('/', 'custom') } }),
    resolve(join('/', 'custom'), 'profiles', 'desktop'),
  );
});

// --- linking ---------------------------------------------------------------

test('the package is linked into node_modules and the link is idempotent', (t) => {
  const dir = profile(t);
  const source = fakeSource(t);

  assert.equal(linkPackage(dir, source), true, 'first call creates the link');
  const linkPath = join(dir, 'node_modules', '@cc-connect', 'dsh-feishu');
  assert.ok(existsSync(join(linkPath, 'package.json')));
  assert.equal(JSON.parse(readFileSync(join(linkPath, 'package.json'), 'utf8')).name, PACKAGE_NAME);

  assert.equal(linkPackage(dir, source), false, 'second call is a no-op');
});

test('the link resolves as a directory or a link, never a broken path', (t) => {
  const dir = profile(t);
  linkPackage(dir, fakeSource(t));
  const stat = lstatSync(join(dir, 'node_modules', '@cc-connect', 'dsh-feishu'));
  assert.ok(stat.isSymbolicLink() || stat.isDirectory(), 'a junction reads as a link or a directory');
});

test('linking a second checkout retargets the existing link without touching the first', (t) => {
  const dir = profile(t);
  const first = fakeSource(t);
  const second = fakeSource(t);
  const linkPath = join(dir, 'node_modules', '@cc-connect', 'dsh-feishu');

  assert.equal(linkPackage(dir, first), true);
  assert.equal(linkPackage(dir, second), true, 'a different checkout must replace the old link');
  assert.equal(realpathSync.native(linkPath), realpathSync.native(second));
  assert.ok(existsSync(join(first, 'package.json')), 'the checkout that used to be linked is untouched');
  assert.equal(linkPackage(dir, second), false, 'the now-correct link is a no-op');
});

// --- legacy repair ---------------------------------------------------------

test('the old file-URL insert is removed from the profile patch', (t) => {
  const legacy = [
    '# user entry',
    '- id: user-owned',
    '# BEGIN cc-connect v2 (managed by install.mjs)',
    '- insert:',
    '    - id: cc-connect-feishu',
    '      name: "file:///old/index.js"',
    '# END cc-connect v2',
    '',
  ].join('\n');
  const dir = profile(t, { patch: legacy });

  assert.equal(stripLegacyInsert(dir), true);
  const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
  assert.match(text, /- id: user-owned/, 'user entries survive');
  assert.doesNotMatch(text, /cc-connect/, 'the legacy block is gone');
});

test('stripping when nothing is there is a no-op', (t) => {
  const dir = profile(t);
  assert.equal(stripLegacyInsert(dir), false);
});

/**
 * The exact shape `install.ps1` (v1) wrote: two insert blocks, each wrapped in its own
 * BEGIN/END comment pair, pointing at absolute paths under `~/.cc-connect`.
 */
const V1_PATCH = [
  '# Your patch layer for this dsh profile.',
  '- id: ui-settings',
  '  name: "@deepseek-ai/dsh-client-ui-settings"',
  '  config:',
  '    enabled: true',
  '- id: session-log-deepseek',
  '  name: "@deepseek-ai/dsh-session-log-deepseek"',
  '  config:',
  '    enabled: false',
  '# BEGIN cc-connect desktop bridge (managed by install.mjs)',
  '- insert:',
  '    - id: cc-connect-desktop-bridge',
  '      name: "file:///C:/Users/x/.cc-connect/dsh-bridge/index.js"',
  '# END cc-connect desktop bridge',
  '# BEGIN cc-connect settings page (managed by install.mjs)',
  '- insert:',
  '    - id: cc-connect-config',
  '      name: "file:///C:/Users/x/.cc-connect/dsh-config/index.js"',
  '',
  '# END cc-connect settings page',
  '',
].join('\n');

test('the two v1 file-URL plugins are removed and nothing else is touched', (t) => {
  const dir = profile(t, { patch: V1_PATCH });
  const { changed, removed } = stripV1Inserts(dir);
  assert.equal(changed, true);
  assert.equal(removed.length, 2, `expected both v1 blocks, got ${JSON.stringify(removed)}`);

  const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
  assert.doesNotMatch(text, /dsh-bridge|dsh-config/, 'the v1 plugins are gone');
  assert.doesNotMatch(text, /cc-connect/, 'and so are their markers');
  // The profile's own layer must survive byte-for-byte.
  assert.match(text, /- id: ui-settings\n {2}name: "@deepseek-ai\/dsh-client-ui-settings"\n {2}config:\n {4}enabled: true/);
  assert.match(text, /- id: session-log-deepseek\n {2}name: "@deepseek-ai\/dsh-session-log-deepseek"\n {2}config:\n {4}enabled: false/);
  assert.doesNotMatch(text, /\n{3,}/, 'the removal does not leave a widening gap');
});

test('an unmarked v1 insert is still recognised by its path', (t) => {
  // A hand-edited patch may keep the insert but lose the comments.
  const patch = [
    '- id: ui-settings',
    '  name: "@deepseek-ai/dsh-client-ui-settings"',
    '- insert:',
    '    - id: cc-connect-config',
    '      name: "file:///C:/Users/x/.cc-connect/dsh-config/index.js"',
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
  ].join('\n');
  const dir = profile(t, { patch });
  const { changed, removed } = stripV1Inserts(dir);
  assert.equal(changed, true);
  assert.equal(removed.length, 1);
  const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');
  assert.doesNotMatch(text, /dsh-config/);
  assert.match(text, /- id: agent-default-model/, 'the entry after the block survives');
  assert.match(text, /- id: ui-settings/, 'the entry before it survives');
});

test('an insert for some other plugin is left alone', (t) => {
  const patch = [
    '- insert:',
    '    - id: someone-else',
    '      name: "file:///C:/Users/x/other-plugin/index.js"',
    '- id: ui-settings',
    '  name: "@deepseek-ai/dsh-client-ui-settings"',
  ].join('\n');
  const dir = profile(t, { patch });
  assert.equal(stripV1Inserts(dir).changed, false);
  assert.match(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), /someone-else/);
});

test('stripping v1 plugins twice is a no-op', (t) => {
  const dir = profile(t, { patch: V1_PATCH });
  assert.equal(stripV1Inserts(dir).changed, true);
  assert.equal(stripV1Inserts(dir).changed, false);
});

test('install reports the v1 plugins it removed', (t) => {
  const dir = profile(t, { patch: V1_PATCH });
  const source = fakeSource(t);
  const result = install({ profileDir: dir, source });
  assert.equal(result.v1Removed.length, 2);
  assert.doesNotMatch(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), /dsh-bridge/);
});

// --- round trip ------------------------------------------------------------

test('install then uninstall restores the manifest', (t) => {
  const dir = profile(t);
  const source = fakeSource(t);
  const before = readFileSync(join(dir, 'package.json'), 'utf8');

  const installed = install({ profileDir: dir, source });
  assert.equal(installed.manifestChanged, true);
  const manifest = readManifest(dir).metadata;
  assert.ok(manifest.dsh.profile.bundles.includes(PACKAGE_NAME));
  assert.equal(manifest.dsh.profile.bundles.includes('@local/dshswitch'), true, 'other bundles survive');

  const removed = uninstall({ profileDir: dir });
  assert.equal(removed.unlinked, true);
  assert.deepEqual(
    JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
    JSON.parse(before),
    'uninstall restores the original manifest',
  );
});

test('installing twice reports no manifest change the second time', (t) => {
  const dir = profile(t);
  const source = fakeSource(t);
  assert.equal(install({ profileDir: dir, source }).manifestChanged, true);
  assert.equal(install({ profileDir: dir, source }).manifestChanged, false);
});

test('uninstall removes the link so nothing is left behind', (t) => {
  const dir = profile(t);
  install({ profileDir: dir, source: fakeSource(t) });
  assert.ok(existsSync(join(dir, 'node_modules', '@cc-connect', 'dsh-feishu')));
  uninstall({ profileDir: dir });
  assert.equal(existsSync(join(dir, 'node_modules', '@cc-connect', 'dsh-feishu')), false);
});

test('install leaves no temporary file behind', (t) => {
  const dir = profile(t);
  install({ profileDir: dir, source: fakeSource(t) });
  assert.doesNotMatch(readFileSync(join(dir, 'package.json'), 'utf8'), /\.tmp/);
});

test('the bundle patch inserts the entry by package name, not by file url', () => {
  // This is the whole point of the bundle form; a file URL here registers nothing.
  // Only the YAML body counts — the prose comment above it explains the old mistake
  // and mentions `file:///` on purpose.
  const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8');
  const body = patch
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  assert.match(body, /name: "@cc-connect\/dsh-feishu"/);
  assert.doesNotMatch(body, /file:\/\//);
  assert.match(body, /- id: cc-connect-feishu/);
});
