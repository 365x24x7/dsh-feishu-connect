/**
 * The shape of the cards that ask the user something.
 *
 * v1's wire form is the reference (`hooks/claude_notify.py: build_card`, engine.go:12710
 * for the question card): no `schema` field, buttons inside `action` rows carrying
 * `value: {callback}`, a fenced tool-input block, metadata (项目/路径), and a note line.
 * The 2026-11-16 schema-2.0 rewrite was rejected by the Feishu API and degraded every
 * interaction to plain text — these snapshots keep the shipped form from drifting again.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { approvalCard, planReviewCard, questionCard, settledCard, summaryCard } from '../../src/host/interaction/cards.js';
import { cardCallbacks, cardText } from '../support/card-text.js';

function options(...labels) {
  return labels.map((label, index) => ({ label, callback: `askq:0:${index + 1}` }));
}

/** v1 form: every button sits inside an `action` row and carries `value`. */
function buttonsOf(card) {
  return card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((row) => row.actions);
}

test('a single question is titled with v1\'s heading and a numbered option list', () => {
  const card = questionCard({
    question: { question: '用哪个方案？' },
    index: 0,
    total: 1,
    options: options('方案 A', '方案 B'),
  });
  assert.equal(card.schema, undefined, 'v1 wire form: no schema field');
  assert.equal(card.config.wide_screen_mode, true);
  assert.equal(card.config.update_multi, true,
    'the card is later PATCHed in place and every group member must see the result');
  assert.equal(card.header.template, 'violet');
  const body = cardText(card);
  assert.match(body, /\*\*用哪个方案？\*\*/);
  assert.match(body, /1\. \*\*方案 A\*\*/);
  assert.match(body, /2\. \*\*方案 B\*\*/);
});

test('the buttons carry the number, never the label', () => {
  const card = questionCard({
    question: { question: '选一个' },
    index: 0,
    total: 1,
    options: options('一个名字很长的方案，长到按钮上放不下', 'B'),
  });
  const labels = buttonsOf(card).map((button) => button.text.content);
  assert.deepEqual(labels, ['1', '2'], 'a wide label would be ellipsized on the button');
  assert.deepEqual(cardCallbacks(card), ['askq:0:1', 'askq:0:2']);
  for (const button of buttonsOf(card)) {
    assert.ok(button.value?.callback, 'the callback rides in `value` (v1)');
    assert.equal(button.behaviors, undefined, 'no schema-2.0 leftovers');
  }
});

test('a batch question shows its position in the title and keeps asking', () => {
  const card = questionCard({
    question: { question: '第二步？' },
    index: 1,
    total: 3,
    options: options('A'),
  });
  assert.match(card.header.title.content, /(2\/3)/);
});

test('a multi-select question has no buttons at all', () => {
  // Clicking a button resolves the question immediately, which is the opposite of what a
  // multi-selection needs — v1 dropped the buttons and asked for numbers instead.
  const card = questionCard({
    question: { question: '选几个？', multiSelect: true },
    index: 0,
    total: 1,
    options: options('A', 'B', 'C'),
  });
  assert.equal(card.elements.some((element) => element.tag === 'action'), false);
  assert.match(cardText(card), /多选/);
  assert.match(cardText(card), /3\. \*\*C\*\*/);
});

test('a question without options says the reply is the answer', () => {
  // 2026-11-13: an option-less question rendered as an empty list — 「没有选项」.
  const card = questionCard({ question: { question: '还有什么要补充的？' }, index: 0, total: 1, options: [] });
  assert.match(cardText(card), /没有选项/);
  assert.match(cardText(card), /直接回复文字/);
  assert.deepEqual(cardCallbacks(card), []);
});

