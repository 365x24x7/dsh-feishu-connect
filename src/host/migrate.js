/**
 * v1 → v2 migration and cleanup.
 *
 * Two rules, both chosen so a mistake is recoverable:
 *
 *  1. **Read v1, never write it.** The old daemon still reads `config.toml`; a v2
 *     install that rewrote it would break a rollback. Migration only *reads*, and
 *     produces a v2 config object the caller can review before saving.
 *  2. **Cleanup is opt-in and reversible.** It stops the old runtime and moves its
 *     files aside with a timestamp, never deleting them.
 *
 * The v1 formats:
 *   ~/.cc-connect/config.toml                     feishu app_id/app_secret + [display]
 *   ~/.cc-connect/notify_config.json              quiet_hours / urgent
 *   ~/.cc-connect/workspace_bindings.json         chat/topic → workspace bindings
 */

import { copyFileSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

/** Where v1 kept its state. */
export function resolveLegacyPaths({ home = homedir() } = {}) {
  const root = join(home, '.cc-connect');
  return {
    root,
    config: join(root, 'config.toml'),
    notify: join(root, 'notify_config.json'),
    bindings: join(root, 'workspace_bindings.json'),
    daemon: join(root, 'daemon.json'),
    discovery: join(root, 'dsh-bridge'),
    settingsPlugin: join(root, 'dsh-config'),
  };
}

/**
 * Parse the handful of `config.toml` values this plugin needs.
 *
 * A full TOML parser would be a dependency for four lookups. This reads sections and
 * `key = value` pairs, skips comments, and stops at the first thing it does not
 * understand — returning what it found so far plus a warning, rather than guessing.
 *
 * @param {string} text
 */
export function parseLegacyToml(text) {
  const values = {};
  const warnings = [];
  let section = '';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch !== null) {
      section = sectionMatch[1].trim();
      continue;
    }
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (pair === null) {
      warnings.push(`unparsed line: ${line.slice(0, 60)}`);
      continue;
    }
    const key = pair[1];
    let value = pair[2].trim();
    const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(value) ?? /^'([^']*)'$/.exec(value);
    if (quoted !== null) {
      value = quoted[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else if (value === 'true' || value === 'false') {
      value = value === 'true';
    } else if (/^-?\d+$/.test(value)) {
      value = Number(value);
    } else if (value.startsWith('[')) {
      warnings.push(`array value for ${section}.${key} is ignored`);
      continue;
    }
    values[section === '' ? key : `${section}.${key}`] = value;
  }
  return { values, warnings };
}

/** Find the first Feishu platform's credentials, wherever the project happens to be. */
export function pickFeishuCredentials(values) {
  for (const [key, value] of Object.entries(values)) {
    if (!key.endsWith('.app_id') || typeof value !== 'string' || value === '') continue;
    const prefix = key.slice(0, -'.app_id'.length);
    if (!/platforms/i.test(prefix)) continue;
    const secret = values[`${prefix}.app_secret`];
    if (typeof secret !== 'string' || secret === '') continue;
    return { appId: value, appSecret: secret };
  }
  return null;
}

/**
 * Build a v2 config from whatever v1 left behind.
 *
 * Never throws on a missing file — a fresh machine has nothing to migrate and that is
 * not an error.
 *
 * @param {object} [options]
 * @param {string} [options.home]
 */
