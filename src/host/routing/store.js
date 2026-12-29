/**
 * Chat ↔ workspace ↔ session routing.
 *
 * Replaces v1's `workspace_bindings.json` handling. Two behaviours are deliberate
 * corrections of v1 rather than ports:
 *
 * 1. **Workspace-first desktop routing.** v1 sent an interaction raised by a
 *    desktop session to "the chat that most recently talked to this agent". With
 *    several workspaces sharing one host that delivers a card into an unrelated
 *    group. Here the session's workspace decides, and a session whose workspace has
 *    no binding resolves to *nothing* — refusing to deliver is correct when the
 *    alternative is delivering to a stranger.
 *
 * 2. **No implicit bindings.** Resolution never creates state. A silent write on a
 *    read path is how v1 ended up with 37 topic bindings nobody asked for.
 */

const SCHEMA_VERSION = 2;

/**
 * @typedef {{chatId: string, topicId: string|null, workspaceId: string,
 *            sessionId: string|null, boundAt: number}} Binding
 * @typedef {{id: string, path: string, sessionIds: string[]}} WorkspaceEntry
 */

function emptyState() {
  return { version: SCHEMA_VERSION, workspaces: [], bindings: [] };
}

/** A topic-level key wins over the chat-level one; both are (chatId, topicId). */
function sameKey(a, b) {
  return a.chatId === b.chatId && (a.topicId ?? null) === (b.topicId ?? null);
}

/** How specific a binding is: a topic binding beats a chat-level binding. */
function specificity(binding) {
  return binding.topicId ? 1 : 0;
}

/**
 * Validate and normalise a persisted blob.
 *
 * Rejecting bad state loudly at load time is better than filtering it silently:
 * a corrupted binding that resolves to the wrong workspace sends private cards to
 * the wrong group, and nobody would ever notice.
 *
 * @param {unknown} raw
 * @returns {{version: number, workspaces: WorkspaceEntry[], bindings: Binding[]}}
 */
export function validateState(raw) {
  if (raw === null || typeof raw !== 'object') throw new Error('routing: state must be an object');
  if (raw.version !== SCHEMA_VERSION) {
    throw new Error(`routing: unsupported schema version ${String(raw.version)} (want ${SCHEMA_VERSION})`);
  }
  if (!Array.isArray(raw.workspaces)) throw new Error('routing: workspaces must be an array');
  if (!Array.isArray(raw.bindings)) throw new Error('routing: bindings must be an array');

  const workspaces = raw.workspaces.map((entry, index) => {
    if (typeof entry?.id !== 'string' || entry.id === '') {
      throw new Error(`routing: workspace ${index} has no id`);
    }
    if (typeof entry.path !== 'string') throw new Error(`routing: workspace ${entry.id} has no path`);
    const sessionIds = Array.isArray(entry.sessionIds) ? entry.sessionIds : [];
    for (const sessionId of sessionIds) {
      if (typeof sessionId !== 'string') throw new Error(`routing: workspace ${entry.id} has a non-string session id`);
    }
    return { id: entry.id, path: entry.path, sessionIds: [...sessionIds] };
  });

  const bindings = raw.bindings.map((entry, index) => {
    if (typeof entry?.chatId !== 'string' || entry.chatId === '') {
      throw new Error(`routing: binding ${index} has no chat id`);
    }
    if (typeof entry.workspaceId !== 'string' || entry.workspaceId === '') {
      throw new Error(`routing: binding ${index} has no workspace id`);
    }
    const topicId = entry.topicId === undefined ? null : entry.topicId;
    if (topicId !== null && typeof topicId !== 'string') {
      throw new Error(`routing: binding ${index} has a non-string topic id`);
    }
    const sessionId = entry.sessionId === undefined ? null : entry.sessionId;
    if (sessionId !== null && typeof sessionId !== 'string') {
      throw new Error(`routing: binding ${index} has a non-string session id`);
    }
    const boundAt = Number.isFinite(entry.boundAt) ? entry.boundAt : 0;
    return { chatId: entry.chatId, topicId, workspaceId: entry.workspaceId, sessionId, boundAt, explicit: entry.explicit === true };
  });

  // Duplicate keys would make resolution order-dependent.
  for (let i = 0; i < bindings.length; i += 1) {
    for (let j = i + 1; j < bindings.length; j += 1) {
      if (sameKey(bindings[i], bindings[j])) {
        throw new Error(`routing: duplicate binding for chat ${bindings[i].chatId}`);
      }
    }
  }
  return { version: SCHEMA_VERSION, workspaces, bindings };
}

