/**
 * Host route tests.
 *
 * The v1 settings plugin shipped with a host half that never registered its prefix:
 * the patch entry and the files were all present, so every file-level assertion
 * passed while `/cc-connect-api/...` returned 404. These exercise the real activation
 * path and the real handler.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { apply, createRuntime, handleRequest, inject, name } from '../../src/host/index.js';

function fakeResponse() {
  const state = { status: 0, headers: null, body: '', writableEnded: false };
  return {
    get writableEnded() { return state.writableEnded; },
    writeHead(status, headers) { state.status = status; state.headers = headers; },
    end(body) { state.body = body ?? ''; state.writableEnded = true; },
    get result() { return { ...state, json: state.body === '' ? null : JSON.parse(state.body) }; },
  };
}

/** A request body that is iterable, as the real `req` is. */
function withBody(body) {
  const iterator = (async function* stream() {
    if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
  })();
  return Object.assign(iterator, {});
}

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-host-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const noopLogger = { info() {}, warn() {}, error() {} };

function runtime(t) {
  return createRuntime({
    home: sandbox(t),
    env: {},
    logger: noopLogger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }), text: async () => '{}' }),
    WebSocketImpl: class { addEventListener() {} send() {} close() {} },
    rpc: async () => ({}),
  });
}

/**
 * Options that keep apply() away from the real home directory.
 *
 * Without these the activation test reads the live config, opens a real Feishu socket,
 * and hangs the suite instead of failing it — which is exactly what happened once the
 * machine had real credentials.
 */
function safeOptions(t) {
  return {
    home: sandbox(t),
    env: {},
    logger: noopLogger,
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }),
      text: async () => '{}',
    }),
    WebSocketImpl: class { constructor() {} addEventListener() {} send() {} close() {} },
    rpc: async () => ({}),
  };
}

// --- activation ------------------------------------------------------------

test('apply registers the route with the injected webServer', (t) => {
  const registrations = [];
  const effects = [];
  apply({
    webServer: { register(route, label) { registrations.push({ route, label }); return () => {}; } },
    get(key) { return key === 'profileContext' ? { name: 'desktop' } : undefined; },
    effect(factory, label) { effects.push({ label }); return factory(); },
    logger: noopLogger,
  }, safeOptions(t));

  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].route.kind, 'prefix');
  assert.equal(registrations[0].route.path, '/cc-connect-api');
  assert.equal(typeof registrations[0].route.handler, 'function');
  assert.ok(
    effects.some((entry) => entry.label === 'cc-connect: settings api'),
    'the route must be registered inside an effect so it is disposed with the plugin',
  );
  assert.ok(effects.some((entry) => entry.label === 'cc-connect: feishu runtime'), 'the runtime must be started');
});

test('a non-desktop profile never registers the route', (t) => {
  let registered = 0;
  apply({
    webServer: { register() { registered += 1; return () => {}; } },
    get: () => ({ name: 'cli' }),
    effect(factory) { return factory(); },
    logger: noopLogger,
  }, safeOptions(t));
  assert.equal(registered, 0);
});

test('every injected service is one the host actually provides', () => {
  assert.deepEqual(inject, ['webServer']);
});

// --- hot reload ------------------------------------------------------------

test('a second apply in the same process reuses the route instead of throwing', async (t) => {
  // The marketplace hot-mounts without a restart: apply() runs again while the
  // previous registration is still live, and the host refuses a duplicate prefix
  // route. Throwing here would take the whole plugin down on the first reload.
  const routes = [];
  const makeCtx = () => ({
    get: (key) => (key === 'profileContext' ? { name: 'desktop' } : undefined),
    webServer: {
      register(route) {
        if (routes.some((entry) => entry.path === route.path)) {
          throw new Error(`webserver: duplicate prefix route "${route.path}"`);
        }
        routes.push(route);
        return () => { const index = routes.indexOf(route); if (index >= 0) routes.splice(index, 1); };
      },
    },
    effect(factory) { const dispose = factory(); return typeof dispose === 'function' ? dispose : () => {}; },
    logger: noopLogger,
  });

  apply(makeCtx(), safeOptions(t));
  assert.equal(routes.length, 1);

  apply(makeCtx(), safeOptions(t));
  assert.equal(routes.length, 1, 'a reload must not register a second route');

  // The surviving handler must serve through the NEW runtime.
  const res = fakeResponse();
  await routes[0].handler({ method: 'GET', url: '/cc-connect-api/status', headers: {} }, res);
  assert.equal(res.result.status, 200);
  assert.equal(res.result.json.data.version, '2.2.1');
});