export function readLegacyConfig(options = {}) {
  const paths = resolveLegacyPaths(options);
  const found = {
    config: existsSync(paths.config),
    notify: existsSync(paths.notify),
    bindings: existsSync(paths.bindings),
  };
  if (!found.config && !found.notify && !found.bindings) {
    return { found: false, paths, patch: null, warnings: [] };
  }

  const warnings = [];
  const patch = {};

  if (found.config) {
    const parsed = parseLegacyToml(readFileSync(paths.config, 'utf8'));
    warnings.push(...parsed.warnings);
    const credentials = pickFeishuCredentials(parsed.values);
    if (credentials !== null) {
      patch.feishu = { ...credentials, region: 'feishu' };
    } else {
      warnings.push('no Feishu app_id/app_secret pair found in config.toml');
    }
    // v1 stored display settings per project under [projects...options].
    const display = {};
    for (const [key, value] of Object.entries(parsed.values)) {
      if (key.endsWith('.thinking_messages') && typeof value === 'boolean') display.thinkingMessages = value;
      if (key.endsWith('.tool_messages') && typeof value === 'boolean') display.toolMessages = value;
      if (key.endsWith('.merge_text') && typeof value === 'boolean') display.mergeText = value;
      if (key.endsWith('.thinking_max_len') && typeof value === 'number') display.thinkingMaxLen = value;
      if (key.endsWith('.tool_max_len') && typeof value === 'number') display.toolMaxLen = value;
    }
    if (Object.keys(display).length > 0) patch.display = display;
  }

  if (found.notify) {
    try {
      const notify = JSON.parse(readFileSync(paths.notify, 'utf8'));
      const quiet = notify?.quiet_hours;
      if (quiet !== undefined && quiet !== null && typeof quiet === 'object') {
        patch.quietHours = {
          enabled: quiet.enabled === true,
          weekdayWindows: normalizeWindows(quiet.weekday_windows),
          holidayWindows: normalizeWindows(quiet.holiday_windows),
        };
      }
      if (typeof notify?.urgent === 'boolean') {
        patch.behaviour = { urgent: notify.urgent };
      }
    } catch (error) {
      warnings.push(`notify_config.json is not valid JSON: ${error.message}`);
    }
  }

  return { found: true, paths, patch, warnings, files: found };
}

/** v1 accepted an array or a string; v2 stores one comma-separated string. */
function normalizeWindows(value) {
  if (Array.isArray(value)) return value.join(',');
  if (typeof value === 'string') return value;
  return '';
}

/**
 * Parse one v1 binding key.
 *
 * v1 wrote `feishu:<chatId>` and `feishu:<chatId>:topic:<threadId>`; an older layout
 * used `:root:`. Both are accepted, and anything else is reported rather than dropped.
 *
 * @param {string} key
 * @returns {{chatId: string, topicId: string|null}|null}
 */
function parseBindingKey(key) {
  if (typeof key !== 'string' || key === '') return null;
  // Older files keyed rows by the bare chat id (`oc_…`) or `oc_…:root:om_…`; newer
  // ones prefix `feishu:`. The chat id itself is the reliable discriminator.
  const normalized = key.startsWith('feishu:') ? key : `feishu:${key}`;
  const parts = normalized.split(':');
  if (parts[0] !== 'feishu' || parts.length < 2 || !parts[1].startsWith('oc_')) return null;
  if (parts.length === 2) return { chatId: parts[1], topicId: null };
  if (parts.length === 4 && parts[2] === 'topic') return { chatId: parts[1], topicId: parts[3] };
  if (parts[2] === 'root') return { chatId: parts[1], topicId: parts.slice(3).join(':') || null };
  return null;
}

/**
 * Read v1 workspace bindings.
 *
 * The real shape is one nested table per project:
 *
 *   { "project:king": { "feishu:oc_…": { workspace: "D:\\…", bound_at: "…" } } }
 *
 * The first version of this parser read the top level directly and looked for a
 * `path` field, so a real v1 install migrated **zero** of its bindings — the very
 * groups the bot was already a member of.
 *
 * @param {object} [options]
 */
