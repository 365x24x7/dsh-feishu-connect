import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tag = process.argv[2];
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');

if (!tag) {
  console.error('usage: node scripts/verify-release.mjs vX.Y.Z');
  process.exit(1);
}
if (tag !== `v${version}`) {
  console.error(`tag ${tag} does not match package version ${version}`);
  process.exit(1);
}
if (!changelog.includes(`## ${version}`)) {
  console.error(`CHANGELOG.md has no section for ${version}`);
  process.exit(1);
}

console.log(`release ${tag} matches package.json and CHANGELOG.md`);
