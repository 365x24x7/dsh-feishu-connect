/**
 * Workspace → Feishu group → per-session topic.
 *
 * This is v1's `group_qa` (桌面钩子 `claude_notify.py`, 补丁 33c/35/36/37) rebuilt
 * inside the plugin. In v1 it was the only way a desktop-originated approval ever
 * reached Feishu, and the reason users saw one group per workspace with one topic per
 * session. v2 shipped without it: the bridge only looked at bindings and then at
 * "the most recently used chat", and cards always went to the chat's main timeline.
 *
 * v1's rules, kept because they are what the user experienced:
 *
 *  1. A workspace keeps **one** group. Resolution is cache → binding → create, and a
 *     group that this code created never expires from the cache (nothing backs it).
 *  2. Creating uses the **workspace directory name** as the group name, tries to make
 *     the **user** the owner (`owner_id`) and retries with the bot as owner if refused,
 *     then writes the workspace binding immediately so the group is not an orphan that
 *     routes nowhere.
 *  3. Every session gets its **own topic** inside that group (root message = the session
 *     title), cached for 24 h, so two sessions in one workspace never collide and a bare
 *     reply inside a topic is unambiguous.
 *  4. Anything that fails (no `im:chat`, a dissolved group, a refusal) returns `null`
 *     and the caller falls back — this path must never block an approval.
 *
 * Two deliberate differences from v1:
 *  - The cache is keyed by **workspace id**, not by directory path. v1 only had paths;
 *    v2 knows the id, and it survives a folder being renamed.
 *  - Group creation is **explicitly switchable** (`behaviour.groupCreate`, default on)
 *    because creating a real group in someone's Feishu is a side effect worth a switch.
 */

import { SESSION_TOPIC_TTL_MS } from '../storage/state.js';
import { recordTopicOwner } from '../routing/topics.js';

/** v1's announcement, posted once when a group is created. */
export const GROUP_ANNOUNCEMENT = '📌 本群是对应工作区的飞书会话群：在群里发消息即恢复/继续对应 DSH 工作区的会话。';

/** Last path segment, tolerating both separators. Empty when the path is unusable. */
export function workspaceName(path) {
  const text = typeof path === 'string' ? path.trim() : '';
  if (text === '') return '';
  const parts = text.split(/[\\/]+/).filter((part) => part !== '');
  return parts.length === 0 ? '' : parts[parts.length - 1];
}

