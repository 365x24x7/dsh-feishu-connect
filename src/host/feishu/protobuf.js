/**
 * Minimal protobuf codec for the Feishu long-connection frame.
 *
 * The Feishu WebSocket speaks a protobuf envelope (`pbbp2.Frame`). The schema is
 * five lines long and stable, so this file implements exactly that schema rather
 * than pulling in a protobuf runtime: fewer moving parts, no codegen step, and the
 * whole thing stays unit-testable offline.
 *
 * Schema (transcribed from oapi-sdk-go v3 `ws/pbbp2.pb.go`):
 *
 *   message Header { required string key = 1; required string value = 2; }
 *   message Frame {
 *     required uint64 SeqID            = 1;
 *     required uint64 LogID            = 2;
 *     required int32  service          = 3;
 *     required int32  method           = 4;
 *     repeated Header headers          = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type     = 7;
 *     optional bytes  payload          = 8;
 *     optional string LogIDNew         = 9;
 *   }
 */

const WIRE_VARINT = 0;
const WIRE_LENGTH = 2;

/** Field numbers, kept named so the encoder/decoder read like the schema. */
const FRAME = Object.freeze({
  SeqID: 1,
  LogID: 2,
  Service: 3,
  Method: 4,
  Headers: 5,
  PayloadEncoding: 6,
  PayloadType: 7,
  Payload: 8,
  LogIDNew: 9,
});

const HEADER = Object.freeze({ Key: 1, Value: 2 });

/** Frame.method values. */
export const FrameType = Object.freeze({ Control: 0, Data: 1 });

/** Header `type` values. */
export const MessageType = Object.freeze({
  Event: 'event',
  Card: 'card',
  Ping: 'ping',
  Pong: 'pong',
});

// --- varint ----------------------------------------------------------------

function encodeVarint(value) {
  let big = typeof value === 'bigint' ? value : BigInt(value);
  if (big < 0n) {
    // Negative int32 values are encoded as 10-byte two's complement varints.
    big = BigInt.asUintN(64, big);
  }
  const bytes = [];
  while (big > 0x7fn) {
    bytes.push(Number(big & 0x7fn) | 0x80);
    big >>= 7n;
  }
  bytes.push(Number(big));
  return Buffer.from(bytes);
}

function decodeVarint(buffer, offset) {
  let result = 0n;
  let shift = 0n;
  let position = offset;
  while (position < buffer.length) {
    const byte = buffer[position];
    position += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, offset: position };
    }
    shift += 7n;
    if (shift > 70n) throw new Error('protobuf: varint is too long');
  }
  throw new Error('protobuf: truncated varint');
}

/** Narrow a BigInt that fits in a JS number; anything larger stays exact as BigInt. */
function toNumber(big) {
  return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(big)
    : big;
}

// --- field writers ---------------------------------------------------------

function key(field, wire) {
  return encodeVarint((field << 3) | wire);
}

function lengthDelimited(field, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([key(field, WIRE_LENGTH), encodeVarint(body.length), body]);
}

function varintField(field, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.concat([key(field, WIRE_VARINT), encodeVarint(value)]);
}

function stringField(field, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return lengthDelimited(field, value);
}

function bytesField(field, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return lengthDelimited(field, value);
}

// --- public API ------------------------------------------------------------

/**
 * Encode one Header.
 * @param {{key: string, value: string}} header
 */
export function encodeHeader(header) {
  return Buffer.concat([
    stringField(HEADER.Key, header.key),
    stringField(HEADER.Value, header.value),
  ]);
}

/**
 * Encode a Frame.
 *
 * Byte-compatible with the reference Go SDK (`gogo/protobuf`), which is what the
 * golden tests in `test/contract/feishu-frame.test.js` pin:
 *
 *  - the four required scalars are always emitted, even when zero, because the
 *    schema declares them `required`;
 *  - `payload_encoding`, `payload_type` and `LogIDNew` are generated as value
 *    fields, so the SDK emits them unconditionally — an unset one becomes a
 *    zero-length length-delimited field, not an omitted one;
 *  - `payload` is a nil-able byte slice, so it is omitted when empty.
 *
 * Matching the reference exactly is not cosmetic: it lets the JS codec be checked
 * against real SDK bytes instead of against behaviour we invented.
 *
 * @param {object} frame
 */
export function encodeFrame(frame) {
  const parts = [
    varintField(FRAME.SeqID, frame.SeqID ?? 0),
    varintField(FRAME.LogID, frame.LogID ?? 0),
    varintField(FRAME.Service, frame.service ?? 0),
    varintField(FRAME.Method, frame.method ?? 0),
  ];
  for (const header of frame.headers ?? []) parts.push(lengthDelimited(FRAME.Headers, encodeHeader(header)));
  parts.push(stringField(FRAME.PayloadEncoding, frame.payloadEncoding ?? ''));
  parts.push(stringField(FRAME.PayloadType, frame.payloadType ?? ''));
  if (frame.payload !== undefined && frame.payload !== null && frame.payload.length > 0) {
    parts.push(bytesField(FRAME.Payload, frame.payload));
  }
  parts.push(stringField(FRAME.LogIDNew, frame.LogIDNew ?? ''));
  return Buffer.concat(parts);
}

