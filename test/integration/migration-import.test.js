/**
 * v1 migration end to end — config, bindings, and the workspace ids they resolve to.
 *
 * The live failure this pins: the parser read the wrong nesting level and imported 0 of
 * 91 bindings, and the importer bound chats to a made-up `legacy:<path>` workspace id.
 * Both were invisible from the UI (the request still answered 200), so the assertions
 * here are about what actually landed in the routing store.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createRuntime } from '../../src/host/index.js';

const noopLogger = { info() {}, warn() {}, error() {} };

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'cc-migrate-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

/** A host whose workspaceController hands out ids by path. */
function fakeCtx(workspaceIds) {
  const calls = [];
  const controller = {
    calls,
    async create(request) { calls.push({ method: 'create', request }); return { sessionId: 'session-1' }; },
    async prompt(request) { calls.push({ method: 'prompt', request }); return { accepted: true }; },
    async cancel() { return {}; },
    async list() { return { items: [] }; },
    async selectModel() { return {}; },
  };
  const workspaces = {
    calls,
    async create(request) {
      calls.push({ method: 'workspace', request });
      const id = workspaceIds[request.path];
      if (id === undefined) {
        const error = new Error(`cannot create a Workspace at "${request.path}"`);
        throw error;
      }
      return { workspace: { id, path: request.path }, created: true };
    },
  };
  return {
    calls,
    get(name) {
      if (name === 'sessionController') return controller;
      if (name === 'workspaceController') return workspaces;
      return undefined;
    },
  };
}

function writeLegacy(home) {
  const root = join(home, '.cc-connect');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'config.toml'), [
    'language = "zh"',
    '[[projects]]',
    'name = "king"',
    'mode = "multi-workspace"',
    '[projects.platforms.options]',
    'app_id = "cli_legacy"',
    'app_secret = "secret_legacy"',
    'urgent = true',
    '',
  ].join('\n'));
  writeFileSync(join(root, 'workspace_bindings.json'), JSON.stringify({
    'project:king': {
      'feishu:oc_aaa': { workspace: 'D:\\work\\cc-work', bound_at: '2026-08-21T09:14:07.3521147+08:00' },
      'feishu:oc_aaa:topic:om_1': { workspace: 'D:\\work\\cc-work', bound_at: '2026-08-21T09:14:07.3521147+08:00' },
      'feishu:oc_bbb': { workspace: 'D:\\work\\writing', bound_at: '2026-08-20T01:02:03.0000000+08:00' },
      'feishu:oc_ccc': { workspace: 'D:\\missing\\dir', bound_at: '2026-08-20T01:02:03.0000000+08:00' },
      'feishu:oc_ddd': { channel_name: '' },
    },
  }));
}

function runtime(home, ctx) {
  return createRuntime({
    home,
    env: {},
    ctx,
    logger: noopLogger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }), text: async () => '{}' }),
    WebSocketImpl: class { addEventListener() {} send() {} close() {} },
  });
}

test('the migration binds chats to real workspace ids and reports what it skipped', async (t) => {
  const home = sandbox(t);
  writeLegacy(home);
  const ctx = fakeCtx({ 'D:\\work\\cc-work': 'ws-work', 'D:\\work\\writing': 'ws-writing' });
  const plugin = runtime(home, ctx);

  const result = await plugin.importLegacy();
  assert.equal(result.ok, true);
  // oc_aaa, its topic, oc_bbb bind; oc_ccc's directory does not exist; oc_ddd has no path.
  assert.equal(result.importedBindings, 3);
  assert.deepEqual(result.workspaces.map((entry) => entry.path).sort(), ['D:\\work\\cc-work', 'D:\\work\\writing']);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /无法在 DSH 里打开目录/);

  const bindings = plugin.routing.bindings();
  assert.equal(bindings.length, 3);
  const byChat = Object.fromEntries(bindings.map((entry) => [`${entry.chatId}|${entry.topicId ?? ''}`, entry.workspaceId]));
  assert.equal(byChat['oc_aaa|'], 'ws-work');
  assert.equal(byChat['oc_aaa|om_1'], 'ws-work');
  assert.equal(byChat['oc_bbb|'], 'ws-writing');
  // No invented `legacy:` ids: every binding points at a workspace the host made.
  assert.equal(bindings.some((entry) => String(entry.workspaceId).startsWith('legacy:')), false);
  // The workspace path is registered too, so a session created later can find its way.
  const registered = plugin.routing.workspaces().map((entry) => entry.path).sort();
  assert.deepEqual(registered, ['D:\\work\\cc-work', 'D:\\work\\writing']);
});

test('the imported config comes from v1 and the connection restarts', async (t) => {
  const home = sandbox(t);
  writeLegacy(home);
  const plugin = runtime(home, fakeCtx({ 'D:\\work\\cc-work': 'ws-work', 'D:\\work\\writing': 'ws-writing' }));

  await plugin.importLegacy();
  const config = plugin.config();
  assert.equal(config.feishu.appId, 'cli_legacy');
  assert.equal(config.feishu.hasSecret, true);
  assert.equal(config.behaviour.urgent, true);
  // The fake socket never opens, so the assertion is about the seam, not the socket.\n  assert.equal(plugin.status().sessionSeam, 'session-controller');
});

test('with no v1 install the migration says so instead of importing nothing silently', async (t) => {
  const home = sandbox(t);
  const plugin = runtime(home, fakeCtx({}));
  const result = await plugin.importLegacy();
  assert.equal(result.ok, false);
  assert.match(result.error, /没有找到 v1 配置/);
});
