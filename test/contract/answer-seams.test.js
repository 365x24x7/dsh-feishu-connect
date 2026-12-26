/**
 * Answer-seam registration.
 *
 * The defect this file pins: the plugin used to call `ctx.on('approval/request', …)`
 * directly inside `apply()`, but the host's approval service is not active at that
 * moment — every boot logged 「answer-seams registered=false reason=ctx.on missing」 and
 * not one approval card ever reached Feishu. DSH's own plugins wait for services with
 * `ctx.inject([...], callback)`; the registration must happen inside that callback, with
 * `{ prepend: true }` so the desktop's terminal answerer cannot win the race by default.
 *
 * These cases drive `apply()` against a fake context whose `inject` hands over a
 * sub-context, then fire the waterfall by hand and assert the bridge answered.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { apply, createRemoteEventCloser } from '../../src/host/index.js';

const noopLogger = { info() {}, warn() {}, error() {} };

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-seams-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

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

/**
 * A plugin context whose services become available only through `inject`.
 *
 * `ctx.on` is deliberately absent: that is the state the live host was in at `apply()`
 * time and the reason registration used to fail. The sub-context handed to the inject
 * callback is the one that must carry `on`.
 */
function lateServices({ on = true } = {}) {
  const listeners = [];
  const injected = [];
  const sub = {
    ...(on
      ? {
        on(event, handler, options) {
          listeners.push({ event, handler, options: options ?? {} });
          return () => {};
        },
      }
      : {}),
    get: () => undefined,
    inject: () => () => {},
    effect: (factory) => factory(),
    logger: noopLogger,
  };
  const ctx = {
    webServer: { register() { return () => {}; } },
    get(key) { return key === 'profileContext' ? { name: 'desktop' } : undefined; },
    effect(factory) { return factory(); },
    inject(list, callback) {
      injected.push({ list, callback });
      callback(sub);
      return () => {};
    },
    logger: noopLogger,
  };
  return { ctx, listeners, injected, sub };
}

test('the seams are registered through inject, one service per seam', (t) => {
  const { ctx, listeners, injected } = lateServices();
  apply(ctx, safeOptions(t));

  assert.equal(injected.length, 2, 'one inject per service, so a missing one cannot cost the other');
  assert.deepEqual(injected.map((entry) => entry.list), [['approval'], ['userQuestions']]);
  const events = listeners.map((entry) => entry.event).sort();
  assert.deepEqual(events, ['approval/request', 'user-questions/request']);
});

test('both listeners are prepended, so the desktop answerer cannot pre-empt them', (t) => {
  const { ctx, listeners } = lateServices();
  apply(ctx, safeOptions(t));
  for (const entry of listeners) {
    assert.equal(entry.options.prepend, true, `${entry.event} must be a competitive (prepended) answerer`);
  }
});

test('without any way to listen the plugin still activates and records the failure', (t) => {
  // A host whose sub-context carries neither `on` nor `events.on` must not crash the
  // plugin: the rest of it (settings page, Feishu runtime) is still useful.
  const { ctx } = lateServices({ on: false });
  const traces = [];
  assert.doesNotThrow(() => apply(ctx, { ...safeOptions(t), trace: (phase, fields) => traces.push({ phase, fields }) }));
  assert.ok(
    traces.some((entry) => entry.phase === 'answer-seams-failed'),
    'the failed registration is recorded instead of being silent',
  );
});

test('a host without ctx.inject records why instead of throwing', (t) => {
  const traces = [];
  const ctx = {
    webServer: { register() { return () => {}; } },
    get(key) { return key === 'profileContext' ? { name: 'desktop' } : undefined; },
    effect(factory) { return factory(); },
    logger: noopLogger,
  };
  assert.doesNotThrow(() => apply(ctx, { ...safeOptions(t), trace: (phase, fields) => traces.push({ phase, fields }) }));
  assert.ok(traces.some((entry) => entry.phase === 'answer-seams-error'));
});

