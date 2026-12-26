/**
 * Question-card callback identity.
 *
 * Ported from v1 core/interaction.go, where the callback used to carry only the
 * displayed question index. `parseQuestionAnswer` took the trailing option and
 * never checked the index, so a button on question 1 submitted an answer for
 * question 2 — and a card from a previous batch could answer the current one.
 *
 * v2 binds the request identity into the callback:
 *
 *   askq:v2:<base64url(requestId)>:<questionIndex>:<optionIndex>
 *
 * A callback that cannot prove it belongs to the request being answered is
 * refused, even though it is well formed. Refusal means "consume it and do
 * nothing", never "fall through to the free-text path" — otherwise a stale click
 * becomes a chat message.
 */

import { EventType } from '../events.js';

const PREFIX = 'askq:';

/**
 * Build the callback id for one option button.
 * @param {string} requestId identity of the pending request; '' for a legacy card
 * @param {number} question zero-based question index
 * @param {number} option zero-based option index
 */
export function questionCallback(requestId, question, option) {
  if (!requestId) return `${PREFIX}${question}:${option}`;
  const encoded = Buffer.from(String(requestId), 'utf8').toString('base64url');
  return `${PREFIX}v2:${encoded}:${question}:${option}`;
}

/**
 * Decide whether a callback may be applied to the current question.
 *
 * Legacy (identity-less) callbacks are accepted only in the shapes that are
 * unambiguous: a single-question request at index 0, and the explicit
 * `askq:<questionIndex>:<option>` form for the current question. When the
 * pending request HAS an identity, an identity-less callback is refused.
 *
 * @param {string} input the callback id
 * @param {string} requestId identity of the pending request
 * @param {number} question zero-based index of the question on screen
 * @param {number} count total number of questions in the request
 * @returns {boolean}
 */
export function validQuestionCallback(input, requestId, question, count) {
  if (typeof input !== 'string' || !input.startsWith(PREFIX)) {
    // Not a question callback at all: other handlers own it.
    return true;
  }
  const parts = input.split(':');

  if (parts.length === 5 && parts[1] === 'v2') {
    let decoded = null;
    try {
      decoded = Buffer.from(parts[2], 'base64url').toString('utf8');
    } catch {
      return false;
    }
    const idx = Number.parseInt(parts[3], 10);
    const opt = Number.parseInt(parts[4], 10);
    const numeric = Number.isFinite(idx) && Number.isFinite(opt)
      && String(idx) === parts[3] && String(opt) === parts[4];
    return numeric && Boolean(requestId) && decoded === requestId && idx === question;
  }

  // A legacy callback carries no request identity, so the question index it
  // displays is the only binding available.
  if (requestId) return false;

  if (parts.length === 2) {
    const idx = Number.parseInt(parts[1], 10);
    return Number.isFinite(idx) && String(idx) === parts[1] && count === 1 && question === 0;
  }
  if (parts.length !== 3) return false;
  const idx = Number.parseInt(parts[1], 10);
  return Number.isFinite(idx) && String(idx) === parts[1] && idx === question;
}

/**
 * Parse a user's answer for one question.
 *
 * Option boundaries are preserved with `split`, not a greedy suffix match, so a
 * v2 callback whose request id happens to contain a colon still resolves. Labels
 * that contain commas are never split.
 *
 * @param {{id: string, options: {label: string}[], multiSelect?: boolean}} question
 * @param {string} input callback id, numeric answer, or free text
 * @returns {{answer: {id: string, selected: string[], custom?: string}, display: string}}
 */
export function parseQuestionAnswer(question, input) {
  const trimmed = String(input ?? '').trim();
  const options = Array.isArray(question.options) ? question.options : [];
  const answer = { id: question.id, selected: [] };

  const selectOptions = (indices) => {
    const seen = new Set();
    for (const index of indices) {
      if (seen.has(index)) continue;
      const option = options[index - 1];
      if (option === undefined) continue;
      seen.add(index);
      answer.selected.push(option.label);
    }
    return { answer, display: answer.selected.join(', ') };
  };

  if (trimmed.startsWith(PREFIX)) {
    // Option index is always the LAST segment, whichever callback dialect sent it.
    const parts = trimmed.split(':');
    const tail = parts[parts.length - 1];
    const index = Number.parseInt(tail, 10);
    if (Number.isFinite(index) && String(index) === tail && index >= 1 && index <= options.length) {
      return selectOptions([index]);
    }
  }

  const chunks = question.multiSelect
    ? trimmed.split(/[,，\s]+/).filter(Boolean)
    : [trimmed];
  const indices = [];
  for (const chunk of chunks) {
    const index = Number.parseInt(chunk, 10);
    if (!Number.isFinite(index) || String(index) !== chunk || index < 1 || index > options.length) {
      indices.length = 0;
      break;
    }
    indices.push(index);
  }
  if (indices.length > 0) return selectOptions(indices);

  const exact = options.findIndex((option) => option.label === trimmed);
  if (exact !== -1) return selectOptions([exact + 1]);

  answer.custom = trimmed;
  return { answer, display: trimmed };
}

