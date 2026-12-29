/**
 * The Feishu answer channel.
 *
 * These tests pin the two things that make the channel trustworthy:
 *
 *  1. It is *additive*. The desktop answerer (`next()`) is still called, and it wins
 *     the race whenever it answers first — so enabling this can never make an approval
 *     that used to work stop working.
 *  2. It is *identified*. A callback carries the request it belongs to, so a click on
 *     a retired card is consumed instead of answering the current request.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createInteractionBridge, normalizeCardAction, readCardAction } from '../../src/host/interaction/bridge.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { approvalCallback, parseApprovalCallback, batchControls, parseBatchCallback } from '../../src/host/interaction/callback.js';

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendCard(chatId, card) {
      sent.push({ chatId, card });
      return { messageId: `msg-${sent.length}` };
    },
    async sendText(chatId, text) {
      sent.push({ chatId, text });
      return { messageId: `msg-${sent.length}` };
    },
    async replyCard(rootId, card, options = {}) {
      sent.push({ kind: 'reply-card', rootId, card, inThread: options.inThread === true });
      return { messageId: `msg-${sent.length}` };
    },
    async replyText(rootId, text, options = {}) {
      sent.push({ kind: 'reply', rootId, text, inThread: options.inThread === true });
      return { messageId: `msg-${sent.length}` };
    },
    async updateCard(messageId, card) {
      sent.push({ kind: 'patch', messageId, card });
      return { messageId };
    },
    async urgent(messageId, openId) {
      sent.push({ kind: 'urgent', messageId, openId });
    },
  };
}

function fakeRouting({ chatId = 'oc_chat', fallbackChatId = null } = {}) {
  return {
    resolveDeliveryForSession() {
      if (chatId === null) return null;
      return { chatId, topicId: null, workspaceId: 'ws-1' };
    },
    bindings() {
      return fallbackChatId === null ? [] : [{ chatId: fallbackChatId, topicId: null, workspaceId: 'ws-9', boundAt: 5 }];
    },
  };
}

function setup(options = {}) {
  const rest = fakeRest();
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000 });
  const bridge = createInteractionBridge({
    rest,
    routing: options.routing ?? fakeRouting(),
    interactions,
    now: () => 1000,
    ...options.bridge,
  });
  return { rest, interactions, bridge };
}

const approvalRequest = () => ({
  agent: { session: { id: 'session-1' } },
  toolName: 'Bash',
  callId: 'call-1',
  reason: 'needs to run `npm test`',
  signal: undefined,
});

/** A promise that never settles: the "desktop user is reading" case. */
const desktopSilent = () => new Promise(() => {});

test('approval: the Feishu card is v1-shaped and carries allow/deny with this identity', async () => {
  const { rest, bridge } = setup();
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rest.sent.length, 1);
  const { card } = rest.sent[0];
  // v1's wire form exactly: NO schema field, elements at the top level, buttons inside
  // `action` rows carrying `value` (the schema-2.0 rewrite was rejected by the API and
  // degraded every approval to plain text).
  assert.equal(card.schema, undefined);
  assert.equal(card.config.wide_screen_mode, true);
  assert.equal(card.config.update_multi, true);
  assert.match(card.header.title.content, /工具待授权/);
  assert.match(card.header.title.content, /Bash/, 'the tool name is in the title');

  const rows = card.elements.filter((element) => element.tag === 'action');
  const buttons = rows.flatMap((row) => row.actions);
  // v1's full button set, incl. the gear buttons (claude_notify.py:4211-4216).
  assert.equal(buttons.length, 6);
  assert.deepEqual(buttons.map((element) => element.value.callback), [
    approvalCallback('call-1', 'allow'),
    approvalCallback('call-1', 'allow_edits'),
    approvalCallback('call-1', 'allow_yolo'),
    approvalCallback('call-1', 'desktop'),
    approvalCallback('call-1', 'desktop-session'),
    approvalCallback('call-1', 'deny'),
  ]);
  assert.deepEqual(buttons.map((element) => element.text.content), [
    '✅ 允许',
    '📝 允许·工作区内修改',
    '🚀 允许·完全权限',
    '🔕 免打扰·本次',
    '🔕 免打扰·本会话',
    '⛔ 拒绝',
  ]);
  assert.equal(buttons[0].type, 'primary');
  assert.ok(buttons.every((element) => element.behaviors === undefined), 'no schema-2.0 leftovers');
  // v1's metadata: the fenced input summary names the reason.
  const markdowns = card.elements.filter((element) => element.tag === 'markdown').map((element) => element.content);
  assert.ok(markdowns.some((content) => content.includes('npm test')), 'the tool input summary is in the body');

  const allow = await bridge.handleCardAction({ action: { value: { callback: buttons[0].value.callback } } });
  assert.equal(allow.kind, 'approval');
  assert.equal(await pending, 'allowed-once');
});

// --- the real click envelope (2026-11-30) ------------------------------------
//
// Feishu delivers a click as the EVENT `card.action.trigger`, nested under `event`.
// Every test above used the flat `{action:{value}}` shape the transport was written
// against, so the nested form was never exercised and the live clicks — five of them
// at 00:26 — were traced and dropped. These cases use the envelope as the trace shows it.

/** Feishu's `card.action.trigger` payload, as delivered over the long connection. */
function feishuCardAction({ callback, chatId = 'oc_chat', messageId = 'om_card_1', threadId = '', openId = 'ou_user' }) {
  return {
    schema: '2.0',
    header: {
      event_id: 'e-1',
      event_type: 'card.action.trigger',
      create_time: '1700000000000',
      token: 't',
      app_id: 'cli_x',
      tenant_key: 'tk',
    },
    event: {
      operator: { tenant_key: 'tk', user_id: 'u', open_id: openId },
      token: 't',
      action: { value: { callback }, tag: 'button' },
      host: 'im_message',
      context: { open_chat_id: chatId, open_message_id: messageId, open_thread_id: threadId, tenant_key: 'tk' },
    },
  };
}

test('approval: a click in Feishu\'s real `card.action.trigger` envelope is read and settles the request', async () => {
  const { rest, bridge } = setup();
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  const { card } = rest.sent[0];
  const allowCallback = card.elements.find((element) => element.tag === 'action').actions[0].value.callback;

  const click = await bridge.handleCardAction(feishuCardAction({ callback: allowCallback }));
  assert.equal(click.handled, true, 'the envelope is understood, not treated as no-callback');
  assert.equal(click.kind, 'approval');
  assert.equal(await pending, 'allowed-once');
});

test('normalizeCardAction: flattens the envelope for the consumers that read flat keys', () => {
  const flat = normalizeCardAction(feishuCardAction({ callback: 'ccap:a:Y2FsbC0x', threadId: 'omt_root' }));
  assert.equal(flat.open_chat_id, 'oc_chat');
  assert.equal(flat.open_message_id, 'om_card_1');
  assert.equal(flat.open_thread_id, 'omt_root');
  assert.equal(flat.operator.open_id, 'ou_user');
  assert.equal(flat.action.value.callback, 'ccap:a:Y2FsbC0x');
  // Idempotent: an already-flat payload keeps its own values (the original object is
  // returned, not a copy with re-derived keys).
  const already = { action: { value: { callback: 'act:/list' } }, open_chat_id: 'oc_x', open_message_id: 'om_x', open_thread_id: '', operator: { open_id: 'ou_x' } };
  assert.equal(normalizeCardAction(already), already);
  assert.equal(normalizeCardAction(null), null);
});

