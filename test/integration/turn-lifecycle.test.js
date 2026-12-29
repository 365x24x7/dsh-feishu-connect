/**
 * Turn lifecycle, completion notice, queue release and session switching.
 *
 * These four are one story: `turn/end` arrives as its own follow-frame type, and while
 * it was being dropped the card never finished, no completion message was sent, and the
 * concurrency counter only ever went up. Switching is here too because "take over an
 * existing session" must work from a fresh chat, exactly as v1's exe did.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createDeduplicator } from '../../src/host/feishu/dedup.js';
import { EventType } from '../../src/host/events.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { createProgressCard } from '../../src/host/progress/card.js';
import { createQuietHours } from '../../src/host/quiet/hours.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { createRuntime } from '../../src/host/runtime.js';
import { createFollowState, mapFollow } from '../../src/host/session/mapper.js';
import { cardText } from '../support/card-text.js';

// --- mapper ----------------------------------------------------------------

test('a top-level turn/end frame produces a result', () => {
  // The frame the Host actually sends. Mapping only `{type:"event"}` meant this one
  // fell through the default branch and the turn appeared to never end.
  const state = createFollowState();
  const { events } = mapFollow({ type: 'turn/end' }, state);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, EventType.Result);
  assert.equal(events[0].done, true);
});

test('a failed top-level turn/end produces an error', () => {
  const state = createFollowState();
  const { events } = mapFollow({ type: 'turn/end', data: { reason: { kind: 'failed' } } }, state);
  assert.equal(events[0].type, EventType.Error);
  assert.equal(events[0].done, true);
});

test('turn/start clears the streaming flags so the next message is not swallowed', () => {
  const state = createFollowState();
  mapFollow({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'a' } } }, state);
  mapFollow({ type: 'turn/start' }, state);
  const { events } = mapFollow({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'b' } } }, state);
  assert.equal(events[0].content, 'b', 'a fresh turn streams again');
});

// --- runtime ---------------------------------------------------------------

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: 'om_t' }; },
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: 'om_r' }; },
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: 'om_card' }; },
    // Command replies are cards now (v1's replyWithCard); the fake has to support the route.
    async replyCard(messageId, card, options = {}) {
      sent.push({ kind: 'reply-card', messageId, card, inThread: options?.inThread === true });
      return { messageId: 'om_rcard' };
    },
    /** What the user actually reads on the last message, card or text. */
    lastMessage() {
      for (let index = sent.length - 1; index >= 0; index -= 1) {
        const entry = sent[index];
        if (entry.card !== undefined) return cardText(entry.card);
        if (typeof entry.text === 'string') return entry.text;
      }
      return '';
    },
    async updateCard(messageId, card) { sent.push({ kind: 'patch', messageId, card }); },
    async urgent() {},
    async uploadFile() { return 'k'; },
    async sendFileMessage() { return { messageId: 'om_f' }; },
    async uploadImage() { return 'k'; },
    async sendImageMessage() { return { messageId: 'om_i' }; },
    texts() { return sent.filter((entry) => entry.kind === 'text' || entry.kind === 'reply').map((entry) => entry.text); },
  };
}

function fakeSessions(sessionList = [], options = {}) {
  const calls = [];
  const state = {
    workspaces: options.workspaces ?? [
      { workspaceId: 'ws-1', path: 'D:/work/cc-work', title: 'cc-work' },
      { workspaceId: 'ws-2', path: 'D:/work/writing', title: 'writing' },
    ],
    listWorkspacesError: options.listWorkspacesError,
  };
  let nextId = 0;
  const handlers = new Map();
  return {
    calls,
    async createSession() { calls.push({ method: 'create' }); nextId += 1; return { sessionId: `session-new-${nextId}`, grouped: true }; },
    async resolveWorkspace() { return 'ws-1'; },
    async listSessions() { calls.push({ method: 'list' }); return sessionList; },
    async listWorkspaces() {
      calls.push({ method: 'listWorkspaces' });
      if (state.listWorkspacesError !== undefined) throw new Error(state.listWorkspacesError);
      return state.workspaces;
    },
    async followSession(sessionId, h) { calls.push({ method: 'follow', sessionId }); handlers.set(sessionId, h); return { close() {} }; },
    unfollowSession(sessionId) { calls.push({ method: 'unfollow', sessionId }); handlers.delete(sessionId); return true; },
    isFollowing(sessionId) { return handlers.has(sessionId); },
    async sendInput(sessionId, text) { calls.push({ method: 'sendInput', sessionId, text }); },
    async cancelSession() {},
    async setMode() {},
    async setPlan() {},
    async respond() {},
    closeAll() {},
    emit(sessionId, event) { handlers.get(sessionId)?.onEvent?.(event); },
  };
}

