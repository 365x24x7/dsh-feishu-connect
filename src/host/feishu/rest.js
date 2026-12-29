/**
 * Feishu / Lark REST client.
 *
 * The long connection receives events; everything the user sees goes back out over
 * REST. This module owns exactly that, and it deliberately does four things the
 * naive version does not:
 *
 *  1. **Caches the tenant access token** and refreshes it once on an
 *     "invalid token" reply, then retries the original call. Without the retry a
 *     token that expires mid-session breaks every subsequent send until restart.
 *  2. **Retries only what is safe to retry.** Rate limits (429) and 5xx are
 *     transient; a 400 is a bug in our payload and retrying it just wastes the
 *     user's time while making the same failure four times.
 *  3. **Never logs the token or the app secret.** Errors carry the API path and the
 *     Feishu error code, which is what a diagnosis actually needs.
 *  4. **Takes `fetch` and the clock as options**, so every branch here is testable
 *     offline — including the refresh-and-retry path, which is the one that would
 *     otherwise only be exercised by a real expiry at 3am.
 */

import { FEISHU_DOMAIN, LARK_DOMAIN } from './ws.js';
import { buildReplyContent } from './markdown.js';

export const OPEN_API = '/open-apis';

/** Feishu error codes that mean "the tenant token is no longer usable". */
const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991668]);
const RATE_LIMIT_CODE = 99991400;
const HTTP_RATE_LIMIT = 429;

/** The raster formats the DSH prompt attachment contract accepts. */
export const SUPPORTED_IMAGE_MEDIA_TYPES = Object.freeze([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
]);

/**
 * Resolve the image type from its bytes first, then from the response header.
 *
 * Feishu returns the resource with a MIME type, but an intermediary can omit it or
 * append parameters. The file signature is stable, and checking it first also stops
 * an `image/bmp` or an HTML error page from being advertised as a supported image.
 * An unrecognised result returns an empty string: the caller must refuse it rather
 * than guessing `image/png`, which would turn a useful error into a failed prompt.
 *
 * @param {Uint8Array} bytes
 * @param {string} [contentType]
 * @returns {string} one of {@link SUPPORTED_IMAGE_MEDIA_TYPES}, or ''
 */
export function imageMediaType(bytes, contentType = '') {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  const at = (start, end) => String.fromCharCode(...data.slice(start, end));
  if (data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && (at(0, 6) === 'GIF87a' || at(0, 6) === 'GIF89a')) return 'image/gif';
  if (data.length >= 12 && at(0, 4) === 'RIFF' && at(8, 12) === 'WEBP') return 'image/webp';

  const declared = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if (declared === 'image/jpg' || declared === 'image/pjpeg') return 'image/jpeg';
  return SUPPORTED_IMAGE_MEDIA_TYPES.includes(declared) ? declared : '';
}

/** Errors worth retrying. Anything else is a payload bug. */
export class FeishuApiError extends Error {
  constructor(path, code, message, { httpStatus } = {}) {
    super(`feishu ${path} failed (code ${code}): ${message}`);
    this.name = 'FeishuApiError';
    this.path = path;
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryable = code === RATE_LIMIT_CODE || (httpStatus ?? 0) === HTTP_RATE_LIMIT || (httpStatus ?? 0) >= 500;
  }
}

/**
 * Convert a plain string into the JSON `content` string Feishu expects.
 * @param {string} text
 */
export function textContent(text) {
  return JSON.stringify({ text: String(text ?? '') });
}

/**
 * Wrap a card object for `msg_type: 'interactive'`.
 *
 * `raw_card_content` is required by the messages endpoint; without the query flag
 * the server treats the body as a template reference instead of a card.
 * @param {object} card
 */
export function cardContent(card) {
  return JSON.stringify(card);
}

/** The message fields Feishu returns from a reply, including the topic it joined. */
function replyReceipt(body) {
  const data = body?.data ?? {};
  return {
    messageId: String(data.message_id ?? ''),
    threadId: String(data.thread_id ?? ''),
    rootId: String(data.root_id ?? ''),
  };
}

