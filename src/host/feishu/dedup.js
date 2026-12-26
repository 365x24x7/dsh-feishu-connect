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
