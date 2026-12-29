/**
 * Feishu / Lark long connection (WebSocket).
 *
 * Two steps, both transcribed from `oapi-sdk-go/v3 ws`:
 *
 *  1. `POST <domain>/callback/ws/endpoint` with `{AppID, AppSecret}` returns the
 *     actual `wss://` URL plus a client config (reconnect count/interval/nonce and
 *     the ping interval, which the server expresses in **seconds**).
 *  2. Speak protobuf `Frame`s on that socket. Control frames carry ping/pong;
 *     data frames carry one event or card and must be acknowledged, or the server
 *     redelivers.
 *
 * `fetch` and the WebSocket constructor are injectable so the whole connection can
 * be driven by a fake socket in tests — no network, no timers left running.
 */

import { createBackoff, createConnectionState, createSendQueue } from './connection.js';
import {
  FrameType,
  MessageType,
  decodeFrame,
  encodeFrame,
  headerValue,
  pingFrame,
  responseFrame,
} from './protobuf.js';

export const FEISHU_DOMAIN = 'https://open.feishu.cn';
export const LARK_DOMAIN = 'https://open.larksuite.com';
const ENDPOINT_PATH = '/callback/ws/endpoint';

/**
 * How long the ACK of a card click waits for the click's outcome before falling
 * back to a 「⏳ 处理中」 toast. v1's `cardNavTimeout` (feishu.go:1104) is 2500 ms for
 * the same reason: the handler is still working, but the bubble must not hang.
 * Injectable so tests can make the bound instant.
 */
const DEFAULT_CARD_ACTION_ACK_MS = 2_500;

/** Endpoint codes, from the SDK's const block. */
const CODE_OK = 0;
const CODE_SYSTEM_BUSY = 1;
const CODE_INTERNAL_ERROR = 1000040343;

/** Errors that retrying cannot fix: bad credentials, no permission. */
export class FeishuAuthError extends Error {
  constructor(code, message) {
    super(`feishu endpoint refused the credentials (code ${code}): ${message}`);
    this.name = 'FeishuAuthError';
    this.code = code;
  }
}

/** Transient failure: the caller should retry with backoff. */
export class FeishuTransientError extends Error {
  constructor(code, message) {
    super(`feishu endpoint temporarily unavailable (code ${code}): ${message}`);
    this.name = 'FeishuTransientError';
    this.code = code;
  }
}

/**
 * Ask the server for a connection URL.
 *
 * @param {object} options
 * @param {string} options.appId
 * @param {string} options.appSecret
 * @param {string} [options.domain] FEISHU_DOMAIN (default) or LARK_DOMAIN
 * @param {Function} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{url: string, clientConfig: {reconnectCount?: number, reconnectInterval?: number, reconnectNonce?: number, pingInterval?: number}}>}
 */
