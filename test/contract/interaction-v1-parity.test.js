/**
 * The parts of the bridge that v1 had and v2 shipped without:
 *
 *  - cards posted **into a session topic** (`replyCard`) instead of the group timeline;
 *  - a card that cannot be rendered **falls back to plain text** (v1 patch 10) so the
 *    request is still visible and answerable in Feishu;
 *  - 「🖥️ 回桌面·本次 / 本会话」 (v1 patch 33a), with the 24 h session suppression;
 *  - the answered card is **rewritten in place** (v1 patch 33d), so a stale click cannot
 *    answer the next request;
 *  - 「等待你操作」 reminder (v1 patch 21).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createInteractionBridge } from '../../src/host/interaction/bridge.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { approvalCallback } from '../../src/host/interaction/callback.js';
import { DESKTOP_SESSION_TTL_MS } from '../../src/host/storage/state.js';

function fakeRest(options = {}) {
  const sent = [];
  let counter = 0;
  const rest = {
    sent,
    async sendCard(chatId, card) {
      if (options.cardError !== undefined) throw new Error(options.cardError);
      counter += 1;
      sent.push({ kind: 'card', chatId, card });
      return { messageId: `msg-${counter}` };
    },
    async replyCard(rootId, card) {
      if (options.replyError !== undefined) throw new Error(options.replyError);
      counter += 1;
      sent.push({ kind: 'topic-card', rootId, card });
      return { messageId: `msg-${counter}` };
    },
    async sendText(chatId, text) {
      if (options.textError !== undefined) throw new Error(options.textError);
      counter += 1;
      sent.push({ kind: 'text', chatId, text });
      return { messageId: `msg-${counter}` };
    },
    async updateCard(messageId, card) {
      sent.push({ kind: 'patch', messageId, card });
      return undefined;
    },
    async urgent() {},
  };
  return rest;
}

function fakeStateStore() {
  return {
    state: { desktopSessions: {}, groupCache: {}, topicRoots: {}, badChats: {} },
    saved: 0,
    scheduleSave() { this.saved += 1; },
  };
}

function setup(options = {}) {
  const rest = options.rest ?? fakeRest(options.restOptions);
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000 });
  const stateStore = options.stateStore ?? fakeStateStore();
  const bridge = createInteractionBridge({
    rest,
    routing: {
      resolveDeliveryForSession: () => ({ chatId: 'oc_chat', topicId: null, workspaceId: 'ws-1' }),
      bindings: () => [],
    },
    interactions,
    stateStore,
    now: () => 1000,
    ...options.bridge,
  });
  return { rest, interactions, bridge, stateStore };
}

const approvalRequest = () => ({
  agent: { session: { id: 'session-1' } },
  toolName: 'Bash',
  callId: 'call-1',
  reason: 'needs to run `npm test`',
  signal: undefined,
});
const desktopSilent = () => new Promise(() => {});
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a card goes into the session topic when the resolver provides one', async () => {
  const groupRouter = {
    resolveChannel: async () => ({ chatId: 'oc_chat', rootId: 'om_root', workspaceId: 'ws-1', source: 'topic' }),
  };
  const { rest, bridge } = setup({ bridge: { groupRouter } });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await tick();

  assert.equal(rest.sent[0].kind, 'topic-card', 'v1: cards live in the session topic');
  assert.equal(rest.sent[0].rootId, 'om_root');
  await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-1', 'deny') } } });
  assert.equal(await pending, 'rejected');
});

test('a topic post that fails falls back to the chat timeline', async () => {
  const groupRouter = {
    resolveChannel: async () => ({ chatId: 'oc_chat', rootId: 'om_root', workspaceId: 'ws-1', source: 'topic' }),
  };
  const { rest, bridge } = setup({ bridge: { groupRouter }, restOptions: { replyError: 'thread not found' } });
  void bridge.onApproval(approvalRequest(), desktopSilent);
  await tick();
  assert.equal(rest.sent[0].kind, 'card', 'the card still arrives');
  assert.equal(rest.sent[0].chatId, 'oc_chat');
});

test('a card that cannot be posted becomes plain text, and text still answers it', async () => {
  const { rest, bridge } = setup({ restOptions: { cardError: 'no card permission' } });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await tick();

  assert.equal(rest.sent[0].kind, 'text', 'v1 patch 10: the request is still readable');
  assert.match(rest.sent[0].text, /工具待授权/);
  assert.match(rest.sent[0].text, /允许/);

  const answered = await bridge.handleText({ chatId: 'oc_chat', text: '允许' });
  assert.equal(answered.handled, true);
  assert.equal(await pending, 'allowed-once', 'a plain-text approval is a real answer');
});

test('answering a card rewrites it, so a stale click has nothing to click', async () => {
  const { rest, bridge } = setup();
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await tick();
  const cardMessageId = 'msg-1';

  await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-1', 'allow') } } });
  assert.equal(await pending, 'allowed-once');

  const patch = rest.sent.find((entry) => entry.kind === 'patch');
  assert.ok(patch !== undefined, 'the card is replaced');
  assert.equal(patch.messageId, cardMessageId);
  assert.match(JSON.stringify(patch.card), /已允许/);
  assert.doesNotMatch(JSON.stringify(patch.card), /ccap:/, 'and the buttons are gone');
});

/** A desktop answerer the test resolves by hand, so the card stays pending until then. */
function deferredDesktop() {
  const state = { calls: 0, resolve: null };
  state.answer = () => new Promise((resolve) => {
    state.calls += 1;
    state.resolve = resolve;
  });
  return state;
}