test('without ctx.inject, a late-starting host still gets its listeners', async (t) => {
  // The old code checked once, at the exact moment the services did not exist. The
  // fallback keeps waiting (bounded) and attaches as soon as they appear — so a host
  // that cannot `inject` still gets Feishu approvals.
  const traces = [];
  const events = [];
  const ctx = {
    webServer: { register() { return () => {}; } },
    get(key) {
      if (key === 'profileContext') return { name: 'desktop' };
      if (key === 'approval' || key === 'userQuestions') return ctx.servicesLive ? {} : undefined;
      return undefined;
    },
    effect(factory) { return factory(); },
    servicesLive: false,
    logger: noopLogger,
  };
  apply(ctx, { ...safeOptions(t), trace: (phase, fields) => traces.push({ phase, fields }) });

  // The services come up later, exactly like the live host.
  ctx.servicesLive = true;
  ctx.on = (event, handler, options) => { events.push({ event, prepend: options?.prepend === true }); return () => {}; };

  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(events.map((entry) => entry.event).sort(), ['approval/request', 'user-questions/request']);
  assert.ok(events.every((entry) => entry.prepend === true));
  assert.ok(traces.some((entry) => entry.fields?.via === 'retry'), 'the retry path is recorded');
});

// --- the desktop-copy closer (2026-12-01: 飞书回答后桌面弹窗不关) ---------------
//
// The gateway cancels a forwarded delivery only for REMOTE answers; the in-process
// bridge settles it explicitly. These cases pin the closer's contract against a
// fake gateway that mirrors `dsh-api-gateway`'s pending table shape.

function fakeGateway() {
  const pendingRemoteEvents = new Map();
  return {
    pendingRemoteEvents,
    settleRemoteEvent(pending, outcome) {
      pendingRemoteEvents.delete(pending.id);
      pending.settled = outcome;
      pending.cancelled = true;
    },
    add(request, event) {
      const pending = { id: `e-${pendingRemoteEvents.size + 1}`, source: { request }, frame: { event } };
      pendingRemoteEvents.set(pending.id, pending);
      return pending;
    },
  };
}

test('the closer settles the matching pending remote event by request identity', () => {
  const gateway = fakeGateway();
  const request = { toolName: 'Bash' };
  const mine = gateway.add(request, 'approval/request');
  gateway.add({ toolName: 'other' }, 'approval/request');

  const closer = createRemoteEventCloser({ get: (key) => (key === 'typertGateway' ? gateway : undefined) });
  const result = closer.settle(request, 'allowed-once');

  assert.deepEqual(result, { ok: true, matched: 'approval/request' });
  assert.equal(mine.settled.value, 'allowed-once', 'the gateway saw the result');
  assert.equal(mine.cancelled, true, 'finishRemoteEvent ran: the desktop dialog is told to close');
  assert.equal(gateway.pendingRemoteEvents.size, 1, 'only the matching entry is gone');
});

test('the closer is inert without a gateway, a table, or a match', () => {
  // No gateway at all.
  assert.deepEqual(createRemoteEventCloser({ get: () => undefined }).settle({}, 'x'), { ok: false, reason: 'gateway-unavailable' });
  // A gateway whose internals differ (field renamed by a DSH upgrade): honest failure,
  // never a throw, and the answer itself is unaffected.
  assert.deepEqual(
    createRemoteEventCloser({ get: () => ({ settleRemoteEvent: () => {} }) }).settle({}, 'x'),
    { ok: false, reason: 'gateway-unavailable' },
  );
  // A healthy gateway with nothing pending.
  assert.deepEqual(createRemoteEventCloser({ get: () => fakeGateway() }).settle({}, 'x'), { ok: false, reason: 'gateway-unavailable' });
  // A pending table whose entries belong to other requests.
  const gateway = fakeGateway();
  gateway.add({ other: true }, 'approval/request');
  assert.deepEqual(createRemoteEventCloser({ get: () => gateway }).settle({ mine: true }, 'x'), { ok: false, reason: 'no-matching-pending' });
});

test('the closer survives a gateway that throws while settling', () => {
  const gateway = fakeGateway();
  gateway.settleRemoteEvent = () => { throw new Error('boom'); };
  const request = {};
  gateway.add(request, 'user-questions/request');
  const result = createRemoteEventCloser({ get: () => gateway }).settle(request, { answers: [] });
  assert.equal(result.ok, false);
  assert.match(result.reason, /boom/);
});
