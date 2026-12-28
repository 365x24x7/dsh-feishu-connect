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
import { dirname, join } from 'node:path';

const MAX_BYTES = 64 * 1024;

/** Where the trace lives. */
export function tracePath(options = {}) {
  const override = typeof process !== 'undefined' ? process.env?.CC_CONNECT_V2_HOME : undefined;
  const root = typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(options.home ?? homedir(), '.cc-connect-v2');
  return join(root, 'last-activation.log');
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
  // The node test runner executes activations against fixture homes. They must not
  // append to the user's real activation log (which drowned production evidence).
  if (typeof process !== 'undefined' && (process.env?.NODE_TEST_CONTEXT !== undefined || process.env?.NODE_ENV === 'test')) {
    return null;
  }
  try {
    const file = tracePath(options);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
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
    const lines = readFileSync(file, 'utf8').split('\n');
    let kept = '';
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const candidate = kept === '' ? lines[index] : `${lines[index]}\n${kept}`;
      if (Buffer.byteLength(candidate, 'utf8') > MAX_BYTES / 2) break;
      kept = candidate;
    }
    // Never keep a half-written first line.
    writeFileSync(file, kept === '' ? '' : `${kept}\n`, 'utf8');
  } catch {
    /* trimming is best effort */
  }
}
