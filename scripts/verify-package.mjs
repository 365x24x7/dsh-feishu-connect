import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function requireValue(condition, message) {
  if (!condition) {
    console.error(`package check failed: ${message}`);
    process.exit(1);
  }
}

requireValue(typeof pkg.name === 'string' && pkg.name.length > 0, 'package name is missing');
requireValue(/^\d+\.\d+\.\d+$/.test(pkg.version), `version is not a stable semver: ${pkg.version}`);
requireValue(pkg.repository?.url === 'git+https://github.com/365x24x7/dsh-feishu-connect.git', 'repository does not point at this repository');
requireValue(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch is missing or moved');
requireValue(existsSync(join(root, pkg.dsh.bundle.patch)), 'dsh.bundle.patch file does not exist');

const clientExport = pkg.exports?.['./client'];
requireValue(typeof clientExport === 'string', 'exports["./client"] must be a file path');
requireValue(existsSync(join(root, clientExport)), `client bundle does not exist: ${clientExport}`);
const clientExportPath = clientExport.replace(/^\.\//, '');

const raw = execSync('npm pack --dry-run --ignore-scripts --json', {
  cwd: root,
  encoding: 'utf8',
});
const packed = JSON.parse(raw)[0];
const files = packed.files.map((entry) => entry.path);
const required = [
  'package.json',
  'cordis.patch.yml',
  'README.md',
  'LICENSE',
  'src/host/index.js',
  srcExportPath(pkg.exports['.']),
  clientExportPath,
];

function srcExportPath(value) {
  return typeof value === 'string' ? value.replace(/^\.\//, '') : null;
}

for (const file of required) {
  requireValue(files.includes(file), `required file is not in the npm tarball: ${file}`);
}

for (const file of files) {
  requireValue(!file.startsWith('test/'), `test file leaked into tarball: ${file}`);
  requireValue(!file.startsWith('.github/'), `GitHub metadata leaked into tarball: ${file}`);
  requireValue(!file.startsWith('docs/') && !file.startsWith('scripts/'), `repository-only file leaked into tarball: ${file}`);
  requireValue(!/(^|\/)\.env(\.|$)|\.log$|\.zip$|(^|\/)node_modules\//.test(file), `sensitive or generated file leaked into tarball: ${file}`);
}

console.log(`package ok: ${pkg.name}@${pkg.version}, ${files.length} files, ${packed.size} bytes packed`);