const APPROVAL_PREFIX = 'ccap:';
const BATCH_PREFIX = 'ccbq:';

/**
 * The things a user can do with an approval card — v1's full button set, including the
 * gear buttons (`allow_edits` / `allow_yolo`, claude_notify.py:4212-4213). In DSH the
 * gear lands on the session's permission preset instead of a CLI mode file.
 */
const APPROVAL_VERBS = {
  allow: 'a',
  allow_edits: 'ae',
  allow_yolo: 'ay',
  deny: 'd',
  desktop: 'x',
  'desktop-session': 'xs',
};

/**
 * Build the callback id for one approval decision.
 *
 * Approvals need the same identity binding questions got: an old card must never
 * approve a request that has since been decided or replaced.
 *
 * `desktop` / `desktop-session` are v1 patch 33a's buttons, renamed 免打扰 for DSH:
 * the desktop has its own approval UI and both surfaces are live at once, so these
 * mean "stop pushing to Feishu (this once / 24 h)" rather than "hand it back".
 *
 * @param {string} requestId identity of the approval request
 * @param {'allow'|'allow_edits'|'allow_yolo'|'deny'|'desktop'|'desktop-session'} decision
 */
export function approvalCallback(requestId, decision) {
  const encoded = Buffer.from(String(requestId), 'utf8').toString('base64url');
  const verb = APPROVAL_VERBS[decision] ?? APPROVAL_VERBS.deny;
  return `${APPROVAL_PREFIX}${verb}:${encoded}`;
}

/**
 * Decode an approval callback.
 * @param {string} input the callback id
 * @returns {{decision: 'allow'|'allow_edits'|'allow_yolo'|'deny'|'desktop'|'desktop-session',
 *            requestId: string}|null}
 *          null when it is not one
 */
