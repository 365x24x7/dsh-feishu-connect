/**
 * A button click must reach the card handler — through the transport the platform
 * actually uses.
 *
 * The 2026-11-30 dawn test: five clicks at 00:26, 「点击按钮没有任何交互产生」, while
 * typed numbers worked. The trace showed every click arriving as a **`type=event`**
 * frame with `header.event_type = 'card.action.trigger'`; the dispatcher only routed
 * `im.message.receive_v1` from the event channel and the separate `'card'` emitter
 * never fired, so each click was traced and dropped. No test drove `start()`'s
 * dispatch layer, which is why 742 green tests never saw it.
 *
 * These cases drive the real `start()` against a fake socket and push the frame as
 * Feishu sends it. The config file is written directly (not through `saveConfig`,
 * whose directory-permission step is refused inside a sandbox) so the cases run
 * wherever the suite runs.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createRuntime } from '../../src/host/index.js';
import { DEFAULTS, SCHEMA_VERSION } from '../../src/host/config.js';
import { encodeFrame, decodeFrame, headerValue } from '../../src/host/feishu/protobuf.js';
import { approvalCallback } from '../../src/host/interaction/callback.js';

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
  receive(bytes) { this.fire('message', { data: bytes }); }
}

/** A sandboxed `~/.cc-connect-v2/config.json` with credentials, written directly. */
function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'cc-card-action-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, '.cc-connect-v2');
  mkdirSync(directory, { recursive: true });
  const config = { ...DEFAULTS, feishu: { ...DEFAULTS.feishu, appId: 'cli_test', appSecret: 'secret' } };
  writeFileSync(join(directory, 'config.json'), `${JSON.stringify({ version: SCHEMA_VERSION, ...config }, null, 2)}\n`, 'utf8');
  return home;
}

function traceSink() {
  const phases = [];
  const trace = (phase, fields) => phases.push({ phase, fields: fields ?? {} });
  trace.find = (name) => phases.filter((entry) => entry.phase === name);
  return trace;
}

/** Let the click's promise chain (dispatch → handler → trace) run to completion. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function startWith(t, extra = {}) {
  FakeSocket.instances = [];
  const home = sandbox(t);
  const trace = traceSink();
  const runtime = createRuntime({
    home,
    environment: {},
    ctx: null,
    trace,
    logger: { info() {}, warn() {}, error() {} },
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return ENDPOINT_OK; } }),
    WebSocketImpl: FakeSocket,
    rpc: async (method) => (method === 'session/list' ? { items: [] } : { workspaces: [] }),
    ...extra,
  });
  const result = await runtime.start();
  t.after(() => { void runtime.stop(); });
  const socket = FakeSocket.instances.at(-1);
  socket.open();
  return { runtime, result, trace, socket };
}

/** Feishu's `card.action.trigger` payload, as the trace recorded it (schema 2.0). */
function cardActionPayload(callback) {
  return {
    schema: '2.0',
    header: { event_id: 'e-1', event_type: 'card.action.trigger', create_time: '1700000000000', token: 't', app_id: 'cli_test', tenant_key: 'tk' },
    event: {
      operator: { tenant_key: 'tk', user_id: 'u', open_id: 'ou_me' },
      token: 't',
      action: { value: { callback }, tag: 'button' },
      host: 'im_message',
      context: { open_chat_id: 'oc_chat', open_message_id: 'om_card', open_thread_id: '', tenant_key: 'tk' },
    },
  };
}

/** A data frame of the given wire `type` (`event` is how Feishu sends a click). */
function dataFrame(type, payload) {
  return encodeFrame({
    SeqID: 1,
    LogID: 0,
    service: 7,
    method: 1,
    headers: [{ key: 'type', value: type }, { key: 'message_id', value: 'om_card' }],
    payload: Buffer.from(JSON.stringify(payload), 'utf8'),
  });
}

test('a click arriving as the card.action.trigger EVENT reaches the card handler', async (t) => {
  const { result, trace, socket } = await startWith(t);
  assert.equal(result.started, true);

  // An approval that was never pending: the bridge still OWNS the callback and answers
  // `{handled:true, reason:'expired'}` — which proves the click got all the way to it.
  socket.receive(dataFrame('event', cardActionPayload(approvalCallback('call-none', 'allow'))));
  await settle();

  const callback = trace.find('card-callback').at(-1);
  assert.ok(callback !== undefined, 'the click must be recorded as a card callback');
  assert.equal(callback.fields.ok, true);
  assert.equal(callback.fields.via, 'event');

  const action = trace.find('card-action').at(-1);
  assert.ok(action !== undefined, 'the outcome of the click is traced, not dropped silently');
  assert.equal(action.fields.handled, true);
  assert.equal(action.fields.kind, 'approval');
  assert.equal(action.fields.reason, 'expired');
});

