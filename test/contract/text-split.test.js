/**
 * Answer chunking (v1's `SplitMessageCodeFenceAware`).
 *
 * This exists because v2 used to never send the answer at all: the final text went into
 * a collapsed card panel and a 400-character excerpt, while v1 sent the whole thing as its
 * own message. Now that it does, it has to respect Feishu's 4000-character limit without
 * breaking a code block — which is exactly the bug people notice.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { MAX_MESSAGE_LEN, answerCard, formatElapsed, splitMessage } from '../../src/host/text.js';

test('a short answer is one message', () => {
  assert.deepEqual(splitMessage('hello'), ['hello']);
  assert.deepEqual(splitMessage(''), []);
});

test("v1's limit is 4000 characters and is measured in characters, not bytes", () => {
  assert.equal(MAX_MESSAGE_LEN, 4000);
  const text = '中'.repeat(3999);
  assert.equal(splitMessage(text).length, 1);
  const exact = '中'.repeat(4000);
  assert.equal(splitMessage(exact).length, 1, 'exactly at the limit still fits');
});

test('a long answer is split on line boundaries', () => {
  const line = 'x'.repeat(100);
  const text = Array.from({ length: 100 }, () => line).join('\n');
  const chunks = splitMessage(text, 1000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok([...chunk].length <= 1000, `chunk of ${[...chunk].length} exceeds the limit`);
    assert.ok(!chunk.startsWith('\n'), 'no chunk starts with a stray newline');
  }
  assert.equal(chunks.join('\n'), text, 'nothing is lost');
});

test('a code block that spans a chunk boundary is closed and reopened', () => {
  const body = Array.from({ length: 60 }, () => 'const value = 1;').join('\n');
  const text = `before\n\`\`\`js\n${body}\n\`\`\`\nafter`;
  const chunks = splitMessage(text, 500);
  assert.ok(chunks.length > 1, 'the sample has to actually split');

  for (const chunk of chunks) {
    const fences = chunk.split('\n').filter((line) => line.trimStart().startsWith('```')).length;
    assert.equal(fences % 2, 0, `unbalanced code fences in chunk:\n${chunk}`);
  }
  assert.match(chunks[1], /^```js\n/, 'the continuation reopens the same language');
  assert.match(chunks[0], /```$/, 'the first chunk closes the fence it opened');
});

test('one enormous line is hard-split instead of being dropped', () => {
  const text = 'y'.repeat(5000);
  const chunks = splitMessage(text, 1000);
  assert.equal(chunks.length, 5);
  assert.equal(chunks.join(''), text);
});

test('elapsed time reads the way v1 printed it', () => {
  assert.equal(formatElapsed(0), '0.0 秒');
  assert.equal(formatElapsed(12_345), '12.3 秒');
  assert.equal(formatElapsed(187_000), '3 分 07 秒');
  assert.equal(formatElapsed(7_500_000), '2 小时 05 分');
  assert.equal(formatElapsed(12_345, 'en'), '12.3s');
});

test('the answer card is markdown + rule + footer, with no header', () => {
  const card = answerCard('## 结果\n\n三条警告。', '⏱ 3 分 07 秒\nD:/work/cc-work');
  assert.equal(card.schema, '2.0');
  assert.equal(card.header, undefined, 'v1\'s answer card has no header');
  assert.deepEqual(card.body.elements.map((element) => element.tag), ['markdown', 'hr', 'markdown']);
  // The body went through v1's card pipeline, which demotes headings (a card h2 renders
  // enormous). The content is otherwise untouched.
  assert.equal(card.body.elements[0].content, '##### 结果\n\n三条警告。');
  assert.equal(card.body.elements[2].text_size, 'notation');
});

test('without a footer the answer stays plain text (v1 fell back to a message)', () => {
  assert.equal(answerCard('hi', ''), null);
  assert.equal(answerCard('hi'), null);
});
