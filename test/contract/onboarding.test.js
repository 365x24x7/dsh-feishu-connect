/**
 * QR onboarding tests.
 *
 * A scripted fetch drives the whole device-code flow, including the two branches that
 * are hard to reproduce by hand: a Lark tenant switching domains mid-flow, and a server
 * asking for a slower poll interval.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  ACCOUNTS_FEISHU,
  ACCOUNTS_LARK,
  createOnboarding,
  validateCredentials,
} from '../../src/host/feishu/registration.js';

/** A fetch stub that answers per `action`, recording every request. */
function scripted(plan) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const form = new URLSearchParams(init.body ?? '');
    const action = form.get('action') ?? '';
    calls.push({ url: String(url), action, form });
    const next = plan[action];
    if (next === undefined) throw new Error(`unexpected action ${action} for ${url}`);
    const value = Array.isArray(next) ? (next.length > 1 ? next.shift() : next[0]) : next;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(value),
      json: async () => value,
    };
  };
  return { fetchImpl, calls };
}

const INIT_OK = { supported_auth_methods: ['client_secret'] };
const BEGIN_OK = {
  device_code: 'dev-123',
  verification_uri_complete: 'https://accounts.feishu.cn/oauth/v1/app/registration?user_code=ABCD-1234',
  interval: 5,
  expire_in: 600,
};

function onboarding(plan, options = {}) {
  const { fetchImpl, calls } = scripted(plan);
  const progress = { clock: 1_000_000 };
  const flow = createOnboarding({
    fetchImpl,
    now: () => progress.clock,
    renderQr: (text) => `QR(${text})`,
    ...options,
  });
  return { flow, calls, progress };
}

// --- begin ------------------------------------------------------------------

test('begin posts init then begin with the documented parameters', async () => {
  const { flow, calls } = onboarding({ init: INIT_OK, begin: BEGIN_OK });
  const started = await flow.begin();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].action, 'init');
  assert.equal(calls[1].action, 'begin');
  assert.equal(calls[1].form.get('archetype'), 'PersonalAgent');
  assert.equal(calls[1].form.get('auth_method'), 'client_secret');
  assert.equal(calls[1].form.get('request_user_info'), 'open_id');
  assert.equal(started.sessionId.length, 36);
  assert.equal(started.intervalSeconds, 5);
});

test('begin returns a scannable url and a rendered code', async () => {
  const { flow } = onboarding({ init: INIT_OK, begin: BEGIN_OK });
  const started = await flow.begin();
  assert.equal(started.url, BEGIN_OK.verification_uri_complete);
  assert.equal(started.qr, `QR(${BEGIN_OK.verification_uri_complete})`);
});

test('begin refuses an environment without client_secret support', async () => {
  const { flow } = onboarding({ init: { supported_auth_methods: ['device_code'] } });
  await assert.rejects(() => flow.begin(), /不支持 client_secret/);
});

test('begin surfaces a server-side error instead of inventing a session', async () => {
  const { flow } = onboarding({ init: { error: 'invalid_request', error_description: 'bad archetype' } });
  await assert.rejects(() => flow.begin(), /invalid_request: bad archetype/);
  assert.equal(flow.size(), 0);
});

test('an incomplete begin response is refused', async () => {
  const { flow } = onboarding({ init: INIT_OK, begin: { device_code: 'x' } });
  await assert.rejects(() => flow.begin(), /不完整/);
});

test('the lark platform starts against the international domain', async () => {
  const { flow, calls } = onboarding({ init: INIT_OK, begin: BEGIN_OK });
  await flow.begin({ platform: 'lark' });
  assert.ok(calls[0].url.startsWith(ACCOUNTS_LARK), calls[0].url);
});

// --- poll -------------------------------------------------------------------

test('polling reports pending until the user scans', async () => {
  const { flow } = onboarding({
    init: INIT_OK,
    begin: BEGIN_OK,
    poll: [{ error: 'authorization_pending' }, { error: 'authorization_pending' }],
  });
  const started = await flow.begin();

  assert.equal((await flow.poll(started.sessionId)).status, 'pending');
  assert.equal((await flow.poll(started.sessionId)).status, 'pending');
});

test('a scan returns the app credentials', async () => {
  const { flow } = onboarding({
    init: INIT_OK,
    begin: BEGIN_OK,
    poll: [{ client_id: 'cli_new', client_secret: 'sec_new', user_info: { open_id: 'ou_owner', tenant_brand: 'feishu' } }],
  });
  const started = await flow.begin();
  const result = await flow.poll(started.sessionId);

  assert.equal(result.status, 'done');
  assert.deepEqual(result.credentials, {
    appId: 'cli_new',
    appSecret: 'sec_new',
    ownerOpenId: 'ou_owner',
    platform: 'feishu',
  });
});

test('a session cannot be polled twice after success', async () => {
  const { flow } = onboarding({
    init: INIT_OK,
    begin: BEGIN_OK,
    poll: [{ client_id: 'c', client_secret: 's', user_info: {} }],
  });
  const started = await flow.begin();
  await flow.poll(started.sessionId);
  const again = await flow.poll(started.sessionId);
  assert.equal(again.status, 'expired', 'the completed session must be gone');
});