test('approval: the gear buttons allow once AND switch the permission preset', async () => {
  // v1's 「允许·此后自动编辑 / 全自动」 wrote a CLI gear; DSH's equivalent is the
  // permission preset. The click must BOTH allow the request AND switch the preset.
  const switches = [];
  const rest = fakeRest();
  const bridge = createInteractionBridge({
    rest,
    routing: fakeRouting(),
    interactions: createInteractionManager({ now: () => 1000, timeoutMs: 60_000 }),
    setPreset: async (sessionId, preset) => {
      switches.push({ sessionId, preset });
      return { ok: true, preset };
    },
  });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const { card } = rest.sent[0];
  const buttons = card.elements.filter((element) => element.tag === 'action').flatMap((row) => row.actions);
  const yolo = await bridge.handleCardAction({ action: { value: { callback: buttons[2].value.callback } } });
  assert.equal(yolo.reason, 'allow_yolo');
  assert.equal(await pending, 'allowed-once', 'the request itself is allowed');
  assert.deepEqual(switches, [{ sessionId: 'session-1', preset: 'danger-full-access' }]);

  const pending2 = bridge.onApproval({ ...approvalRequest(), callId: 'call-2' }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  const card2 = rest.sent.at(-1).card;
  const buttons2 = card2.elements.filter((element) => element.tag === 'action').flatMap((row) => row.actions);
  const edits = await bridge.handleCardAction({ action: { value: { callback: buttons2[1].value.callback } } });
  assert.equal(edits.reason, 'allow_edits');
  assert.equal(await pending2, 'allowed-once');
  assert.deepEqual(switches[1], { sessionId: 'session-1', preset: 'workspace-write' });
});

test('approval: a gear switch that fails still allows the request once', async () => {
  // Best effort by contract: v1's gear write also never ate the allow.
  const rest = fakeRest();
  const bridge = createInteractionBridge({
    rest,
    routing: fakeRouting(),
    interactions: createInteractionManager({ now: () => 1000, timeoutMs: 60_000 }),
    setPreset: async () => ({ ok: false, error: 'preset switch refused' }),
  });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  const { card } = rest.sent[0];
  const buttons = card.elements.filter((element) => element.tag === 'action').flatMap((row) => row.actions);
  const outcome = await bridge.handleCardAction({ action: { value: { callback: buttons[2].value.callback } } });
  assert.equal(outcome.reason, 'allow_yolo');
  assert.equal(await pending, 'allowed-once');
});

test('approval: the card is escalated in-app (v1 urgent_p2p)', async () => {
  // v1 escalated every card that waits for the user (`urgent_p2p`). The 2026-11-13
  // round discovered the openId was never recorded, so the call was a no-op — this
  // pins both the call AND the recipient.
  const urgents = [];
  const rest = fakeRest();
  rest.urgent = async (messageId, openId) => { urgents.push({ messageId, openId }); };
  const bridge = createInteractionBridge({
    rest,
    routing: fakeRouting(),
    interactions: createInteractionManager({ now: () => 1000, timeoutMs: 60_000 }),
    urgent: true,
    storedOwner: () => 'ou_boss',
  });
  // The request itself is left unanswered on purpose (the desktop is silent); what this
  // test pins is the escalation, which fires right after the card is posted.
  void bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(urgents.length, 1, 'the approval card is escalated once');
  assert.equal(urgents[0].openId, 'ou_boss', 'the escalation names the owner');
});

test('approval: a failed urgent does not disturb the card or the answer', async () => {
  const urgents = [];
  const rest = fakeRest();
  rest.urgent = async () => { throw new Error('no urgent scope'); };
  const bridge = createInteractionBridge({
    rest,
    routing: fakeRouting(),
    interactions: createInteractionManager({ now: () => 1000, timeoutMs: 60_000 }),
    urgent: true,
    storedOwner: () => 'ou_boss',
  });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const { card } = rest.sent[0];
  const allow = card.elements.filter((element) => element.tag === 'action').flatMap((row) => row.actions)[0];
  const outcome = await bridge.handleCardAction({ action: { value: { callback: allow.value.callback } } });
  assert.equal(outcome.kind, 'approval');
  assert.equal(await pending, 'allowed-once');
  void urgents;
});

test('approval: deny answers rejected, and a second click on the retired card is consumed', async () => {
  const { bridge } = setup();
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const deny = await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-1', 'deny') } } });
  assert.equal(deny.reason, 'deny');
  assert.equal(await pending, 'rejected');

  const again = await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-1', 'allow') } } });
  assert.equal(again.handled, true);
  assert.equal(again.reason, 'expired');
});

// --- several things waiting at once ---------------------------------------
//
// v1 answered a bare 「允许」 with a numbered menu when more than one request was
// pending; copying that here keeps 「which one did I just approve?」 from ever being a
// guess. A single pending item must keep the old direct behaviour.

test('two approvals at once: a bare answer is refused with a numbered menu', async () => {
  const { bridge, rest } = setup();
  const first = bridge.onApproval({ ...approvalRequest(), callId: 'call-a' }, desktopSilent);
  const second = bridge.onApproval({ ...approvalRequest(), callId: 'call-b', toolName: 'Write' }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const answer = await bridge.handleText({ chatId: 'oc_chat', text: '允许' });
  assert.equal(answer.handled, true);
  assert.equal(answer.reason, 'needs-number');
  assert.match(answer.display, /2 个待回复/);
  assert.match(answer.display, /1\. 审批（Bash）/);
  assert.match(answer.display, /2\. 审批（Write）/);

  // The menu must reach the chat: the runtime consumes `handled` and never forwards
  // `display`, so a notice that only lived in the return value would vanish silently.
  assert.ok(
    rest.sent.some((entry) => typeof entry.text === 'string' && entry.text.includes('个待回复')),
    'the numbered menu is sent to the chat',
  );

  // Neither request was settled by the ambiguous reply.
  assert.equal(bridge.pendingCount(), 2);
  void first;
  void second;
});

test('two approvals at once: 「1 允许」 settles exactly the first one', async () => {
  const { bridge } = setup();
  const first = bridge.onApproval({ ...approvalRequest(), callId: 'call-a' }, desktopSilent);
  const second = bridge.onApproval({ ...approvalRequest(), callId: 'call-b' }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const answer = await bridge.handleText({ chatId: 'oc_chat', text: '1 允许' });
  assert.equal(answer.handled, true);
  assert.equal(answer.reason, 'allow');
  assert.equal(await first, 'allowed-once');
  assert.equal(bridge.pendingCount(), 1, 'the second request stays pending');
  void second;
});

test('two approvals at once: an out-of-range number names the valid range', async () => {
  const { bridge } = setup();
  void bridge.onApproval({ ...approvalRequest(), callId: 'call-a' }, desktopSilent);
  void bridge.onApproval({ ...approvalRequest(), callId: 'call-b' }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const answer = await bridge.handleText({ chatId: 'oc_chat', text: '9 允许' });
  assert.equal(answer.reason, 'bad-number');
  assert.match(answer.display, /超出范围/);
  assert.equal(bridge.pendingCount(), 2);
});

test('an approval and a question at once are numbered together', async () => {
  const { bridge } = setup();
  const approval = bridge.onApproval({ ...approvalRequest(), callId: 'call-a' }, desktopSilent);
  const answer = bridge.onQuestions({
    agent: { session: { id: 'session-2' } },
    wait: { callId: 'q-call' },
    questions: [{ id: 'q1', question: '目录？', options: [{ label: '/a' }] }],
  }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const menu = await bridge.handleText({ chatId: 'oc_chat', text: '允许' });
  assert.equal(menu.reason, 'needs-number');
  assert.match(menu.display, /审批/);
  assert.match(menu.display, /提问/);

  // The question is item 2; answering it by number uses the same flow as a bare reply.
  const answered = await bridge.handleText({ chatId: 'oc_chat', text: '2 /b' });
  assert.equal(answered.handled, true);
  assert.deepEqual(await answer, { answers: [{ id: 'q1', selected: ['/b'] }] });
  void approval;
});

// --- plan review (exit_plan_mode) ------------------------------------------
//
// dsh-plan-mode sends its Approve/Keep-planning review down the SAME user-questions
// waterfall, with `intent.kind === 'plan-review'` and the whole plan in `detail`.
// Rendering it as a generic question was the 「计划没法在飞书批准」 report.

const planReviewRequest = () => ({
  agent: { session: { id: 'session-plan' } },
  wait: { callId: 'plan-call-1' },
  questions: [{
    id: 'plan-review',
    header: 'Plan review',
    question: 'Approve this plan and leave plan mode?',
    detail: '# 重构进度卡\n\n- 拆分 flush 与 finalize',
    options: [
      { label: 'Approve', description: 'Leave plan mode.' },
      { label: 'Keep planning', description: 'Feedback goes back to the model.' },
    ],
    intent: { kind: 'plan-review', approve: 'Approve', callId: 'plan-call-1' },
  }],
});

test('plan review: rendered as an approval card whose buttons carry the intent labels', async () => {
  const { rest, bridge } = setup();
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(rest.sent.length, 1);
  const { card } = rest.sent[0];
  assert.match(card.header.title.content, /计划待批准/);
  assert.match(JSON.stringify(card), /重构进度卡/, 'the plan itself is in the card body');
  assert.equal(card.schema, undefined, 'v1 wire form: no schema field');
  // Buttons sit inside `action` rows, v1's grouping. Chinese labels (v1's 计划 card);
  // each maps back to the host's own option label at answer time.
  const buttons = card.elements.filter((element) => element.tag === 'action').flatMap((row) => row.actions);
  assert.deepEqual(buttons.map((element) => element.text.content), [
    '✅ 批准·手动',
    '📝 批准·工作区内修改',
    '🚀 批准·完全权限',
    '🔕 免打扰·本次',
    '🔕 免打扰·本会话',
    '⛔ 拒绝（文字回复=反馈）',
  ]);
  for (const element of buttons) {
    assert.ok(element.value?.callback, 'the legacy value field carries the callback');
    assert.equal(element.behaviors, undefined, 'no schema-2.0 leftovers');
  }
  void pending;
});

test('plan review: clicking 批准·手动 settles with the host label and does not touch the gear', async () => {
  const switched = [];
  const { rest, bridge } = setup({ bridge: { setPreset: async (sessionId, preset) => { switched.push({ sessionId, preset }); return { ok: true, preset }; } } });
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const { card } = rest.sent[0];
  const approve = card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((row) => row.actions)
    .find((element) => element.text.content === '✅ 批准·手动');
  const click = await bridge.handleCardAction({ action: { value: { callback: approve.value.callback } } });
  assert.equal(click.reason, 'plan-approved');
  // The answer names the HOST label, not the Chinese button text: dsh-plan-mode
  // validates the batch against the declared intent.
  assert.deepEqual(await pending, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
  // 手动 is v1's 「no gear」 button: a plain approval must not change the preset
  // (v1.0.13's rule — only a button that names a gear writes one).
  assert.deepEqual(switched, []);
});

test('plan review: clicking 批准·完全权限 approves AND switches to danger-full-access', async () => {
  // 2026-12-01 live defect: this button answered `keepLabel`, so a Feishu approval was
  // read by dsh-plan-mode as 「keep planning」 — the 「我在飞书同意了计划，你却认为
  // 被退回了」 report. The button must APPROVE and switch, like v1's plan card.
  const switched = [];
  const { rest, bridge } = setup({ bridge: { setPreset: async (sessionId, preset) => { switched.push({ sessionId, preset }); return { ok: true, preset }; } } });
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const { card } = rest.sent[0];
  const yolo = card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((row) => row.actions)
    .find((element) => element.text.content === '🚀 批准·完全权限');
  const click = await bridge.handleCardAction({ action: { value: { callback: yolo.value.callback } } });
  assert.equal(click.reason, 'plan-approved');
  assert.equal(click.preset, 'danger-full-access');
  // The plan IS approved — the host label, not Keep planning.
  assert.deepEqual(await pending, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
  assert.deepEqual(switched, [{ sessionId: 'session-plan', preset: 'danger-full-access' }]);
});

test('plan review: clicking 批准·工作区内修改 approves AND switches to workspace-write', async () => {
  const switched = [];
  const { rest, bridge } = setup({ bridge: { setPreset: async (sessionId, preset) => { switched.push({ sessionId, preset }); return { ok: true, preset }; } } });
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const { card } = rest.sent[0];
  const edits = card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((row) => row.actions)
    .find((element) => element.text.content === '📝 批准·工作区内修改');
  const click = await bridge.handleCardAction({ action: { value: { callback: edits.value.callback } } });
  assert.equal(click.reason, 'plan-approved');
  assert.deepEqual(await pending, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
  assert.deepEqual(switched, [{ sessionId: 'session-plan', preset: 'workspace-write' }]);
});

test('plan review: a failed gear switch still approves the plan', async () => {
  const { rest, bridge } = setup({ bridge: { setPreset: async () => ({ ok: false, error: 'no permissionPresets service' }) } });
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const { card } = rest.sent[0];
  const yolo = card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((row) => row.actions)
    .find((element) => element.text.content === '🚀 批准·完全权限');
  const click = await bridge.handleCardAction({ action: { value: { callback: yolo.value.callback } } });
  assert.equal(click.reason, 'plan-approved', 'the approval itself never depends on the gear');
  assert.equal(click.gear.ok, false, 'the gear outcome is reported honestly');
  assert.deepEqual(await pending, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
});

test('plan review: the 拒绝 button answers Keep planning as feedback', async () => {
  const { rest, bridge } = setup();
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const { card } = rest.sent[0];
  const deny = card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((row) => row.actions)
    .find((element) => element.text.content === '⛔ 拒绝（文字回复=反馈）');
  const click = await bridge.handleCardAction({ action: { value: { callback: deny.value.callback } } });
  assert.equal(click.reason, 'plan-rejected');
  const batch = await pending;
  assert.equal(batch.answers[0].selected[0], 'Keep planning');
});

test('approval: DSH text gear phrases (允许并完全权限 / 允许并工作区内修改) allow AND switch preset', async () => {
  const switched = [];
  const { bridge } = setup({
    bridge: {
      setPreset: async (sessionId, preset) => {
        switched.push({ sessionId, preset });
        return { ok: true, preset };
      },
    },
  });
  const pending1 = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  const res1 = await bridge.handleText({ chatId: 'oc_chat', text: '允许并完全权限' });
  assert.equal(res1.reason, 'allow-with-gear');
  assert.equal(res1.preset, 'danger-full-access');
  assert.equal(await pending1, 'allowed-once');

  const pending2 = bridge.onApproval({ ...approvalRequest(), callId: 'call-2' }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  const res2 = await bridge.handleText({ chatId: 'oc_chat', text: '允许并工作区内修改' });
  assert.equal(res2.reason, 'allow-with-gear');
  assert.equal(res2.preset, 'workspace-write');
  assert.equal(await pending2, 'allowed-once');

  assert.deepEqual(switched, [
    { sessionId: 'session-1', preset: 'danger-full-access' },
    { sessionId: 'session-1', preset: 'workspace-write' },
  ]);
});

test('plan review: 「批准并全自动」 in words approves AND switches', async () => {
  const switched = [];
  const { bridge } = setup({ bridge: { setPreset: async (sessionId, preset) => { switched.push({ sessionId, preset }); return { ok: true, preset }; } } });
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const approved = await bridge.handleText({ chatId: 'oc_chat', text: '批准并全自动' });
  assert.equal(approved.reason, 'plan-approved');
  assert.deepEqual(await pending, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
  assert.deepEqual(switched, [{ sessionId: 'session-plan', preset: 'danger-full-access' }]);
});

test('plan review: 「批准」 in words approves; other words are feedback', async () => {
  const { bridge } = setup();
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const approved = await bridge.handleText({ chatId: 'oc_chat', text: '批准' });
  assert.equal(approved.reason, 'plan-approved');
  assert.deepEqual(await pending, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
});

test('plan review: free text becomes Keep-planning feedback', async () => {
  const { bridge } = setup();
  const pending = bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const feedback = await bridge.handleText({ chatId: 'oc_chat', text: '第三章的测试计划再细化一下' });
  assert.equal(feedback.reason, 'plan-feedback');
  const batch = await pending;
  assert.equal(batch.answers[0].selected[0], 'Keep planning');
});

test('approval: the desktop keeps working and wins when it answers first', async () => {
  const { rest, bridge } = setup();
  const outcome = await bridge.onApproval(approvalRequest(), async () => 'allowed-once');
  assert.equal(outcome, 'allowed-once');
  // The card was still offered: the channel is additive, not exclusive.
  // (`sent` counts the card; a PATCH freezes it afterwards, so filter to cards.)
  const cards = rest.sent.filter((entry) => entry.card !== undefined && entry.kind !== 'patch');
  assert.equal(cards.length, 1);
});

test('approval: an unbound session is left entirely to the desktop', async () => {
  const { rest, bridge } = setup({ routing: fakeRouting({ chatId: null }) });
  const outcome = await bridge.onApproval(approvalRequest(), async () => 'rejected');
  assert.equal(outcome, 'rejected');
  assert.equal(rest.sent.length, 0);
});

test('approval: a desktop-started session falls back to the most recent chat', async () => {
  const { rest, bridge } = setup({ routing: fakeRouting({ chatId: null, fallbackChatId: 'oc_recent' }) });
  const pending = bridge.onApproval({ ...approvalRequest(), callId: 'call-9' }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rest.sent.length, 1);
  assert.equal(rest.sent[0].chatId, 'oc_recent');
  // The card says so, so the user knows why this chat received it.
  const note = rest.sent[0].card.elements.at(-1);
  assert.match(JSON.stringify(note), /最近交互/);
  await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-9', 'allow') } } });
  assert.equal(await pending, 'allowed-once');
});

test('approval: a failed card send falls back to the desktop instead of denying', async () => {
  const rest = fakeRest();
  rest.sendCard = async () => { throw new Error('network down'); };
  const bridge = createInteractionBridge({
    rest,
    routing: fakeRouting(),
    interactions: createInteractionManager({ now: () => 1000 }),
    logger: { warn() {}, info() {}, error() {} },
  });
  const outcome = await bridge.onApproval(approvalRequest(), async () => 'allowed-once');
  assert.equal(outcome, 'allowed-once');
});

test('approval: aborting the request answers cancelled', async () => {
  const { bridge } = setup();
  const controller = new AbortController();
  const pending = bridge.onApproval({ ...approvalRequest(), signal: controller.signal }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal(await pending, 'cancelled');
});

test('question: a single question submits as soon as the option is clicked', async () => {
  const { rest, bridge } = setup();
  const request = {
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-1' },
    questions: [{
      id: 'q1',
      question: '用哪个方案？',
      options: [{ label: '方案 A' }, { label: '方案 B' }],
    }],
  };
  const pending = bridge.onQuestions(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(rest.sent.length, 1);
  // v1's question card: the options are a numbered markdown list and the buttons carry
  // only the number (a wide label gets ellipsized exactly where it is being chosen).
  const buttons = rest.sent[0].card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
    .map((element) => element.value.callback);
  assert.equal(buttons.length, 2);

  const click = await bridge.handleCardAction({ action: { value: { callback: buttons[1] } } });
  assert.equal(click.reason, 'submitted');
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['方案 B'] }] });
  // v1's patch 33d: the settled card is PATCHed into a button-less result card, so a
  // stale click can never answer whatever is pending next. The freeze is fire-and-forget,
  // so give the PATCH a tick to land before asserting.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const patch = rest.sent.find((entry) => entry.kind === 'patch');
  assert.ok(patch, 'the answered card is frozen in place');
  assert.equal(patch.card.elements.some((element) => element.tag === 'action'), false, 'no buttons left');
});

test('question: the click result carries a collapsed card for the callback ACK', async () => {
  const { rest, bridge } = setup();
  const pending = bridge.onQuestions({
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-ack' },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }] }],
  }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  const callback = rest.sent[0].card.elements.find((element) => element.tag === 'action').actions[0].value.callback;

  const result = await bridge.handleCardAction({
    context: { open_chat_id: 'oc_chat', open_message_id: 'msg-1' },
    action: { value: { callback } },
  });

  assert.ok(result.card, 'the callback response carries the replacement card');
  assert.equal(result.card.header.title.content, '✅ 已提交');
  assert.equal(result.card.elements.some((element) => element.tag === 'action'), false);
  await pending;
});

test('question: the runtime is asked to freeze its progress card before the question is posted', async () => {
  const pauses = [];
  const { rest, bridge } = setup({
    bridge: {
      beforeCardPost: async (sessionId, kind) => { pauses.push([sessionId, kind]); },
    },
  });
  const pending = bridge.onQuestions({
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-pause' },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }] }],
  }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(pauses, [['session-1', 'question']]);
  assert.ok(rest.sent[0].card);
  assert.equal(rest.sent[0].card.config.update_multi, true);
  await bridge.handleCardAction({
    action: { value: { callback: rest.sent[0].card.elements.find((e) => e.tag === 'action').actions[0].value.callback } },
  });
  await pending;
});

test('question: a batch asks every question, then requires the summary submit', async () => {
  const { rest, bridge } = setup();
  const request = {
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-2' },
    questions: [
      { id: 'q1', question: '第一题', options: [{ label: '1-A' }, { label: '1-B' }] },
      { id: 'q2', question: '第二题', options: [{ label: '2-A' }] },
    ],
  };
  const pending = bridge.onQuestions(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const firstButtons = rest.sent[0].card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
    .map((element) => element.value.callback);
  const afterFirst = await bridge.handleCardAction({ action: { value: { callback: firstButtons[0] } } });
  assert.equal(afterFirst.reason, 'next-question');
  const cardsAfterFirst = rest.sent.filter((entry) => entry.kind === undefined && entry.card !== undefined);
  assert.equal(cardsAfterFirst.length, 2, 'the second question is asked');

  const secondButtons = cardsAfterFirst[1].card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
    .map((element) => element.value.callback);
  const afterSecond = await bridge.handleCardAction({ action: { value: { callback: secondButtons[0] } } });
  assert.equal(afterSecond.reason, 'awaiting-confirmation');

  const summary = rest.sent.filter((entry) => entry.kind === undefined && entry.card !== undefined).at(-1).card;
  const controls = summary.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
    .map((element) => element.value.callback);
  const submit = controls.find((callback) => callback.startsWith('ccbq:s:'));
  assert.ok(submit, 'the summary offers a submit button');

  const submitted = await bridge.handleCardAction({ action: { value: { callback: submit } } });
  assert.equal(submitted.reason, 'submitted');
  assert.deepEqual(await pending, {
    answers: [{ id: 'q1', selected: ['1-A'] }, { id: 'q2', selected: ['2-A'] }],
  });
});

test('question: free text answers the question on screen', async () => {
  const { bridge } = setup();
  const request = {
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-3' },
    questions: [{ id: 'q1', question: '目录？', options: [{ label: '/a' }] }],
  };
  const pending = bridge.onQuestions(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const answered = await bridge.handleText({ chatId: 'oc_chat', text: '/b' });
  assert.equal(answered.handled, true);
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['/b'] }] });
});

test('question: text from another chat is not treated as this answer', async () => {
  const { bridge } = setup();
  const request = {
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-4' },
    questions: [{ id: 'q1', question: '目录？', options: [{ label: '/a' }] }],
  };
  void bridge.onQuestions(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const answered = await bridge.handleText({ chatId: 'oc_other', text: '/b' });
  assert.equal(answered.handled, false);
});

// --- text answers are scoped to one Feishu topic ---------------------------
//
// Cards carry the root message of the topic they were sent into. A free-text reply
// from another topic in the same group used to match only by chat id, so 「允许」
// could approve a request the user was not looking at.

function routingBySession(roots) {
  return {
    resolveDeliveryForSession(sessionId) {
      return { chatId: 'oc_chat', topicId: roots[sessionId] ?? null, workspaceId: 'ws-1' };
    },
    bindings() { return []; },
  };
}

test('a text answer only settles a pending approval in its own topic', async () => {
  const { bridge } = setup({
    routing: routingBySession({ 'session-1': 'om_root_a', 'session-2': 'om_root_b' }),
  });
  const first = bridge.onApproval({ ...approvalRequest(), callId: 'call-a' }, desktopSilent);
  const second = bridge.onApproval({
    ...approvalRequest(), callId: 'call-b', agent: { session: { id: 'session-2' } },
  }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.pendingCount(), 2);

  const wrong = await bridge.handleText({
    chatId: 'oc_chat', text: '允许', threadId: 'omt_b', rootId: 'om_root_b', topicScoped: true,
  });
  assert.equal(wrong.handled, true);
  assert.equal(await second, 'allowed-once');
  assert.equal(bridge.pendingCount(), 1, 'only the request in the answering topic settled');

  const fromTimeline = await bridge.handleText({
    chatId: 'oc_chat', text: '允许', topicScoped: false,
  });
  assert.equal(fromTimeline.handled, false, 'a group-timeline message cannot answer a topic card');
  assert.equal(bridge.pendingCount(), 1);

  const right = await bridge.handleText({
    chatId: 'oc_chat', text: '允许', threadId: 'omt_a', rootId: 'om_root_a', topicScoped: true,
  });
  assert.equal(right.reason, 'allow');
  assert.equal(await first, 'allowed-once');
  void wrong;
});

test('the numbering menu counts only pending items in this topic and replies in it', async () => {
  const { bridge, rest } = setup({
    routing: routingBySession({
      'session-1': 'om_root_a', 'session-2': 'om_root_a', 'session-3': 'om_root_b',
    }),
  });
  const first = bridge.onApproval({ ...approvalRequest(), callId: 'call-a', toolName: 'Bash' }, desktopSilent);
  const second = bridge.onApproval({
    ...approvalRequest(), callId: 'call-b', toolName: 'Write', agent: { session: { id: 'session-2' } },
  }, desktopSilent);
  const other = bridge.onApproval({
    ...approvalRequest(), callId: 'call-c', toolName: 'Edit', agent: { session: { id: 'session-3' } },
  }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const menu = await bridge.handleText({
    chatId: 'oc_chat', text: '允许', threadId: 'omt_a', rootId: 'om_root_a', topicScoped: true,
  });
  assert.equal(menu.reason, 'needs-number');
  assert.match(menu.display, /2 个待回复/);
  assert.match(menu.display, /审批（Bash）/);
  assert.match(menu.display, /审批（Write）/);
  assert.doesNotMatch(menu.display, /审批（Edit）/);
  const notice = rest.sent.find((entry) => typeof entry.text === 'string' && entry.text.includes('个待回复'));
  assert.equal(notice.kind, 'reply');
  assert.equal(notice.rootId, 'om_root_a');
  assert.equal(notice.inThread, true, 'the ambiguity notice stays in the same topic');

  const picked = await bridge.handleText({
    chatId: 'oc_chat', text: '2 允许', threadId: 'omt_a', rootId: 'om_root_a', topicScoped: true,
  });
  assert.equal(picked.reason, 'allow');
  assert.equal(await second, 'allowed-once');
  assert.equal(bridge.pendingCount(), 2, 'first and the other topic are still waiting');
  void first;
  void other;
});

test('question: a callback from a previous batch is consumed, never applied', async () => {
  const { bridge } = setup();
  const request = {
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-5' },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }, { label: 'B' }] }],
  };
  void bridge.onQuestions(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const stale = await bridge.handleCardAction({
    action: { value: { callback: 'askq:v2:' + Buffer.from('q-call-old').toString('base64url') + ':0:1' } },
  });
  assert.equal(stale.handled, true);
  assert.equal(stale.reason, 'callback-mismatch');
});

test('question: a closed batch reports expired instead of answering', async () => {
  const { bridge } = setup();
  const request = {
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-6' },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }] }],
  };
  void bridge.onQuestions(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  bridge.clear();

  const click = await bridge.handleCardAction({
    action: { value: { callback: 'askq:v2:' + Buffer.from('q-call-6').toString('base64url') + ':0:1' } },
  });
  assert.equal(click.reason, 'expired');
});

test('question: the desktop answer wins when it arrives first', async () => {
  const { bridge } = setup();
  const batch = { answers: [{ id: 'q1', selected: ['桌面答案'] }] };
  const outcome = await bridge.onQuestions({
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-call-7' },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }] }],
  }, async () => batch);
  assert.deepEqual(outcome, batch);
});

test('question: no chat bound means the desktop owns it', async () => {
  const { rest, bridge } = setup({ routing: fakeRouting({ chatId: null }) });
  const batch = { answers: [{ id: 'q1', selected: ['A'] }] };
  const outcome = await bridge.onQuestions({
    agent: { session: { id: 'session-1' } },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }] }],
  }, async () => batch);
  assert.deepEqual(outcome, batch);
  assert.equal(rest.sent.length, 0);
});

test('question: disabled in settings leaves the desktop alone', async () => {
  const { rest, bridge } = setup({ bridge: { questionInFeishu: false } });
  const batch = { answers: [{ id: 'q1', selected: ['A'] }] };
  const outcome = await bridge.onQuestions({
    agent: { session: { id: 'session-1' } },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }] }],
  }, async () => batch);
  assert.deepEqual(outcome, batch);
  assert.equal(rest.sent.length, 0);
});

test('seams register without throwing and report which ones the host exposed', () => {
  const { bridge } = setup();
  const listeners = new Map();
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler);
    },
  };
  const registered = bridge.registerSeams(ctx);
  assert.deepEqual(registered, { approval: true, questions: true });
  assert.equal(typeof listeners.get('approval/request'), 'function');
  assert.equal(typeof listeners.get('user-questions/request'), 'function');
});

test('a host without the seam still loads the rest of the plugin', () => {
  const { bridge } = setup();
  const registered = bridge.registerSeams({});
  assert.deepEqual(registered, { approval: false, questions: false });
});

test('readCardAction accepts both the flat and the nested card envelopes', () => {
  const flat = readCardAction({ action: { value: { callback: 'ccap:a:zzz' } } });
  assert.equal(flat.callback, 'ccap:a:zzz');

  const nested = readCardAction({
    event: {
      operator: { open_id: 'ou_1' },
      action: { value: { callback: 'ccap:d:zzz' } },
      context: { open_chat_id: 'oc_9', open_message_id: 'om_9' },
    },
  });
  assert.equal(nested.callback, 'ccap:d:zzz');
  assert.equal(nested.chatId, 'oc_9');
  assert.equal(nested.openId, 'ou_1');
  assert.equal(readCardAction({}), null);
  assert.equal(readCardAction(null), null);
});

test('approval callbacks round-trip and reject malformed input', () => {
  const callback = approvalCallback('id:with:colons', 'deny');
  assert.deepEqual(parseApprovalCallback(callback), { decision: 'deny', requestId: 'id:with:colons' });
  assert.equal(parseApprovalCallback('askq:0:1'), null);
  // 'x' is now a real verb (回桌面·本次); the base64 payload is still validated.
  // An unknown verb is refused even when the payload happens to decode.
  assert.equal(parseApprovalCallback('ccap:q:zzz'), null);
  assert.deepEqual(parseApprovalCallback(approvalCallback('r', 'desktop')), { decision: 'desktop', requestId: 'r' });
  assert.deepEqual(parseApprovalCallback(approvalCallback('r', 'desktop-session')), { decision: 'desktop-session', requestId: 'r' });
  assert.equal(parseApprovalCallback('ccap:a:'), null);
});

test('batch control callbacks round-trip', () => {
  const controls = batchControls('batch-1', 2);
  // submit + the two 「回桌面」 controls + one re-answer per question.
  assert.equal(controls.length, 5);
  assert.deepEqual(parseBatchCallback(controls[0].callback), { action: 'submit', requestId: 'batch-1' });
  assert.deepEqual(parseBatchCallback(controls[1].callback), { action: 'desktop', requestId: 'batch-1' });
  assert.deepEqual(parseBatchCallback(controls[2].callback), { action: 'desktop-session', requestId: 'batch-1' });
  assert.deepEqual(parseBatchCallback(controls[3].callback), { action: 're-answer', requestId: 'batch-1', questionIndex: 0 });
  assert.deepEqual(parseBatchCallback(controls[4].callback), { action: 're-answer', requestId: 'batch-1', questionIndex: 1 });
  assert.equal(parseBatchCallback('ccbq:'), null);
  assert.equal(parseBatchCallback('nope'), null);
});

// --- 话题投递（2026-12-01：卡片应进话题，不是群时间线的引用） ------------------
//
// v1 的 `_post_message` 对 topic 目标固定带 `reply_in_thread: true`
// (claude_notify.py:2663-2666)。v2 的 `sendCardTo` 只调 `replyCard(rootId, card)` 不带
// 标志 ⟹ 消息落在群时间线、显示为对话题根消息的「引用」。

/** A routing stub whose session answers a TOPIC (root message) instead of a bare chat. */
function topicRouting() {
  return {
    resolveDeliveryForSession() {
      return { chatId: 'oc_topic', topicId: 'om_root', workspaceId: 'ws-1' };
    },
    bindings() { return []; },
  };
}

test('topic: the live Feishu turn wins over an older topic bound to the same session', async () => {
  const { bridge } = setup({
    routing: fakeRouting({ chatId: 'oc_old_chat' }),
    bridge: {
      activeDelivery: async () => ({
        chatId: 'oc_current_chat',
        rootId: 'om_current_root',
        workspaceId: 'ws-1',
      }),
    },
  });

  const target = await bridge.deliveryForSession('session-1', 'same session, new topic');
  assert.equal(target.chatId, 'oc_current_chat');
  assert.equal(target.rootId, 'om_current_root');
});

test('topic: an approval card is a reply INTO the topic (reply_in_thread), not a quote', async () => {
  const { rest, bridge } = setup({ routing: topicRouting() });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const card = rest.sent.find((entry) => entry.kind === 'reply-card' && entry.rootId === 'om_root');
  assert.ok(card !== undefined, 'the card is a reply to the topic root message');
  assert.equal(card.inThread, true, 'reply_in_thread: true — it lands INSIDE the topic');
  // Not a bare chat send: that is the timeline 「引用」 the user reported.
  assert.equal(rest.sent.some((entry) => entry.card !== undefined && entry.chatId === 'oc_topic' && entry.kind === undefined), false);
  void pending;
});

test('topic: the plain-text approval fallback is threaded too', async () => {
  const rest = {
    ...fakeRest(),
    // Card send fails so the plain-text fallback runs.
    async replyCard() { throw new Error('topic refused'); },
    async sendCard() { throw new Error('chat refused'); },
    async replyText(rootId, text, options = {}) {
      rest.sent.push({ kind: 'reply', rootId, text, inThread: options.inThread === true });
      return { messageId: 'om_fallback' };
    },
  };
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000 });
  const bridge = createInteractionBridge({ rest, routing: topicRouting(), interactions, now: () => 1000 });
  void bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const reply = rest.sent.find((entry) => entry.kind === 'reply' && entry.rootId === 'om_root');
  assert.ok(reply !== undefined, 'the fallback text is a reply to the topic root');
  assert.equal(reply.inThread, true);
});

// --- 桌面副本结算（2026-12-01：飞书回答后桌面弹窗不关） ------------------------
//
// gateway 只在远程客户端回答时取消投递；进程内 answerer 必须显式结算。

test('desktop copy: a Feishu allow closes the desktop\'s forwarded request', async () => {
  const closed = [];
  const { rest, bridge } = setup({
    bridge: { closeRemote: async (request, outcome) => { closed.push({ request, outcome }); return { ok: true, matched: 'approval/request' }; } },
  });
  const request = approvalRequest();
  const pending = bridge.onApproval(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const allow = rest.sent.find((entry) => entry.card !== undefined);
  const button = allow.card.elements.flatMap((row) => row.actions ?? [])
    .find((element) => element.text.content === '✅ 允许');
  await bridge.handleCardAction({ action: { value: { callback: button.value.callback } } });
  assert.equal(await pending, 'allowed-once');
  assert.equal(closed.length, 1, 'the desktop copy is settled exactly once');
  assert.equal(closed[0].request, request, 'matched by request identity');
  assert.equal(closed[0].outcome, 'allowed-once');
});

test('desktop copy: a desktop answer does NOT close anything, but freezes the Feishu card', async () => {
  const closed = [];
  const { rest, bridge } = setup({
    bridge: { closeRemote: async (request, outcome) => { closed.push({ request, outcome }); return { ok: true }; } },
  });
  const outcome = await bridge.onApproval(approvalRequest(), async () => 'allowed-once');
  assert.equal(outcome, 'allowed-once');
  assert.deepEqual(closed, [], 'the desktop answered — nothing to close');
  // v1 froze the card on `EventInteractionResolved`; the freeze is the missing half.
  const patch = rest.sent.find((entry) => entry.kind === 'patch');
  assert.ok(patch !== undefined, 'the Feishu card is frozen once the desktop answers');
  assert.match(patch.card.header.title.content, /已在桌面处理/);
});

test('desktop copy: a question batch settled from Feishu closes the desktop copy', async () => {
  const closed = [];
  const questionRequest = () => ({
    agent: { session: { id: 'session-q' } },
    wait: { callId: 'call-q' },
    questions: [{
      id: 'q1', question: 'Which file?', options: [{ label: 'a.js' }, { label: 'b.js' }],
    }],
  });
  const request = questionRequest();
  const { rest, bridge } = setup({
    bridge: { closeRemote: async (req, outcome) => { closed.push({ req, outcome }); return { ok: true }; } },
  });
  const pending = bridge.onQuestions(request, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const card = rest.sent.find((entry) => entry.card !== undefined);
  const button = card.card.elements.flatMap((row) => row.actions ?? [])
    .find((element) => element.text.content === '1');
  await bridge.handleCardAction({ action: { value: { callback: button.value.callback } } });
  const batch = await pending;
  assert.deepEqual(batch, { answers: [{ id: 'q1', selected: ['a.js'] }] });
  assert.equal(closed.length, 1, 'the question copy is settled');
  assert.equal(closed[0].req, request);
});

// --- 话题根消息的标题（2026-12-09：首次创建话题没有会话标题） -------------------
//
// `index.js` 注入的 `sessionTitle` 此前从未被 bridge 读取；DSH 的 session 对象本身没有
// title（标题是 projection），所以每次建话题都落到生成式回落「cc-work 会话 session-」。

/** A group router that records the title it was asked to head the topic with. */
function recordingRouter(rootId = 'om_root') {
  const calls = [];
  return {
    calls,
    enabled: () => true,
    async resolveChannel(request) {
      calls.push({ sessionId: request.sessionId, title: request.title, create: request.create });
      return { chatId: 'oc_topic', rootId, workspaceId: 'ws-1', path: 'D:\\work\\cc-work', source: 'topic' };
    },
  };
}

test('topic title: the session\'s real title reaches the topic root, not the generated heading', async () => {
  const router = recordingRouter();
  const { bridge } = setup({ bridge: { groupRouter: router, sessionTitle: async () => '修一下登录' } });
  void bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(router.calls.length >= 1, 'the router was consulted for a topic');
  assert.equal(router.calls[0].title, '修一下登录', 'the projection title is what heads the topic');
  assert.equal(router.calls[0].sessionId, 'session-1');
});

test('topic title: a question batch resolves the title the same way', async () => {
  const router = recordingRouter();
  const { bridge } = setup({ bridge: { groupRouter: router, sessionTitle: async (id) => (id === 'session-plan' ? '重构进度卡' : '') } });
  void bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(router.calls[0].title, '重构进度卡');
});

test('topic title: an untitled session falls back to the request, then to the generated heading', async () => {
  // `sessionTitle` answers '' (a session the host has not titled yet) and the request
  // object carries no title either: the router must be given '' and generate one,
  // rather than throwing or blocking the card.
  const router = recordingRouter();
  const { bridge } = setup({ bridge: { groupRouter: router, sessionTitle: async () => '' } });
  void bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(router.calls[0].title, '', 'empty is handed over honestly; group-router generates the heading');
});

test('topic title: a request that carries its own title is used when the projection has none', async () => {
  const router = recordingRouter();
  const { bridge } = setup({ bridge: { groupRouter: router, sessionTitle: async () => '' } });
  void bridge.onApproval({ ...approvalRequest(), agent: { session: { id: 'session-1', title: '来自请求的标题' } } }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(router.calls[0].title, '来自请求的标题');
});

test('topic title: a failing title lookup never blocks the approval', async () => {
  const router = recordingRouter();
  const { bridge } = setup({ bridge: { groupRouter: router, sessionTitle: async () => { throw new Error('session/list refused'); } } });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(router.calls[0].title, '', 'the lookup failed, the card still went out');
  void pending;
});

// --- 计划卡去重（2026-12-09：已经发了 md 文件，卡内不要再重复计划文字） -------

/** A rest stub whose file path works, so the plan card can rely on the attachment. */
function restWithPlanFile() {
  const rest = fakeRest();
  rest.uploads = [];
  rest.files = [];
  rest.uploadFile = async (bytes, filename, type) => { rest.uploads.push({ filename, type, size: bytes.length }); return 'file_key_1'; };
  rest.replyFile = async (rootId, fileKey, options = {}) => { rest.files.push({ via: 'reply', rootId, fileKey, inThread: options.inThread === true }); return { messageId: 'om_file' }; };
  rest.sendFileMessage = async (chatId, fileKey) => { rest.files.push({ via: 'chat', chatId, fileKey }); return { messageId: 'om_file' }; };
  return rest;
}

test('plan card: with the .md delivered the body points at the file and omits the plan text', async () => {
  const rest = restWithPlanFile();
  const router = recordingRouter();
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000 });
  const traces = [];
  const bridge = createInteractionBridge({
    rest,
    interactions,
    routing: fakeRouting(),
    groupRouter: router,
    now: () => 1000,
    trace: (phase, fields) => traces.push({ phase, fields }),
  });
  void bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  // The file went out first, inside the topic (v1 PATCH 38 ordering).
  assert.equal(rest.files.length, 1, 'the plan .md was delivered');
  assert.equal(rest.files[0].via, 'reply');
  assert.equal(rest.files[0].inThread, true);
  assert.match(rest.uploads[0].filename, /^计划_.*\.md$/);

  const card = rest.sent.find((entry) => entry.kind === 'reply-card');
  assert.ok(card !== undefined, 'the approval card follows the file');
  const body = JSON.stringify(card.card);
  assert.match(body, /计划全文见本话题里的附件/, 'the card points at the attachment');
  assert.doesNotMatch(body, /拆分 flush 与 finalize/, 'the plan text is NOT repeated in the card');
  // The buttons are the point of the card; they must all still be there.
  const labels = card.card.elements.filter((element) => element.tag === 'action').flatMap((row) => row.actions.map((a) => a.text.content));
  assert.deepEqual(labels, ['✅ 批准·手动', '📝 批准·工作区内修改', '🚀 批准·完全权限', '🔕 免打扰·本次', '🔕 免打扰·本会话', '⛔ 拒绝（文字回复=反馈）']);
  assert.equal(traces.find((entry) => entry.phase === 'plan-file')?.fields.ok, true);
});

test('plan card: when the .md cannot be delivered the plan text stays in the card', async () => {
  const rest = restWithPlanFile();
  rest.uploadFile = async () => { throw new Error('upload refused'); };
  const traces = [];
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000 });
  const bridge = createInteractionBridge({
    rest,
    interactions,
    routing: fakeRouting(),
    groupRouter: recordingRouter(),
    now: () => 1000,
    trace: (phase, fields) => traces.push({ phase, fields }),
  });
  void bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(rest.files.length, 0, 'no file reached the chat');
  const card = rest.sent.find((entry) => entry.kind === 'reply-card');
  assert.match(JSON.stringify(card.card), /拆分 flush 与 finalize/, 'a lost plan is worse than a repeated one');
  assert.equal(traces.find((entry) => entry.phase === 'plan-file')?.fields.ok, false);
});

