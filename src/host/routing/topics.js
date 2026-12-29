/**
 * Feishu topic → DSH session ownership.
 *
 * `topicRoots` answers a different question: which message should new cards reply
 * to, and when should that message be rotated (24 h). It cannot double as ownership:
 * the Feishu topic stays alive after the cache entry expires, and an inbound text
 * arrives with `root_id`/`thread_id` while the cache is keyed by `chat|session`.
 *
 * This registry is deliberately durable and small. A root message id is recorded by
 * the group router as soon as it posts the topic heading; the first inbound message
 * in that topic adds its `thread_id` alias. Lookups are always scoped by chat.
 */

/** Enough for years of normal use without letting state.json grow forever. */
export const MAX_TOPIC_OWNERS = 2000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const rootKey = (rootId) => `r:${rootId}`;
const threadKey = (threadId) => `t:${threadId}`;

/**
 * Normalise the persisted registry. A damaged entry is dropped; the rest of
 * state.json remains usable.
 */
export function normaliseTopicOwners(raw) {
  const owners = {};
  if (!isObject(raw)) return owners;
  for (const [chatId, bucket] of Object.entries(raw)) {
    if (chatId === '' || !isObject(bucket)) continue;
    const clean = {};
    for (const [key, entry] of Object.entries(bucket)) {
      if (!isObject(entry) || typeof entry.sessionId !== 'string' || entry.sessionId === '') continue;
      const isRoot = key.startsWith('r:');
      const isThread = key.startsWith('t:');
      if (!isRoot && !isThread) continue;
      const id = key.slice(2);
      if (id === '') continue;
      if (isRoot && entry.rootId !== undefined && entry.rootId !== id) continue;
      if (isThread && entry.threadId !== undefined && entry.threadId !== id) continue;
      const ts = Number(entry.ts);
      clean[key] = {
        sessionId: entry.sessionId,
        ts: Number.isFinite(ts) ? ts : 0,
        ...(isRoot ? { rootId: id } : { threadId: id }),
        ...(typeof entry.rootId === 'string' && entry.rootId !== '' ? { rootId: entry.rootId } : {}),
        ...(typeof entry.threadId === 'string' && entry.threadId !== '' ? { threadId: entry.threadId } : {}),
      };
    }
    if (Object.keys(clean).length > 0) owners[chatId] = clean;
  }
  return owners;
}

/**
 * Remember that a topic belongs to a session. Returns false only when an existing
 * alias points at a different session; ownership is never silently overwritten.
 *
 * @param {object} state state.json contents
 * @param {{chatId: string, rootId?: string, threadId?: string, sessionId: string, ts?: number}} input
 */
export function recordTopicOwner(state, input) {
  const chatId = String(input?.chatId ?? '');
  const sessionId = String(input?.sessionId ?? '');
  const rootId = String(input?.rootId ?? '');
  const threadId = String(input?.threadId ?? '');
  const ts = Number.isFinite(input?.ts) ? input.ts : Date.now();
  if (chatId === '' || sessionId === '' || (rootId === '' && threadId === '')) return false;
  if (!isObject(state)) return false;
  if (!isObject(state.topicOwners)) state.topicOwners = {};
  const bucket = isObject(state.topicOwners[chatId]) ? state.topicOwners[chatId] : {};
  state.topicOwners[chatId] = bucket;

  const aliases = [];
  if (rootId !== '') aliases.push([rootKey(rootId), { rootId }]);
  if (threadId !== '') aliases.push([threadKey(threadId), { threadId }]);
  for (const [key, extra] of aliases) {
    const existing = bucket[key];
    if (existing !== undefined && existing.sessionId !== sessionId) return false;
  }
  for (const [key, extra] of aliases) {
    bucket[key] = {
      ...bucket[key],
      sessionId,
      ts,
      ...(rootId === '' ? {} : { rootId }),
      ...(threadId === '' ? {} : { threadId }),
      ...extra,
    };
  }
  pruneTopicOwners(state);
  return true;
}

/**
 * Find the session that owns this topic. Thread alias first, then the root message
 * id — both are required to be for this chat.
 *
 * @returns {{sessionId: string, rootId?: string, threadId?: string, ts: number}|null}
 */