let counter = 0;
function inbound(text, { chatId = 'chat-1', threadId = '', rootId = '', messageId } = {}) {
  counter += 1;
  return {
    event: {
      sender: { sender_id: { open_id: 'ou_me' } },
      message: {
        message_id: messageId ?? `om_${counter}`,
        chat_id: chatId,
        chat_type: 'group',
        ...(threadId === '' ? {} : { thread_id: threadId }),
        ...(rootId === '' ? {} : { root_id: rootId, parent_id: rootId }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

function harness(options = {}) {
  // The clock is injectable so the completion throttle can be exercised without sleeping.
  const rest = fakeRest();
  const sessions = fakeSessions(options.sessionList ?? [], {
    workspaces: options.workspaces,
    listWorkspacesError: options.listWorkspacesError,
  });
  const routing = createRoutingStore({ now: () => 1000 });
  routing.registerWorkspace('ws-1', 'D:/work');
  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    quiet: createQuietHours({ config: { enabled: false }, classifyDay: async () => ({ kind: 'workday', source: 'test' }) }),
    interactions: createInteractionManager({ now: () => 1000 }),
    progress: createProgressCard({ display: { thinkingMessages: true, toolMessages: true, mergeText: true } }),
    dedup: createDeduplicator({ now: () => 1000 }),
    logger: { info() {}, warn() {}, error() {} },
    now: options.now ?? (() => 1000),
    flushMs: 1,
    behaviour: { groupOnly: false, queueMaxDepth: 5, ...options.behaviour },
    display: { streamPreview: true, progressStyle: 'card' },
    feishu: { allowFrom: [] },
    notifyOnComplete: options.notifyOnComplete === true,
    ...(options.bridge === undefined ? {} : { bridge: options.bridge }),
    ...(options.feishu === undefined ? {} : { feishu: { allowFrom: [], ...options.feishu } }),
  });
  return { runtime, rest, sessions, routing };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test('a finished turn sends the completion notice when enabled', async () => {
  const { runtime, rest, sessions } = harness({ notifyOnComplete: true });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('do the thing'));
  await tick();

  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();

  assert.ok(rest.texts().some((text) => /任务已完成/.test(text)), `expected a completion notice, got ${JSON.stringify(rest.texts())}`);
});

test('the turn text is sent as its own message, exactly as v1 did', async () => {
  // v2 used to fold the answer into a collapsed card panel and send a 400-character
  // excerpt headed 「✅ 任务已完成」 — so the answer never arrived. v1's card said
  // 「完整答复见下一条消息」 and the full response came next.
  const { runtime, rest, sessions } = harness({ notifyOnComplete: true });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('summarise the log'));
  await tick();

  sessions.emit('session-new-1', { type: EventType.Text, content: '日志里只有三条警告。' });
  sessions.emit('session-new-1', { type: EventType.Result, done: true, content: '日志里只有三条警告，都与磁盘有关。' });
  await tick();

  // With the reply footer on (the default) the answer goes out as v1's answer card:
  // markdown body + rule + footer. Either shape is fine; what matters is that the whole
  // text is delivered and that no 「任务已完成」 excerpt repeats it.
  const delivered = rest.sent
    .map((entry) => JSON.stringify(entry.card ?? {}) + (entry.text ?? ''))
    .find((body) => body.includes('与磁盘有关'));
  assert.ok(delivered !== undefined, `the answer is delivered, got ${JSON.stringify(rest.sent)}`);
  assert.match(delivered, /日志里只有三条警告。日志里只有三条警告，都与磁盘有关。/, 'the whole turn text, in order');
  assert.equal(rest.texts().some((text) => /任务已完成/.test(text)), false, 'and no 「已完成」 notice repeats it');
});

test('the card says the full answer arrives as the next message', async () => {
  const { runtime, rest, sessions } = harness({ notifyOnComplete: true });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('do it'));
  await tick();
  sessions.emit('session-new-1', { type: EventType.Result, done: true, content: 'done' });
  await tick();

  // The progress card (header «DSH · 已完成»), not the answer card that follows it.
  const cards = rest.sent.filter((entry) => entry.card !== undefined);
  const progress = cards.find((entry) => JSON.stringify(entry.card).includes('完整答复见下一条消息'));
  assert.ok(progress !== undefined, `progress card missing, got ${JSON.stringify(cards.map((entry) => entry.kind))}`);
  assert.match(JSON.stringify(progress.card), /DSH · 已完成/);
});

test('a turn with no text still gets the completion notice', async () => {
  const { runtime, rest, sessions } = harness({ notifyOnComplete: true });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('run it silently'));
  await tick();
  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();

  const notice = rest.texts().find((text) => /任务已完成/.test(text));
  assert.ok(notice !== undefined, 'silence must still be reported');
});