test('plan card: an upload that returns no key counts as not delivered', async () => {
  const rest = restWithPlanFile();
  rest.uploadFile = async () => '';
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000 });
  const bridge = createInteractionBridge({ rest, interactions, routing: fakeRouting(), groupRouter: recordingRouter(), now: () => 1000 });
  void bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rest.files.length, 0);
  const card = rest.sent.find((entry) => entry.kind === 'reply-card');
  assert.match(JSON.stringify(card.card), /拆分 flush 与 finalize/);
});

test('plan card: without a topic root the file still goes to the chat and still replaces the text', async () => {
  const rest = restWithPlanFile();
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000 });
  const bridge = createInteractionBridge({
    rest,
    interactions,
    routing: fakeRouting(),
    // No group router: `resolveTarget` yields the plain chat binding (rootId null).
    now: () => 1000,
  });
  void bridge.onQuestions(planReviewRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rest.files.length, 1);
  assert.equal(rest.files[0].via, 'chat', 'no topic to thread into, so the file is posted to the chat');
  const card = rest.sent.find((entry) => entry.card !== undefined);
  assert.match(JSON.stringify(card.card), /计划全文见本话题里的附件/);
});

// --- regressions: every interactive card is retired -------------------------

test('multi-question batch freezes the first card, the second card and the summary', async () => {
  const { rest, bridge } = setup();
  const pending = bridge.onQuestions({
    agent: { session: { id: 'session-1' } },
    wait: { callId: 'q-multi' },
    questions: [
      { id: 'q1', question: '第一题', options: [{ label: '1-A' }] },
      { id: 'q2', question: '第二题', options: [{ label: '2-A' }] },
    ],
  }, desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  const cardEntries = () => rest.sent.filter((entry) => entry.kind === undefined && entry.card !== undefined);
  const buttonsOf = (entry) => entry.card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
    .map((element) => element.value.callback);
  const firstButtons = buttonsOf(cardEntries()[0]);
  await bridge.handleCardAction({ action: { value: { callback: firstButtons[0] } } });
  assert.equal(cardEntries().length, 2);
  let patches = rest.sent.filter((entry) => entry.kind === 'patch');
  assert.equal(patches.length, 1, 'the first question card is folded before asking the next');
  assert.equal(patches[0].card.elements.some((element) => element.tag === 'action'), false);
  assert.match(JSON.stringify(patches[0].card), /已作答/);

  const secondButtons = buttonsOf(cardEntries()[1]);
  await bridge.handleCardAction({ action: { value: { callback: secondButtons[0] } } });
  patches = rest.sent.filter((entry) => entry.kind === 'patch');
  assert.equal(patches.length, 2, 'the last question card folds when the summary appears');
  assert.equal(patches[1].card.elements.some((element) => element.tag === 'action'), false);

  const summary = cardEntries().at(-1);
  const submit = buttonsOf(summary).find((callback) => callback.startsWith('ccbq:s:'));
  await bridge.handleCardAction({ action: { value: { callback: submit } } });
  patches = rest.sent.filter((entry) => entry.kind === 'patch');
  assert.equal(patches.length, 3, 'submitting also folds the summary card');
  assert.equal(patches[2].messageId, 'msg-5');
  assert.match(JSON.stringify(patches[2].card), /已提交/);
  assert.equal(patches.every((entry) => entry.card.elements.some((element) => element.tag === 'action') === false), true);
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['1-A'] }, { id: 'q2', selected: ['2-A'] }] });
});

