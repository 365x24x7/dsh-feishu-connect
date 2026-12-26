/**
 * Unit tests for v1 daemon conflict detection (`src/host/diagnostics/v1-conflict.js`).
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { detectV1Conflict, extractV1AppIds } from '../../src/host/diagnostics/v1-conflict.js';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-v1-conflict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('extractV1AppIds reads double- and single-quoted app_id lines and ignores secrets', () => {
  const toml = `
[[projects]]
name = "dsh"
[projects.platforms.options]
app_id = "cli_same123"
app_secret = "super-secret-value"
# second project
app_id = 'cli_other456'
`;
  const ids = extractV1AppIds(toml);
  assert.deepEqual(ids, ['cli_same123', 'cli_other456']);
  assert.equal(ids.some((id) => id.includes('secret')), false);
});

test('detectV1Conflict flags suspected=true when v1 shares appId and its log is fresh', (t) => {
  const home = sandbox(t);
  mkdirSync(join(home, '.cc-connect', 'logs'), { recursive: true });
  writeFileSync(join(home, '.cc-connect', 'config.toml'), 'app_id = "cli_same"\napp_secret = "never-leak"\n', 'utf8');
  const logPath = join(home, '.cc-connect', 'logs', 'cc-connect.log');
  writeFileSync(logPath, 'retrying\n', 'utf8');
  const nowMs = Date.now();
  utimesSync(logPath, new Date(nowMs - 5_000), new Date(nowMs - 5_000));

  const res = detectV1Conflict({ appId: 'cli_same', home, now: () => nowMs });
  assert.equal(res.sameApp, true);
  assert.equal(res.daemonActive, true);
  assert.equal(res.suspected, true);
  assert.doesNotMatch(JSON.stringify(res), /never-leak/);
});

test('detectV1Conflict returns suspected=false when v1 log is stale (daemon stopped)', (t) => {
  const home = sandbox(t);
  mkdirSync(join(home, '.cc-connect', 'logs'), { recursive: true });
  writeFileSync(join(home, '.cc-connect', 'config.toml'), 'app_id = "cli_same"\n', 'utf8');
  const logPath = join(home, '.cc-connect', 'logs', 'cc-connect.log');
  writeFileSync(logPath, 'old line\n', 'utf8');
  const nowMs = Date.now();
  utimesSync(logPath, new Date(nowMs - 10 * 60_000), new Date(nowMs - 10 * 60_000));

  const res = detectV1Conflict({ appId: 'cli_same', home, now: () => nowMs });
  assert.equal(res.sameApp, true);
  assert.equal(res.daemonActive, false);
  assert.equal(res.suspected, false);
});

test('detectV1Conflict returns suspected=false when v1 uses a different appId or is absent', (t) => {
  const home = sandbox(t);
  assert.equal(detectV1Conflict({ appId: 'cli_v2', home }).suspected, false);
  assert.equal(detectV1Conflict({ appId: '', home }).suspected, false);

  mkdirSync(join(home, '.cc-connect', 'logs'), { recursive: true });
  writeFileSync(join(home, '.cc-connect', 'config.toml'), 'app_id = "cli_different"\n', 'utf8');
  writeFileSync(join(home, '.cc-connect', 'logs', 'cc-connect.log'), 'fresh\n', 'utf8');
  const res = detectV1Conflict({ appId: 'cli_v2', home });
  assert.equal(res.sameApp, false);
  assert.equal(res.suspected, false);
});