test('a second completion in the same session is throttled, and the work still ends', async () => {
  let clock = 1_000_000;
  const { runtime, rest, sessions } = harness({ notifyOnComplete: true, now: () => clock });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('long job'));
  await tick();

  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();
  const first = rest.texts().filter((text) => /任务已完成/.test(text)).length;
  assert.equal(first, 1);

  // Ten seconds later, a retry settles again: inside the 180 s window (v1's
  // min_interval_stop).
  clock += 10_000;
  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();
  assert.equal(rest.texts().filter((text) => /任务已完成/.test(text)).length, 1, 'no second buzz');

  // Past the window it is news again.
  clock += 181_000;
  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();
  assert.equal(rest.texts().filter((text) => /任务已完成/.test(text)).length, 2);
});

test('the completion notice is urgent when urgent is on', async () => {
  const urgencies = [];
  const rest = fakeRest();
  rest.urgent = async (messageId) => { urgencies.push(messageId); };

  const sessions = fakeSessions();
  const routing = createRoutingStore({ now: () => 1000 });
  routing.registerWorkspace('ws-1', 'D:/work');
  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    quiet: createQuietHours({ config: { enabled: false }, classifyDay: async () => ({ kind: 'workday', source: 'test' }) }),
    interactions: createInteractionManager({ now: () => 1000 }),
    progress: createProgressCard({ display: {} }),
    dedup: createDeduplicator({ now: () => 1000 }),
    logger: { info() {}, warn() {}, error() {} },
    now: () => 1000,
    flushMs: 1,
    behaviour: { groupOnly: false, queueMaxDepth: 5, urgent: true },
    display: { streamPreview: false, progressStyle: 'card' },
    feishu: { allowFrom: [] },
    notifyOnComplete: true,
  });

  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go'));
  await tick();
  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();

  // The reply lands first, then the buzz on the message it produced — never a buzz with
  // no message behind it.
  assert.ok(urgencies.length >= 1, 'the completion was escalated');
});

test('a quiet-hours night does not silence the completion notice', async () => {
  // v1 deliberately exempted this notice from the quiet gate: work that runs at night
  // would otherwise report nothing until morning.
  const rest = fakeRest();
  const sessions = fakeSessions();
  const routing = createRoutingStore({ now: () => 1000 });
  routing.registerWorkspace('ws-1', 'D:/work');
  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    // 00:00-23:59 is always inside the window.
    quiet: createQuietHours({
      config: { enabled: true, weekdayWindows: ['00:00-23:59'] },
      classifyDay: async () => ({ kind: 'workday', source: 'test' }),
    }),
    interactions: createInteractionManager({ now: () => 1000 }),
    progress: createProgressCard({ display: {} }),
    dedup: createDeduplicator({ now: () => 1000 }),
    logger: { info() {}, warn() {}, error() {} },
    now: () => 1000,
    flushMs: 1,
    behaviour: { groupOnly: false, queueMaxDepth: 5 },
    display: { streamPreview: false, progressStyle: 'card' },
    feishu: { allowFrom: [] },
    notifyOnComplete: true,
  });

  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('night job'));
  await tick();
  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();

  assert.ok(rest.texts().some((text) => /任务已完成/.test(text)), 'the notice survives quiet hours');
});

