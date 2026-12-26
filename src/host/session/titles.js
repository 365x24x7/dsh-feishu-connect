/**
 * Session titles for people who are not looking at the desktop.
 *
 * The host's `session` object (the one `session/event` carries) has **no** `title`: the
 * title is a projection (`session/title` → `projections.values.title`), which is why
 * v2's completion notice could only ever print 「会话 ID：session-…」 even after the user
 * renamed the session. That is the 「飞书里显示会话 session」 report.
 *
 * So the title is resolved from two places:
 *
 *  1. the `session/title` event, which arrives on the same global stream the watcher
 *     already subscribes to — free, and immediate after a rename;
 *  2. `session/list`'s projection as the authoritative fallback (a session renamed before
 *     this plugin started has no event to catch).
 *
 * The result is cached briefly: a notice only needs the title once, but several cards in
 * one turn ask for it.
 */

/** How long a resolved title is trusted. A rename invalidates it immediately. */
const TITLE_TTL_MS = 5 * 60 * 1000;

/**
 * @param {object} options
 * @param {{listSessions: (filter?: object) => Promise<object[]>}} options.sessions
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 */
export function createTitleResolver(options) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttl = Number.isFinite(options.ttlMs) ? options.ttlMs : TITLE_TTL_MS;
  const cache = new Map();

  function remember(sessionId, title) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    if (typeof title !== 'string') return;
    cache.set(sessionId, { title, at: now() });
  }

  /** The projection, straight from the host. Never throws; '' means 「unknown」. */
  async function fromHost(sessionId) {
    try {
      const list = await options.sessions.listSessions({ includeBlank: true });
      const found = list.find((entry) => entry.id === sessionId);
      return typeof found?.title === 'string' ? found.title : '';
    } catch {
      return '';
    }
  }

  return {
    remember,
    forget(sessionId) {
      cache.delete(sessionId);
    },

    /**
     * @param {string} sessionId
     * @returns {Promise<string>} the title, or '' when the host has none
     */
    async get(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return '';
      const hit = cache.get(sessionId);
      if (hit !== undefined && now() - hit.at < ttl) return hit.title;
      const title = await fromHost(sessionId);
      // Remember even an empty answer: without it every card in one turn re-lists every
      // session, and an untitled session is a normal state, not an error.
      cache.set(sessionId, { title, at: now() });
      return title;
    },

    /**
     * Pull a title out of a raw `session/title` event, if that is what this is.
     *
     * The event's payload shape is the host's business; both the plain and the wrapped
     * forms are accepted so a host change cannot silently cost the title again.
     *
     * @param {object} event
     * @returns {string} the title, or '' when the event is not a title event
     */
    fromEvent(event) {
      if (event === null || typeof event !== 'object' || event.type !== 'session/title') return '';
      const candidates = [event.data?.title, event.data?.value, event.data?.text];
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
      }
      return '';
    },
  };
}
