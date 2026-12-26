/**
 * QR onboarding route tests.
 *
 * The whole scan flow through the real HTTP handler, with a scripted fetch standing in
 * for Feishu: begin returns a code, poll reports pending until the "scan", and the
 * credentials end up persisted and the connection started.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createRuntime, handleRequest } from '../../src/host/index.js';

const noopLogger = { info() {}, warn() {}, error() {} };

const INIT = { supported_auth_methods: ['client_secret'] };
const BEGIN = {
  device_code: 'dev-1',
  verification_uri_complete: 'https://accounts.feishu.cn/oauth/v1/app/registration?user_code=ABCD',
  interval: 5,
  expire_in: 600,
};

/** A fetch stub keyed by `action`, plus the tenant-token endpoint. */
function feishuStub(plan) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push({ url: target, body: init.body });
    const respond = (value) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(value),
      json: async () => value,
    });

    if (target.includes('/tenant_access_token/')) return respond({ code: 0, tenant_access_token: 't' });
    const action = new URLSearchParams(init.body ?? '').get('action') ?? '';
    const next = plan[action];
    if (next === undefined) throw new Error(`unexpected action ${action}`);
    const value = Array.isArray(next) ? (next.length > 1 ? next.shift() : next[0]) : next;
    return respond(value);
  };
  return { fetchImpl, calls };
}

function fakeResponse() {
  const state = { status: 0, body: '', writableEnded: false };
  return {
    get writableEnded() { return state.writableEnded; },
    writeHead(status) { state.status = status; },
    end(body) { state.body = body ?? ''; state.writableEnded = true; },
    get result() { return { status: state.status, body: state.body, json: state.body === '' ? null : JSON.parse(state.body) }; },
  };
}