test('a finished turn closes the card as completed', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go'));
  await tick();
  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();

  const lastCard = [...rest.sent].reverse().find((entry) => entry.card !== undefined);
  assert.match(JSON.stringify(lastCard.card), /已完成/);
});

test('a finished turn releases its slot in the concurrency counter', async () => {
  // The counter only ever incremented before this fix, so after `queue_max_depth`
  // turns the chat silently stopped accepting messages.
  const { runtime, sessions } = harness({ behaviour: { queueMaxDepth: 1 } });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));

  const first = await runtime.handleInbound(inbound('one', { messageId: 'om_queue_one' }));
  assert.equal(first.handled, true);
  const blocked = await runtime.handleInbound(inbound('two', { threadId: 'om_queue_one', rootId: 'om_queue_one' }));
  assert.equal(blocked.reason, 'queue-full', 'the limit is real');

  sessions.emit('session-new-1', { type: EventType.Result, done: true });
  await tick();

  const after = await runtime.handleInbound(inbound('three', { threadId: 'om_queue_one', rootId: 'om_queue_one' }));
  assert.equal(after.handled, true, 'once the turn ends the slot is free again');
});

// --- switching --------------------------------------------------------------

test('/switch takes over an existing session without any binding', async () => {
  // v1's exe could adopt a session from a fresh chat; requiring `/workspace bind`
  // first made that impossible.
  const { runtime, rest, sessions, routing } = harness({
    sessionList: [{ id: 'session-desktop', title: 'thesis', dir: 'D:/work/writing', updated: 5 }],
  });

  await runtime.handleInbound(inbound('/switch 1'));
  assert.equal(rest.texts().length, 1, 'the command must answer');
  assert.match(rest.texts()[0], /已切换到 thesis/);

  const binding = routing.resolve('chat-1', null);
  assert.ok(binding !== null, 'the chat is now bound');
  assert.equal(binding.sessionId, 'session-desktop');
  assert.ok(sessions.calls.some((call) => call.method === 'list'));
});

test('/switch adopts the session directory so follow-up messages stay put', async () => {
  const { runtime, routing } = harness({
    sessionList: [{ id: 'session-desktop', title: 'thesis', dir: 'D:/work/writing', updated: 5 }],
  });
  await runtime.handleInbound(inbound('/switch 1'));

  const binding = routing.resolve('chat-1', null);
  const workspace = routing.workspaces().find((entry) => entry.id === binding.workspaceId);
  assert.equal(workspace?.path, 'D:/work/writing');
});

test('/switch reports a bad index instead of failing silently', async () => {
  const { runtime, rest } = harness({ sessionList: [{ id: 'a', title: 'one', dir: 'D:/x', updated: 1 }] });
  await runtime.handleInbound(inbound('/switch 9'));
  assert.match(rest.texts()[0], /序号/);
});

test('/current names the active session', async () => {
  const { runtime, rest } = harness({
    sessionList: [{ id: 'session-desktop', title: 'thesis', dir: 'D:/work/writing', updated: 5 }],
  });
  await runtime.handleInbound(inbound('/switch 1'));
  await runtime.handleInbound(inbound('/current'));

  // v1's 「当前会话」 card: the title, the folder and the id, each on its own bolded line.
  const last = rest.lastMessage();
  assert.match(last, /\*\*会话\*\*：thesis/);
  assert.match(last, /D:\/work\/writing/);
});

test('/current says so when there is no session yet', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/current'));
  assert.match(rest.lastMessage(), /还没有会话/);
});

// --- desktop-initiated sessions --------------------------------------------
//
// A session the user opens in the DSH window never passes through this plugin, so it
// has no conversation entry and `finalize()` never runs for it. v1 covered that with
// the desktop bridge; v2 watches the host's global `session/event` stream instead.