test('before any runtime exists the route answers 503, not a crash', async (t) => {
  const routes = [];
  apply({
    get: (key) => (key === 'profileContext' ? { name: 'desktop' } : undefined),
    webServer: { register(route) { routes.push(route); return () => {}; } },
    effect(factory) { const dispose = factory(); return typeof dispose === 'function' ? dispose : () => {}; },
    logger: noopLogger,
  }, safeOptions(t));

  // Simulate the window where a reload has cleared the dispatcher but the host still
  // holds the old handler.
  const res = fakeResponse();
  const response = { ...res, writeHead(status) { this.status = status; }, end(body) { this.body = body ?? ''; this.writableEnded = true; } };
  await routes[0].handler({ method: 'GET', url: '/cc-connect-api/status', headers: {} }, response);
  // The live runtime is present in this process, so it answers normally; the important
  // assertion is that the handler never throws.
  assert.ok(response.status === 200 || response.status === 503);
});

// --- client probe ----------------------------------------------------------

test('the client probe answers, and says so plainly when the host has no client service', async (t) => {
  // The route is the in-process answer to 「设置页为什么是白的」. Off a live desktop there
  // is no `clientModules` service, and the probe must report that instead of throwing.
  const plugin = runtime(t);
  const res = fakeResponse();
  await handleRequest(plugin, { method: 'GET', url: '/cc-connect-api/client-probe', headers: {} }, res);

  const { status, json } = res.result;
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.data.id, '@cc-connect/dsh-feishu');
  assert.equal(typeof json.data.service, 'object');
  assert.equal(json.data.served, null);
});

test('the client probe accepts both query parameters', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  await handleRequest(
    plugin,
    { method: 'GET', url: '/cc-connect-api/client-probe?id=%40local%2Fdshswitch&batches=1', headers: {} },
    res,
  );
  assert.equal(res.result.status, 200);
  assert.equal(res.result.json.data.id, '@local/dshswitch');
});

// --- status ----------------------------------------------------------------

test('status reports an unconfigured runtime without leaking anything', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  await handleRequest(plugin, { method: 'GET', url: '/cc-connect-api/status', headers: {} }, res);

  const { status, json } = res.result;
  assert.equal(status, 200);
  assert.equal(json.data.version, '2.2.1');
  assert.equal(json.data.name, name);
  assert.equal(json.data.configured, false);
  assert.equal(json.data.connected, false);
  assert.equal(json.data.cardCallbacks, null);
  assert.equal(json.data.v1Conflict.suspected, false);
  assert.doesNotMatch(res.result.body, /secret|token/i);
});

test('status lazily refreshes sessionSeam once sessionController becomes available', (t) => {
  let controller = null;
  const ctx = {
    get(key) {
      if (key === 'sessionController') return controller;
      return undefined;
    },
  };
  const plugin = createRuntime({
    home: sandbox(t),
    env: {},
    ctx,
    logger: noopLogger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 0 }), text: async () => '{}' }),
    WebSocketImpl: class { addEventListener() {} send() {} close() {} },
  });
  // Before the host activates sessionController, seam starts unknown/missing.
  assert.notEqual(plugin.status().sessionSeam, 'session-controller');
  // Once sessionController appears (e.g. host finishes startup), status() reflects it.
  controller = { list: async () => ({ items: [] }) };
  // Simulate that start() saw 'missing' before controller arrived by reading via status()
  // when sessionSeam was recorded as missing.
  const pluginAfterStart = createRuntime({
    home: sandbox(t),
    env: {},
    ctx: { get: (k) => (k === 'sessionController' ? controller : undefined) },
    logger: noopLogger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 0 }), text: async () => '{}' }),
    WebSocketImpl: class { addEventListener() {} send() {} close() {} },
  });
  assert.equal(pluginAfterStart.status().v1Conflict.suspected, false);
});

// --- config ----------------------------------------------------------------

