/**
 * The Feishu answer channel for approvals and questions.
 *
 * v1 ran outside DSH and spoke the desktop operator protocol (`/api/remote.mux`,
 * replying with `$events/result`). A plugin lives inside the host process, so it
 * answers through the host's own seams instead:
 *
 *  - `ctx.approval` builds an `approval/request` waterfall, whose return value is
 *    the closed outcome (`allowed-once` | `rejected` | `cancelled` | `unavailable`;
 *    anything else is fail-closed to `unavailable`).
 *  - `ctx.userQuestions` builds a `user-questions/request` waterfall, whose return
 *    value is the whole answer batch `{ answers: [{ id, selected, custom? }] }`.
 *
 * Both are registered here as **competitive** answerers: we ask Feishu *and* call
 * `next()` (the desktop answerer) at the same time, and whichever answers first
 * wins. That ordering matters — replacing the chain outright would mean a Feishu
 * hiccup silently denies a request the user could still answer on the desktop,
 * and a timeout must fall back to `next()` rather than returning `unavailable`.
 *
 * When no chat is bound to the requesting session we do not interfere at all: the
 * desktop behaves exactly as it did before this file existed.
 */

import {
  approvalCallback,
  batchControls,
  parseApprovalCallback,
  parseBatchCallback,
  questionCallback,
  parseQuestionAnswer,
} from './callback.js';
import { approvalCard, planReviewCard, questionCard, settledCard, summaryCard } from './cards.js';
import { DESKTOP_SESSION_TTL_MS, BAD_CHAT_TTL_MS } from '../storage/state.js';
import { hostname } from 'node:os';

const APPROVAL_ALLOW = 'allowed-once';
const APPROVAL_DENY = 'rejected';
const APPROVAL_CANCEL = 'cancelled';
/** Not an outcome: 「回桌面」 means "let the desktop answer this one". */
const DEFER_ONCE = Symbol('defer-once');
const DEFER_SESSION = Symbol('defer-session');

let counter = 0;

/** A deterministic identity for a request the host did not name. */
function generatedId(prefix) {
  counter += 1;
  return `${prefix}-${counter}`;
}

/** v1's card tag: the first four chars of the request id (`#a1b2`). */
function tagOf(id) {
  return String(id ?? '').replace(/[^0-9a-zA-Z]/g, '').slice(0, 4);
}

/** The workspace folder name a target points at (v1's `project_label`). */
function projectOf(target) {
  const cwd = target?.cwd ?? '';
  if (cwd !== '') return cwd.replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? '';
  return '';
}

/**
 * v1's approve vocabulary (`claude_notify.py: APPROVE_WORDS`): everything a person
 * plausibly types to mean "go ahead". A word outside this set in reply to an approval
 * is the deny/feedback side, exactly like v1.
 */
const APPROVE_WORDS = /^(allow|yes|y|ok|approve|allow all|approve all|允许|同意|可以|好|好的|是|确认|允许所有|允许全部|全部允许|所有允许|都允许|全部同意|批准)$/i;
const DENY_WORDS = /^(deny|no|n|reject|cancel|拒绝|不允许|不行|不|否|取消)$/i;

/**
 * Read the callback out of whatever envelope the platform sent.
 *
 * Two shapes are in flight: the flat `{action: {value}}` this project's transport
 * was written against, and Feishu's own card-callback form
 * `{event: {action: {value}, context: {open_chat_id, open_message_id}}}`. Reading
 * only one of them is silently fatal — every click is then ignored.
 *
 * @param {object} payload
 * @returns {{callback: string, chatId: string, openId: string, messageId: string}|null}
 */
export function readCardAction(payload) {
  if (payload === null || typeof payload !== 'object') return null;
  const action = payload.action ?? payload.event?.action ?? null;
  const value = action?.value ?? null;
  const callback = typeof value?.callback === 'string'
    ? value.callback
    : (typeof value === 'string' ? value : null);
  if (callback === null) return null;
  const context = payload.event?.context ?? payload.context ?? {};
  return {
    callback,
    chatId: String(context.open_chat_id ?? context.chat_id ?? payload.open_chat_id ?? ''),
    openId: String(payload.event?.operator?.open_id ?? payload.operator?.open_id ?? ''),
    messageId: String(context.open_message_id ?? payload.open_message_id ?? ''),
  };
}

/**
 * Put a card click into the flat shape every downstream consumer reads.
 *
 * Feishu delivers a click as the event `card.action.trigger` (trace, 2026-11-30
 * 00:26, five clicks): `{ schema:'2.0', header:{ event_type:'card.action.trigger' },
 * event:{ operator:{ open_id }, action:{ value, tag }, context:{ open_chat_id,
 * open_message_id, open_thread_id } } }`. `readCardAction` understood that envelope,
 * but the command-card, archive and `replyToCard` paths read flat keys
 * (`payload.open_chat_id`, `payload.operator.open_id` …) — so a click that reached them
 * answered into an empty chat id. Normalising once at the entry makes every consumer
 * agree. Idempotent: a payload that is already flat comes back unchanged in meaning.
 *
 * @param {object} payload either envelope
 * @returns {object} `{ action, value?, open_chat_id, open_message_id, open_thread_id, operator }`
 *          in the flat shape, plus whatever the input carried
 */
export function normalizeCardAction(payload) {
  if (payload === null || typeof payload !== 'object') return payload;
  const event = payload.event;
  if (event === null || typeof event !== 'object') return payload;
  const context = event.context ?? {};
  const operator = event.operator ?? {};
  return {
    ...payload,
    action: event.action ?? payload.action ?? {},
    open_chat_id: String(context.open_chat_id ?? payload.open_chat_id ?? ''),
    open_message_id: String(context.open_message_id ?? payload.open_message_id ?? ''),
    open_thread_id: String(context.open_thread_id ?? payload.open_thread_id ?? ''),
    operator: { ...operator, open_id: String(operator.open_id ?? payload.operator?.open_id ?? '') },
  };
}

