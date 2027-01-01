/**
 * Runtime orchestrator.
 *
 * The layer that did not exist: it connects inbound Feishu events to a DSH session,
 * streams that session into a living progress card, routes interactions back to the
 * correct conversation, and answers with text.
 *
 * Every dependency is injected. That is not decoration — it is what makes the whole
 * flow testable offline, which is the only way to know "message in ⇒ reply out"
 * works without asking a person to type into a phone.
 *
 * Behaviour worth stating explicitly, because each is a v1 bug:
 *
 *  - **Routing decides the session, and an unbound chat gets an explanation** rather
 *    than silently borrowing another workspace's session.
 *  - **The quiet-hours gate suppresses the push, not the work.** The session still
 *    runs; only the card stays on the desktop.
 *  - **A duplicate event is dropped before it can start a second turn.**
 *  - **Card updates are coalesced** into one push per interval.
 */

import { EventType } from './events.js';
import { answerCard, formatElapsed, formatTimestamp, splitMessage, truncateText } from './text.js';
import { messageText } from './session/mapper.js';
import {
  parseCommand, parseSwitch, parseWorkspace, formatSessionList, helpText, stripMention,
  parseModelSwitch, parseReasoning, parseReminder, formatModelList, MODES,
} from './commands.js';
import { STATUS } from './progress/card.js';
import { archiveCallback, parseArchiveCallback, parseCommandCallback } from './interaction/callback.js';
import { normalizeCardAction } from './interaction/bridge.js';
import { settledCard } from './interaction/cards.js';
import { prepareCardMarkdown } from './feishu/markdown.js';
import { imageMediaType } from './feishu/rest.js';
import { MODE_REPLY, effectiveDisplay, isDisplayMode, nextDisplayMode } from './display-mode.js';
import { forgetTopicOwner, lookupTopicOwner, recordTopicOwner } from './routing/topics.js';
import {
  archiveConfirmCard, archivePickerCard, configCard, currentCard, dirCard, helpCard, historyCard, langCard, modeCard, modelCard, versionCard,
  reasoningCard, sessionListCard, statusCard, workspacePickerCard,
} from './interaction/command-cards.js';

const DEFAULT_FLUSH_MS = 800;

/**
 * Normalise a Feishu `im.message.receive_v1` payload.
 *
 * Feishu sends the message body as a JSON *string* inside `content`, which is easy
 * to miss and then treat as an empty message.
 *
 * @param {object} payload the parsed event envelope
 * @returns {{messageId: string, chatId: string, chatType: string, text: string,
 *            openId: string, threadId: string, rootId: string, mentions: any[]} | null}
 */
export function normalizeInbound(payload) {
  const event = payload?.event ?? payload;
  const message = event?.message;
  if (message === undefined || typeof message.message_id !== 'string') return null;

  let text = '';
  let contentObject = null;
  const content = message.content;
  if (typeof content === 'string') {
    try {
      const parsed = JSON.parse(content);
      contentObject = parsed !== null && typeof parsed === 'object' ? parsed : null;
      text = typeof parsed?.text === 'string' ? parsed.text : '';
    } catch {
      text = content;
    }
  } else if (content !== null && typeof content === 'object') {
    contentObject = content;
    if (typeof content.text === 'string') text = content.text;
  }

  // Non-text message types. v1 sent incoming images into the session as attachments;
  // v2 dropped them silently, which read as 「机器人收到图片没反应」. The keys are
  // resolved to bytes later (in buildPrompt) because the download needs the message id
  // this envelope carries.
  const messageType = typeof message.message_type === 'string' ? message.message_type : '';
  const imageKeys = [];
  let fileName = '';
  if (messageType === 'image') {
    if (typeof contentObject?.image_key === 'string' && contentObject.image_key !== '') {
      imageKeys.push(contentObject.image_key);
    }
  } else if (messageType === 'file') {
    fileName = typeof contentObject?.file_name === 'string' ? contentObject.file_name : '';
  } else if (messageType === 'post') {
    // Rich text carries text and `img` nodes in the same tree. Flatten the text and
    // collect every image key in reading order: dropping the img nodes was another
    // silent "I sent a picture and it disappeared" path, distinct from the bad
    // resource URL. The title is part of the readable message too.
    const flatten = (node) => {
      if (typeof node === 'string') return node;
      if (node === null || typeof node !== 'object') return '';
      if (node.tag === 'img' && typeof node.image_key === 'string' && node.image_key !== '') {
        imageKeys.push(node.image_key);
        return '';
      }
      if (typeof node.content === 'string') return node.content;
      if (typeof node.text === 'string') return node.text;
      if (Array.isArray(node)) return node.map(flatten).join('');
      if (node.content !== undefined && node.content !== null) return flatten(node.content);
      return '';
    };
    const localized = contentObject?.content === undefined
      ? Object.values(contentObject ?? {}).find((value) => (
        value !== null && typeof value === 'object' && value.content !== undefined
      ))
      : null;
    const post = localized ?? contentObject;
    const title = flatten(post?.title);
    const body = flatten(post?.content);
    text = [title, body].filter((part) => part !== '').join('\n');
  }

  return {
    messageId: message.message_id,
    chatId: typeof message.chat_id === 'string' ? message.chat_id : '',
    chatType: typeof message.chat_type === 'string' ? message.chat_type : 'p2p',
    // The thread an answer must go back to: a reply in a topic stays in the topic.
    threadId: typeof message.thread_id === 'string' ? message.thread_id : '',
    // Feishu identifies the thread itself as `omt_…`, and its first message as
    // `root_id` (`om_…`). Outbound topic headings only know the latter, so keeping
    // both is what makes a desktop-created topic findable from an inbound text.
    rootId: typeof message.root_id === 'string' ? message.root_id : '',
    parentId: typeof message.parent_id === 'string' ? message.parent_id : '',
    text,
    messageType,
    imageKey: imageKeys[0] ?? '',
    imageKeys,
    fileName,
    openId: event?.sender?.sender_id?.open_id ?? '',
    mentions: Array.isArray(message.mentions) ? message.mentions : [],
  };
}

/**
 * @param {object} deps
 * @param {object} deps.rest Feishu REST client
 * @param {object} deps.sessions DSH session adapter
 * @param {object} deps.routing routing store
 * @param {object} deps.quiet quiet-hours evaluator
 * @param {object} deps.interactions interaction manager
 * @param {object} deps.progress progress card factory
 * @param {object} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {number} [deps.flushMs]
 */

/**
 * Compose the completion notice.
 *
 * v1 sent more than a fixed sentence: the point of the notice is to answer 「跑完了吗」
 * without opening the desktop, so it has to carry the outcome and, when there was text,
 * the last thing the agent said. A failing turn says so and quotes the error.
 */
function completionNotice(event, lastText, limit, head) {
  const failed = event.type === EventType.Error;
  const title = head ?? (failed ? `❌ 任务失败：${event.error ?? '未知错误'}` : '✅ 任务已完成。');
  const tail = typeof lastText === 'string' && lastText.trim() !== '' ? lastText.trim() : '';
  if (tail === '') return title;
  const clipped = tail.length > limit ? `${tail.slice(0, limit)}…` : tail;
  return `${title}\n\n${clipped}`;
}

/**
 * Render the numbered workspace picker.
 *
 * A group has to be able to bind without knowing an absolute path: the user knows the
 * folder's name in DSH, so that is what the list shows and what the number selects.
 */
export function formatWorkspaceList(workspaces) {
  const list = Array.isArray(workspaces) ? workspaces : [];
  if (list.length === 0) return 'DSH 里还没有工作区：先在桌面里打开一个文件夹，或用 /bind <目录路径> 直接绑定。';
  const rows = list.map((entry, index) => `  ${index + 1}. ${entry.title || entry.path || entry.workspaceId}`);
  return ['DSH 里已有的工作区：', ...rows].join('\n');
}

