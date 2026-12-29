/**
 * The cards v1 replied with for its commands.
 *
 * v1 rendered `/list`, `/model`, `/reasoning`, `/mode`, `/dir`, `/status`, `/current`,
 * `/config`, `/help` and `/lang` as **interactive cards** with buttons, not as text
 * (`engine.go`'s `replyWithCard` call sites, `renderListCard`, `renderModelCard`, …).
 * The visible consequence is that the list is tappable, the model picker is a dropdown,
 * and a session can be taken over without typing its number.
 *
 * Two rules carried over from v1 that are easy to get wrong:
 *
 *  - **Buttons carry a command string** (`act:/switch 2`, `nav:/list 2`). The click runs
 *    the command the user would have typed, so there is exactly one implementation of
 *    every command and one place where its side effects live.
 *  - **Element shapes must be the conservative ones**: a plain `action` row of buttons and
 *    a `column_set` with a markdown cell beside an auto-width button. Anything fancier
 *    silently drops content in some Feishu clients, and a dropped button means a request
 *    the user cannot answer.
 */

import { BUTTON_COMMANDS, commandCallback } from './callback.js';
import { prepareCardMarkdown } from '../feishu/markdown.js';

/** v1 paginated both lists at ten rows. */
export const PAGE_SIZE = 10;

const BACK = '← 返回';
const PREV = '← 上一页';
const NEXT = '下一页 →';

/** A markdown body element, prepared the way v1 prepared every card body. */
function md(content) {
  return { tag: 'markdown', content: prepareCardMarkdown(String(content ?? '')) };
}

/**
 * A labelled row with a button on the right (v1's `CardListItem`).
 * @param {string} text markdown shown on the left
 * @param {string} label button text
 * @param {string} command command the button runs
 * @param {string} [type] `primary` for the current row
 */
function listRow(text, label, command, type = 'default') {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 5,
      vertical_align: 'center',
      elements: [md(text)],
    }, {
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [{
        tag: 'button',
        text: { tag: 'plain_text', content: label },
        type,
        value: { callback: commandCallback(command) },
      }],
    }],
  };
}

/** One button. */
function button(label, command, type = 'default') {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type,
    value: { callback: commandCallback(command) },
  };
}

/** A button that carries a raw protocol callback (not a command string). */
function callbackButton(label, callback, type = 'default') {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type,
    value: { callback },
  };
}

/** A row of buttons laid out side by side (v1's `CardActions`). */
function actions(...buttons) {
  return { tag: 'action', actions: buttons.filter((entry) => entry !== undefined && entry !== null) };
}

/**
 * A dropdown inside an `action` row. Feishu's legacy select callback reports the
 * chosen option in `action.option`, so the value is a plain command callback — the
 * same string a button carries, just not wrapped in an object.
 */
function select(placeholder, options, initial) {
  return {
    tag: 'action',
    actions: [{
      tag: 'select_static',
      placeholder: { tag: 'plain_text', content: placeholder },
      options: options.map((option) => ({
        text: { tag: 'plain_text', content: option.label },
        value: commandCallback(option.command),
      })),
      ...(initial === undefined || initial === null ? {} : { initial_option: initial }),
    }],
  };
}

function note(content) {
  return { tag: 'note', elements: [{ tag: 'plain_text', content: String(content) }] };
}

function backButton() {
  return button(BACK, '/help');
}

/**
 * The envelope is v1's proven card form. Command cards are never patched in place (a
 * click answers with a new reply), so they need neither `schema: '2.0'` nor
 * `update_multi`. Mixing a 2.0 root with `action` rows is rejected by Feishu with
 * 230099 "cards of schema V2 no longer support this capability".
 */
function card(title, template, elements) {
  return {
    // Archive-confirm cards are replaced in place after the click. Feishu requires
    // `update_multi` on both sides of that PATCH for group members to see the change.
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: String(title) }, template },
    elements: elements.filter((element) => element !== undefined && element !== null),
  };
}

/** `/help` — every command, grouped the way v1 grouped them. */
export function helpCard(helpText) {
  return card('帮助', 'blue', [md(helpText), actions(button('← 返回', '/help'))]);
}

/**
 * `/list` — the session table with one `#n` button per row (v1's `renderListCard`).
 *
 * The host gives us `{id, title, dir, updated}`; v1 also showed a message count, which
 * DSH's `session/list` does not return, so that column is simply absent rather than
 * invented.
 *
 * @param {{id: string, title?: string, dir?: string, updated?: number, messageCount?: number,
 *          modifiedAt?: string, blank?: boolean}[]} sessions
 * @param {{page?: number, currentId?: string}} [options]
 */