export function createInteractionBridge(options = {}) {
  const rest = options.rest;
  const routing = options.routing;
  const interactions = options.interactions;
  /** Workspace → group → topic resolution (v1's `group_qa`). Optional so tests stay small. */
  const groupRouter = options.groupRouter ?? null;
  /** Persisted runtime state: the 「回桌面·本会话」 list and the group/topic caches. */
  const stateStore = options.stateStore ?? null;
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const now = typeof options.now === 'function' ? options.now : Date.now;
  /** `0` means wait as long as the desktop would (v1 `wait_seconds`). */
  const questionWaitMs = Number.isFinite(options.questionWaitMs) ? options.questionWaitMs : 0;
  /** v1 had three windows (plan 300 s / approval 120 s / question 300 s); approvals differ. */
  const approvalWaitMs = Number.isFinite(options.approvalWaitMs) ? options.approvalWaitMs : questionWaitMs;
  const approvalInFeishu = options.approvalInFeishu !== false;
  const questionInFeishu = options.questionInFeishu !== false;
  const fallbackToRecentChat = options.fallbackToRecentChat !== false;
  /**
   * v1's `wait_seconds`: >0 puts 「N 秒内不回复则回电脑屏幕处理」 on the card and is
   * the approval timeout; 0 means unlimited. (It no longer drives a reminder — the
   * ⏳ timer was a v2 invention and is gone.)
   */
  const remindAfterMs = Number.isFinite(options.remindAfterMs) ? options.remindAfterMs : 0;
  const urgent = options.urgent === true;
  /**
   * The quiet-hours evaluator, when the caller has one.
   *
   * v1 suppressed the *push* inside a silent window and let the desktop keep the prompt
   * (`desktop_bridge.go`: 「quiet_hours: silent window active, keeping the desktop approval
   * on the desktop」). The card is the push, so during a silent window no card is posted —
   * the pending entry still records it, and a reply typed in Feishu anyway is still routed.
   */
  const quiet = options.quiet ?? null;
  /**
   * The current permission preset, when the caller can read one (v1's note line
   * 「当前档位：…」). Best effort by contract: a resolver that throws or hangs must not
   * delay the card, so the call site wraps it.
   */
  const currentPreset = typeof options.currentPreset === 'function' ? options.currentPreset : null;
  /**
   * Switch the session's permission preset — the 「允许·工作区内修改 / 完全权限」 buttons.
   * v1 wrote the gear into the CLI session; DSH's equivalent is the host's
   * permissionPresets service, and the caller wraps it so failures stay best-effort.
   */
  const setPreset = typeof options.setPreset === 'function' ? options.setPreset : null;
  /** The owner's open id, for in-app urgent (v1 escalated every waiting card). */
  const storedOwner = typeof options.storedOwner === 'function' ? options.storedOwner : null;
  /**
   * Settle the desktop's copy of a request once Feishu answered it (2026-12-01).
   *
   * DSH forwards `approval/request` / `user-questions/request` to the desktop GUI
   * through `typertGateway`; the gateway only cancels that delivery when a REMOTE
   * client answers, the signal aborts, or the agent context goes away. An in-process
   * answerer (this bridge) triggers none of them, so the desktop dialog stayed open
   * after a Feishu click. v1 answered over the remote channel and hit the first
   * case. The closer reaches the gateway's pending table; it is best effort by
   * contract and must never affect the answer itself.
   */
  const closeRemote = typeof options.closeRemote === 'function' ? options.closeRemote : null;
  /** Trace sink for outcomes the host logger cannot show (`gear-switch`). */
  const traceSink = typeof options.trace === 'function' ? options.trace : null;
  /**
   * The session's title, resolved from the host's projection (`session/titles.js`).
   *
   * 2026-12-09: this hook was injected by `index.js` since the title resolver landed and
   * **never read here** — the only title the bridge looked at was `request.agent.session
   * .title`, which a DSH session object never carries. So every topic root fell back to
   * 「cc-work 会话 session-」 (the 「首次创建话题没有会话标题」 report).
   */
  const sessionTitle = typeof options.sessionTitle === 'function' ? options.sessionTitle : null;
  /**
   * Called before an interaction card is posted. The runtime uses this to freeze
   * the progress card that the new question is about to push out of the tail;
   * failures here must never prevent the interaction card itself from being sent.
   */
  const beforeCardPost = typeof options.beforeCardPost === 'function' ? options.beforeCardPost : null;
  /**
   * The topic of the Feishu prompt which is currently running this session.
   *
   * Session ids are not unique per topic when a top-level message reuses a
   * chat-bound conversation. The routing fallback below can only pick one of that
   * session's bindings, and it may be an older topic; an interactive card must go
   * to the topic of the turn that raised it.
   */
  const activeDelivery = typeof options.activeDelivery === 'function' ? options.activeDelivery : null;

  /**
   * Switch the session's permission preset for a gear button (v1's `set_session_mode`).
   *
   * Shared by the tool card (`允许·此后…`) and the plan card (`批准·…`). Best effort:
   * a failed switch is traced and reported, but never eats the allow it accompanies.
   *
   * @returns {Promise<{ok: boolean, preset?: string, error?: string}>}
   */
  async function applyGear(entry, preset) {
    const applied = { ok: false, preset };
    if (setPreset === null || entry === undefined || entry.sessionId === '') {
      applied.error = setPreset === null ? 'no setPreset hook' : 'no session';
    } else {
      try {
        const result = await setPreset(entry.sessionId, preset);
        if (result?.ok === true) {
          applied.ok = true;
          applied.preset = result.preset ?? preset;
        } else {
          applied.error = String(result?.error ?? 'host refused');
        }
      } catch (error) {
        applied.error = String(error?.message ?? error);
      }
    }
    if (applied.ok) logger.info?.(`bridge: gear switched to ${applied.preset}`, { sessionId: entry?.sessionId ?? '' });
    else logger.warn?.('bridge: gear switch failed, allowing once anyway', { preset, error: applied.error });
    // The host logger is not readable from the settings page; the trace is where the
    // 2026-12-01 「档位没切」 report can actually be answered from.
    traceSink?.('gear-switch', { ok: applied.ok, preset, ...(applied.error === undefined ? {} : { error: applied.error }) });
    return applied;
  }

  /**
   * id -> { kind, questionIds, chatId, rootId, cards, settle, timer, remind, abort }
   *
   * `cards` is every interactive message this request has posted, oldest first:
   * a multi-question batch posts one card per question AND a summary card. The
   * single `cardMessageId` this used to keep pointed only at the newest card, so
   * every earlier card stayed clickable forever. `cardMessageId` remains as a
   * convenience alias for the newest card.
   */
  const waiting = new Map();
  const CARD_RETRY_ATTEMPTS = 3;
  const CARD_RETRY_BASE_MS = 40;

  function cardsOf(entry) {
    if (!Array.isArray(entry.cards)) entry.cards = [];
    return entry.cards;
  }

  function openCards(entry) {
    return cardsOf(entry).filter((handle) => handle.settled !== true);
  }

  function delay(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  /**
   * PATCH one card, retrying a refused/failed update a bounded number of times.
   * The Feishu client only removes the buttons when this write lands, so it is
   * never treated as optional decoration.
   */
  async function patchCard(handle, card, title) {
    let lastError = null;
    for (let attempt = 1; attempt <= CARD_RETRY_ATTEMPTS; attempt += 1) {
      try {
        await rest.updateCard(handle.messageId, card);
        traceSink?.('card-settle', { messageId: handle.messageId, title, ok: true, attempt });
        return true;
      } catch (error) {
        lastError = error;
        traceSink?.('card-settle', {
          messageId: handle.messageId, title, ok: false, attempt,
          ...(attempt === CARD_RETRY_ATTEMPTS ? { error: String(error?.message ?? error) } : {}),
        });
        if (attempt < CARD_RETRY_ATTEMPTS) await delay(CARD_RETRY_BASE_MS * 2 ** (attempt - 1));
      }
    }
    logger.warn?.('bridge: could not settle the answered card', {
      messageId: handle.messageId, title, error: String(lastError?.message ?? lastError),
    });
    return false;
  }

  /** Register the message id Feishu returned for a freshly posted interactive card. */
  function trackCard(entry, sent) {
    const messageId = String(sent?.messageId ?? '');
    if (messageId === '') return null;
    const handle = { messageId, settled: false, queue: Promise.resolve() };
    cardsOf(entry).push(handle);
    entry.cardMessageId = messageId;
    return handle;
  }

  function settleHandle(entry, handle, title, lines) {
    if (handle === null || handle === undefined || handle.settled === true) return Promise.resolve(true);
    // Claim it before yielding: two rapid clicks must not enqueue two PATCHes.
    handle.settled = true;
    const card = settledCard(title, lines);
    // The callback response can carry this card and replace the clicked message
    // immediately. Keep it on the handle so handleCardAction can return it before
    // the (possibly invisible to other members) PATCH has finished.
    handle.replacement = card;
    const run = handle.queue.then(async () => {
      if (handle.willAck !== true && typeof rest.recallMessage === 'function') {
        // No callback response can carry a card for a typed answer or timeout. PATCH
        // proved invisible in some clients, so remove the old buttons/body and append
        // this compact result to the same topic instead.
        try {
          await rest.recallMessage(handle.messageId);
          await sendCardTo(asTarget(entry), card);
          traceSink?.('card-settle', { messageId: handle.messageId, title, ok: true, attempt: 1, via: 'replace' });
          return true;
        } catch (error) {
          logger.warn?.('bridge: recall/replace settle failed, trying PATCH', {
            messageId: handle.messageId, title, error: String(error?.message ?? error),
          });
        }
      }
      const ok = await patchCard(handle, card, title);
      if (!ok) {
        // A permanently failed PATCH cannot remove the old buttons, but the outcome
        // must still be readable and the failure diagnosable. Plain text is best effort.
        try {
          await sendTextTo(asTarget(entry), `${title}${lines.length === 0 ? '' : `：${lines.join(' ')}`}`);
        } catch (error) {
          logger.warn?.('bridge: fallback text after failed card settle also failed', { error: String(error?.message ?? error) });
        }
      }
      return ok;
    });
    handle.queue = run.catch(() => {});
    return run.catch(() => false);
  }

  function forget(id) {
    const entry = waiting.get(id);
    if (entry === undefined) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (entry.abort !== undefined && entry.signal !== undefined) {
      try {
        entry.signal.removeEventListener('abort', entry.abort);
      } catch { /* the signal is gone; nothing to detach */ }
    }
    waiting.delete(id);
  }

  // --- 回桌面·本会话 --------------------------------------------------------
  //
  // v1 kept a `desktop_sessions` map with a 24 h TTL: after 「回桌面·本会话」 that
  // session's approvals, questions AND notifications stayed on the desktop. Without it
  // a user who prefers the desktop has to fight the same card for every single turn.
  const desktopSessions = () => (stateStore?.state?.desktopSessions ?? {});

  function desktopSuppressed(sessionId) {
    if (sessionId === '') return false;
    const entry = desktopSessions()[sessionId];
    return entry !== undefined && entry.until > now();
  }

  function suppressSession(sessionId, reason) {
    if (sessionId === '' || stateStore === null) return;
    stateStore.state.desktopSessions[sessionId] = { until: now() + DESKTOP_SESSION_TTL_MS, reason: String(reason ?? '') };
    stateStore.scheduleSave?.();
    logger.info?.(`bridge: ${sessionId} stays on the desktop for 24h (${reason ?? ''})`);
  }

  /**
   * Is a silent window in force right now?
   *
   * v1 answered this before pushing a desktop approval/question into a chat: the card is a
   * *push*, so during 静默时段 it stayed on the desktop while the work kept running. An
   * evaluator that throws counts as 「not quiet」 — losing a notice is worse than sending one
   * the user asked to suppress, and a broken holiday lookup must not silence everything.
   */
  async function quietActive() {
    if (quiet === null || typeof quiet.evaluate !== 'function') return false;
    try {
      const state = await quiet.evaluate(new Date(now()));
      const active = state?.enabled !== false && state?.quiet === true;
      if (active) {
        logger.info?.(`bridge: quiet hours (${state?.dayKind ?? ''}/${state?.daySource ?? ''}); the card stays on the desktop`);
      }
      return active;
    } catch (error) {
      logger.warn?.('bridge: quiet-hours check failed; treating it as not quiet', { error: String(error?.message ?? error) });
      return false;
    }
  }

  /** How many sessions are currently suppressed — for `/config` and the settings page. */
  function suppressedSessions() {
    const list = desktopSessions();
    return Object.keys(list).filter((sessionId) => list[sessionId].until > now());
  }

  /**
   * Where this session's cards belong.
   *
   * Order, and why:
   *
   *  1. The session's **own** chat, or its **workspace's** group — bound by the user
   *     or opened by this plugin earlier. A fact about the session, so it comes first.
   *  2. The chat binding the routing store holds for the session.
   *  3. The workspace's group, **created** now when the workspace has none (and the
   *     caller allows it). The user's 2026-11-30 instruction: 「如果没有对应的群，
   *     你应该自动创建一个新的」.
   *  4. Only now v1's 「最近与该 agent 交互过的聊天」 — the chat the person last wrote
   *     in. This is for a session with **no workspace at all** (or a group that could
   *     not be obtained). It must not come before 3: it used to, and since the one
   *     chat the user had written in was 「dshswitch」, every workspace's cards went
   *     there and no workspace ever got a group of its own.
   *
   * @returns {Promise<{chatId: string, rootId: string|null, workspaceId?: string,
   *                    cwd?: string, fallback?: boolean} | null>}
   */
  async function resolveTarget(sessionId, title = '', options = {}) {
    if (desktopSuppressed(sessionId)) return null;

    // 0. The request belongs to a live Feishu turn. That turn's original chat/root is
    //    authoritative even when this session has been reused by more than one topic.
    if (activeDelivery !== null) {
      try {
        const active = await activeDelivery(sessionId);
        if (active !== null && active !== undefined && active.chatId) {
          return {
            chatId: active.chatId,
            rootId: active.rootId ?? null,
            workspaceId: active.workspaceId ?? '',
            cwd: active.cwd ?? '',
            fallback: false,
          };
        }
      } catch (error) {
        logger.warn?.('bridge: active-turn delivery lookup failed', {
          sessionId, error: String(error?.message ?? error),
        });
      }
    }

    // 1. A group that already exists for this session or its workspace — never one
    //    opened on the spot: `create: false` means "look, don't open", and the router
    //    still returns a group this plugin created earlier for this workspace.
    if (groupRouter !== null) {
      try {
        const viaGroup = await groupRouter.resolveChannel({ sessionId, title, create: false });
        if (viaGroup !== null) return { ...viaGroup, cwd: viaGroup.path ?? '', fallback: false };
      } catch (error) {
        logger.warn?.('bridge: workspace group resolution failed', { sessionId, error: String(error?.message ?? error) });
      }
    }

    // 2. The routing store's own binding for the session.
    let resolved = null;
    try {
      resolved = routing?.resolveDeliveryForSession?.(sessionId) ?? null;
    } catch (error) {
      logger.warn?.('bridge: routing lookup failed', { sessionId, error: String(error) });
    }
    if (resolved !== null && resolved.chatId) {
      return { chatId: resolved.chatId, rootId: resolved.topicId ?? null, workspaceId: resolved.workspaceId };
    }

    // 3. A workspace with no group yet gets one — before any fallback. A caller that
    //    must not create groups (the completion notice, whose primary channel is the
    //    bot DM) passes `create: false` and skips straight to 4.
    if (groupRouter !== null && options.create !== false) {
      try {
        const created = await groupRouter.resolveChannel({ sessionId, title, create: true });
        if (created !== null) return { ...created, fallback: false };
      } catch (error) {
        logger.warn?.('bridge: workspace group creation failed', { sessionId, error: String(error?.message ?? error) });
      }
    }

    // 4. v1's 「最近与该 agent 交互过的聊天」: reached only when the session has no
    //    workspace group and none could be made. This is the one they are looking at,
    //    so a session with no workspace still reaches them.
    if (fallbackToRecentChat) {
      const recent = freshestChat();
      if (recent !== null) return recent;
    }
    return null;
  }

  /**
   * The chat the user most recently wrote in.
   *
   * `state.recentChats` is filled by the orchestrator on every accepted inbound message —
   * real chats, not bindings. v2 used to sort the *bindings* here, and those are the
   * groups it created itself, so the fallback pointed at the emptiest possible place.
   *
   * @returns {{chatId: string, rootId: null, fallback: true} | null}
   */
  function freshestChat() {
    const fromState = () => {
      const chats = stateStore?.state?.recentChats ?? {};
      const entries = Object.entries(chats).sort((a, b) => (b[1]?.ts ?? 0) - (a[1]?.ts ?? 0));
      for (const [chatId] of entries) {
        // A chat that failed with a permanent error (dissolved group, bot removed) stays
        // on a 24 h blacklist; re-trying it would swallow every notice for a day.
        const bad = stateStore?.state?.badChats?.[chatId];
        if (bad !== undefined && now() - Number(bad.ts ?? 0) < BAD_CHAT_TTL_MS) continue;
        return { chatId, rootId: null, fallback: true };
      }
      return null;
    };
    const recent = fromState();
    if (recent !== null) return recent;

    // Older installs have no recentChats yet; the freshest binding is better than nothing.
    let bindings = [];
    try {
      bindings = routing?.bindings?.() ?? [];
    } catch {
      return null;
    }
    if (bindings.length === 0) return null;
    const sorted = [...bindings].sort((a, b) => (b.boundAt ?? 0) - (a.boundAt ?? 0));
    const freshest = sorted[0];
    return {
      chatId: freshest.chatId,
      rootId: freshest.topicId ?? null,
      workspaceId: freshest.workspaceId,
      fallback: true,
    };
  }

  function sessionIdOf(request) {
    const session = request?.agent?.session ?? request?.session;
    const id = session?.id ?? session?.sessionId;
    return id === undefined || id === null ? '' : String(id);
  }

  /** Title the host put on the session object itself, when it exposes one. */
  function titleOf(request) {
    const session = request?.agent?.session ?? request?.session;
    const title = session?.title ?? session?.name ?? session?.metadata?.title;
    return typeof title === 'string' ? title : '';
  }

  /**
   * The title a topic root should carry: the projection's title first (the same
   * resolver the completion notice uses), then whatever the request object carries.
   * Never throws — a failed lookup only means the generated heading is used.
   *
   * @param {object} request the waterfall request
   * @returns {Promise<string>} the title, or '' when none is known
   */
  async function titleFor(request) {
    const sessionId = sessionIdOf(request);
    if (sessionTitle !== null && sessionId !== '') {
      try {
        const title = await sessionTitle(sessionId);
        if (typeof title === 'string' && title.trim() !== '') return title;
      } catch (error) {
        logger.warn?.('bridge: session title lookup failed; using the request title', { sessionId, error: String(error?.message ?? error) });
      }
    }
    return titleOf(request);
  }

  /**
   * Post a card where the target says it belongs.
   *
   * A topic reply when there is a topic (v1 sent cards with `reply_in_thread`), the
   * chat timeline otherwise, and the caller decides what to do when both fail.
   *
   * 2026-12-01: the reply now carries `reply_in_thread: true`. Without the flag the
   * message lands in the group's main timeline as a QUOTE of the topic root — the
   * 「电脑会话的操作应该在话题里回复，而不是引用」 report. v1's `_post_message`
   * (claude_notify.py:2663-2666) always threaded the topic target.
   */
  async function sendCardTo(target, card) {
    if (target.rootId !== null && target.rootId !== undefined && target.rootId !== '') {
      try {
        return await rest.replyCard(target.rootId, card, { inThread: true });
      } catch (error) {
        logger.warn?.('bridge: posting into the topic failed, using the chat timeline', {
          chatId: target.chatId, rootId: target.rootId, error: String(error?.message ?? error),
        });
      }
    }
    return rest.sendCard(target.chatId, card);
  }

  async function announceCardPost(sessionId, kind) {
    if (beforeCardPost === null || sessionId === '') return;
    try {
      await beforeCardPost(sessionId, kind);
    } catch (error) {
      logger.warn?.('bridge: progress-card pause before interaction failed', {
        sessionId, kind, error: String(error?.message ?? error),
      });
    }
  }

  /** Plain-text fallback: a card that cannot be rendered must still be readable. */
  async function sendTextTo(target, text) {
    // Same threading rule as `sendCardTo`: an answer inside the topic stays there.
    if (target.rootId !== null && target.rootId !== undefined && target.rootId !== '') {
      try {
        return await rest.replyText(target.rootId, text, { inThread: true });
      } catch (error) {
        logger.warn?.('bridge: threading the fallback text failed, using the chat timeline', {
          chatId: target.chatId, rootId: target.rootId, error: String(error?.message ?? error),
        });
      }
    }
    return rest.sendText(target.chatId, text);
  }

  function settle(id, value) {
    const entry = waiting.get(id);
    if (entry === undefined) return false;
    forget(id);
    entry.settle(value);
    return true;
  }

  /**
   * Rewrite a card in place once it has been answered.
   *
   * v1's patch 33(d): a card that keeps its buttons after being handled invites a second
   * click, and the old click then answers whatever is pending *now*. Replacing the card
   * is the only way to make a stale click impossible on the platform side.
   */
  async function settleCard(entry, title, lines) {
    if (entry === undefined || entry === null) return true;
    entry.closed = true;
    entry.closedTitle = title;
    entry.closedLines = Array.isArray(lines) ? [...lines] : [];
    const handles = openCards(entry);
    if (handles.length === 0) return true;
    const results = await Promise.all(handles.map((handle) => settleHandle(entry, handle, title, lines)));
    return results.every((ok) => ok !== false);
  }

  /**
   * Retire the cards of a step that has been superseded by the next question or
   * summary. The request itself stays open; only those already-answered cards fold.
   */
  async function settlePreviousCards(entry, title, lines) {
    const handles = openCards(entry);
    if (handles.length === 0) return true;
    const results = await Promise.all(handles.map((handle) => settleHandle(entry, handle, title, lines)));
    return results.every((ok) => ok !== false);
  }

  /**
   * In-app urgent on a just-posted card (v1's `urgent_p2p`): every interaction card
   * waits for the user, so every one is escalated. Best effort by contract — the card
   * is already delivered, so a missing urgent scope only logs (v1 did the same).
   */
  async function escalate(entry) {
    if (urgent !== true || entry?.cardMessageId === '') return;
    const openId = String(entry?.openId ?? '');
    if (openId === '') return;
    try {
      await rest.urgent(entry.cardMessageId, openId);
    } catch (error) {
      logger.warn?.('bridge: urgent skipped', { error: String(error?.message ?? error) });
    }
  }

  /**
   * v1 sent the plan as a raw .md file (`claude_notify.py: _send_plan_md`); a card clip
   * cannot carry a long plan in full.
   *
   * 2026-12-09 (user): the file IS the plan, so the card must not repeat the text once
   * the file is out. Hence this returns whether the user actually has the file, and
   * the card decides its body from that: file delivered → attachment note only;
   * file failed → the plan text stays in the card (a lost plan is worse than a repeat).
   *
   * v1 PATCH 38 ordering is kept: the file is the topic's FIRST message, the card with
   * the buttons follows it.
   *
   * @returns {Promise<boolean>} whether the .md reached the chat/topic
   */
  async function sendPlanFile(target, plan, tag) {
    const done = (ok, error) => {
      if (!ok) logger.warn?.('bridge: plan file not delivered; the card keeps the plan text', { chatId: target.chatId, error });
      traceSink?.('plan-file', { ok, ...(error === undefined ? {} : { error }) });
      return ok;
    };
    if (typeof plan !== 'string' || plan.trim() === '') return done(false, 'empty plan');
    try {
      const fileKey = await rest.uploadFile(Buffer.from(plan, 'utf8'), `计划_${tag || Date.now()}.md`, 'stream');
      if (fileKey === '') return done(false, 'upload returned no file key');
      // The file goes inside the topic with the card rather than loose in the timeline.
      if (target.rootId && typeof rest.replyFile === 'function') {
        try {
          await rest.replyFile(target.rootId, fileKey, { inThread: true });
          return done(true);
        } catch (error) {
          logger.warn?.('bridge: threading the plan file failed, posting to the chat', {
            chatId: target.chatId, error: String(error?.message ?? error),
          });
        }
      }
      await rest.sendFileMessage(target.chatId, fileKey);
      return done(true);
    } catch (error) {
      return done(false, String(error?.message ?? error));
    }
  }

  /**
   * v1's static wait wording (`claude_notify.py: wait_text_suffix`), driven by the same
   * `waitSeconds` config. v1 had NO timed 「还在等你操作」 reminder — the 2026-11-16
   * ⏳ timer was invented in v2 and is removed; the wait is stated once, on the card.
   */
  function waitHint() {
    const seconds = Math.round(remindAfterMs / 1000);
    if (seconds > 0) return `${seconds} 秒内不回复则回电脑屏幕处理。`;
    return '不限时，随时回复；也可回「免打扰」交回电脑处理。';
  }

  /** The plain-text form of an approval, for when the card cannot be rendered. */
  function approvalAsText(request, target) {
    const reason = typeof request?.reason === 'string' && request.reason.trim() !== ''
      ? `\n原因：${request.reason.trim()}`
      : '';
    return [
      `🔐 [DSH] 工具待授权 · ${request?.toolName ?? '工具调用'}`,
      reason.trim(),
      '',
      '回复「允许」= 授权执行；回复其它内容 = 拒绝并作为反馈；回复「免打扰」交回电脑处理。',
      waitHint(),
      target.fallback === true ? '（这张卡发给了最近交互的聊天）' : '',
    ].filter((line) => line !== '').join('\n');
  }

  async function onApproval(request, next) {
    // v1's competitive model, kept: the desktop answerer runs from the start, and
    // 「回桌面」 simply stops waiting on Feishu and hands the answer back.
    const desktopAnswer = Promise.resolve().then(() => next());
    if (!approvalInFeishu) return desktopAnswer;
    const sessionId = sessionIdOf(request);
    const target = await resolveTarget(sessionId, await titleFor(request));
    if (target === null) return desktopAnswer;

    const id = String(request?.callId ?? '') || generatedId('approval');
    // The entry object is kept, not looked up again later: answering it runs `forget()`,
    // which removes it from `waiting` before this function resumes — and then the card
    // could never be rewritten (that is exactly how the first draft of this lost the
    // 「已处理」 state).
    const entry = {
      kind: 'approval',
      settle: undefined,
      chatId: target.chatId,
      rootId: target.rootId ?? null,
      workspaceId: target.workspaceId ?? '',
      sessionId,
      cardMessageId: '',
      toolName: String(request?.toolName ?? ''),
      // The owner of this request, for in-app urgent (v1 escalated every card that
      // waits for the user). Resolved lazily by `escalate()` below.
      openId: String(storedOwner?.() ?? ''),
      // The waterfall request itself, so the desktop's forwarded copy can be settled
      // once Feishu answers (`closeRemote`). Identity is the only reliable key.
      request,
      // Filled by a gear click/text so the settled card can state the new preset.
      gear: null,
    };
    let answeredHere = false;
    const decision = new Promise((resolve) => {
      entry.settle = (value) => {
        answeredHere = true;
        resolve(value);
      };
      waiting.set(id, entry);
    });

    let preset = '';
    if (currentPreset !== null) {
      try { preset = String(await currentPreset(sessionId) ?? ''); } catch { preset = ''; }
    }
    const card = approvalCard({
      toolName: request?.toolName ?? '',
      tag: tagOf(id),
      project: projectOf(target),
      cwd: target.cwd ?? '',
      preset: preset === '' ? undefined : preset,
      reason: request?.reason,
      buttons: [
        { label: '✅ 允许', callback: approvalCallback(id, 'allow'), type: 'primary' },
        { label: '📝 允许·工作区内修改', callback: approvalCallback(id, 'allow_edits') },
        { label: '🚀 允许·完全权限', callback: approvalCallback(id, 'allow_yolo'), type: 'danger' },
        { label: '🔕 免打扰·本次', callback: approvalCallback(id, 'desktop') },
        { label: '🔕 免打扰·本会话', callback: approvalCallback(id, 'desktop-session') },
        { label: '⛔ 拒绝', callback: approvalCallback(id, 'deny'), type: 'danger' },
      ],
      hint: target.fallback === true
        ? '这张卡发给了最近交互的聊天（没有绑定的工作区群）。也可以在桌面上回答。'
        : '也可直接回文字（允许 / 拒绝 / 免打扰）。',
      waitHint: waitHint(),
    });
    // A silent window suppresses the *push*, not the request: v1 kept the pending entry so
    // an answer typed in Feishu anyway was still routed, and the desktop always could answer.
    const silenced = await quietActive();
    let posted = true;
    if (silenced) {
      posted = true; // nothing was sent, but nothing failed either
    } else {
      await announceCardPost(sessionId, 'approval');
      try {
        const sent = await sendCardTo(target, card);
        trackCard(entry, sent);
      } catch (error) {
        posted = false;
        logger.warn?.('bridge: approval card send failed', {
          sessionId, chatId: target.chatId, error: String(error?.message ?? error),
        });
      }
    }
    if (!posted) {
      // v1's patch 10: a card that cannot be posted becomes plain text. Returning to the
      // desktop here alone leaves a Feishu user with no trace of the request at all.
      try {
        await sendTextTo(target, approvalAsText(request, target));
        posted = true;
      } catch (error) {
        logger.warn?.('bridge: plain-text approval also failed, deferring to the desktop', {
          sessionId, error: String(error?.message ?? error),
        });
      }
    }
    if (!posted) return desktopAnswer;

    // v1 escalated every card that waits for the user (`urgent_p2p`), best effort.
    if (!silenced) void escalate(entry);
    if (request?.signal !== undefined) {
      const abort = () => settle(id, APPROVAL_CANCEL);
      try {
        request.signal.addEventListener('abort', abort, { once: true });
      } catch { /* not an EventTarget; the race still works */ }
      entry.signal = request.signal;
      entry.abort = abort;
    }

    if (approvalWaitMs > 0) {
      const timer = setTimeout(() => {
        // Time out to the desktop rather than deny, exactly like the question path.
        if (waiting.delete(id)) logger.info?.('bridge: approval timed out in Feishu, deferring to desktop', { sessionId });
      }, approvalWaitMs);
      entry.timer = timer;
      timer.unref?.();
    }

    const answer = await Promise.race([decision, desktopAnswer]);
    forget(id);
    // `answeredHere` is set by the settle closure above, so it tells the two sources
    // apart even though both can produce the literal `'allowed-once'`. When Feishu
    // answered, the desktop's forwarded copy of this request is still pending in the
    // gateway and must be closed explicitly (it only cancels when a REMOTE client
    // answers; an in-process answerer does not).

    if (answer === DEFER_ONCE || answer === DEFER_SESSION) {
      if (answer === DEFER_SESSION) suppressSession(sessionId, '回桌面·本会话');
      await settleCard(entry, answer === DEFER_SESSION ? '🖥️ 已回到桌面（本会话）' : '🖥️ 已回到桌面（本次）',
        [answer === DEFER_SESSION ? '这个会话接下来 24 小时不再发飞书，直接在桌面回答即可。' : '这一次请在桌面上回答。']);
      return desktopAnswer;
    }
    if (answer === APPROVAL_ALLOW || answer === APPROVAL_DENY) {
      // Both sources can produce the literal 'allowed-once'; `answeredHere` is the
      // only discriminator, and it decides both the close and the card wording.
      if (answeredHere) {
        void Promise.resolve(closeRemote?.(request, answer)).then((result) => {
          traceSink?.('remote-event-settle', { ok: result?.ok !== false, ...(result?.reason === undefined ? {} : { reason: result.reason }), ...(result?.matched === undefined ? {} : { event: result.matched }) });
        }).catch(() => {});
        const gearNote = answer === APPROVAL_ALLOW && entry.gear !== null
          ? (entry.gear.ok === true ? [`此后档位：${entry.gear.preset}。`] : [`档位切换失败：${entry.gear.error}（本次已放行）。`])
          : [];
        await settleCard(entry, answer === APPROVAL_ALLOW ? '✅ 已允许' : '⛔ 已拒绝', gearNote);
      } else {
        // The desktop answered with the same vocabulary word: say so, or the card
        // would credit Feishu for a click that never happened.
        await settleCard(entry, '🖥️ 已在桌面处理', ['这一条已在桌面上回答。']);
      }
      return answer;
    }
    // The desktop answered first with anything else (cancel/unavailable): freeze the
    // card too (v1 froze on `EventInteractionResolved`).
    await settleCard(entry, '🖥️ 已在桌面处理', []);
    return answer ?? APPROVAL_CANCEL;
  }

  /** Accept either a bare chat id (old call sites, tests) or a resolved target. */
  function asTarget(value) {
    if (typeof value === 'string') return { chatId: value, rootId: null };
    if (value === null || value === undefined) return { chatId: '', rootId: null };
    return { chatId: value.chatId ?? '', rootId: value.rootId ?? null };
  }

  /** Show the question the chat is currently waiting on. */
  async function showQuestion(batchId, where) {
    const entry = waiting.get(batchId);
    const target = asTarget(where);
    const current = interactions.current(batchId);
    if (entry === undefined || entry.closed === true || current === null) return;
    await announceCardPost(entry.sessionId ?? '', 'question');
    const index = interactions.currentQuestionIndex(batchId);
    if (index < 0) return;
    const question = current.questions[index];
    const options = interactions.questionButtons(index, batchId).map((option) => ({
      label: option.label,
      description: option.description,
      callback: option.callback,
    }));
    // A multi-question batch posts a fresh card for each question. Fold the card
    // that was just answered before the next one can receive the same answer twice.
    await settlePreviousCards(entry, '✅ 已作答', ['下一题见新消息。']);

    // A plan review is a yes/no decision carrying the whole plan, not a form question.
    // dsh-plan-mode sends it down this same waterfall with `intent.kind === 'plan-review'`
    // and the plan in `detail`; rendering it as a generic question is why 「批准计划」
    // looked like an unanswerable list.
    //
    // Buttons are CHINESE (v1's 「✅ 批准·手动 …」 set); the answer batch must name the
    // HOST's own option labels, so each button maps its Chinese label back to the host
    // label at click time.
    const intent = question.intent;
    if (intent !== undefined && intent !== null && String(intent.kind) === 'plan-review') {
      const approveLabel = String(intent.approve ?? '');
      const keepLabel = options.find((option) => option.label !== approveLabel)?.label ?? 'Keep planning';
      let preset = '';
      if (currentPreset !== null) {
        try { preset = String(await currentPreset(entry.sessionId ?? '') ?? ''); } catch { preset = ''; }
      }
      // Each button maps to the host label the answer must carry.
      //
      // 2026-12-01 live defect: the two gear buttons used to carry `host: keepLabel`.
      // dsh-plan-mode reads `selected[0] !== approve` as 「keep planning」
      // (`dsh-plan-mode/lib/index.js:293-295`), so a Feishu click on 「批准·全自动」
      // threw the plan out — exactly the 「我在飞书同意了计划，你却认为被退回了」
      // report, traced as `card-action kind=question reason=submitted`. v1's three
      // buttons are ALL approvals (`claude_notify.py:4049-4051, 3777-3783`): 手动 keeps
      // the gear, 自动编辑/全自动 approve AND switch. `gear` is applied at click time
      // by `applyGear` (nothing read it before).
      const labelMap = [
        { button: '✅ 批准·手动', host: approveLabel },
        { button: '📝 批准·工作区内修改', host: approveLabel, gear: 'workspace-write' },
        { button: '🚀 批准·完全权限', host: approveLabel, gear: 'danger-full-access' },
        { button: '🔕 免打扰·本次', callback: batchControls(batchId, 0).find((control) => control.callback.startsWith('ccbq:x:'))?.callback ?? '' },
        { button: '🔕 免打扰·本会话', callback: batchControls(batchId, 0).find((control) => control.callback.startsWith('ccbq:xs:'))?.callback ?? '' },
        { button: '⛔ 拒绝（文字回复=反馈）', host: keepLabel, feedback: true },
      ];
      // Remember the mapping on the entry so the click/text paths can translate back.
      entry.planLabelMap = labelMap;
      entry.planApproveLabel = approveLabel;
      const planText = String(question.detail ?? question.question ?? '');
      // The .md goes FIRST (v1 PATCH 38), and the card is built from whether the user
      // actually has it: with the attachment the body is a pointer, without it the
      // card still carries the whole plan (2026-12-09: 「已经发送了 md 文件，就不需要
      // 再内部发送计划文字了」).
      const planFile = await sendPlanFile(target, planText, tagOf(batchId));
      const card = planReviewCard({
        plan: planFile ? '' : planText,
        planFile,
        fileTag: tagOf(batchId),
        approveLabel,
        keepLabel,
        tag: tagOf(batchId),
        project: projectOf(target),
        cwd: target.cwd ?? '',
        preset: preset === '' ? undefined : preset,
        buttons: labelMap.map((entry2) => ({
          label: entry2.button,
          callback: entry2.callback ?? questionCallback(batchId, index, labelMap.indexOf(entry2) + 1),
        })),
      });
      try {
        const sent = await sendCardTo(target, card);
        if (entry.closed === true) {
          // The desktop (or a typed reply) answered while the card was in flight:
          // never leave the just-posted buttons active for an already-finished request.
          const handle = { messageId: String(sent?.messageId ?? ''), settled: false, queue: Promise.resolve() };
          if (handle.messageId !== '') {
            cardsOf(entry).push(handle);
            entry.cardMessageId = handle.messageId;
            await settleHandle(entry, handle, entry.closedTitle ?? '✅ 已处理', entry.closedLines ?? []);
          }
          return;
        }
        trackCard(entry, sent);
        if (planFile && entry.cardMessageId === '') {
          logger.warn?.('bridge: the plan file went out but its card did not; there are no buttons to answer with', { chatId: target.chatId });
        }
      } catch (error) {
        logger.warn?.('bridge: plan review card send failed', { chatId: target.chatId, error: String(error?.message ?? error) });
      }
      return;
    }

    const card = questionCard({
      question,
      index,
      total: current.questions.length,
      tag: tagOf(batchId),
      project: projectOf(target),
      options,
    });
    try {
      const sent = await sendCardTo(target, card);
      trackCard(entry, sent);
    } catch (error) {
      logger.warn?.('bridge: question card send failed', { chatId: target.chatId, error: String(error?.message ?? error) });
    }
  }

  async function showSummary(batchId, where) {
    const target = asTarget(where);
    const entry = waiting.get(batchId);
    const current = interactions.current(batchId);
    if (entry === undefined || entry.closed === true || current === null) return;
    await announceCardPost(entry.sessionId ?? '', 'summary');
    await settlePreviousCards(entry, '✅ 已作答', ['请确认并提交答案。']);
    const card = summaryCard({
      rows: interactions.summary(batchId),
      controls: batchControls(batchId, current.questions.length),
    });
    try {
      const sent = await sendCardTo(target, card);
      if (entry.closed === true) {
        const handle = { messageId: String(sent?.messageId ?? ''), settled: false, queue: Promise.resolve() };
        if (handle.messageId !== '') {
          cardsOf(entry).push(handle);
          entry.cardMessageId = handle.messageId;
          await settleHandle(entry, handle, entry.closedTitle ?? '✅ 已处理', entry.closedLines ?? []);
        }
        return;
      }
      trackCard(entry, sent);
    } catch (error) {
      logger.warn?.('bridge: summary card send failed', { chatId: target.chatId, error: String(error?.message ?? error) });
    }
  }

  /** Finish a batch: freeze the card, then resolve the seam promise with the answers. */
  async function completeBatch(batchId) {
    const entry = waiting.get(batchId);
    const current = interactions.current(batchId);
    if (entry === undefined || current === null) return false;
    const answers = current.questions.map((question, index) => {
      const selected = current.answers[index] ?? [];
      return { id: question.id, selected };
    });
    if (!interactions.clear(batchId)) return false;
    forget(batchId);
    // Close the desktop's forwarded copy (same reason as approvals: the gateway only
    // cancels a delivery when a REMOTE client answers, and this answer is in-process).
    void Promise.resolve(closeRemote?.(entry.request, { answers })).then((result) => {
      traceSink?.('remote-event-settle', { ok: result?.ok !== false, ...(result?.reason === undefined ? {} : { reason: result.reason }), ...(result?.matched === undefined ? {} : { event: result.matched }) });
    }).catch(() => {});
    // v1's patch 33d: freeze the card the moment the batch settles, so a stale button
    // can never answer whatever is pending *next*. Never awaited: the seam promise is
    // what unblocks the agent, and a failed PATCH must not hold the turn hostage.
    const plan = current.questions.some((question) => String(question.intent?.kind ?? '') === 'plan-review');
    const gearNote = entry.gear !== null && entry.gear !== undefined
      ? (entry.gear.ok === true ? [`此后档位：${entry.gear.preset}。`] : [`档位切换失败：${entry.gear.error}（本次已批准）。`])
      : [];
    // Mark the request closed before the first await so a late incoming question
    // or summary cannot post another live card while the PATCHes are in flight.
    const settlement = settleCard(entry, plan ? (entry.planRejected === true ? '📝 计划未批准' : '✅ 计划已批准') : '✅ 已提交',
      plan
        ? [entry.planRejected === true ? '反馈已交回模型，继续规划。' : '计划已批准，下一步开始执行。', ...gearNote]
        : [`已回答 ${answers.length} 题；完整答复随会话输出送达。`, ...gearNote]);
    entry.settle({ answers });
    // Callers await the visible result before answering the click. The agent seam
    // was already released above, so a slow Feishu PATCH never holds the turn.
    return settlement;
  }

  async function onQuestions(request, next) {
    const desktopAnswer = Promise.resolve().then(() => next());
    if (!questionInFeishu) return desktopAnswer;
    const sessionId = sessionIdOf(request);
    const target = await resolveTarget(sessionId, await titleFor(request));
    if (target === null) return desktopAnswer;

    const questions = Array.isArray(request?.questions) ? request.questions : [];
    if (questions.length === 0) return desktopAnswer;

    const batchId = String(request?.wait?.callId ?? request?.callId ?? '') || generatedId('question');
    interactions.register({
      requestId: batchId,
      sessionId,
      chatId: target.chatId,
      kind: 'question',
      questions: questions.map((question) => ({
        id: String(question.id),
        question: String(question.question ?? ''),
        detail: question.detail,
        header: question.header,
        options: Array.isArray(question.options) ? question.options : [],
        multiSelect: question.multiSelect === true,
        // dsh-plan-mode's review marker: `{kind:'plan-review', approve:'Approve'}`.
        // Kept on the question (not the batch) because a batch could in principle mix
        // kinds, and the card renderer needs it per question.
        intent: question.intent ?? null,
      })),
    });

    // Kept by reference for the same reason as the approval entry: answering the batch
    // forgets it, and the card could no longer be rewritten afterwards.
    const entry = {
      kind: 'question',
      settle: undefined,
      chatId: target.chatId,
      rootId: target.rootId ?? null,
      sessionId,
      cardMessageId: '',
      questionIds: questions.map((question) => String(question.id)),
      firstQuestion: String(questions[0]?.question ?? ''),
      openId: String(storedOwner?.() ?? ''),
      // The waterfall request, so `completeBatch` can close the desktop's copy.
      request,
      // Set by a plan-review gear answer (批准·自动编辑/全自动).
      gear: null,
      // Set when the batch is a plan review that ended in Keep planning.
      planRejected: false,
    };
    let answeredHere = false;
    const answer = new Promise((resolve, reject) => {
      entry.settle = (value) => {
        answeredHere = true;
        if (value instanceof Error) reject(value);
        else resolve(value);
      };
      waiting.set(batchId, entry);
    });

    // Same rule as approvals: during 静默时段 the batch is registered but no card is pushed.
    const silenced = await quietActive();
    if (!silenced) await showQuestion(batchId, target);

    if (questionWaitMs > 0) {
      const timer = setTimeout(() => {
        // Time out to the desktop rather than deny: the user may still be looking
        // at the browser card.
        if (waiting.delete(batchId)) {
          interactions.clear(batchId);
          logger.info?.('bridge: question timed out in Feishu, falling back to desktop', { sessionId });
        }
      }, questionWaitMs);
      entry.timer = timer;
      timer.unref?.();
    }
    // v1 escalated the question card too (burst-first there; every card here — the
    // burst state lived in v1's hook-local file, which DSH does not have).
    if (!silenced) void escalate(entry);

    let result;
    try {
      result = await Promise.race([answer, desktopAnswer]);
    } catch (error) {
      logger.warn?.('bridge: question channel failed, falling back to desktop', {
        sessionId, error: String(error?.message ?? error),
      });
      return desktopAnswer;
    }
    const answered = entry;
    forget(batchId);
    if (result === DEFER_ONCE || result === DEFER_SESSION) {
      if (result === DEFER_SESSION) suppressSession(sessionId, '回桌面·本会话');
      await settleCard(answered, result === DEFER_SESSION ? '🖥️ 已回到桌面（本会话）' : '🖥️ 已回到桌面（本次）',
        [result === DEFER_SESSION ? '这个会话接下来 24 小时不再发飞书。' : '这一次请在桌面上回答。']);
      return desktopAnswer;
    }
    // The desktop answered first: freeze the Feishu card so its buttons cannot answer
    // whatever is pending next (v1 froze on `EventInteractionResolved`). `completeBatch`
    // already froze it when Feishu answered, so only the desktop-win path reaches here.
    if (!answeredHere) await settleCard(answered, '🖥️ 已在桌面处理', []);
    return result;
  }

  /**
   * Handle one card click.
   * @param {object} payload the raw card-callback payload
   * @returns {Promise<{handled: boolean, kind?: string, reason?: string}>}
   */
  async function handleCardAction(payload) {
    const action = readCardAction(payload);
    if (action === null) return { handled: false, reason: 'no-callback' };
    let clicked = null;
    for (const entry of waiting.values()) {
      const handle = cardsOf(entry).find((item) => item.messageId === action.messageId);
      if (handle !== undefined) { clicked = handle; handle.willAck = true; break; }
    }
    const result = await handleCardActionInner(action);
    // Approval resolution happens just after settle() releases the waterfall; give
    // that microtask chain a moment to stamp the replacement for the clicked card.
    if (clicked !== null && clicked.replacement === undefined) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 60);
        timer.unref?.();
      });
    }
    if (result !== null && clicked?.replacement !== undefined) {
      return { ...result, card: clicked.replacement };
    }
    return result;
  }

  /** Apply one already-parsed callback; the public wrapper attaches the ACK card. */
  async function handleCardActionInner(action) {

    const approval = parseApprovalCallback(action.callback);
    if (approval !== null) {
      const entry = waiting.get(approval.requestId);
      if (entry === undefined || entry.kind !== 'approval') {
        return { handled: true, kind: 'approval', reason: 'expired' };
      }
      if (approval.decision === 'desktop') {
        settle(approval.requestId, DEFER_ONCE);
        return { handled: true, kind: 'approval', reason: 'desktop' };
      }
      if (approval.decision === 'desktop-session') {
        settle(approval.requestId, DEFER_SESSION);
        return { handled: true, kind: 'approval', reason: 'desktop-session' };
      }
      // v1's gear buttons (claude_notify.py:4212-4213): allow AND switch the session's
      // preset. DSH's equivalent of v1's CLI gears is the permission preset, applied
      // through the same write path the desktop /permission command uses. Best effort:
      // a failed switch must not eat the allow.
      if (approval.decision === 'allow_edits' || approval.decision === 'allow_yolo') {
        const preset = approval.decision === 'allow_yolo' ? 'danger-full-access' : 'workspace-write';
        const applied = await applyGear(entry, preset);
        entry.gear = applied;
        settle(approval.requestId, APPROVAL_ALLOW);
        return {
          handled: true,
          kind: 'approval',
          reason: approval.decision,
          preset,
          gear: applied,
        };
      }
      settle(approval.requestId, approval.decision === 'allow' ? APPROVAL_ALLOW : APPROVAL_DENY);
      return { handled: true, kind: 'approval', reason: approval.decision };
    }

    const control = parseBatchCallback(action.callback);
    if (control !== null) {
      const entry = waiting.get(control.requestId);
      if (entry === undefined || entry.kind !== 'question') {
        return { handled: true, kind: 'question', reason: 'expired' };
      }
      if (control.action === 'desktop' || control.action === 'desktop-session') {
        settle(control.requestId, control.action === 'desktop' ? DEFER_ONCE : DEFER_SESSION);
        return { handled: true, kind: 'question', reason: control.action };
      }
      if (control.action === 'submit') {
        if (!interactions.allAnswered(control.requestId)) {
          await showQuestion(control.requestId, entry);
          return { handled: true, kind: 'question', reason: 'not-every-question-answered' };
        }
        await completeBatch(control.requestId);
        return { handled: true, kind: 'question', reason: 'submitted' };
      }
      interactions.reAnswer(control.requestId, control.questionIndex);
      await showQuestion(control.requestId, entry);
      return { handled: true, kind: 'question', reason: 're-answer' };
    }

    if (action.callback.startsWith('askq:')) {
      // Resolve the request this button belongs to from the callback itself. The
      // newest pending question may belong to another chat or session.
      let requestId = '';
      const parts = action.callback.split(':');
      if (parts.length === 5 && parts[1] === 'v2') {
        try { requestId = Buffer.from(parts[2], 'base64url').toString('utf8'); } catch { requestId = ''; }
      }
      if (requestId === '') requestId = interactions.current()?.requestId ?? '';
      const current = requestId === '' ? null : interactions.current(requestId);
      const entry = requestId === '' ? undefined : waiting.get(requestId);
      if (current === null || entry === undefined || entry.kind !== 'question') {
        // A button from an older batch must be refused as a callback mismatch when
        // another question is live (the callback grammar test pins that reason);
        // with nothing pending it is simply expired.
        const live = interactions.current();
        if (live !== null && requestId !== '' && live.requestId !== requestId) {
          return { handled: true, kind: 'question', reason: 'callback-mismatch' };
        }
        return { handled: true, kind: 'question', reason: 'expired' };
      }
      const index = interactions.currentQuestionIndex(requestId);

      // A plan-review card has MORE buttons than the host question has options
      // (approve / keep / two gears / two defers / deny): the callback's numeric tail
      // indexes the button row, not the options, so `interactions.answer`'s numeric
      // lookup either picks the wrong option or falls through to `custom` — which is
      // exactly how a 「批准·全自动」 click submitted a raw callback string and the host
      // answered 「keep planning」 (2026-12-01). Resolve through the label map instead,
      // where every button names the host label it must carry.
      if (Array.isArray(entry.planLabelMap) && entry.planLabelMap.length > 0) {
        const tail = Number.parseInt(action.callback.split(':').pop() ?? '', 10);
        const button = Number.isFinite(tail) && String(tail) === (action.callback.split(':').pop() ?? '')
          ? entry.planLabelMap[tail - 1]
          : undefined;
        if (button === undefined || entry.planApproveLabel === undefined) {
          return { handled: true, kind: 'question', reason: 'unknown-plan-button' };
        }
        const question = current.questions[index];
        if (question === undefined) return { handled: true, kind: 'question', reason: 'expired' };
        const answer = {
          id: question.id,
          selected: [String(button.host)],
          ...(button.feedback === true ? { custom: '用户在飞书拒绝了计划' } : {}),
        };
        const applied = interactions.answerWithValue(current.requestId, index, answer);
        if (applied.accepted === false) {
          return { handled: true, kind: 'question', reason: applied.reason };
        }
        // The gear buttons approve AND switch, exactly like v1's plan card
        // (claude_notify.py:3777-3783). Best effort: a failed switch still approves.
        let gear = null;
        if (button.gear !== undefined) {
          gear = await applyGear(entry, button.gear);
          entry.gear = gear;
        }
        if (button.feedback === true) entry.planRejected = true;
        await completeBatch(current.requestId);
        return {
          handled: true,
          kind: 'question',
          reason: button.feedback === true ? 'plan-rejected' : 'plan-approved',
          ...(gear === null ? {} : { gear, preset: button.gear }),
        };
      }

      const result = interactions.answer(current.requestId, index, action.callback);
      if (result.accepted === false) {
        // Consumed, never treated as free text.
        return { handled: true, kind: 'question', reason: result.reason };
      }
      if (interactions.needsConfirmation(requestId) && interactions.allAnswered(requestId)) {
        await showSummary(current.requestId, entry);
        return { handled: true, kind: 'question', reason: 'awaiting-confirmation' };
      }
      if (interactions.needsConfirmation(requestId)) {
        await showQuestion(current.requestId, entry);
        return { handled: true, kind: 'question', reason: 'next-question' };
      }
      await completeBatch(current.requestId);
      return { handled: true, kind: 'question', reason: 'submitted' };
    }

    return { handled: false, reason: 'unknown-callback' };
  }

  /**
   * Phrases that hand the interaction back to the desktop (v1 patch 33a's text form).
   * Matched on the whole message so 「回桌面上看看」 is not swallowed as a command.
   */
  /** Phrases that hand the interaction back to the desktop (v1 patch 33a's text form).
   *  DSH renames them 免打扰: the desktop UI is already live, so this silences the push. */
  const DEFER_TEXT = /^(回桌面|回到桌面|桌面处理|免打扰|本会话免打扰|这个会话免打扰|本会话回桌面|这个会话回桌面)$/;

  /** One line for the numbered menu: what is waiting, by name (never a raw id). */
  function describeEntry(id) {
    const entry = waiting.get(id);
    if (entry === undefined) return '';
    if (entry.kind === 'approval') {
      return `（${entry.toolName === '' ? '工具调用' : entry.toolName}）`;
    }
    const question = entry.firstQuestion === '' ? '提问' : `「${entry.firstQuestion.slice(0, 30)}」`;
    return `（${question}）`;
  }

  /**
   * Tell the user something about a message they just sent (the ambiguity menu).
   *
   * The runtime treats `handled: true` as "consumed, nothing else to do", so a notice
   * that only lived in the return value would never reach the chat — the user would see
   * their 「允许」 vanish. Sent best-effort: a failed notice must not unsettle anything.
   */
  async function notice(chatId, text, rootId = '') {
    if (typeof chatId !== 'string' || chatId === '') return;
    try {
      if (typeof rootId === 'string' && rootId !== '') {
        await rest.replyText(rootId, text, { inThread: true });
      } else {
        await rest.sendText(chatId, text);
      }
    } catch (error) {
      logger.warn?.('bridge: ambiguity notice failed', { chatId, error: String(error?.message ?? error) });
    }
  }

  /**
   * Answer one question batch by id with free text — the numbered-menu path.
   *
   * The single-pending path below walks `interactions.current()`, which only ever sees
   * the newest batch; the menu must address an older one by number, so the same answer
   * flow is reproduced against an explicit (id, entry).
   *
   * @param {string} requestId the batch to answer
   * @param {object} entry its waiting entry
   * @param {string} text the remainder after the number
   * @param {string} chatId the chat the reply came from
   */
  async function answerQuestionEntry(requestId, entry, text, chatId) {
    if (DEFER_TEXT.test(text)) {
      settle(requestId, /本会话|这个会话/.test(text) ? DEFER_SESSION : DEFER_ONCE);
      return { handled: true, kind: 'question', reason: 'desktop' };
    }
    const current = interactions.current(requestId);
    if (current === null) {
      return { handled: true, kind: 'question', display: '这批提问已经不在等待状态了。', reason: 'expired' };
    }
    const index = interactions.currentQuestionIndex(requestId);
    if (index < 0) return { handled: false };
    const question = current.questions[index];
    const { answer, display } = parseQuestionAnswer(question, text);
    const applied = interactions.answerWithValue(requestId, index, answer);
    if (applied.accepted === false) return { handled: true, reason: applied.reason };
    if (interactions.needsConfirmation(requestId) && interactions.allAnswered(requestId)) {
      await showSummary(requestId, entry);
      return { handled: true, kind: 'question', display, reason: 'awaiting-confirmation' };
    }
    if (interactions.needsConfirmation(requestId)) {
      await showQuestion(requestId, entry);
      return { handled: true, kind: 'question', display, reason: 'next-question' };
    }
    await completeBatch(requestId);
    void chatId;
    return { handled: true, kind: 'question', display, reason: 'submitted' };
  }

  /**
   * Treat a plain chat message as an answer to what is on screen.
   *
   * Approvals are answerable by text too — v1's hook did exactly that when the card
   * could not be rendered. Without it the plain-text fallback would be a dead end.
   *
   * When SEVERAL things are pending in this chat, a bare 「允许」 is ambiguous — v1
   * answered with a numbered menu and required 「<编号> <答复>」; the same rule applies
   * here. A single pending item behaves exactly as before.
   *
   * @param {{chatId: string, text: string, threadId?: string, rootId?: string,
   *          topicScoped?: boolean}} input
   * @returns {Promise<{handled: boolean, kind?: string, display?: string, reason?: string}>}
   */
  async function handleText({ chatId, text, threadId = '', rootId = '', topicScoped }) {
    const trimmed = String(text ?? '').trim();
    const noticeRoot = topicScoped === true ? String(rootId ?? '') : '';

    /**
     * A pending card knows the topic root it was posted into. Text from that topic
     * may answer it; text from the group timeline or another topic may not.
     *
     * `topicScoped === undefined` is the old direct-call contract used by unit tests
     * and callers predating topics; runtime always supplies the explicit boolean.
     */
    const mayAnswer = (entry) => {
      if (chatId && entry.chatId && String(chatId) !== String(entry.chatId)) return false;
      if (topicScoped === true) {
        return noticeRoot !== '' && String(entry.rootId ?? '') === noticeRoot;
      }
      if (topicScoped === false) return String(entry.rootId ?? '') === '';
      return true;
    };

    // Pending items for this chat, in registration order — the numbering the menu shows.
    const pendingHere = [...waiting.entries()]
      .filter(([id, entry]) => waiting.get(id) !== undefined
        && (entry.kind === 'approval' || entry.kind === 'question')
        && mayAnswer(entry));

    /** `<编号> <答复>` for the numbered menu; null when the message has no number. */
    const numbered = /^(\d+)\s*[\s,，:：]?\s*(.+)$/.exec(trimmed);

    if (pendingHere.length > 1) {
      const menu = pendingHere.map(([id, entry], index) => {
        const what = entry.kind === 'approval'
          ? `审批${describeEntry(id)}`
          : `提问${describeEntry(id)}`;
        return `  ${index + 1}. ${what}`;
      });
      if (numbered !== null) {
        const picked = Number.parseInt(numbered[1], 10);
        const choice = pendingHere[picked - 1];
        if (choice === undefined) {
          const text = `序号 ${picked} 超出范围（1-${pendingHere.length}）。当前有 ${pendingHere.length} 个待回复：\n${menu.join('\n')}`;
          await notice(chatId, text, noticeRoot);
          return { handled: true, kind: 'ambiguous', display: text, reason: 'bad-number' };
        }
        const [id, entry] = choice;
        const rest = numbered[2].trim();
        if (entry.kind === 'approval') {
          if (DEFER_TEXT.test(rest)) {
            settle(id, /本会话|这个会话/.test(rest) ? DEFER_SESSION : DEFER_ONCE);
            return { handled: true, kind: 'approval', reason: 'desktop' };
          }
          if (APPROVE_WORDS.test(rest)) {
            settle(id, APPROVAL_ALLOW);
            return { handled: true, kind: 'approval', display: rest, reason: 'allow' };
          }
          if (DENY_WORDS.test(rest)) {
            settle(id, APPROVAL_DENY);
            return { handled: true, kind: 'approval', display: rest, reason: 'deny' };
          }
          const hint = `第 ${picked} 项是审批，请回复「${picked} 允许」或「${picked} 拒绝」。`;
          await notice(chatId, hint);
          return { handled: true, kind: 'approval', display: hint, reason: 'bad-approval-answer' };
        }
        // Question: feed the remainder through the normal question path by temporarily
        // narrowing the current batch, so the rest of this function handles it.
        const narrowed = await answerQuestionEntry(id, entry, rest, chatId);
        return narrowed;
      }
      const text = `当前有 ${pendingHere.length} 个待回复：\n${menu.join('\n')}\n请回复「<编号> <答复>」，例如「1 允许」。`;
      await notice(chatId, text, noticeRoot);
      return { handled: true, kind: 'ambiguous', display: text, reason: 'needs-number' };
    }

    // --- a single pending approval behaves exactly as before -------------------
    for (const [id, entry] of waiting) {
      if (entry.kind !== 'approval') continue;
      if (!mayAnswer(entry)) continue;
      if (DEFER_TEXT.test(trimmed)) {
        const sessionWide = /本会话|这个会话/.test(trimmed);
        settle(id, sessionWide ? DEFER_SESSION : DEFER_ONCE);
        return { handled: true, kind: 'approval', reason: sessionWide ? 'desktop-session' : 'desktop' };
      }
      // Text gears: DSH terms (「允许并完全权限」 / 「允许并工作区内修改」) plus v1
      // aliases (「允许并全自动」 / 「允许并自动编辑」) allow AND switch preset, best effort.
      if (/^(允许[并·\s]*(完全权限|工作区内修改|全自动|自动编辑)|(完全权限|工作区内修改|全自动|自动编辑)允许)$/i.test(trimmed)) {
        const isFull = /完全权限|全自动/.test(trimmed);
        const preset = isFull ? 'danger-full-access' : 'workspace-write';
        const label = isFull ? '完全权限' : '工作区内修改';
        const gear = await applyGear(entry, preset);
        entry.gear = gear;
        settle(id, APPROVAL_ALLOW);
        return { handled: true, kind: 'approval', display: `允许（此后${label}）`, reason: 'allow-with-gear', preset, gear };
      }
      if (APPROVE_WORDS.test(trimmed)) {
        settle(id, APPROVAL_ALLOW);
        return { handled: true, kind: 'approval', display: trimmed, reason: 'allow' };
      }
      if (DENY_WORDS.test(trimmed)) {
        settle(id, APPROVAL_DENY);
        return { handled: true, kind: 'approval', display: trimmed, reason: 'deny' };
      }
      // Anything else is not an approval answer; let the question path see it.
    }

    // Pick the pending question that belongs to THIS chat/topic. Looking only at
    // the newest globally registered request let another session's prompt hide it.
    const questionChoice = pendingHere.find(([, entry]) => entry.kind === 'question');
    if (questionChoice === undefined) return { handled: false };
    const [requestId, entry] = questionChoice;
    const current = interactions.current(requestId);
    if (current === null) return { handled: false };

    if (DEFER_TEXT.test(trimmed)) {
      const sessionWide = /本会话|这个会话/.test(trimmed);
      settle(current.requestId, sessionWide ? DEFER_SESSION : DEFER_ONCE);
      return { handled: true, kind: 'question', reason: sessionWide ? 'desktop-session' : 'desktop' };
    }

    // A plan review answered by words: 「批准/通过」 is the intent's approve label,
    // anything else is feedback the host will hand back to the model (Keep planning).
    const planIntent = current.questions[interactions.currentQuestionIndex(requestId)]?.intent;
    if (planIntent !== null && planIntent !== undefined && String(planIntent.kind) === 'plan-review') {
      const index2 = interactions.currentQuestionIndex(requestId);
      const planQuestion = current.questions[index2];
      const approveLabel = String(planIntent.approve ?? '');
      // Text gears for the plan card: DSH terms (「批准并完全权限」 / 「批准·工作区内修改」)
      // plus v1 aliases (「批准并全自动」 / 「批准·自动编辑」) approve AND switch.
      const gearWords = /^(?:批准|通过|同意)[并·\s]*(完全权限|工作区内修改|全自动|自动编辑)$/i.exec(trimmed);
      if (gearWords !== null && approveLabel !== '') {
        const applied = interactions.answerWithValue(current.requestId, index2, {
          id: planQuestion.id, selected: [approveLabel],
        });
        if (applied.accepted === false) return { handled: true, reason: applied.reason };
        const preset = /完全权限|全自动/.test(gearWords[1]) ? 'danger-full-access' : 'workspace-write';
        const gear = await applyGear(entry, preset);
        entry.gear = gear;
        await completeBatch(requestId);
        return { handled: true, kind: 'question', display: trimmed, reason: 'plan-approved', preset, gear };
      }
      if (/^(批准|通过|同意|approve|yes|y)$/i.test(trimmed) && approveLabel !== '') {
        const applied = interactions.answerWithValue(current.requestId, index2, {
          id: planQuestion.id, selected: [approveLabel],
        });
        if (applied.accepted === false) return { handled: true, reason: applied.reason };
        await completeBatch(requestId);
        return { handled: true, kind: 'question', display: approveLabel, reason: 'plan-approved' };
      }
      // Any other words: Keep planning with the text as feedback (custom).
      const applied = interactions.answerWithValue(current.requestId, index2, {
        id: planQuestion.id,
        selected: [planQuestion.options?.find((option) => option.label !== approveLabel)?.label ?? 'Keep planning'],
        custom: trimmed,
      });
      if (applied.accepted === false) return { handled: true, reason: applied.reason };
      entry.planRejected = true;
      await completeBatch(requestId);
      return { handled: true, kind: 'question', display: trimmed, reason: 'plan-feedback' };
    }

    const index = interactions.currentQuestionIndex(requestId);
    if (index < 0) return { handled: false };
    const question = current.questions[index];
    const { answer, display } = parseQuestionAnswer(question, text);
    const applied = interactions.answerWithValue(current.requestId, index, answer);
    if (applied.accepted === false) return { handled: true, reason: applied.reason };

    if (interactions.needsConfirmation(requestId) && interactions.allAnswered(requestId)) {
      await showSummary(current.requestId, entry);
      return { handled: true, kind: 'question', display, reason: 'awaiting-confirmation' };
    }
    if (interactions.needsConfirmation(requestId)) {
      await showQuestion(current.requestId, entry);
      return { handled: true, kind: 'question', display, reason: 'next-question' };
    }
    await completeBatch(requestId);
    return { handled: true, kind: 'question', display, reason: 'submitted' };
  }

  /** Is anything waiting on a Feishu answer right now? */
  function pendingCount() {
    return waiting.size;
  }

  /** Forget everything, e.g. on shutdown. */
  function clear() {
    const closing = [];
    for (const [id, entry] of [...waiting.entries()]) {
      // The cards outlive this bridge instance. Fold them before dropping the
      // in-memory entries, and hand still-waiting requests back to the desktop so
      // their handlers finish instead of hanging on an answer that can never arrive.
      closing.push(settleCard(entry, '⚠️ 连接已重置', ['请在桌面重新处理，或稍后重新发送。']));
      forget(id);
      try { entry.settle?.(DEFER_ONCE); } catch { /* already settled */ }
    }
    interactions.clear();
    return Promise.allSettled(closing);
  }

  /**
   * Register both answerers on the plugin context.
   *
   * Every step is guarded: an older host without one of the seams must still load
   * the rest of the plugin, and a throwing listener must not take the host down.
   *
   * @param {object} ctx
   * @returns {{approval: boolean, questions: boolean}}
   */
  function registerSeams(ctx) {
    const registered = { approval: false, questions: false };
    if (typeof ctx?.on !== 'function') return registered;
    try {
      ctx.on('approval/request', (request, next) => onApproval(request, next).catch((error) => {
        logger.warn?.('bridge: approval handler failed, deferring to desktop', { error: String(error?.message ?? error) });
        return next();
      }));
      registered.approval = true;
    } catch (error) {
      logger.warn?.('bridge: approval seam unavailable', { error: String(error?.message ?? error) });
    }
    try {
      ctx.on('user-questions/request', (request, next) => onQuestions(request, next).catch((error) => {
        logger.warn?.('bridge: question handler failed, deferring to desktop', { error: String(error?.message ?? error) });
        return next();
      }));
      registered.questions = true;
    } catch (error) {
      logger.warn?.('bridge: user-questions seam unavailable', { error: String(error?.message ?? error) });
    }
    return registered;
  }

  return {
    registerSeams,
    /** The two seam answerers, so a launcher can own the registration lifetime. */
    onApproval,
    onQuestions,
    handleCardAction,
    handleText,
    pendingCount,
    clear,
    /**
     * Where a session's messages belong.
     *
     * Async now: besides the binding and v1's "freshest chat" fallback it can resolve the
     * session's **workspace group** and create one (see `group-router.js`). The desktop
     * completion notice uses the same answer, which is why it lives on the bridge.
     *
     * @param {string} sessionId
     * @param {string} [title] used as the topic root inside the workspace group
     */
    deliveryForSession: resolveTarget,
    /** Sessions currently kept on the desktop (「回桌面·本会话」), for `/config`. */
    suppressedSessions,
    /** Is this session suppressed right now? (the completion notice checks it) */
    desktopSuppressed,
    // Exposed for tests and for the settings page's "waiting" indicator.
    waitingIds: () => [...waiting.keys()],
    now,
  };
}
