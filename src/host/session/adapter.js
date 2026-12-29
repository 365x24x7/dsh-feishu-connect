/**
 * DSH session adapter.
 *
 * Sits between the Feishu transport and the DSH host. It owns three things the
 * mapper deliberately does not: creating/resuming a session, streaming one
 * `session/follow` connection into engine events, and turning the host's session
 * list into something a person can read.
 *
 * The transport is injected as an `rpc(method, params)` function rather than
 * imported, for two reasons: the plugin must not depend on how the host exposes its
 * RPC surface, and every behaviour below then becomes testable offline against a
 * scripted fake. The method names and payload shapes are the ones v1 proved against
 * a real desktop (`agent/dsh/client.go`, `dsh.go`); they are recorded here rather
 * than re-derived.
 *
 * Deliberate v1 corrections:
 *
 *  - **`workspaceId` is preferred over `cwd`.** A `cwd`-only session is not a member
 *    of any Workspace, so it shows up as 「未分组」 in the desktop. v1.0.1 fixed this;
 *    the fallback stays only for a host that rejects the workspace form.
 *  - **`origin` is read in both shapes.** The desktop sends `"subagent"` or
 *    `{"kind":"subagent"}`; v1 assumed one, which made `session/list` fail to decode
 *    entirely and left `/list` permanently empty while every fake-host test passed.
 */

import { createFollowState, historyFromSnapshot, mapFollow } from './mapper.js';

/** Turn a `session/list` row into our own shape. */
function toSessionEntry(item) {
  return {
    id: item?.sessionId ?? '',
    title: item?.projections?.values?.title ?? '',
    dir: item?.cwd ?? '',
    updated: Number.isFinite(item?.updatedAt) ? Math.round(item.updatedAt) : 0,
    subagent: originKind(item?.origin) === 'subagent',
    blank: item?.blank === true,
  };
}

/**
 * Read the `origin` field. The desktop sends either a bare string or an object.
 * @param {unknown} raw
 */
export function originKind(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object' && typeof raw.kind === 'string') return raw.kind;
  return '';
}

/**
 * @param {object} options
 * @param {(method: string, params: object) => Promise<any>} options.rpc
 * @param {object} [options.logger]
 */