export function lookupTopicOwner(state, input) {
  const chatId = String(input?.chatId ?? '');
  const bucket = state?.topicOwners?.[chatId];
  if (chatId === '' || !isObject(bucket)) return null;
  const threadId = String(input?.threadId ?? '');
  const rootId = String(input?.rootId ?? '');
  const found = (threadId !== '' ? bucket[threadKey(threadId)] : undefined)
    ?? (rootId !== '' ? bucket[rootKey(rootId)] : undefined);
  if (!isObject(found) || typeof found.sessionId !== 'string' || found.sessionId === '') return null;
  return { ...found };
}

/** Remove the ownership of the topic identified by these Feishu ids. */
export function forgetTopicOwner(state, input) {
  const bucket = state?.topicOwners?.[String(input?.chatId ?? '')];
  if (!isObject(bucket)) return false;
  let removed = false;
  for (const key of [rootKey(String(input?.rootId ?? '')), threadKey(String(input?.threadId ?? ''))]) {
    if (key.slice(2) === '') continue;
    if (bucket[key] !== undefined) {
      delete bucket[key];
      removed = true;
    }
  }
  return removed;
}

/** Keep the registry bounded by discarding the least recently refreshed aliases. */
export function pruneTopicOwners(state, limit = MAX_TOPIC_OWNERS) {
  const flat = [];
  for (const [chatId, bucket] of Object.entries(state?.topicOwners ?? {})) {
    for (const [key, entry] of Object.entries(bucket)) {
      flat.push({ chatId, key, ts: Number.isFinite(entry?.ts) ? entry.ts : 0 });
    }
  }
  if (flat.length <= limit) return 0;
  flat.sort((a, b) => a.ts - b.ts);
  let removed = 0;
  for (const row of flat.slice(0, flat.length - limit)) {
    delete state.topicOwners[row.chatId][row.key];
    removed += 1;
  }
  for (const [chatId, bucket] of Object.entries(state.topicOwners)) {
    if (Object.keys(bucket).length === 0) delete state.topicOwners[chatId];
  }
  return removed;
}

/**
 * Existing installations already have `topicRoots`. Seed durable ownership from them
 * without changing ids or sending anything; new inbound code can then resolve topics
 * created before this registry existed.
 */
export function seedTopicOwnersFromRoots(state) {
  if (!isObject(state?.topicRoots) || !isObject(state)) return 0;
  let added = 0;
  for (const [key, entry] of Object.entries(state.topicRoots)) {
    if (!isObject(entry) || typeof entry.rootId !== 'string' || entry.rootId === '') continue;
    const separator = key.lastIndexOf('|');
    if (separator <= 0) continue;
    const chatId = key.slice(0, separator);
    const sessionId = key.slice(separator + 1);
    if (sessionId === '') continue;
    const before = lookupTopicOwner(state, { chatId, rootId: entry.rootId });
    if (before !== null && before.sessionId === sessionId) continue;
    if (recordTopicOwner(state, {
      chatId,
      rootId: entry.rootId,
      sessionId,
      ts: Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : 0,
    })) added += 1;
  }
  return added;
}

/**
 * Apply explicit, operator-approved repairs to existing topic bindings.
 *
 * This is for damage already written by an older runtime, not for normal routing:
 * a caller must name the topic, root, old session and replacement session. The
 * operation only touches that exact binding, and refuses if a newer automatic or
 * manual choice has changed it to something other than the named old/target session.
 * Repeating the same repair returns zero changes.
 *
 * @param {object} state state.json contents
 * @param {{chatId: string, threadId: string, rootId: string, fromSessionId: string,
 *          toSessionId: string, ts?: number}[]} repairs
 * @param {number} [now]
 * @returns {number} number of fields changed
 */