/**
 * Choose the wire format for one reply, the way v1 did (`buildReplyContent`).
 *
 * The point is that a Feishu `text` message renders **no** markdown: bold, headings,
 * tables and code fences all arrive as literal characters. v1 therefore sent every reply
 * as a markdown card and only fell back to text for a resolved `@mention` (Feishu only
 * fires mention events for `<at>` tags inside `text`) or to `post` above five tables
 * (a card accepts five, and the sixth is API error 11310).
 *
 * @param {string} text
 * @param {{forceText?: boolean}} [options] `forceText` is used by the approval plain-text
 *   fallback: when sending a card failed, trying another card would fail the same way.
 * @returns {{msg_type: string, content: string}}
 */
export function messagePayload(text, options = {}) {
  const built = buildReplyContent(text, options);
  if (built.kind === 'text') return { msg_type: 'text', content: textContent(built.content) };
  if (built.kind === 'post') return { msg_type: 'post', content: built.content };
  return { msg_type: 'interactive', content: built.content };
}

/**
 * @param {object} options
 * @param {string} options.appId
 * @param {string} options.appSecret
 * @param {string} [options.domain] FEISHU_DOMAIN (default) or LARK_DOMAIN
 * @param {Function} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {number} [options.retries] transient retries per call, default 2
 * @param {number} [options.baseDelayMs] backoff base, default 500
 * @param {(ms: number) => Promise<void>} [options.sleep] injectable for tests
 */
