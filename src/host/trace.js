/**
 * Activation trace.
 *
 * A DSH plugin can fail silently: the patch entry is present, every file is in place,
 * and yet nothing registers — with no console to look at, because the desktop host has
 * no terminal. That is exactly the failure this project already hit once with the v1
 * settings page.
 *
 * So the plugin leaves a short, timestamped trace of how far activation got. It is
 * appended, never truncated, and contains no credentials — only which phase ran. When
 * something is wrong, the last line says where.
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_BYTES = 64 * 1024;

/** Where the trace lives. */
export function tracePath(options = {}) {
  return join(options.home ?? homedir(), '.cc-connect-v2', 'last-activation.log');
}

/**
 * One trace line.
 *
 * Failures here must never break activation, so everything is swallowed: a diagnostic
 * that can kill the thing it is diagnosing is worse than none.
 *
 * @param {string} phase short marker, e.g. `module-evaluated`
 * @param {Record<string, unknown>} [fields] extra key/value detail
 * @param {object} [options]
 * @param {string} [options.home]
 */
export function trace(phase, fields = {}, options = {}) {
  try {
    const file = tracePath(options);
    mkdirSync(join(options.home ?? homedir(), '.cc-connect-v2'), { recursive: true, mode: 0o700 });
    const detail = Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(' ');
    const stamp = new Date().toISOString();
    appendFileSync(file, `${stamp} ${phase}${detail === '' ? '' : ` ${detail}`}\n`, { encoding: 'utf8', mode: 0o600 });
    trim(file);
    return file;
  } catch {
    return null;
  }
}

/** Keep the trace from growing without bound; the tail is what matters. */
function trim(file) {
  try {
    if (statSync(file).size <= MAX_BYTES) return;
    writeFileSync(file, readFileSync(file, 'utf8').slice(-MAX_BYTES / 2), 'utf8');
  } catch {
    /* trimming is best effort */
  }
}