export function readLegacyBindings(options = {}) {
  const paths = resolveLegacyPaths(options);
  if (!existsSync(paths.bindings)) return { entries: [], warnings: [] };

  let raw;
  try {
    raw = JSON.parse(readFileSync(paths.bindings, 'utf8'));
  } catch (error) {
    return { entries: [], warnings: [`workspace_bindings.json is not valid JSON: ${error.message}`] };
  }

  const warnings = [];
  const entries = [];
  const source = raw?.bindings ?? raw?.chats ?? raw;
  if (source === null || typeof source !== 'object') {
    return { entries: [], warnings: ['workspace_bindings.json has no binding table'] };
  }

  /** Walk one table of `feishu:…` keys. */
  const collect = (table) => {
    for (const [key, value] of Object.entries(table)) {
      const parsed = parseBindingKey(key);
      if (parsed === null) {
        warnings.push(`无法解析的绑定键：${key}`);
        continue;
      }
      const path = typeof value === 'string'
        ? value
        : (value?.workspace ?? value?.path ?? '');
      if (typeof path !== 'string' || path === '') {
        warnings.push(`绑定 ${key} 没有工作区路径`);
        continue;
      }
      const boundAt = Number.isFinite(Date.parse(value?.bound_at)) ? Date.parse(value.bound_at) : 0;
      entries.push({ chatId: parsed.chatId, topicId: parsed.topicId, path, boundAt });
    }
  };

  // The real v1 file nests everything under one table per project
  // (`{"project:king": {"feishu:oc_…": {workspace, bound_at}}}`); an older layout put
  // the `feishu:` keys at the top level. Reading only the top level migrated zero of
  // this machine's 91 bindings, so both shapes are accepted.
  const flat = Object.keys(source).some((key) => key.startsWith('feishu:') || key.startsWith('oc_'));
  if (flat) {
    collect(source);
  } else {
    for (const [projectKey, table] of Object.entries(source)) {
      if (table === null || typeof table !== 'object') {
        warnings.push(`项目 ${projectKey} 不是绑定表`);
        continue;
      }
      collect(table);
    }
  }

  // A chat-level row and a topic-level row can name the same workspace; the routing
  // store treats them as distinct keys, so only exact duplicates collapse here.
  const seen = new Set();
  const unique = entries.filter((entry) => {
    const key = `${entry.chatId}|${entry.topicId ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { entries: unique, warnings };
}

/**
 * Stop the v1 runtime and move its files aside.
 *
 * Every step is best effort and reported, because a cleanup that throws halfway
 * leaves the user in a state neither version explains.
 *
 * @param {object} options
 * @param {string} [options.home]
 * @param {(command: string, args: string[]) => {status: number}} [options.run]
 * @param {boolean} [options.dryRun]
 */
export function cleanUpLegacy(options = {}) {
  const run = options.run ?? ((command, args) => {
    const result = spawnSync(command, args, { stdio: 'ignore', windowsHide: true, timeout: 60_000 });
    return { status: result.status ?? -1 };
  });
  const dryRun = options.dryRun === true;
  const paths = resolveLegacyPaths(options);
  const steps = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  const record = (name, outcome, detail) => steps.push({ name, outcome, detail });

  // 1. Stop the scheduled task (Windows) or systemd unit (Linux). Failure is normal
  //    on a machine that never installed v1.
  if (process.platform === 'win32') {
    const stopped = dryRun ? { status: 0 } : run('schtasks.exe', ['/End', '/TN', 'cc-connect']);
    record('stop-scheduled-task', stopped.status === 0 ? 'ok' : 'skipped', 'cc-connect scheduled task');
  } else {
    const stopped = dryRun ? { status: 0 } : run('systemctl', ['--user', 'disable', '--now', 'cc-connect']);
    record('stop-systemd', stopped.status === 0 ? 'ok' : 'skipped', 'cc-connect.service');
  }

  // 2. Move the v1 state aside. Never delete: a rollback needs it.
  for (const [name, path] of [
    ['config', paths.config],
    ['notify', paths.notify],
    ['bindings', paths.bindings],
    ['daemon', paths.daemon],
  ]) {
    if (!existsSync(path)) {
      record(`move-${name}`, 'absent', path);
      continue;
    }
    if (dryRun) {
      record(`move-${name}`, 'dry-run', `${path} → ${path}.v1-backup-${stamp}`);
      continue;
    }
    try {
      renameSync(path, `${path}.v1-backup-${stamp}`);
      record(`move-${name}`, 'ok', `${path}.v1-backup-${stamp}`);
    } catch (error) {
      record(`move-${name}`, 'failed', error.message);
    }
  }

  // 3. Keep a readable copy of the config in case the rename above surprises someone.
  if (!dryRun && existsSync(`${paths.config}.v1-backup-${stamp}`)) {
    try {
      copyFileSync(`${paths.config}.v1-backup-${stamp}`, `${paths.config}.v1-backup-${stamp}.copy`);
      record('copy-config', 'ok', 'readable duplicate of the v1 config');
    } catch (error) {
      record('copy-config', 'failed', error.message);
    }
  }

  return { steps, dryRun, stamp };
}

/** Remove the v1 *plugins* from a DSH profile patch, leaving everything else intact. */
export function stripLegacyPluginBlocks(patchText) {
  let out = String(patchText ?? '');
  const removed = [];
  for (const name of ['desktop bridge', 'settings page']) {
    const begin = `# BEGIN cc-connect ${name} (managed by install.mjs)`;
    const end = `# END cc-connect ${name}`;
    const first = out.indexOf(begin);
    if (first === -1) continue;
    const last = out.indexOf(end, first);
    if (last === -1) continue;
    out = out.slice(0, first) + out.slice(last + end.length);
    removed.push(name);
  }
  return { text: out, removed };
}