/** A bridge stub that answers 「where do this session's messages belong」. */
function bridgeTo(chatId, { topicId = null, known = () => true } = {}) {
  return {
    // The bridge resolves the target asynchronously now (it may create the workspace
    // group), and a session's own topic is `rootId`.
    deliveryForSession: async (sessionId) => (known(sessionId) ? { chatId, rootId: topicId, workspaceId: 'ws-1', fallback: true } : null),
    // The runtime asks the bridge whether a plain message answers a pending
    // approval/question before it starts a turn.
    handleText: async () => ({ handled: false }),
    clear() {},
  };
}

const desktopTurnEnd = (kind = 'complete') => ({ type: 'turn/end', data: { reason: { kind } } });
const desktopSaid = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } });

test('a desktop turn announces its completion, quoting the last thing it said', async () => {
  const { runtime, rest } = harness({ notifyOnComplete: true, bridge: bridgeTo('chat-desktop') });
  const session = { id: 'session-desktop' };

  await runtime.handleExternalSessionEvent(session, desktopSaid('构建完成，产物在 dist/'));
  await runtime.handleExternalSessionEvent(session, desktopTurnEnd());

  // v1's desktop hook sent a card, not a sentence: title carries the outcome, the body
  // carries the context, and the last output follows a rule.
  assert.equal(rest.sent.length, 1, `one notice, got ${JSON.stringify(rest.texts())}`);
  const notice = rest.sent[0].card;
  assert.equal(notice.header.title.content, '✅ [DSH] 任务完成');
  assert.equal(notice.header.template, 'green');
  const body = rest.lastMessage();
  assert.match(body, /构建完成/);
  assert.match(body, /\*\*会话 ID\*\*：/);
  assert.match(body, /\*\*时间\*\*：/);
  assert.equal(rest.sent[0].chatId, 'chat-desktop');
});

test('a desktop turn that failed says so', async () => {
  const { runtime, rest } = harness({ notifyOnComplete: true, bridge: bridgeTo('chat-desktop') });
  await runtime.handleExternalSessionEvent({ id: 's2' }, desktopTurnEnd('failed'));
  assert.equal(rest.sent[0].card.header.title.content, '❌ [DSH] 任务失败');
  assert.equal(rest.sent[0].card.header.template, 'red');
});

test('a desktop notice goes to the chat timeline, not into a topic', async () => {
  // v1's desktop hook posted a group message: a completion notice buried in a topic reads
  // as 「任务完成的提示不是在群里说的」.
  const { runtime, rest } = harness({
    notifyOnComplete: true,
    bridge: bridgeTo('chat-desktop', { topicId: 'omt_topic' }),
  });
  await runtime.handleExternalSessionEvent({ id: 's3' }, desktopTurnEnd());
  assert.equal(rest.sent[0].kind, 'card');
  assert.equal(rest.sent[0].chatId, 'chat-desktop');
});

test('a session this plugin already follows is not announced twice', async () => {
  // The Feishu-driven turn is announced by finalize(); the global watch must recognise
  // its own session and stay quiet.
  const { runtime, rest, sessions } = harness({ notifyOnComplete: true, bridge: bridgeTo('chat-1') });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('do the thing'));
  await tick();

  const followed = 'session-new-1';
  sessions.emit(followed, { type: EventType.Result, done: true });
  await tick();
  const afterFollow = rest.texts().length;

  await runtime.handleExternalSessionEvent({ id: followed }, desktopTurnEnd());
  assert.equal(rest.texts().length, afterFollow, 'no second notice for the same turn');
});

test('with no chat to announce to, a desktop turn stays silent instead of guessing one', async () => {
  const { runtime, rest } = harness({ notifyOnComplete: true, bridge: bridgeTo('', { known: () => false }) });
  await runtime.handleExternalSessionEvent({ id: 's4' }, desktopTurnEnd());
  assert.deepEqual(rest.texts(), []);
});

