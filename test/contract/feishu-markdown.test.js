/**
 * v1's card-markdown pipeline, step by step.
 *
 * Each case here maps to a rendering failure that is visible in a real Feishu chat:
 * literal `**`, a broken code fence, an over-limit table rejecting the whole card.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  CARD_TABLE_LIMIT,
  MAX_CARD_TABLES,
  buildReplyContent,
  countMarkdownTables,
  limitTables,
  optimizeMarkdown,
  prepareCardMarkdown,
  preprocessFences,
  sanitizeMarkdownUrls,
  stripInvalidImages,
} from '../../src/host/feishu/markdown.js';

test('a non-http link is flattened so Feishu does not reject the card', () => {
  assert.equal(sanitizeMarkdownUrls('[日志](file:///D:/a.log)'), '日志 (file:///D:/a.log)');
  assert.equal(sanitizeMarkdownUrls('[文档](https://x.dev/a)'), '[文档](https://x.dev/a)');
  assert.equal(sanitizeMarkdownUrls('[a](mailto:x@y.z)'), 'a (mailto:x@y.z)');
});

test('card image syntax is left for the image sanitiser', () => {
  // The link regex also matches the `[alt](src)` half of an image.
  assert.equal(sanitizeMarkdownUrls('![图](img_v2_abc)'), '![图](img_v2_abc)');
});

test('a fence that does not start a line gets a newline in front', () => {
  assert.equal(preprocessFences('结果：```js\nx\n```'), '结果：\n```js\nx\n```');
  assert.equal(preprocessFences('```js\nx\n```'), '```js\nx\n```', 'a fence at the start is untouched');
});

test('images with a non-img_ source are dropped', () => {
  assert.equal(stripInvalidImages('![a](https://x.dev/a.png)'), '');
  assert.equal(stripInvalidImages('![a](img_v2_abc)'), '![a](img_v2_abc)');
  assert.equal(stripInvalidImages('no image here'), 'no image here');
});

test('card headings are demoted, because h1 renders enormous', () => {
  assert.equal(optimizeMarkdown('# 标题'), '#### 标题');
  assert.equal(optimizeMarkdown('## 标题'), '##### 标题');
  assert.equal(optimizeMarkdown('###### 标题'), '##### 标题');
});

test('a # inside a code block is never rewritten', () => {
  const source = '```bash\n# install it\n```';
  assert.equal(optimizeMarkdown(source), source);
});

test('three or more blank lines collapse to one', () => {
  assert.equal(optimizeMarkdown('a\n\n\n\nb'), 'a\n\nb');
});

test('table counting ignores a | table | inside a code block', () => {
  assert.equal(countMarkdownTables('| a | b |\n|---|---|\n| 1 | 2 |'), 1);
  assert.equal(countMarkdownTables('```\n| a | b |\n```'), 0);
  assert.equal(countMarkdownTables('no tables'), 0);
});

test('at most three tables stay live; the rest become code blocks', () => {
  const table = '| a | b |\n|---|---|\n| 1 | 2 |';
  const four = [table, table, table, table].join('\n\n');
  assert.equal(countMarkdownTables(four), 4);

  const limited = limitTables(four, CARD_TABLE_LIMIT);
  assert.equal(limited.remaining, 0);
  assert.equal(countMarkdownTables(limited.text), 3, 'three stay as tables');
  assert.match(limited.text, /```\n\| a \| b \|/, 'the fourth is preserved inside a fence');
  assert.equal(limited.text.split('| 1 | 2 |').length - 1, 4, 'no data is lost');
});

test('a card under the table budget keeps everything', () => {
  const one = '| a |\n|---|\n| 1 |';
  const result = limitTables(one, CARD_TABLE_LIMIT);
  assert.equal(result.text, one);
  assert.equal(result.remaining, CARD_TABLE_LIMIT - 1);
});

test('the whole pipeline runs in v1 order', () => {
  const source = '# 结果\n\n\n\n[d](file:///x)\n```js\n# keep\n```';
  const prepared = prepareCardMarkdown(source);
  assert.match(prepared, /^#### 结果/);
  assert.match(prepared, /d \(file:\/\/\/x\)/);
  assert.match(prepared, /```js\n# keep\n```/);
  assert.equal(prepared.includes('\n\n\n'), false);
});

// --- transport choice (buildReplyContent) ---------------------------------

test('a normal reply becomes a markdown card', () => {
  const built = buildReplyContent('**完成**');
  assert.equal(built.kind, 'card');
  const card = JSON.parse(built.content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header, undefined, 'v1 reply cards have no header');
  assert.equal(card.body.elements[0].content, '**完成**');
});

test('forceText wins over everything (the approval fallback needs it)', () => {
  assert.equal(buildReplyContent('**x**', { forceText: true }).kind, 'text');
  assert.equal(buildReplyContent('<at user_id="ou_1">x</at>', { forceText: true }).kind, 'text');
});

test('a resolved mention forces text, where Feishu fires mention events', () => {
  assert.equal(buildReplyContent('<at user_id="ou_1">张三</at> 看一下').kind, 'text');
});

test('more than five tables cannot be a card and goes out as post', () => {
  const table = '| a |\n|---|\n| 1 |';
  const many = Array.from({ length: MAX_CARD_TABLES + 1 }, () => table).join('\n\n');
  const built = buildReplyContent(many);
  assert.equal(built.kind, 'post');
  const post = JSON.parse(built.content);
  assert.equal(post.zh_cn.content[0][0].tag, 'md');
});
