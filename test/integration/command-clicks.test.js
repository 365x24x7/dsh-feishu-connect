/**
 * Clicking a command card must do exactly what typing the command does.
 *
 * v1's cards carried `act:/switch 2` for this reason, and the danger of getting it wrong is
 * not cosmetic: a `#2` button that switches to a different session than `/switch 2` would be
 * a bug nobody could reproduce from the chat.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createRuntime } from '../../src/host/runtime.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { cardCallbacks, cardText } from '../support/card-text.js';

const SESSIONS = [
  { id: 'session-aaaa1111', title: 'thesis', dir: 'D:/work/writing', updated: 2, blank: false, subagent: false },
  { id: 'session-bbbb2222', title: 'cc-work', dir: 'D:/work/cc-work', updated: 1, blank: false, subagent: false },
];

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: `om_${sent.length}` }; },
    async replyText(messageId, text, options = {}) {
      sent.push({ kind: 'reply', messageId, text, inThread: options?.inThread === true });
      return { messageId: `om_${sent.length}` };
    },
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: `om_${sent.length}` }; },
    async replyCard(messageId, card, options = {}) {
      sent.push({ kind: 'reply-card', messageId, card, inThread: options?.inThread === true });
      return { messageId: `om_${sent.length}` };
    },
    async updateCard(messageId, card) { sent.push({ kind: 'patch', messageId, card }); },
    async urgent() {},
    async uploadFile() { return 'k'; },
    async sendFileMessage() { return { messageId: 'om_f' }; },
    async uploadImage() { return 'k'; },
    async sendImageMessage() { return { messageId: 'om_i' }; },
    texts() { return sent.filter((entry) => entry.kind === 'text' || entry.kind === 'reply').map((entry) => entry.text); },
    lastMessage() {
      for (let index = sent.length - 1; index >= 0; index -= 1) {
        const entry = sent[index];
        if (entry.card !== undefined) return cardText(entry.card);
        if (typeof entry.text === 'string') return entry.text;
      }
      return '';
    },
  };
}

function fakeSessions() {
  const calls = [];
  const handlers = new Map();
  return {
    calls,
    async listSessions() { return SESSIONS; },
    async resolveWorkspace(path) { return `dir:${path}`; },
    async createSession() { return { sessionId: 'session-new', grouped: true }; },
    async followSession(sessionId, h) { handlers.set(sessionId, h); return { close() {} }; },
    unfollowSession() {},
    isFollowing(sessionId) { return handlers.has(sessionId); },
    async sendInput() {},
    async cancelSession() {},
    async modelCatalog() {
      return [
        { provider: 'deepseek', model: 'v4', efforts: ['low', 'high'] },
        { provider: 'deepseek', model: 'v4-pro', efforts: [] },
      ];
    },
    async selectModel(sessionId, selection) { calls.push({ method: 'selectModel', sessionId, selection }); },
    async rename() {},
    async search() { return { items: [] }; },
    async listWorkspaces() {
      return [
        { id: 'dir:D:/work/cc-work', path: 'D:/work/cc-work' },
        { id: 'dir:D:/work/writing', path: 'D:/work/writing' },
      ];
    },
    closeAll() {},
  };
}

function harness() {
  const rest = fakeRest();
  const sessions = fakeSessions();
  const routing = createRoutingStore({});
  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }) },
    interactions: { current: () => null, currentQuestionIndex: () => 0, answer: () => ({ accepted: false }) },
    progress: { create: (sessionId, title) => ({ sessionId, title }), apply: () => false, render: () => ({}), takeDirty: () => false },
    notifyOnComplete: false,
    behaviour: { groupOnly: false },
    logger: { info() {}, warn() {}, error() {} },
  });
  return { runtime, rest, sessions, routing };
}

/** One inbound Feishu message envelope, as the WS bridge delivers it. */
function message(text, chatId = 'chat-1') {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: 'ou_me' } },
      message: {
        message_id: `om_in_${Math.random().toString(16).slice(2, 8)}`,
        chat_id: chatId,
        chat_type: 'group',
        thread_id: '',
        content: JSON.stringify({ text }),
      },
    },
  };
}

/** A Feishu card-action payload, as the WS bridge delivers it. */
function click(callback, chatId = 'chat-1') {
  return {
    operator: { open_id: 'ou_me' },
    open_chat_id: chatId,
    open_message_id: 'om_card_source',
    action: { value: { callback } },
  };
}

/** A legacy `select_static` callback: the chosen option arrives in `action.option`. */
function selectClick(option, chatId = 'chat-1') {
  return {
    operator: { open_id: 'ou_me' },
    open_chat_id: chatId,
    open_message_id: 'om_card_source',
    action: { option, tag: 'select_static' },
  };
}

test('a #2 button switches to the second session, exactly like /switch 2', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/list'));
  const listCard = rest.sent.at(-1).card;
  assert.match(cardText(listCard), /DSH 会话列表 \(2\)/);

  // Click what the card actually carries: a test that hard-codes the callback cannot see
  // the card pointing at the wrong row.
  const callbacks = cardCallbacks(listCard);
  const second = callbacks[1];
  assert.equal(second, 'act:/switch 2');
  const result = await runtime.handleCardAction(click(second));
  assert.equal(result.handled, true);
  assert.equal(result.kind, 'command');
  assert.equal(result.command, '/switch 2');
  assert.match(rest.lastMessage(), /已切换到 cc-work/);
  assert.equal(sessions.calls.filter((call) => call.method === 'selectModel').length, 0, 'switch does not touch the model');
  assert.equal(runtime.conversation('chat-1', null).sessionId, SESSIONS[1].id);
});

