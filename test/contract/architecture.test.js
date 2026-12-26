/**
 * Architectural guards.
 *
 * The founding requirement of v2 is "no external executable": the v1 daemon, its
 * installer, the scheduled task and the systemd unit are all gone. This file pins
 * that claim where it actually matters, and records precisely where it does not.
 *
 * There are exactly two places that shell out, and both are one-shot and
 * user-triggered rather than part of serving a message:
 *
 *   - `config.js#secureDirectory` runs PowerShell once to tighten the ACL on the
 *     directory that holds the app secret. Node has no ACL API.
 *   - `migrate.js#cleanUpLegacy` runs `schtasks /End` or `systemctl disable` once,
 *     and only when the user explicitly asks to remove the v1 runtime.
 *
 * Everything on the message path — transport, REST, sessions, routing, interaction,
 * progress, quiet hours, commands, the orchestrator — must stay free of it.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const hostRoot = join(root, 'src/host');

/** Every .js file under src/host. */
function allHostFiles(directory = hostRoot) {
  const out = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) out.push(...allHostFiles(path));
    else if (name.endsWith('.js')) out.push(path);
  }
  return out;
}

const SPAWN = /child_process|spawnSync|execSync|execFileSync|spawn\(/;

test('the message path never launches a process', () => {
  // These are the modules a Feishu message travels through.
  const runtimeFiles = [
    'runtime.js',
    'commands.js',
    'events.js',
    'feishu/ws.js',
    'feishu/rest.js',
    'feishu/protobuf.js',
    'feishu/connection.js',
    'feishu/dedup.js',
    'session/adapter.js',
    'session/mapper.js',
    'routing/store.js',
    'interaction/callback.js',
    'interaction/manager.js',
    'progress/card.js',
    'quiet/hours.js',
    'index.js',
  ];
  for (const file of runtimeFiles) {
    const source = readFileSync(join(hostRoot, file), 'utf8');
    assert.doesNotMatch(source, SPAWN, `${file} must not launch a process`);
  }
});

test('only the two documented one-shot helpers shell out', () => {
  const offenders = allHostFiles()
    .filter((path) => SPAWN.test(readFileSync(path, 'utf8')))
    .map((path) => relative(hostRoot, path).replaceAll('\\', '/'))
    .sort();
  assert.deepEqual(offenders, ['config.js', 'migrate.js'],
    'a new module shelling out must be a deliberate decision, not an accident');
});

test('the v1 daemon, installer and hooks are not referenced by the runtime', () => {
  // Not a style preference: importing any of these would reintroduce the exact
  // dependency the rewrite exists to remove.
  const forbidden = /cc-connect\.exe|claude_notify\.py|daemon\.json|ScheduledTask|systemctl\s+start/;
  for (const file of ['runtime.js', 'feishu/ws.js', 'feishu/rest.js', 'session/adapter.js', 'index.js']) {
    const source = readFileSync(join(hostRoot, file), 'utf8');
    assert.doesNotMatch(source, forbidden, `${file} must not depend on the v1 runtime`);
  }
});

test('the client bundle never touches the filesystem or child processes', () => {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8');
  assert.doesNotMatch(source, /node:fs|node:child_process|require\('fs'\)/,
    'the browser bundle cannot use Node built-ins');
});

test('the packaged file list contains no tests or credentials', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.files, ['src/', 'cordis.patch.yml', 'README.md', 'LICENSE']);
  assert.equal(pkg.private, undefined, 'a marketplace package must not be private');
  for (const dependency of Object.keys(pkg.dependencies ?? {})) {
    assert.doesNotMatch(dependency, /^file:/, 'a published package must not depend on a local path');
  }
});
