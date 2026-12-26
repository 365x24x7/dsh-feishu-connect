/**
 * Reconnect backoff and outbound message queue.
 *
 * Both are pure state machines so the transport can be tested without a socket.
 * The rules matter for the same reason they did in v1: a reconnect storm hits the
 * Feishu rate limit, and a message dropped during a blip is a user-visible loss.
 */

const DEFAULT_BASE_MS = 1_000;
const DEFAULT_MAX_MS = 30_000;
const DEFAULT_QUEUE_LIMIT = 100;

/**
 * Exponential backoff with optional jitter.
 * @param {object} [options]
 * @param {number} [options.baseMs]
 * @param {number} [options.maxMs]
 * @param {boolean} [options.jitter] default true
 * @param {() => number} [options.random] injectable for deterministic tests
 */
export function createBackoff(options = {}) {
  const baseMs = Number.isFinite(options.baseMs) ? options.baseMs : DEFAULT_BASE_MS;
  const maxMs = Number.isFinite(options.maxMs) ? options.maxMs : DEFAULT_MAX_MS;
  const jitter = options.jitter !== false;
  const random = typeof options.random === 'function' ? options.random : Math.random;

  let attempt = 0;

  return {
    /** Milliseconds to wait before the next attempt, then advance the counter. */
    next() {
      const exponential = Math.min(maxMs, baseMs * 2 ** attempt);
      attempt += 1;
      if (!jitter) return exponential;
      // Full jitter in [exponential/2, exponential] keeps the upper bound honest
      // while still spreading a fleet of reconnects.
      return Math.round(exponential / 2 + random() * (exponential / 2));
    },

    /** Called after a successful connection so the next failure starts fast. */
    reset() {
      attempt = 0;
    },

    get attempt() {
      return attempt;
    },
  };
}

/**
 * Outbound queue for messages produced while the socket is down.
 *
 * Bounded: when the limit is reached the OLDEST message is dropped, because a
 * stale progress fragment is worth less than the newest state.
 *
 * @param {object} [options]
 * @param {number} [options.limit]
 */
export function createSendQueue(options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : DEFAULT_QUEUE_LIMIT;
  const pending = [];
  let dropped = 0;

  return {
    /** Queue one item. Returns false when an older item had to be evicted. */
    push(item) {
      let evicted = false;
      while (pending.length >= limit) {
        pending.shift();
        dropped += 1;
        evicted = true;
      }
      pending.push(item);
      return !evicted;
    },

    /** Remove and return everything queued, oldest first. */
    drain() {
      return pending.splice(0, pending.length);
    },

    get length() {
      return pending.length;
    },

    get dropped() {
      return dropped;
    },

    clear() {
      pending.length = 0;
    },
  };
}

/**
 * Connection state machine.
 *
 * Kept separate from the socket so "connected" is a single source of truth that
 * the status endpoint and the settings page can both read.
 */
export function createConnectionState() {
  /** @type {'disconnected'|'connecting'|'connected'|'reconnecting'} */
  let state = 'disconnected';
  let lastError = null;
  let connectedAt = null;

  return {
    get state() {
      return state;
    },
    get connected() {
      return state === 'connected';
    },
    get lastError() {
      return lastError;
    },
    get connectedAt() {
      return connectedAt;
    },
    markConnecting() {
      state = 'connecting';
    },
    markConnected() {
      state = 'connected';
      lastError = null;
      connectedAt = Date.now();
    },
    markReconnecting(error) {
      state = 'reconnecting';
      if (error !== undefined) lastError = error instanceof Error ? error.message : String(error);
    },
    markDisconnected(error) {
      state = 'disconnected';
      connectedAt = null;
      if (error !== undefined) lastError = error instanceof Error ? error.message : String(error);
    },
  };
}
