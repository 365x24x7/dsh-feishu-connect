/**
 * Cards that ask the user something and carry answer buttons.
 *
 * The wire form is **v1's** (`hooks/claude_notify.py: build_card`), byte-shape for
 * byte-shape, because the 2026-11-16 report was not 「按钮不好看」 but 「卡片发送失败、
 * 只剩纯文本」: the schema-2.0 rewrite (schema field, top-level buttons, `behaviors`)
 * was rejected by the Feishu API, so every interaction degraded to the plain-text
 * fallback. v1's form was delivered and clicked for months:
 *
 *   { config: { wide_screen_mode: true }, header: {…}, elements: [ … ] }
 *   button: { tag:'button', text:{…}, type, value: { callback } }
 *   buttons sit inside a { tag:'action', actions:[…] } ROW, up to four per row.
 *
 * No `schema` field, no `behaviors`, buttons never loose at the top level. A card
 * updated through PATCH (`updateCard`) uses the same structure — v1's `resolve_card`
 * did exactly that with a button-less variant of the same card.
 */

import { prepareCardMarkdown } from '../feishu/markdown.js';

/** Truncate inside the budget, rune-aware, so a cut never splits an emoji. */
function clip(text, limit) {
  const value = String(text ?? '');
  const runes = [...value];
  if (runes.length <= limit) return value;
  return `${runes.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

/** v1's card envelope: no `schema` field, elements at the top level. */
function envelope(title, elements, template) {
  return {
    // Feishu only makes a PATCH visible to everyone when both the original and the
    // replacement card explicitly declare this. Without it the API still reports
    // success, while the group keeps showing the old buttons/body forever.
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: clip(title, 80) },
      template,
    },
    elements,
  };
}

/** v1's button: the callback lives in `value`; no `behaviors`. */
function button(label, callback, type) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: clip(label, 40) },
    type,
    value: { callback },
  };
}

/** One `action` ROW of up to four buttons (v1's `button_rows`). */
function actionsRow(buttons) {
  return { tag: 'action', actions: buttons };
}

/** Append button rows, four per row, the grouping v1 used. */
function pushButtonRows(elements, buttons) {
  const row = [];
  for (const entry of buttons) {
    row.push(button(entry.label, entry.callback, entry.type ?? 'default'));
    if (row.length === 4) {
      elements.push(actionsRow(row.splice(0, 4)));
    }
  }
  if (row.length > 0) elements.push(actionsRow(row.splice(0, row.length)));
}

function text(content) {
  return { tag: 'div', text: { tag: 'plain_text', content: clip(content, 1200) } };
}

function markdown(content) {
  // Every card body goes through v1's pipeline: non-http links, stray fences, over-limit
  // tables and huge headings are all things Feishu either rejects or renders badly.
  return { tag: 'markdown', content: prepareCardMarkdown(clip(content, 4000)) };
}

function note(content) {
  return { tag: 'note', elements: [{ tag: 'plain_text', content: clip(content, 300) }] };
}

/** A fenced `text` block, the way v1 framed a tool's input summary. */
function codeBlock(content) {
  return markdown(['```text', clip(String(content ?? ''), 1600), '```'].join('\n'));
}

/**
 * A tool/permission request.
 *
 * v1's card (`claude_notify.py:4207`): title carries the request tag, the body opens
 * with 项目/工具/路径 metadata, the tool input sits in a fenced block, and the note
 * states the current permission preset so 「为什么还要问我」 is answerable.
 *
 * @param {object} input
 * @param {string} input.toolName
 * @param {string} [input.tag] short request id shown in the title (#a1b2)
 * @param {string} [input.project] workspace folder name
 * @param {string} [input.cwd] workspace path
 * @param {string} [input.preset] current permission preset
 * @param {string} [input.reason] the tool input summary
 * @param {{callback: string, label: string, type?: string}[]} input.buttons
 * @param {string} [input.hint]
 * @param {string} [input.waitHint] v1's static wait wording (`wait_text_suffix`)
 */
export function approvalCard({ toolName, tag, project, cwd, preset, reason, buttons, hint, waitHint }) {
  const name = String(toolName || '工具调用');
  const meta = [`**项目**：${clip(project || '(未知)', 40)} ｜ **工具**：${name}`];
  if (cwd !== undefined && String(cwd).trim() !== '') meta.push(`**路径**：\`${clip(cwd, 120)}\``);
  const elements = [markdown(meta.join('\n'))];
  if (reason !== undefined && String(reason).trim() !== '') {
    elements.push(codeBlock(String(reason)));
  }
  pushButtonRows(elements, buttons);
  const presetNote = preset !== undefined && String(preset).trim() !== '' ? `当前档位：${preset}；` : '';
  const hintText = String(hint ?? '也可直接回文字（允许 / 拒绝 / 免打扰）。');
  const wait = typeof waitHint === 'string' && waitHint !== ''
    ? `${hintText.endsWith('。') ? '' : '；'}${waitHint}`
    : '';
  const bodyHint = wait !== '' && hintText.endsWith('。') ? `${hintText.slice(0, -1)}；${waitHint}` : `${hintText}${wait}`;
  elements.push(note(clip(`${presetNote}${bodyHint}`, 300)));
  const number = tag !== undefined && String(tag).trim() !== '' ? ` #${String(tag)}` : '';
  return envelope(`🔐 [DSH] 工具待授权${number} · ${name}`, elements, 'orange');
}