test('回桌面·本次 lets the desktop answer and writes no suppression', async () => {
  const desktop = deferredDesktop();
  const { bridge, stateStore } = setup();
  const pending = bridge.onApproval(approvalRequest(), desktop.answer);
  await tick();

  const handled = await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-1', 'desktop') } } });
  assert.equal(handled.reason, 'desktop');
  desktop.resolve('rejected');
  assert.equal(await pending, 'rejected', 'the desktop answer is returned unchanged');
  assert.equal(desktop.calls, 1, 'and next() is not called twice');
  assert.deepEqual(stateStore.state.desktopSessions, {});
});

test('回桌面·本会话 keeps that session off Feishu for 24h', async () => {
  const desktop = deferredDesktop();
  const { bridge, stateStore } = setup();
  const pending = bridge.onApproval(approvalRequest(), desktop.answer);
  await tick();

  await bridge.handleCardAction({ action: { value: { callback: approvalCallback('call-1', 'desktop-session') } } });
  desktop.resolve('cancelled');
  assert.equal(await pending, 'cancelled');

  const entry = stateStore.state.desktopSessions['session-1'];
  assert.ok(entry !== undefined);
  assert.equal(entry.until, 1000 + DESKTOP_SESSION_TTL_MS);
  assert.equal(stateStore.saved > 0, true, 'the suppression is persisted');
  assert.equal(bridge.desktopSuppressed('session-1'), true);

  // A suppressed session is invisible to the bridge: nothing is posted at all.
  const cardsBefore = bridge.pendingCount();
  assert.equal(await bridge.onApproval({ ...approvalRequest(), callId: 'call-2' }, () => Promise.resolve('rejected')), 'rejected');
  assert.equal(bridge.pendingCount(), cardsBefore, 'no waiting entry, because no card was sent');
});

test('a suppressed session resolves to no chat target, which is what the notice path checks', async () => {
  const { bridge, stateStore } = setup();
  stateStore.state.desktopSessions['session-1'] = { until: 2000, reason: 'user asked' };
  assert.equal(await bridge.deliveryForSession('session-1'), null);
  // The suppression expires on its own.
  stateStore.state.desktopSessions['session-1'] = { until: 999, reason: 'user asked' };
  assert.deepEqual(await bridge.deliveryForSession('session-1'), {
    chatId: 'oc_chat', rootId: null, workspaceId: 'ws-1',
  });
});

test('no timed 「还在等你操作」 reminder exists; the wait is stated on the card', async (t) => {
  // The ⏳ timer was a v2 invention — v1 (claude_notify.py) never sent one, and the
  // user asked for its removal (2026-11-16 round). The wait is stated ONCE, as static
  // wording on the card itself (v1's wait_text_suffix).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rest, bridge } = setup({ bridge: { remindAfterMs: 300_000 } });
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await tick();

  t.mock.timers.tick(600_000);
  await tick();
  assert.equal(
    rest.sent.filter((entry) => entry.kind === 'text' && /还在等你操作/.test(entry.text ?? '')).length,
    0,
    'v1 never reminded on a timer; no such message may appear',
  );
  const cardTexts = rest.sent.filter((entry) => entry.card !== undefined)
    .map((entry) => JSON.stringify(entry.card));
  assert.ok(cardTexts.some((text) => /秒内不回复则回电脑屏幕处理/.test(text)), 'v1\'s static wait wording is on the card');
  void pending;
});

test('the batch summary offers the two 回桌面 controls', async () => {
  const { bridge, interactions, rest } = setup();
  const request = {
    agent: { session: { id: 'session-1' } },
    callId: 'batch-1',
    questions: [
      { id: 'q1', question: '用哪个方案？', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '要不要测试？', options: [{ label: '要' }, { label: '不要' }] },
    ],
  };
  const pending = bridge.onQuestions(request, desktopSilent);
  await tick();
  assert.ok(interactions.current() !== null);

  // Answer both questions by index, which triggers the summary card.
  for (const [index, value] of [[0, 1], [1, 2]]) {
    const callback = interactions.questionButtons(index)[value - 1].callback;
    await bridge.handleCardAction({ action: { value: { callback } } });
    await tick();
  }
  const summary = rest.sent.filter((entry) => entry.kind === 'card').at(-1);
  const callbacks = JSON.stringify(summary.card);
  assert.match(callbacks, /ccbq:x:/, '回桌面·本次');
  assert.match(callbacks, /ccbq:xs:/, '回桌面·本会话');
  assert.ok(pending !== undefined);
  bridge.clear();
});
