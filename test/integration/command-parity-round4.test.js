/**
 * The v1 command contract, end to end through the runtime.
 *
 * Every case here is a v1 behaviour that v2 answered differently: `/stop` that did not stop,
 * `/new <title>` that dropped the title, `/history` that did not exist, `/delete` that was
 * declared impossible while `workspace/archiveSession` was available all along.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createRuntime } from '../../src/host/runtime.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { cardCallbacks, cardText } from '../support/card-text.js';

const SESSIONS = [
  { id: 'session-aaaa1111', title: '论文第三章', dir: 'D:/work/writing', updated: 2, blank: false, subagent: false },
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

function fakeSessions(options = {}) {
  const calls = [];
  const handlers = new Map();
  let nextId = 0;
  return {
    calls,
    async listSessions() { return options.sessions ?? SESSIONS; },
    async resolveWorkspace(path) { return `dir:${path}`; },
    async createSession(request = {}) {
      calls.push({ method: 'create', request });
      nextId += 1;
      return { sessionId: `session-new-${nextId}`, grouped: true };
    },
    async renameSession(sessionId, title) {
      calls.push({ method: 'rename', sessionId, title });
      if (options.renameThrows === true) throw new Error('title rejected');
    },
    async followSession(sessionId, h) { handlers.set(sessionId, h); return { close() {} }; },
    unfollowSession() { return true; },
    isFollowing(sessionId) { return handlers.has(sessionId); },
    async sendInput(sessionId, text) { calls.push({ method: 'sendInput', sessionId, text }); },
    async cancelSession(sessionId) { calls.push({ method: 'cancel', sessionId }); },
    async modelCatalog() {
      return [
        { provider: 'deepseek', model: 'v4', efforts: ['low', 'high'] },
        { provider: 'deepseek', model: 'v4-pro', efforts: [] },
      ];
    },
    async selectModel(sessionId, selection) { calls.push({ method: 'selectModel', sessionId, selection }); },
    async pageMessages(sessionId, maxMessages) {
      calls.push({ method: 'page', sessionId, maxMessages });
      if (options.pageThrows === true) throw new Error('no history on this host');
      return [
        { type: 'user/message', data: { content: [{ type: 'text', text: '把第三章改一下' }] } },
        { type: 'assistant/message', data: { content: [{ type: 'text', text: '好的，先看结构。' }] } },
      ];
    },
    async archiveSession(sessionId) {
      calls.push({ method: 'archive', sessionId });
      if (options.archiveThrows === true) throw new Error('workspace/session-active: session is running');
      return { archivedSessionIds: [sessionId] };
    },
    async search() { return { items: [] }; },
    async listWorkspaces() { return [{ id: 'dir:D:/work/cc-work', path: 'D:/work/cc-work' }]; },
    closeAll() {},
  };
}

function harness(options = {}) {
  const rest = fakeRest();
  const sessions = fakeSessions(options);
  const routing = createRoutingStore({});
  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }), shouldSuppressPush: async () => false },
    interactions: { current: () => null, currentQuestionIndex: () => 0, answer: () => ({ accepted: false }) },
    progress: {
      create: (sessionId, title) => ({ sessionId, title }),
      apply: () => false,
      render: () => ({}),
      takeDirty: () => false,
      cancel: (card) => card,
    },
    notifyOnComplete: false,
    behaviour: { groupOnly: false, ...(options.behaviour ?? {}) },
    logger: { info() {}, warn() {}, error() {} },
  });
  return { runtime, rest, sessions, routing };
}

/** One inbound message envelope, as the WS bridge delivers it. */
function message(text, opts = {}) {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: 'ou_me' } },
      message: {
        message_id: opts.messageId ?? `om_in_${Math.random().toString(16).slice(2, 8)}`,
        chat_id: opts.chatId ?? 'chat-1',
        chat_type: 'group',
        thread_id: opts.threadId ?? '',
        ...(opts.rootId === undefined ? {} : { root_id: opts.rootId }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

function click(callback, chatId = 'chat-1') {
  return {
    operator: { open_id: 'ou_me' },
    open_chat_id: chatId,
    open_message_id: 'om_card_source',
    action: { value: { callback } },
  };
}

// --- /stop ------------------------------------------------------------------

test('/stop cancels the live turn, like v1 (it used to redirect to /cancel)', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/workspace bind D:/work/cc-work'));
  await runtime.handleInbound(message('跑一个长任务', { messageId: 'om_long_job' }));
  await runtime.handleInbound(message('/stop', { threadId: 'omt_long_job', rootId: 'om_long_job' }));

  assert.equal(sessions.calls.filter((call) => call.method === 'cancel').length, 1);
  assert.match(rest.texts().join('\n'), /已取消/);
});

// --- /switch by title -------------------------------------------------------

test('/switch accepts the title the user sees in /list', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  assert.match(rest.lastMessage(), /已切换到 论文第三章/);
});