/** Local, minute-level display for a scheduled task timestamp. */
function reminderTime(value) {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return '';
  return time.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function createRuntime(deps) {
  const logger = deps.logger ?? { info() {}, warn() {}, error() {} };
  /**
   * Optional external diagnostics sink (the host half passes its activation trace).
   *
   * The desktop-session watch is otherwise invisible: 「桌面跑完了，飞书没响」 looks the
   * same whether the subscription never fired or the notice found no chat, and the host
   * logger's output is not reachable from the settings page.
   */
  const diag = typeof deps.trace === 'function' ? deps.trace : () => {};

  // Last time each session's completion was announced. Keyed by session, because two
  // conversations finishing a second apart are two pieces of news, while one
  // conversation settling twice is one.
  const completionNotifiedAt = new Map();
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  /** When this activation started, for /status's uptime (v1 showed one). */
  const startedAt = now();

  /**
   * The last thing each **desktop** session said, so its completion notice can quote the
   * result. Bounded: a long-lived desktop would otherwise accumulate one string per
   * session forever. Keyed by session id, exactly like the notice throttle.
   */
  const externalText = new Map();
  /**
   * session id → files the turn declared via `present` (`deliverables/presented`).
   * The completion notice's 「产出」 line answers 「文件在哪」 without opening the
   * desktop. Same bound as the text map.
   */
  const externalFiles = new Map();
  /**
   * session id → when its current turn started (`turn/start`).
   *
   * Needed for the 「只有长任务才通知」 threshold: the notice is about a job finishing, and a
   * two-second chat reply is not a job. Same bound as the text map.
   */
  const externalTurnStarted = new Map();
  const EXTERNAL_TEXT_LIMIT = 64;
  /**
   * session id → the latest `todo/write` list, for `/todo`. Bounded like the text map:
   * the model rewrites the list every step, so only the newest one per session matters.
   */
  const latestTodos = new Map();

  /**
   * One-shot command cards (currently the archive confirmation) that have already
   * been claimed. Feishu can deliver the same card click twice or a slow client can
   * be tapped again while the archive call is in flight; the handler must not run
   * the destructive action twice. Bounded because card ids never need to outlive a
   * normal session's lifetime here.
   */
  const claimedActionCards = new Set();
  const CLAIMED_ACTION_LIMIT = 500;

  /**
   * The last few inbound messages and what became of each.
   *
   * A Feishu message that silently goes nowhere is the hardest failure to diagnose
   * from a chat window: 「没有反应」 could mean the event never arrived, the gate dropped
   * it, the binding was missing, or the session seam threw. This ring answers which
   * one, from the settings page, without a log hunt.
   */
  /**
   * Sessions the user sent back to the desktop (v1's `desktop_sessions`, 24 h).
   *
   * Read from the persisted state so a restart does not resurrect a Feishu card the user
   * already dismissed — but filtered by expiry here, because the stored entry only has an
   * `until`.
   */
  function suppressedSessions() {
    const list = deps.stateStore?.state?.desktopSessions ?? {};
    const at = now();
    return Object.keys(list).filter((sessionId) => {
      const until = Number(list[sessionId]?.until ?? 0);
      return Number.isFinite(until) && until > at;
    });
  }

  const inboundLog = [];
  const INBOUND_LOG_LIMIT = 20;
  function rememberInbound(payload, result) {
    let entry;
    try {
      const inbound = normalizeInbound(payload);
      entry = {
        at: now(),
        eventType: payload?.header?.event_type ?? '',
        messageId: inbound?.messageId ?? '',
        chatId: inbound?.chatId ?? '',
        chatType: inbound?.chatType ?? '',
        openId: inbound?.openId ?? '',
        text: (inbound?.text ?? '').slice(0, 80),
        outcome: result?.handled === true ? 'handled' : 'dropped',
        kind: result?.kind ?? result?.reason ?? 'unknown',
      };
    } catch (error) {
      entry = { at: now(), outcome: 'error', kind: String(error?.message ?? error) };
    }
    inboundLog.push(entry);
    if (inboundLog.length > INBOUND_LOG_LIMIT) inboundLog.shift();
    logger.info?.(`cc-connect: inbound ${entry.outcome} ${entry.kind} chat=${entry.chatId || '-'}`);
    return entry;
  }

  /**
   * The behavioural switches, resolved once with v1's defaults.
   *
   * These are not decoration: each one is read somewhere below, and the test suite
   * has a case that flips it and asserts the difference. The previous version of this
   * project shipped config keys with no reader — the audit called that out and it is
   * not being repeated.
   */
  const policy = {
    groupOnly: deps.behaviour?.groupOnly !== false,
    groupReplyAll: deps.behaviour?.groupReplyAll !== false,
    threadIsolation: deps.behaviour?.threadIsolation !== false,
    replyToTrigger: deps.behaviour?.replyToTrigger !== false,
    replyInThread: deps.behaviour?.replyInThread !== false,
    urgent: deps.behaviour?.urgent === true,
    // v1's group_qa and its switches; `/config` reports all of them.
    groupQa: deps.behaviour?.groupQa !== false && deps.behaviour?.takeoverDesktopTopic !== false,
    groupCreate: deps.behaviour?.groupCreate !== false,
    approvalWaitSeconds: Number.isFinite(deps.behaviour?.approvalWaitSeconds) ? deps.behaviour.approvalWaitSeconds : 0,
    questionWaitSeconds: Number.isFinite(deps.behaviour?.questionWaitSeconds) ? deps.behaviour.questionWaitSeconds : 0,
    waitReminderSeconds: Number.isFinite(deps.behaviour?.waitReminderSeconds) ? deps.behaviour.waitReminderSeconds : 0,
    replyFooter: deps.behaviour?.replyFooter !== false,
    // Only speak up about a turn that ran at least this long. 0 = notify every turn, which
    // is what made 「每次完成都发提醒」 feel like noise.
    completionMinSeconds: Number.isFinite(deps.behaviour?.completionMinSeconds)
      ? deps.behaviour.completionMinSeconds
      : 60,
    completionThrottleSeconds: Number.isFinite(deps.behaviour?.completionThrottleSeconds)
      ? deps.behaviour.completionThrottleSeconds
      : 180,
    // The permission preset is not a plugin setting: it lives in the host's
    // `permissionPresets` service, and `/mode` reaches it through `deps.host`.
    // Keeping a `defaultMode` key here would be a switch that changes nothing.
    model: typeof deps.behaviour?.model === 'string' ? deps.behaviour.model : '',
    reasoningEffort: typeof deps.behaviour?.reasoningEffort === 'string' ? deps.behaviour.reasoningEffort : '',
    allowFrom: Array.isArray(deps.feishu?.allowFrom) ? deps.feishu.allowFrom : [],
    rateLimitMaxMessages: Number.isFinite(deps.behaviour?.rateLimitMaxMessages) ? deps.behaviour.rateLimitMaxMessages : 20,
    rateLimitWindowSecs: Number.isFinite(deps.behaviour?.rateLimitWindowSecs) ? deps.behaviour.rateLimitWindowSecs : 60,
    queueMaxDepth: Number.isFinite(deps.behaviour?.queueMaxDepth) ? deps.behaviour.queueMaxDepth : 5,
    maxTurnTimeMins: Number.isFinite(deps.behaviour?.maxTurnTimeMins) ? deps.behaviour.maxTurnTimeMins : 0,
    idleTimeoutMins: Number.isFinite(deps.behaviour?.idleTimeoutMins) ? deps.behaviour.idleTimeoutMins : 0,
    streamPreview: deps.display?.streamPreview !== false,
    // v1 progress_style: only `card` and `legacy` render differently; `compact` was a v1
    // card variant that this plugin never implemented, so it normalises to `card` instead
    // of being a third option with no behaviour.
    progressStyle: deps.display?.progressStyle === 'legacy' ? 'legacy' : 'card',
    // The display MODE (v1 display_mode) overrides the individual panel switches.
    displayMode: isDisplayMode(deps.display?.mode) ? deps.display.mode : 'full',
    ...(function displayFromMode() {
      const effective = effectiveDisplay(deps.display ?? {});
      return { displayThinking: effective.thinking, displayTools: effective.tools, displayUpdates: effective.updates };
    })(),
    language: deps.behaviour?.language === 'en' ? 'en' : 'zh',
    logLevel: deps.behaviour?.logLevel ?? 'info',
  };

  /** `开` / `关`, for the `/config` summary. */
  const flag = (value) => (value === true ? '开' : '关');

  /** `provider/model` → the two halves, for matching against the catalog. */
  function parseSelection(text) {
    const slash = text.indexOf('/');
    if (slash <= 0 || slash === text.length - 1) return null;
    return { provider: text.slice(0, slash), model: text.slice(slash + 1) };
  }

  const flushMs = Number.isFinite(deps.flushMs)
    ? deps.flushMs
    : (Number.isFinite(deps.display?.streamPreviewIntervalMs) && deps.display.streamPreviewIntervalMs > 0
      ? deps.display.streamPreviewIntervalMs
      : DEFAULT_FLUSH_MS);

  /**
   * chatId|topicId → { sessionId, turns, ... }.
   *
   * `turns` is ordered by submission. Each user prompt owns a turn record with
   * its own progress card, answer buffer, inbound reply target and timers; a new
   * prompt never edits the previous turn's terminal card.
   */
  const conversations = new Map();
  const MAX_TURN_HISTORY = 20;
  const MAX_CARD_RETRIES = 5;
  const deliveryFailures = [];
  let turnSequence = 0;
  const stats = { handled: 0, ignored: 0, failed: 0 };

  function noteDeliveryFailure(kind, fields = {}) {
    deliveryFailures.push({ at: now(), kind, ...fields });
    if (deliveryFailures.length > 20) deliveryFailures.shift();
  }

  /** openId → timestamps of recent messages, for the inbound rate limit. */
  const senders = new Map();
  /** Sliding-window rate limit. Returns true when the message may proceed. */
  /** openId → timestamp of the last 「消息发送过快」 notice, so the notice cannot flood. */
  const limitedNoticedAt = new Map();

  function allowSender(openId) {
    if (policy.rateLimitMaxMessages <= 0) return true;
    const windowMs = policy.rateLimitWindowSecs * 1000;
    const current = now();
    const history = (senders.get(openId) ?? []).filter((stamp) => current - stamp < windowMs);
    if (history.length >= policy.rateLimitMaxMessages) {
      senders.set(openId, history);
      return false;
    }
    history.push(current);
    senders.set(openId, history);
    return true;
  }

  /**
   * Should this dropped message also get the 「too fast」 reply?
   *
   * v1 answered every rate-limited message (「⏳ 消息发送过快，请稍后再试。」). Copying that
   * literally turns the limit into its own flood: the limit exists precisely because the
   * sender is bursting. So the notice is allowed once per window per sender — the user
   * still learns why nothing happened, and the chat does not fill with the explanation.
   */
  function shouldWarnRateLimited(openId) {
    const windowMs = Math.max(1000, policy.rateLimitWindowSecs * 1000);
    const current = now();
    const last = limitedNoticedAt.get(openId);
    if (last !== undefined && current - last < windowMs) return false;
    limitedNoticedAt.set(openId, current);
    return true;
  }

  function keyFor(chatId, topicId) {
    // Thread isolation off means every topic in a chat shares one session, which is
    // exactly what v1 did with `thread_isolation = false`.
    const suffix = policy.threadIsolation ? (topicId ?? '') : '';
    return `${chatId}\u0000${suffix}`;
  }

  function conversationFor(chatId, topicId) {
    const key = keyFor(chatId, topicId);
    let entry = conversations.get(key);
    if (entry === undefined) {
      entry = {
        chatId, topicId, sessionId: '', follow: null, lastActivity: now(),
        turns: [],
        lastInbound: null,
        lastText: '',
        workspacePath: '',
      };
      conversations.set(key, entry);
    }
    return entry;
  }

  /**
   * The session's title, or '' when the host has none.
   *
   * The `session` object delivered with `session/event` has no title field at all — the
   * title is a `session/title` projection — so the notice used to print only the raw id no
   * matter what the user had named the session. Prefer the injected resolver, fall back to
   * anything the event happened to carry.
   */
  async function resolveSessionTitle(sessionId, session) {
    const direct = typeof session?.title === 'string' ? session.title.trim() : '';
    if (direct !== '') return direct;
    if (typeof deps.sessionTitle !== 'function') return '';
    try {
      const resolved = await deps.sessionTitle(sessionId);
      return typeof resolved === 'string' ? resolved.trim() : '';
    } catch (error) {
      logger.warn?.('cc-connect: title lookup failed', { sessionId, error: String(error?.message ?? error) });
      return '';
    }
  }

  /**
   * The desktop completion notice, as v1's hook sent it.
   *
   * v1's desktop hook sent a card headed 「✅ 任务完成」 (green) or
   * 「🔔 … 等待你操作」 (orange), body = 项目 / 标题 / 详情 / 会话 / 路径 / 时间.
   * v2 turned that into one plain sentence, which loses the project, the folder and the
   * formatting — «桌面对话结束没有消息提醒» was partly about the notice being unrecognisable.
   *
   * @param {{failed: boolean, title: string, sessionId: string, workspacePath: string,
   *          deliverables?: string[], lastText: string, at: number}} input
   */
  function desktopNoticeCard(input) {
    const lines = [];
    // The title is what identifies the work to a person; the id is only a fallback for a
    // session the host never named (and even then it is a small footnote, not the headline).
    const title = String(input.title ?? '').trim();
    if (title !== '') lines.push(`**会话**：${title}`);
    const dir = input.workspacePath !== '' ? input.workspacePath : '';
    if (dir !== '') lines.push(`**目录**：\`${dir}\``);
    // Files the turn delivered (`present`), newest last, at most five: 「文件在哪」 is the
    // other question the notice exists to answer, and it used to require the desktop.
    const deliverables = Array.isArray(input.deliverables) ? input.deliverables : [];
    if (deliverables.length > 0) {
      const shown = deliverables.slice(-5).map((path) => `\`${path}\``);
      const more = deliverables.length > shown.length ? `（另有 ${deliverables.length - shown.length} 个）` : '';
      lines.push(`**产出**：${shown.join(' · ')}${more}`);
    }
    lines.push(`**时间**：${formatTimestamp(input.at)}`);
    if (title === '') lines.push(`**会话 ID**：\`${input.sessionId}\``);

    const elements = [{ tag: 'markdown', content: prepareCardMarkdown(lines.join('\n')) }];
    const tail = String(input.lastText ?? '').trim();
    if (tail !== '') {
      elements.push({ tag: 'hr' });
      elements.push({ tag: 'markdown', content: prepareCardMarkdown(truncateText(tail, 800)) });
    }
    return {
      schema: '2.0',
      config: { wide_screen_mode: true },
      header: {
        // The header is the **kind of news** and nothing else: 「✅ [DSH] 任务完成」. The
        // session's name is already the first line of the body, and repeating it in the
        // header made the title appear twice and pushed the header long.
        title: { tag: 'plain_text', content: input.failed ? '❌ [DSH] 任务失败' : '✅ [DSH] 任务完成' },
        template: input.failed ? 'red' : 'green',
      },
      body: { elements },
    };
  }

  /**
   * Remember that a person actually wrote in this chat.
   *
   * v1 fell back to 「最近与该 agent 交互过的聊天」 when a desktop session had no group of
   * its own. v2 fell back to its *bindings* instead — and those are the groups v2 created
   * for itself, so notices went to empty, unfamiliar groups while the user's real group
   * never saw one.
   *
   * @param {{chatId: string, chatType?: string}} inbound
   */
  function rememberChat(inbound) {
    const chatId = String(inbound?.chatId ?? '');
    if (chatId === '') return;
    const state = deps.stateStore?.state;
    if (state === undefined || state === null) return;
    if (state.recentChats === undefined || state.recentChats === null) state.recentChats = {};
    state.recentChats[chatId] = { ts: now(), chatType: String(inbound?.chatType ?? '') };
    deps.stateStore.scheduleSave?.();
  }

  /**
   * Turn one inbound message into what `session/prompt` accepts.
   *
   * A plain text message stays a string. An **image** message is downloaded
   * (`rest.getMessageResource`) and base64-encoded into the host's native image part —
   * no extra upload, the `session/prompt` contract carries
   * `content: [{type:'image', mediaType, data, name}, …]` directly. A **file** message
   * cannot be forwarded (the model needs a readable local path we do not have), so the
   * user is told so instead of being silently ignored — the exact silence the v1 audit
   * called out. A **post** (rich text) was already flattened into `text` by
   * {@link normalizeInbound}.
   *
   * @param {object} inbound normalised inbound
   * @returns {Promise<string|{text: string, image?: {base64: string, mediaType: string, name?: string}}>}
   */
  async function buildPrompt(inbound) {
    const text = stripMention(inbound.text).trim();
    const keys = Array.isArray(inbound.imageKeys) && inbound.imageKeys.length > 0
      ? inbound.imageKeys
      : (typeof inbound.imageKey === 'string' && inbound.imageKey !== '' ? [inbound.imageKey] : []);
    if (keys.length > 0) {
      const images = [];
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        let resource;
        try {
          resource = await deps.rest.getMessageResource(inbound.messageId, key, 'image');
        } catch (error) {
          const which = keys.length > 1 ? `（第 ${index + 1}/${keys.length} 张）` : '';
          throw new Error(`图片取回失败${which}：${error?.message ?? error}`);
        }
        const mediaType = imageMediaType(resource?.bytes, resource?.contentType);
        if (mediaType === '') {
          const which = keys.length > 1 ? `（第 ${index + 1}/${keys.length} 张）` : '';
          throw new Error(`图片格式不受支持${which}：仅支持 PNG、JPEG、WebP 和 GIF。`);
        }
        const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length);
        images.push({
          base64: Buffer.from(resource.bytes).toString('base64'),
          mediaType,
          name: `feishu-image-${index + 1}.${extension}`,
        });
      }
      return {
        text: text === ''
          ? (images.length === 1 ? '（用户发来一张图片）' : `（用户发来 ${images.length} 张图片）`)
          : text,
        images,
      };
    }
    if (inbound.messageType === 'image') {
      throw new Error('图片取回失败：消息中没有 image_key。');
    }
    if (inbound.messageType === 'file') {
      throw new Error(`暂不支持直接接收文件「${inbound.fileName || inbound.text}」：请把文件放进工作区目录后在桌面里引用，或把关键内容粘贴为文字发来。`);
    }
    return text;
  }

  function liveTurns(entry) {
    return (entry?.turns ?? []).filter((turn) => turn.state === 'queued' || turn.state === 'running');
  }

  function activeTurnCount(entry) {
    return liveTurns(entry).length;
  }

  function sleep(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  /** The Feishu message a card callback came from, in either envelope shape. */
  function actionCardId(payload) {
    return String(payload?.open_message_id ?? payload?.context?.open_message_id ?? '');
  }

  /**
   * Replace a clicked one-shot command card with a compact, button-less outcome.
   *
   * The interaction bridge has the same guarantee for its own cards. Command cards
   * previously kept their buttons forever, so the archive confirmation remained an
   * active destructive control after it had already been used. Bounded retries mirror
   * the bridge because losing this PATCH silently leaves the dangerous button behind.
   */
  async function patchActionCard(payload, title, lines) {
    const messageId = actionCardId(payload);
    if (messageId === '') return false;
    const card = settledCard(title, lines);
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await deps.rest.updateCard(messageId, card);
        return true;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await sleep(40 * 2 ** (attempt - 1));
      }
    }
    logger.warn?.('cc-connect: could not retire command card', {
      messageId, title, error: String(lastError?.message ?? lastError),
    });
    return false;
  }

  /** Create a turn record. The card starts in 「排队中」 until DSH starts the turn. */
  function newTurn(entry, inbound, sessionId) {
    turnSequence += 1;
    const card = deps.progress.create(sessionId, String(inbound?.text ?? '').slice(0, 60));
    if (typeof deps.progress.queued === 'function') deps.progress.queued(card);
    else { card.status = 'queued'; card.dirty = true; }
    return {
      seq: turnSequence,
      inbound,
      sessionId,
      card,
      cardMessageId: '',
      legacySent: 0,
      state: 'queued',
      turnNo: null,
      answerText: '',
      lastText: '',
      createdAt: now(),
      startedAt: 0,
      timer: null,
      turnTimer: null,
      flushing: null,
      /** '' | 'sealing' | 'sealed' — a newer interaction card now follows this one. */
      cardSealed: '',
      retryAttempt: 0,
      canceling: false,
      suppressPush: false,
    };
  }

  function updateTurnState(entry, turn, state, stateEvent = null) {
    if (turn.state === 'done') return;
    turn.state = state;
    if (state === 'running' && turn.startedAt === 0) turn.startedAt = now();
    if (stateEvent !== null) deps.progress.apply(turn.card, stateEvent);
  }

  /** Cancel the conversation's live turn(s) and settle their cards. */
  async function cancelCurrentTurn(inbound) {
    const entry = conversationFor(inbound.chatId, conversationTopicFor(inbound) || null);
    if (entry.sessionId === '') {
      await reply(inbound, '没有可以取消的会话。');
      return;
    }
    await deps.sessions.cancelSession(entry.sessionId);
    const active = liveTurns(entry).filter((turn) => turn.state === 'running');
    // If the host has not reported a start yet, still release the pending turns:
    // otherwise a cancel that races startup would leave the card and slot forever.
    const targets = active.length > 0 ? active : liveTurns(entry);
    for (const turn of targets) {
      turn.canceling = true;
      turn.state = 'done';
      clearTurnTimers(turn);
      deps.progress.cancel(turn.card);
      await flushTurn(entry, turn, { force: true, manual: true });
    }
    await reply(inbound, '已取消。');
  }

  /**
   * Hand the conversation to a different session (or to no session).
   *
   * The old follow stream must stop before the new one starts: its callbacks keep
   * a reference to this same entry, so an unfollowed old stream would otherwise
   * write its events, answers and terminal states into the new session's cards.
   */
  async function retireConversation(entry, reason = 'session-changed') {
    const oldSession = entry.sessionId;
    const turns = liveTurns(entry);
    for (const turn of turns) {
      turn.canceling = true;
      turn.state = 'done';
      clearTurnTimers(turn);
      deps.progress.cancel(turn.card);
      await flushTurn(entry, turn, { force: true, manual: true });
    }
    if (oldSession !== '') {
      try { deps.sessions.unfollowSession(oldSession); } catch (error) {
        logger.warn?.(`cc-connect: unfollow during ${reason} failed: ${error?.message ?? error}`);
      }
    }
    diag('session-retired', { sessionId: oldSession || undefined, reason, turns: turns.length });
    entry.turns = [];
  }

  /**
   * v1's answer footer (`composeRichStatusFooter`): elapsed time, then whatever else is
   * known about the turn.
   *
   * v1 could also print the model, the reasoning effort, token counts and the context
   * percentage. DSH's follow stream does not hand us token usage, so those are omitted
   * rather than invented. The workspace path IS shown: 「这个群对应哪个目录」 is the thing
   * people get confused about, and we know it exactly.
   */
  function answerFooter(entry, turn) {
    if (policy.replyFooter !== true) return '';
    const started = turn?.startedAt || turn?.createdAt || now();
    const lines = [`⏱ ${formatElapsed(Math.max(0, now() - started), policy.language)}`];
    if (typeof policy.model === 'string' && policy.model !== '') lines.push(policy.model);
    if (typeof entry.workspacePath === 'string' && entry.workspacePath !== '') lines.push(entry.workspacePath);
    return lines.join('\n');
  }

  /**
   * Remember which DSH conversation a Feishu topic belongs to when our own
   * threaded reply is what created or continued that topic.
   *
   * A top-level group message initially has no `thread_id`: it is routed to the
   * group/chat conversation. Replying with `reply_in_thread` is what turns that
   * message into a topic root. Without recording that fact here, the next message
   * *inside the new topic* looks like an ownerless new topic and gets a second
   * session. The root id is already known before Feishu returns; a returned thread
   * id is an additional alias, not a requirement.
   *
   * @param {object} inbound the message we answered
   * @param {{messageId?: string, rootId?: string, threadId?: string}} [sent] reply receipt
   * @param {string} [hint] the session that produced the reply, when the caller knows it
   * @returns {boolean} whether ownership was newly persisted (or already agreed)
   */
  function rememberOpenedTopic(inbound, sent, hint = '') {
    if (inbound === null || typeof inbound !== 'object') return false;
    if (inbound.chatType === 'p2p' || !policy.threadIsolation || !policy.replyInThread) return false;
    const state = deps.stateStore?.state;
    if (state === undefined || state === null || typeof state !== 'object') return false;
    const chatId = String(inbound.chatId ?? '');
    if (chatId === '') return false;

    const openedAtTopLevel = String(inbound.threadId ?? '') === '';
    const rootId = openedAtTopLevel
      ? String(inbound.messageId ?? '')
      : String(inbound.rootId || sent?.rootId || '');
    const threadId = String(inbound.threadId || sent?.threadId || '');
    if (rootId === '' && threadId === '') return false;

    const key = keyFor(chatId, inbound.threadId || null);
    const entry = conversations.get(key);
    // Exact only: after `/new` or `/unbind` the group default must not be mistaken
    // for this topic's session merely because `reply()` is sending the confirmation.
    const binding = typeof deps.routing.resolveExact === 'function'
      ? deps.routing.resolveExact(chatId, inbound.threadId || null)
      : null;
    const sessionId = String(hint || entry?.sessionId || binding?.sessionId || '');
    if (sessionId === '') return false;

    const recorded = recordTopicOwner(state, {
      chatId,
      sessionId,
      ...(rootId === '' ? {} : { rootId }),
      ...(threadId === '' ? {} : { threadId }),
      ts: now(),
    });
    if (recorded === false) return false;

    // `topicRoots` is what interaction cards use to find the thread to post into.
    // Reuse the real root of this conversation's first topic; a session which already
    // has an unrelated root is left untouched rather than silently moved.
    if (!state.topicRoots || typeof state.topicRoots !== 'object') state.topicRoots = {};
    const cacheKey = `${chatId}|${sessionId}`;
    const cached = state.topicRoots[cacheKey];
    if (rootId !== '' && (cached === undefined || cached?.rootId === rootId)) {
      state.topicRoots[cacheKey] = {
        ...(cached ?? {}),
        rootId,
        ts: now(),
        ...(cached === undefined ? { titled: false } : {}),
      };
    }
    deps.stateStore.scheduleSave?.();
    diag('topic-linked', {
      chatId, sessionId,
      ...(rootId === '' ? {} : { rootId }),
      ...(threadId === '' ? {} : { threadId }),
    });
    return true;
  }

  /**
   * Post a card with the same routing a text reply would get.
   *
   * v1's `SendCard` replied into the trigger's thread when `reply_in_thread` was on and
   * posted a new message otherwise. Sending every card to the bare chat id put the
   * progress card in the group timeline while the answers went into the topic — the two
   * halves of the same turn ended up in different places.
   */
  async function sendCardRouted(entry, turn, card) {
    const inbound = turn?.inbound;
    if (inbound === null || inbound === undefined) return deps.rest.sendCard(entry.chatId, card);
    if (inbound.messageId === '') return deps.rest.sendCard(entry.chatId, card);

    // Same rule as `reply()`: the reply is what opens/continues the topic.
    const inThread = policy.replyInThread && inbound.chatType !== 'p2p';
    if (typeof deps.rest.replyCard === 'function') {
      try {
        const sent = await deps.rest.replyCard(inbound.messageId, card, { inThread });
        if (inThread) rememberOpenedTopic(inbound, sent, turn?.sessionId || entry.sessionId);
        return sent;
      } catch (error) {
        // A card that cannot be threaded is still worth posting: losing the progress card
        // entirely is worse than showing it in the timeline.
        logger.warn?.(`cc-connect: threaded card failed, posting to the chat: ${error?.message ?? error}`);
      }
    }
    return deps.rest.sendCard(entry.chatId, card);
  }

  function clearTurnTimers(turn) {
    if (turn.timer !== null) { clearTimeout(turn.timer); turn.timer = null; }
    if (turn.turnTimer !== null) { clearTimeout(turn.turnTimer); turn.turnTimer = null; }
  }

  function scheduleTurnFlush(entry, turn, delay = flushMs) {
    if (turn.state === 'done' && turn.card.dirty !== true) return;
    if (turn.timer !== null) return;
    turn.timer = setTimeout(() => {
      turn.timer = null;
      void flushTurn(entry, turn).then((ok) => {
        // A failed push re-arms itself through retryTurn; a successful one with
        // newer state still pending schedules the ordinary coalesced flush.
        if (ok !== false && turn.card.dirty === true && turn.timer === null) scheduleTurnFlush(entry, turn);
      });
    }, delay);
    turn.timer.unref?.();
  }

  function retryTurn(entry, turn) {
    if (turn.retryAttempt >= MAX_CARD_RETRIES) {
      noteDeliveryFailure('card-retry-exhausted', {
        sessionId: turn.sessionId, turn: turn.turnNo ?? undefined, messageId: turn.cardMessageId || undefined,
      });
      diag('card-flush-failed', {
        sessionId: turn.sessionId, turn: turn.turnNo ?? undefined, kind: 'card',
        attempts: turn.retryAttempt, messageId: turn.cardMessageId || undefined,
      });
      return;
    }
    const delay = Math.min(2_000, 100 * 2 ** Math.max(0, turn.retryAttempt - 1));
    scheduleTurnFlush(entry, turn, delay);
  }

  /**
   * Put a fresh progress card at the tail after an interaction has been answered.
   *
   * The old card was frozen with 「等待操作」 before the question/approval was posted.
   * Its history is carried into the new card, but its message id is deliberately
   * forgotten: future state changes are appended in a new message instead of
   * patching a card that now sits above several newer messages.
   */
  function rotateSealedCard(turn) {
    if (turn?.cardSealed !== 'sealed') return false;
    turn.cardSealed = '';
    if (turn.card === null) return false;
    const previous = turn.card;
    const fresh = deps.progress.create(turn.sessionId, previous.title);
    if (Array.isArray(previous.thinking)) fresh.thinking = previous.thinking;
    if (Array.isArray(previous.tools)) fresh.tools = previous.tools;
    if (Array.isArray(previous.updates)) fresh.updates = previous.updates;
    // Events that arrived after the answer were applied to the old state object
    // before this rotation. Keep a terminal/cancelled transition; only a plain
    // progress event leaves it at 「等待操作」 and means work has resumed.
    fresh.status = previous.status === STATUS.Waiting ? STATUS.Running : previous.status;
    fresh.error = previous.error ?? '';
    fresh.dirty = true;
    turn.card = fresh;
    turn.cardMessageId = '';
    turn.retryAttempt = 0;
    return true;
  }

  /**
   * Freeze this turn's current progress card just before the bridge posts a
   * question/approval card below it. Updating the older card afterwards would make
   * Feishu pull the reader back to the top of the topic on every progress tick.
   * The replacement status card is created at the tail when the agent resumes.
   */
  async function pauseProgressCards(sessionId) {
    if (policy.progressStyle === 'legacy' || sessionId === '') return 0;
    let paused = 0;
    for (const entry of conversations.values()) {
      for (const turn of entry.turns ?? []) {
        if (turn.sessionId !== sessionId || turn.state !== 'running' || turn.cardSealed !== '') continue;
        paused += 1;
        if (turn.timer !== null) {
          clearTimeout(turn.timer);
          turn.timer = null;
        }
        if (turn.cardMessageId === '') {
          // No progress message exists yet. The first post-resume flush will create
          // it below the interaction card.
          turn.cardSealed = 'sealed';
          continue;
        }
        turn.cardSealed = 'sealing';
        if (typeof deps.progress.wait === 'function') deps.progress.wait(turn.card);
        else { turn.card.status = STATUS.Waiting; turn.card.dirty = true; }
        await flushTurn(entry, turn, { force: true, manual: true });
        if (turn.cardSealed === 'sealing') turn.cardSealed = 'sealed';
        // A failed final PATCH leaves a dirty flag; retrying it automatically after
        // the question arrives would move the reader back up to this old card.
        if (turn.timer !== null) {
          clearTimeout(turn.timer);
          turn.timer = null;
        }
      }
    }
    return paused;
  }

  /**
   * The current Feishu topic for a live turn. This is more precise than the
   * session-level routing fallback: a chat-bound session can appear in several
   * topics, while an approval/question belongs to the topic of the turn which
   * raised it. Returning its original root keeps that card in front of the user
   * instead of silently posting it into an older topic of the same session.
   */
  function activeTurnDelivery(sessionId) {
    let chosen = null;
    for (const entry of conversations.values()) {
      for (const turn of liveTurns(entry)) {
        if (turn.sessionId !== sessionId || turn.state !== 'running') continue;
        const inbound = turn.inbound;
        if (inbound === null || inbound === undefined) continue;
        const chatId = String(inbound.chatId ?? '');
        const rootId = String(inbound.threadId ?? '') === ''
          ? String(inbound.messageId ?? '')
          : String(inbound.rootId ?? '');
        if (chatId === '' || rootId === '') continue;
        if (chosen === null || (turn.seq ?? 0) > (chosen.seq ?? 0)) {
          chosen = {
            seq: turn.seq ?? 0,
            chatId,
            rootId,
            workspaceId: deps.routing.workspaceOfSession?.(sessionId)?.id ?? '',
            cwd: String(entry.workspacePath ?? ''),
          };
        }
      }
    }
    if (chosen === null) return null;
    const { seq: _seq, ...target } = chosen;
    return target;
  }

  /**
   * Push one turn's card now, creating it the first time and patching afterwards.
   *
   * One turn never has two outbound writes in flight. `dirty` is restored when a
   * write fails, so the next attempt still carries the state that was lost — the
   * old code cleared it first and never retried.
   */
  async function flushTurn(entry, turn, options = {}) {
    if (turn === undefined || turn === null || turn.card === null) return true;
    if (turn.suppressPush === true) return true;

    if (policy.progressStyle === 'legacy') {
      if (turn.flushing !== null) return turn.flushing;
      turn.flushing = flushLegacy(entry, turn).finally(() => { turn.flushing = null; });
      return turn.flushing;
    }

    if (turn.flushing !== null) {
      if (options.force === true || turn.card.dirty === true) {
        return turn.flushing.then(() => flushTurn(entry, turn, options));
      }
      return turn.flushing;
    }

    if (turn.cardSealed === 'sealed') rotateSealedCard(turn);
    const dirty = deps.progress.takeDirty(turn.card);
    if (!dirty && options.force !== true) return true;
    const card = deps.progress.render(turn.card);

    turn.flushing = (async () => {
      try {
        if (turn.cardMessageId === '') {
          const sent = await sendCardRouted(entry, turn, card);
          const messageId = String(sent?.messageId ?? '');
          if (messageId === '') throw new Error('card send returned no message id');
          turn.cardMessageId = messageId;
        } else {
          await deps.rest.updateCard(turn.cardMessageId, card);
        }
        turn.retryAttempt = 0;
        diag('card-flush', {
          sessionId: turn.sessionId, turn: turn.turnNo ?? undefined,
          messageId: turn.cardMessageId, ok: true, kind: 'progress',
        });
        return true;
      } catch (error) {
        // Keep the unsent state dirty; a later event or retry merges onto it.
        turn.card.dirty = true;
        turn.retryAttempt += 1;
        diag('card-retry', {
          sessionId: turn.sessionId, turn: turn.turnNo ?? undefined,
          messageId: turn.cardMessageId || undefined, attempt: turn.retryAttempt,
          ok: false, error: String(error?.message ?? error).slice(0, 160),
        });
        logger.warn?.(`cc-connect: progress push failed: ${error?.message ?? error}`);
        return false;
      }
    })();
    const run = turn.flushing;
    turn.flushing = null;
    // Mark in-flight while the promise is pending (the IIFE may settle synchronously
    // on a fake transport, hence the explicit assignment through a holder).
    const holder = run.then((ok) => {
      if (turn.flushing === holder) turn.flushing = null;
      if (ok === false && options.manual !== true) retryTurn(entry, turn);
      else if (turn.card.dirty === true && turn.timer === null && turn.flushing === null) scheduleTurnFlush(entry, turn);
      return ok;
    });
    turn.flushing = holder;
    return holder;
  }

  /** Send whatever appeared since the last push as plain text (legacy style). */
  async function flushLegacy(entry, turn) {
    const card = turn.card;
    const lines = [];
    for (let index = turn.legacySent; index < card.thinking.length; index += 1) {
      lines.push(`💭 ${card.thinking[index].text}`);
    }
    for (let index = turn.legacySent; index < card.tools.length; index += 1) {
      lines.push(`🔧 ${card.tools[index].name}`);
    }
    for (let index = turn.legacySent; index < card.updates.length; index += 1) {
      lines.push(card.updates[index].text);
    }
    const sent = Math.max(card.thinking.length, card.tools.length, card.updates.length);
    card.dirty = false;
    if (lines.length === 0) return true;
    try {
      await deps.rest.sendText(entry.chatId, lines.join('\n'));
      turn.legacySent = sent;
      return true;
    } catch (error) {
      // Restore both the cursor and the dirty flag so a retry does not lose lines.
      card.dirty = true;
      turn.retryAttempt += 1;
      logger.warn?.(`cc-connect: progress push failed: ${error?.message ?? error}`);
      retryTurn(entry, turn);
      return false;
    }
  }

  /** In-app urgent reminder, best effort: a missing permission must not fail the send. */
  async function maybeUrgent(entry, turn, messageId) {
    const recipient = turn?.inbound?.openId;
    if (!recipient) return;
    try {
      await deps.rest.urgent(messageId, recipient);
    } catch (error) {
      logger.warn?.(`cc-connect: urgent skipped: ${error?.message ?? error}`);
    }
  }

  function scheduleFlush(entry) {
    // Kept for call sites that only hold the conversation; flush its live turns.
    // Stream preview off means "do not push while the turn runs"; the final flush at
    // completion still happens, so nothing is lost.
    if (!policy.streamPreview) return;
    for (const turn of liveTurns(entry)) scheduleTurnFlush(entry, turn);
  }

  /**
   * Send text back into the conversation the message came from.
   *
   * Three v1 switches meet here: `replyToTrigger` (quote the message vs send a new
   * one), `replyInThread` (answer inside the topic), and the topic id itself.
   */
  async function reply(inbound, text) {
    // Return the send result: the completion notice needs the message id to escalate it,
    // and swallowing it here would make urgent-on-complete impossible.
    //
    // The topic is created by the reply, not addressed separately: Feishu has no
    // `receive_id_type=thread`, so answering inside a topic means replying to a message
    // with `reply_in_thread`. v2 used to pass the thread id to `sendText` as if it were a
    // chat id, which failed for every message that arrived inside a topic.
    if (policy.replyToTrigger && inbound.messageId !== '') {
      const inThread = policy.replyInThread && inbound.chatType !== 'p2p';
      const sent = await deps.rest.replyText(inbound.messageId, text, { inThread });
      if (inThread) rememberOpenedTopic(inbound, sent);
      return sent;
    }
    return deps.rest.sendText(inbound.chatId, text);
  }

  /**
   * Post a **card** back into the conversation, with the same routing as `reply()`.
   *
   * v1 answered most commands with a card (`replyWithCard`), and the card is what makes
   * 「/list」 tappable. The routing is shared so a card never lands in the group timeline
   * while the text around it goes into the topic.
   */
  async function replyCardTo(inbound, card) {
    const inThread = policy.replyInThread && inbound.chatType !== 'p2p';
    if (inbound.messageId !== '' && typeof deps.rest.replyCard === 'function') {
      try {
        const sent = await deps.rest.replyCard(inbound.messageId, card, { inThread });
        if (inThread) rememberOpenedTopic(inbound, sent);
        return sent;
      } catch (error) {
        logger.warn?.(`cc-connect: card reply failed, posting to the chat: ${error?.message ?? error}`);
      }
    }
    return deps.rest.sendCard(inbound.chatId, card);
  }

  /**
   * Which conversation an inbound message belongs to (v1's `thread_isolation`).
   *
   * Inside a topic the thread id identifies it. A **top-level group message starts its own
   * topic** — keyed by the message id, which is what v1 wrote as `topic:<root message>` —
   * so two unrelated questions in one group never share a session. Private chats have no
   * topics at all.
   */
  function conversationTopicFor(inbound) {
    if (inbound.chatType === 'p2p') return '';
    if (!policy.threadIsolation) return '';
    // Thread membership is authoritative. `root_id` alone also appears on ordinary
    // reply chains, so it is used to find a topic's owner — never to invent one.
    return inbound.threadId;
  }

  /** Workspaces the desktop already knows about, for the numbered picker. */
  async function listWorkspaces() {
    try {
      return { error: '', workspaces: await deps.sessions.listWorkspaces() };
    } catch (error) {
      return { error: String(error?.message ?? error), workspaces: [] };
    }
  }
  async function handleCommand(inbound, command) {
    if (command.error !== undefined) {
      await reply(inbound, `${command.error}\n\n${helpText()}`);
      return;
    }
    switch (command.name) {
      case 'help':
        await replyCardTo(inbound, helpCard(helpText()));
        return;
      case 'list': {
        const sessions = await deps.sessions.listSessions();
        const page = command.args.length === 0 ? 1 : Number.parseInt(command.args[0], 10);
        const current = conversationFor(inbound.chatId, inbound.threadId || null);
        await replyCardTo(inbound, sessionListCard(sessions, {
          page: Number.isInteger(page) && page > 0 ? page : 1,
          currentId: current.sessionId,
        }));
        return;
      }
      case 'switch': {
        const sessions = await deps.sessions.listSessions();
        const result = parseSwitch(command.args, sessions);
        if (!result.ok) {
          await reply(inbound, result.error);
          return;
        }
        // Switching must NOT require a prior binding. v1's exe could take over any
        // existing session from a fresh chat; demanding `/workspace bind` first made
        // that impossible, which is the difference users notice first.
        const chosen = sessions.find((session) => session.id === result.id) ?? null;
        const topicId = conversationTopicFor(inbound) || null;
        const directory = chosen !== null && typeof chosen.dir === 'string' ? chosen.dir : '';
        // Always establish the binding first: `bindSession` refuses to attach a session
        // to a chat that has none, and a switch is meaningful precisely when the chat
        // has not been bound yet.
        const workspaceId = directory === '' ? 'unbound-workspace' : `dir:${directory}`;
        deps.routing.registerWorkspace(workspaceId, directory);
        deps.routing.bind(inbound.chatId, topicId, workspaceId);
        deps.routing.addSession(workspaceId, directory, result.id);
        if (typeof deps.routing.selectSession === 'function') {
          deps.routing.selectSession(inbound.chatId, topicId, result.id);
        } else {
          deps.routing.bindSession(inbound.chatId, topicId, result.id);
        }
        const entry = conversationFor(inbound.chatId, topicId);
        // Close out everything belonging to the session we are leaving behind.
        if (entry.sessionId !== '' && entry.sessionId !== result.id) await retireConversation(entry, 'switch');
        entry.sessionId = result.id;
        await reply(inbound, `已切换到 ${chosen !== null && chosen.title !== '' ? chosen.title : result.id}。`);
        return;
      }
      case 'current': {
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        if (entry.sessionId === '') {
          await replyCardTo(inbound, currentCard({ title: '', dir: '', id: '', empty: true }));
          return;
        }
        const sessions = await deps.sessions.listSessions({ includeBlank: true });
        const found = sessions.find((session) => session.id === entry.sessionId) ?? null;
        await replyCardTo(inbound, currentCard({
          title: found === null ? '' : found.title,
          dir: found === null ? '' : found.dir,
          id: entry.sessionId,
        }));
        return;
      }
      case 'mode': {
        // v1 switched this over its daemon protocol. DSH keeps the same three presets in
        // the `permissionPresets` service, and `set()` is the same write path the
        // desktop's own `/permission` command uses — so this is a real switch, verified
        // by reading the session projection back.
        const host = typeof deps.host === 'function' ? deps.host() : null;
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const arg = (command.args[0] ?? '').toLowerCase();

        // No argument (or an unknown word): show the card with the current preset.
        const current = host === null
          ? { ok: false, error: '宿主没有权限服务（当前运行模式不提供）。' }
          : await host.permissionCurrent(entry.sessionId);
        if (arg === '' || !['read-only', 'workspace-write', 'danger-full-access'].includes(arg)) {
          if (arg !== '') {
            await reply(inbound, `未知档位「${arg}」。可选：read-only / workspace-write / danger-full-access。`);
            return;
          }
          if (current.ok === false) {
            await replyCardTo(inbound, modeCard(MODES, '', { error: current.error }));
          } else {
            await replyCardTo(inbound, modeCard(MODES, current.preset));
          }
          return;
        }

        if (host === null) {
          await reply(inbound, current.error ?? '当前运行模式无法修改权限档位，请在桌面「设置 → 权限」里调整。');
          return;
        }
        const applied = await host.permissionSet(entry.sessionId, arg);
        if (applied.ok === false) {
          await reply(inbound, `❌ ${applied.error}`);
          return;
        }
        // danger-full-access also flips the approval policy to `never` (that IS the
        // preset's bundle in the host table) — say it, so silence afterwards is expected.
        const note = arg === 'danger-full-access'
          ? '\n（注意：这一档同时把审批策略设为 never，之后的工具调用不再弹审批。）'
          : '';
        await reply(inbound, `✅ 已切到 ${arg}（读回确认）。${note}`);
        return;
      }
      case 'unbind': {
        const previous = deps.routing.resolve(inbound.chatId, inbound.threadId || null);
        deps.routing.unbind(inbound.chatId, inbound.threadId || null);
        if (forgetTopicOwner(deps.stateStore?.state, {
          chatId: inbound.chatId,
          threadId: inbound.threadId,
          rootId: inbound.rootId,
        })) {
          deps.stateStore?.scheduleSave?.();
        }
        // Forget the workspace→group cache too, or a re-bind would keep using the group
        // the user just walked away from.
        if (previous !== null) deps.groupRouter?.forgetWorkspace?.(previous.workspaceId);
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        await retireConversation(entry, 'unbind');
        entry.sessionId = '';
        await reply(inbound, '已解除本群的工作区绑定。重新发 /bind 可以绑到别的目录。');
        return;
      }
      case 'workspace':
      case 'bind': {
        // v2 is independent: a chat binds its own workspace, it never inherits v1's.
        // The picker is numbered because the user knows the folder name in DSH, not its
        // absolute path.
        // /workspace keeps its v1 spellings so muscle memory still works.
        const alias = command.args[0];
        if (command.name === 'workspace' && (alias === 'bind' || alias === 'route')) {
          command.args.shift();
        } else if (command.name === 'workspace' && (alias === 'show' || alias === 'list')) {
          command.args.length = 0;
        }
        const binding = deps.routing.resolve(inbound.chatId, inbound.threadId || null);
        const boundWorkspace = binding === null
          ? null
          : deps.routing.workspaces().find((entry) => entry.id === binding.workspaceId) ?? null;

        if (command.args.length === 0) {
          const listed = await listWorkspaces();
          if (listed.error !== '') {
            await reply(inbound, `读取工作区失败：${listed.error}`);
            return;
          }
          // v1's picker was a card of rows with a button each; the numbered form stays
          // because the number is what `/bind <n>` takes.
          await replyCardTo(inbound, workspacePickerCard(listed.workspaces, {
            boundPath: boundWorkspace?.path ?? '',
          }));
          return;
        }

        const target = command.args.join(' ').trim();
        let path = target;
        const index = Number.parseInt(target, 10);
        if (Number.isFinite(index) && String(index) === target) {
          const listed = await listWorkspaces();
          if (listed.error !== '') {
            await reply(inbound, `读取工作区失败：${listed.error}`);
            return;
          }
          const chosen = listed.workspaces[index - 1];
          if (chosen === undefined) {
            await reply(inbound, `序号 ${index} 超出范围（1-${listed.workspaces.length}）。\n${formatWorkspaceList(listed.workspaces)}`);
            return;
          }
          path = chosen.path;
        }

        const workspaceId = await deps.sessions.resolveWorkspace(path);
        // Remember the directory now: the first session created here needs it to
        // become a member of the workspace (a cwd-only session shows as 未分组).
        deps.routing.registerWorkspace(workspaceId, path);
        const topicId = conversationTopicFor(inbound) || null;
        deps.routing.bind(inbound.chatId, topicId, workspaceId);
        deps.routing.clearSession?.(inbound.chatId, topicId);
        if (forgetTopicOwner(deps.stateStore?.state, {
          chatId: inbound.chatId,
          threadId: inbound.threadId,
          rootId: inbound.rootId,
        })) {
          deps.stateStore?.scheduleSave?.();
        }
        const entry = conversationFor(inbound.chatId, topicId);
        await retireConversation(entry, 'bind');
        entry.sessionId = '';
        await reply(inbound, `已绑定工作区 ${path}。下一条消息会在其中新建会话。`);
        return;
      }
      case 'cancel':
      case 'stop': {
        // v1 only had `/stop`, and it really stopped the turn (cmdStop). v2 added `/cancel`
        // but turned `/stop` into a redirect, so v1 muscle memory did nothing.
        await cancelCurrentTurn(inbound);
        return;
      }
      case 'quiet': {
        // v1's `/quiet [full|compact|quiet]`: without an argument it CYCLES
        // full → quiet → compact → full, and it switches what the progress card shows.
        // (v2 had repurposed this name for the quiet-hours readout; that is `/hours` now.)
        const requested = String(command.args[0] ?? '').toLowerCase();
        if (requested !== '' && !isDisplayMode(requested)) {
          await reply(inbound, '用法：/quiet [full|compact|quiet]；不带参数按 full → quiet → compact 循环。');
          return;
        }
        const mode = requested === '' ? nextDisplayMode(policy.displayMode) : requested;
        const effective = effectiveDisplay({ ...deps.display, mode });
        policy.displayMode = mode;
        policy.displayThinking = effective.thinking;
        policy.displayTools = effective.tools;
        policy.displayUpdates = effective.updates;
        if (typeof deps.setDisplay === 'function') {
          deps.setDisplay({ thinking: effective.thinking, tools: effective.tools, updates: effective.updates });
        }
        await reply(inbound, MODE_REPLY[mode]);
        return;
      }
      case 'hours': {
        const state = await deps.quiet.evaluate(new Date(now()));
        await reply(inbound, state.enabled === false
          ? '静默时段未启用。'
          : `当前${state.quiet ? '处于' : '不处于'}静默时段（${state.dayKind}，来源 ${state.daySource}）。`);
        return;
      }
      case 'history': {
        // v1's 「历史记录」 card. `session/page` is the only read path that works for a
        // session this plugin is not following, which is exactly when /history matters.
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        if (entry.sessionId === '') {
          await reply(inbound, '还没有会话，先发一条消息。');
          return;
        }
        const wanted = Number.parseInt(String(command.args[0] ?? ''), 10);
        const limit = Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, 50) : 10;
        let events = [];
        try {
          events = await deps.sessions.pageMessages(entry.sessionId, limit);
        } catch (error) {
          await reply(inbound, `读取历史失败：${String(error?.message ?? error)}。`);
          return;
        }
        const rows = [];
        for (const event of events) {
          const text = messageText(event?.data).trim();
          if (text === '') continue;
          rows.push({ role: event?.type === 'user/message' ? 'user' : 'assistant', text: truncateText(text, 200) });
        }
        await replyCardTo(inbound, historyCard(rows, { limit: 50 }));
        return;
      }
      case 'delete':
      case 'archive': {
        const listed = await deps.sessions.listSessions();
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const pick = command.args[0] ?? '';
        if (pick === '') {
          await replyCardTo(inbound, archivePickerCard(listed, { currentId: entry.sessionId }));
          return;
        }
        const index = Number.parseInt(pick, 10);
        if (!Number.isInteger(index) || String(index) !== pick || index < 1) {
          await reply(inbound, '用法：/delete 列出会话，/delete <序号> 归档。');
          return;
        }
        const candidates = listed.filter((session) => session.id !== entry.sessionId);
        const chosen = candidates[index - 1];
        if (chosen === undefined) {
          await reply(inbound, `序号 ${index} 超出范围（1-${candidates.length}）。`);
          return;
        }
        await replyCardTo(inbound, archiveConfirmCard(chosen, archiveCallback(index)));
        return;
      }
      case 'version':
        await replyCardTo(inbound, versionCard([
          '**插件**：@cc-connect/dsh-feishu **1.0.1**',
          '**宿主**：DSH（session-controller seam）',
          `**运行时长**：${formatElapsed(now() - startedAt, policy.language)}`,
          'v2 是纯 DSH 插件：没有守护进程、没有安装器、没有 Claude Code 钩子。',
        ]));
        return;
      case 'remind':
      case 'reminders': {
        // v1's /cron /timer /heartbeat lived in the daemon; DSH keeps the same capability
        // in its `schedule` service, behind its `schedule_*` model tools. Those tools are
        // not slash commands: routing `/schedule_list` through `commands.execute` failed
        // with 「宿主不认识这条命令」. Build the typed Schedule request directly instead.
        const host = typeof deps.host === 'function' ? deps.host() : null;
        if (host === null) {
          await reply(inbound, '当前运行模式无法管理提醒，请在 DSH 桌面端操作。');
          return;
        }
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        if (entry.sessionId === '') {
          await reply(inbound, '还没有会话。先发一条消息创建会话，再用 /remind 或 /reminders。');
          return;
        }
        if (command.name === 'reminders') {
          if (typeof host.listReminders !== 'function') {
            await reply(inbound, '当前 DSH 不提供定时任务服务（schedule），无法查看提醒。');
            return;
          }
          const listed = await host.listReminders(entry.sessionId);
          if (listed.ok !== true) { await reply(inbound, `❌ ${listed.error}`); return; }
          const items = Array.isArray(listed.items) ? listed.items : [];
          if (items.length === 0) {
            await reply(inbound, '当前会话还没有提醒。用 /remind 10分钟后 喝水 创建一个。');
            return;
          }
          const statusLabel = { active: '生效中', paused: '已暂停', ended: '已结束' };
          const rows = items.slice(0, 20).map((item, index) => {
            const when = reminderTime(item?.scheduledAt);
            const state = statusLabel[item?.status] ?? String(item?.status ?? '');
            return `${index + 1}. ${String(item?.title ?? '(无标题)')}${state === '' ? '' : ` · ${state}`}${when === '' ? '' : ` · 下次 ${when}`}`;
          });
          const more = items.length > rows.length ? `\n还有 ${items.length - rows.length} 个未显示。` : '';
          await reply(inbound, [`⏰ 当前会话的提醒（${items.length}）：`, ...rows].join('\n') + more);
          return;
        }
        const parsed = parseReminder(command.args);
        if (parsed.ok !== true) {
          await reply(inbound, parsed.error);
          return;
        }
        if (typeof host.createReminder !== 'function') {
          await reply(inbound, '当前 DSH 不提供定时任务服务（schedule），无法创建提醒。');
          return;
        }
        const created = await host.createReminder(entry.sessionId, {
          afterSeconds: parsed.afterSeconds,
          task: parsed.task,
        });
        if (created.ok !== true) {
          await reply(inbound, `❌ ${created.error}`);
          return;
        }
        const when = reminderTime(created.scheduledAt);
        await reply(inbound, [
          `⏰ 已创建提醒：${parsed.task}`,
          ...(when === '' ? [] : [`下次提醒：${when}`]),
          '用 /reminders 查看；可在 DSH 的自动化任务里暂停或删除。',
        ].join('\n'));
        return;
      }
      case 'todo': {
        // `todo/write` is followed for our own sessions; show the latest list with
        // checkboxes so 「现在做到哪了」 does not need the desktop.
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const todos = latestTodos.get(entry.sessionId) ?? [];
        if (entry.sessionId === '' || todos.length === 0) {
          await reply(inbound, '当前会话还没有待办记录（模型写入待办后这里会显示）。');
          return;
        }
        const rows = todos.map((item) => `${item.status === 'completed' ? '✅' : item.status === 'in_progress' ? '🔄' : '⬜'} ${item.content}`);
        await reply(inbound, ['当前待办：', ...rows].join('\n'));
        return;
      }
      case 'goal':
      case 'feedback': {
        // DSH's three top-level commands v1 had no equivalent for: /plan /goal /feedback.
        // All are host commands, so the Feishu form simply runs the same line the
        // desktop input box would take.
        const host = typeof deps.host === 'function' ? deps.host() : null;
        if (host === null) {
          await reply(inbound, '当前运行模式无法执行该指令，请在 DSH 桌面端操作。');
          return;
        }
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const tail = command.args.join(' ').trim();
        const line = tail === '' ? `/${command.name}` : `/${command.name} ${tail}`;
        const result = await host.runCommand(entry.sessionId, line);
        if (result.ok === false) {
          await reply(inbound, `❌ ${result.error}`);
          return;
        }
        await reply(inbound, `${line}：\n${result.text}`);
        return;
      }
      case 'whoami': {
        const listed = policy.allowFrom.includes(inbound.openId);
        await reply(inbound,
          `你的 open_id：${inbound.openId || '(未知)'}\n`
          + (policy.allowFrom.length === 0
            ? '白名单未启用（所有人都能用）。发 /allow 把自己固定进去会更安全。'
            : `白名单已启用，你${listed ? '在' : '不在'}名单里。${listed ? '' : '如被拒绝，请让管理员在设置页添加。'}`));
        return;
      }
      case 'allow': {
        // The allow-list is config (`feishu.allowFrom`), so a verified sender can manage
        // their own entry from the chat — reaching this code already proves the sender
        // passed the gate. A stranger still cannot: the gate drops them before the
        // command ever runs, which is exactly v1's threat model.
        const host = typeof deps.host === 'function' ? deps.host() : null;
        const sub = (command.args[0] ?? '').toLowerCase();
        if (sub === '' || sub === 'status') {
          await reply(inbound,
            policy.allowFrom.length === 0
              ? '白名单未启用（所有人都能用）。发 /allow me 可启用并把自己加进去。'
              : `白名单已启用，${policy.allowFrom.length} 人：\n${policy.allowFrom.map((id) => `- ${id}`).join('\n')}\n\n/allow me 加入 · /allow remove <open_id> 移除`);
          return;
        }
        if (sub === 'me') {
          const openId = String(inbound.openId ?? '');
          if (openId === '') {
            await reply(inbound, '读不到你的 open_id，无法加入白名单。发 /whoami 看看。');
            return;
          }
          if (policy.allowFrom.includes(openId)) {
            await reply(inbound, `你已经在白名单里（${openId}）。`);
            return;
          }
          if (typeof deps.updateAllowFrom !== 'function') {
            await reply(inbound, '当前运行模式无法写配置，请在桌面设置页添加。');
            return;
          }
          const next = [...policy.allowFrom, openId];
          const saved = await deps.updateAllowFrom(next);
          // Read back from what the host actually persisted — a write that never landed
          // must say so, not celebrate.
          const confirmed = Array.isArray(saved) ? saved : next;
          if (!confirmed.includes(openId)) {
            await reply(inbound, '❌ 写入没有生效（读回的名单里没有你），请在桌面设置页重试。');
            return;
          }
          policy.allowFrom = [...confirmed];
          await reply(inbound, `✅ 已加入白名单并启用（${confirmed.length} 人）。之后只有名单里的 open_id 能使用机器人。`);
          return;
        }
        if (sub === 'remove') {
          const target = String(command.args[1] ?? '').trim();
          if (target === '') {
            await reply(inbound, '用法：/allow remove <open_id>');
            return;
          }
          if (!policy.allowFrom.includes(target)) {
            await reply(inbound, `名单里没有 ${target}。`);
            return;
          }
          if (typeof deps.updateAllowFrom !== 'function') {
            await reply(inbound, '当前运行模式无法写配置，请在桌面设置页移除。');
            return;
          }
          const next = policy.allowFrom.filter((id) => id !== target);
          const saved = await deps.updateAllowFrom(next);
          const confirmed = Array.isArray(saved) ? saved : next;
          if (confirmed.includes(target)) {
            await reply(inbound, '❌ 移除没有生效（读回的名单里还有它），请在桌面设置页重试。');
            return;
          }
          policy.allowFrom = [...confirmed];
          await reply(inbound, `✅ 已移除 ${target}。当前名单 ${confirmed.length} 人${confirmed.length === 0 ? '（未启用白名单）' : ''}。`);
          return;
        }
        await reply(inbound, '用法：/allow · /allow me · /allow remove <open_id>');
        return;
      }
      case 'lang': {
        const target = command.args[0] ?? '';
        if (target !== 'zh' && target !== 'en') {
          await replyCardTo(inbound, langCard(policy.language));
          return;
        }
        if (typeof deps.setLanguage !== 'function') {
          await reply(inbound, '当前运行模式无法修改语言，请在桌面设置页调整。');
          return;
        }
        await deps.setLanguage(target);
        await reply(inbound, `语言已切到 ${target}。`);
        return;
      }
      case 'model': {
        const catalog = await deps.sessions.modelCatalog();
        if (command.args.length === 0) {
          await replyCardTo(inbound, modelCard(catalog, policy.model === '' ? null : parseSelection(policy.model)));
          return;
        }
        const parsed = parseModelSwitch(command.args, catalog);
        if (!parsed.ok) {
          await reply(inbound, parsed.error);
          return;
        }
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        if (entry.sessionId === '') {
          await reply(inbound, '还没有会话。先发一条消息，或直接 /new 后再说。');
          return;
        }
        try {
          const selected = await deps.sessions.selectModel(entry.sessionId, parsed.selection);
          // `session/selectModel` applies to NEW sessions per the host contract; reading
          // back what the host actually accepted is the only honest answer. `selected`
          // echoes `{provider, model, reasoningEffort?}` when the host applied it.
          const appliedModel = typeof selected?.model === 'string' && selected.model !== ''
            ? selected.model
            : parsed.selection.model;
          if (appliedModel !== parsed.selection.model) {
            await reply(inbound,
              `宿主没有应用这次切换（该接口对新会话生效）：当前仍是 ${parsed.selection.provider}/${appliedModel}。`
              + `\n要立即用 ${parsed.selection.provider}/${parsed.selection.model}，发 /new 新建会话（会继承当前绑定）。`);
            return;
          }
        } catch (error) {
          await reply(inbound, `切换模型失败：${error?.message ?? error}`);
          return;
        }
        await reply(inbound, `已把当前会话切到 ${parsed.selection.provider}/${parsed.selection.model}（宿主已确认）。`);
        return;
      }
      case 'reasoning': {
        const catalog = await deps.sessions.modelCatalog();
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const current = catalog.find((model) => `${model.provider}/${model.model}` === policy.model) ?? catalog[0] ?? null;
        const efforts = current?.efforts ?? [];
        if (command.args.length === 0) {
          await replyCardTo(inbound, reasoningCard(efforts, policy.reasoningEffort));
          return;
        }
        const parsed = parseReasoning(command.args, efforts);
        if (!parsed.ok) {
          await reply(inbound, parsed.error);
          return;
        }
        if (entry.sessionId === '') {
          await reply(inbound, '还没有会话。先发一条消息。');
          return;
        }
        if (current === null) {
          await reply(inbound, '宿主没有返回模型目录，无法确定思考档所属模型。');
          return;
        }
        try {
          const selected = await deps.sessions.selectModel(entry.sessionId, {
            provider: current.provider, model: current.model, reasoningEffort: parsed.effort,
          });
          // Same read-back as /model: the host contract says model selection lands on
          // new sessions, so confirm what actually stuck before claiming success.
          const appliedEffort = typeof selected?.reasoningEffort === 'string' && selected.reasoningEffort !== ''
            ? selected.reasoningEffort
            : parsed.effort;
          if (appliedEffort !== parsed.effort) {
            await reply(inbound,
              `宿主没有应用这次切换（该接口对新会话生效）：思考档仍是 ${appliedEffort}。`
              + `\n要立即用 ${parsed.effort}，发 /new 新建会话。`);
            return;
          }
        } catch (error) {
          await reply(inbound, `切换思考档失败：${error?.message ?? error}`);
          return;
        }
        await reply(inbound, `已把思考档切到 ${parsed.effort}（宿主已确认）。`);
        return;
      }
      case 'name': {
        const title = command.args.join(' ').trim();
        if (title === '') {
          await reply(inbound, '用法：/name <标题>');
          return;
        }
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        if (entry.sessionId === '') {
          await reply(inbound, '还没有会话。');
          return;
        }
        try {
          await deps.sessions.renameSession(entry.sessionId, title);
        } catch (error) {
          await reply(inbound, `重命名失败：${error?.message ?? error}`);
          return;
        }
        // Read the title back instead of assuming: the host writes it into a projection, and
        // a rename that was accepted but not applied is exactly what 「起了标题却没显示」 looks
        // like from the chat window.
        if (typeof deps.forgetSessionTitle === 'function') deps.forgetSessionTitle(entry.sessionId);
        const confirmed = await resolveSessionTitle(entry.sessionId, null);
        if (confirmed === '') {
          await reply(inbound, `已请求重命名为「${title}」，但宿主没有返回标题。桌面端应能看到新名字。`);
          return;
        }
        if (confirmed === title) {
          await reply(inbound, `会话已重命名为「${title}」。`);
          return;
        }
        await reply(inbound, `宿主里的标题现在是「${confirmed}」，不是「${title}」——重命名没有生效。`);
        return;
      }
      case 'search': {
        const query = command.args.join(' ').trim();
        if (query === '') {
          await reply(inbound, '用法：/search <关键词>');
          return;
        }
        let result;
        try {
          result = await deps.sessions.searchSessions(query);
        } catch (error) {
          await reply(inbound, `搜索失败：${error?.message ?? error}`);
          return;
        }
        if (result.items.length === 0) {
          await reply(inbound, `没有找到包含「${query}」的消息。`);
          return;
        }
        const rows = result.items.slice(0, 10).map((item, index) => `${index + 1}. ${item.snippet.replace(/\s+/g, ' ').slice(0, 80)}\n   \`${item.sessionId}\``);
        await reply(inbound, [`找到 ${result.items.length} 条${result.hasMore ? '（还有更多）' : ''}：`, ...rows].join('\n'));
        return;
      }
      case 'dir': {
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const binding = deps.routing.resolve(inbound.chatId, inbound.threadId || null);
        const workspace = binding === null ? null : deps.routing.workspaces().find((item) => item.id === binding.workspaceId) ?? null;
        const workspacePath = workspace?.path !== undefined && workspace.path !== ''
          ? workspace.path
          : await refreshWorkspacePath(binding?.workspaceId ?? '', entry.sessionId);
        await replyCardTo(inbound, dirCard({
          workspacePath,
          sessionId: entry.sessionId,
        }));
        return;
      }
      case 'status': {
        const quietState = await deps.quiet.evaluate(new Date(now()));
        const binding = deps.routing.resolve(inbound.chatId, inbound.threadId || null);
        const workspace = binding === null ? null : deps.routing.workspaces().find((item) => item.id === binding.workspaceId) ?? null;
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const workspacePath = workspace?.path !== undefined && workspace.path !== ''
          ? workspace.path
          : await refreshWorkspacePath(binding?.workspaceId ?? '', entry.sessionId);
        // v1's checklist row 「缺回调=卡片按钮无响应」: without a `card.action.trigger`
        // subscription the buttons render but the click never reaches us. Three states:
        // unknown (the connection never reported either way), none seen, seen.
        const callbackSeen = typeof deps.cardCallbackSeen === 'function' ? deps.cardCallbackSeen() : null;
        const callbackLine = callbackSeen === true
          ? '卡片回调：正常（收到过点击）'
          : callbackSeen === false
            ? '⚠️ 卡片回调：从未收到点击 —— 请检查飞书开放平台【回调配置】是否订阅 card.action.trigger（长连接），否则按钮全部无响应'
            : '卡片回调：未知';
        const v1 = typeof deps.v1Conflict === 'function' ? deps.v1Conflict() : null;
        const v1Line = v1?.suspected === true
          ? '⚠️ 检测到 v1 守护进程仍在运行且与本插件共用同一飞书应用（事件会被抢走、按钮无响应）—— 请停止旧版守护进程并禁用其自启计划任务'
          : '';
        await replyCardTo(inbound, statusCard({
          版本: '1.0.1',
          运行时长: formatElapsed(now() - startedAt, policy.language),
          语言: policy.language,
          显示档位: policy.displayMode,
          会话: entry.sessionId || '(无)',
          工作区: workspacePath === '' ? '(未绑定)' : workspacePath,
          静默时段: quietState.enabled === false ? '未启用' : (quietState.quiet ? '静默中' : '非静默'),
          模型: policy.model === '' ? '(跟随宿主)' : `\`${policy.model}\``,
          思考档: policy.reasoningEffort === '' ? '(跟随宿主)' : `\`${policy.reasoningEffort}\``,
          建群: policy.groupCreate ? '开' : '关',
          并发上限: policy.queueMaxDepth,
          卡片回调: callbackLine,
          ...(v1Line === '' ? {} : { 'v1 冲突': v1Line }),
        }));
        return;
      }
      case 'config': {
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const host = typeof deps.host === 'function' ? deps.host() : null;
        const permissionLine = entry.sessionId === ''
          ? '**权限档位**：（还没有会话，先发一条消息）'
          : host === null
            ? '**权限档位**：（当前运行模式不可读）'
            : await host.permissionCurrent(entry.sessionId).then((state) => state.ok === true
              ? `**权限档位**：\`${state.preset}\`（可用：${(state.available ?? []).join(' / ') || MODES.join(' / ')}，/mode 切换）`
              : `**权限档位**：${state.error}`);
        await replyCardTo(inbound, configCard([
          `**显示档位**：${policy.displayMode}（思考=${flag(policy.displayThinking)} 工具=${flag(policy.displayTools)} 更新=${flag(policy.displayUpdates)}）`,
          `**进度形态**：${policy.progressStyle}，流式预览=${flag(policy.streamPreview)}`,
          `**群聊**：仅群聊=${flag(policy.groupOnly)}，免@=${flag(policy.groupReplyAll)}，话题隔离=${flag(policy.threadIsolation)}`,
          `**回复**：引用=${flag(policy.replyToTrigger)}，进话题=${flag(policy.replyInThread)}`,
          `**加急**=${flag(policy.urgent)}，**完成通知**=${flag(deps.notifyOnComplete === true)}（只通知跑满 ${policy.completionMinSeconds}s 的任务，节流 ${policy.completionThrottleSeconds}s，发到与机器人的私聊）`,
          `**群话题问答**=${flag(policy.groupQa)}，**无绑定自动建群**=${flag(policy.groupCreate)}`,
          `**等待**：审批 ${policy.approvalWaitSeconds}s / 提问 ${policy.questionWaitSeconds}s / 提醒 ${policy.waitReminderSeconds}s`,
          `**回桌面·本会话**：${suppressedSessions().length} 个会话在 24h 内不发飞书`,
          `**限流**：${policy.rateLimitMaxMessages}/${policy.rateLimitWindowSecs}s，队列=${policy.queueMaxDepth}`,
          `**白名单**：${policy.allowFrom.length === 0 ? '未启用' : `${policy.allowFrom.length} 人（/allow 管理）`}`,
          permissionLine,
          `**语言**：${policy.language}，**日志**：${policy.logLevel}`,
          '',
          '完整项请在桌面设置页查看。',
        ]));
        return;
      }
      case 'new': {
        const topicId = conversationTopicFor(inbound) || null;
        const entry = conversationFor(inbound.chatId, topicId);
        await retireConversation(entry, 'new');
        entry.sessionId = '';
        // The next message must not reuse the session we just left via the persisted
        // binding or the desktop topic's owner either.
        deps.routing.clearSession?.(inbound.chatId, topicId);
        if (forgetTopicOwner(deps.stateStore?.state, {
          chatId: inbound.chatId,
          threadId: inbound.threadId,
          rootId: inbound.rootId,
        })) {
          deps.stateStore?.scheduleSave?.();
        }
        // v1's `/new <标题>` named the new session immediately. The session itself is still
        // created by the next message (that is v2's model), so the title is parked and
        // applied as soon as the session exists.
        const title = command.args.join(' ').trim();
        entry.pendingTitle = title;
        await reply(inbound, title === ''
          ? '下一条消息会新建会话。'
          : `下一条消息会新建会话，并命名为「${title}」。`);
        return;
      }
      case 'plan': {
        // DSH's plan mode is driven by its own `/plan` command (dsh-plan-mode registers
        // it in the commands service). Running that command from here is the same path
        // the desktop input box takes — so `/plan`, `/plan off` and `/plan <message>`
        // all work from Feishu. The reviewed exit (Approve / Keep planning) stays on the
        // desktop: the host exposes no seam for a plugin to answer it.
        const host = typeof deps.host === 'function' ? deps.host() : null;
        if (host === null) {
          await reply(inbound, '当前运行模式无法切换计划模式，请在 DSH 桌面端操作。');
          return;
        }
        const entry = conversationFor(inbound.chatId, inbound.threadId || null);
        const tail = command.args.join(' ').trim();
        const line = tail === '' ? '/plan' : `/plan ${tail}`;
        const result = await host.runCommand(entry.sessionId, line);
        if (result.ok === false) {
          await reply(inbound, `❌ ${result.error}`);
          return;
        }
        await reply(inbound, `已执行 ${line}：\n${result.text}`);
        return;
      }
      default:
        await reply(inbound, helpText());
    }
  }

  /** Cancel a turn that outlives `maxTurnTimeMins`, then release its card and slot. */
  function startTurnTimer(entry, turn) {
    if (turn.turnTimer !== null) {
      clearTimeout(turn.turnTimer);
      turn.turnTimer = null;
    }
    if (!(policy.maxTurnTimeMins > 0)) return;
    turn.turnTimer = setTimeout(() => {
      turn.turnTimer = null;
      void (async () => {
        try {
          if (turn.state === 'done') return;
          await deps.sessions.cancelSession(turn.sessionId);
          if (turn.state === 'done') return;
          turn.canceling = true;
          turn.state = 'done';
          clearTurnTimers(turn);
          deps.progress.cancel(turn.card);
          await flushTurn(entry, turn, { force: true, manual: true });
          await reply(turn.inbound, `⏱ 超过 ${policy.maxTurnTimeMins} 分钟上限，已取消本轮。`);
        } catch (error) {
          logger.warn?.(`cc-connect: turn timeout handling failed: ${error?.message ?? error}`);
        }
      })();
    }, policy.maxTurnTimeMins * 60_000);
    turn.turnTimer.unref?.();
  }

  /** Drop conversations that have been idle past `idleTimeoutMins`. */
  function sweepIdle() {
    if (!(policy.idleTimeoutMins > 0)) return;
    const cutoff = now() - policy.idleTimeoutMins * 60_000;
    for (const [key, entry] of conversations) {
      if (entry.lastActivity > cutoff) continue;
      deps.sessions.unfollowSession(entry.sessionId);
      for (const turn of entry.turns ?? []) clearTurnTimers(turn);
      conversations.delete(key);
    }
  }

  /**
   * Which DSH session should receive this message?
   *
   * Precedence is intentional:
   *  1. a binding the user made for this exact topic (`/switch`, `/bind`);
   *  2. durable ownership recorded when the plugin created the desktop session's topic;
   *  3. a new session for a new topic, using only the group's workspace as a default.
   *
   * A group-level session is never reused for a topic merely because it exists. The
   * Feishu "topic" and the DSH "conversation" are the same thing to the user; mixing
   * them is the 2026-12-24 report. DMs and non-isolated chats keep the old behaviour.
   */
  function resolveInboundRoute(inbound) {
    // A top-level group prompt is about to be answered in a new thread. Treat its
    // message id as the provisional topic root for the prompt route, so it gets its
    // own session. Commands keep using conversationTopicFor() (chat-level) because
    // `/bind`, `/switch` and `/new` act on the group conversation before a topic exists.
    const startsTopic = inbound.chatType !== 'p2p' && policy.threadIsolation
      && policy.replyInThread && inbound.threadId === '' && inbound.messageId !== '';
    const topicId = conversationTopicFor(inbound) || (startsTopic ? inbound.messageId : null);
    if (topicId === null) {
      const binding = deps.routing.resolve(inbound.chatId, null);
      return { topicId: null, kind: 'chat', binding, sessionId: binding?.sessionId ?? '' };
    }

    const exact = typeof deps.routing.resolveExact === 'function'
      ? deps.routing.resolveExact(inbound.chatId, topicId)
      : null;
    if (exact !== null) {
      return { topicId, kind: 'explicit', binding: exact, sessionId: exact.sessionId ?? '' };
    }

    const owner = lookupTopicOwner(deps.stateStore?.state, {
      chatId: inbound.chatId,
      threadId: inbound.threadId,
      rootId: inbound.rootId,
    });
    if (owner !== null) {
      const local = typeof deps.routing.workspaceOfSession === 'function'
        ? deps.routing.workspaceOfSession(owner.sessionId)
        : null;
      const fallback = deps.routing.resolve(inbound.chatId, null);
      const binding = {
        chatId: inbound.chatId,
        topicId,
        workspaceId: local?.id ?? fallback?.workspaceId ?? '',
        sessionId: owner.sessionId,
        boundAt: 0,
      };
      // Alias the thread to the same session so later messages still resolve if the
      // transient root cache has rotated away.
      if (inbound.threadId !== '' && recordTopicOwner(deps.stateStore?.state, {
        chatId: inbound.chatId,
        threadId: inbound.threadId,
        rootId: inbound.rootId,
        sessionId: owner.sessionId,
      })) {
        deps.stateStore?.scheduleSave?.();
      }
      return { topicId, kind: 'owner', binding, sessionId: owner.sessionId };
    }

    // The group binding supplies the workspace only. We do NOT take its session:
    // this topic has no owner yet and needs its own conversation.
    const fallback = deps.routing.resolve(inbound.chatId, null);
    // Exception: a user's explicit `/switch` picked a session at group level.
    // Automatic top-level bindings never set this marker, so ordinary new topics
    // cannot inherit an old session.
    const explicit = startsTopic && fallback?.explicit === true ? fallback.sessionId ?? '' : '';
    return { topicId, kind: 'topic-new', binding: fallback, sessionId: explicit };
  }

  /**
   * Turn lifecycle routing for one followed session.
   *
   * Durable `turn/start` carries `{turn: number}`. Queued Feishu prompts claim the
   * oldest waiting turn; until a start arrives the first live event also claims it
   * (older hosts/tests emit stream events without a preceding start). Events are
   * applied only to that turn's card and answer buffer.
   */
  function markTurnRunning(turn, turnNo) {
    if (turn.state === 'queued') {
      turn.state = 'running';
      if (turn.startedAt === 0) turn.startedAt = now();
      if (Number.isFinite(turnNo)) turn.turnNo = turnNo;
      if (typeof deps.progress.resume === 'function') deps.progress.resume(turn.card);
      else { turn.card.status = 'running'; turn.card.dirty = true; }
    } else if (Number.isFinite(turnNo) && turn.turnNo === null) {
      turn.turnNo = turnNo;
    }
  }

  function claimStartedTurn(entry, sessionId, turnNo) {
    const live = liveTurns(entry).filter((turn) => turn.sessionId === sessionId);
    if (Number.isFinite(turnNo)) {
      const exact = live.find((turn) => turn.turnNo === turnNo);
      if (exact !== undefined) return exact;
      // A late/duplicate start for a turn we already closed must never claim the
      // next queued prompt (turn numbers only increase inside one session).
      if ((entry.turns ?? []).some((turn) => turn.sessionId === sessionId
        && turn.state === 'done' && turn.turnNo === turnNo)) return null;
      const unbound = live.find((turn) => turn.state === 'running' && turn.turnNo === null);
      if (unbound !== undefined) { markTurnRunning(unbound, turnNo); return unbound; }
    }
    const next = live.find((turn) => turn.state === 'queued');
    if (next !== undefined) { markTurnRunning(next, turnNo); return next; }
    // A duplicate/unknown start for a turn we do not own (desktop follow-up).
    return null;
  }

  function activeTurnForEvent(entry, sessionId, event) {
    const live = liveTurns(entry).filter((turn) => turn.sessionId === sessionId);
    const no = Number.isFinite(event?.turn) ? event.turn : null;
    if (no !== null) {
      const exact = live.find((turn) => turn.turnNo === no);
      if (exact !== undefined) return exact;
      // First live events may precede the durable start, leaving one running turn
      // not yet numbered. Anything else with an explicit turn number is stale or
      // belongs to a turn we do not own; never apply it to a queued newer prompt.
      const unbound = live.find((turn) => turn.state === 'running' && turn.turnNo === null);
      if (unbound !== undefined) { unbound.turnNo = no; return unbound; }
      return null;
    }
    const running = live.find((turn) => turn.state === 'running');
    if (running !== undefined) {
      return running;
    }
    const next = live.find((turn) => turn.state === 'queued');
    if (next !== undefined) {
      markTurnRunning(next, no ?? undefined);
      return next;
    }
    return null;
  }

  function handleSessionEvent(entry, sessionId, event) {
    if (event?.type === 'turn-start') {
      const started = claimStartedTurn(entry, sessionId, event.turn);
      if (started !== null && policy.streamPreview) scheduleTurnFlush(entry, started);
      return;
    }
    const turn = activeTurnForEvent(entry, sessionId, event);
    if (turn === null) {
      // A duplicate terminal event after our last turn already finished. Keep the
      // v1-compatible completion reminder for callers that emit a bare Result;
      // with a turn number it is an ordinary duplicate and is ignored.
      if (!Number.isFinite(event?.turn) && event?.type === EventType.Result && (entry.turns ?? []).length > 0) {
        void noticeOrphanCompletion(entry, event);
      }
      return;
    }
    const spoken = typeof event.content === 'string' ? event.content
      : typeof event.text === 'string' ? event.text : '';
    if (spoken.trim() !== '') {
      if (event.type === EventType.Result || event.type === EventType.Text) {
        turn.lastText = spoken;
        entry.lastText = spoken;
      }
    }
    if (event.type === EventType.Todo && Array.isArray(event.todos) && event.todos.length > 0) {
      if (latestTodos.size >= EXTERNAL_TEXT_LIMIT) latestTodos.clear();
      latestTodos.set(sessionId, event.todos);
    }
    if (event.type === EventType.Text || event.type === EventType.Result) {
      turn.answerText += spoken;
    }
    const changed = deps.progress.apply(turn.card, event);
    // Stream preview off suppresses every intermediate push, including the
    // 「排队中 → 进行中」 header. The terminal flush still happens in finalizeTurn.
    if (changed && policy.streamPreview) scheduleTurnFlush(entry, turn);
    if (event.type === EventType.Result || event.type === EventType.Error) {
      void finalizeTurn(entry, turn, event);
    }
  }

  function handleSessionError(entry, sessionId, error) {
    const turn = activeTurnForEvent(entry, sessionId, { type: EventType.Error });
    if (turn === null) return;
    deps.progress.apply(turn.card, { type: EventType.Error, error: error?.message ?? String(error) });
    void finalizeTurn(entry, turn, { type: EventType.Error, error: error?.message ?? String(error) }, { forceNotice: true });
  }

  function handleSessionClose(entry, sessionId, reason) {
    for (const turn of liveTurns(entry).filter((item) => item.sessionId === sessionId)) {
      const message = `会话流已结束（${reason || 'closed'}）`;
      deps.progress.apply(turn.card, { type: EventType.Error, error: message });
      void finalizeTurn(entry, turn, { type: EventType.Error, error: message }, { forceNotice: true });
    }
  }

  /** Create or reuse the session for this conversation and start following it. */
  async function ensureSession(inbound, entry, binding, resolvedSessionId = '') {
    // An id resolved from durable state is as real as one already in memory. Only
    // the absence of both permits a create; otherwise a restart silently forks a
    // second session while the card still looks as if it went to the right place.
    let sessionId = resolvedSessionId || entry.sessionId;
    if (sessionId !== '' && entry.sessionId === sessionId && deps.sessions.isFollowing(sessionId)) {
      if (entry.workspacePath === '') {
        entry.workspacePath = await refreshWorkspacePath(binding?.workspaceId ?? '', sessionId);
      }
      return sessionId;
    }

    if (sessionId === '') {
      let workspacePath = deps.routing.workspaces().find((item) => item.id === binding.workspaceId)?.path ?? '';
      if (workspacePath === '') workspacePath = await refreshWorkspacePath(binding?.workspaceId ?? '', '');
      const created = await deps.sessions.createSession({
        workspaceId: binding.workspaceId,
        cwd: workspacePath,
        // The model is chosen at creation time, which is exactly how v1 passed it
        // (agent/dsh/dsh.go BaseOpts). `session/create` accepts `model` and
        // `reasoning_effort`, so a per-chat model needs no extra call.
        ...(policy.model === '' ? {} : { model: policy.model }),
        ...(policy.reasoningEffort === '' ? {} : { reasoningEffort: policy.reasoningEffort }),
      });
      sessionId = created.sessionId;
      entry.sessionId = sessionId;
      deps.routing.addSession(binding.workspaceId, workspacePath, sessionId);
      // Bind on the RESOLVED binding's own key: when a message arrives inside a topic of
      // a chat-level-bound group the exact (chat, thread) row does not exist, and
      // demanding it threw `routing: no binding` — the 2026-12-13 report. The store also
      // falls back internally; both layers are kept deliberately.
      deps.routing.bindSession(binding.chatId, binding.topicId ?? null, sessionId);
      // `/new <标题>` was typed before the session existed; name it now that it does.
      if (typeof entry.pendingTitle === 'string' && entry.pendingTitle !== '') {
        const parked = entry.pendingTitle;
        entry.pendingTitle = '';
        try {
          await deps.sessions.renameSession(sessionId, parked);
          if (typeof deps.forgetSessionTitle === 'function') deps.forgetSessionTitle(sessionId);
        } catch (error) {
          logger.warn?.('cc-connect: could not name the new session', { sessionId, error: String(error?.message ?? error) });
        }
      }
    } else if (entry.sessionId !== '' && entry.sessionId !== sessionId) {
      deps.sessions.unfollowSession(entry.sessionId);
      entry.sessionId = sessionId;
    } else {
      entry.sessionId = sessionId;
    }

    // The answer footer needs the folder; the turn's clock lives on each turn.
    entry.workspacePath = deps.routing.workspaces().find((item) => item.id === binding.workspaceId)?.path ?? '';
    if (entry.workspacePath === '') {
      entry.workspacePath = await refreshWorkspacePath(binding?.workspaceId ?? '', sessionId);
    }

    await deps.sessions.followSession(sessionId, {
      onEvent: (event) => {
        // An old follow stream retired by /new, /switch or a rebind must never write
        // into the conversation's new turns.
        if (entry.sessionId !== sessionId) return;
        handleSessionEvent(entry, sessionId, event);
      },
      onError: (error) => {
        if (entry.sessionId !== sessionId) return;
        handleSessionError(entry, sessionId, error);
      },
      onClose: (reason) => {
        if (entry.sessionId !== sessionId) return;
        diag('stream-closed', { sessionId, reason: String(reason ?? ''), ours: true });
        handleSessionClose(entry, sessionId, reason);
      },
    });
    return sessionId;
  }

  /**
   * Close out a turn: flush the final card, deliver the answer, and only then consider a
   * separate notice.
   *
   * **The answer is its own message.** v1's card ended with 「完整答复见下一条消息」 and the
   * full response arrived as the next message (split at 4000 characters, code fences
   * aware). v2 used to fold the answer into a collapsed card panel and send a
   * 400-character excerpt prefixed with 「✅ 任务已完成」 — so the user never saw the
   * actual answer, which is what 「输出的模式和 v1 完全不一样」 was about.
   *
   */
  async function finalizeTurn(entry, turn, event, options = {}) {
    if (turn === undefined || turn === null || turn.state === 'done') return;
    // Claim the terminal transition synchronously; a duplicate Result/Error or a
    // stream close racing the final event must not deliver the answer twice.
    turn.state = 'done';
    clearTurnTimers(turn);
    entry.lastActivity = now();
    entry.lastInbound = turn.inbound;
    // Each turn owns its last paragraph. Falling back to the conversation's
    // previous one made a silent new turn quote an older answer in its notice.
    entry.lastText = turn.lastText;

    const answer = turn.answerText.trim();
    turn.answerText = '';

    // The terminal card goes out before the answer. flushTurn retries a failed
    // write and restores dirty, so a transient Feishu error cannot lose the final
    // state (the old code swallowed it after clearing dirty).
    let cardOk = await flushTurn(entry, turn, { force: true, manual: true });
    for (let attempt = 0; cardOk === false && attempt < 3; attempt += 1) {
      await sleep(80 * 2 ** attempt);
      cardOk = await flushTurn(entry, turn, { force: true, manual: true });
    }
    if (cardOk === false) {
      noteDeliveryFailure('card-final-failed', {
        sessionId: turn.sessionId, turn: turn.turnNo ?? undefined, messageId: turn.cardMessageId || undefined,
      });
      diag('card-final-failed', {
        sessionId: turn.sessionId, turn: turn.turnNo ?? undefined,
        messageId: turn.cardMessageId || undefined,
      });
    }

    if (policy.urgent && turn.cardMessageId !== '' && event?.type !== undefined) {
      await maybeUrgent(entry, turn, turn.cardMessageId);
    }

    let delivered = true;
    if (answer !== '') {
      const chunks = splitMessage(answer);
      const footer = answerFooter(entry, turn);
      let last = null;
      for (let index = 0; index < chunks.length; index += 1) {
        const isLast = index === chunks.length - 1;
        let sent = null;
        let failure = null;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            const card = isLast ? answerCard(chunks[index], footer) : null;
            sent = card === null
              ? await reply(turn.inbound, chunks[index])
              : await sendCardRouted(entry, turn, card);
            failure = null;
            break;
          } catch (error) {
            failure = error;
            if (attempt < 3) await sleep(80 * 2 ** (attempt - 1));
          }
        }
        if (failure !== null) {
          delivered = false;
          noteDeliveryFailure('answer-delivery-failed', {
            sessionId: turn.sessionId, turn: turn.turnNo ?? undefined, chunk: index + 1, total: chunks.length,
            error: String(failure?.message ?? failure).slice(0, 160),
          });
          logger.warn?.(`cc-connect: answer delivery failed: ${failure?.message ?? failure}`);
          diag('answer-delivery-failed', {
            sessionId: turn.sessionId, turn: turn.turnNo ?? undefined,
            chunk: index + 1, total: chunks.length, error: String(failure?.message ?? failure).slice(0, 160),
          });
          // Never stop silently: the reader must know the response above is partial.
          try {
            await reply(turn.inbound, `⚠️ 完整答复发送失败（第 ${index + 1}/${chunks.length} 段），请回桌面查看。`);
          } catch { /* the original failure is already logged */ }
          break;
        }
        last = sent;
      }
      if (policy.urgent && delivered && last?.messageId) await maybeUrgent(entry, turn, last.messageId);
      entry.lastText = turn.lastText;
    }

    // With an answer already delivered the notice would only repeat it.
    if (deps.notifyOnComplete !== true && options.forceNotice !== true) return;
    if (delivered && answer !== '' && event?.type !== EventType.Error && options.forceNotice !== true) return;

    // Per-session throttle. Duplicate settles are not news.
    const throttleMs = Number.isFinite(deps.completionThrottleMs)
      ? deps.completionThrottleMs
      : policy.completionThrottleSeconds * 1000;
    const previousAt = completionNotifiedAt.has(turn.sessionId) ? completionNotifiedAt.get(turn.sessionId) : -Infinity;
    if (now() - previousAt < throttleMs) {
      logger.info?.(`cc-connect: completion notice throttled for ${turn.sessionId}`);
      return;
    }
    completionNotifiedAt.set(turn.sessionId, now());

    try {
      const sent = await reply(turn.inbound, completionNotice(event, turn.lastText, 400));
      if (deps.behaviour?.urgent === true && sent?.messageId) {
        await maybeUrgent(entry, turn, sent.messageId);
      }
    } catch (error) {
      logger.warn?.(`cc-connect: completion notice failed: ${error?.message ?? error}`);
    }
  }

  /**
   * A bare duplicate Result (no turn id) after the conversation's last turn has
   * already closed historically produced a completion reminder. Keep that notice
   * path, throttled, without touching any card or counting another turn.
   */
  async function noticeOrphanCompletion(entry, event) {
    if (deps.notifyOnComplete !== true) return;
    if (entry.sessionId === '' || entry.lastInbound === null) return;
    const throttleMs = Number.isFinite(deps.completionThrottleMs)
      ? deps.completionThrottleMs
      : policy.completionThrottleSeconds * 1000;
    const previousAt = completionNotifiedAt.has(entry.sessionId) ? completionNotifiedAt.get(entry.sessionId) : -Infinity;
    if (now() - previousAt < throttleMs) return;
    completionNotifiedAt.set(entry.sessionId, now());
    try {
      await reply(entry.lastInbound, completionNotice(event, entry.lastText, 400));
    } catch (error) {
      logger.warn?.(`cc-connect: duplicate completion notice failed: ${error?.message ?? error}`);
    }
  }

  /**
   * Announce the end of a turn that the **desktop** started.
   *
   * A Feishu-driven turn is already covered: we follow the session it created, so
   * `finalize()` sends the notice. A session the user opened in the DSH window has no
   * conversation entry here at all, so before this the desktop could finish a
   * 20-minute job and nobody heard about it — the 「桌面对话结束没有消息提醒」 report.
   *
   * v1 covered it through the desktop bridge, which forwarded *every* desktop session
   * event to the daemon; the daemon then sent the notice to the chat it had most
   * recently interacted with. That is the delivery rule reused here (`chatForSession`
   * in the bridge: our binding for the session, else the freshest chat), because a
   * desktop session has no binding of its own.
   *
   * Everything is best effort: a notice that cannot be delivered must never disturb the
   * turn that produced it.
   *
   * @param {object} session the host's session object
   * @param {object} event one `session/event` payload
   */
  async function handleExternalSessionEvent(session, event) {
    if (deps.notifyOnComplete !== true) return;
    const sessionId = String(session?.id ?? session?.sessionId ?? '');
    if (sessionId === '') return;
    // Our own sessions are announced once, by the follow stream. Announcing them here
    // as well would send two notices per turn.
    const ours = [...conversations.values()].some((entry) => entry.sessionId === sessionId);
    if (ours) {
      if (event?.type === 'turn/end') diag('external-turn-end', { ours: true, sessionId });
      return;
    }

    const type = String(event?.type ?? '');
    if (type === 'assistant/message') {
      // Keep the last thing the agent said, so the notice answers 「结果是什么」 and not
      // only 「结束了」.
      const text = messageText(event.data);
      if (text.trim() === '') return;
      if (externalText.size >= EXTERNAL_TEXT_LIMIT) externalText.clear();
      externalText.set(sessionId, text);
      return;
    }
    if (type === 'deliverables/presented') {
      // `present` declared final files: the notice's 「产出」 line answers 「文件在哪」
      // without opening the desktop. Keep at most five paths, newest wins.
      const files = (event?.data?.files ?? [])
        .map((file) => (typeof file === 'string' ? file : file?.path))
        .filter((path) => typeof path === 'string' && path !== '');
      if (files.length === 0) return;
      if (externalFiles.size >= EXTERNAL_TEXT_LIMIT) externalFiles.clear();
      externalFiles.set(sessionId, files);
      return;
    }
    if (type === 'turn/start') {
      // Remember when the turn began: a notification for a two-second reply is noise, and
      // the threshold below needs this even for a session this plugin does not follow.
      if (externalTurnStarted.size >= EXTERNAL_TEXT_LIMIT) externalTurnStarted.clear();
      externalTurnStarted.set(sessionId, event?.time ?? now());
      return;
    }
    if (type !== 'turn/end') return;

    // A subagent is internal machinery, not a conversation: its turns end constantly in a
    // multi-agent run, and notifying each one buries the notices that matter. The trace
    // showed three of them finishing in the same millisecond.
    if (isSubagentSession(session)) {
      externalText.delete(sessionId);
      externalTurnStarted.delete(sessionId);
      diag('external-turn-end', { ours: false, sessionId, notified: false, reason: 'subagent' });
      return;
    }

    // How long did the turn actually run? v1 only ever spoke up about a job that took a
    // while (its completion notice existed for long tasks). The threshold is configurable,
    // and 0 means 「notify every turn」.
    const startedAt = externalTurnStarted.get(sessionId);
    externalTurnStarted.delete(sessionId);
    const minMs = Math.max(0, policy.completionMinSeconds) * 1000;
    if (minMs > 0) {
      const elapsed = startedAt === undefined ? null : Math.max(0, (event?.time ?? now()) - startedAt);
      // An unknown start is not 「short」: a plugin that activated mid-turn must not swallow
      // the notice for the job that was already running.
      if (elapsed !== null && elapsed < minMs) {
        externalText.delete(sessionId);
        diag('external-turn-end', { ours: false, sessionId, notified: false, reason: 'too-short', elapsed });
        return;
      }
    }

    // The title is resolved, not read off the session: the host's session object has none
    // (it is a `session/title` projection), which is why the notice used to show nothing
    // but 「会话 ID：session-…」.
    const title = await resolveSessionTitle(sessionId, session);

    // **Where**: the owner's direct chat with the bot, like v1's hook. A completion notice
    // is personal — the DM is the chat the user reads it in. Only when no owner is known
    // does it fall back to the chat resolution used for approvals.
    const ownerOpenId = typeof deps.feishu?.ownerOpenId === 'string' ? deps.feishu.ownerOpenId : '';
    let target = null;
    if (ownerOpenId === '') {
      try {
        target = (await deps.bridge?.deliveryForSession?.(sessionId, title, { create: false })) ?? null;
      } catch (error) {
        diag('external-turn-end', { ours: false, sessionId, notified: false, reason: 'resolve-failed', error: String(error?.message ?? error) });
        return;
      }
      if (target === null || target.chatId === undefined || target.chatId === '') {
        diag('external-turn-end', { ours: false, sessionId, notified: false, reason: 'no-chat' });
        return;
      }
    }

    const throttleMs = Number.isFinite(deps.completionThrottleMs)
      ? deps.completionThrottleMs
      : policy.completionThrottleSeconds * 1000;
    const previousAt = completionNotifiedAt.has(sessionId) ? completionNotifiedAt.get(sessionId) : -Infinity;
    if (now() - previousAt < throttleMs) {
      logger.info?.(`cc-connect: desktop completion notice throttled for ${sessionId}`);
      diag('external-turn-end', { ours: false, sessionId, notified: false, reason: 'throttled' });
      return;
    }
    completionNotifiedAt.set(sessionId, now());
    diag('external-turn-end', {
      ours: false, sessionId, notified: true, via: ownerOpenId === '' ? 'chat' : 'dm', chatId: target?.chatId ?? '',
    });

    const lastText = externalText.get(sessionId) ?? '';
    externalText.delete(sessionId);
    const deliverables = externalFiles.get(sessionId) ?? [];
    externalFiles.delete(sessionId);
    const kind = String(event?.data?.reason?.kind ?? '');
    const failed = kind === 'error' || kind === 'failed';
    // v1's desktop hook sent this as a card, not a sentence (green
    // 「✅ … 任务完成」 / orange 「🔔 … 等待你操作」, body = 项目 / 会话 / 主机 / 路径 / 时间
    // plus the last output). A plain line lost both the context and the formatting.
    const noticeCard = desktopNoticeCard({
      failed,
      title,
      sessionId,
      // `session.header.cwd` is often empty for a desktop session; the workspace
      // registry knows which folder the session belongs to, so ask there first.
      workspacePath: await resolveWorkspacePath(sessionId, session),
      deliverables,
      lastText,
      at: now(),
    });

    try {
      const sent = ownerOpenId !== ''
        ? await deps.rest.sendCardToOpenId(ownerOpenId, noticeCard)
        : await deps.rest.sendCard(target.chatId, noticeCard);
      if (policy.urgent && sent?.messageId && ownerOpenId !== '') {
        try {
          await deps.rest.urgent(sent.messageId, ownerOpenId);
        } catch (error) {
          logger.warn?.(`cc-connect: urgent skipped: ${error?.message ?? error}`);
        }
      }
    } catch (error) {
      logger.warn?.(`cc-connect: desktop completion notice failed: ${error?.message ?? error}`);
      if (ownerOpenId !== '') {
        // A DM that cannot be delivered should still reach the user through the fallback
        // chat resolution rather than vanishing.
        try {
          const fallback = (await deps.bridge?.deliveryForSession?.(sessionId, title, { create: false })) ?? null;
          if (fallback !== null && fallback.chatId) await deps.rest.sendCard(fallback.chatId, noticeCard);
        } catch (inner) {
          logger.warn?.(`cc-connect: fallback notice failed too: ${inner?.message ?? inner}`);
        }
      }
    }
  }

  /** Is this session an internal subagent (never a conversation the user started)? */
  function isSubagentSession(session) {
    const header = session?.header;
    const raw = header?.origin ?? session?.origin;
    const kind = typeof raw === 'string' ? raw : raw?.kind;
    return kind === 'subagent';
  }

  /**
   * The folder a session runs in.
   *
   * `session.header.cwd` is frequently empty for a session the user opened in the DSH
   * window, which is why the notice's 目录 line kept disappearing. The workspace
   * registry owns the session→folder mapping (`workspace/list` carries `sessionIds`),
   * so ask it first and keep the header as the fallback. Best effort: a lookup failure
   * must not cost the notice itself.
   *
   * @param {string} sessionId
   * @param {object} session
   */
  async function resolveWorkspacePath(sessionId, session) {
    const headerCwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : '';
    try {
      const listed = await deps.sessions.listWorkspaces();
      const match = (listed ?? []).find((workspace) => workspace.sessionIds?.includes(sessionId));
      if (match !== undefined && match.path !== '') return match.path;
    } catch (error) {
      logger.warn?.(`cc-connect: workspace lookup for the notice failed: ${error?.message ?? error}`);
    }
    return headerCwd;
  }

  /**
   * Heal an empty workspace path from the host registry.
   *
   * Older state files can carry a workspace row with `path: ''` (the id was
   * persisted, the directory was not). The session still runs in the right
   * folder because DSH owns the workspace id, but every plugin surface that
   * reads `routing.workspaces()` — `/dir`, `/status`, the approval card's
   * project label and the answer footer — then claims the workspace is unbound.
   * Ask the host once for the id (or for the session's workspace) and write the
   * discovered path back, without ever overwriting a path the user already has.
   */
  async function refreshWorkspacePath(workspaceId = '', sessionId = '') {
    if (workspaceId !== '') {
      const local = deps.routing.workspaces().find((item) => item.id === workspaceId);
      if (local?.path !== undefined && local.path !== '') return local.path;
    }
    if (typeof deps.sessions.listWorkspaces !== 'function') return '';
    try {
      const listed = await deps.sessions.listWorkspaces();
      const byId = workspaceId === ''
        ? undefined
        : listed.find((item) => item.workspaceId === workspaceId);
      const bySession = sessionId === ''
        ? undefined
        : listed.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId));
      const match = byId ?? bySession;
      if (match === undefined || typeof match.path !== 'string' || match.path === '') return '';
      if (typeof match.workspaceId === 'string' && match.workspaceId !== '') {
        deps.routing.registerWorkspace(match.workspaceId, match.path);
      }
      return match.path;
    } catch (error) {
      logger.warn?.(`cc-connect: workspace path lookup failed: ${error?.message ?? error}`);
      return '';
    }
  }

  return {
    stats,

    /** Desktop-originated session events (see {@link handleExternalSessionEvent}). */
    handleExternalSessionEvent,

    /**
     * The bridge is about to post an interaction below this session's current
     * message. Freeze the old progress card first so its later updates cannot pull
     * the topic viewport back above the question.
     */
    noteInteractionPosting(sessionId) {
      return pauseProgressCards(String(sessionId ?? ''));
    },

    /** The topic of the live Feishu turn driving this session, if any. */
    deliveryForActiveTurn(sessionId) {
      return activeTurnDelivery(String(sessionId ?? ''));
    },

    /**
     * Handle one inbound event payload.
     *
     * Never throws: a failure is reported back into the chat, because a silent drop
     * looks exactly like the bot being dead.
     *
     * @param {object} payload the parsed `im.message.receive_v1` envelope
     */
    async handleInbound(payload) {
      const inbound = normalizeInbound(payload);
      if (inbound === null) {
        stats.ignored += 1;
        return { handled: false, reason: 'not-a-message' };
      }
      const dedup = deps.dedup;
      if (dedup === undefined || typeof dedup.start !== 'function') {
        // Compatibility for an injected legacy deduplicator.
        if (dedup?.accept?.(inbound.messageId) === false) {
          stats.ignored += 1;
          return { handled: false, reason: 'duplicate' };
        }
        const result = await this.handleNormalized(inbound);
        rememberInbound(payload, result);
        return result;
      }

      const claim = dedup.start(inbound.messageId, async () => {
        try {
          const result = await this.handleNormalized(inbound);
          // A retryable processing error must remain redeliverable. Everything else
          // (accepted prompt, command, or a definitive gate decision) is committed
          // so a redelivery after a lost ACK cannot run a second time.
          if (result?.reason === 'error') dedup.release(inbound.messageId);
          else dedup.commit(inbound.messageId);
          return result;
        } catch (error) {
          dedup.release(inbound.messageId);
          throw error;
        }
      });
      if (claim.state === 'done') {
        stats.ignored += 1;
        const result = { handled: false, reason: 'duplicate' };
        rememberInbound(payload, result);
        return result;
      }
      // A concurrent redelivery waits for the first attempt and reports its outcome,
      // so an ACK is only sent once the prompt was really accepted.
      const result = await claim.promise;
      if (result?.reason === 'error') result.ack = 'retry';
      rememberInbound(payload, result);
      return result;
    },

    /** The last inbound messages and what happened to each, newest last. */
    inboundLog() {
      return inboundLog.map((entry) => ({ ...entry }));
    },

    /** Turn one inbound message into a prompt (text, or text + downloaded image). */
    async buildPromptFor(inbound) {
      return buildPrompt(inbound);
    },

    async handleInboundInner(payload) {
      const inbound = normalizeInbound(payload);
      if (inbound === null) {
        stats.ignored += 1;
        return { handled: false, reason: 'not-a-message' };
      }
      return this.handleNormalized(inbound);
    },

    /**
     * The gate-and-dispatch half, for an already-normalised inbound.
     *
     * A card button produces a normal inbound (the click carries the chat, the operator
     * and the card's message id) but no envelope, and it must **not** be deduplicated:
     * the same card is clicked several times, and every click is a separate intent.
     *
     * @param {object} inbound as returned by {@link normalizeInbound}
     */
    async handleNormalized(inbound) {
      // Before the gates: 「where did the user last talk」 must not depend on whether this
      // particular message was actionable.
      rememberChat(inbound);
      if (inbound.chatType !== 'p2p' && inbound.threadId !== '' && inbound.rootId !== '') {
        // The first prompt was stored under its provisional root id until Feishu
        // returned a real thread. Commands sent in that thread must see the same entry.
        const rootKey = keyFor(inbound.chatId, inbound.rootId);
        const threadKey = keyFor(inbound.chatId, inbound.threadId);
        const fromRoot = conversations.get(rootKey);
        if (fromRoot !== undefined && !conversations.has(threadKey)) {
          conversations.delete(rootKey);
          conversations.set(threadKey, fromRoot);
        }
      }

      // --- gates, in the order v1 applied them -----------------------------

      // 1. A private chat is notification-only by default (`group_only`). This is v1's
      //    default and it is a safety property: the plan-approval channel must not also
      //    be a remote shell.
      if (policy.groupOnly && inbound.chatType === 'p2p') {
        stats.ignored += 1;
        return { handled: false, reason: 'group-only' };
      }

      // 2. An allow-list, when set, is absolute — commands included, because `/list`
      //    leaks conversation titles. `/whoami` is the one exception: a blocked person
      //    needs to learn their own open_id to ask for access, and it reveals nothing
      //    they do not already own.
      const command = parseCommand(inbound.text);
      const identityQuery = command.isCommand && command.name === 'whoami';
      if (policy.allowFrom.length > 0 && !policy.allowFrom.includes(inbound.openId) && !identityQuery) {
        stats.ignored += 1;
        return { handled: false, reason: 'not-allowed' };
      }

      // 3. In a group, answering without an @ has to be asked for (`group_reply_all`),
      //    otherwise the bot replies to every message in the room.
      if (policy.groupReplyAll === false && inbound.chatType !== 'p2p'
        && !command.isCommand && inbound.mentions.length === 0) {
        stats.ignored += 1;
        return { handled: false, reason: 'needs-mention' };
      }

      // 4. Per-sender rate limit, so one person cannot spend the whole quota.
      if (allowSender(inbound.openId) === false) {
        stats.ignored += 1;
        if (shouldWarnRateLimited(inbound.openId)) {
          // Best effort: the whole point of this path is that things are going wrong.
          try { await reply(inbound, '⏳ 消息发送过快，请稍后再试。'); } catch { /* ignore */ }
        }
        return { handled: false, reason: 'rate-limited' };
      }

      sweepIdle();

      try {
        if (command.isCommand) {
          await handleCommand(inbound, command);
          stats.handled += 1;
          return { handled: true, kind: 'command' };
        }

        // A pending question turns the next plain message into its answer. This has
        // to run before the binding check: a question can belong to a session the
        // desktop started, whose chat is not bound as a prompt target.
        if (deps.bridge !== undefined) {
          const answered = await deps.bridge.handleText({
            chatId: inbound.chatId,
            text: stripMention(inbound.text).trim(),
            threadId: inbound.threadId,
            rootId: inbound.rootId,
            // Explicit false matters: a top-level chat message must not consume a
            // pending card that was sent into one of this group's topics.
            topicScoped: conversationTopicFor(inbound) !== '',
          });
          if (answered?.handled === true) {
            stats.handled += 1;
            return { handled: true, kind: 'answer', reason: answered.reason };
          }
        }

        // A top-level message inherits the group's session. A message inside a topic
        // resolves that topic's explicit binding or durable owner — never the group's
        // session by accident.
        const route = resolveInboundRoute(inbound);
        const topicId = route.topicId;
        if (route.kind === 'owner' && topicId !== null && inbound.rootId !== ''
          && inbound.rootId !== topicId) {
          // The first turn was keyed by its provisional root message id until Feishu
          // returned the real thread. Move that in-memory conversation to the thread
          // key now, so `/cancel`, `/new` and late events all operate on one entry.
          const rootEntry = conversations.get(keyFor(inbound.chatId, inbound.rootId));
          const threadKey = keyFor(inbound.chatId, topicId);
          if (rootEntry !== undefined && !conversations.has(threadKey)) {
            conversations.delete(keyFor(inbound.chatId, inbound.rootId));
            conversations.set(threadKey, rootEntry);
          }
        }
        let binding = route.binding;
        if (route.kind === 'topic-new' && binding !== null) {
          // The fallback supplied only the workspace. Give the new topic its own row
          // before bindSession records the session that this message will create.
          binding = deps.routing.bind(inbound.chatId, topicId, binding.workspaceId);
        }
        if (binding === null) {
          // v2 binds per chat and starts empty; this is the first thing a new group
          // sees, so it has to be actionable without knowing any absolute path.
          const listed = await listWorkspaces();
          const picker = listed.error === ''
            ? formatWorkspaceList(listed.workspaces)
            : `（读取工作区失败：${listed.error}）`;
          await reply(inbound,
            `这个群还没有绑定工作区。\n\n${picker}\n\n`
            + '回复 /bind <序号> 绑定已有工作区，或用 /bind <目录路径> 绑定一个新目录。绑定后发消息即可开始。');
          stats.handled += 1;
          return { handled: true, kind: 'unbound' };
        }

        // Queue depth: refuse rather than pile up turns the model cannot get to.
        const entry = conversationFor(inbound.chatId, topicId);
        if (route.kind === 'topic-new' && topicId !== null && !entry.pendingTitle) {
          // `/new <title>` typed in the group timeline parks its title on the group
          // conversation; the next top-level prompt now creates its own topic.
          const parent = conversations.get(keyFor(inbound.chatId, null));
          if (parent !== undefined && parent !== entry && parent.pendingTitle !== '') {
            entry.pendingTitle = parent.pendingTitle;
            parent.pendingTitle = '';
          }
        }
        const inFlight = activeTurnCount(entry);
        if (policy.queueMaxDepth > 0 && inFlight >= policy.queueMaxDepth) {
          await reply(inbound, `当前还有 ${inFlight} 个任务在跑，超出队列上限（${policy.queueMaxDepth}），请稍后再发。`);
          stats.ignored += 1;
          return { handled: false, reason: 'queue-full' };
        }

        let sessionId;
        let turn = null;
        try {
          // Resolve the attachment before ensureSession: a missing/unsupported image
          // must not leave behind an empty DSH session merely because its fetch failed.
          const prompt = await buildPrompt(inbound);
          sessionId = await ensureSession(inbound, entry, binding, route.sessionId);
          entry.lastActivity = now();
          // Quiet hours suppress the push, never the work: the turn still runs.
          const quiet = await deps.quiet.shouldSuppressPush(new Date(now()));
          turn = newTurn(entry, inbound, sessionId);
          turn.suppressPush = quiet === true;
          entry.turns.push(turn);
          // Bound per-conversation memory: terminal turns keep only a short history.
          const terminal = entry.turns.filter((item) => item.state === 'done');
          for (let index = 0; index < terminal.length - MAX_TURN_HISTORY; index += 1) {
            const stale = entry.turns.indexOf(terminal[index]);
            if (stale !== -1) entry.turns.splice(stale, 1);
          }
          await deps.sessions.sendInput(sessionId, prompt);
        } catch (error) {
          // Setup failed before the prompt was accepted: there is no live turn to
          // release, but remove the placeholder so it cannot occupy a queue slot.
          if (turn !== null) {
            turn.state = 'done';
            clearTurnTimers(turn);
            const at = entry.turns.indexOf(turn);
            if (at !== -1) entry.turns.splice(at, 1);
            diag('prompt-rejected', { sessionId: turn.sessionId, error: String(error?.message ?? error).slice(0, 160) });
          }
          throw error;
        }
        startTurnTimer(entry, turn);

        if (turn.suppressPush === true) {
          stats.handled += 1;
          return {
            handled: true, kind: 'quiet', sessionId, route: route.kind,
            ...(inbound.threadId === '' ? {} : { threadId: inbound.threadId }),
            ...(inbound.rootId === '' ? {} : { rootId: inbound.rootId }),
          };
        }

        await flushTurn(entry, turn);
        stats.handled += 1;
        return {
          handled: true, kind: 'prompt', sessionId, route: route.kind,
          ...(inbound.threadId === '' ? {} : { threadId: inbound.threadId }),
          ...(inbound.rootId === '' ? {} : { rootId: inbound.rootId }),
        };
      } catch (error) {
        stats.failed += 1;
        logger.error?.(`cc-connect: inbound failed: ${error?.message ?? error}`);
        try {
          await reply(inbound, `❌ 处理失败：${error?.message ?? error}`);
        } catch {
          // Reporting the failure must not throw too.
        }
        return { handled: false, reason: 'error', error: String(error?.message ?? error) };
      }
    },

    /** Handle one card action (a button click). */
    async handleCardAction(rawPayload) {
      // Feishu sends the click as the `card.action.trigger` EVENT (nested under
      // `event.{action,operator,context}`); the paths below read flat keys. Normalise
      // once here so every consumer — the bridge, command buttons, archive, replyToCard —
      // sees the same shape. Idempotent for an already-flat payload.
      const payload = normalizeCardAction(rawPayload);
      // The Feishu bridge owns the cards it sent — approvals, questions and the
      // batch summary. It has to see the click first: the legacy handler below
      // answers through an RPC (`waterfall/respond`) the host does not expose.
      if (deps.bridge !== undefined) {
        const bridged = await deps.bridge.handleCardAction(payload);
        if (bridged?.handled === true) return bridged;
      }

      const buttonCallback = payload?.action?.value?.callback;
      let callback = typeof buttonCallback === 'string' ? buttonCallback : '';
      // A legacy `select_static` reports the chosen option in `action.option`, not
      // `action.value.callback`. Only command callbacks may enter through that field:
      // arbitrary option text must never reach the approval/question answer path below.
      if (callback === '' && typeof payload?.action?.option === 'string') {
        if (parseCommandCallback(payload.action.option) === null) {
          return { handled: false, reason: 'no-callback' };
        }
        callback = payload.action.option;
      }
      if (callback === '') return { handled: false, reason: 'no-callback' };

      // Command buttons (`act:/switch 2`, `nav:/list 2`) reuse the command path: v1's
      // cards carried a command string for exactly this reason, so a click cannot drift
      // from what the typed command does.
      const commandClick = parseCommandCallback(callback);
      if (commandClick !== null) return this.runCommandFromCard(payload, commandClick);

      // Archiving is the one click that must not simply re-run its command: the confirmed
      // action carries its own prefix so a picker cannot archive anything by itself.
      const archiveClick = parseArchiveCallback(callback);
      if (archiveClick !== null) return this.archiveFromCard(payload, archiveClick);

      const current = deps.interactions.current();
      if (current === null) {
        await this.replyToCard(payload, '这个卡片已经失效了。');
        return { handled: true, kind: 'expired' };
      }
      const questionIndex = deps.interactions.currentQuestionIndex();
      const result = deps.interactions.answer(current.requestId, questionIndex, callback);
      if (result.accepted === false) {
        // Consumed, never treated as free text.
        return { handled: true, kind: 'stale', reason: result.reason };
      }
      await this.replyToCard(payload, `第 ${questionIndex + 1} 题已作答：${result.display}`);
      // A single question submits at once; a batch waits for the confirmation card.
      if (!deps.interactions.needsConfirmation()) {
        const submitted = await deps.interactions.submit(current.requestId, async (entry) => {
          await deps.sessions.respond(entry.requestId, buildAnswer(entry));
        });
        if (submitted.ok === false) {
          await this.replyToCard(payload, `提交失败：${submitted.error}。可以重新点一次。`);
        }
      }
      return { handled: true, kind: 'answer' };
    },

    /** Reply into the chat a card action came from. */
    async replyToCard(payload, text) {
      const chatId = payload?.open_chat_id ?? payload?.context?.open_chat_id ?? '';
      if (chatId === '') {
        logger.warn?.('cc-connect: card action had no chat id; answer left unsent');
        return;
      }
      await deps.rest.sendText(chatId, text);
    },

    /**
     * Run a command that came from a button click.
     *
     * The click is turned into a normal inbound message and handed to the same handler a
     * typed command uses, so `/switch 2` from a card and `/switch 2` from the keyboard
     * cannot behave differently. Everything the command needs is on the callback payload:
     * the chat, the clicker and the card message (used as the reply target).
     */
    async runCommandFromCard(payload, click) {
      const chatId = payload?.open_chat_id ?? payload?.context?.open_chat_id ?? '';
      if (chatId === '') return { handled: false, reason: 'no-chat' };
      const openId = payload?.operator?.open_id ?? payload?.open_id ?? '';
      const inbound = {
        messageId: payload?.open_message_id ?? '',
        chatId,
        chatType: 'group',
        threadId: payload?.open_thread_id ?? '',
        parentId: '',
        openId,
        text: click.text,
        mentions: [],
      };
      try {
        const result = await this.handleNormalized(inbound);
        return { handled: true, kind: 'command', command: click.text, result };
      } catch (error) {
        logger.warn?.(`cc-connect: card command failed: ${error?.message ?? error}`);
        await this.replyToCard(payload, `❌ 命令失败：${error?.message ?? error}`);
        return { handled: true, kind: 'command-error', error: String(error?.message ?? error) };
      }
    },

    /**
     * Archive the session the confirmation card was about.
     *
     * The candidate list is rebuilt from the host at click time instead of trusting a
     * number stored earlier: between showing the picker and confirming it, `/list` can
     * have changed, and archiving 「whatever is number 2 now」 is not what was agreed to.
     */
    async archiveFromCard(payload, click) {
      const chatId = payload?.open_chat_id ?? payload?.context?.open_chat_id ?? '';
      const cardId = actionCardId(payload);
      if (cardId !== '') {
        if (claimedActionCards.has(cardId)) {
          return { handled: true, kind: 'archive-duplicate' };
        }
        claimedActionCards.add(cardId);
        if (claimedActionCards.size > CLAIMED_ACTION_LIMIT) {
          const oldest = claimedActionCards.values().next().value;
          if (oldest !== undefined) claimedActionCards.delete(oldest);
        }
      }
      // Claim and retire before any await: a second delivery of this click cannot
      // enter the archive path, and the dangerous confirmation button disappears even
      // when the host takes a while to answer.
      await patchActionCard(payload, '⏳ 正在归档', ['正在处理；这张卡上的按钮已失效。']);
      const entry = conversations.get(keyFor(chatId, payload?.open_thread_id ?? null));
      let listed = [];
      try {
        listed = await deps.sessions.listSessions();
      } catch (error) {
        await patchActionCard(payload, '⚠️ 无法归档', ['读取会话列表失败，未执行归档。']);
        await this.replyToCard(payload, `读取会话列表失败：${String(error?.message ?? error)}`);
        return { handled: true, kind: 'archive-error' };
      }
      const currentId = entry?.sessionId ?? '';
      const candidates = listed.filter((session) => session.id !== currentId);
      const chosen = candidates[click.index - 1];
      if (chosen === undefined) {
        await patchActionCard(payload, '⚠️ 归档已失效', ['会话列表已经变化，未执行归档。']);
        await this.replyToCard(payload, `会话列表已经变了，序号 ${click.index} 现在不存在。发 /delete 重新选。`);
        return { handled: true, kind: 'archive-stale' };
      }
      if (click.stopActivity && typeof deps.sessions.cancelSession === 'function') {
        try { await deps.sessions.cancelSession(chosen.id); } catch { /* it may already be idle */ }
      }
      try {
        await deps.sessions.archiveSession(chosen.id);
      } catch (error) {
        const message = String(error?.message ?? error);
        if (/session-active|正在运行|active/i.test(message)) {
          // The host refuses to archive a running session; offer the one-click follow-up
          // instead of making the user type two commands in the right order.
          await patchActionCard(payload, '⚠️ 会话仍在运行', ['原确认卡已失效；请用新的确认卡继续。']);
          await this.replyToCard(payload, '该会话正在运行，先把这一回合取消再归档。');
          try {
            await this.replyCardToConversation(chatId, archiveConfirmCard(chosen, archiveCallback(click.index, { stopActivity: true })));
          } catch { /* the hint above is enough */ }
          return { handled: true, kind: 'archive-active' };
        }
        await patchActionCard(payload, '⚠️ 归档失败', [`未归档：${message}`]);
        await this.replyToCard(payload, `归档失败：${message}`);
        return { handled: true, kind: 'archive-error', error: message };
      }
      const name = (chosen.title ?? '').trim() || chosen.id.slice(0, 8);
      await patchActionCard(payload, '✅ 已归档', [`「${name}」已从会话列表移出，可在 DSH 桌面恢复。`]);
      await this.replyToCard(payload, `已归档「${name}」。在 DSH 桌面里可以恢复。`);
      return { handled: true, kind: 'archived', sessionId: chosen.id };
    },

    /** Reply a card into a chat (used by flows that only have the chat id). */
    async replyCardToConversation(chatId, card) {
      if (chatId === '') throw new Error('no chat to reply into');
      return deps.rest.sendCard(chatId, card);
    },

    /** Stop every timer and follow stream, folding cards that can no longer update. */
    async shutdown() {
      const closing = [];
      for (const [, entry] of conversations) {
        for (const turn of liveTurns(entry)) {
          turn.state = 'done';
          clearTurnTimers(turn);
          deps.progress.cancel(turn.card);
          closing.push(flushTurn(entry, turn, { force: true, manual: true }));
        }
      }
      const wait = Promise.allSettled(closing);
      deps.sessions.closeAll();
      conversations.clear();
      await wait;
    },

    /** The card state for a conversation, for tests and diagnostics. */
    diagnostics() {
      const rows = [];
      for (const entry of conversations.values()) {
        const live = liveTurns(entry);
        if (live.length === 0) continue;
        rows.push({
          chatId: entry.chatId, topicId: entry.topicId, sessionId: entry.sessionId,
          running: live.filter((turn) => turn.state === 'running').length,
          queued: live.filter((turn) => turn.state === 'queued').length,
          turns: live.map((turn) => ({
            seq: turn.seq, turn: turn.turnNo, state: turn.state,
            card: turn.cardMessageId || '', retries: turn.retryAttempt,
            queuedPush: turn.suppressPush === true,
          })),
        });
      }
      return {
        conversations: rows,
        deliveryFailures: deliveryFailures.map((entry) => ({ ...entry })),
        lastInbound: inboundLog.at(-1) ?? null,
      };
    },

    /** The card state for a conversation, for tests and diagnostics. */
    conversation(chatId, topicId = null) {
      return conversations.get(keyFor(chatId, topicId)) ?? null;
    },
  };
}

/** Shape the answer the DSH host expects for a waterfall request. */
export function buildAnswer(entry) {
  if (entry.kind === 'permission') {
    return { behavior: 'allow', answers: [] };
  }
  if (entry.kind === 'plan') {
    return { behavior: 'allow', approve: entry.approveLabel || 'Approve' };
  }
  return {
    behavior: 'allow',
    answers: entry.questions.map((question, index) => ({
      id: question.id,
      selected: entry.answers[index] ?? [],
    })),
  };
}

export { STATUS };