test('an approval card is v1-shaped: metadata, fenced input, action-row buttons', () => {
  const card = approvalCard({
    toolName: 'pwsh',
    tag: 'a1b2',
    project: 'cc-work',
    cwd: 'D:/work/cc-work',
    preset: 'workspace-write',
    reason: 'escalate sandbox to danger-full-access',
    buttons: [
      { label: '✅ 允许', callback: 'ccap:a:id', type: 'primary' },
      { label: '⛔ 拒绝', callback: 'ccap:d:id', type: 'danger' },
      { label: '🖥️ 回桌面·本次', callback: 'ccap:x:id' },
      { label: '🖥️ 回桌面·本会话', callback: 'ccap:xs:id' },
    ],
  });
  assert.equal(card.schema, undefined);
  assert.equal(card.header.template, 'orange');
  assert.match(card.header.title.content, /工具待授权 #a1b2 · pwsh/);
  const body = cardText(card);
  assert.match(body, /\*\*项目\*\*：cc-work/);
  assert.match(body, /\*\*路径\*\*：`D:\/work\/cc-work`/);
  assert.match(body, /```text\nescalate sandbox[\s\S]*```/, 'the input sits in a fenced block (v1)');
  assert.match(body, /当前档位：workspace-write/, 'the note states the preset (v1)');
  const buttons = buttonsOf(card);
  assert.deepEqual(buttons.map((button) => button.text.content), ['✅ 允许', '⛔ 拒绝', '🖥️ 回桌面·本次', '🖥️ 回桌面·本会话']);
  assert.equal(buttons[0].type, 'primary');
});

test('approvalCard note joins hint and waitHint cleanly without double punctuation', () => {
  const card = approvalCard({
    toolName: 'pwsh',
    tag: 'call',
    project: 'cc-work',
    buttons: [{ label: '✅ 允许', callback: 'ccap:a:id', type: 'primary' }],
    hint: '也可直接回文字（允许 / 拒绝 / 免打扰）。',
    waitHint: '300 秒内不回复则回电脑屏幕处理。',
  });
  const body = cardText(card);
  assert.doesNotMatch(body, /。；/, 'no awkward double punctuation');
  assert.match(body, /也可直接回文字（允许 \/ 拒绝 \/ 免打扰）；300 秒内不回复则回电脑屏幕处理。/);
});

test('a plan review card keeps the plan structure and the intent labels', () => {
  const card = planReviewCard({
    plan: '## 重构计划\n\n1. 第一步\n2. 第二步',
    approveLabel: 'Approve',
    keepLabel: 'Keep planning',
    tag: 'p1x2',
    project: 'thesis',
    buttons: [
      { label: 'Approve', callback: 'askq:x' },
      { label: 'Keep planning', callback: 'askq:y' },
      { label: '🖥️ 回桌面·本次', callback: 'ccbq:x:id' },
    ],
  });
  assert.match(card.header.title.content, /计划待批准 #p1x2/);
  const body = cardText(card);
  assert.match(body, /重构计划/, 'the plan body survives the pipeline');
  const labels = buttonsOf(card).map((button) => button.text.content);
  assert.deepEqual(labels, ['Approve', 'Keep planning', '🖥️ 回桌面·本次']);
});

test('a plan longer than v1\'s clip is truncated with a note, not silently', () => {
  const long = '长'.repeat(7000);
  const card = planReviewCard({ plan: long, approveLabel: 'Approve', keepLabel: 'Keep', buttons: [] });
  const body = cardText(card);
  assert.ok([...body].length < 7000, 'clipped inside the card budget');
  assert.match(body, /…/, 'the clip is visible');
});

test('a plan review card with the .md delivered points at the attachment instead of repeating the plan', () => {
  // 2026-12-09: 「已经发送了 md 文件，就不需要再内部发送计划文字了」.
  const card = planReviewCard({
    plan: '',
    planFile: true,
    fileTag: 'p1x2',
    approveLabel: 'Approve',
    keepLabel: 'Keep planning',
    tag: 'p1x2',
    project: 'thesis',
    buttons: [
      { label: 'Approve', callback: 'askq:x' },
      { label: 'Keep planning', callback: 'askq:y' },
    ],
  });
  const body = cardText(card);
  assert.match(body, /计划全文见/, 'the body says where the plan is');
  assert.match(body, /计划_p1x2\.md/, 'the note names the attachment');
  assert.doesNotMatch(card.header.title.content + body, /```|^\s*#/, 'no plan text is repeated');
  // Everything that makes the card answerable is unchanged.
  assert.match(card.header.title.content, /计划待批准 #p1x2/);
  assert.deepEqual(buttonsOf(card).map((button) => button.text.content), ['Approve', 'Keep planning']);
});

test('planFile is opt-in: an omitted flag keeps the inline plan (the upload-failed fallback)', () => {
  const card = planReviewCard({ plan: '## 计划正文', planFile: false, approveLabel: 'A', keepLabel: 'K', buttons: [] });
  assert.match(cardText(card), /计划正文/);
  const untouched = planReviewCard({ plan: '## 计划正文', approveLabel: 'A', keepLabel: 'K', buttons: [] });
  assert.match(cardText(untouched), /计划正文/);
});

test('the summary card lists every answer and requires a submit', () => {
  const card = summaryCard({
    rows: [{ question: '用哪个方案？', answer: '方案 B', index: 0 }],
    controls: [{ callback: 'ccbq:s:id', label: '✅ 提交', type: 'primary' }],
  });
  assert.equal(card.header.title.content, '📋 请确认答案');
  assert.match(cardText(card), /方案 B/);
  assert.deepEqual(cardCallbacks(card), ['ccbq:s:id']);
});

test('the settled card has no buttons left to press', () => {
  const card = settledCard('✅ 已允许', ['Bash']);
  assert.equal(card.elements.some((element) => element.tag === 'action'), false);
  assert.deepEqual(cardCallbacks(card), []);
});