export function createRestClient(options) {
  const domain = (options.domain ?? FEISHU_DOMAIN).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const retries = Number.isFinite(options.retries) ? options.retries : 2;
  const baseDelayMs = Number.isFinite(options.baseDelayMs) ? options.baseDelayMs : 500;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }));

  let token = null;
  let tokenExpiresAt = 0;

  /** Fetch a fresh tenant token. The secret never appears in an error message. */
  async function fetchToken() {
    const response = await fetchImpl(`${domain}${OPEN_API}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret }),
    });
    const body = await response.json().catch(() => ({}));
    if (body?.code !== 0 || typeof body?.tenant_access_token !== 'string') {
      throw new FeishuApiError('/auth/v3/tenant_access_token/internal', body?.code ?? -1,
        body?.msg ?? 'no tenant_access_token in the response', { httpStatus: response.status });
    }
    token = body.tenant_access_token;
    // Refresh a minute early so a call cannot start with a token that expires mid-flight.
    const lifetimeMs = Math.max(60, Number(body.expire) || 7200) * 1000;
    tokenExpiresAt = now() + lifetimeMs - 60_000;
    return token;
  }

  async function currentToken(force = false) {
    if (force || token === null || now() >= tokenExpiresAt) return fetchToken();
    return token;
  }

  /**
   * One raw request. Returns the parsed body; throws {@link FeishuApiError} on a
   * non-zero Feishu code so callers never have to check `body.code` themselves.
   */
  async function request(path, { method = 'GET', body, query, tokenOverride, form, binary = false } = {}) {
    const url = new URL(`${domain}${OPEN_API}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers = {};
    if (tokenOverride !== null) headers.authorization = `Bearer ${tokenOverride ?? await currentToken()}`;
    let payload;
    if (form !== undefined) {
      payload = form;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      payload = JSON.stringify(body);
    }

    const response = await fetchImpl(url.toString(), { method, headers, body: payload });
    if (binary && response.ok) {
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        contentType: response.headers.get('content-type') ?? '',
      };
    }
    const text = await response.text();
    let parsed = {};
    if (text !== '') {
      try { parsed = JSON.parse(text); } catch { parsed = {}; }
    }
    const code = typeof parsed?.code === 'number' ? parsed.code : (response.ok ? 0 : response.status);
    if (!response.ok || code !== 0) {
      throw new FeishuApiError(path, code, parsed?.msg ?? `http ${response.status}`, { httpStatus: response.status });
    }
    return parsed;
  }

  /** Request with token-refresh-once plus bounded transient retries. */
  async function call(path, init = {}) {
    let refreshed = false;
    let attempt = 0;
    for (;;) {
      try {
        return await request(path, init);
      } catch (error) {
        if (!(error instanceof FeishuApiError)) throw error;

        if (TOKEN_INVALID_CODES.has(error.code) && !refreshed) {
          refreshed = true;
          token = null;
          tokenExpiresAt = 0;
          init = { ...init, tokenOverride: undefined };
          continue;
        }
        if (error.retryable && attempt < retries) {
          attempt += 1;
          await sleep(baseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        throw error;
      }
    }
  }

  return {
    /** Exposed for the settings page: is the credential accepted at all? */
    async verifyCredentials() {
      await currentToken(true);
      return true;
    },

    // --- self-test primitives -------------------------------------------
    //
    // These exist for the setup probes, which must prove things the message path
    // cannot: that the app may create a group and read history back. They are on the
    // REST client rather than in the probe so the token handling stays in one place.

    /**
     * Create a group.
     *
     * Two different ownerships are needed, which is why this takes both options:
     *
     *  - **Self-test groups** pass `ownerOpenId` only: the bot stays owner, because only
     *    an owner can delete the group afterwards and a temporary group the user cannot
     *    remove is worse than no test at all (v1 learned this: code 232017 when the user
     *    owned it).
     *  - **Workspace groups** (v1's `group_qa`, patch 36) pass `ownerId` as well: the
     *    user should own the group that carries their work, and `memberOpenIds` puts them
     *    in it. v1 tried that first and retried bot-owned when the API refused.
     *
     * @param {{name: string, description?: string, ownerOpenId?: string,
     *          ownerId?: string, memberOpenIds?: string[]}} options
     * @returns {Promise<{chatId: string, name: string}>}
     */
    async createChat(options) {
      const members = [
        ...(Array.isArray(options.memberOpenIds) ? options.memberOpenIds : []),
        ...(typeof options.ownerOpenId === 'string' && options.ownerOpenId !== '' ? [options.ownerOpenId] : []),
      ].filter((id) => typeof id === 'string' && id !== '');
      const body = await call('/im/v1/chats', {
        method: 'POST',
        query: { user_id_type: 'open_id' },
        body: {
          name: options.name,
          ...(options.description === undefined ? {} : { description: options.description }),
          ...(members.length === 0 ? {} : { user_id_list: [...new Set(members)] }),
          ...(typeof options.ownerId === 'string' && options.ownerId !== ''
            ? { owner_id: options.ownerId }
            : {}),
        },
      });
      return { chatId: body?.data?.chat_id ?? '', name: body?.data?.name ?? options.name };
    },

    /** Delete a group. Only works while the bot is still its owner. */
    async deleteChat(chatId) {
      await call(`/im/v1/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
    },

    /**
     * The groups this bot is a member of, skipping dissolved ones.
     *
     * `GET /im/v1/chats` still lists chats whose membership ended — an old group the
     * user dissolved keeps appearing — but every call that touches those fails with
     * code 232009 (`chat has already been dissolved`). The connectivity probe used to
     * pick the first such chat and report the whole setup broken when it was fine.
     *
     * This is how the plugin learns where it can actually talk: a v2 install has no
     * bindings of its own, but the bot is usually already in the user's workspace
     * groups. The owner id on those groups is also the only reliable way to recover
     * the user's open id on a machine that never re-scanned the QR code.
     *
     * @param {{pageSize?: number}} [options]
     * @returns {Promise<{chatId: string, name: string, ownerId: string, userCount: number}[]>}
     */
    async listChats(options = {}) {
      const body = await call('/im/v1/chats', {
        method: 'GET',
        query: { page_size: Math.max(1, Math.min(100, options.pageSize ?? 50)), user_id_type: 'open_id' },
      });
      const items = Array.isArray(body?.data?.items) ? body.data.items : [];
      const out = [];
      for (const item of items) {
        const chatId = String(item?.chat_id ?? '');
        if (chatId === '') continue;
        try {
          // A one-message read is the cheapest liveness check: a dissolved chat
          // answers 232009 here instead of failing the later send.
          await call('/im/v1/messages', {
            method: 'GET',
            query: { container_id_type: 'chat', container_id: chatId, page_size: 1 },
          });
        } catch (error) {
          if (/232009|dissolved/i.test(String(error?.message ?? error))) continue;
          throw error;
        }
        out.push({
          chatId,
          name: String(item?.name ?? ''),
          ownerId: String(item?.owner_id ?? ''),
          userCount: Number(item?.user_count ?? 0),
        });
      }
      return out;
    },

    /**
     * List recent messages of a chat or thread.
     * @param {'chat'|'thread'} container
     * @param {string} containerId
     */
    async listMessages(container, containerId) {
      const body = await call('/im/v1/messages', {
        method: 'GET',
        query: {
          container_id_type: container,
          container_id: containerId,
          sort_type: 'ByCreateTimeDesc',
          page_size: 50,
        },
      });
      const items = Array.isArray(body?.data?.items) ? body.data.items : [];
      return items.map((item) => ({
        messageId: String(item?.message_id ?? ''),
        threadId: String(item?.thread_id ?? ''),
        senderType: String(item?.sender?.sender_type ?? ''),
        msgType: String(item?.msg_type ?? ''),
        // Raw JSON content (`{"text":"…"}` for text messages). The setup probe has to
        // read the reply to tell a real answer from the bot complaining, and an
        // app-sent message alone cannot distinguish the two.
        content: String(item?.body?.content ?? ''),
        createTime: Number(item?.create_time ?? '0') || 0,
        deleted: item?.deleted === true,
      }));
    },

    /**
     * Read one message's detail — the only reliable way to learn its thread id when the
     * list response omits it.
     * @param {string} messageId
     */
    async getMessage(messageId) {
      const body = await call(`/im/v1/messages/${encodeURIComponent(messageId)}`, { method: 'GET' });
      const items = Array.isArray(body?.data?.items) ? body.data.items : [];
      return items.map((item) => ({ threadId: String(item?.thread_id ?? '') }));
    },

    /**
     * Send a message to a chat.
     *
     * Despite the name this may deliver a **card**: v1 (PATCH 32 "unified markdown") sent
     * every reply as a markdown card, because a Feishu `text` message renders no markdown
     * at all — `**bold**`, tables and code fences show up as literal characters. The
     * content type is chosen exactly as v1's `buildReplyContent` does it, and callers keep
     * saying "send this text".
     *
     * @param {string} chatId
     * @param {string} text
     * @param {{forceText?: boolean}} [options]
     */
    async sendText(chatId, text, options = {}) {
      const payload = messagePayload(text, options);
      const body = await call('/im/v1/messages', {
        method: 'POST',
        query: { receive_id_type: 'chat_id' },
        body: { receive_id: chatId, ...payload },
      });
      return { messageId: body?.data?.message_id ?? '' };
    },

    /**
     * Send a direct message to a person by open_id.
     *
     * Used by the setup probe: the test message belongs in the user's direct chat with
     * the bot, never in a group (v1's hook posted to the same endpoint). The response
     * carries the DM's `chat_id` — v1 already relied on it to cache the p2p chat — so
     * the probe can read its own message back and prove send AND read. Kept plain text
     * so the probe proves the token works without depending on card rendering.
     *
     * @param {string} openId
     * @param {string} text
     * @returns {Promise<{messageId: string, chatId: string}>}
     */
    async sendTextToOpenId(openId, text) {
      const body = await call('/im/v1/messages', {
        method: 'POST',
        query: { receive_id_type: 'open_id' },
        body: { receive_id: openId, msg_type: 'text', content: textContent(text) },
      });
      return {
        messageId: body?.data?.message_id ?? '',
        chatId: body?.data?.chat_id ?? '',
      };
    },

    /**
     * Send a **card** into a person's direct chat with the bot.
     *
     * This is where v1's desktop notifications went: the hook posted to
     * `/im/v1/messages?receive_id_type=open_id` with the owner's open id. A completion
     * notice is a personal message — the bot's DM is the chat the user actually reads it
     * in, and posting it into a group is what made it feel misplaced.
     *
     * @param {string} openId
     * @param {object} card
     */
    async sendCardToOpenId(openId, card) {
      const body = await call('/im/v1/messages', {
        method: 'POST',
        query: { receive_id_type: 'open_id' },
        body: { receive_id: openId, msg_type: 'interactive', content: cardContent(card) },
      });
      return { messageId: body?.data?.message_id ?? '' };
    },

    /**
     * Reply to a specific message (keeps the conversation threaded).
     * @param {string} messageId
     * @param {string} text
     * @param {{inThread?: boolean, forceText?: boolean}} [options]
     */
    async replyText(messageId, text, options = {}) {
      const payload = messagePayload(text, options);
      const body = await call(`/im/v1/messages/${messageId}/reply`, {
        method: 'POST',
        body: {
          ...payload,
          // v1's `reply_in_thread`: the first reply to a top-level group message STARTS
          // the topic, and later replies join it. Without the flag the reply lands in the
          // group timeline and no topic is ever created.
          ...(options.inThread === true ? { reply_in_thread: true } : {}),
        },
      });
      return replyReceipt(body);
    },

    /**
     * Post a card **into a topic**: a reply to the topic's root message with
     * `reply_in_thread`.
     *
     * This is how v1's `group_qa` delivered approvals into a session's own topic
     * (`POST /im/v1/messages/{root_id}/reply` + `reply_in_thread: true`). Without it
     * every card lands in the group's main timeline, where several sessions share one
     * screen and a bare text reply is ambiguous.
     *
     * `inThread: false` sends a plain reply to that message instead — v1's
     * `reply_to_trigger` without `reply_in_thread` — which is what the answer card and the
     * progress card use when the chat is not topic-isolated.
     *
     * @param {string} rootId the message being replied to (a topic root or a trigger)
     * @param {object} card
     * @param {{inThread?: boolean}} [options]
     * @returns {Promise<{messageId: string}>}
     */
    async replyCard(rootId, card, options = {}) {
      const body = await call(`/im/v1/messages/${encodeURIComponent(rootId)}/reply`, {
        method: 'POST',
        body: {
          msg_type: 'interactive',
          content: cardContent(card),
          ...(options.inThread === true ? { reply_in_thread: true } : {}),
        },
      });
      return replyReceipt(body);
    },

    /**
     * Send an interactive card.
     * @param {string} chatId
     * @param {object} card
     */
    async sendCard(chatId, card) {
      const body = await call('/im/v1/messages', {
        method: 'POST',
        query: { receive_id_type: 'chat_id' },
        body: { receive_id: chatId, msg_type: 'interactive', content: cardContent(card) },
      });
      return { messageId: body?.data?.message_id ?? '' };
    },

    /**
     * Replace a card in place. This is what makes the progress card a single
     * living message instead of a stream of new ones.
     * @param {string} messageId
     * @param {object} card
     */
    async updateCard(messageId, card) {
      await call(`/im/v1/messages/${messageId}`, { method: 'PATCH', body: { content: cardContent(card) } });
    },

    /**
     * Recall one of this bot's own messages.
     *
     * Needed only for cards posted before `update_multi` was enabled: Feishu cannot
     * retroactively make those cards shared, so an in-place PATCH is invisible to
     * group members. A fresh shared card replaces them; the old one must be recalled.
     */
    async recallMessage(messageId) {
      if (typeof messageId !== 'string' || messageId === '') {
        throw new Error('feishu: recall needs a message id');
      }
      await call(`/im/v1/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' });
      return { messageId };
    },

    /**
     * Upload an image and return its `image_key`.
     * @param {Buffer|Uint8Array} bytes
     * @param {string} filename
     */
    async uploadImage(bytes, filename) {
      const form = new FormData();
      form.append('image_type', 'message');
      form.append('image', new Blob([bytes]), filename);
      const body = await call('/im/v1/images', { method: 'POST', form });
      return body?.data?.image_key ?? '';
    },

    /**
     * Upload a file and return its `file_key`.
     * @param {Buffer|Uint8Array} bytes
     * @param {string} filename
     * @param {string} [fileType] Feishu's `file_type` (stream, pdf, doc, …)
     */
    async uploadFile(bytes, filename, fileType = 'stream') {
      const form = new FormData();
      form.append('file_type', fileType);
      form.append('file_name', filename);
      form.append('file', new Blob([bytes]), filename);
      const body = await call('/im/v1/files', { method: 'POST', form });
      return body?.data?.file_key ?? '';
    },

    /**
     * Send an uploaded file as a message.
     * @param {string} chatId
     * @param {string} fileKey
     */
    async sendFileMessage(chatId, fileKey) {
      const body = await call('/im/v1/messages', {
        method: 'POST',
        query: { receive_id_type: 'chat_id' },
        body: { receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) },
      });
      return { messageId: body?.data?.message_id ?? '' };
    },

    /**
     * Send an uploaded file as a REPLY, optionally inside a topic.
     *
     * v1 PATCH 38 sent the plan file as the first `reply_in_thread` message of the
     * session's topic (the v1 hook's `_post_message` with a file body); the chat-level
     * `sendFileMessage` puts it in the group timeline instead.
     *
     * @param {string} rootId the message being replied to (a topic root)
     * @param {string} fileKey
     * @param {{inThread?: boolean}} [options]
     */
    async replyFile(rootId, fileKey, options = {}) {
      const body = await call(`/im/v1/messages/${encodeURIComponent(rootId)}/reply`, {
        method: 'POST',
        body: {
          msg_type: 'file',
          content: JSON.stringify({ file_key: fileKey }),
          ...(options.inThread === true ? { reply_in_thread: true } : {}),
        },
      });
      return replyReceipt(body);
    },

    /**
     * Send an uploaded image as a message.
     * @param {string} chatId
     * @param {string} imageKey
     */
    async sendImageMessage(chatId, imageKey) {
      const body = await call('/im/v1/messages', {
        method: 'POST',
        query: { receive_id_type: 'chat_id' },
        body: { receive_id: chatId, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) },
      });
      return { messageId: body?.data?.message_id ?? '' };
    },

    /**
     * Download one message resource (an image or a file the user sent).
     *
     * The v1 hook had this path for incoming attachments; the 2026-11-13 round removed
     * that limit — Feishu images a user sends go straight into the DSH session as
     * prompt images. Returns raw bytes; the caller base64-encodes for `session/prompt`.
     *
     * @param {string} messageId the message carrying the resource
     * @param {string} fileKey the resource key (`message.content.image_key` / `file_key`)
     * @param {'image'|'file'} [type]
     * @returns {Promise<{bytes: Uint8Array, contentType: string}>}
     */
    async getMessageResource(messageId, fileKey, type = 'image') {
      if (typeof messageId !== 'string' || messageId === '' || typeof fileKey !== 'string' || fileKey === '') {
        throw new Error('feishu: a message resource needs both its message id and file key');
      }
      const path = `/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`;
      // Downloads return the bytes themselves, not the usual `{code,data}` envelope. The
      // ordinary request path would try to JSON-parse them; a separate binary flag keeps
      // the same token refresh and retry policy without corrupting the response.
      return call(path, { method: 'GET', query: { type }, binary: true });
    },

    /**
     * In-app urgent reminder for one recipient.
     *
     * Best effort: the card is already delivered, so an urgent failure must never
     * fail the send. The caller logs and moves on.
     * @param {string} messageId
     * @param {string} openId
     */
    async urgent(messageId, openId) {
      await call(`/im/v1/messages/${messageId}/urgent_app`, {
        method: 'PATCH',
        query: { user_id_type: 'open_id' },
        body: { user_id_list: [openId] },
      });
    },
  };
}

export { FEISHU_DOMAIN, LARK_DOMAIN, TOKEN_INVALID_CODES };
