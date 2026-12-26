/**
 * Basic smoke test to verify project structure.
 * Phase 1.1 acceptance: npm test runs successfully.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '../..');

test('package.json exists and has correct metadata', () => {
  const pkgPath = join(projectRoot, 'package.json');
  assert(existsSync(pkgPath), 'package.json not found');

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  assert.equal(pkg.name, '@cc-connect/dsh-feishu');
  assert.equal(pkg.version, '2.2.1');
  assert.equal(pkg.type, 'module');
  assert(pkg.dsh, 'Missing dsh metadata');
  assert(pkg.dsh.bundle, 'Missing dsh.bundle config');
});

test('host entry point exists', () => {
  const hostPath = join(projectRoot, 'src/host/index.js');
  assert(existsSync(hostPath), 'src/host/index.js not found');

  const content = readFileSync(hostPath, 'utf8');
  assert(content.includes('export const name'), 'Missing export const name');
  assert(content.includes('export const inject'), 'Missing export const inject');
  assert(content.includes('export function apply'), 'Missing export function apply');
});

test('client entry point exists at the path the loader resolves', () => {
  // The loader reads `exports["./client"]` relative to the located package.json — not
  // a file named client.js at the root. Asserting the resolved path keeps this test
  // honest when the manifest moves the entry.
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  const declared = pkg.exports?.['./client'];
  assert.equal(typeof declared, 'string', 'exports["./client"] must name the bundle');
  const clientPath = join(projectRoot, declared);
  assert(existsSync(clientPath), `${declared} not found`);

  const content = readFileSync(clientPath, 'utf8');
  assert(content.includes('__ModuleLoader__'), 'Not a valid DSH client module');
});

test('cordis patch file exists', () => {
  const patchPath = join(projectRoot, 'cordis.patch.yml');
  assert(existsSync(patchPath), 'cordis.patch.yml not found');
});

test('required directories exist', () => {
  const dirs = [
    'src/host/feishu',
    'src/host/session',
    'src/host/routing',
    'src/host/interaction',
    'src/host/progress',
    'src/host/storage',
    'src/client/setup',
    'src/client/config',
    'test/contract',
    'test/integration'
  ];

  for (const dir of dirs) {
    const dirPath = join(projectRoot, dir);
    assert(existsSync(dirPath), `Directory ${dir} not found`);
  }
});

// v2.1.0: package.json is the single authority for the plugin version. The literals
// that surface it used to be bumped by hand and drift; this guard turns drift red.
test('version literals stay in sync with package.json', () => {
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  const v = pkg.version;
  const read = (rel) => readFileSync(join(projectRoot, rel), 'utf8');

  const host = read('src/host/index.js');
  assert(host.includes(`const VERSION = '${v}'`), `index.js VERSION 常量不是 ${v}`);
  assert(host.includes(`version: '${v}'`), `index.js module-evaluated trace 不是 ${v}`);

  const runtime = read('src/host/runtime.js');
  assert(runtime.includes(`**${v}**`), `runtime.js versionCard 不是 ${v}`);
  assert(runtime.includes(`版本: '${v}'`), `runtime.js 状态卡版本不是 ${v}`);

  const readme = read('README.md');
  assert(readme.includes(`v${v}`), `README 标题不是 v${v}`);
});