export function sessionListCard(sessions, options = {}) {
  const list = (Array.isArray(sessions) ? sessions : []).filter((session) => session.blank !== true);
  const page = Math.max(1, Number.isInteger(options.page) ? options.page : 1);
  if (list.length === 0) {
    return card('DSH 会话列表 (0)', 'turquoise', [md('当前没有会话。发一条消息即可新建。'), actions(backButton())]);
  }

  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  const start = (current - 1) * PAGE_SIZE;
  const visible = list.slice(start, start + PAGE_SIZE);

  const title = totalPages > 1
    ? `DSH 会话列表 (${list.length}) · 第 ${current}/${totalPages} 页`
    : `DSH 会话列表 (${list.length})`;

  const elements = [];
  for (let index = 0; index < visible.length; index += 1) {
    const session = visible[index];
    const number = start + index + 1;
    const active = options.currentId !== undefined && options.currentId !== '' && session.id === options.currentId;
    const name = (session.title ?? '').trim() || '(无标题)';
    const folder = folderName(session.dir) === '' ? '' : `${folderName(session.dir)} · `;
    const count = Number.isFinite(session.messageCount) ? ` · **${session.messageCount}** 条消息` : '';
    const when = session.modifiedAt ?? formatWhen(session.updated);
    const stamp = when === '' ? '' : ` · ${when}`;
    elements.push(listRow(
      `${active ? '▶' : '◻'} **${number}.** ${folder}${name}${count}${stamp}`,
      `#${number}`,
      `/switch ${number}`,
      active ? 'primary' : 'default',
    ));
  }

  const nav = [];
  if (current > 1) nav.push(button(PREV, `/list ${current - 1}`));
  nav.push(backButton());
  if (current < totalPages) nav.push(button(NEXT, `/list ${current + 1}`));
  elements.push(actions(...nav));
  if (totalPages > 1) elements.push(note(`第 ${current}/${totalPages} 页 · /list <页码> 翻页`));

  return card(title, 'turquoise', elements);
}

/** `D:\work\cc-work` → `cc-work`, the folder name v1 showed in front of a title. */
function folderName(dir) {
  const value = String(dir ?? '').trim();
  if (value === '') return '';
  const parts = value.split(/[\\/]+/).filter((part) => part !== '');
  return parts.length === 0 ? '' : parts[parts.length - 1];
}

