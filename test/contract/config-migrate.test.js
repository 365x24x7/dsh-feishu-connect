/**
 * Config, migration and cleanup tests.
 *
 * The two claims worth pinning: the secret never reaches the browser projection, and
 * migration never writes to the v1 files.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  DEFAULTS,
  applyUpdate,
  loadConfig,
  publicConfig,
  resolveConfigPath,
  saveConfig,
  validateConfig,
} from '../../src/host/config.js';
import {
  cleanUpLegacy,
  parseLegacyToml,
  pickFeishuCredentials,
  readLegacyBindings,
  readLegacyConfig,
  resolveLegacyPaths,
  stripLegacyPluginBlocks,
} from '../../src/host/migrate.js';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-v2-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// --- validation ------------------------------------------------------------

test('an empty config validates and picks up every default', () => {
  const result = validateConfig({});
  assert.equal(result.ok, true);
  assert.deepEqual(result.config.display, DEFAULTS.display);
  assert.equal(result.config.quietHours.enabled, false);
  assert.equal(result.config.feishu.region, 'feishu');
  // 2026-11-17: 群免@是用户选择而非权限问题——默认关，避免要求未发布的敏感权限。
  assert.equal(result.config.behaviour.groupReplyAll, false, 'group_reply_all defaults OFF');
});

test('an unknown region is refused because it picks the API domain', () => {
  const result = validateConfig({ feishu: { region: 'us' } });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(), /feishu\.region/);
});

test('negative limits and wait times are refused', () => {
  assert.equal(validateConfig({ display: { thinkingMaxLen: -1 } }).ok, false);
  assert.equal(validateConfig({ behaviour: { waitSeconds: -5 } }).ok, false);
});

test('unknown keys are dropped rather than persisted', () => {
  const result = validateConfig({ nonsense: { a: 1 }, display: { bogus: true } });
  assert.equal(result.ok, true);
  assert.equal('nonsense' in result.config, false);
  assert.equal('bogus' in result.config.display, false);
});

// --- browser projection ----------------------------------------------------

test('the public projection never contains the secret', () => {
  const config = { ...DEFAULTS, feishu: { appId: 'cli_x', appSecret: 'super-secret', region: 'feishu' } };
  const view = publicConfig(config);
  assert.equal(view.feishu.appId, 'cli_x');
  assert.equal(view.feishu.hasSecret, true);
  assert.doesNotMatch(JSON.stringify(view), /super-secret/);
});

test('an empty secret is reported as not configured, not as configured', () => {
  assert.equal(publicConfig(DEFAULTS).feishu.hasSecret, false);
});

// --- updates ---------------------------------------------------------------

test('an empty secret in a patch keeps the stored one', () => {
  const current = { ...DEFAULTS, feishu: { appId: 'cli_x', appSecret: 'kept', region: 'feishu' } };
  const next = applyUpdate(current, { feishu: { appId: 'cli_y', appSecret: '' } });
  assert.equal(next.feishu.appSecret, 'kept', 'clearing the box must not erase the credential');
  assert.equal(next.feishu.appId, 'cli_y');
});

test('a non-empty secret replaces the stored one', () => {
  const next = applyUpdate(DEFAULTS, { feishu: { appSecret: 'new-secret' } });
  assert.equal(next.feishu.appSecret, 'new-secret');
});

test('unknown patch keys are ignored', () => {
  const next = applyUpdate(DEFAULTS, { display: { bogus: 1 }, nonsense: true });
  assert.equal('bogus' in next.display, false);
});

// --- persistence -----------------------------------------------------------

test('a missing config file loads defaults and says it was absent', (t) => {
  const home = sandbox(t);
  const result = loadConfig({ home, environment: {} });
  assert.equal(result.ok, true);
  assert.equal(result.existed, false);
  assert.deepEqual(result.config.display, DEFAULTS.display);
});

test('a saved config round-trips', (t) => {
  const home = sandbox(t);
  const saved = saveConfig({ ...DEFAULTS, feishu: { appId: 'cli_a', appSecret: 's', region: 'lark' } }, { home, environment: {} });
  assert.equal(saved.feishu.appId, 'cli_a');

  const loaded = loadConfig({ home, environment: {} });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.existed, true);
  assert.equal(loaded.config.feishu.region, 'lark');
});

test('a corrupt config is an error, not a silent reset', (t) => {
  // Resetting would delete the secret and the user's bindings without warning.
  const home = sandbox(t);
  const paths = resolveConfigPath({ home, environment: {} });
  mkdirSync(paths.directory, { recursive: true });
  writeFileSync(paths.file, '{ not json');

  const result = loadConfig({ home, environment: {} });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /not valid JSON/);
});

test('an unsupported config version is refused', (t) => {
  const home = sandbox(t);
  const paths = resolveConfigPath({ home, environment: {} });
  mkdirSync(paths.directory, { recursive: true });
  writeFileSync(paths.file, JSON.stringify({ version: 99 }));

  const result = loadConfig({ home, environment: {} });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /unsupported config version/);
});

test('saving an invalid config throws instead of writing it', (t) => {
  const home = sandbox(t);
  assert.throws(
    () => saveConfig({ feishu: { region: 'bogus' } }, { home, environment: {} }),
    /refusing to save invalid config/,
  );
  assert.equal(existsSync(resolveConfigPath({ home, environment: {} }).file), false);
});

test('the previous config is kept as a backup', (t) => {
  const home = sandbox(t);
  saveConfig({ ...DEFAULTS, feishu: { appId: 'first', appSecret: '', region: 'feishu' } }, { home, environment: {} });
  saveConfig({ ...DEFAULTS, feishu: { appId: 'second', appSecret: '', region: 'feishu' } }, { home, environment: {} });

  const paths = resolveConfigPath({ home, environment: {} });
  assert.match(readFileSync(paths.backup, 'utf8'), /first/);
});

test('CC_CONNECT_V2_HOME overrides the location', () => {
  const paths = resolveConfigPath({ home: '/ignored', environment: { CC_CONNECT_V2_HOME: '/custom/place' } });
  assert.equal(paths.directory, '/custom/place');
});

// --- legacy toml -----------------------------------------------------------

test('the legacy toml reader finds sections and typed values', () => {
  const { values, warnings } = parseLegacyToml(`
# comment
[projects.base.platforms.feishu]
app_id = "cli_abc"
app_secret = 'shh'
group_reply_all = true
[projects.base.agent.options]
thinking_messages = false
thinking_max_len = 200
`);
  assert.equal(values['projects.base.platforms.feishu.app_id'], 'cli_abc');
  assert.equal(values['projects.base.platforms.feishu.app_secret'], 'shh');
  assert.equal(values['projects.base.platforms.feishu.group_reply_all'], true);
  assert.equal(values['projects.base.agent.options.thinking_messages'], false);
  assert.equal(values['projects.base.agent.options.thinking_max_len'], 200);
  assert.deepEqual(warnings, []);
});

test('the credential picker ignores non-platform app ids', () => {
  const values = { 'other.app_id': 'not-a-platform', 'projects.p.platforms.feishu.app_id': 'cli_a', 'projects.p.platforms.feishu.app_secret': 's' };
  assert.deepEqual(pickFeishuCredentials(values), { appId: 'cli_a', appSecret: 's' });
  assert.equal(pickFeishuCredentials({ 'x.app_id': 'y' }), null);
});

test('an unparsable line is reported, not silently skipped', () => {
  const { warnings } = parseLegacyToml('this is not toml\n');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unparsed line/);
});

// --- legacy migration ------------------------------------------------------

test('migration reads credentials, display and quiet hours without writing v1', (t) => {
  const home = sandbox(t);
  const paths = resolveLegacyPaths({ home });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, `
[projects.base.platforms.feishu]
app_id = "cli_legacy"
app_secret = "legacy-secret"
[projects.base.agent.options]
thinking_messages = true
merge_text = true
tool_max_len = 400
`);
  writeFileSync(paths.notify, JSON.stringify({
    quiet_hours: { enabled: true, weekday_windows: '08:00-11:30', holiday_windows: '10:00-16:00' },
    urgent: false,
  }));

  const before = readFileSync(paths.config, 'utf8');
  const result = readLegacyConfig({ home });

  assert.equal(result.found, true);
  assert.deepEqual(result.patch.feishu, { appId: 'cli_legacy', appSecret: 'legacy-secret', region: 'feishu' });
  assert.equal(result.patch.display.thinkingMessages, true);
  assert.equal(result.patch.display.mergeText, true);
  assert.equal(result.patch.display.toolMaxLen, 400);
  assert.equal(result.patch.quietHours.enabled, true);
  assert.equal(result.patch.quietHours.weekdayWindows, '08:00-11:30');
  assert.equal(result.patch.behaviour.urgent, false);

  assert.equal(readFileSync(paths.config, 'utf8'), before, 'migration must not modify the v1 file');
});

test('migration on a clean machine reports nothing to do instead of failing', (t) => {
  const result = readLegacyConfig({ home: sandbox(t) });
  assert.equal(result.found, false);
  assert.equal(result.patch, null);
});

test('a corrupt notify config degrades to a warning', (t) => {
  const home = sandbox(t);
  const paths = resolveLegacyPaths({ home });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.notify, '{ broken');
  const result = readLegacyConfig({ home });
  assert.equal(result.found, true);
  assert.ok(result.warnings.some((warning) => /notify_config\.json is not valid JSON/.test(warning)));
});

test('legacy bindings keep their topic keys', (t) => {
  const home = sandbox(t);
  const paths = resolveLegacyPaths({ home });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.bindings, JSON.stringify({
    bindings: {
      oc_chat: { path: 'D:/work' },
      'oc_chat2:root:om_topic': { path: 'D:/sub' },
    },
  }));

  const { entries } = readLegacyBindings({ home });
  assert.equal(entries.length, 2);
  const topic = entries.find((entry) => entry.topicId !== null);
  assert.equal(topic.chatId, 'oc_chat2');
  assert.equal(topic.topicId, 'om_topic');
  assert.equal(topic.path, 'D:/sub');
});

test('legacy bindings parse the real v1 shape: per-project nesting, feishu: keys, workspace field', (t) => {
  const home = sandbox(t);
  const paths = resolveLegacyPaths({ home });
  mkdirSync(paths.root, { recursive: true });
  // Verbatim copy of a real v1 file's structure (the one this machine shipped), cut
  // down to three rows. The first parser read the top level and found `project:king`,
  // so it imported 0 of 91 bindings.
  writeFileSync(paths.bindings, JSON.stringify({
    'project:king': {
      'feishu:oc_aaa': { channel_name: '', workspace: 'D:\\work\\cc-work', bound_at: '2026-08-21T09:14:07.3521147+08:00' },
      'feishu:oc_aaa:topic:om_x1': { channel_name: '', workspace: 'D:\\work\\cc-work', bound_at: '2026-08-21T09:14:07.3521147+08:00' },
      'feishu:oc_bbb': { channel_name: '', workspace: 'd:\\work\\writing', bound_at: '2026-08-20T01:02:03.0000000+08:00' },
      'feishu:oc_ccc': { channel_name: '' },
    },
  }));

  const { entries, warnings } = readLegacyBindings({ home });
  assert.equal(entries.length, 3);
  assert.equal(entries.filter((entry) => entry.topicId !== null).length, 1);
  const topic = entries.find((entry) => entry.topicId !== null);
  assert.deepEqual(topic, { chatId: 'oc_aaa', topicId: 'om_x1', path: 'D:\\work\\cc-work', boundAt: Date.parse('2026-08-21T09:14:07.3521147+08:00') });
  assert.equal(entries.find((entry) => entry.chatId === 'oc_bbb').path, 'd:\\work\\writing');
  // The row without a workspace is reported, not invented.
  assert.equal(entries.some((entry) => entry.chatId === 'oc_ccc'), false);
  assert.ok(warnings.some((warning) => warning.includes('oc_ccc')));
});

// --- cleanup ---------------------------------------------------------------

test('cleanup moves v1 files aside and reports every step', (t) => {
  const home = sandbox(t);
  const paths = resolveLegacyPaths({ home });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, 'x');
  writeFileSync(paths.notify, '{}');

  const result = cleanUpLegacy({ home, run: () => ({ status: 1 }) });
  assert.equal(existsSync(paths.config), false, 'the live file is gone');
  assert.equal(existsSync(`${paths.config}.v1-backup-${result.stamp}`), true, 'a backup exists');

  const moveStep = result.steps.find((step) => step.name === 'move-config');
  assert.equal(moveStep.outcome, 'ok');
  const stopStep = result.steps.find((step) => step.name.startsWith('stop-'));
  assert.equal(stopStep.outcome, 'skipped', 'a machine that never installed v1 is not a failure');
});

test('a dry run changes nothing', (t) => {
  const home = sandbox(t);
  const paths = resolveLegacyPaths({ home });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, 'x');

  const result = cleanUpLegacy({ home, dryRun: true, run: () => ({ status: 0 }) });
  assert.equal(existsSync(paths.config), true, 'dry run must not move anything');
  assert.ok(result.steps.some((step) => step.outcome === 'dry-run'));
});

test('cleanup on a clean machine reports absent files instead of failing', (t) => {
  const result = cleanUpLegacy({ home: sandbox(t), run: () => ({ status: 1 }) });
  assert.ok(result.steps.filter((step) => step.outcome === 'absent').length >= 1);
});

test('legacy plugin blocks are stripped without touching other patches', () => {
  const input = [
    '- id: user-owned',
    '  config:',
    '    a: 1',
    '# BEGIN cc-connect desktop bridge (managed by install.mjs)',
    '- insert:',
    '    - id: cc-connect-desktop-bridge',
    '# END cc-connect desktop bridge',
    '# BEGIN cc-connect settings page (managed by install.mjs)',
    '- insert:',
    '    - id: cc-connect-config',
    '# END cc-connect settings page',
  ].join('\n');

  const { text, removed } = stripLegacyPluginBlocks(input);
  assert.deepEqual(removed, ['desktop bridge', 'settings page']);
  assert.match(text, /- id: user-owned/);
  assert.doesNotMatch(text, /cc-connect/);
});
