/**
 * Prepare text for a Feishu **card** markdown element.
 *
 * Ported from v1 (`platform/feishu/feishu.go`, `sanitizeCardMarkdownSegmentsForCard`),
 * because every one of these steps exists to stop a specific rendering failure:
 *
 *  1. `sanitizeMarkdownUrls` — Feishu rejects a card whose markdown links to a
 *     non-http(s) scheme (API error 230001), so those links are flattened to text.
 *  2. `preprocessFences` — a ``` that starts mid-line is not treated as a fence, and the
 *     whole code block renders as literal text; a newline in front fixes it.
 *  3. `stripInvalidImages` — `![alt](path)` is Feishu's *card image* syntax, not markdown;
 *     anything that is not an `img_…` token makes the card fail. Drop it.
 *  4. `optimizeMarkdown` — card headings render enormous, so `#` becomes `####` and `##`
 *     through `######` become `#####`; runs of blank lines collapse to one.
 *  5. `limitTables` — a card holds at most three tables (more is API error 11310); the
 *     overflow is wrapped in a code block so the data still arrives, just as text.
 *
 * Code blocks are protected while 4 and 5 run, so a `#` or `|` inside a script never gets
 * rewritten. That protection is the reason the pipeline is not a single regex pass.
 */

/** Cards accept three tables before Feishu's own limit (v1's `feishuCardTableLimit`). */
export const CARD_TABLE_LIMIT = 3;

/** Messages with more tables than this cannot be a card at all (v1's `maxCardTables`). */
export const MAX_CARD_TABLES = 5;

const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;
const IMAGE_RE = /!\[([^\]]*)\]\(([^)]*)\)/g;
const FENCE = '```';

/**
 * `[text](file:///…)` and friends → plain text. `![alt](img_x)` is left for
 * `stripInvalidImages` because Feishu's image syntax looks the same to this regex.
 */
export function sanitizeMarkdownUrls(markdown) {
  const value = String(markdown ?? '');
  if (!value.includes('](')) return value;
  return value.replace(LINK_RE, (match, text, href, offset, whole) => {
    // `![alt](…)` starts one character earlier; leave it alone here.
    if (offset > 0 && whole[offset - 1] === '!') return match;
    if (href.startsWith('http://') || href.startsWith('https://')) return match;
    return `${text} (${href})`;
  });
}

/** A fence that does not start its own line renders as literal backticks. */
export function preprocessFences(markdown) {
  const value = String(markdown ?? '');
  if (!value.includes(FENCE)) return value;
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const isFence = value[index] === '`'
      && value.startsWith(FENCE, index)
      && index > 0
      && value[index - 1] !== '\n';
    if (isFence) out += '\n';
    out += value[index];
  }
  return out;
}

/** Feishu card images must reference an uploaded `img_…` token; drop anything else. */
export function stripInvalidImages(markdown) {
  const value = String(markdown ?? '');
  if (!value.includes('![')) return value;
  return value.replace(IMAGE_RE, (match, alt, src) => (String(src).startsWith('img_') ? match : ''));
}

/** Split out fenced code blocks so later rewrites cannot touch their contents. */
function protectFences(text) {
  const blocks = [];
  let out = '';
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf(FENCE, index);
    if (start === -1) {
      out += text.slice(index);
      break;
    }
    const end = text.indexOf(FENCE, start + FENCE.length);
    if (end === -1) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, start);
    out += `\u0000CC_CODE_${blocks.length}\u0000`;
    blocks.push(text.slice(start, end + FENCE.length));
    index = end + FENCE.length;
  }
  return { text: out, blocks };
}

function restoreFences(text, blocks) {
  let out = text;
  for (let index = 0; index < blocks.length; index += 1) {
    out = out.split(`\u0000CC_CODE_${index}\u0000`).join(blocks[index]);
  }
  return out;
}