/** `MM-DD HH:mm`, v1's list timestamp. */
function formatWhen(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * `/model` — current model plus a dropdown (v1's `renderModelCard`).
 *
 * @param {{provider: string, model: string, label?: string, efforts?: string[]}[]} catalog
 * @param {{provider: string, model: string}|null} current
 */
export function modelCard(catalog, current) {
  const list = Array.isArray(catalog) ? catalog : [];
  if (list.length === 0) {
    return card('模型', 'indigo', [md('宿主没有返回模型目录。'), actions(backButton())]);
  }
  const currentName = current === null ? '' : `${current.provider}/${current.model}`;
  const elements = [md(currentName === '' ? '当前模型：跟随宿主' : `当前模型：\`${currentName}\``)];

  const options = list.map((entry, index) => {
    const name = `${entry.provider}/${entry.model}`;
    const label = entry.label !== undefined && entry.label !== entry.model ? `${name}（${entry.label}）` : name;
    return { label: `${index + 1}. ${label}`, command: `/model ${index + 1}` };
  });
  let initial = null;
  const currentIndex = list.findIndex((entry) => `${entry.provider}/${entry.model}` === currentName);
  if (currentIndex !== -1) initial = commandCallback(`/model ${currentIndex + 1}`);

  elements.push(select('选择模型', options, initial));
  elements.push(actions(backButton()));
  elements.push(note('用法：/model <序号> 或直接在上面选'));
  return card('模型', 'indigo', elements);
}

/**
 * `/reasoning` — the effort levels of the active model (v1's `renderReasoningCard`).
 * @param {string[]} efforts
 * @param {string} current
 */
export function reasoningCard(efforts, current) {
  const list = Array.isArray(efforts) ? efforts : [];
  if (list.length === 0) {
    return card('推理强度', 'orange', [md('当前模型没有可选的思考档位。'), actions(backButton())]);
  }
  const elements = [md(current === '' ? '当前推理强度：跟随宿主' : `当前推理强度：\`${current}\``)];
  const options = list.map((effort, index) => ({ label: `${index + 1}. ${effort}`, command: `/reasoning ${index + 1}` }));
  const currentIndex = list.indexOf(current);
  elements.push(select(
    '选择推理强度',
    options,
    currentIndex === -1 ? null : commandCallback(`/reasoning ${currentIndex + 1}`),
  ));
  elements.push(actions(backButton()));
  elements.push(note('用法：/reasoning <序号> 或直接在上面选'));
  return card('推理强度', 'orange', elements);
}

/**
 * `/mode` — the permission presets, with one tappable button per level.
 *
 * v1 switched these over its daemon protocol; v2 reaches the same three presets through
 * the host's `permissionPresets` service (its `set()` is the same write path the desktop
 * `/permission` command uses), so the buttons run the real command and the command
 * verifies by reading the session projection back. `error` is the honest fallback for a
 * host without the service.
 */
export function modeCard(levels, current, options = {}) {
  const list = (Array.isArray(levels) ? levels : []);
  const elements = [];
  if (typeof options.error === 'string' && options.error !== '') {
    elements.push(md(`> ${options.error}`));
    elements.push(md(`可用档位（以宿主为准）：${list.join(' / ') || 'read-only / workspace-write / danger-full-access'}`));
  } else {
    elements.push(md(`当前档位：${current === '' ? '跟随宿主默认' : `\`${current}\``}`));
    for (const level of list) {
      elements.push(listRow(
        level === current ? `**${level}**（当前）` : level,
        level === current ? '✓' : '切换',
        `/mode ${level}`,
        level === current ? 'primary' : 'default',
      ));
    }
    elements.push(md('> danger-full-access 同时把审批策略设为 never：之后的工具调用不再弹审批，请确有需要再切。'));
  }
  elements.push(actions(backButton()));
  return card('权限模式', 'violet', elements);
}

/**
 * `/dir` — the bound workspace and the session running beside it.
 * @param {{workspacePath: string, sessionId: string, workspaceCount?: number}} input
 */
export function dirCard({ workspacePath, sessionId }) {
  const elements = [
    md(`**工作区目录**：${workspacePath === '' ? '(未绑定，用 /bind)' : `\`${workspacePath}\``}`),
    md(`**会话**：${sessionId === '' ? '(还没有)' : `\`${sessionId}\``}`),
    actions(button('切换工作区', '/bind'), backButton()),
  ];
  return card('目录', 'turquoise', elements);
}

/** `/status` — the same fields v1 put in its status card. */
export function statusCard(fields) {
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
    .map(([label, value]) => `**${label}**：${value}`);
  return card('cc-connect 状态', 'blue', [md(lines.join('\n')), actions(backButton())]);
}

/**
 * `/current` — the session this conversation is attached to.
 * @param {{title: string, dir: string, id: string, empty?: boolean}} input
 */
export function currentCard({ title, dir, id, empty = false }) {
  if (empty === true || id === '') {
    return card('当前会话', 'turquoise', [
      md('这个聊天还没有会话。发一条消息，或用 `/switch` 接管已有会话。'),
      actions(button('查看会话列表', '/list'), backButton()),
    ]);
  }
  const lines = [
    `**会话**：${title === '' ? '(无标题)' : title}`,
    `**目录**：${dir === '' ? '(未知)' : `\`${dir}\``}`,
    `**ID**：\`${id}\``,
  ];
  return card('当前会话', 'turquoise', [md(lines.join('\n')), actions(button('查看会话列表', '/list'), backButton())]);
}

/** `/config` — the switch overview, as markdown so the bold actually renders. */
export function configCard(lines) {
  return card('cc-connect 配置', 'grey', [md(lines.join('\n')), actions(backButton())]);
}

/** `/lang` — two buttons instead of asking the user to type a code. */
export function langCard(current) {
  return card('语言', 'indigo', [
    md(`当前语言：\`${current}\``),
    actions(button('中文', '/lang zh', current === 'zh' ? 'primary' : 'default'),
      button('English', '/lang en', current === 'en' ? 'primary' : 'default')),
    actions(backButton()),
  ]);
}

/**
 * `/bind` with no argument — the numbered workspace picker, as buttons.
 * @param {{id: string, path: string}[]} workspaces
 * @param {{page?: number, boundPath?: string}} [options] `boundPath` is the workspace this
 *   chat already points at, shown above the list so the picker doubles as 「/workspace show」
 */
export function workspacePickerCard(workspaces, options = {}) {
  const list = Array.isArray(workspaces) ? workspaces : [];
  const page = Math.max(1, Number.isInteger(options.page) ? options.page : 1);
  const bound = typeof options.boundPath === 'string' ? options.boundPath : '';
  const context = bound === ''
    ? md('这个聊天**还没有绑定工作区**。选一个，或直接给绝对路径。')
    : md(`当前工作区：\`${bound}\``);
  if (list.length === 0) {
    return card('选择工作区 (0)', 'turquoise', [
      context,
      md('宿主没有返回任何工作区。可以在桌面里先打开一个文件夹，或直接 `/workspace bind <绝对路径>`。'),
      actions(backButton()),
    ]);
  }
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  const start = (current - 1) * PAGE_SIZE;
  const visible = list.slice(start, start + PAGE_SIZE);
  const elements = [context];
  for (let index = 0; index < visible.length; index += 1) {
    const workspace = visible[index];
    const number = start + index + 1;
    elements.push(listRow(`**${number}.** ${workspace.path}`, `#${number}`, `/bind ${number}`));
  }
  const nav = [];
  if (current > 1) nav.push(button(PREV, `/bind ${current - 1}`));
  nav.push(backButton());
  if (current < totalPages) nav.push(button(NEXT, `/bind ${current + 1}`));
  elements.push(actions(...nav));
  elements.push(note('也可以直接 /bind <序号> 或 /workspace bind <绝对路径>'));
  return card(`选择工作区 (${list.length})`, 'turquoise', elements);
}

/** Every builder a button is allowed to reach, for the callback guard. */
export const COMMAND_CARD_NAMES = Object.freeze([...BUTTON_COMMANDS]);

/**
 * `/version` — v1 had a version card; a plain sentence is the one reply that still looked
 * different from everything around it.
 * @param {string[]} lines
 */
export function versionCard(lines) {
  return card('版本', 'blue', [md((Array.isArray(lines) ? lines : []).join('\n')), actions(backButton())]);
}

/**
 * `/history` — v1's 「历史记录」 card.
 *
 * v1 put the last ten exchanges in a card; the same content is available here from the
 * host's `session/page`, so the command exists instead of being an unexplained gap.
 *
 * @param {{role: 'user'|'assistant', text: string}[]} rows
 * @param {{limit?: number}} [options]
 */
export function historyCard(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const limit = Number.isInteger(options.limit) ? options.limit : 10;
  if (list.length === 0) {
    return card('历史记录', 'turquoise', [
      md('这个会话还没有消息。'),
      actions(button('查看会话列表', '/list'), backButton()),
    ]);
  }
  const elements = [md(list.map((row) => (
    row.role === 'user' ? `**你**：${row.text}` : `**DSH**：${row.text}`
  )).join('\n\n'))];
  elements.push(actions(button('查看会话列表', '/list'), backButton()));
  elements.push(note(`最近 ${list.length} 条（/history <条数> 可调，最多 ${limit}）`));
  return card('历史记录', 'turquoise', elements);
}

/**
 * `/delete` — pick a session to archive.
 *
 * v1 called this 「delete mode」 and it really deleted. DSH has no session delete; the
 * native, reversible equivalent is archiving, and the copy says so plainly so nobody
 * thinks their conversation is gone.
 *
 * @param {{id: string, title?: string, dir?: string, updated?: number}[]} sessions
 * @param {{currentId?: string}} [options]
 */
export function archivePickerCard(sessions, options = {}) {
  const list = (Array.isArray(sessions) ? sessions : [])
    .filter((session) => session.id !== undefined && session.id !== '')
    .filter((session) => options.currentId === undefined || session.id !== options.currentId)
    .slice(0, PAGE_SIZE);
  if (list.length === 0) {
    return card('归档会话', 'carmine', [
      md('没有可以归档的会话（当前会话不能归档）。'),
      actions(button('查看会话列表', '/list'), backButton()),
    ]);
  }
  const elements = [md('选一个会话归档。**归档只是从列表里移出，在 DSH 桌面里可以恢复**，不是删除。')];
  for (let index = 0; index < list.length; index += 1) {
    const session = list[index];
    const number = index + 1;
    const name = (session.title ?? '').trim() || '(无标题)';
    const folder = folderName(session.dir) === '' ? '' : `${folderName(session.dir)} · `;
    elements.push(listRow(`**${number}.** ${folder}${name}`, `#${number}`, `/delete ${number}`));
  }
  elements.push(actions(backButton()));
  return card(`归档会话（${list.length}）`, 'carmine', elements);
}

/**
 * The confirmation step. v1's delete flow had one and it is not optional here: archiving
 * the wrong session interrupts whatever was relying on it.
 * @param {{title?: string, dir?: string}} session
 * @param {string} action the callback for 「确认归档」
 */
export function archiveConfirmCard(session, action) {
  const name = (session.title ?? '').trim() || '(无标题)';
  const where = (session.dir ?? '').trim();
  const lines = [`**会话**：${name}`];
  if (where !== '') lines.push(`**目录**：\`${where}\``);
  lines.push('', '归档后它会从 DSH 的会话列表里移出（可在桌面恢复）。');
  return card('确认归档', 'carmine', [
    md(lines.join('\n')),
    actions(callbackButton('确认归档', action, 'danger'), button('取消', '/list')),
  ]);
}