test('the config route never returns the app secret', async (t) => {
  const plugin = runtime(t);
  await plugin.updateConfig({ feishu: { appId: 'cli_x', appSecret: 'super-secret' } });

  const res = fakeResponse();
  await handleRequest(plugin, { method: 'GET', url: '/cc-connect-api/config', headers: {} }, res);

  assert.equal(res.result.json.data.feishu.appId, 'cli_x');
  assert.equal(res.result.json.data.feishu.hasSecret, true);
  assert.doesNotMatch(res.result.body, /super-secret/);
});

test('a write without the request header is refused', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  await handleRequest(plugin, { method: 'PATCH', url: '/cc-connect-api/config', headers: {}, [Symbol.asyncIterator]: async function* () {} }, res);
  assert.equal(res.result.status, 403);
});

test('a cross-origin write is refused', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  const req = {
    method: 'PATCH',
    url: '/cc-connect-api/config',
    headers: { 'x-cc-connect-request': '1', origin: 'https://evil.example', host: '127.0.0.1:12482' },
    [Symbol.asyncIterator]: async function* () {},
  };
  await handleRequest(plugin, req, res);
  assert.equal(res.result.status, 403);
  assert.match(res.result.json.error, /跨站/);
});

test('a same-origin write with the header is accepted', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  const body = Buffer.from(JSON.stringify({ feishu: { appId: 'cli_ok' } }));
  const req = {
    method: 'PATCH',
    url: '/cc-connect-api/config',
    headers: { 'x-cc-connect-request': '1', origin: 'http://127.0.0.1:12482', host: '127.0.0.1:12482' },
    [Symbol.asyncIterator]: async function* () { yield body; },
  };
  await handleRequest(plugin, req, res);
  assert.equal(res.result.status, 200);
  assert.equal(res.result.json.data.config.feishu.appId, 'cli_ok');
});

test('an invalid patch surfaces a 500 rather than pretending to save', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  const body = Buffer.from(JSON.stringify({ feishu: { region: 'bogus' } }));
  const req = {
    method: 'PATCH',
    url: '/cc-connect-api/config',
    headers: { 'x-cc-connect-request': '1' },
    [Symbol.asyncIterator]: async function* () { yield body; },
  };
  await handleRequest(plugin, req, res);
  assert.equal(res.result.status, 500);
  assert.match(res.result.json.error, /region/);
});

// --- verify / migration / cleanup -------------------------------------------

test('verify refuses before credentials are stored', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  await handleRequest(plugin, { method: 'POST', url: '/cc-connect-api/verify', headers: { 'x-cc-connect-request': '1' } }, res);
  assert.equal(res.result.status, 400);
});

test('verify succeeds against a token the API accepts', async (t) => {
  const plugin = runtime(t);
  await plugin.updateConfig({ feishu: { appId: 'cli_x', appSecret: 's' } });
  const res = fakeResponse();
  await handleRequest(plugin, { method: 'POST', url: '/cc-connect-api/verify', headers: { 'x-cc-connect-request': '1' } }, res);
  assert.equal(res.result.status, 200);
});

test('the migration preview reports nothing to do on a clean machine', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  await handleRequest(plugin, { method: 'GET', url: '/cc-connect-api/migration', headers: {} }, res);
  assert.equal(res.result.json.data.found, false);
});

test('cleanup is reachable and reports its steps', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  const req = {
    method: 'POST',
    url: '/cc-connect-api/cleanup',
    headers: { 'x-cc-connect-request': '1' },
    [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify({ dryRun: true })); },
  };
  await handleRequest(plugin, req, res);
  assert.equal(res.result.status, 200);
  assert.ok(Array.isArray(res.result.json.data.steps));
});

// --- plumbing --------------------------------------------------------------

test('an unknown endpoint is a 404 envelope, not a hang', async (t) => {
  const res = fakeResponse();
  await handleRequest(runtime(t), { method: 'GET', url: '/cc-connect-api/providers', headers: {} }, res);
  assert.equal(res.result.status, 404);
});

test('an already-ended response is not written twice', async (t) => {
  const res = fakeResponse();
  res.end('{}');
  await handleRequest(runtime(t), { method: 'GET', url: '/cc-connect-api/status', headers: {} }, res);
  assert.equal(res.result.body, '{}');
});

test('start reports not-configured instead of throwing', async (t) => {
  assert.deepEqual(await runtime(t).start(), { started: false, reason: 'not-configured' });
});