test('the desktop notice respects notifyOnComplete and its throttle', async () => {
  let clock = 1000;
  const { runtime, rest } = harness({
    notifyOnComplete: false,
    now: () => clock,
    bridge: bridgeTo('chat-desktop'),
  });
  await runtime.handleExternalSessionEvent({ id: 's5' }, desktopTurnEnd());
  assert.deepEqual(rest.sent, [], 'switched off means silent');

  const on = harness({ notifyOnComplete: true, now: () => clock, bridge: bridgeTo('chat-desktop') });
  await on.runtime.handleExternalSessionEvent({ id: 's6' }, desktopTurnEnd());
  await on.runtime.handleExternalSessionEvent({ id: 's6' }, desktopTurnEnd());
  assert.equal(on.rest.sent.length, 1, 'settling twice within the window is one notice');
  clock += 181_000;
  await on.runtime.handleExternalSessionEvent({ id: 's6' }, desktopTurnEnd());
  assert.equal(on.rest.sent.length, 2, 'and the next one after the window is announced');
});

// --- /bind without a number ------------------------------------------------
//
// The live report: 「/bind 序号没有提示如何获取序号」, because the listing itself failed
// (`workspace/list` was dispatched to the controller's *directory* method). Even when it
// works, a bare 「用法：/bind <序号|目录路径>」 is useless without the numbers — so both
// paths are pinned here.

test('/bind with no argument prints the numbered picker', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/bind'));
  const text = rest.lastMessage();
  assert.match(text, /1\.\*\* D:\/work\/cc-work|1\.\*\* cc-work/, `the first row is numbered, got: ${text}`);
  assert.match(text, /2\.\*\*/, 'and the second one too');
  assert.match(text, /\/bind <序号>/, 'and it says what to type');
});

test('/bind <n> binds the numbered workspace', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/bind 2'));
  assert.equal(rest.lastMessage().includes('D:/work/writing'), true, 'the second workspace was chosen');
  assert.ok(sessions.calls.some((call) => call.method === 'listWorkspaces'));
});

test('/bind says the listing failed instead of showing an empty picker', async () => {
  const { runtime, rest } = harness({ listWorkspacesError: 'no workspaceRegistry' });
  await runtime.handleInbound(inbound('/bind'));
  const text = rest.lastMessage();
  assert.match(text, /读取工作区失败/);
  assert.match(text, /no workspaceRegistry/);
});

// --- topic reply in a chat-level-bound group (2026-12-13) ------------------

test('a message inside a new topic gets its own session and does not take over the group default', async () => {
  // A group binding only supplies the workspace. Before this, the topic inherited the
  // group's DSH session and then wrote its new session back over the group default.
  const { runtime, rest, routing, sessions } = harness();
  routing.bind('oc_27502d', null, 'ws-1');

  const result = await runtime.handleInbound(inbound('2，4，6，12均不做', { chatId: 'oc_27502d', threadId: 'omt_topic_1' }));
  assert.equal(result.handled, true);
  assert.equal(result.kind, 'prompt');
  assert.ok(sessions.calls.some((call) => call.method === 'sendInput'), 'the message reached the session');
  assert.doesNotMatch(rest.lastMessage(), /no binding|处理失败/);
  assert.equal(routing.resolve('oc_27502d', null).sessionId, null, 'the group default stays untouched');
  assert.equal(routing.resolveExact('oc_27502d', 'omt_topic_1').sessionId, result.sessionId);
  assert.equal(routing.bindings().length, 2, 'one chat row and one exact topic row');
});

test('a setup failure before sendInput releases the queue slot instead of leaking queueMaxDepth', async () => {
  const { runtime, routing, sessions } = harness({ behaviour: { queueMaxDepth: 1 } });
  routing.bind('oc_q', null, 'ws-1');
  let failOnce = true;
  const origSend = sessions.sendInput;
  sessions.sendInput = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('transient failure');
    }
    return origSend(...args);
  };

  const first = await runtime.handleInbound(inbound('hello', { chatId: 'oc_q' }));
  assert.equal(first.reason, 'error');

  const second = await runtime.handleInbound(inbound('retry', { chatId: 'oc_q' }));
  assert.equal(second.handled, true, 'queue slot was released after the failed first attempt');
  assert.equal(second.kind, 'prompt');
});