test('the click\'s ACK frame carries the toast, so the Feishu bubble folds', async (t) => {
  // 2026-12-01: every ack shipped `data:null`, so the client kept the click bubble
  // open. The SDK shape is `{"toast":{...}}` inside `data` (CardActionTriggerResponse).
  const { trace, socket } = await startWith(t);
  socket.receive(dataFrame('event', cardActionPayload(approvalCallback('call-none', 'allow'))));
  // The toast path runs as a bounded microtask chain: drain it.
  await settle();
  await settle();

  assert.equal(trace.find('card-action').at(-1)?.fields.handled, true, 'the click was handled');
  const ack = socket.sent.map((buffer) => decodeFrame(buffer))
    .filter((frame) => headerValue(frame, 'biz_rt') === '0')
    .at(-1);
  assert.ok(ack !== undefined, 'the click frame was acknowledged');
  const payload = JSON.parse(ack.payload.toString('utf8'));
  assert.equal(typeof payload.data, 'string', 'Go SDK Response.Data []byte is base64-encoded');
  assert.deepEqual(JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8')), { toast: { type: 'warning', content: '⚠️ 这张卡已经处理过了。' } });
});

test('a click arriving as a CARD frame still reaches the handler', async (t) => {
  // Some configurations deliver card callbacks as their own frame type; both transports
  // must land in the same place.
  const { trace, socket } = await startWith(t);
  socket.receive(dataFrame('card', cardActionPayload(approvalCallback('call-none', 'deny'))));
  await settle();

  assert.equal(trace.find('card-callback').at(-1)?.fields.via, 'card');
  assert.equal(trace.find('card-action').at(-1)?.fields.handled, true);
});

test('an unrelated event type is not mistaken for a click', async (t) => {
  const { trace, socket } = await startWith(t);
  socket.receive(dataFrame('event', { schema: '2.0', header: { event_type: 'im.chat.member.bot.added_v1' }, event: {} }));
  await settle();

  assert.equal(trace.find('card-callback').length, 0);
  assert.equal(trace.find('card-action').length, 0);
  assert.equal(trace.find('event').at(-1)?.fields.type, 'im.chat.member.bot.added_v1', 'still recorded as an event');
});

test('a gear click falls back to the host\'s /permission command when the preset service is absent', async (t) => {
  // 2026-12-01: `permissionPresets` may be missing on a composition-varied host; the
  // host's own `/permission <preset>` command reaches the same setters, so the gear
  // must try it before giving up — and trace the outcome either way.
  const agent = { session: { id: 'session-gear' } };
  const executed = [];
  const ctx = {
    get(key) {
      if (key === 'profileContext') return { name: 'desktop' };
      if (key === 'agents') return { get: (id) => (id === 'session-gear' ? agent : undefined) };
      if (key === 'commands') {
        return {
          async execute(a, line) {
            executed.push({ id: a?.session?.id, line });
            return { result: { kind: 'success', text: `preset ${line.split(' ')[1]}` } };
          },
        };
      }
      if (key === 'permissionPresets') return undefined; // the service is absent
      return undefined;
    },
  };
  const { runtime, trace } = await startWith(t, { ctx });
  const bridge = runtime.bridge();
  // Give the session a chat so `resolveTarget` has somewhere to post; the fake fetch
  // "succeeds" without a message id, which is enough for the click path to be reachable.
  runtime.routing.addSession('ws-g', 'D:/w', 'session-gear');
  runtime.routing.bind('oc_gear', null, 'ws-g');
  void bridge.onApproval({ agent, toolName: 'Bash', callId: 'call-gear', reason: 'x', signal: undefined }, () => new Promise(() => {}));
  await settle();
  await settle();

  const result = await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-gear', 'allow_yolo') } } });
  await settle();

  assert.equal(result.handled, true);
  assert.equal(result.reason, 'allow_yolo');
  assert.deepEqual(executed, [{ id: 'session-gear', line: '/permission danger-full-access' }],
    'the gear reached the host through its own command');
  const gear = trace.find('gear-switch').at(-1);
  assert.ok(gear !== undefined, 'the gear outcome is traced');
  assert.equal(gear.fields.ok, true);
  assert.equal(gear.fields.preset, 'danger-full-access');
});

test('approval card displays the current permission preset wired from host permissionPresets', async (t) => {
  const agent = { session: { id: 'session-preset' } };
  const sentCards = [];
  const ctx = {
    get(key) {
      if (key === 'profileContext') return { name: 'desktop' };
      if (key === 'agents') return { get: (id) => (id === 'session-preset' ? agent : undefined) };
      if (key === 'permissionPresets') {
        return {
          names: ['read-only', 'workspace-write', 'danger-full-access'],
          current: () => 'workspace-write',
          set: () => {},
        };
      }
      return undefined;
    },
  };
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/callback/ws/endpoint')) {
      return { ok: true, status: 200, async json() { return ENDPOINT_OK; }, async text() { return JSON.stringify(ENDPOINT_OK); } };
    }
    if (String(url).includes('/auth/v3/tenant_access_token')) {
      const tok = { code: 0, tenant_access_token: 'tok', expire: 7200 };
      return { ok: true, status: 200, async json() { return tok; }, async text() { return JSON.stringify(tok); } };
    }
    if (String(url).includes('/im/v1/messages')) {
      const body = JSON.parse(init?.body ?? '{}');
      if (body.msg_type === 'interactive') sentCards.push(JSON.parse(body.content));
      const resp = { code: 0, data: { message_id: 'om_sent_1' } };
      return { ok: true, status: 200, async json() { return resp; }, async text() { return JSON.stringify(resp); } };
    }
    const ok = { code: 0, data: {} };
    return { ok: true, status: 200, async json() { return ok; }, async text() { return JSON.stringify(ok); } };
  };
  const { runtime } = await startWith(t, { ctx, fetchImpl });
  const bridge = runtime.bridge();
  runtime.routing.addSession('ws-p', 'D:/work/cc-work', 'session-preset');
  runtime.routing.bind('oc_preset', null, 'ws-p');

  void bridge.onApproval({ agent, toolName: 'pwsh', callId: 'call-p', reason: 'echo hi', signal: undefined }, () => new Promise(() => {}));
  await settle();
  await settle();
  await new Promise((r) => setTimeout(r, 20));

  const approval = sentCards.find((card) => /工具待授权/.test(card?.header?.title?.content ?? ''));
  assert.ok(approval !== undefined, 'approval card was sent');
  const note = approval.elements.find((el) => el.tag === 'note')?.elements?.[0]?.content ?? '';
  assert.match(note, /当前档位：workspace-write/, 'currentPreset is wired into the approval card note');
});