export function applyTopicRepairs(state, repairs, now = Date.now()) {
  if (!isObject(state) || !Array.isArray(repairs)) return 0;
  let changed = 0;
  for (const repair of repairs) {
    if (!isObject(repair)) continue;
    const chatId = String(repair.chatId ?? '');
    const threadId = String(repair.threadId ?? '');
    const rootId = String(repair.rootId ?? '');
    const fromSessionId = String(repair.fromSessionId ?? '');
    const toSessionId = String(repair.toSessionId ?? '');
    if (chatId === '' || threadId === '' || rootId === ''
      || fromSessionId === '' || toSessionId === '' || fromSessionId === toSessionId) continue;
    if (!isObject(state.routing) || !Array.isArray(state.routing.bindings)) continue;
    const binding = state.routing.bindings.find((entry) => (
      entry.chatId === chatId && entry.topicId === threadId
    ));
    if (binding === undefined) continue;
    if (binding.sessionId !== fromSessionId && binding.sessionId !== toSessionId) continue;

    const bucket = isObject(state.topicOwners?.[chatId]) ? state.topicOwners[chatId] : null;
    const aliases = [[`r:${rootId}`, { rootId }], [`t:${threadId}`, { threadId }]];
    if (bucket !== null && aliases.some(([key]) => {
      const owner = bucket[key];
      return owner !== undefined
        && owner.sessionId !== fromSessionId
        && owner.sessionId !== toSessionId;
    })) continue;
    const at = Number.isFinite(repair.ts) ? repair.ts : now;

    if (binding.sessionId !== toSessionId) {
      binding.sessionId = toSessionId;
      changed += 1;
    }
    if (!isObject(state.topicOwners)) state.topicOwners = {};
    if (!isObject(state.topicOwners[chatId])) state.topicOwners[chatId] = {};
    const owners = state.topicOwners[chatId];
    for (const [key, extra] of aliases) {
      const existing = owners[key];
      if (existing?.sessionId === toSessionId
        && existing.rootId === rootId && existing.threadId === threadId) continue;
      owners[key] = { ...(existing ?? {}), sessionId: toSessionId, ts: at, rootId, threadId, ...extra };
      changed += 1;
    }

    if (!isObject(state.topicRoots)) state.topicRoots = {};
    const keep = `${chatId}|${toSessionId}`;
    for (const [key, entry] of Object.entries(state.topicRoots)) {
      if (key !== keep && entry?.rootId === rootId) {
        delete state.topicRoots[key];
        changed += 1;
      }
    }
    if (state.topicRoots[keep]?.rootId !== rootId) {
      state.topicRoots[keep] = { ...(state.topicRoots[keep] ?? {}), rootId, ts: at, titled: false };
      changed += 1;
    }
  }
  return changed;
}

/**
 * Detach explicitly named topics which were assigned by the old top-level-message
 * behaviour, and discard that behaviour's automatic chat-level session. These are
 * maintenance actions from an operator, not a heuristic applied at runtime.
 */
export function applyTopicCleanup(state, actions, now = Date.now()) {
  if (!isObject(state) || !Array.isArray(actions)) return 0;
  let changed = 0;
  for (const action of actions) {
    if (!isObject(action)) continue;
    const chatId = String(action.chatId ?? '');
    if (chatId === '') continue;
    if (action.action === 'detach-topic') {
      const threadId = String(action.threadId ?? '');
      const rootId = String(action.rootId ?? '');
      const bucket = state.topicOwners?.[chatId];
      for (const key of [`t:${threadId}`, `r:${rootId}`]) {
        if (key.length > 2 && isObject(bucket) && bucket[key] !== undefined) {
          delete bucket[key];
          changed += 1;
        }
      }
      if (threadId !== '' && Array.isArray(state.routing?.bindings)) {
        const before = state.routing.bindings.length;
        state.routing.bindings = state.routing.bindings.filter((entry) => !(
          entry.chatId === chatId && entry.topicId === threadId
        ));
        changed += before - state.routing.bindings.length;
      }
      if (rootId !== '' && isObject(state.topicRoots)) {
        for (const [key, entry] of Object.entries(state.topicRoots)) {
          if (key.startsWith(`${chatId}|`) && entry?.rootId === rootId) {
            delete state.topicRoots[key];
            changed += 1;
          }
        }
      }
    } else if (action.action === 'clear-chat-session') {
      const binding = (state.routing?.bindings ?? []).find((entry) => (
        entry.chatId === chatId && entry.topicId === null
      ));
      const expected = String(action.expectedSessionId ?? '');
      if (binding !== undefined && binding.sessionId !== null
        && (expected === '' || binding.sessionId === expected)) {
        binding.sessionId = null;
        binding.explicit = false;
        changed += 1;
      }
    }
  }
  return changed;
}
