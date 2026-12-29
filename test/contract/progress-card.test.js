/**
 * Progress card tests.
 *
 * Pins the panel rules (a hidden panel must not render empty), the coalescing
 * contract, and the terminal states — a cancelled turn must not read as completed.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { STATUS, createProgressCard, truncate } from '../../src/host/progress/card.js';

function renderer(display = {}) {
  return createProgressCard({ display });
}

function panels(card) {
  const body = card.body?.elements ?? [];
  return body
    .filter((element) => element.tag === 'collapsible_panel')
    .map((element) => element.header.title.content);
}

// --- truncation ------------------------------------------------------------

test('truncation counts the ellipsis inside the budget', () => {
  assert.equal(truncate('abcdef', 0), 'abcdef', '0 means no truncation');
  assert.equal(truncate('abcdef', 10), 'abcdef');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal([...truncate('abcdef', 4)].length, 4, 'the result never exceeds the limit');
  assert.equal(truncate('abcdef', 1), '…');
});

test('truncation is rune-aware, not byte-aware', () => {
  assert.equal(truncate('中文思考内容', 3), '中文…');
});

// --- panels ----------------------------------------------------------------

test('a hidden panel is not rendered at all', () => {
  const progress = renderer({ thinkingMessages: false, toolMessages: false });
  const card = progress.create('s1', 'task');

  progress.apply(card, { type: 'thinking', content: 'secret reasoning' });
  progress.apply(card, { type: 'tool_use', toolName: 'Write' });

  const rendered = progress.render(card);
  assert.deepEqual(panels(rendered), [], 'nothing to show means no panel');
  assert.doesNotMatch(JSON.stringify(rendered), /secret reasoning/);
});

test('an enabled panel with content renders with a count', () => {
  const progress = renderer({ thinkingMessages: true });
  const card = progress.create('s1', 'task');
  progress.apply(card, { type: 'thinking', content: 'first' });
  const rendered = progress.render(card);

  assert.deepEqual(panels(rendered), ['思考 (1)']);
});

test('thinking deltas in one paragraph are appended, not listed separately', () => {
  const progress = renderer({ thinkingMessages: true });
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'thinking', content: '先' });
  progress.apply(card, { type: 'thinking', content: '检查' });
  progress.apply(card, { type: 'thinking', content: '协议' });

  assert.deepEqual(panels(progress.render(card)), ['思考 (1)']);
  assert.match(JSON.stringify(progress.render(card)), /先检查协议/);
});

test('a text delta closes the thinking paragraph', () => {
  const progress = renderer({ thinkingMessages: true });
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'thinking', content: '思考一' });
  progress.apply(card, { type: 'text', content: 'answer' });
  progress.apply(card, { type: 'thinking', content: '思考二' });

  assert.deepEqual(panels(progress.render(card)), ['思考 (2)']);
});

test('text only enters the card when mergeText is on', () => {
  const off = renderer({ mergeText: false });
  const cardOff = off.create('s1', 't');
  assert.equal(off.apply(cardOff, { type: 'text', content: 'hello' }), false, 'no updates panel by default');
  assert.deepEqual(panels(off.render(cardOff)), []);

  const on = renderer({ mergeText: true });
  const cardOn = on.create('s1', 't');
  assert.equal(on.apply(cardOn, { type: 'text', content: 'hello' }), true);
  assert.deepEqual(panels(on.render(cardOn)), ['更新 (1)']);
});

// --- tools -----------------------------------------------------------------

test('repeated consecutive tool calls collapse into one row with a count', () => {
  const progress = renderer({ toolMessages: true });
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'tool_use', toolName: 'Read' });
  progress.apply(card, { type: 'tool_use', toolName: 'Read' });
  progress.apply(card, { type: 'tool_use', toolName: 'Read' });

  assert.deepEqual(panels(progress.render(card)), ['工具 (1)']);
  assert.match(JSON.stringify(progress.render(card)), /Read ×3/);
});

test('a tool result closes the row and records success or failure', () => {
  const progress = renderer({ toolMessages: true });
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'tool_use', toolName: 'Write' });
  progress.apply(card, { type: 'tool_result', toolName: 'Write', toolSuccess: false });

  const body = JSON.stringify(progress.render(card));
  // v1 rendered the outcome as its own tagged line with a status dot, inside the tool lane.
  assert.match(body, /工具结果/);
  assert.match(body, /🔴/, 'a failed tool shows the red dot');
  assert.equal(card.tools[0].open, false);
});

test('a new tool call after a result starts a new row', () => {
  const progress = renderer({ toolMessages: true });
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'tool_use', toolName: 'Read' });
  progress.apply(card, { type: 'tool_result', toolName: 'Read' });
  progress.apply(card, { type: 'tool_use', toolName: 'Read' });

  assert.deepEqual(panels(progress.render(card)), ['工具 (2)']);
});

test('tool previews honour the configured limit', () => {
  const progress = renderer({ toolMessages: true });
  progress.display.toolMaxLen = 10;
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'tool_use', toolName: 'Bash', toolInput: 'x'.repeat(200) });

  const text = JSON.stringify(progress.render(card));
  assert.doesNotMatch(text, /x{11}/, 'the preview must be truncated');
  assert.match(text, /…/);
});

// --- terminal states -------------------------------------------------------

test('a result marks the card completed and closes every open row', () => {
  const progress = renderer({ thinkingMessages: true, toolMessages: true });
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'thinking', content: 'x' });
  progress.apply(card, { type: 'tool_use', toolName: 'Read' });
  progress.apply(card, { type: 'result' });

  assert.equal(card.status, STATUS.Completed);
  assert.equal(card.thinking[0].open, false);
  assert.equal(card.tools[0].open, false);
  assert.match(JSON.stringify(progress.render(card)), /已完成/);
});

test('an error marks the card failed and keeps the message', () => {
  const progress = renderer();
  const card = progress.create('s1', 't');
  progress.apply(card, { type: 'error', error: 'agent crashed' });

  assert.equal(card.status, STATUS.Failed);
  assert.equal(card.error, 'agent crashed');
  const rendered = progress.render(card);
  assert.match(JSON.stringify(rendered), /失败/);
  assert.match(JSON.stringify(rendered), /agent crashed/);
  assert.equal(rendered.header.template, 'red');
});

test('a cancelled card never reads as completed', () => {
  const progress = renderer();
  const card = progress.create('s1', 't');
  progress.cancel(card);

  assert.equal(card.status, STATUS.Canceled);
  // v1's word for this state is 「已中断」(yellow); it must not read as completed.
  assert.match(JSON.stringify(progress.render(card)), /已中断/);
  assert.doesNotMatch(JSON.stringify(progress.render(card)), /已完成/);
});

test('a running card is blue and names the agent and the state', () => {
  const progress = renderer();
  const card = progress.create('s1', 't');
  const rendered = progress.render(card);
  assert.equal(rendered.header.template, 'blue');
  // v1's header is 「<agent> · 状态」, and the prompt is not printed inside the card.
  assert.equal(rendered.header.title.content, 'DSH · 进行中');
});

// --- coalescing ------------------------------------------------------------

test('the dirty flag lets the caller push one update per window', () => {
  const progress = renderer({ thinkingMessages: true });
  const card = progress.create('s1', 't');

  assert.equal(card.dirty, true, 'a fresh card needs its first render');
  assert.equal(progress.takeDirty(card), true);
  assert.equal(progress.takeDirty(card), false, 'nothing changed since');

  progress.apply(card, { type: 'thinking', content: 'more' });
  assert.equal(progress.takeDirty(card), true, 'a change re-arms the flag');
});

test('an event that changes nothing does not arm an update', () => {
  const progress = renderer({ thinkingMessages: false });
  const card = progress.create('s1', 't');
  progress.takeDirty(card);
  assert.equal(progress.apply(card, { type: 'thinking', content: 'hidden' }), false);
  assert.equal(progress.takeDirty(card), false, 'a suppressed event must not trigger a render');
});

// --- shape -----------------------------------------------------------------

test('the rendered card is a schema 2.0 card with v1\'s header', () => {
  const progress = renderer({ thinkingMessages: true });
  const card = progress.create('s1', 'the user prompt');
  progress.apply(card, { type: 'thinking', content: 'x' });

  const rendered = progress.render(card);
  assert.equal(rendered.schema, '2.0');
  assert.equal(rendered.config.wide_screen_mode, true);
  assert.equal(rendered.config.update_multi, true);
  // The prompt is NOT in the card: v1's card carried only the state, and the card is a
  // reply inside the turn's topic so the message it belongs to is already visible.
  assert.equal(rendered.header.title.content, 'DSH · 进行中');
  assert.doesNotMatch(JSON.stringify(rendered), /the user prompt/);
  assert.ok(Array.isArray(rendered.body.elements));
});

test('a very long title is truncated in the header', () => {
  const progress = renderer();
  const card = progress.create('s1', 'T'.repeat(300));
  const rendered = progress.render(card);
  assert.ok([...rendered.header.title.content].length <= 80);
});
