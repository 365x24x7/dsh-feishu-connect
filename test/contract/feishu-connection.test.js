/**
 * Long-connection tests.
 *
 * A fake socket and a fake fetch stand in for the platform, so this file runs
 * offline and finishes in milliseconds. What it pins is the behaviour a user would
 * notice: an event must be acknowledged exactly once, a card must be answered out
 * of band, a dropped socket must reconnect, and a 401 must not retry forever.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  FEISHU_DOMAIN,
  FeishuAuthError,
  createLongConnection,
  negotiateEndpoint,
  parsePayload,
} from '../../src/host/feishu/ws.js';
import { decodeFrame, encodeFrame, headerValue } from '../../src/host/feishu/protobuf.js';

// --- fakes -----------------------------------------------------------------

function jsonResponse(body, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

/** A WebSocket stand-in that records what was sent and can be driven by tests. */
class FakeSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.listeners = new Map();
    FakeSocket.instances.push(this);
  }

  addEventListener(name, handler) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(handler);
  }

  send(data) {
    if (this.closed) throw new Error('socket is closed');
    this.sent.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  close() {
    this.closed = true;
  }

  /** Drive one listener as the browser would. */
  fire(name, event = {}) {
    for (const handler of this.listeners.get(name) ?? []) handler(event);
  }

  open() {
    this.fire('open');
  }

  receive(buffer) {
    this.fire('message', { data: buffer });
  }

  sentFrames() {
    return this.sent.map((buffer) => decodeFrame(buffer));
  }
}

function resetSockets() {
  FakeSocket.instances = [];
}

const ENDPOINT_OK = {
  code: 0,
  msg: 'ok',
  data: { URL: 'wss://example.invalid/ws?service_id=7', ClientConfig: { PingInterval: 120, ReconnectCount: -1 } },
};

function eventFrame(payload, { seqId = 1, messageId = 'om_1' } = {}) {
  return encodeFrame({
    SeqID: seqId,
    LogID: 0,
    service: 7,
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: messageId },
      { key: 'sum', value: '1' },
      { key: 'seq', value: '0' },
    ],
    payloadEncoding: 'json',
    payloadType: 'application/json',
    payload: Buffer.from(JSON.stringify(payload), 'utf8'),
  });
}

function cardFrame(payload) {
  return encodeFrame({
    SeqID: 9,
    LogID: 0,
    service: 7,
    method: 1,
    headers: [{ key: 'type', value: 'card' }, { key: 'message_id', value: 'om_card' }],
    payload: Buffer.from(JSON.stringify(payload), 'utf8'),
  });
}

// --- endpoint negotiation --------------------------------------------------

