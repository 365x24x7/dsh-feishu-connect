import { prepareCardMarkdown } from '../feishu/markdown.js';

/**
 * Progress card renderer.
 *
 * One living card per session, updated in place — v1's design, kept because a stream
 * of separate messages buries the conversation. The card has three optional panels
 * (thinking / tools / updates) and an honest terminal state.
 *
 * Rules that matter and are easy to get wrong:
 *
 *  - **Updates are coalesced.** Feishu rate-limits per chat; pushing every delta
 *    makes the card lag behind the model and eventually 429s. `dirty` + a debounce
 *    interval in the caller keeps one update per window.
 *  - **A hidden panel is not rendered at all**, rather than rendered empty: an empty
 *    「思考」 section reads like a bug.
 *  - **Truncation is per item**, and the ellipsis is part of the budget so a
 *    truncated line never exceeds the configured length.
 *  - **Terminal states are explicit.** A cancelled turn must not look completed.
 */

export const STATUS = Object.freeze({
  Queued: 'queued',
  Running: 'running',
  Completed: 'completed',
  Canceled: 'canceled',
  Failed: 'failed',
  Waiting: 'waiting',
});

const DEFAULT_LIMITS = Object.freeze({ thinkingMaxLen: 300, toolMaxLen: 500 });

/**
 * Truncate to `maxLen` characters including the ellipsis.
 * @param {string} text
 * @param {number} maxLen 0 means "no truncation"
 */
export function truncate(text, maxLen) {
  const value = String(text ?? '');
  if (!Number.isFinite(maxLen) || maxLen <= 0) return value;
  const characters = [...value];
  if (characters.length <= maxLen) return value;
  if (maxLen <= 1) return '…';
  return `${characters.slice(0, maxLen - 1).join('')}…`;
}

/**
 * @param {object} options
 * @param {{thinkingMessages?: boolean, toolMessages?: boolean, mergeText?: boolean,
 *          thinkingMaxLen?: number, toolMaxLen?: number}} [options.display]
 * @param {string} [options.title]
 */