/**
 * @param {object} options
 * @param {object} options.rest Feishu REST client
 * @param {object} options.routing the routing store (bindings + workspaces)
 * @param {object} options.stateStore state.json handle (`state`, `scheduleSave`)
 * @param {() => boolean} [options.enabled] group_qa master switch
 * @param {() => boolean} [options.createGroup] auto-create switch
 * @param {() => string} [options.ownerOpenId] the user to put in a new group
 * @param {(sessionId: string) => object|null} [options.lookupWorkspace] session → workspace
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 */
export function createGroupRouter(options = {}) {
  const rest = options.rest;
  const routing = options.routing;
  const stateStore = options.stateStore;
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const enabled = typeof options.enabled === 'function' ? options.enabled : () => true;
  const createGroup = typeof options.createGroup === 'function' ? options.createGroup : () => true;
  const ownerOpenId = typeof options.ownerOpenId === 'function' ? options.ownerOpenId : () => '';
  const lookupWorkspace = typeof options.lookupWorkspace === 'function'
    ? options.lookupWorkspace
    : (sessionId) => routing?.workspaceOfSession?.(sessionId) ?? null;

  const state = stateStore?.state ?? { desktopSessions: {}, groupCache: {}, topicRoots: {}, badChats: {} };
  const save = () => stateStore?.scheduleSave?.();

  /** One creation per workspace at a time; concurrent sessions must not make two groups. */
  const creating = new Map();

  function isBad(chatId) {
    return chatId !== '' && state.badChats?.[chatId] !== undefined;
  }

  /** Remember a group that no longer works, so it is not retried on every card. */
  function noteBad(chatId, error) {
    if (chatId === '') return;
    state.badChats[chatId] = { ts: now(), error: String(error?.message ?? error ?? '') };
    save();
  }

  /**
   * The workspace a session belongs to.
   *
   * The lookup may be asynchronous: a session the desktop created is not in our own
   * store, so the host's workspace registry (which carries `sessionIds`) is the only
   * place that knows which folder it was opened in.
   */
  async function workspaceFor(sessionId) {
    if (sessionId === '') return null;
    let found = null;
    try {
      found = await lookupWorkspace(sessionId);
    } catch (error) {
      logger.warn?.(`group-router: workspace lookup failed: ${error?.message ?? error}`);
    }
    if (found !== null && found !== undefined && found.id !== undefined) return found;
    const registered = routing.workspaces().find((entry) => entry.sessionIds.includes(sessionId));
    return registered ?? null;
  }

  /** The group already known for this workspace, or null. */
  function cachedGroup(workspaceId) {
    const cached = state.groupCache?.[workspaceId];
    if (cached === undefined) return null;
    if (isBad(cached.chatId)) return null;
    // A created group has no binding behind it and never expires; a bound one is
    // re-resolved after its TTL in case the user moved the binding.
    if (!cached.created && now() - cached.ts >= 10 * 60 * 1000) return null;
    return cached.chatId;
  }

  /** The group this plugin CREATED for the workspace, or null. */
  function createdGroup(workspaceId) {
    const cached = state.groupCache?.[workspaceId];
    if (cached === undefined || cached.created !== true) return null;
    if (isBad(cached.chatId)) return null;
    return cached.chatId;
  }

  /** The group bound to this workspace, or null. */
  function boundGroup(workspaceId) {
    const candidates = routing.bindings().filter((entry) => (
      entry.workspaceId === workspaceId && entry.chatId !== '' && !isBad(entry.chatId)
    ));
    if (candidates.length === 0) return null;
    // Chat-level first (a topic binding of some other session must not capture every
    // card in the group), then the freshest.
    candidates.sort((a, b) => (
      (a.topicId === null ? 0 : 1) - (b.topicId === null ? 0 : 1) || (b.boundAt ?? 0) - (a.boundAt ?? 0)
    ));
    return candidates[0].chatId;
  }

  /** `D:\work\cc-work` and `D:/work/cc-work` are the same folder. */
  function samePath(left, right) {
    const normalize = (value) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const a = normalize(left);
    const b = normalize(right);
    return a !== '' && a === b;
  }

  /**
   * The chat this **session** was last used in.
   *
   * The most precise answer there is: the user already talked to this session in that chat,
   * so its cards belong there — ahead of anything workspace-shaped.
   */
  function sessionChat(sessionId) {
    if (sessionId === '') return null;
    const candidates = routing.bindings().filter((entry) => (
      entry.sessionId === sessionId && entry.chatId !== '' && !isBad(entry.chatId)
    ));
    if (candidates.length === 0) return null;
    // A topic binding names the exact place; fall back to the chat-level one.
    candidates.sort((a, b) => ((b.topicId === null ? 0 : 1) - (a.topicId === null ? 0 : 1)));
    return candidates[0];
  }

  /** Is this chat one the plugin opened for itself (rather than one the user bound)? */
  function pluginCreated(chatId) {
    if (chatId === '') return false;
    for (const entry of Object.values(state.groupCache ?? {})) {
      if (entry?.created === true && entry.chatId === chatId) return true;
    }
    return false;
  }

  /**
   * A group the user bound, matched by workspace id and then by **path**.
   *
   * The path match matters on upgrade: the same folder can be registered under two ids
   * (an older binding and a fresh `workspace/create`), and without it the plugin creates a
   * second group for a workspace the user already has a group for.
   *
   * Groups the plugin created are **excluded**. Creation binds the group, so they look like
   * user bindings — but they are not where the person talks, and using them as the
   * destination is exactly how a completion notice ended up in an empty group nobody was
   * looking at.
   */
  function userGroupFor(workspace) {
    if (workspace === null || workspace === undefined || workspace.id === undefined) return null;
    const userBound = (workspaceId) => {
      const candidates = routing.bindings().filter((entry) => (
        entry.workspaceId === workspaceId
        && entry.chatId !== ''
        && !isBad(entry.chatId)
        && !pluginCreated(entry.chatId)
      ));
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => (
        (a.topicId === null ? 0 : 1) - (b.topicId === null ? 0 : 1) || (b.boundAt ?? 0) - (a.boundAt ?? 0)
      ));
      return candidates[0].chatId;
    };

    const direct = userBound(workspace.id);
    if (direct !== null) return direct;
    const path = String(workspace.path ?? '');
    if (path === '') return null;
    for (const entry of routing.workspaces()) {
      if (entry.id === workspace.id || !samePath(entry.path, path)) continue;
      const hit = userBound(entry.id);
      if (hit !== null) return hit;
    }
    return null;
  }

  function remember(workspaceId, chatId, created) {
    state.groupCache[workspaceId] = { chatId, created, ts: now() };
    save();
  }

  async function createGroupFor(workspace, owner) {
    const name = workspaceName(workspace?.path) || 'DSH 会话';
    const description = `DSH 工作区 ${workspace?.path ?? ''}`.trim();
    let created = null;
    if (owner !== '') {
      try {
        // v1: the user as owner first — a group the user owns is theirs to manage.
        created = await rest.createChat({ name, description, ownerId: owner });
        if (created.chatId === '') created = null;
      } catch (error) {
        logger.warn?.(`group-router: create with owner_id refused: ${error?.message ?? error}`);
        created = null;
      }
    }
    if (created === null) {
      created = await rest.createChat({
        name,
        description,
        ...(owner === '' ? {} : { memberOpenIds: [owner] }),
      });
      if (owner !== '') {
        logger.warn?.('group-router: group created with the bot as owner (user could not be set as owner)');
      }
    }
    if (created.chatId === '') throw new Error('createChat returned no chat id');

    // Before anything else can fail: remember the group and bind it, or a crash here
    // leaves a group that routes nowhere. v1's patch 36 exists for exactly this.
    remember(workspace.id, created.chatId, true);
    try {
      routing.bind(created.chatId, null, workspace.id);
    } catch (error) {
      logger.warn?.(`group-router: could not bind the new group: ${error?.message ?? error}`);
    }
    try {
      await rest.sendText(created.chatId, GROUP_ANNOUNCEMENT);
    } catch (error) {
      logger.warn?.(`group-router: announcement failed: ${error?.message ?? error}`);
    }
    logger.info?.(`group-router: created group ${created.chatId} (${created.name}) for ${workspace.path}`);
    return created.chatId;
  }

  /**
   * Any group that already exists for this workspace, whichever way it came to be:
   * the one the user bound first, then one this plugin created or cached earlier.
   *
   * The 2026-11-30 report (「所有的都会转移到 dshswitch 上」) traced to the
   * `create: false` lookup only honouring user bindings: a workspace whose group this
   * plugin had created looked group-less, so the bridge fell through to the chat the
   * user most recently wrote in — for every workspace at once. 「Do not create」 must
   * mean exactly that, never 「ignore what already exists」.
   */
  function knownGroupFor(workspace) {
    if (workspace === null || workspace === undefined || workspace.id === undefined) return null;
    const bound = userGroupFor(workspace);
    if (bound !== null) {
      remember(workspace.id, bound, false);
      return bound;
    }
    const boundCache = cachedGroup(workspace.id);
    if (boundCache !== null && createdGroup(workspace.id) === null) return boundCache;
    return createdGroup(workspace.id);
  }

  /**
   * The group a workspace already has: bound by the user first, then one this plugin
   * created earlier. `null` means 「nothing yet」 — the caller decides whether to create.
   */
  function existingGroupFor(workspace) {
    return knownGroupFor(workspace);
  }

  /**
   * The group for a workspace, creating it when allowed. Resolves to '' on failure.
   *
   * Creation is the **last** resort: a group this plugin opens is a side effect the user
   * did not ask for, and using one as the destination before asking is how notices ended
   * up in empty groups of their own.
   */
  async function groupFor(workspace) {
    if (workspace === null || workspace === undefined || workspace.id === undefined) return '';
    const existing = existingGroupFor(workspace);
    if (existing !== null) return existing;

    const own = createdGroup(workspace.id);
    if (own !== null) return own;

    if (createGroup() !== true) return '';

    // Concurrent cards from two sessions in the same workspace: one creation, both wait.
    const inFlight = creating.get(workspace.id);
    if (inFlight !== undefined) return inFlight;
    const attempt = (async () => {
      // Re-check inside the lock — another card may have created it while we queued.
      const raced = createdGroup(workspace.id);
      if (raced !== null) return raced;
      try {
        return await createGroupFor(workspace, String(ownerOpenId() ?? ''));
      } catch (error) {
        logger.warn?.(`group-router: create group failed for ${workspace.path}: ${error?.message ?? error}`);
        return '';
      }
    })();
    creating.set(workspace.id, attempt);
    try {
      return await attempt;
    } finally {
      creating.delete(workspace.id);
    }
  }

  /**
   * The usable part of a session id for a generated heading.
   *
   * v1's fallback cut the raw id to 8 characters, which worked for Claude Code's
   * UUIDs. DSH ids look like `session-12345678-1234-…`, so the cut produced the literal
   * `session-` — the 「cc-work 会话 session-：」 root the 2026-12-09 report quoted.
   * Only the prefix is dropped; the rest of the id is cut exactly as before, so an id
   * is never rewritten beyond what the heading needs (stripping inner punctuation here
   * turned `s-desktop` into `sdesktop`, which is not the session's name).
   */
  function shortSessionId(sessionId) {
    const raw = String(sessionId ?? '');
    const bare = raw.replace(/^session-/i, '');
    return (bare === '' ? raw : bare).slice(0, 8);
  }

  /** The session's own topic root inside the group, creating it on first use. */
  async function topicFor(chatId, sessionId, title, path) {
    if (chatId === '' || sessionId === '') return null;
    const key = `${chatId}|${sessionId}`;
    const cached = state.topicRoots?.[key];
    if (cached !== undefined && now() - cached.ts < SESSION_TOPIC_TTL_MS) return cached.rootId;

    // The root message IS the topic heading; cards are replies inside it. The title
    // comes from the session's projection (the bridge resolves it); the generated
    // form is only for a session the host has not titled yet.
    const titled = String(title ?? '').trim() !== '';
    const heading = String(title ?? '').trim()
      || `${workspaceName(path) || 'DSH'} 会话 ${shortSessionId(sessionId)}`;
    try {
      const sent = await rest.sendText(chatId, heading);
      if (sent.messageId === '') return null;
      state.topicRoots[key] = { rootId: sent.messageId, ts: now(), title: heading, titled };
      // The root message is the durable handle Feishu puts on every later answer in
      // this topic (`root_id`). The cache above may rotate after 24 h; ownership must not.
      recordTopicOwner(state, {
        chatId,
        rootId: sent.messageId,
        sessionId,
        ts: now(),
      });
      save();
      logger.info?.(`group-router: topic root ${titled ? 'titled' : 'generated'} in ${chatId}`, { sessionId });
      return sent.messageId;
    } catch (error) {
      logger.warn?.(`group-router: topic root failed in ${chatId}: ${error?.message ?? error}`);
      return null;
    }
  }

  return {
    /** Whether the feature is on at all (the bridge falls back when it is not). */
    enabled,

    /** The workspace a session belongs to, for diagnostics. */
    workspaceFor,

    /**
     * Where this session's cards belong.
     *
     * @param {{sessionId: string, title?: string}} request
     * @returns {Promise<{chatId: string, rootId: string|null, workspaceId: string, path: string,
     *                    source: 'cache'|'binding'|'created'|'topic'} | null>}
     */
    async resolveChannel({ sessionId, title = '', create = true }) {
      if (enabled() !== true) return null;

      // A session the user already used in a chat belongs to that chat — this is the most
      // precise answer and it comes before anything workspace-shaped.
      const ownChat = sessionChat(sessionId);
      if (ownChat !== null) {
        const rootId = await topicFor(ownChat.chatId, sessionId, title, ownChat.workspaceId);
        return {
          chatId: ownChat.chatId,
          rootId,
          workspaceId: ownChat.workspaceId ?? '',
          path: '',
          source: rootId === null ? 'binding' : 'topic',
        };
      }

      const workspace = await workspaceFor(sessionId);
      if (workspace === null) return null;

      if (create === false) {
        // Only groups that already exist — bound by the user OR opened by this plugin
        // earlier. Not creating is the whole point of the flag; pretending an existing
        // group does not exist is how every workspace's cards ended up in one chat.
        const existing = knownGroupFor(workspace);
        if (existing === null) return null;
        const rootId = await topicFor(existing, sessionId, title, workspace.path);
        return {
          chatId: existing,
          rootId,
          workspaceId: workspace.id,
          path: workspace.path ?? '',
          source: rootId === null ? (createdGroup(workspace.id) === existing ? 'created' : 'binding') : 'topic',
        };
      }

      const chatId = await groupFor(workspace);
      if (chatId === '') return null;

      const source = createdGroup(workspace.id) === chatId ? 'created' : 'binding';
      const rootId = await topicFor(chatId, sessionId, title, workspace.path);
      return {
        chatId,
        rootId,
        workspaceId: workspace.id,
        path: workspace.path ?? '',
        source: rootId === null ? source : 'topic',
      };
    },

    /** Called by the bridge when a send to a group fails permanently. */
    noteBad,

    /** Is this group already known to be dead? */
    isBad,

    /** The group this workspace resolves to right now, without creating one. */
    peek(workspaceId) {
      return cachedGroup(workspaceId) ?? boundGroup(workspaceId) ?? '';
    },

    /** Drop a cached group (used by `/unbind` and by the settings page). */
    forgetWorkspace(workspaceId) {
      if (state.groupCache?.[workspaceId] === undefined) return false;
      delete state.groupCache[workspaceId];
      save();
      return true;
    },
  };
}