/** Card headings are huge; demote them and collapse blank-line runs. */
export function optimizeMarkdown(markdown) {
  const value = String(markdown ?? '');
  const { text, blocks } = protectFences(value);
  let out = text;
  if (/^#{1,6} /m.test(out)) {
    out = out.replace(/^#{2,6} (.+)$/gm, '##### $1');
    out = out.replace(/^# (.+)$/gm, '#### $1');
  }
  out = out.replace(/\n{3,}/g, '\n\n');
  return restoreFences(out, blocks);
}

/**
 * Count distinct **live** tables (a run of lines that both start and end with `|`).
 *
 * Rows inside a code block are not tables — Feishu renders them as code, and counting
 * them would push a perfectly good answer into the `post` fallback. (v1 counted them;
 * this is a deliberate correction, and `limitTables` uses the same rule so the budget
 * and the count always agree.)
 */
export function countMarkdownTables(markdown) {
  const value = String(markdown ?? '');
  if (!value.includes('|')) return 0;
  if (!value.includes(FENCE)) return countTablesIn(value);
  return countTablesIn(protectFences(value).text);
}

function countTablesIn(text) {
  let count = 0;
  let inTable = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const isTableLine = trimmed.length > 1 && trimmed.startsWith('|') && trimmed.endsWith('|');
    if (isTableLine && !inTable) {
      count += 1;
      inTable = true;
    } else if (!isTableLine) {
      inTable = false;
    }
  }
  return count;
}

/** Locate tables outside code blocks, as `{start, end}` offsets. */
function findTables(text) {
  const { text: protectedText, blocks } = protectFences(text);
  const tables = [];
  let offset = 0;
  let current = null;
  const lines = protectedText.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    const isTableLine = trimmed.length > 1 && trimmed.startsWith('|') && trimmed.endsWith('|');
    if (isTableLine) {
      if (current === null) current = { start: offset, end: offset + line.length };
      else current.end = offset + line.length;
    } else if (current !== null) {
      tables.push(current);
      current = null;
    }
    offset += line.length + 1;
  }
  if (current !== null) tables.push(current);
  return { tables, blocks, text: protectedText };
}

/**
 * Keep at most `budget` tables in the card; wrap the rest in a fenced block so nothing
 * is lost. Returns the new text and the remaining budget (v1 threaded one budget across
 * all the segments of a single card).
 */
export function limitTables(markdown, budget = CARD_TABLE_LIMIT) {
  const value = String(markdown ?? '');
  const { tables, blocks, text } = findTables(value);
  if (tables.length <= budget) {
    return { text: restoreFences(text, blocks), remaining: budget - tables.length };
  }
  let out = text;
  for (let index = tables.length - 1; index >= budget; index -= 1) {
    const table = tables[index];
    const source = out.slice(table.start, table.end);
    out = `${out.slice(0, table.start)}${FENCE}\n${source}\n${FENCE}${out.slice(table.end)}`;
  }
  return { text: restoreFences(out, blocks), remaining: 0 };
}

/**
 * The whole pipeline, in v1's order.
 *
 * @param {string} markdown
 * @param {number} [budget] remaining table budget for this card
 * @returns {string} text safe to put in a card `markdown` element
 */
export function prepareCardMarkdown(markdown, budget = CARD_TABLE_LIMIT) {
  const value = String(markdown ?? '');
  if (value === '') return '';
  let out = sanitizeMarkdownUrls(value);
  out = preprocessFences(out);
  out = stripInvalidImages(out);
  out = optimizeMarkdown(out);
  out = limitTables(out, budget).text;
  return out;
}

/**
 * How a plain reply should be delivered, exactly as v1 decided it
 * (`buildReplyContent` in `platform/feishu/feishu.go`):
 *
 *  - a resolved `<at>` mention only reaches the target inside a **text** message,
 *    so a mention forces `text`;
 *  - more than 5 tables cannot be a card → `post` with a single `md` block;
 *  - everything else is a **markdown card**, which is why v1's output never showed raw
 *    `**bold**` or unrendered tables.
 *
 * @param {string} text
 * @param {{forceText?: boolean}} [options]
 * @returns {{kind: 'text'|'post'|'card', content: string}}
 */
export function buildReplyContent(text, options = {}) {
  const value = String(text ?? '');
  if (options.forceText === true) return { kind: 'text', content: value };
  if (value.includes('<at user_id=') || value.includes('<at id=')) return { kind: 'text', content: value };
  // Count on the RAW text, as v1 did: the card pipeline below wraps surplus tables into
  // code blocks, so counting afterwards would never see more than the card limit.
  if (countMarkdownTables(value) > MAX_CARD_TABLES) {
    return {
      kind: 'post',
      content: JSON.stringify({
        zh_cn: { content: [[{ tag: 'md', text: preparePostMarkdown(value) }]] },
      }),
    };
  }
  return {
    kind: 'card',
    content: JSON.stringify({
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: prepareCardMarkdown(value) }] },
    }),
  };
}

/**
 * The `post` variant keeps its tables (that is why it exists) and only gets the fixes
 * that stop Feishu from rejecting the message.
 */
export function preparePostMarkdown(markdown) {
  return preprocessFences(stripInvalidImages(sanitizeMarkdownUrls(String(markdown ?? ''))));
}