test('a lark tenant switches domain and keeps polling', async () => {
  // This is the branch v1 got right and is easy to miss: the first poll only reveals
  // the brand, and every later call must go to the international host.
  const { flow, calls } = onboarding({
    init: INIT_OK,
    begin: BEGIN_OK,
    poll: [
      { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } },
      { client_id: 'cli_lark', client_secret: 'sec_lark', user_info: { open_id: 'ou_l', tenant_brand: 'lark' } },
    ],
  });
  const started = await flow.begin();
  const first = await flow.poll(started.sessionId);

  assert.equal(first.status, 'pending');
  assert.equal(first.platform, 'lark');

  const second = await flow.poll(started.sessionId);
  assert.equal(second.status, 'done');
  assert.equal(second.credentials.platform, 'lark');
  // calls: 0 init, 1 begin, 2 first poll (feishu), 3 second poll — which must move.
  assert.ok(calls[3].url.startsWith(ACCOUNTS_LARK), `the second poll must go to larksuite.com, got ${calls[3].url}`);
});

test('slow_down widens the interval instead of failing', async () => {
  const { flow } = onboarding({
    init: INIT_OK,
    begin: { ...BEGIN_OK, interval: 5 },
    poll: [{ error: 'slow_down' }, { error: 'slow_down' }],
  });
  const started = await flow.begin();

  const first = await flow.poll(started.sessionId);
  assert.equal(first.status, 'slow_down');
  assert.equal(first.intervalSeconds, 10);

  const second = await flow.poll(started.sessionId);
  assert.equal(second.intervalSeconds, 15);
});

test('the poll interval is clamped to a sane range', async () => {
  const { flow } = onboarding({ init: INIT_OK, begin: { ...BEGIN_OK, interval: 1 } });
  assert.equal((await flow.begin()).intervalSeconds, 5, 'below the minimum is raised');

  const { flow: slow } = onboarding({ init: INIT_OK, begin: { ...BEGIN_OK, interval: 9999 } });
  assert.equal((await slow.begin()).intervalSeconds, 60, 'above the maximum is lowered');
});

test('a denial ends the flow', async () => {
  const { flow } = onboarding({ init: INIT_OK, begin: BEGIN_OK, poll: [{ error: 'access_denied' }] });
  const started = await flow.begin();
  const result = await flow.poll(started.sessionId);
  assert.equal(result.status, 'denied');
  assert.match(result.error, /取消/);
});

test('an expired token ends the flow', async () => {
  const { flow } = onboarding({ init: INIT_OK, begin: BEGIN_OK, poll: [{ error: 'expired_token' }] });
  const started = await flow.begin();
  assert.equal((await flow.poll(started.sessionId)).status, 'expired');
});

test('our own deadline wins over a generous server expiry', async () => {
  const { flow, progress } = onboarding(
    { init: INIT_OK, begin: { ...BEGIN_OK, expire_in: 99999 } },
    { timeoutSeconds: 600 },
  );
  const started = await flow.begin();
  assert.equal(started.expiresAt, progress.clock + 600_000);

  progress.clock += 601_000;
  const result = await flow.poll(started.sessionId);
  assert.equal(result.status, 'expired');
});

test('an unknown device code degrades to expired, never throws', async () => {
  const { flow } = onboarding({ init: INIT_OK, begin: BEGIN_OK });
  assert.equal((await flow.poll('nope')).status, 'expired');
});

test('an unrecognised server error is reported once and the session dropped', async () => {
  const { flow } = onboarding({
    init: INIT_OK,
    begin: BEGIN_OK,
    poll: [{ error: 'invalid_grant', error_description: 'device code mismatch' }],
  });
  const started = await flow.begin();
  const result = await flow.poll(started.sessionId);
  assert.equal(result.status, 'error');
  assert.match(result.error, /device code mismatch/);
  assert.equal(flow.size(), 0);
});

test('cancel removes the session', async () => {
  const { flow } = onboarding({ init: INIT_OK, begin: BEGIN_OK });
  const started = await flow.begin();
  assert.equal(flow.size(), 1);
  assert.equal(flow.cancel(started.sessionId), true);
  assert.equal(flow.size(), 0);
  assert.equal((await flow.poll(started.sessionId)).status, 'expired');
});

// --- credential validation --------------------------------------------------

test('validateCredentials accepts a token response', async () => {
  const { fetchImpl, calls } = scripted({});
  const custom = async (url, init) => {
    calls.push({ url: String(url), body: init.body });
    return { json: async () => ({ code: 0, tenant_access_token: 't' }), text: async () => '{}' };
  };
  const result = await validateCredentials({ appId: 'cli_x', appSecret: 's', domain: ACCOUNTS_FEISHU, fetchImpl: custom });
  assert.equal(result.ok, true);
  assert.ok(calls[0].url.endsWith('/open-apis/auth/v3/tenant_access_token/internal'));
  assert.equal(JSON.parse(calls[0].body).app_id, 'cli_x');
});

test('validateCredentials reports the server code on refusal', async () => {
  const custom = async () => ({ json: async () => ({ code: 10003, msg: 'invalid app_secret' }), text: async () => '{}' });
  const result = await validateCredentials({ appId: 'cli_x', appSecret: 'bad', domain: ACCOUNTS_FEISHU, fetchImpl: custom });
  assert.equal(result.ok, false);
  assert.match(result.error, /10003/);
  assert.match(result.error, /invalid app_secret/);
});