test('a transient PATCH failure is retried before the click outcome is reported', async () => {
  const { rest, bridge } = setup();
  let failures = 1;
  const original = rest.updateCard;
  rest.updateCard = async (messageId, card) => {
    if (failures > 0) { failures -= 1; throw new Error('temporarily unavailable'); }
    return original(messageId, card);
  };
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  const allow = rest.sent[0].card.elements
    .filter((element) => element.tag === 'action').flatMap((element) => element.actions)
    .find((button) => /允许$/.test(button.text.content));
  const outcome = await bridge.handleCardAction({ action: { value: { callback: allow.value.callback } } });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.reason, 'allow');
  assert.equal(await pending, 'allowed-once');
  assert.equal(failures, 0, 'the failed update was actually attempted again');
  const patch = rest.sent.find((entry) => entry.kind === 'patch');
  assert.ok(patch, 'the answer is not reported until the result card was written');
  assert.match(JSON.stringify(patch.card), /已允许/);
  assert.doesNotMatch(JSON.stringify(patch.card), /ccap:/);
});

test('clearing the bridge folds outstanding cards and hands pending requests back to the desktop', async () => {
  const { rest, bridge } = setup();
  let resolveDesktop;
  const desktop = new Promise((resolve) => { resolveDesktop = resolve; });
  const pending = bridge.onApproval(approvalRequest(), () => desktop);
  await new Promise((resolve) => setImmediate(resolve));
  await bridge.clear();
  assert.equal(bridge.pendingCount(), 0);
  resolveDesktop('allowed-once');
  assert.equal(await pending, 'allowed-once', 'the desktop answerer can finish the request');
  const patch = rest.sent.find((entry) => entry.kind === 'patch');
  assert.ok(patch, 'the old card is rewritten instead of staying clickable');
  assert.match(JSON.stringify(patch.card), /连接已重置/);
  assert.equal(patch.card.elements.some((element) => element.tag === 'action'), false);
});
