import { prepareCardMarkdown } from './feishu/markdown.js';

/**
 * Split one answer into messages Feishu will accept.
 *
 * Ported from v1's `SplitMessageCodeFenceAware` (`core/engine.go`, `maxPlatformMessageLen
 * = 4000`). The two rules that matter:
 *
 *  - **Split on line boundaries**, so a message never ends mid-sentence when it can
 *    avoid it.
 *  - **Never break a code block**: a chunk that ends inside ``` gets a closing fence, and
 *    the next chunk reopens it with the same language. Without this a long answer shows
 *    as a broken code block, which is how people notice a truncation bug.
 *
 * A single line longer than the limit is hard-split — losing one line's layout beats
 * dropping the message entirely.
 */

export const MAX_MESSAGE_LEN = 4000;

/** Rune length (a Feishu message is limited by characters, not bytes). */
function runeLength(text) {
  return [...text].length;
}

/** Split a single over-long line into <= maxLen rune pieces. */
function hardSplit(line, maxLen) {
  const characters = [...line];
  const parts = [];
  for (let index = 0; index < characters.length; index += maxLen) {
    parts.push(characters.slice(index, index + maxLen).join(''));
  }
  return parts;
}

/**
 * @param {string} text
 * @param {number} [maxLen] defaults to Feishu's 4000
 * @returns {string[]} one or more messages, in order
 */
export function splitMessage(text, maxLen = MAX_MESSAGE_LEN) {
  const value = String(text ?? '');
  if (value === '') return [];
  if (!Number.isFinite(maxLen) || maxLen <= 0) return [value];
  if (runeLength(value) <= maxLen) return [value];

  const closingFence = '\n```';
  const chunks = [];
  let current = [];
  let currentLen = 0;      // runes in `current.join('\n')`
  let openFence = '';      // the opening ``` line while inside a code block

  const flush = () => {
    if (current.length === 0) return;
    const body = current.join('\n');
    chunks.push(openFence === '' ? body : `${body}${closingFence}`);
    current = openFence === '' ? [] : [openFence];
    currentLen = openFence === '' ? 0 : runeLength(openFence);
  };

  for (const line of value.split('\n')) {
    // Inside a code block four runes are reserved for the closing fence; outside it the
    // whole budget is available.
    const budget = openFence === '' ? maxLen : maxLen - 4;
    const pieces = line.startsWith('```') === false && current.length === 0 && runeLength(line) > budget
      ? hardSplit(line, budget)
      : [line];
    for (const piece of pieces) {
      const cost = (current.length === 0 ? 0 : 1) + runeLength(piece);
      const reserve = openFence === '' ? 0 : runeLength(closingFence);
      if (current.length > 0 && currentLen + cost + reserve > maxLen) flush();
      current.push(piece);
      currentLen += (current.length === 1 ? 0 : 1) + runeLength(piece);
      // Track a fence that opens here so the next chunk can reopen it.
      if (piece.startsWith('```')) {
        openFence = openFence === '' ? piece : '';
      }
    }
  }
  flush();
  return chunks.filter((chunk) => chunk !== '');
}

/**
 * Human-readable elapsed time, v1's shape (`formatElapsed` in `core/engine.go`):
 * 「12.3 秒」 under a minute, 「3 分 07 秒」 under an hour, 「2 小时 05 分」 beyond.
 *
 * Used in the answer's status footer, which is the one line v1 always appended to a
 * finished answer, so the user can tell a quick turn from a long one.
 *
 * @param {number} ms
 * @param {'zh'|'en'} [lang]
 */
export function formatElapsed(ms, lang = 'zh') {
  const value = Number(ms);
  const total = Number.isFinite(value) && value > 0 ? value : 0;
  const zh = lang !== 'en';
  if (total < 60_000) {
    const seconds = total / 1000;
    return zh ? `${seconds.toFixed(1)} 秒` : `${seconds.toFixed(1)}s`;
  }
  const totalSeconds = Math.round(total / 1000);
  if (total < 3_600_000) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return zh
      ? `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒`
      : `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return zh
    ? `${hours} 小时 ${String(minutes).padStart(2, '0')} 分`
    : `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

/**
 * The card v1 sent for a finished answer: the markdown body, a rule, and the status
 * footer in small type (`buildCardJSONWithStatusFooter` in `platform/feishu/feishu.go`).
 *
 * v2 used to send the answer as plain text with no footer at all, which is the visible
 * half of 「输出和 v1 完全不一样」. A card is what makes the answer and its metadata read
 * as one message.
 *
 * @param {string} body markdown answer
 * @param {string} [footer] status line(s); empty means "no card, just text"
 * @returns {object|null} the card, or null when there is no footer to show
 */
export function answerCard(body, footer = '') {
  // The card body goes through v1's markdown pipeline: a non-http link, a stray fence or
  // a table past the card limit would otherwise be rejected or rendered as literal text.
  const text = prepareCardMarkdown(String(body ?? ''));
  const meta = prepareCardMarkdown(String(footer ?? '').trim());
  if (meta === '') return null;
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    body: {
      elements: [
        { tag: 'markdown', content: text },
        { tag: 'hr' },
        { tag: 'markdown', content: meta, text_size: 'notation' },
      ],
    },
  };
}

/**
 * Clip to `limit` characters with an ellipsis, rune-aware (a cut never splits an emoji).
 * @param {string} text
 * @param {number} limit
 */
export function truncateText(text, limit) {
  const characters = [...String(text ?? '')];
  if (!Number.isFinite(limit) || limit <= 0 || characters.length <= limit) return String(text ?? '');
  if (limit === 1) return '…';
  return `${characters.slice(0, limit - 1).join('')}…`;
}

/**
 * Local 「YYYY-MM-DD HH:mm:ss」, the timestamp v1's notice card carried.
 * @param {number} ms
 */
export function formatTimestamp(ms) {
  const date = new Date(Number.isFinite(ms) ? ms : Date.now());
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
