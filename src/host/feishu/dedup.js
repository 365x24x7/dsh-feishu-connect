/**
 * Bounded event deduplicator.
 *
 * The Feishu long connection may redeliver an event (network blip, server retry,
 * reconnect replay). Delivering the same user message twice starts two agent
 * turns, which is far worse than dropping a duplicate — so the window is keyed on
 * the event id and bounded so a long-running daemon cannot grow without limit.
 */

const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * @param {object} [options]
 * @param {number} [options.windowMs] how long an id stays remembered
 * @param {number} [options.maxEntries] hard cap on remembered ids
 * @param {() => number} [options.now] injectable clock for tests
 */
export function createDeduplicator(options = {}) {
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : DEFAULT_WINDOW_MS;
  const maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : DEFAULT_MAX_ENTRIES;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  // Map preserves insertion order, so the oldest key is always first.
  const seen = new Map();
  // messageId → processing promise. A redelivery arriving while the first attempt
  // is still creating a session joins that attempt instead of being dropped (the
  // old accept-before-work dedup turned every transient failure into permanent loss).
  const inflight = new Map();

  function prune(at) {
    for (const [id, timestamp] of seen) {
      if (at - timestamp < windowMs) break;
      seen.delete(id);
    }
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next();
      if (oldest.done) break;
      seen.delete(oldest.value);
    }
  }

  return {
    /**
     * True when this id was already accepted inside the window.
     * Does not record anything; call {@link mark} when you actually handle it.
     */
    isDuplicate(id) {
      if (typeof id !== 'string' || id === '') return false;
      const at = now();
      prune(at);
      const timestamp = seen.get(id);
      return timestamp !== undefined && at - timestamp < windowMs;
    },

    /** Remember an id. Returns false when it was already present. */
    mark(id) {
      if (typeof id !== 'string' || id === '') return false;
      const at = now();
      prune(at);
      if (seen.has(id)) return false;
      seen.set(id, at);
      prune(at);
      return true;
    },

    /** Remember-then-report: true only for the first sighting. */
    accept(id) {
      return this.mark(id);
    },

    /**
     * Reserve an id for processing. `task` runs only for a genuinely new id.
     * Returns `{state:'done'}` for a committed duplicate, `{state:'inflight', promise}`
     * for a concurrent redelivery, or `{state:'new', promise}` for the owner.
     * The task must call commit() on durable acceptance or release() on a retryable
     * failure; otherwise a resolved task's id is released by `finally` here.
     */
    start(id, task) {
      if (typeof id !== 'string' || id === '') {
        return { state: 'new', promise: Promise.resolve().then(task) };
      }
      prune(now());
      if (seen.has(id)) return { state: 'done' };
      if (inflight.has(id)) return { state: 'inflight', promise: inflight.get(id) };
      let promise;
      promise = Promise.resolve().then(task).finally(() => {
        if (inflight.get(id) === promise) inflight.delete(id);
      });
      inflight.set(id, promise);
      return { state: 'new', promise };
    },

    /** Permanently accept an id after the prompt was accepted (or definitively handled). */
    commit(id) {
      inflight.delete(id);
      return this.mark(id);
    },

    /** Drop the reservation after a retryable failure so redelivery can try again. */
    release(id) {
      return inflight.delete(id);
    },

    /** Number of requests currently being processed (diagnostics). */
    get pending() {
      return inflight.size;
    },

    /** Current entry count, for tests and diagnostics. */
    get size() {
      prune(now());
      return seen.size;
    },

    clear() {
      seen.clear();
    },
  };
}