/**
 * One question of a batch.
 *
 * v1's shape (`claude_notify.py:4424`): the full option text lives in a numbered markdown
 * list and the buttons carry **only the number** — widened button labels get ellipsized
 * by the client, so a long option was unreadable exactly where it is chosen. Title and
 * option-less handling match v1 too.
 *
 * @param {object} input
 * @param {{question: string, detail?: string, header?: string, multiSelect?: boolean}} input.question
 * @param {number} input.index zero-based
 * @param {number} input.total
 * @param {string} [input.tag] short request id for the title
 * @param {string} [input.project] workspace folder name
 * @param {{callback: string, label: string, description?: string}[]} input.options
 */
export function questionCard({ question, index, total, tag, project, options }) {
  const heading = question.header ? String(question.header) : 'Agent 提问';
  const number = tag !== undefined && String(tag).trim() !== '' ? ` #${String(tag)}` : '';
  const title = total > 1
    ? `❓ [DSH] ${heading} ${number}（${index + 1}/${total}）`
    : `❓ [DSH] ${heading} ${number}`;

  const meta = project !== undefined && String(project).trim() !== ''
    ? `**项目**：${clip(project, 40)} ｜ 第 ${index + 1}/${total} 题\n`
    : '';
  const body = [`${meta}**${clip(question.question, 500)}**`];
  if (question.detail !== undefined && String(question.detail).trim() !== '') {
    body.push(String(question.detail));
  }
  const list = Array.isArray(options) ? options : [];

  // An option-less question is valid in DSH (`ask_user_question` allows free text only).
  // Rendering it as an empty list looked exactly like 「没有选项」 — the 2026-11-13 report.
  // Say plainly that the answer is the user's own words, and that a reply IS the answer.
  if (list.length === 0) {
    body.push('⚠️ 本题没有选项：**直接回复文字**，你的回复就是这道题的答案。');
    return envelope(title, [markdown(body.join('\n\n')), note('回复任意文字即视为作答；多题批次会逐题询问。')], 'violet');
  }

  const lines = list.map((option, position) => {
    const suffix = option.description ? ` — ${clip(option.description, 200)}` : '';
    return `${position + 1}. **${clip(option.label, 60)}**${suffix}`;
  });
  body.push(lines.join('\n'));

  const elements = [markdown(body.join('\n\n'))];
  if (question.multiSelect === true) {
    // Buttons would resolve on the first click and prevent a multi-selection, so v1
    // dropped them entirely for multi-select questions.
    elements.push(note('多选：请回复编号，例如 1,3；也可以直接输入你的回答。'));
  } else {
    pushButtonRows(elements, list.map((option, position) => ({
      label: String(position + 1),
      callback: option.callback,
    })));
    elements.push(note('可点按钮或回文字（编号/选项名/任意文本）。'));
  }
  return envelope(title, elements, 'violet');
}