test('the endpoint request posts the credentials to the documented path', async () => {
  const calls = [];
  const result = await negotiateEndpoint({
    appId: 'cli_abc',
    appSecret: 'secret',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(ENDPOINT_OK);
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${FEISHU_DOMAIN}/callback/ws/endpoint`);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { AppID: 'cli_abc', AppSecret: 'secret' });
  assert.equal(result.url, 'wss://example.invalid/ws?service_id=7');
  assert.equal(result.clientConfig.pingInterval, 120_000, 'server seconds become milliseconds');
});

test('a bad credential is reported as non-retryable', async () => {
  await assert.rejects(
    () => negotiateEndpoint({
      appId: 'cli_abc',
      appSecret: 'wrong',
      fetchImpl: async () => jsonResponse({ code: 514, msg: 'invalid app_secret' }),
    }),
    (error) => error instanceof FeishuAuthError && error.code === 514,
  );
});

test('system busy is reported as transient', async () => {
  await assert.rejects(
    () => negotiateEndpoint({
      appId: 'a',
      appSecret: 'b',
      fetchImpl: async () => jsonResponse({ code: 1, msg: 'system busy' }),
    }),
    (error) => error.name === 'FeishuTransientError',
  );
});

test('a non-200 response is transient, not a credential problem', async () => {
  await assert.rejects(
    () => negotiateEndpoint({
      appId: 'a',
      appSecret: 'b',
      fetchImpl: async () => jsonResponse({}, false, 502),
    }),
    (error) => error.name === 'FeishuTransientError',
  );
});

test('an endpoint without a URL is refused', async () => {
  await assert.rejects(
    () => negotiateEndpoint({
      appId: 'a',
      appSecret: 'b',
      fetchImpl: async () => jsonResponse({ code: 0, data: {} }),
    }),
    /no URL/,
  );
});

// --- payload parsing -------------------------------------------------------

test('a payload with a BOM still parses', () => {
  const frame = { payload: Buffer.from(`\ufeff{"a":1}`, 'utf8') };
  assert.deepEqual(parsePayload(frame), { a: 1 });
});

test('a non-JSON payload parses to null instead of throwing', () => {
  assert.equal(parsePayload({ payload: Buffer.from('not json', 'utf8') }), null);
  assert.equal(parsePayload({}), null);
});

// --- connection lifecycle --------------------------------------------------

function makeConnection(options = {}) {
  resetSockets();
  return createLongConnection({
    appId: 'cli_abc',
    appSecret: 'secret',
    WebSocketImpl: options.WebSocketImpl ?? FakeSocket,
    fetchImpl: options.fetchImpl ?? (async () => jsonResponse(ENDPOINT_OK)),
    logger: { info() {}, warn() {}, error() {} },
  });
}

test('start connects, reports state, and accepts events', async () => {
  const connection = makeConnection();
  const seen = [];
  connection.on('event', (event) => seen.push(event));

  await connection.start();
  // start() resolves once the socket is constructed; liveness arrives with 'open'.
  assert.equal(connection.state.state, 'connecting');
  const socket = FakeSocket.instances.at(-1);
  socket.open();
  assert.equal(connection.state.connected, true);

  socket.receive(eventFrame({ schema: '2.0', event: { type: 'im.message.receive_v1' } }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].messageId, 'om_1');
  assert.equal(seen[0].payload.event.type, 'im.message.receive_v1');

  connection.stop();
});

test('the socket is told to deliver ArrayBuffers, not Blobs', async () => {
  // The browser/Node `WebSocket` defaults to `binaryType: 'blob'` and Feishu speaks
  // binary protobuf. `Buffer.from(blob)` throws, so every frame — events and pings —
  // was dropped while the connection still reported 「connected」. This one line is
  // what makes the bot hear anything at all.
  const connection = makeConnection();
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  assert.equal(socket.binaryType, 'arraybuffer');
  connection.stop();
});

test('an event delivered as a raw ArrayBuffer is still decoded', async () => {
  const connection = makeConnection();
  const seen = [];
  connection.on('event', (event) => seen.push(event));
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  const bytes = eventFrame({ schema: '2.0', event: { type: 'im.message.receive_v1' } });
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  socket.receive(arrayBuffer);
  await Promise.resolve();

  assert.equal(seen.length, 1, 'an ArrayBuffer frame must decode like a Buffer');
  connection.stop();
});

test('an event delivered as a Blob is decoded instead of silently dropped', async () => {
  // A socket implementation that ignores `binaryType` (or a page where the assignment
  // failed) still hands us a Blob. Dropping it is what made the bot deaf.
  const connection = makeConnection();
  const seen = [];
  connection.on('event', (event) => seen.push(event));
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  const bytes = eventFrame({ schema: '2.0', event: { type: 'im.message.receive_v1' } });
  socket.receive(new Blob([new Uint8Array(bytes)]));
  // The Blob path is asynchronous: give its `arrayBuffer()` promise a turn.
  for (let tick = 0; tick < 20 && seen.length === 0; tick += 1) await new Promise((r) => setTimeout(r, 0));

  assert.equal(seen.length, 1, 'a Blob frame must decode too');
  assert.equal(seen[0].payload.event.type, 'im.message.receive_v1');
  connection.stop();
});

test('an undecodable frame is reported to the diagnostics hook', async () => {
  const frames = [];
  resetSockets();
  const connection = createLongConnection({
    appId: 'cli_abc',
    appSecret: 'secret',
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => jsonResponse(ENDPOINT_OK),
    logger: { info() {}, warn() {}, error() {} },
    onFrame: (info) => frames.push(info),
  });
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(Buffer.from([0xff, 0xff, 0xff, 0x01]));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].decoded, false);
  assert.match(String(frames[0].reason), /./);

  // And a good frame reports what it was, so 「did anything arrive?」 is answerable.
  socket.receive(eventFrame({ schema: '2.0', event: { type: 'im.message.receive_v1' } }));
  const decoded = frames.filter((info) => info.decoded === true);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].eventType, 'im.message.receive_v1');
  connection.stop();
});

test('each event is acknowledged exactly once with its own identity', async () => {  const connection = makeConnection();
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(eventFrame({ a: 1 }, { seqId: 11, messageId: 'om_a' }));
  socket.receive(eventFrame({ b: 2 }, { seqId: 12, messageId: 'om_b' }));

  const acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  assert.equal(acks.length, 2, 'one ack per event');
  assert.deepEqual(acks.map((frame) => frame.SeqID), [11, 12], 'acks echo the inbound SeqID');
  for (const ack of acks) {
    assert.equal(JSON.parse(ack.payload.toString('utf8')).code, 200);
  }

  connection.stop();
});

// --- card-action toast in the ACK (2026-12-01: the click bubble must fold) ---
//
// The SDK awaits its event handler and puts the `CardActionTriggerResponse` into the
// ack frame's `data`; v1 folded the bubble this way. An empty ack leaves it open.

test('a card click\'s handler result rides back in the ACK frame as a toast', async () => {
  const connection = makeConnection();
  connection.on('event', (event) => {
    const type = event.payload?.header?.event_type ?? '';
    if (type === 'card.action.trigger') {
      return Promise.resolve({ handled: true, kind: 'approval', reason: 'allow', toast: { type: 'success', content: '✅ 已允许（一次）。' } });
    }
    return undefined;
  });
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(eventFrame({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: { action: { value: { callback: 'ccap:a:zzz' }, tag: 'button' } },
  }, { seqId: 21, messageId: 'om_click' }));
  // The toast path is async (bounded wait): let the microtasks run.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  const payload = JSON.parse(acks.at(-1).payload.toString('utf8'));
  assert.equal(typeof payload.data, 'string');
  assert.deepEqual(JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8')), { toast: { type: 'success', content: '✅ 已允许（一次）。' } },
    'the click bubble folds because the ack carries the handler\'s base64-encoded toast');
  connection.stop();
});

test('a card click ACK carries the raw replacement card as well as the toast', async () => {
  const connection = makeConnection();
  const card = { config: { update_multi: true }, header: { title: { tag: 'plain_text', content: '✅ 已提交' } }, elements: [] };
  connection.on('event', (event) => {
    const type = event.payload?.header?.event_type ?? '';
    if (type === 'card.action.trigger') {
      return Promise.resolve({ handled: true, toast: { type: 'success', content: '已提交' }, card });
    }
    return undefined;
  });
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(eventFrame({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: { action: { value: { callback: 'cbatchs:x' }, tag: 'button' } },
  }, { seqId: 22, messageId: 'om_click' }));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const ack = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0').at(-1);
  const response = JSON.parse(Buffer.from(JSON.parse(ack.payload.toString('utf8')).data, 'base64').toString('utf8'));
  assert.deepEqual(response.card, { type: 'raw', data: card });
  assert.equal(response.toast.content, '已提交');
  connection.stop();
});

test('an ordinary event still acks immediately with no data even when handlers return values', async () => {
  const connection = makeConnection();
  connection.on('event', () => ({ toast: { type: 'info', content: 'ignored' } }));
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(eventFrame({ schema: '2.0', event: { type: 'im.message.receive_v1' } }, { seqId: 31 }));
  const acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  const payload = JSON.parse(acks[0].payload.toString('utf8'));
  assert.equal(payload.data, null);
  connection.stop();
});

test('the click ack encodes the toast as base64 of the CardActionTriggerResponse JSON', async () => {
  // Official Go SDK (oapi-sdk-go/v3 ws.Response.Data is []byte) marshals non-nil data
  // to a base64 string, matching what Feishu's gateway expects when unmarshalling into Go.
  const connection = makeConnection();
  connection.on('event', (event) => {
    const type = event.payload?.header?.event_type ?? '';
    if (type === 'card.action.trigger') {
      return Promise.resolve({ handled: true, toast: { type: 'success', content: 'OK' } });
    }
    return undefined;
  });
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(eventFrame({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: { action: { value: { callback: 'ccap:a:zzz' }, tag: 'button' } },
  }));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  assert.equal(acks.length, 1);
  const parsed = JSON.parse(acks[0].payload.toString('utf8'));
  assert.equal(typeof parsed.data, 'string', 'Go []byte data is base64-encoded');
  assert.deepEqual(JSON.parse(Buffer.from(parsed.data, 'base64').toString('utf8')), { toast: { type: 'success', content: 'OK' } });
  connection.stop();
});

test('a slow click handler answers with the placeholder toast, not silence', async () => {
  const connection = createLongConnection({
    appId: 'cli_abc',
    appSecret: 'secret',
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => jsonResponse(ENDPOINT_OK),
    logger: { info() {}, warn() {}, error() {} },
    cardActionAckMs: 5,
  });
  connection.on('event', (event) => {
    const type = event.payload?.header?.event_type ?? '';
    if (type !== 'card.action.trigger') return undefined;
    // Never settles: the bound must still produce an ack with the fallback toast.
    return new Promise(() => {});
  });
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(eventFrame({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: { action: { value: { callback: 'ccap:a:zzz' } } },
  }, { seqId: 41 }));
  await new Promise((resolve) => setTimeout(resolve, 30));

  const acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  assert.equal(acks.length, 1, 'the bound fired and produced the ack');
  const payload = JSON.parse(acks[0].payload.toString('utf8'));
  assert.equal(typeof payload.data, 'string');
  assert.deepEqual(JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8')), { toast: { type: 'info', content: '⏳ 处理中…' } },
    'the fallback toast folds the bubble instead of leaving it hanging');
  connection.stop();
});

test('routine pong control frames do not flood onFrame while ping and data frames are still reported', async () => {
  const frames = [];
  resetSockets();
  const connection = createLongConnection({
    appId: 'cli_abc',
    appSecret: 'secret',
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => jsonResponse(ENDPOINT_OK),
    logger: { info() {}, warn() {}, error() {} },
    onFrame: (info) => frames.push(info),
  });
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(encodeFrame({
    SeqID: 1, LogID: 0, service: 7, method: 0,
    headers: [{ key: 'type', value: 'pong' }],
  }));
  assert.equal(frames.length, 0, 'routine pong must not fill the 64 KB activation trace');

  socket.receive(encodeFrame({
    SeqID: 2, LogID: 0, service: 7, method: 0,
    headers: [{ key: 'type', value: 'ping' }],
  }));
  assert.equal(frames.length, 1, 'server-initiated ping is still reported');
  assert.equal(frames[0].control, 'ping');

  socket.receive(eventFrame({ schema: '2.0', header: { event_type: 'card.action.trigger' }, event: {} }));
  assert.equal(frames.length, 2, 'data/event frames are still reported');
  assert.equal(frames[1].eventType, 'card.action.trigger');
  connection.stop();
});

test('a card frame is delivered but NOT acknowledged', async () => {
  const connection = makeConnection();
  const cards = [];
  connection.on('card', (card) => cards.push(card));
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  const before = socket.sentFrames().length;
  socket.receive(cardFrame({ action: { value: { callback: 'askq:v2:x:0:1' } } }));

  assert.equal(cards.length, 1);
  assert.equal(cards[0].messageId, 'om_card');
  assert.equal(socket.sentFrames().length, before, 'card frames are answered out of band');

  connection.stop();
});

test('an inbound ping is answered with a pong on the same sequence', async () => {
  const connection = makeConnection();
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(encodeFrame({
    SeqID: 33,
    LogID: 0,
    service: 7,
    method: 0,
    headers: [{ key: 'type', value: 'ping' }],
  }));

  const pongs = socket.sentFrames().filter((frame) => headerValue(frame, 'type') === 'pong');
  assert.equal(pongs.length, 1);
  assert.equal(pongs[0].SeqID, 33);

  connection.stop();
});

test('an undecodable frame is dropped without killing the connection', async () => {
  const connection = makeConnection();
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(Buffer.from([0xff, 0xff, 0xff]));
  assert.equal(connection.state.connected, true, 'the socket must stay usable');

  connection.stop();
});

test('a handler that throws does not stop the other handlers', async () => {
  const connection = makeConnection();
  const seen = [];
  connection.on('event', () => { throw new Error('boom'); });
  connection.on('event', (event) => seen.push(event.messageId));

  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();
  socket.receive(eventFrame({}, { messageId: 'om_x' }));

  assert.deepEqual(seen, ['om_x']);
  connection.stop();
});

test('the connection reconnects after the socket closes', async () => {
  let fetches = 0;
  const connection = createLongConnection({
    appId: 'a',
    appSecret: 'b',
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => { fetches += 1; return jsonResponse(ENDPOINT_OK); },
    logger: { info() {}, warn() {}, error() {} },
  });
  resetSockets();

  await connection.start();
  FakeSocket.instances.at(-1).open();
  assert.equal(connection.state.connected, true);

  FakeSocket.instances.at(-1).fire('close');
  assert.equal(connection.state.connected, false);
  assert.equal(connection.state.state, 'reconnecting');

  connection.stop();
  assert.equal(connection.state.state, 'disconnected');
  assert.ok(fetches >= 1);
});

test('frames produced while offline are flushed on the next open', async () => {
  const connection = makeConnection();
  await connection.start();          // first socket, never opened yet
  const first = FakeSocket.instances.at(-1);

  // Before 'open' the socket is not yet adopted, so the frame is queued.
  connection.send({ SeqID: 1, LogID: 0, service: 7, method: 0, headers: [{ key: 'type', value: 'pong' }] });
  assert.equal(connection.queue.length, 1, 'the frame must wait, not be lost');

  first.open();
  const flushed = first.sentFrames().filter((frame) => headerValue(frame, 'type') === 'pong');
  assert.equal(flushed.length, 1, 'the queued frame is sent once the socket opens');
  assert.equal(connection.queue.length, 0);

  connection.stop();
});

test('bad credentials stop the connection instead of retrying forever', async () => {
  resetSockets();
  const connection = createLongConnection({
    appId: 'a',
    appSecret: 'wrong',
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => jsonResponse({ code: 514, msg: 'invalid app_secret' }),
    logger: { info() {}, warn() {}, error() {} },
  });

  await assert.rejects(() => connection.start(), (error) => error instanceof FeishuAuthError);
  assert.equal(FakeSocket.instances.length, 0, 'no socket is attempted with bad credentials');
  assert.match(connection.state.lastError, /514/);
});

test('a socket that was still connecting at stop() can never become live', async () => {
  const seen = [];
  const connection = makeConnection();
  connection.on('event', (event) => seen.push(event));
  await connection.start();
  const connecting = FakeSocket.instances.at(-1);
  // stop() while the handshake is still pending must invalidate and close it.
  connection.stop();
  assert.equal(connecting.closed, true, 'the connecting socket itself is closed');
  connecting.open();
  assert.equal(connection.state.state, 'disconnected', 'a late open cannot mark it connected');
  connecting.receive(eventFrame({ event: { type: 'im.message.receive_v1' } }));
  assert.equal(seen.length, 0, 'and it cannot deliver events');
});

test('closing an old-generation socket cannot disturb the replacement connection', async () => {
  const connection = makeConnection();
  await connection.start();
  const first = FakeSocket.instances.at(-1);
  first.open();
  assert.equal(connection.state.connected, true);

  connection.stop();
  await connection.start();
  const second = FakeSocket.instances.at(-1);
  second.open();
  assert.equal(connection.state.connected, true);

  // The old socket's late close event used to run unconditionally: it marked the
  // new connection reconnecting and scheduled another socket.
  first.fire('close');
  assert.equal(connection.state.connected, true, 'the new connection stays connected');
  assert.equal(FakeSocket.instances.length, 2, 'no extra socket was scheduled');
  connection.stop();
});

test('a message event is acknowledged only after the handler accepts or asks for retry', async () => {
  const connection = createLongConnection({
    appId: 'cli_abc',
    appSecret: 'secret',
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => jsonResponse(ENDPOINT_OK),
    logger: { info() {}, warn() {}, error() {} },
  });
  let release;
  connection.on('event', () => new Promise((resolve) => { release = resolve; }));
  await connection.start();
  const socket = FakeSocket.instances.at(-1);
  socket.open();

  socket.receive(eventFrame({ header: { event_type: 'im.message.receive_v1' }, event: { message: {} } }, { seqId: 71 }));
  let acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  assert.equal(acks.length, 0, 'no ACK while the prompt is still being accepted');
  release({ handled: true, kind: 'prompt' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  assert.equal(acks.length, 1);
  assert.equal(JSON.parse(acks[0].payload.toString('utf8')).code, 200);

  socket.receive(eventFrame({ header: { event_type: 'im.message.receive_v1' }, event: { message: {} } }, { seqId: 72 }));
  release({ handled: false, reason: 'error', ack: 'retry' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  acks = socket.sentFrames().filter((frame) => headerValue(frame, 'biz_rt') === '0');
  assert.equal(acks.length, 2);
  assert.equal(JSON.parse(acks[1].payload.toString('utf8')).code, 500, 'a retryable failure asks Feishu to redeliver');
  assert.equal(acks[1].SeqID, 72);
  connection.stop();
});