export function createSessionAdapter(options) {
  const rpc = options.rpc;
  if (typeof rpc !== 'function') throw new Error('session adapter needs an rpc function');
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };

  /** sessionId → { state, unsubscribe } */
  const following = new Map();

  return {
    /**
     * Create a session, preferring the workspace form so it lands in a group.
     *
     * @param {object} request
     * @param {string} [request.workspaceId]
     * @param {string} [request.cwd]
     * @param {string} [request.model]
     * @param {string} [request.reasoningEffort]
     * @returns {Promise<{sessionId: string, grouped: boolean}>}
     */
    async createSession(request = {}) {
      // `session/create` accepts only a location and a preset — a model passed here is
      // silently dropped by a strict host, so the model is applied afterwards through
      // `session/selectModel`, which is where v1's "model applies to new sessions" lives.
      const applyModel = async (sessionId) => {
        if (!request.model) return sessionId;
        const slash = String(request.model).indexOf('/');
        const provider = slash > 0 ? request.model.slice(0, slash) : '';
        const model = slash > 0 ? request.model.slice(slash + 1) : request.model;
        if (provider === '' || model === '') return sessionId;
        try {
          await rpc('session/selectModel', {
            sessionId,
            provider,
            model,
            ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
          });
        } catch (error) {
          // A model that cannot be applied must not lose the session: say so and keep going.
          logger.warn?.(`dsh: selectModel failed for ${request.model}: ${error?.message ?? error}`);
        }
        return sessionId;
      };

      if (request.workspaceId) {
        try {
          const created = await rpc('session/create', { workspaceId: request.workspaceId });
          const sessionId = created?.sessionId;
          if (typeof sessionId === 'string' && sessionId !== '') {
            await applyModel(sessionId);
            return { sessionId, grouped: true };
          }
          throw new Error('session/create returned no sessionId');
        } catch (error) {
          // Only fall back when the host rejected the workspace form; otherwise a
          // silent cwd fallback would look like success and produce 未分组 again.
          logger.warn?.(`dsh: workspace form rejected (${error?.message ?? error}); retrying with cwd`);
          if (!request.cwd) throw error;
        }
      }

      const created = await rpc('session/create', { cwd: request.cwd ?? '' });
      const sessionId = created?.sessionId;
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('dsh: session/create returned no sessionId');
      }
      await applyModel(sessionId);
      return { sessionId, grouped: false };
    },

    /**
     * Resolve a directory to its workspace id, creating the workspace if needed.
     * @param {string} path
     */
    async resolveWorkspace(path) {
      const created = await rpc('workspace/create', { path });
      const workspaceId = created?.workspaceId;
      if (typeof workspaceId !== 'string' || workspaceId === '') {
        throw new Error('dsh: workspace/create returned no workspaceId');
      }
      return workspaceId;
    },

    /**
     * Workspaces the desktop already knows about.
     *
     * workspace/list is a pseudo method: the wire protocol has no such call, so the
     * seam answers it from the registry. The picker needs it — a chat must be able to
     * bind by number instead of typing an absolute path.
     */
    async listWorkspaces() {
      const response = await rpc('workspace/list', {});
      const items = Array.isArray(response?.workspaces) ? response.workspaces : [];
      return items
        .filter((entry) => typeof entry?.path === 'string' && entry.path !== '')
        .map((entry) => ({
          workspaceId: String(entry.workspaceId ?? ''),
          path: entry.path,
          title: String(entry.title ?? ''),
          // Which sessions live in this workspace. The group router needs it to answer
          // 「this desktop session was opened in which folder?」 — the routing store only
          // knows the sessions we created ourselves.
          sessionIds: Array.isArray(entry.sessionIds) ? entry.sessionIds.map((id) => String(id)) : [],
        }));
    },

    /**
     * List sessions, newest first.

     *
     * Blank sessions (created but never prompted) are hidden: the desktop hides
     * them, and showing them here fills `/list` with rows that contain nothing.
     *
     * @param {object} [filter]
     * @param {boolean} [filter.includeBlank]
     * @param {boolean} [filter.includeSubagent]
     */
    async listSessions(filter = {}) {
      const response = await rpc('session/list', {});
      const items = Array.isArray(response?.items) ? response.items : [];
      return items
        .map(toSessionEntry)
        .filter((entry) => entry.id !== '')
        .filter((entry) => filter.includeBlank === true || entry.blank !== true)
        .filter((entry) => filter.includeSubagent === true || entry.subagent !== true)
        .sort((a, b) => b.updated - a.updated);
    },

    /**
     * Stream one session into engine events.
     *
     * The returned handle is idempotent on close: a caller may close it twice
     * (on switch and again on shutdown) without the second call throwing.
     *
     * @param {string} sessionId
     * @param {object} handlers
     * @param {(event: object) => void} handlers.onEvent one engine event
     * @param {(entries: object[]) => void} [handlers.onSnapshot] history on resume
     * @param {(error: Error) => void} [handlers.onError]
     * @param {(reason: string) => void} [handlers.onClose]
     */
    async followSession(sessionId, handlers) {
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('dsh: followSession needs a session id');
      }
      // One follow per session; re-following would duplicate every event.
      this.unfollowSession(sessionId);

      const state = createFollowState();
      let closed = false;
      let sawSnapshot = false;

      const stream = await rpc('session/follow', {
        request: {
          address: { kind: 'session', sessionId },
          assistantStream: true,
        },
      });

      const handle = {
        close() {
          if (closed) return;
          closed = true;
          following.delete(sessionId);
          try {
            stream?.close?.();
          } catch (error) {
            logger.warn?.(`dsh: closing follow failed: ${error?.message ?? error}`);
          }
        },
      };
      following.set(sessionId, { state, handle });

      const pump = async () => {
        try {
          for await (const yieldValue of stream) {
            if (closed) break;
            const { events, snapshot } = mapFollow(yieldValue, state);
            if (snapshot) {
              // A snapshot is the resume history, never live output.
              if (!sawSnapshot && typeof handlers.onSnapshot === 'function') {
                sawSnapshot = true;
                try {
                  handlers.onSnapshot(historyFromSnapshot(yieldValue, 50));
                } catch (error) {
                  logger.warn?.(`dsh: history extraction failed: ${error?.message ?? error}`);
                }
              }
              continue;
            }
            for (const event of events) {
              if (closed) break;
              handlers.onEvent?.(event);
            }
          }
        } catch (error) {
          if (!closed) handlers.onError?.(error instanceof Error ? error : new Error(String(error)));
        } finally {
          if (!closed) handlers.onClose?.('stream-ended');
          closed = true;
          following.delete(sessionId);
        }
      };
      void pump();

      return handle;
    },

    /** Stop following one session. Returns whether it was following. */
    unfollowSession(sessionId) {
      const entry = following.get(sessionId);
      if (entry === undefined) return false;
      entry.handle.close();
      return true;
    },

    /** Stop everything, e.g. on plugin teardown. */
    closeAll() {
      for (const [, entry] of following) entry.handle.close();
      following.clear();
    },

    /** Is a follow stream currently open for this session? */
    isFollowing(sessionId) {
      return following.has(sessionId);
    },

    /**
     * Send one user turn.
     *
     * `text` is either a plain string or `{text, images?, image?}` where each image is
     * `{base64, mediaType, name}` — an image the user sent in Feishu. The host's
     * `session/prompt` contract carries `content: [{type:'image', mediaType, data,
     * name}, …]` next to the text part, so no extra upload step is needed. The old
     * singular `image` remains accepted for callers that predate rich-text batches.
     *
     * @param {string} sessionId
     * @param {string|{text: string, images?: {base64: string, mediaType: string, name?: string}[],
     *          image?: {base64: string, mediaType: string, name?: string}}} text
     */
    async sendInput(sessionId, text) {
      const prompt = typeof text === 'string' ? { text } : text;
      const body = typeof prompt.text === 'string' ? prompt.text.trim() : '';
      const images = Array.isArray(prompt.images)
        ? prompt.images
        : (prompt.image === undefined || prompt.image === null ? [] : [prompt.image]);
      const valid = images.filter((image) => image !== null
        && typeof image === 'object'
        && typeof image.base64 === 'string'
        && image.base64 !== '');
      if (body === '' && valid.length === 0) {
        throw new Error('dsh: refusing to send an empty prompt');
      }
      const content = [];
      for (const image of valid) {
        content.push({
          type: 'image',
          mediaType: typeof image.mediaType === 'string' && image.mediaType !== '' ? image.mediaType : 'image/png',
          data: image.base64,
          ...(typeof image.name === 'string' && image.name !== '' ? { name: image.name } : {}),
        });
      }
      if (body !== '') content.push({ type: 'text', text: body });
      await rpc('session/prompt', {
        sessionId,
        requestId: `feishu-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        mode: 'queue',
        content,
      });
    },

    /** Cancel the running turn. */
    async cancelSession(sessionId) {
      await rpc('session/cancel', { sessionId });
    },

    /**
     * Every routable model, flattened to `provider/model`.
     *
     * Shape read from the Host's own contract (`modelController.catalog()`):
     * `{ default:{provider,model,reasoningEffort?},
     *    groups:[{ id, name, models:[{ id, name, reasoning:{ efforts:[{id,…}] } }] }] }`.
     *
     * @returns {Promise<Array<{provider: string, model: string, label: string, efforts: string[]}>>}
     */
    async modelCatalog() {
      const response = await rpc('model/catalog', {});
      const groups = Array.isArray(response?.groups) ? response.groups : [];
      const out = [];
      for (const group of groups) {
        const provider = typeof group?.id === 'string' && group.id !== '' ? group.id : '';
        const models = Array.isArray(group?.models) ? group.models : [];
        for (const model of models) {
          if (typeof model?.id !== 'string' || model.id === '') continue;
          const efforts = Array.isArray(model?.reasoning?.efforts)
            ? model.reasoning.efforts.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter((entry) => typeof entry === 'string' && entry !== '')
            : [];
          out.push({
            provider,
            model: model.id,
            label: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
            efforts,
          });
        }
      }
      return out;
    },

    /** The model the Host currently treats as the default for new sessions. */
    async defaultModel() {
      const response = await rpc('model/catalog', {});
      const selected = response?.default;
      if (selected === null || typeof selected !== 'object') return null;
      return {
        provider: String(selected.provider ?? ''),
        model: String(selected.model ?? ''),
        reasoningEffort: String(selected.reasoningEffort ?? ''),
      };
    },

    /**
     * Switch the model of one live session.
     *
     * Contract: `{ sessionId, provider, model, reasoningEffort? }`. This is the call
     * v1 used and the one the Host's own client makes, so it is read from the bundle
     * rather than guessed.
     *
     * @param {string} sessionId
     * @param {{provider: string, model: string, reasoningEffort?: string}} selection
     */
    async selectModel(sessionId, selection) {
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('dsh: selectModel needs a session id');
      const payload = { sessionId, provider: selection.provider, model: selection.model };
      if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '') {
        payload.reasoningEffort = selection.reasoningEffort;
      }
      const response = await rpc('session/selectModel', payload);
      return response?.selected ?? null;
    },

    /**
     * Rename a session. Contract: `{ sessionId, title }`.
     * @param {string} sessionId
     * @param {string} title
     */
    async renameSession(sessionId, title) {
      if (typeof title !== 'string' || title.trim() === '') throw new Error('dsh: rename needs a title');
      await rpc('session/rename', { sessionId, title: title.trim() });
    },

    /**
     * Search session content. Contract: `{ query }` → `{ items:[{sessionId,snippet}], hasMore }`.
     * @param {string} query
     */
    async searchSessions(query) {
      const response = await rpc('session/search', { query });
      const items = Array.isArray(response?.items) ? response.items : [];
      return {
        items: items
          .filter((entry) => typeof entry?.sessionId === 'string')
          .map((entry) => ({ sessionId: entry.sessionId, snippet: String(entry.snippet ?? '') })),
        hasMore: response?.hasMore === true,
      };
    },

    /**
     * The last few messages of a session, for `/history` (v1's `renderHistoryCard`).
     *
     * The host's `session/events` is the only read path that works for a session this
     * plugin is not following (a desktop session), which is exactly when `/history` is
     * useful. `session/events` is the current name for the deprecated `session/page`.
     * Omitting `throughSeq` selects the observed log end. Sending `throughSeq: -1`
     * passes validation but `paginate` computes its slice end from `throughSeq + 1`,
     * yielding an empty page for every real session (the original live bug).
     *
     * @param {string} sessionId
     * @param {number} [maxMessages]
     * @returns {Promise<{type: string, data: object}[]>} raw user/assistant events, oldest first
     */
    async pageMessages(sessionId, maxMessages = 10) {
      const limit = Number.isInteger(maxMessages) && maxMessages > 0 ? Math.min(maxMessages, 50) : 10;
      const response = await rpc('session/events', {
        address: { kind: 'session', sessionId },
        maxMessages: limit,
      });
      const records = Array.isArray(response?.records) ? response.records : [];
      return records
        .map((record) => record?.event ?? record)
        .filter((event) => event?.type === 'user/message' || event?.type === 'assistant/message')
        .map((event) => ({ type: event.type, data: event.data }));
    },

    /**
     * Archive a session (v2's equivalent of v1's `/delete`).
     *
     * DSH has no session delete; `workspace/archiveSession` is the reversible native
     * operation, and it refuses while the session is running (`workspace/session-active`).
     *
     * @param {string} sessionId
     */
    async archiveSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('dsh: archiveSession needs a session id');
      }
      const result = await rpc('workspace/archiveSession', { sessionId });
      return { archivedSessionIds: Array.isArray(result?.archivedSessionIds) ? result.archivedSessionIds : [] };
    },

    /**
     * Answer a waterfall request (approval or question) that this adapter received.
     * @param {string} requestId
     * @param {any} result
     */
    async respond(requestId, result) {
      await rpc('waterfall/respond', { requestId, result });
    },
  };
}