test('a nav button pages the list instead of switching anything', async () => {
  const { runtime, rest } = harness();
  const many = Array.from({ length: 12 }, (_, index) => ({
    id: `session-${index}`,
    title: `s${index + 1}`,
    dir: '',
    updated: 0,
    blank: false,
    subagent: false,
  }));
  const runtimeWithMany = createRuntime({
    rest,
    sessions: { ...fakeSessions(), listSessions: async () => many },
    routing: createRoutingStore({}),
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }) },
    interactions: { current: () => null },
    progress: { create: () => ({}), apply: () => false, render: () => ({}), takeDirty: () => false },
    notifyOnComplete: false,
    behaviour: { groupOnly: false },
    logger: { info() {}, warn() {}, error() {} },
  });
  await runtimeWithMany.handleInbound(message('/list'));
  assert.match(rest.lastMessage(), /第 1\/2 页/);

  await runtimeWithMany.handleCardAction(click('nav:/list 2'));
  assert.match(rest.lastMessage(), /第 2\/2 页/);
  const entry = runtimeWithMany.conversation('chat-1', null);
  assert.equal(entry.sessionId, '', 'paging must not attach a session');
});

test('the model dropdown switches the session', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/switch 1'));
  const result = await runtime.handleCardAction(selectClick('act:/model 2'));

  assert.equal(result.handled, true);
  assert.equal(result.kind, 'command');
  const call = sessions.calls.find((entry) => entry.method === 'selectModel');
  assert.ok(call !== undefined, 'selectModel was called');
  assert.equal(call.selection.model, 'v4-pro');
  assert.match(rest.lastMessage(), /v4-pro/);
});

test('a legacy dropdown inside the real event envelope also runs its command', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/switch 1'));
  const result = await runtime.handleCardAction({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_me' },
      action: { option: 'act:/model 1', tag: 'select_static' },
      context: { open_chat_id: 'chat-1', open_message_id: 'om_card_source', open_thread_id: '' },
    },
  });
  assert.equal(result.kind, 'command');
  assert.equal(sessions.calls.find((entry) => entry.method === 'selectModel')?.selection.model, 'v4');
  assert.match(rest.lastMessage(), /v4/);
});

test('a non-command select option never falls through to the question/approval answer path', async () => {
  const rest = fakeRest();
  let asked = false;
  const runtime = createRuntime({
    rest,
    sessions: fakeSessions(),
    routing: createRoutingStore({}),
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }) },
    interactions: {
      current: () => { asked = true; return { requestId: 'r1' }; },
      currentQuestionIndex: () => 0,
      answer: () => ({ accepted: true, display: 'allowed' }),
    },
    progress: { create: () => ({}), apply: () => false, render: () => ({}), takeDirty: () => false },
    notifyOnComplete: false,
    behaviour: { groupOnly: false },
    logger: { info() {}, warn() {}, error() {} },
  });
  const result = await runtime.handleCardAction(selectClick('允许'));
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'no-callback');
  assert.equal(asked, false, 'the interaction manager is not consulted for an arbitrary option');
  assert.equal(rest.sent.length, 0, 'and nothing is sent as an answer');
});

test('a button cannot run a command outside the whitelist', async () => {
  const { runtime, rest, routing } = harness();
  await runtime.handleInbound(message('/bind 1'));
  assert.ok(routing.resolve('chat-1', null) !== null, 'the chat is bound');

  const before = rest.sent.length;
  const result = await runtime.handleCardAction(click('act:/unbind'));
  // Not a command callback at all (the whitelist refuses it), and there is no approval
  // pending, so it is treated as a stale card — but the binding must still be there.
  assert.notEqual(result.kind, 'command');
  assert.ok(routing.resolve('chat-1', null) !== null, 'the binding survived the click');
  assert.equal(rest.sent.length, before + 1, 'a stale card gets one explanation, nothing else');
});

test('a command without a chat id is refused instead of throwing', async () => {
  const { runtime } = harness();
  const result = await runtime.handleCardAction({
    action: { value: { callback: 'act:/list' } },
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'no-chat');
});

test('a command button clicked in Feishu\'s real `card.action.trigger` envelope runs the command', async () => {
  // 2026-11-30: the platform nests the click under `event.{action,operator,context}`;
  // this file's `click()` helper is the flat shape. Without normalisation at the entry
  // the command path found no chat id (`no-chat`) for every real click.
  const { runtime, rest } = harness();
  const result = await runtime.handleCardAction({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_me' },
      action: { value: { callback: 'act:/list' }, tag: 'button' },
      context: { open_chat_id: 'chat-1', open_message_id: 'om_card_source', open_thread_id: '' },
    },
  });
  assert.equal(result.handled, true);
  assert.equal(result.kind, 'command');
  assert.equal(result.command, '/list');
  assert.match(rest.lastMessage(), /DSH 会话列表 \(2\)/);
});