/**
 * The batch summary: v1 showed every answer and required an explicit submit.
 *
 * @param {{question: string, answer: string, index: number}[]} rows
 * @param {{callback: string, label: string, type?: string}[]} controls
 */
export function summaryCard({ rows, controls }) {
  const elements = [];
  elements.push(markdown(rows
    .map((row) => `**${row.index + 1}. ${clip(row.question, 120)}**\n→ ${clip(row.answer || '（未答）', 200)}`)
    .join('\n\n')));
  pushButtonRows(elements, controls.map((control) => ({
    label: control.label,
    callback: control.callback,
    type: control.type ?? 'default',
  })));
  elements.push(note('提交后才会送进 DSH；提交失败可以再点一次。'));
  return envelope('📋 请确认答案', elements, 'turquoise');
}

/** A plain acknowledgement card body used to retire a clicked card (v1's resolve_card). */
export function settledCard(title, lines) {
  const elements = lines.map((line) => text(line));
  return envelope(title, elements, 'grey');
}

/**
 * `exit_plan_mode`'s review, as v1's 桌面计划待批准 card.
 *
 * Read from `@deepseek-ai/dsh-plan-mode`: the review is an ordinary
 * `userQuestions.ask()` whose question carries
 * `intent: { kind: 'plan-review', approve: 'Approve', callId }` and whose `detail` IS
 * the whole plan. It arrives on the same `user-questions/request` waterfall this plugin
 * answers, so the card mirrors v1's plan card (`claude_notify.py:4045`): metadata, the
 * plan with headings turned bold (the markdown pipeline demotes `#` sizes), and v1's
 * button groups — approve, keep planning, and the two 回桌面 buttons.
 *
 * The option labels must stay **byte-identical** to the intent, because the answer
 * batch names them and the host validates the declared intent against the batch.
 *
 * @param {object} input
 * @param {string} input.plan the plan markdown (question.detail)
 * @param {boolean} [input.planFile] the plan already went out as a .md attachment: the
 *   body then points at the file instead of repeating the text (2026-12-09: 「已经发送了
 *   md 文件，就不需要再内部发送计划文字了」)
 * @param {string} [input.fileTag] the request tag, so the note can name the file
 * @param {string} input.approveLabel the intent's approve label
 * @param {string} input.keepLabel the other option's label
 * @param {string} [input.tag] short request id for the title
 * @param {string} [input.project] workspace folder name
 * @param {string} [input.cwd] workspace path
 * @param {string} [input.preset] current permission preset
 * @param {{callback: string, label: string, type?: string}[]} input.buttons
 */
export function planReviewCard({ plan, planFile, fileTag, approveLabel, keepLabel, tag, project, cwd, preset, buttons }) {
  const meta = [`**项目**：${clip(project || '(未知)', 40)}`];
  if (cwd !== undefined && String(cwd).trim() !== '') meta.push(`**路径**：\`${clip(cwd, 120)}\``);
  const elements = [markdown(meta.join('\n'))];
  if (planFile === true) {
    // The attachment carries the plan; repeating thousands of characters under it
    // buried the buttons (the 2026-12-09 report).
    const fileName = fileTag !== undefined && String(fileTag).trim() !== ''
      ? `**计划_${clip(String(fileTag), 20)}.md**`
      : '**计划 .md 附件**';
    elements.push(markdown(`📎 计划全文见本话题里的附件 ${fileName}（已先于本卡发出）。下方按钮直接批准，或回文字作为反馈。`));
  } else {
    elements.push(markdown(clip(String(plan ?? ''), 6000)));
  }
  pushButtonRows(elements, buttons.map((entry) => ({
    label: entry.label,
    callback: entry.callback,
    type: entry.type ?? 'default',
  })));
  const presetNote = preset !== undefined && String(preset).trim() !== '' ? `当前档位：${preset}；` : '';
  elements.push(note(clip(`${presetNote}回「批准」= 通过；回其它文字 = 作为反馈交回模型。`, 300)));
  const number = tag !== undefined && String(tag).trim() !== '' ? ` #${String(tag)}` : '';
  return envelope(`📋 [DSH] 计划待批准${number}`, elements, 'orange');
}