function decodeHeader(buffer) {
  const header = { key: '', value: '' };
  let offset = 0;
  while (offset < buffer.length) {
    const tag = decodeVarint(buffer, offset);
    offset = tag.offset;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 0x7n);
    if (wire !== WIRE_LENGTH) {
      // Unknown wire types in a header are skipped by their declared shape only
      // for varints; anything else is malformed for this two-field message.
      if (wire === WIRE_VARINT) {
        offset = decodeVarint(buffer, offset).offset;
        continue;
      }
      throw new Error(`protobuf: header has unsupported wire type ${wire}`);
    }
    const length = decodeVarint(buffer, offset);
    offset = length.offset;
    const end = offset + Number(length.value);
    if (end > buffer.length) throw new Error('protobuf: header field overruns the buffer');
    const value = buffer.subarray(offset, end);
    offset = end;
    if (field === HEADER.Key) header.key = value.toString('utf8');
    else if (field === HEADER.Value) header.value = value.toString('utf8');
  }
  return header;
}

/**
 * Decode a Frame. Unknown fields are skipped rather than rejected, so a server
 * that adds a field cannot break the connection.
 * @param {Buffer} buffer
 */
export function decodeFrame(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('protobuf: decodeFrame expects a Buffer');
  const frame = {
    SeqID: 0,
    LogID: 0,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: undefined,
    payloadType: undefined,
    payload: undefined,
    LogIDNew: undefined,
  };

  let offset = 0;
  while (offset < buffer.length) {
    const tag = decodeVarint(buffer, offset);
    offset = tag.offset;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 0x7n);

    if (wire === WIRE_VARINT) {
      const read = decodeVarint(buffer, offset);
      offset = read.offset;
      const value = toNumber(read.value);
      if (field === FRAME.SeqID) frame.SeqID = value;
      else if (field === FRAME.LogID) frame.LogID = value;
      else if (field === FRAME.Service) frame.service = Number(value);
      else if (field === FRAME.Method) frame.method = Number(value);
      continue;
    }

    if (wire === WIRE_LENGTH) {
      const read = decodeVarint(buffer, offset);
      offset = read.offset;
      const end = offset + Number(read.value);
      if (end > buffer.length) throw new Error('protobuf: field overruns the buffer');
      const body = buffer.subarray(offset, end);
      offset = end;
      if (field === FRAME.Headers) frame.headers.push(decodeHeader(body));
      else if (field === FRAME.PayloadEncoding) frame.payloadEncoding = body.toString('utf8');
      else if (field === FRAME.PayloadType) frame.payloadType = body.toString('utf8');
      else if (field === FRAME.Payload) frame.payload = Buffer.from(body);
      else if (field === FRAME.LogIDNew) frame.LogIDNew = body.toString('utf8');
      continue;
    }

    // wire 5 (32-bit) and wire 1 (64-bit) are not used by this schema.
    throw new Error(`protobuf: unsupported wire type ${wire} for field ${field}`);
  }
  return frame;
}

// --- frame helpers ---------------------------------------------------------

/** Read one header value by key. Absent headers read as ''. */
export function headerValue(frame, name) {
  for (const header of frame.headers ?? []) {
    if (header.key === name) return header.value;
  }
  return '';
}

/** Build the control frame that keeps the connection alive. */
export function pingFrame(serviceId, seqId = 0) {
  return {
    SeqID: seqId,
    LogID: 0,
    service: serviceId,
    method: FrameType.Control,
    headers: [{ key: 'type', value: MessageType.Ping }],
  };
}

/**
 * Build the upstream acknowledgement for one data frame.
 *
 * Mirrors the reference SDK: it reuses the inbound frame's SeqID/LogID/service/
 * method, keeps the original headers and appends `biz_rt`, and puts a `{code}`
 * envelope in the payload. Anything else leaves the server redelivering the event.
 *
 * The payload shape matches Go's `json.Marshal(Response)` for a code with no data,
 * which emits explicit nulls for the unused members.
 *
 * `data` carries the card-callback response (`CardActionTriggerResponse`, i.e.
 * `{toast}` or `{card}`) the SDK puts there after awaiting its event handler — the
 * 2026-12-01 「气泡点击后没有折叠」 report traced to every ack shipping with
 * `data:null`, so the client kept the click bubble open. Plain events keep `null`.
 *
 * @param {object} original the inbound frame
 * @param {number} [code] 200 on success, 500 when handling threw
 * @param {object|null} [data] the callback response payload, or null
 */
export function responseFrame(original, code = 200, data = null) {
  const headers = [...(original.headers ?? []), { key: 'biz_rt', value: '0' }];
  // Official Go SDK (`oapi-sdk-go/v3/ws/model.go`) declares `Response.Data` as `[]byte`,
  // which `encoding/json` serialises as a base64 string (or `null` when nil). Sending a
  // raw JSON object fails Go unmarshalling on Feishu's gateway so card toasts never show.
  const encodedData = data === null || data === undefined
    ? null
    : Buffer.isBuffer(data)
      ? data.toString('base64')
      : Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
  return {
    SeqID: original.SeqID ?? 0,
    LogID: original.LogID ?? 0,
    service: original.service ?? 0,
    method: original.method ?? 0,
    headers,
    payload: Buffer.from(JSON.stringify({ code, headers: null, data: encodedData }), 'utf8'),
  };
}
