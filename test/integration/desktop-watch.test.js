/**
 * The desktop-session watch: the host subscription that turns a DSH-window turn's
 * completion into a Feishu notice.
 *
 * It lives inside `start()`, so the first live activation reported
 * 「desktop-session-watch registered=false error=ctx is not defined」 — the name `ctx`
 * only exists inside `apply()`. Nothing downstream could have caught that: the feature
 * simply never ran, silently, and the user's symptom was 「桌面对话结束没有消息提醒」.
 *
 * These cases drive the real `start()` against a sandbox profile, with a fake socket and
 * a fake fetch, and assert what the trace says about the subscription.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createRuntime } from '../../src/host/index.js';
import { saveConfig, DEFAULTS } from '../../src/host/config.js';

const ENDPOINT_OK = {
  code: 0,
  msg: 'ok',
  data: { URL: 'wss://example.invalid/ws', ClientConfig: { PingInterval: 120, ReconnectCount: -1 } },
};

class FakeSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.listeners = new Map();
    FakeSocket.instances.push(this);
  }

  addEventListener(name, handler) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(handler);
  }

  send(data) { this.sent.push(data); }
  close() {}
  fire(name, event = {}) { for (const handler of this.listeners.get(name) ?? []) handler(event); }
  open() { this.fire('open'); }
}

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'cc-watch-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  saveConfig(
    { ...DEFAULTS, feishu: { ...DEFAULTS.feishu, appId: 'cli_test', appSecret: 'secret' } },
    { home, environment: {} },
  );
  return home;
}

/**
 * A context that records subscriptions instead of delivering them.
 * @param {object} [options]
 * @param {boolean} [options.rejectOptions] throw when a third options argument is passed
 */
function fakeCtx({ rejectOptions = false } = {}) {
  const listeners = [];
  const ctx = {
    listeners,
    get: () => undefined,
    on(name, handler, options) {
      if (rejectOptions && options !== undefined) throw new Error('this cordis takes no options');
      listeners.push({ name, handler, options });
      return () => {
        const index = listeners.findIndex((entry) => entry.handler === handler);
        if (index !== -1) listeners.splice(index, 1);
      };
    },
    effect(fn) { return fn(); },
    logger: { info() {}, warn() {}, error() {} },
  };
  return ctx;
}

function traceSink() {
  const phases = [];
  const trace = (phase, fields) => phases.push({ phase, fields: fields ?? {} });
  trace.phases = phases;
  trace.find = (phase) => phases.filter((entry) => entry.phase === phase);
  return trace;
}

async function startWith(t, { ctx, trace }) {
  FakeSocket.instances = [];
  const home = sandbox(t);
  const runtime = createRuntime({
    home,
    environment: {},
    ctx,
    trace,
    logger: { info() {}, warn() {}, error() {} },
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return ENDPOINT_OK; } }),
    WebSocketImpl: FakeSocket,
  });
  const result = await runtime.start();
  t.after(() => { void runtime.stop(); });
  return { runtime, result };
}

test('a desktop turn publishes its completion through the plugin context', async (t) => {
  const ctx = fakeCtx();
  const trace = traceSink();
  const { result } = await startWith(t, { ctx, trace });
  assert.equal(result.started, true, 'the connection has to start for the watch to exist');

  const watch = trace.find('desktop-session-watch').at(-1);
  assert.ok(watch !== undefined, 'the trace must say whether the watch registered');
  assert.equal(watch.fields.registered, true);
  assert.equal(watch.fields.mode, 'global', 'the host\'s own services pass { global: true }');

  const subscribed = ctx.listeners.find((entry) => entry.name === 'session/event');
  assert.ok(subscribed !== undefined, 'session/event is subscribed on the plugin context');
  assert.deepEqual(subscribed.options, { global: true });
});

test('a cordis that rejects the options object still gets the plain subscription', async (t) => {
  const ctx = fakeCtx({ rejectOptions: true });
  const trace = traceSink();
  await startWith(t, { ctx, trace });

  const watch = trace.find('desktop-session-watch').at(-1);
  assert.equal(watch.fields.registered, true, 'the fallback keeps the feature alive');
  assert.equal(watch.fields.mode, 'plain');
  assert.ok(trace.find('desktop-session-watch-global-failed').length > 0, 'and the failure is recorded');
  assert.equal(ctx.listeners.filter((entry) => entry.name === 'session/event').length, 1, 'exactly one subscription');
});

test('without a context the watch reports why, instead of throwing', async (t) => {
  const trace = traceSink();
  const { result } = await startWith(t, { ctx: null, trace });
  assert.equal(result.started, true, 'the connection itself is unaffected');
  const watch = trace.find('desktop-session-watch').at(-1);
  assert.equal(watch.fields.registered, false);
  assert.match(String(watch.fields.error), /context/);
});

test('stopping the runtime unsubscribes, so a restart cannot stack listeners', async (t) => {
  const ctx = fakeCtx();
  const trace = traceSink();
  const { runtime } = await startWith(t, { ctx, trace });
  assert.equal(ctx.listeners.filter((entry) => entry.name === 'session/event').length, 1);

  // `start()` runs again on every config save; the previous subscription must be gone
  // or each save would add another identical listener.
  await runtime.start();
  assert.equal(ctx.listeners.filter((entry) => entry.name === 'session/event').length, 1, 'restart replaces, never stacks');
});