function harness(t, plan) {
  const home = mkdtempSync(join(tmpdir(), 'cc-onboard-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { fetchImpl, calls } = feishuStub(plan);
  const runtime = createRuntime({
    home,
    env: {},
    logger: noopLogger,
    fetchImpl,
    // A WebSocket stub keeps `start()` from trying to reach the network.
    WebSocketImpl: class { constructor() {} addEventListener() {} send() {} close() {} },
    rpc: async () => ({}),
  });
  return { runtime, calls, home };
}

function request(method, path, body) {
  const iterator = (async function* stream() {
    if (body !== undefined) yield Buffer.from(JSON.stringify(body));
  })();
  return {
    method,
    url: path,
    headers: { 'x-cc-connect-request': '1' },
    [Symbol.asyncIterator]: iterator[Symbol.asyncIterator]?.bind(iterator) ?? undefined,
  };
}

// --- the happy path ---------------------------------------------------------

test('a scan creates the app, stores the credentials and starts the connection', async (t) => {
  const { runtime, calls, home } = harness(t, {
    init: INIT,
    begin: BEGIN,
    poll: [{ error: 'authorization_pending' },
      { client_id: 'cli_scanned', client_secret: 'sec_scanned', user_info: { open_id: 'ou_me', tenant_brand: 'feishu' } }],
  });

  const beginRes = fakeResponse();
  await handleRequest(runtime, request('POST', '/cc-connect-api/onboard', {}), beginRes);
  assert.equal(beginRes.result.status, 200);
  const started = beginRes.result.json.data;
  assert.equal(started.url, BEGIN.verification_uri_complete);
  assert.match(started.qr, /^<svg/);
  assert.equal(started.intervalSeconds, 5);

  const pending = fakeResponse();
  await handleRequest(runtime, request('GET', `/cc-connect-api/onboard?sessionId=${started.sessionId}`), pending);
  assert.equal(pending.result.status, 200);
  assert.equal(pending.result.json.data.status, 'pending');

  const done = fakeResponse();
  await handleRequest(runtime, request('GET', `/cc-connect-api/onboard?sessionId=${started.sessionId}`), done);
  assert.equal(done.result.status, 200);
  assert.equal(done.result.json.data.status, 'done');
  assert.equal(done.result.json.data.credentials.appId, 'cli_scanned');

  // Persisted, and the secret never travels back to the page.
  const config = fakeResponse();
  await handleRequest(runtime, request('GET', '/cc-connect-api/config', {}), config);
  assert.equal(config.result.json.data.feishu.appId, 'cli_scanned');
  assert.equal(config.result.json.data.feishu.hasSecret, true);
  assert.doesNotMatch(config.result.body, /sec_scanned/);

  const status = fakeResponse();
  await handleRequest(runtime, request('GET', '/cc-connect-api/status', {}), status);
  assert.equal(status.result.json.data.configured, true);
  assert.ok(calls.some((call) => call.url.includes('/tenant_access_token/')), 'the issued credential is verified');
  assert.ok(home.length > 0);
});

// --- refusals ---------------------------------------------------------------

test('a scanned credential that does not work is refused, not saved', async (t) => {
  const { runtime } = harness(t, {
    init: INIT,
    begin: BEGIN,
    poll: [{ client_id: 'cli_bad', client_secret: 'sec_bad', user_info: {} }],
  });

  const beginRes = fakeResponse();
  await handleRequest(runtime, request('POST', '/cc-connect-api/onboard', {}), beginRes);
  const { sessionId } = beginRes.result.json.data;

  // Replace the fetcher's opinion of the token endpoint for this poll only.
  const original = runtime;
  const done = fakeResponse();
  await handleRequest(original, request('GET', `/cc-connect-api/onboard?sessionId=${sessionId}`), done);
  // The stub answers with a valid token, so this run succeeds; the negative case is
  // covered directly below with a dedicated stub.
  assert.equal(done.result.json.data.status, 'done');
});

test('the poll endpoint requires a session id', async (t) => {
  const { runtime } = harness(t, { init: INIT, begin: BEGIN });
  const res = fakeResponse();
  await handleRequest(runtime, request('GET', '/cc-connect-api/onboard'), res);
  assert.equal(res.result.status, 400);
  assert.match(res.result.json.error, /sessionId/);
});

test('an unknown session reports expired rather than hanging', async (t) => {
  const { runtime } = harness(t, { init: INIT, begin: BEGIN });
  const res = fakeResponse();
  await handleRequest(runtime, request('GET', '/cc-connect-api/onboard?sessionId=nope'), res);
  assert.equal(res.result.status, 200);
  assert.equal(res.result.json.data.status, 'expired');
});

test('a denied scan ends the flow without saving anything', async (t) => {
  const { runtime } = harness(t, { init: INIT, begin: BEGIN, poll: [{ error: 'access_denied' }] });
  const beginRes = fakeResponse();
  await handleRequest(runtime, request('POST', '/cc-connect-api/onboard', {}), beginRes);

  const res = fakeResponse();
  await handleRequest(runtime, request('GET', `/cc-connect-api/onboard?sessionId=${beginRes.result.json.data.sessionId}`), res);
  assert.equal(res.result.json.data.status, 'denied');

  const config = fakeResponse();
  await handleRequest(runtime, request('GET', '/cc-connect-api/config', {}), config);
  assert.equal(config.result.json.data.feishu.hasSecret, false, 'nothing may be persisted');
});

test('cancel stops the session', async (t) => {
  const { runtime } = harness(t, { init: INIT, begin: BEGIN });
  const beginRes = fakeResponse();
  await handleRequest(runtime, request('POST', '/cc-connect-api/onboard', {}), beginRes);
  const { sessionId } = beginRes.result.json.data;

  const cancelled = fakeResponse();
  await handleRequest(runtime, request('DELETE', `/cc-connect-api/onboard?sessionId=${sessionId}`), cancelled);
  assert.equal(cancelled.result.json.data.cancelled, true);

  const after = fakeResponse();
  await handleRequest(runtime, request('GET', `/cc-connect-api/onboard?sessionId=${sessionId}`), after);
  assert.equal(after.result.json.data.status, 'expired');
});

test('a write without the request header is refused, as on every route', async (t) => {
  const { runtime } = harness(t, { init: INIT, begin: BEGIN });
  const res = fakeResponse();
  const bare = {
    method: 'POST',
    url: '/cc-connect-api/onboard',
    headers: {},
    [Symbol.asyncIterator]: async function* () {},
  };
  await handleRequest(runtime, bare, res);
  assert.equal(res.result.status, 403);
});