export async function negotiateEndpoint(options) {
  const domain = (options.domain ?? FEISHU_DOMAIN).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;

  const response = await fetchImpl(`${domain}${ENDPOINT_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', locale: 'zh' },
    body: JSON.stringify({ AppID: options.appId, AppSecret: options.appSecret }),
    signal: options.signal,
  });

  if (!response.ok) throw new FeishuTransientError(response.status, 'system busy');

  const body = await response.json();
  if (body?.code === CODE_SYSTEM_BUSY) throw new FeishuTransientError(CODE_SYSTEM_BUSY, 'system busy');
  if (body?.code === CODE_INTERNAL_ERROR) {
    throw new FeishuTransientError(CODE_INTERNAL_ERROR, body?.msg ?? 'internal error');
  }
  if (body?.code !== CODE_OK) throw new FeishuAuthError(body?.code, body?.msg ?? 'unknown');

  const url = body?.data?.URL;
  if (typeof url !== 'string' || url === '') {
    throw new FeishuTransientError(0, 'endpoint returned no URL');
  }
  const config = body?.data?.ClientConfig ?? {};
  return {
    url,
    clientConfig: {
      reconnectCount: config.ReconnectCount,
      reconnectInterval: config.ReconnectInterval,
      reconnectNonce: config.ReconnectNonce,
      // The server expresses this in seconds; expose milliseconds.
      pingInterval: Number.isFinite(config.PingInterval) ? config.PingInterval * 1000 : undefined,
    },
  };
}

/** Frame `type` header of an inbound data frame. */
function frameTypeOf(frame) {
  return headerValue(frame, 'type');
}

/** Payload as text, tolerating a UTF-8 BOM that some servers prepend. */
function payloadText(frame) {
  const buffer = frame.payload ?? Buffer.alloc(0);
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Parse an event or card payload. Returns null when it is not JSON.
 * @param {object} frame
 */
export function parsePayload(frame) {
  const text = payloadText(frame);
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Create a long connection.
 *
 * `start()` resolves once the first connection is established and rejects if the
 * first attempt fails for a non-transient reason. After that the connection heals
 * itself: transient failures are retried with backoff and never surface as a
 * rejection, they only notify `state` listeners.
 *
 * @param {object} options
 * @param {string} options.appId
 * @param {string} options.appSecret
 * @param {string} [options.domain]
 * @param {number} [options.pingInterval] default 2 minutes, overridden by the server
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.WebSocketImpl] constructor with `new`, `send`, `close`, `addEventListener`
 * @param {object} [options.logger]
 * @param {object} [options.queueLimit]
 */
export function createLongConnection(options) {
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('feishu: no WebSocket implementation available');
  }
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const state = createConnectionState();
  const queue = createSendQueue(options.queueLimit);
  const backoff = createBackoff({ baseMs: 2_000, maxMs: 60_000 });

  const handlers = { event: [], card: [], error: [], state: [] };
  let socket = null;
  let socketReady = false;
  let pingTimer = null;
  let reconnectTimer = null;
  let stopped = false;
  /**
   * Monotonic connection generation. Every socket/open/message/close callback
   * captures the generation that created it; anything from an older generation
   * is ignored, so a socket still handshaking during stop() cannot later become
   * the live socket, and its close cannot schedule a competing reconnect.
   */
  let connectionGeneration = 0;
  let serviceId = 0;
  let pingInterval = options.pingInterval ?? 2 * 60 * 1000;
  let cardActionAckMs = options.cardActionAckMs ?? DEFAULT_CARD_ACTION_ACK_MS;

  const emit = (name, payload) => {
    // The LAST handler's return value travels back to the transport: the click
    // handler returns a promise carrying the toast the ACK must deliver. Older
    // handlers still swallow their own errors so one bad listener cannot kill the rest.
    let returned;
    for (const handler of handlers[name]) {
      try {
        returned = handler(payload);
      } catch (error) {
        logger.error?.(`feishu: ${name} handler threw: ${error?.message ?? error}`);
      }
    }
    return returned;
  };

  /**
   * Apply a state transition and notify listeners.
   * `transition` is one of the `mark*` functions on the state object; it is called
   * with an optional detail argument, not with the state machine itself.
   */
  const setState = (transition, detail) => {
    transition(detail);
    emit('state', { state: state.state, lastError: state.lastError });
  };

  function clearPing() {
    if (pingTimer !== null) {
      clearTimeout(pingTimer);
      pingTimer = null;
    }
  }

  function schedulePing() {
    clearPing();
    if (stopped) return;
    pingTimer = setTimeout(() => {
      pingTimer = null;
      if (stopped || socket === null) return;
      try {
        socket.send(encodeFrame(pingFrame(serviceId)));
      } catch (error) {
        logger.warn?.(`feishu: ping failed: ${error?.message ?? error}`);
      }
      schedulePing();
    }, pingInterval);
    pingTimer.unref?.();
  }

  function send(frame) {
    // A browser WebSocket throws when written before 'open'; queue until then so a
    // fast producer cannot lose a frame to a slow handshake.
    if (socket === null || !socketReady) {
      queue.push(frame);
      return false;
    }
    try {
      socket.send(encodeFrame(frame));
      return true;
    } catch (error) {
      logger.warn?.(`feishu: send failed, queueing: ${error?.message ?? error}`);
      queue.push(frame);
      return false;
    }
  }

  /**
   * Answer the socket that actually delivered a frame. ACKs/responses are tied to
   * one connection's SeqID/LogID/service and must never enter the reconnect queue:
   * replaying an old ACK on a new socket is meaningless and can crowd out real
   * frames. If the generation already changed, the response is simply dropped.
   */
  function respond(frame, gen = connectionGeneration) {
    if (stopped || gen !== connectionGeneration) return false;
    if (socket === null || !socketReady) return false;
    try {
      socket.send(encodeFrame(frame));
      return true;
    } catch (error) {
      logger.warn?.(`feishu: response send failed: ${error?.message ?? error}`);
      return false;
    }
  }

  /**
   * Decode one inbound frame, whatever shape the socket implementation hands over.
   *
   * Feishu speaks binary protobuf. The browser `WebSocket` (and Node's built-in one,
   * which is what the desktop host runs) defaults to `binaryType: "blob"`, so every
   * frame arrives as a `Blob` — and `Buffer.from(blob)` throws
   * `TypeError: … Received an instance of Blob`. The old code caught that as
   * 「undecodable frame」 and returned, so the connection reported `connected: true`
   * while **no event or ping was ever decoded**: the bot looked alive and heard
   * nothing. `connectOnce` now pins `binaryType`, and this function no longer assumes
   * the caller respected that (a custom impl may not).
   */
  function handleFrame(raw) {
    if (Buffer.isBuffer(raw)) {
      handleBytes(raw);
      return;
    }
    if (raw instanceof ArrayBuffer) {
      handleBytes(Buffer.from(raw));
      return;
    }
    if (ArrayBuffer.isView(raw)) {
      handleBytes(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength));
      return;
    }
    if (typeof raw === 'string') {
      // A text frame is not protobuf, but decoding it beats dropping it silently.
      handleBytes(Buffer.from(raw, 'utf8'));
      return;
    }
    if (raw !== null && typeof raw === 'object' && typeof raw.arrayBuffer === 'function') {
      void raw.arrayBuffer().then(
        (bytes) => handleBytes(Buffer.from(bytes)),
        (error) => reportUndecodable(`blob read failed: ${error?.message ?? error}`),
      );
      return;
    }
    reportUndecodable(`unsupported frame data ${Object.prototype.toString.call(raw)}`);
  }

  /** Record a frame failure where someone can actually read it. */
  function reportUndecodable(reason) {
    logger.warn?.(`feishu: undecodable frame: ${reason}`);
    options.onFrame?.({ decoded: false, reason });
  }

  function handleBytes(buffer) {
    let frame;
    try {
      frame = decodeFrame(buffer);
    } catch (error) {
      reportUndecodable(String(error?.message ?? error));
      return;
    }
    serviceId = frame.service || serviceId;

    if (frame.method === FrameType.Control) {
      const type = frameTypeOf(frame);
      // Routine pongs (our own 90 s keepalive replies) fill the 64 KB activation trace
      // within ~19 h and erase card-action / gear-switch evidence; keep pings and errors.
      if (type !== MessageType.Pong) {
        options.onFrame?.({ decoded: true, bytes: buffer.length, control: type || '(none)', service: frame.service });
      }
      if (type === MessageType.Ping) {
        // Keep the server's ping alive with its own pong shape.
        send({
          SeqID: frame.SeqID,
          LogID: frame.LogID,
          service: frame.service,
          method: FrameType.Control,
          headers: [{ key: 'type', value: MessageType.Pong }],
        });
      }
      return;
    }

    const type = frameTypeOf(frame);
    const payload = parsePayload(frame);
    options.onFrame?.({
      decoded: true,
      bytes: buffer.length,
      method: frame.method,
      type: type || '(none)',
      service: frame.service,
      eventType: payload?.header?.event_type ?? payload?.event?.type ?? '',
    });
    if (type === MessageType.Event) {
      const eventType = payload?.header?.event_type ?? payload?.event?.type ?? '';
      const returned = emit('event', { frame, payload, messageId: headerValue(frame, 'message_id') });
      // A button click answers IN THE ACK FRAME (the SDK awaits its event handler and
      // puts the `CardActionTriggerResponse` — `{toast}`/`{card}` — into `data`). v1
      // did exactly this (`onCardAction`), which is what folds the click bubble; an
      // empty `data:null` leaves it open. Bounded like v1's `cardNavTimeout`: a slow
      // handler gets 「⏳ 处理中」 and the card PATCH still lands afterwards.
      if (eventType.startsWith('card.action.') && returned !== undefined && returned !== null
        && typeof returned.then === 'function') {
        // `{toast}` is the SDK's `CardActionTriggerResponse` envelope (`Toast *json:"toast"`),
        // so the raw toast from the handler is wrapped once, here.
        const pendingAck = Promise.resolve(returned).then((result) => {
          if (result === null || result === undefined) return null;
          const data = {};
          if (result.toast !== undefined && result.toast !== null) data.toast = result.toast;
          if (result.card !== undefined && result.card !== null) {
            // `card.action.trigger` responses carry card JSON as a raw wrapper.
            data.card = result.card.type === 'raw' ? result.card : { type: 'raw', data: result.card };
          }
          return Object.keys(data).length === 0 ? null : data;
        }, () => null);
        const timeout = new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ toast: { type: 'info', content: '⏳ 处理中…' } }), cardActionAckMs);
          timer.unref?.();
        });
        const gen = connectionGeneration;
        void Promise.race([pendingAck, timeout]).then((data) => {
          respond(responseFrame(frame, 200, data ?? { toast: { type: 'info', content: '✅ 已处理。' } }), gen);
        });
        return;
      }
      // A message event is acknowledged only after the handler reports that the
      // prompt was accepted (or definitively consumed). Returning `{ack:'retry'}`
      // asks Feishu to redeliver; a thrown/rejected handler does the same.
      if (eventType === 'im.message.receive_v1' && returned !== undefined && returned !== null
        && typeof returned.then === 'function') {
        const gen = connectionGeneration;
        Promise.resolve(returned).then((result) => {
          respond(responseFrame(frame, result?.ack === 'retry' ? 500 : 200), gen);
        }, () => {
          respond(responseFrame(frame, 500), gen);
        });
        return;
      }
      respond(responseFrame(frame));
      return;
    }
    if (type === MessageType.Card) {
      emit('card', { frame, payload, messageId: headerValue(frame, 'message_id') });
      // The reference SDK deliberately does NOT acknowledge card frames; the card
      // callback answers out of band.
      return;
    }
    // Unknown data frame: acknowledge so it is not redelivered forever.
    respond(responseFrame(frame));
  }

  /**
   * Negotiate and construct one socket.
   *
   * Resolves as soon as the socket exists and its listeners are wired — NOT when
   * it opens. Blocking on 'open' made `start()` unable to be driven from a test,
   * and would also stall host activation on a slow network. Connection liveness is
   * reported through `state`, which is what the status route reads.
   */
  async function connectOnce(gen = connectionGeneration) {
    const { url, clientConfig } = await negotiateEndpoint({
      appId: options.appId,
      appSecret: options.appSecret,
      domain: options.domain,
      fetchImpl: options.fetchImpl,
    });
    if (stopped || gen !== connectionGeneration) return;
    if (Number.isFinite(clientConfig.pingInterval) && clientConfig.pingInterval > 0) {
      pingInterval = clientConfig.pingInterval;
    }

    const ws = new WebSocketImpl(url);
    // Register before the handshake completes so stop() can close a connecting
    // socket too (the old code only assigned it on `open`).
    socket = ws;
    socketReady = false;
    // Feishu frames are binary protobuf. The default `binaryType` is `blob`, which
    // `decodeFrame` cannot read; this one line is the difference between "connected"
    // and "actually hears anything". Pinned here, before any listener can fire.
    try {
      ws.binaryType = 'arraybuffer';
    } catch (error) {
      logger.warn?.(`feishu: could not set binaryType: ${error?.message ?? error}`);
    }
    let opened = false;

    ws.addEventListener('open', () => {
      if (stopped || gen !== connectionGeneration) {
        try { ws.close(); } catch { /* already closed */ }
        return;
      }
      opened = true;
      socket = ws;
      socketReady = true;
      clearPing();
      setState(state.markConnected);
      backoff.reset();
      schedulePing();
      // A reconnect must not lose what was produced while offline.
      for (const frame of queue.drain()) {
        try {
          ws.send(encodeFrame(frame));
        } catch (error) {
          logger.warn?.(`feishu: queued frame failed to flush: ${error?.message ?? error}`);
        }
      }
    });

    ws.addEventListener('message', (message) => {
      if (stopped || gen !== connectionGeneration) return;
      handleFrame(message.data);
    });
    // The listener above runs for this socket only; handleFrame responses use the
    // current generation captured at send time.

    ws.addEventListener('error', (error) => {
      logger.warn?.(`feishu: socket error: ${error?.message ?? 'unknown'}`);
    });

    ws.addEventListener('close', () => {
      if (gen !== connectionGeneration) return;
      if (socket === ws) {
        socket = null;
        socketReady = false;
      }
      clearPing();
      if (stopped) return;
      if (!opened) {
        // Never came up: the failure is worth surfacing, then retry.
        setState(state.markReconnecting, new Error('feishu socket closed before it opened'));
        emit('error', new Error('feishu socket closed before it opened'));
      } else {
        setState(state.markReconnecting);
      }
      scheduleReconnect();
    });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return;
    const delay = backoff.next();
    logger.info?.(`feishu: reconnecting in ${delay}ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (stopped) return;
      void attemptConnect(connectionGeneration);
    }, delay);
    reconnectTimer.unref?.();
  }

  async function attemptConnect(gen = connectionGeneration) {
    try {
      await connectOnce(gen);
    } catch (error) {
      if (stopped || gen !== connectionGeneration) return;
      if (error instanceof FeishuAuthError) {
        // Bad credentials cannot be retried into working; surface and stop.
        setState(state.markDisconnected, error);
        emit('error', error);
        return;
      }
      setState(state.markReconnecting, error);
      emit('error', error);
      scheduleReconnect();
    }
  }

  return {
    state,
    queue,
    on(name, handler) {
      if (!Array.isArray(handlers[name])) throw new Error(`feishu: unknown event ${name}`);
      handlers[name].push(handler);
      return () => {
        const index = handlers[name].indexOf(handler);
        if (index !== -1) handlers[name].splice(index, 1);
      };
    },
    /** Send one frame now, or queue it while offline. */
    send,
    /**
     * Establish the connection.
     *
     * Rejects only for a non-retryable failure (bad credentials, or a network error
     * on the very first negotiation). Transient failures keep healing in the
     * background and only reach listeners through `state` / `error`.
     */
    async start() {
      stopped = false;
      connectionGeneration += 1;
      // A direct second start() without stop() must not leave the prior socket open
      // as an untracked second subscriber.
      const previous = socket;
      socket = null;
      socketReady = false;
      if (previous !== null) {
        try { previous.close(); } catch { /* already closed */ }
      }
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const gen = connectionGeneration;
      setState(state.markConnecting);
      try {
        await connectOnce(gen);
      } catch (error) {
        setState(state.markDisconnected, error);
        if (error instanceof FeishuAuthError) throw error;
        emit('error', error);
        scheduleReconnect();
      }
    },
    stop() {
      stopped = true;
      connectionGeneration += 1;
      clearPing();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = socket;
      socket = null;
      socketReady = false;
      try {
        current?.close();
      } catch {
        // Closing an already-dead socket is not a failure.
      }
      setState(state.markDisconnected);
    },
  };
}