export function createProgressCard(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };

  return {
    /** Header prefix, v1's `progressAgentLabel`: 「<agent> · 进行中」. */
    agent: typeof options.agent === 'string' && options.agent.trim() !== '' ? options.agent.trim() : 'DSH',
    display: {
      thinking: options.display?.thinkingMessages !== false,
      tools: options.display?.toolMessages !== false,
      updates: options.display?.mergeText === true,
      ...limits,
    },

    /**
     * Change which panels render, without rebuilding the renderer.
     *
     * `/quiet` switches the mode at runtime (v1 mutated the engine's own display struct, so
     * the change was process-local and a restart went back to the config). The card factory
     * is created once per connection, so it needs a mutator instead of new options.
     *
     * @param {{thinking?: boolean, tools?: boolean, updates?: boolean}} next
     */
    setDisplay(next = {}) {
      if (typeof next.thinking === 'boolean') this.display.thinking = next.thinking;
      if (typeof next.tools === 'boolean') this.display.tools = next.tools;
      if (typeof next.updates === 'boolean') this.display.updates = next.updates;
      return this.display;
    },

    /**
     * Build the mutable card state for one session.
     * @param {string} sessionId
     * @param {string} title
     */
    create(sessionId, title) {
      return {
        sessionId,
        title: title ?? '',
        thinking: [],
        tools: [],
        updates: [],
        status: STATUS.Running,
        error: '',
        cardId: '',
        dirty: true,
      };
    },

    /**
     * Apply one engine event. Returns whether the card changed.
     *
     * Text events only enter the card when `mergeText` is on; otherwise the caller
     * sends them as ordinary messages, which is the v1 behaviour.
     */
    apply(card, event) {
      switch (event?.type) {
        case 'thinking': {
          if (!this.display.thinking) return false;
          const text = String(event.content ?? '');
          if (text === '') return false;
          const last = card.thinking.at(-1);
          // Deltas of one paragraph are appended, not pushed as separate rows.
          if (last !== undefined && last.open) last.text += text;
          else card.thinking.push({ text, open: true });
          card.dirty = true;
          return true;
        }
        case 'text': {
          // Speaking means the reasoning paragraph is finished, whether or not the
          // text itself is displayed: leaving it open would merge a later, unrelated
          // reasoning burst into the earlier one.
          const closedThinking = card.thinking.some((entry) => entry.open);
          for (const entry of card.thinking) entry.open = false;
          if (!this.display.updates) {
            if (closedThinking) card.dirty = true;
            return closedThinking;
          }
          const text = String(event.content ?? '');
          if (text === '' && !closedThinking) return false;
          if (text !== '') {
            const last = card.updates.at(-1);
            if (last !== undefined && last.open) last.text += text;
            else card.updates.push({ text, open: true });
          }
          card.dirty = true;
          return true;
        }
        case 'tool_use': {
          if (!this.display.tools) return false;
          const name = event.toolName ?? 'tool';
          const existing = card.tools.findIndex((tool) => tool.open && tool.name === name);
          if (existing !== -1) {
            card.tools[existing].count += 1;
          } else {
            card.tools.push({ name, input: String(event.toolInput ?? ''), open: true, count: 1 });
          }
          card.dirty = true;
          return true;
        }
        case 'tool_result': {
          if (!this.display.tools) return false;
          const tool = [...card.tools].reverse().find((entry) => entry.open && entry.name === (event.toolName ?? 'tool'));
          if (tool === undefined) return false;
          tool.open = false;
          tool.ok = event.toolSuccess !== false;
          tool.result = String(event.toolResult ?? '');
          card.dirty = true;
          return true;
        }
        case 'result': {
          for (const entry of card.thinking) entry.open = false;
          for (const entry of card.tools) entry.open = false;
          for (const entry of card.updates) entry.open = false;
          card.status = STATUS.Completed;
          card.dirty = true;
          return true;
        }
        case 'error': {
          card.status = STATUS.Failed;
          card.error = String(event.error ?? 'unknown error');
          card.dirty = true;
          return true;
        }
        default:
          return false;
      }
    },

    /** Mark a turn cancelled. */
    cancel(card) {
      card.status = STATUS.Canceled;
      card.dirty = true;
      return card;
    },

    /** A prompt accepted by DSH while the session is still busy with an earlier turn. */
    queued(card) {
      card.status = STATUS.Queued;
      card.dirty = true;
      return card;
    },

    /** The host actually started this turn (`turn/start`). */
    resume(card) {
      card.status = STATUS.Running;
      card.dirty = true;
      return card;
    },

    /** The turn is blocked on a Feishu question/approval card. */
    wait(card) {
      card.status = STATUS.Waiting;
      card.dirty = true;
      return card;
    },

    /**
     * Render the card state into a Feishu interactive card.
     *
     * The layout is v1's (`platform/feishu/feishu.go`, `buildProgressCardJSONFromPayload`),
     * because the user reads it every turn:
     *
     *   header  「<agent> · 进行中 / 已完成 / 失败 / 已中断」 with v1's colours
     *   body    「思考 (n)」 collapsed · 「工具 (n)」/「更新 (n)」 expanded while running
     *   footer  a grey note; on completion v1's own sentence,
     *           「本过程卡片已停止更新，完整答复见下一条消息。」
     *
     * Two v2-specific notes:
     *  - The prompt is NOT printed inside the card. v1's card carried only the state in
     *    its header — the card is a reply inside the turn's topic, so which message it
     *    belongs to is already visible.
     *  - No element is emitted for an empty panel: v1 never showed 「思考 (0)」.
     *
     * @param {object} card
     * @param {object} [options]
     * @param {string} [options.note] extra footer line
     */
    render(card, options = {}) {
      const meta = STATE_META[card.status] ?? STATE_META[STATUS.Running];
      const running = card.status === STATUS.Running;
      const elements = [];

      if (card.thinking.length > 0) {
        elements.push(panel(
          `思考 (${card.thinking.length})`,
          // v1 patch(thinking-collapsed): the reasoning lane starts collapsed, so a
          // thoughtful turn does not push the answer off the screen.
          false,
          card.thinking.map((entry) => ({
            tag: 'div',
            icon: { tag: 'standard_icon', token: 'mindmap_outlined' },
            text: {
              tag: 'plain_text',
              content: `💭 ${truncate(entry.text, this.display.thinkingMaxLen)}`,
              text_size: 'notation',
              text_color: 'grey',
            },
          })),
        ));
      }

      if (card.tools.length > 0) {
        elements.push(panel(
          `工具 (${card.tools.length})`,
          running,
          card.tools.map((tool) => {
            const suffix = tool.count > 1 ? ` ×${tool.count}` : '';
            const input = tool.input === '' ? '' : `\n${truncate(tool.input, this.display.toolMaxLen)}`;
            const head = `<text_tag color='blue'>工具调用</text_tag> **${tool.name}${suffix}**${input}`;
            // v1 rendered the outcome as its own tagged line with a status dot; the tool
            // panel is where a reader looks to see whether something failed.
            const dot = tool.open ? '⚪' : tool.ok === false ? '🔴' : '🟢';
            const body = tool.result === undefined || tool.result === ''
              ? ''
              : `\n${truncate(tool.result, this.display.toolMaxLen)}`;
            return {
              tag: 'div',
              text: {
                tag: 'lark_md',
                content: prepareCardMarkdown(`${head}\n<text_tag color='turquoise'>工具结果</text_tag> ${dot}${body}`),
              },
            };
          }),
        ));
      }

      if (card.updates.length > 0) {
        elements.push(panel(
          `更新 (${card.updates.length})`,
          running,
          card.updates.map((entry) => ({
            tag: 'markdown',
            content: prepareCardMarkdown(truncate(entry.text, 800)),
          })),
        ));
      }

      if (card.error !== '') {
        elements.push({
          tag: 'markdown',
          content: `<text_tag color='red'>错误</text_tag>\n${truncate(card.error, 500)}`,
        });
      }

      const footer = meta.footer === '' ? [] : [meta.footer];
      if (options.note) footer.push(options.note);
      if (footer.length > 0) {
        elements.push({ tag: 'hr' });
        elements.push({
          tag: 'div',
          text: { tag: 'plain_text', content: footer.join(' · '), text_size: 'notation', text_color: 'grey' },
        });
      }

      return {
        schema: '2.0',
        config: { wide_screen_mode: true, update_multi: true },
        header: {
          title: { tag: 'plain_text', content: `${this.agent} · ${meta.label}` },
          template: meta.template,
        },
        body: { elements },
      };
    },

    /** Should the caller push an update now? Clears the flag. */
    takeDirty(card) {
      if (!card.dirty) return false;
      card.dirty = false;
      return true;
    },
  };
}

