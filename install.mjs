#!/usr/bin/env node
/**
 * Register (or remove) this plugin in a DSH desktop profile.
 *
 * It installs the plugin as a **bundle**, which is how a published DSH plugin is
 * composed: the package is linked into the profile's `node_modules`, named in
 * `dsh.profile.bundles`, and its own `cordis.patch.yml` inserts the entry by package
 * name. That is what `@local/dshswitch`, `dsh-ppt` and the rest of this machine's
 * plugins do.
 *
 * An earlier version instead appended a `file:///...` insert to the profile's own
 * patch. That form works for a bare module (the v1 `dsh-bridge` uses it), but it is
 * not how a package is meant to be composed: nothing registered, and there was no
 * console to say why. This installer also repairs that leftover.
 *
 * Everything here is idempotent and reversible with `--uninstall`.
 */

import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packageName = '@cc-connect/dsh-feishu';
const legacyBegin = '# BEGIN cc-connect v2 (managed by install.mjs)';
const legacyEnd = '# END cc-connect v2';

/** Locate the desktop profile. `DSH_HOME` wins, then `~/.dsh`. */
export function resolveProfile({ home = homedir(), environment = process.env, profileDir } = {}) {
  if (profileDir) return resolve(profileDir);
  const configured = environment.DSH_HOME;
  const dshHome = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : join(home, '.dsh');
  return resolve(join(dshHome, 'profiles', 'desktop'));
}

function atomicWrite(path, content) {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return false;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  return true;
}

/** Read and validate the profile manifest. */
export function readManifest(profileDir) {
  const path = join(profileDir, 'package.json');
  if (!existsSync(path)) {
    throw new Error(`cc-connect v2: ${profileDir} is not an initialized DSH profile (open the desktop once)`);
  }
  const metadata = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(metadata?.dsh?.profile?.bundles)) {
    throw new Error(`cc-connect v2: ${profileDir} does not look like a DSH profile`);
  }
  return { path, metadata };
}

/** Add the package to `dependencies` and `dsh.profile.bundles`. */
export function addToManifest(metadata, source = here) {
  const next = JSON.parse(JSON.stringify(metadata));
  next.dependencies = next.dependencies ?? {};
  // `link:` keeps the checkout editable, which is what a local install is for. A
  // published package would use a version range instead.
  next.dependencies[packageName] = `link:${String(source).replaceAll('\\', '/')}`;
  if (!next.dsh.profile.bundles.includes(packageName)) next.dsh.profile.bundles.push(packageName);
  return next;
}

/** Remove the package from both places. */
export function removeFromManifest(metadata) {
  const next = JSON.parse(JSON.stringify(metadata));
  if (next.dependencies) delete next.dependencies[packageName];
  next.dsh.profile.bundles = next.dsh.profile.bundles.filter((entry) => entry !== packageName);
  return next;
}