// --- /model switch ----------------------------------------------------------

test('/model switch 2 works like /model 2', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(message('/workspace bind D:/work/cc-work'));
  await runtime.handleInbound(message('go', { messageId: 'om_go_model' }));
  await runtime.handleInbound(message('/model switch 2', { threadId: 'omt_go_model', rootId: 'om_go_model' }));

  const call = sessions.calls.find((entry) => entry.method === 'selectModel');
  assert.equal(call.selection.model, 'v4-pro');
});

// --- /new <title> -----------------------------------------------------------

test('/new <title> names the session as soon as it exists', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/workspace bind D:/work/cc-work'));
  await runtime.handleInbound(message('/new 第三章'));
  assert.match(rest.lastMessage(), /并命名为「第三章」/);

  await runtime.handleInbound(message('开始吧'));
  const rename = sessions.calls.find((call) => call.method === 'rename');
  assert.ok(rename !== undefined, 'the parked title is applied after creation');
  assert.equal(rename.title, '第三章');
  assert.equal(rename.sessionId, 'session-new-1');
});

test('/new without a title behaves exactly as before', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/workspace bind D:/work/cc-work'));
  await runtime.handleInbound(message('/new'));
  assert.match(rest.lastMessage(), /下一条消息会新建会话/);
  await runtime.handleInbound(message('go'));
  assert.equal(sessions.calls.filter((call) => call.method === 'rename').length, 0);
});

// --- /history ---------------------------------------------------------------

test('/history renders the last messages as a card', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/history 3'));

  const pageCall = sessions.calls.find((call) => call.method === 'page');
  assert.equal(pageCall.maxMessages, 3);
  const text = rest.lastMessage();
  assert.match(text, /历史记录/);
  assert.match(text, /\*\*你\*\*：把第三章改一下/);
  assert.match(text, /\*\*DSH\*\*：好的，先看结构。/);
});

test('/history says so when the host cannot read history', async () => {
  const { runtime, rest } = harness({ pageThrows: true });
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/history'));
  assert.match(rest.lastMessage(), /读取历史失败/);
});

test('/history without a session points at the next step', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(message('/history'));
  assert.match(rest.lastMessage(), /还没有会话/);
});

// --- /delete ----------------------------------------------------------------

test('/delete lists sessions but never offers the current one', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/delete'));

  const card = rest.sent.at(-1).card;
  assert.match(cardText(card), /归档/);
  assert.match(cardText(card), /cc-work/, 'the other session is offered');
  assert.doesNotMatch(cardText(card), /论文第三章/, 'the current session is not');
  assert.ok(cardCallbacks(card).includes('act:/delete 1'));
});

test('/delete <n> asks for confirmation before archiving anything', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/delete 1'));

  assert.equal(sessions.calls.filter((call) => call.method === 'archive').length, 0, 'nothing archived yet');
  const card = rest.sent.at(-1).card;
  assert.match(card.header.title.content, /确认归档/);
  assert.deepEqual(cardCallbacks(card), ['ccdel:1', 'act:/list']);
});

test('the confirmation click archives the session and says it is reversible', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/delete 1'));
  const result = await runtime.handleCardAction(click('ccdel:1'));

  assert.equal(result.kind, 'archived');
  const archived = sessions.calls.find((call) => call.method === 'archive');
  assert.equal(archived.sessionId, SESSIONS[1].id);
  assert.match(rest.lastMessage(), /已归档「cc-work」/);
  assert.match(rest.lastMessage(), /在 DSH 桌面里可以恢复/);
  const patches = rest.sent.filter((entry) => entry.kind === 'patch');
  assert.equal(patches[0].messageId, 'om_card_source');
  assert.match(patches[0].card.header.title.content, /正在归档/);
  assert.match(patches.at(-1).card.header.title.content, /已归档/);
  assert.deepEqual(cardCallbacks(patches.at(-1).card), [], 'the clicked confirmation has no button left');
});