const STATUS_LABEL = Object.freeze({
  [STATUS.Queued]: '排队中',
  [STATUS.Running]: '运行中',
  [STATUS.Completed]: '已完成',
  [STATUS.Canceled]: '已取消',
  [STATUS.Failed]: '失败',
  [STATUS.Waiting]: '等待操作',
});

const TEMPLATE = Object.freeze({
  [STATUS.Queued]: 'grey',
  [STATUS.Running]: 'blue',
  [STATUS.Completed]: 'green',
  [STATUS.Canceled]: 'grey',
  [STATUS.Failed]: 'red',
  [STATUS.Waiting]: 'orange',
});

/**
 * v1's per-state header/footer (`progressStateMeta` in `platform/feishu/feishu.go`).
 *
 * The footer sentence is not decoration: on completion it is what tells the reader that
 * the answer arrives as the *next message*, which is exactly what v1 did and what v2 got
 * wrong before (the answer never arrived at all).
 */
const STATE_META = Object.freeze({
  [STATUS.Queued]: { label: '排队中', template: 'grey', footer: '已收到，正在等待当前回合结束后开始。' },
  [STATUS.Running]: { label: '进行中', template: 'blue', footer: '' },
  [STATUS.Completed]: {
    label: '已完成',
    template: 'green',
    footer: '本过程卡片已停止更新，完整答复见下一条消息。',
  },
  [STATUS.Failed]: { label: '失败', template: 'red', footer: '本过程卡片已停止更新（失败），完整错误说明见下一条消息。' },
  [STATUS.Canceled]: { label: '已中断', template: 'yellow', footer: '本次任务被中断，卡片停止更新。直接发送新消息即可继续。' },
  [STATUS.Waiting]: { label: '等待操作', template: 'orange', footer: '正在等待你的操作（授权 / 提问 / 计划批准），卡片暂停更新。' },
});

/** One collapsible lane, styled the way v1 built its panels. */
function panel(title, expanded, elements) {
  return {
    tag: 'collapsible_panel',
    expanded,
    background_color: 'grey',
    border: { color: 'grey' },
    vertical_spacing: '8px',
    padding: '4px 8px',
    header: { title: { tag: 'plain_text', content: title } },
    elements,
  };
}
