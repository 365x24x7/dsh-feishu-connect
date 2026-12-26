/**
 * Best-effort detector for a running v1 Go daemon competing for the same Feishu app.
 *
 * Feishu delivers each long-connection event (including `card.action.trigger` clicks)
 * to only ONE connected client per app. When the v1 daemon (`cc-connect.exe`, auto-
 * started by a scheduled task on Windows) is still running with the same `app_id`,
 * clicks and messages silently land on v1 and vanish — the exact 2026-12-13 「按钮点了
 * 没有任何反应」 symptom.
 *
 * Strictly read-only, never logs or returns any credential/secret: only compares the
 * public `app_id` and checks whether the v1 daemon log has been written recently.
 * Known limitation: an idle v1 daemon that has not written a log line within the
 * freshness window will not be flagged.
 */

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Default window within which a modified v1 log indicates a live daemon. */
export const DEFAULT_ACTIVE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Extract all Feishu `app_id` values declared in a v1 `config.toml`.
 * Matches `app_id = "..."` / `app_id = '...'`; never touches `app_secret`.
 * @param {string} toml
 * @returns {string[]}
 */
export function extractV1AppIds(toml) {
  if (typeof toml !== 'string' || toml === '') return [];
  const ids = [];
  const pattern = /^\s*app_id\s*=\s*(?:"([^"]+)"|'([^']+)')/gm;
  let match = pattern.exec(toml);
  while (match !== null) {
    const value = (match[1] ?? match[2] ?? '').trim();
    if (value !== '' && !ids.includes(value)) ids.push(value);
    match = pattern.exec(toml);
  }
  return ids;
}

/**
 * Inspect whether a v1 cc-connect daemon appears to be running on the same Feishu app.
 *
 * @param {object} [options]
 * @param {string} [options.appId] current v2 plugin appId
 * @param {string} [options.home] home directory override (for tests)
 * @param {() => number} [options.now] clock override
 * @param {number} [options.activeWindowMs] log-mtime freshness threshold
 * @param {(path: string, enc: string) => string} [options.readFile] fs override
 * @param {(path: string) => {mtimeMs: number}} [options.stat] fs override
 * @returns {{sameApp: boolean, daemonActive: boolean, suspected: boolean, logAgeMs: number|null}}
 */
export function detectV1Conflict(options = {}) {
  const appId = typeof options.appId === 'string' ? options.appId.trim() : '';
  if (appId === '') {
    return { sameApp: false, daemonActive: false, suspected: false, logAgeMs: null };
  }
  const home = options.home ?? homedir();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const activeWindowMs = Number.isFinite(options.activeWindowMs) ? options.activeWindowMs : DEFAULT_ACTIVE_WINDOW_MS;
  const readFile = typeof options.readFile === 'function' ? options.readFile : readFileSync;
  const stat = typeof options.stat === 'function' ? options.stat : statSync;

  const v1Dir = join(home, '.cc-connect');
  let sameApp = false;
  try {
    const content = readFile(join(v1Dir, 'config.toml'), 'utf8');
    sameApp = extractV1AppIds(content).includes(appId);
  } catch {
    // No v1 config or unreadable — no conflict detectable.
    return { sameApp: false, daemonActive: false, suspected: false, logAgeMs: null };
  }
  if (!sameApp) {
    return { sameApp: false, daemonActive: false, suspected: false, logAgeMs: null };
  }

  let logAgeMs = null;
  let daemonActive = false;
  try {
    const info = stat(join(v1Dir, 'logs', 'cc-connect.log'));
    if (Number.isFinite(info?.mtimeMs)) {
      logAgeMs = Math.max(0, now() - info.mtimeMs);
      daemonActive = logAgeMs <= activeWindowMs;
    }
  } catch {
    daemonActive = false;
  }

  return {
    sameApp,
    daemonActive,
    suspected: sameApp && daemonActive,
    logAgeMs,
  };
}