export function parseApprovalCallback(input) {
  if (typeof input !== 'string' || !input.startsWith(APPROVAL_PREFIX)) return null;
  const parts = input.split(':');
  if (parts.length !== 3) return null;
  const decision = Object.keys(APPROVAL_VERBS).find((key) => APPROVAL_VERBS[key] === parts[1]) ?? null;
  if (decision === null) return null;
  let decoded = null;
  try {
    decoded = Buffer.from(parts[2], 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!decoded) return null;
  return { decision, requestId: decoded };
}

/**
 * Build the callback ids for the batch summary controls.
 *
 * The two 「回桌面」 controls are v1's patch 33(a): a batch the user would rather answer
 * on the desktop must be able to say so instead of being abandoned in Feishu.
 *
 * @param {string} requestId
 * @param {number} questionCount
 */
export function batchControls(requestId, questionCount) {
  const encoded = Buffer.from(String(requestId), 'utf8').toString('base64url');
  const controls = [
    { callback: `${BATCH_PREFIX}s:${encoded}`, label: '✅ 提交', type: 'primary' },
    { callback: `${BATCH_PREFIX}x:${encoded}`, label: '🖥️ 回桌面·本次' },
    { callback: `${BATCH_PREFIX}xs:${encoded}`, label: '🖥️ 回桌面·本会话' },
  ];
  for (let index = 0; index < questionCount; index += 1) {
    controls.push({ callback: `${BATCH_PREFIX}r:${encoded}:${index}`, label: `✏️ 重答第 ${index + 1} 题` });
  }
  return controls;
}

/**
 * Decode a batch control callback.
 * @param {string} input
 * @returns {{action: 'submit'|'desktop'|'desktop-session', requestId: string}
 *          | {action: 're-answer', requestId: string, questionIndex: number} | null}
 */
export function parseBatchCallback(input) {
  if (typeof input !== 'string' || !input.startsWith(BATCH_PREFIX)) return null;
  // 'ccbq' ':' <s|x|xs|r> ':' <base64url id> [':' <index>]
  const parts = input.split(':');
  if (parts.length < 3) return null;
  let decoded = null;
  try {
    decoded = Buffer.from(parts[2], 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!decoded) return null;
  if (parts[1] === 's' && parts.length === 3) {
    return { action: 'submit', requestId: decoded };
  }
  if (parts[1] === 'x' && parts.length === 3) {
    return { action: 'desktop', requestId: decoded };
  }
  if (parts[1] === 'xs' && parts.length === 3) {
    return { action: 'desktop-session', requestId: decoded };
  }
  if (parts[1] === 'r' && parts.length === 4) {
    const parsed = Number.parseInt(parts[3], 10);
    if (!Number.isFinite(parsed) || String(parsed) !== parts[3]) return null;
    return { action: 're-answer', requestId: decoded, questionIndex: parsed };
  }
  return null;
}

/**
 * The card data a button click carries back.
 *
 * `value` is what the platform echoes to the handler; keeping it in one place
 * means the card builder and the validator cannot drift apart.
 */
export function questionButtonValue(requestId, questionIndex, optionIndex) {
  return {
    action: 'cc-connect.question',
    type: EventType.PermissionRequest,
    callback: questionCallback(requestId, questionIndex, optionIndex),
  };
}

// --- command buttons (v1's `act:` / `nav:`) --------------------------------

/**
 * Command cards carry a **command string** in the button, exactly like v1's
 * `act:/switch 2` / `nav:/list 2` values: the click runs the command the user would
 * otherwise have typed, so there is one implementation of every command.
 */
const COMMAND_PREFIXES = ['act:', 'nav:'];

/**
 * Commands a button may trigger.
 *
 * Deliberately narrower than the full command list: a card is a convenience, and a
 * clickable `/unbind` or `/cancel` in a stale card is a foot-gun. Anything outside this
 * set is refused with a hint to type it.
 */
export const BUTTON_COMMANDS = Object.freeze([
  'help', 'list', 'switch', 'current', 'dir', 'status', 'config', 'lang',
  'model', 'reasoning', 'mode', 'bind', 'workspace', 'delete', 'archive', 'history', 'hours',
]);

/**
 * The archive confirmation.
 *
 * `/delete` is the only command whose click must **not** simply be re-run: re-running the
 * command would show the picker again, and archiving straight from the picker would skip
 * the confirmation v1 had. A distinct prefix keeps 「确认归档」 a separate, deliberate act.
 *
 * `ccdel:<n>` archives candidate n; `ccdel:x<n>` cancels the session first (the host
 * refuses to archive a running one).
 */
const ARCHIVE_PREFIX = 'ccdel:';

/**
 * @param {number} index 1-based position in the picker
 * @param {{stopActivity?: boolean}} [options]
 */
export function archiveCallback(index, options = {}) {
  return `${ARCHIVE_PREFIX}${options.stopActivity === true ? 'x' : ''}${index}`;
}

/**
 * @param {string} input
 * @returns {{index: number, stopActivity: boolean}|null}
 */
export function parseArchiveCallback(input) {
  if (typeof input !== 'string' || !input.startsWith(ARCHIVE_PREFIX)) return null;
  const tail = input.slice(ARCHIVE_PREFIX.length);
  const stopActivity = tail.startsWith('x');
  const digits = stopActivity ? tail.slice(1) : tail;
  const index = Number.parseInt(digits, 10);
  if (!Number.isInteger(index) || String(index) !== digits || index < 1) return null;
  return { index, stopActivity };
}

/**
 * @param {string} command e.g. `/switch 2`
 * @param {'act'|'nav'} [kind] `act` runs a command, `nav` is a card-to-card move
 * @returns {string} the callback value stored in the button
 */
export function commandCallback(command, kind = 'act') {
  const text = String(command ?? '').trim();
  return `${kind}:${text.startsWith('/') ? text : `/${text}`}`;
}

/**
 * @param {string} input
 * @returns {{kind: 'act'|'nav', text: string, name: string}|null} null when it is not a
 *   command callback, or when the command is not allowed from a button
 */
export function parseCommandCallback(input) {
  if (typeof input !== 'string') return null;
  const prefix = COMMAND_PREFIXES.find((candidate) => input.startsWith(candidate));
  if (prefix === undefined) return null;
  const text = input.slice(prefix.length).trim();
  if (!text.startsWith('/')) return null;
  const name = (text.slice(1).split(/\s+/)[0] ?? '').toLowerCase();
  if (name === '' || !BUTTON_COMMANDS.includes(name)) return null;
  return { kind: prefix.slice(0, -1), text, name };
}
