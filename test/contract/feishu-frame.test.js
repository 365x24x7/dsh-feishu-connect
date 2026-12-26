/**
 * Feishu long-connection frame codec tests.
 *
 * The golden hex strings are not hand-written: they were produced by the
 * reference implementation itself — a throwaway Go test calling
 * `proto.Marshal` on `larksuite/oapi-sdk-go/v3/ws.Frame` (gogo/protobuf).
 * Comparing against them proves the JS codec is byte-compatible with the SDK the
 * v1 daemon used, which is a much stronger claim than "round-trips with itself".
 *
 * Reference cases:
 *   0  NewPingFrame(7)                     require-only control frame
 *   1  a fully populated inbound event     headers + payload + LogIDNew
 *   2  {1,2,3,4} minimal                   required scalars only
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  FrameType,
  MessageType,
  decodeFrame,
  encodeFrame,
  headerValue,
  pingFrame,
  responseFrame,
} from '../../src/host/feishu/protobuf.js';

const GOLDEN = {
  ping: '08001000180720002a0c0a0474797065120470696e6732003a004a00',
  event:
    '082a1063180720012a0d0a047479706512056576656e742a140a0a6d6573736167655f696412066f6d5f616263'
    + '2a080a0373756d1201312a080a0373657112013032046a736f6e3a106170706c69636174696f6e2f6a736f6e'
    + '42107b22736368656d61223a22322e30227d4a076c6f672d6e6577',
  minimal: '080110021803200432003a004a00',
};

test('a ping frame matches the reference SDK bytes exactly', () => {
  const encoded = encodeFrame(pingFrame(7));
  assert.equal(encoded.toString('hex'), GOLDEN.ping);
});

test('a fully populated event frame matches the reference SDK bytes exactly', () => {
  const encoded = encodeFrame({
    SeqID: 42,
    LogID: 99,
    service: 7,
    method: FrameType.Data,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'om_abc' },
      { key: 'sum', value: '1' },
      { key: 'seq', value: '0' },
    ],
    payloadEncoding: 'json',
    payloadType: 'application/json',
    payload: Buffer.from('{"schema":"2.0"}', 'utf8'),
    LogIDNew: 'log-new',
  });
  assert.equal(encoded.toString('hex'), GOLDEN.event);
});

test('a required-only frame matches the reference SDK bytes exactly', () => {
  const encoded = encodeFrame({ SeqID: 1, LogID: 2, service: 3, method: 4 });
  assert.equal(encoded.toString('hex'), GOLDEN.minimal);
});

test('decoding the reference bytes recovers every field', () => {
  const frame = decodeFrame(Buffer.from(GOLDEN.event, 'hex'));
  assert.equal(frame.SeqID, 42);
  assert.equal(frame.LogID, 99);
  assert.equal(frame.service, 7);
  assert.equal(frame.method, FrameType.Data);
  assert.deepEqual(
    frame.headers.map((h) => [h.key, h.value]),
    [['type', 'event'], ['message_id', 'om_abc'], ['sum', '1'], ['seq', '0']],
  );
  assert.equal(frame.payloadEncoding, 'json');
  assert.equal(frame.payloadType, 'application/json');
  assert.equal(frame.payload.toString('utf8'), '{"schema":"2.0"}');
  assert.equal(frame.LogIDNew, 'log-new');
});

test('a ping frame decodes back to a ping', () => {
  const frame = decodeFrame(Buffer.from(GOLDEN.ping, 'hex'));
  assert.equal(frame.method, FrameType.Control);
  assert.equal(frame.service, 7);
  assert.equal(headerValue(frame, 'type'), MessageType.Ping);
});

test('encode then decode round-trips a frame', () => {
  const original = {
    SeqID: 5,
    LogID: 6,
    service: 1,
    method: FrameType.Data,
    headers: [{ key: 'type', value: 'card' }, { key: 'trace_id', value: 'tr-1' }],
    payloadEncoding: 'json',
    payloadType: 'application/json',
    payload: Buffer.from('{"a":1}', 'utf8'),
    LogIDNew: 'x',
  };
  const frame = decodeFrame(encodeFrame(original));
  assert.equal(frame.SeqID, 5);
  assert.equal(frame.method, FrameType.Data);
  assert.equal(headerValue(frame, 'trace_id'), 'tr-1');
  assert.equal(frame.payload.toString('utf8'), '{"a":1}');
});

test('large sequence numbers keep their precision', () => {
  // uint64 values beyond 2^53 must not silently lose digits.
  const big = 9007199254740993n;
  const frame = decodeFrame(encodeFrame({ SeqID: big, LogID: 0, service: 0, method: 0 }));
  assert.equal(typeof frame.SeqID, 'bigint');
  assert.equal(frame.SeqID, big);
});

test('an unknown field is skipped rather than rejected', () => {
  // Field 12, varint, value 1 — not in the schema.
  const unknown = Buffer.from([0x60, 0x01]);
  const base = Buffer.from(GOLDEN.minimal, 'hex');
  const frame = decodeFrame(Buffer.concat([base, unknown]));
  assert.equal(frame.SeqID, 1, 'known fields still decode');
  assert.equal(frame.method, 4);
});

test('a truncated buffer throws instead of returning garbage', () => {
  const truncated = Buffer.from(GOLDEN.event, 'hex').subarray(0, 10);
  assert.throws(() => decodeFrame(truncated), /overruns|truncated/);
});

// --- response frame --------------------------------------------------------

test('the acknowledgement echoes the inbound identity and adds biz_rt', () => {
  const inbound = decodeFrame(Buffer.from(GOLDEN.event, 'hex'));
  const ack = responseFrame(inbound);
  assert.equal(ack.SeqID, inbound.SeqID);
  assert.equal(ack.LogID, inbound.LogID);
  assert.equal(ack.service, inbound.service);
  assert.equal(ack.method, inbound.method, 'the SDK reuses the inbound method');
  assert.equal(headerValue(ack, 'type'), 'event', 'original headers survive');
  assert.equal(headerValue(ack, 'biz_rt'), '0');
  assert.deepEqual(JSON.parse(ack.payload.toString('utf8')), { code: 200, headers: null, data: null });
});

test('a failed acknowledgement carries 500', () => {
  const inbound = decodeFrame(Buffer.from(GOLDEN.event, 'hex'));
  const ack = responseFrame(inbound, 500);
  assert.equal(JSON.parse(ack.payload.toString('utf8')).code, 500);
});

test('a card-callback acknowledgement carries base64-encoded toast in data (oapi-sdk-go Response.Data []byte)', () => {
  // Official Go SDK (`ws.Response.Data []byte`) serialises non-nil `data` as a base64
  // string of the JSON-marshalled `CardActionTriggerResponse`. Sending a raw object
  // breaks gateway unmarshalling so the toast never shows and the bubble never folds.
  const inbound = decodeFrame(Buffer.from(GOLDEN.event, 'hex'));
  const toast = { type: 'success', content: '✅ 已允许（一次）。' };
  const ack = responseFrame(inbound, 200, { toast });
  const parsed = JSON.parse(ack.payload.toString('utf8'));
  assert.equal(parsed.code, 200);
  assert.equal(parsed.headers, null);
  assert.equal(typeof parsed.data, 'string', 'Go []byte marshals as base64 string');
  assert.deepEqual(JSON.parse(Buffer.from(parsed.data, 'base64').toString('utf8')), { toast });
  // Still null by default: ordinary events keep the plain acknowledgement.
  assert.deepEqual(JSON.parse(responseFrame(inbound).payload.toString('utf8')), { code: 200, headers: null, data: null });
});