/** Point `node_modules/@cc-connect/dsh-feishu` at the checkout. */
export function linkPackage(profileDir, source = here) {
  const scopeDir = join(profileDir, 'node_modules', '@cc-connect');
  const linkPath = join(scopeDir, 'dsh-feishu');
  mkdirSync(scopeDir, { recursive: true });

  let existing = null;
  try { existing = lstatSync(linkPath); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  // `realpathSync` reports a Windows junction as its own path; the native variant
  // resolves it to the checkout it points at.
  const canonical = (path) => realpathSync.native(path);
  const target = canonical(source);
  if (existing !== null) {
    let current = '';
    try { current = canonical(linkPath); } catch { /* broken or unreadable link */ }
    if (current === target) return false;
    const literal = join(canonical(scopeDir), 'dsh-feishu');
    const junction = existing.isDirectory()
      && !existing.isSymbolicLink()
      && current !== ''
      && current !== literal;
    if (existing.isSymbolicLink()) {
      // Remove the symlink itself; never recurse through it into the previous checkout.
      unlinkSync(linkPath);
    } else if (junction) {
      // Node reports a Windows junction as a directory under lstat. rmdir removes the
      // reparse point and leaves its target/contents untouched.
      rmdirSync(linkPath);
    } else {
      throw new Error(`cc-connect v2: ${linkPath} is a real directory, not a link; move it aside before installing ${target}`);
    }
  }
  // A junction, not a symlink: Windows symlinks need elevation, junctions do not.
  symlinkSync(target, linkPath, 'junction');
  return true;
}

/** Strip the legacy file-URL insert from the profile patch, if a previous run added it. */
export function stripLegacyInsert(profileDir) {
  const patchPath = join(profileDir, 'cordis.patch.yml');
  if (!existsSync(patchPath)) return false;
  const original = readFileSync(patchPath, 'utf8');
  const first = original.indexOf(legacyBegin);
  if (first === -1) return false;
  const last = original.indexOf(legacyEnd, first);
  if (last === -1) throw new Error('cc-connect v2: legacy managed block has no end marker; fix it by hand');
  const text = (original.slice(0, first) + original.slice(last + legacyEnd.length)).replace(/\n{3,}/g, '\n\n');
  return atomicWrite(patchPath, text);
}

/** The two v1 patch entries, and the managed comment pairs `install.ps1` wrote around them. */
const V1_TARGETS = [
  /\.cc-connect[\\/]dsh-bridge[\\/]index\.js/,
  /\.cc-connect[\\/]dsh-config[\\/]index\.js/,
];
const V1_MARKERS = [
  ['# BEGIN cc-connect desktop bridge', '# END cc-connect desktop bridge'],
  ['# BEGIN cc-connect settings page', '# END cc-connect settings page'],
];

/**
 * Remove the **v1** file-URL plugins from the profile patch.
 *
 * v1 installed two plugins by absolute path: the desktop bridge (the daemon's event
 * source) and the settings page. v2 replaces both — its own host half and its own
 * settings section — so leaving them in place produced two 「飞书连接」 entries in DSH,
 * one of them wired to a daemon v2 does not have.
 *
 * The markers are dropped when present; the fallback below removes a whole `- insert:`
 * block that names either v1 path, because a hand-edited patch may lack the comments.
 *
 * @param {string} profileDir
 * @returns {{changed: boolean, removed: string[]}}
 */
export function stripV1Inserts(profileDir) {
  const patchPath = join(profileDir, 'cordis.patch.yml');
  if (!existsSync(patchPath)) return { changed: false, removed: [] };
  const original = readFileSync(patchPath, 'utf8');
  const lines = original.split('\n');
  const removed = [];
  const kept = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const marker = V1_MARKERS.find(([begin]) => line.trimStart().startsWith(begin));
    if (marker !== undefined) {
      const [begin, end] = marker;
      let stop = i + 1;
      while (stop < lines.length && !lines[stop].trimStart().startsWith(end)) stop += 1;
      // An unterminated block is left alone: guessing where it ends is how a patch layer
      // loses an unrelated plugin.
      if (stop >= lines.length) { kept.push(line); continue; }
      removed.push(begin);
      i = stop;
      continue;
    }
    kept.push(line);
  }

  // Fallback: an unmarked `- insert:` block naming a v1 path.
  const swept = [];
  for (let i = 0; i < kept.length; i += 1) {
    const line = kept[i];
    if (!/^\s*-\s+insert:\s*$/.test(line)) { swept.push(line); continue; }
    const indent = line.length - line.trimStart().length;
    let stop = i + 1;
    while (stop < kept.length) {
      const candidate = kept[stop];
      if (candidate.trim() === '') { stop += 1; continue; }
      const nextIndent = candidate.length - candidate.trimStart().length;
      if (nextIndent <= indent) break;
      stop += 1;
    }
    const block = kept.slice(i, stop);
    if (V1_TARGETS.some((pattern) => block.some((entry) => pattern.test(entry)))) {
      removed.push(block.map((entry) => entry.trim()).filter(Boolean).join(' ').slice(0, 120));
      i = stop - 1;
      continue;
    }
    swept.push(line);
  }

  if (removed.length === 0) return { changed: false, removed };
  const text = swept.join('\n').replace(/\n{3,}/g, '\n\n');
  return { changed: atomicWrite(patchPath, text), removed };
}

/** Install as a bundle. */
export function install(options = {}) {
  const profileDir = resolveProfile(options);
  const { path, metadata } = readManifest(profileDir);
  const source = options.source ?? here;
  const manifestChanged = atomicWrite(path, `${JSON.stringify(addToManifest(metadata, source), null, 2)}\n`);
  const linked = linkPackage(profileDir, source);
  const legacyRemoved = stripLegacyInsert(profileDir);
  const v1 = stripV1Inserts(profileDir);
  return { profileDir, manifestChanged, linked, legacyRemoved, v1Removed: v1.removed, v1Changed: v1.changed };
}

/** Remove the bundle registration and the link. */
export function uninstall(options = {}) {
  const profileDir = resolveProfile(options);
  const { path, metadata } = readManifest(profileDir);
  const manifestChanged = atomicWrite(path, `${JSON.stringify(removeFromManifest(metadata), null, 2)}\n`);

  const linkPath = join(profileDir, 'node_modules', '@cc-connect', 'dsh-feishu');
  let unlinked = false;
  if (existsSync(linkPath)) {
    rmSync(linkPath, { recursive: true, force: true });
    unlinked = true;
  }
  return { profileDir, manifestChanged, unlinked };
}

function main(args) {
  const options = {};
  let remove = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--uninstall') { remove = true; continue; }
    if (args[i] === '--profile-dir') {
      if (!args[i + 1]) throw new Error('--profile-dir needs a value');
      options.profileDir = args[++i];
      continue;
    }
    if (args[i] === '--home') {
      if (!args[i + 1]) throw new Error('--home needs a value');
      options.home = args[++i];
      continue;
    }
    throw new Error(`unknown argument ${args[i]}`);
  }

  if (remove) {
    const result = uninstall(options);
    console.log(`cc-connect v2 removed from ${result.profileDir}`);
    console.log('Restart DSH Desktop to unload it.');
    return;
  }

  const result = install(options);
  console.log(`cc-connect v2 installed as a bundle in ${result.profileDir}`);
  console.log(`  manifest updated : ${result.manifestChanged}`);
  console.log(`  package linked   : ${result.linked}`);
  console.log(`  legacy insert    : ${result.legacyRemoved ? 'removed' : 'none'}`);
  console.log(`  v1 plugins       : ${result.v1Removed.length === 0 ? 'none' : `removed ${result.v1Removed.length} (${result.v1Removed.join(' | ')})`}`);
  console.log('Restart DSH Desktop to load it. Settings → 飞书连接 will then appear.');
  console.log(`Activation trace: ${join(homedir(), '.cc-connect-v2', 'last-activation.log')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