test('archiving a running session offers 「先取消再归档」', async () => {
  const { runtime, rest, sessions } = harness({ archiveThrows: true });
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/delete 1'));
  const result = await runtime.handleCardAction(click('ccdel:1'));

  assert.equal(result.kind, 'archive-active');
  assert.match(rest.lastMessage(), /取消/);
  const retired = rest.sent.filter((entry) => entry.kind === 'patch').at(-1).card;
  assert.match(retired.header.title.content, /仍在运行/);
  assert.deepEqual(cardCallbacks(retired), [], 'the original dangerous confirmation is retired');
  const followUp = rest.sent.filter((entry) => entry.card !== undefined).at(-1).card;
  assert.ok(cardCallbacks(followUp).includes('ccdel:x1'), 'one click cancels and then archives');
});

test('a repeated archive click cannot archive the session twice', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/delete 1'));

  const first = await runtime.handleCardAction(click('ccdel:1'));
  const second = await runtime.handleCardAction(click('ccdel:1'));

  assert.equal(first.kind, 'archived');
  assert.equal(second.kind, 'archive-duplicate');
  assert.equal(sessions.calls.filter((call) => call.method === 'archive').length, 1);
});

test('the cancel-then-archive click stops the session first', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/delete 1'));
  sessions.calls.length = 0;

  await runtime.handleCardAction(click('ccdel:x1'));
  const order = sessions.calls.filter((call) => call.method === 'cancel' || call.method === 'archive').map((call) => call.method);
  assert.deepEqual(order, ['cancel', 'archive']);
});

test('a stale confirmation says the list changed instead of archiving the wrong session', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(message('/switch 论文第三章'));
  await runtime.handleInbound(message('/delete 9'));
  assert.match(rest.lastMessage(), /超出范围/);
  assert.equal(sessions.calls.filter((call) => call.method === 'archive').length, 0);
});

// --- v1's cards for the informational commands ------------------------------

test('/version is a card, like v1 (it was the one plain sentence left)', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(message('/version'));
  const card = rest.sent.at(-1).card;
  assert.equal(card.header.title.content, '版本');
  assert.match(cardText(card), /1\.0\.1/);
  assert.match(cardText(card), /运行时长/);
});

test('/status carries the fields v1 showed (uptime, language, mode)', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(message('/status'));
  const text = rest.lastMessage();
  assert.match(text, /运行时长/);
  assert.match(text, /语言/);
  assert.match(text, /显示档位/);
});

test('/quiet switches the display mode and answers with v1 words', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(message('/quiet'));
  assert.match(rest.lastMessage(), /安静模式已开启/);
  await runtime.handleInbound(message('/quiet'));
  assert.match(rest.lastMessage(), /紧凑模式/);
  await runtime.handleInbound(message('/quiet'));
  assert.match(rest.lastMessage(), /安静模式已关闭/);
});

test('/hours is where the quiet-hours readout lives now', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(message('/hours'));
  assert.match(rest.lastMessage(), /静默时段/);
});

// --- rate limiting ----------------------------------------------------------

test('the rate limit answers once per window instead of every dropped message', async () => {
  // v1 replied to every throttled message; doing that literally turns the limit into its
  // own flood, so the notice is capped at one per window per sender.
  const { runtime, rest } = harness({
    behaviour: { groupOnly: false, rateLimitMaxMessages: 2, rateLimitWindowSecs: 60 },
  });
  await runtime.handleInbound(message('one'));
  await runtime.handleInbound(message('two'));
  const third = await runtime.handleInbound(message('three'));
  const fourth = await runtime.handleInbound(message('four'));

  assert.equal(third.reason, 'rate-limited');
  assert.equal(fourth.reason, 'rate-limited');
  assert.equal(rest.texts().filter((text) => /消息发送过快/.test(text)).length, 1, 'one warning, not one per message');
});