/**
 * @param {object} [options]
 * @param {object} [options.state] previously validated state
 * @param {() => number} [options.now]
 */
export function createRoutingStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const state = options.state ? validateState(options.state) : emptyState();

  const findWorkspace = (workspaceId) => state.workspaces.find((entry) => entry.id === workspaceId);

  // Kept as a local function rather than `this.…` so the store survives being
  // destructured (`const { resolveDeliveryForSession } = store`).
  const workspaceOfSession = (sessionId) => {
    for (const workspace of state.workspaces) {
      if (workspace.sessionIds.includes(sessionId)) {
        return { ...workspace, sessionIds: [...workspace.sessionIds] };
      }
    }
    return null;
  };

  return {
    /** Deep copy, safe to persist or hand to a caller. */
    snapshot() {
      return {
        version: state.version,
        workspaces: state.workspaces.map((entry) => ({ ...entry, sessionIds: [...entry.sessionIds] })),
        bindings: state.bindings.map((entry) => ({ ...entry })),
      };
    },

    /**
     * Bind a chat (or one topic of it) to a workspace.
     * Re-binding the same key moves it; it never creates a second row.
     */
    bind(chatId, topicId, workspaceId) {
      if (!chatId) throw new Error('routing: bind needs a chat id');
      if (!workspaceId) throw new Error('routing: bind needs a workspace id');
      const key = { chatId, topicId: topicId ?? null };
      const existing = state.bindings.find((entry) => sameKey(entry, key));
      if (existing) {
        existing.workspaceId = workspaceId;
        existing.boundAt = now();
        existing.explicit = false;
        return { ...existing };
      }
      const binding = { chatId, topicId: topicId ?? null, workspaceId, sessionId: null, boundAt: now(), explicit: false };
      state.bindings.push(binding);
      return { ...binding };
    },

    /** Remove one binding. Returns whether anything was removed. */
    unbind(chatId, topicId) {
      const index = state.bindings.findIndex((entry) => sameKey(entry, { chatId, topicId: topicId ?? null }));
      if (index === -1) return false;
      state.bindings.splice(index, 1);
      return true;
    },

    /**
     * Resolve a chat/topic to its binding.
     *
     * A topic binding always wins over the chat-level default. Returns null when
     * nothing is bound — never a guess.
     */
    resolve(chatId, topicId) {
      const topicKey = { chatId, topicId: topicId ?? null };
      const topicBinding = state.bindings.find((entry) => sameKey(entry, topicKey));
      if (topicBinding) return { ...topicBinding };
      const chatBinding = state.bindings.find((entry) => sameKey(entry, { chatId, topicId: null }));
      return chatBinding ? { ...chatBinding } : null;
    },

    /**
     * Resolve only a binding made for this exact conversation.
     *
     * A topic message must be able to tell "the user explicitly bound this topic"
     * from "this is merely the group's default". The old `resolve()` could not, so
     * a lookup miss silently borrowed the group's DSH session.
     */
    resolveExact(chatId, topicId) {
      const exact = state.bindings.find((entry) => sameKey(entry, { chatId, topicId: topicId ?? null }));
      return exact ? { ...exact } : null;
    },

    /**
     * Record which session a bound conversation currently drives.
     *
     * Exact only. A topic must have its own row before it can own a session; writing
     * the group's default here is what sent one topic's text into another topic's DSH
     * conversation. Callers establishing a new topic create that row first.
     */
    bindSession(chatId, topicId, sessionId) {
      const topicKey = { chatId, topicId: topicId ?? null };
      const binding = state.bindings.find((entry) => sameKey(entry, topicKey));
      if (binding === undefined) throw new Error(`routing: no binding for chat ${chatId}`);
      binding.sessionId = sessionId;
      binding.explicit = false;
      return { ...binding };
    },

    /** `/switch` is a user's choice; keep it distinct from sessions assigned automatically. */
    selectSession(chatId, topicId, sessionId) {
      const topicKey = { chatId, topicId: topicId ?? null };
      const binding = state.bindings.find((entry) => sameKey(entry, topicKey));
      if (binding === undefined) throw new Error(`routing: no binding for chat ${chatId}`);
      binding.sessionId = sessionId;
      binding.explicit = true;
      return { ...binding };
    },

    /**
     * Forget which session an exact conversation drives, keeping its workspace row.
     * `/new` uses this so the next message creates a session even though the binding
     * used to remember the previous one.
     */
    clearSession(chatId, topicId) {
      const binding = state.bindings.find((entry) => sameKey(entry, { chatId, topicId: topicId ?? null }));
      if (binding === undefined) return false;
      binding.sessionId = null;
      binding.explicit = false;
      return true;
    },

    /**
     * Record a workspace's directory without adding a session to it.
     *
     * The bind command learns the path from the user and the id from the host; the
     * first session created there needs that path to hand to `session/create`, so it
     * has to be remembered at bind time rather than inferred later.
     */
    registerWorkspace(workspaceId, path) {
      if (!workspaceId) throw new Error('routing: registerWorkspace needs a workspace id');
      let workspace = findWorkspace(workspaceId);
      if (workspace === undefined) {
        workspace = { id: workspaceId, path: path ?? '', sessionIds: [] };
        state.workspaces.push(workspace);
      } else if (path) {
        workspace.path = path;
      }
      return { ...workspace, sessionIds: [...workspace.sessionIds] };
    },

    /** Register a session in a workspace (creating the workspace row on first use). */
    addSession(workspaceId, path, sessionId) {
      if (!workspaceId) throw new Error('routing: addSession needs a workspace id');
      let workspace = findWorkspace(workspaceId);
      if (workspace === undefined) {
        workspace = { id: workspaceId, path: path ?? '', sessionIds: [] };
        state.workspaces.push(workspace);
      }
      if (path && !workspace.path) workspace.path = path;
      if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId);
      return { ...workspace, sessionIds: [...workspace.sessionIds] };
    },

    /** Drop a session from its workspace. Returns whether it was there. */
    removeSession(workspaceId, sessionId) {
      const workspace = findWorkspace(workspaceId);
      if (workspace === undefined) return false;
      const index = workspace.sessionIds.indexOf(sessionId);
      if (index === -1) return false;
      workspace.sessionIds.splice(index, 1);
      for (const binding of state.bindings) {
        if (binding.sessionId === sessionId) binding.sessionId = null;
      }
      return true;
    },

    /** The workspace a session belongs to, or null. */
    workspaceOfSession,

    /**
     * Where should an interaction raised by this session be delivered?
     *
     * Workspace-first, as described in the header comment. Among the bindings that
     * target the session's workspace, the most specific (topic over chat) and then
     * the most recently bound wins — deterministic, and confined to one workspace.
     *
     * @returns {{chatId: string, topicId: string|null, workspaceId: string} | null}
     */
    resolveDeliveryForSession(sessionId) {
      const workspace = workspaceOfSession(sessionId);
      if (workspace === null) return null;
      const inWorkspace = state.bindings.filter((entry) => entry.workspaceId === workspace.id);
      // A session can be explicitly attached to several conversations. Prefer the
      // bindings that actually name this session; only otherwise fall back to the
      // workspace's unowned/group conversations (desktop sessions have no Feishu row).
      const owned = inWorkspace.filter((entry) => entry.sessionId === sessionId);
      const candidates = owned.length > 0 ? owned : inWorkspace;
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => (
        specificity(b) - specificity(a) || (b.boundAt ?? 0) - (a.boundAt ?? 0)
      ));
      const chosen = candidates[0];
      return { chatId: chosen.chatId, topicId: chosen.topicId, workspaceId: chosen.workspaceId };
    },

    /** Every binding, for the settings page. */
    bindings() {
      return state.bindings.map((entry) => ({ ...entry }));
    },

    /** Every workspace, for the settings page. */
    workspaces() {
      return state.workspaces.map((entry) => ({ ...entry, sessionIds: [...entry.sessionIds] }));
    },
  };
}

export { SCHEMA_VERSION };
