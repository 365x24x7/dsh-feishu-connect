/**
 * Setup self-test routes.
 *
 * The probe logic has its own contract tests; these pin the wiring: the paths the page
 * calls, the write guard on them, and the honest answer a probe gives before any
 * credential exists (a settings page that offers a test before connecting must not
 * return a 500, and must not pretend the test passed).
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createRuntime, handleRequest } from '../../src/host/index.js';

const noopLogger = { info() {}, warn() {}, error() {} };

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-selftest-route-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fakeResponse() {
  const state = { status: 0, body: '', writableEnded: false };
  return {
    get writableEnded() { return state.writableEnded; },
    writeHead(status) { state.status = status; },
    end(body) { state.body = body ?? ''; state.writableEnded = true; },
    get result() { return { status: state.status, json: state.body === '' ? null : JSON.parse(state.body) }; },
  };
}

const WRITE_HEADERS = {
  'x-cc-connect-request': '1',
  origin: 'http://127.0.0.1:1234',
  host: '127.0.0.1:1234',
  'content-type': 'application/json',
};

function request(method, path, body, headers = WRITE_HEADERS) {
  const req = {
    method,
    url: `/cc-connect-api${path}`,
    headers,
    [Symbol.asyncIterator]: async function* stream() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
    },
  };
  return req;
}

function runtime(t, fetchImpl) {
  return createRuntime({
    home: sandbox(t),
    env: {},
    logger: noopLogger,
    fetchImpl: fetchImpl ?? (async () => ({ ok: true, status: 200, json: async () => ({ code: 0 }), text: async () => '{}' })),
    WebSocketImpl: class { addEventListener() {} send() {} close() {} },
    rpc: async () => ({}),
  });
}

test('the probes say "not connected" instead of failing before setup', async (t) => {
  const plugin = runtime(t);

  for (const [path, expected] of [['/self-test/message', 200], ['/self-test/group', 200]]) {
    const res = fakeResponse();
    await handleRequest(plugin, request('POST', path, {}), res);
    assert.equal(res.result.status, expected, path);
    assert.equal(res.result.json.ok, false, path);
    assert.match(res.result.json.data.error, /尚未连接/, path);
  }

  const sweepRes = fakeResponse();
  await handleRequest(plugin, request('POST', '/self-test/sweep', {}), sweepRes);
  assert.equal(sweepRes.result.status, 409);
});

test('the probes refuse a write without the request header', async (t) => {
  const plugin = runtime(t);
  for (const path of ['/self-test/message', '/self-test/group', '/self-test/sweep']) {
    const res = fakeResponse();
    await handleRequest(plugin, request('POST', path, {}, { 'content-type': 'application/json' }), res);
    assert.equal(res.result.status, 403, path);
  }
});

test('the message probe runs against the live client once configured', async (t) => {
  // Answers the paths the probe touches and nothing else, so an accidentally different
  // call fails loudly rather than being absorbed.
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).includes('/auth/v3/tenant_access_token/internal')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }), text: async () => '{}' };
    }
    if (String(url).includes('/open-apis/im/v1/messages')) {
      // The client parses the body from text(), not json(): a stub that only fills
      // json() looks like an empty successful response and hides failures.
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_probe' } }), text: async () => JSON.stringify({ code: 0, data: { message_id: 'om_probe' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }), text: async () => '{}' };
  };

  const plugin = runtime(t, fetchImpl);
  await plugin.updateConfig({ feishu: { appId: 'cli_a', appSecret: 's', ownerOpenId: 'ou_me' } });

  const res = fakeResponse();
  await handleRequest(plugin, request('POST', '/self-test/message', {}), res);

  assert.equal(res.result.status, 200);
  assert.equal(res.result.json.ok, true);
  // The owner open id captured at onboarding is the recipient — a DM, not a group.
  assert.match(seen.join('\n'), /receive_id_type=open_id/);
  assert.doesNotMatch(seen.join('\n'), /\/open-apis\/im\/v1\/chats/, 'the probe never lists groups');
});

test('the chat picker endpoint has been removed', async (t) => {
  const plugin = runtime(t);
  const res = fakeResponse();
  await handleRequest(plugin, request('GET', '/self-test/recipients'), res);
  assert.equal(res.result.status, 404);
});

test('the group probe returns a run id at once and reports the create failure through it', async (t) => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/auth/v3/tenant_access_token/internal')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }), text: async () => '{}' };
    }
    if (String(url).includes('/open-apis/im/v1/chats') && !String(url).includes('/chats/')) {
      const failure = { code: 99991672, msg: 'no im:chat permission' };
      return { ok: true, status: 200, json: async () => failure, text: async () => JSON.stringify(failure) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }), text: async () => '{}' };
  };

  const plugin = runtime(t, fetchImpl);
  await plugin.updateConfig({ feishu: { appId: 'cli_a', appSecret: 's', ownerOpenId: 'ou_me' } });

  // The request must not block for the whole probe: it answers with a run id and the
  // page polls. Blocking for 45 seconds was the 「卡住没反应」 the user reported.
  const started = fakeResponse();
  await handleRequest(plugin, request('POST', '/self-test/group', { waitSeconds: 2, intervalSeconds: 1 }), started);
  assert.equal(started.result.status, 200);
  assert.equal(started.result.json.ok, true);
  const runId = started.result.json.data.runId;
  assert.match(runId, /^[0-9a-f]+$/);

  let run = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const polled = fakeResponse();
    await handleRequest(plugin, request('GET', `/self-test/group?runId=${runId}`), polled);
    assert.equal(polled.result.status, 200);
    run = polled.result.json.data;
    if (run.done === true) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(run.done, true);
  assert.equal(run.ok, false);
  assert.equal(run.stages.find((stage) => stage.name === 'create').state, 'fail');
  assert.match(run.error, /im:chat/);
});

test('an unknown run id is a 404 instead of an empty success', async (t) => {
  const plugin = runtime(t, async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }), text: async () => '{}' }));
  const res = fakeResponse();
  await handleRequest(plugin, request('GET', '/self-test/group?runId=deadbeef'), res);
  assert.equal(res.result.status, 404);
  assert.equal(res.result.json.ok, false);
});
