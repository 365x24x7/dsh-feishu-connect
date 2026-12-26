/**
 * End-to-end runtime tests.
 *
 * This is the file that answers the only question a user actually has: does a
 * message in produce a reply out? Everything is faked — Feishu REST, the DSH
 * sessions, the clock — so the whole flow is exercised in milliseconds.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createDeduplicator } from '../../src/host/feishu/dedup.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { createProgressCard } from '../../src/host/progress/card.js';
import { createQuietHours } from '../../src/host/quiet/hours.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { buildAnswer, createRuntime, normalizeInbound } from '../../src/host/runtime.js';
import { cardText } from '../support/card-text.js';

// --- fakes -----------------------------------------------------------------

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: 'om_t' }; },
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: 'om_r' }; },
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: 'om_card' }; },
    // v1 routed cards through the reply API (and into the topic when isolated).
    async replyCard(messageId, card, options = {}) {
      sent.push({ kind: 'reply-card', messageId, card, inThread: options.inThread === true });
      return { messageId: 'om_rcard' };
    },
    async updateCard(messageId, card) { sent.push({ kind: 'patch', messageId, card }); },
    async urgent() {},
    texts() { return sent.filter((entry) => entry.kind === 'text' || entry.kind === 'reply').map((entry) => entry.text); },
    cards() { return sent.filter((entry) => entry.card !== undefined); },
    /**
     * What the user actually reads on the last message: command replies are cards now
     * (v1's `replyWithCard`), so a test has to look inside the card as well as at text.
     */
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
  let nextId = 0;
  const handlers = new Map();
  return {
    calls,
    async createSession(request) {
      calls.push({ method: 'create', request });
      nextId += 1;
      return { sessionId: `session-${nextId}`, grouped: true };
    },
    async resolveWorkspace(path) { calls.push({ method: 'resolveWorkspace', path }); return 'ws-1'; },
    async listWorkspaces() {
      calls.push({ method: 'listWorkspaces' });
      return [({ workspaceId: 'ws-1', path: 'D:/work', title: 'work' }), ({ workspaceId: 'ws-2', path: 'D:/other', title: 'other' })];
    },
    async listSessions() { return [{ id: 'session-1', title: 'one' }, { id: 'session-2', title: 'two' }]; },
    async followSession(sessionId, h) {
      calls.push({ method: 'follow', sessionId });
      handlers.set(sessionId, h);
      return { close() {} };
    },
    unfollowSession() { return false; },
    isFollowing(sessionId) { return handlers.has(sessionId); },
    async sendInput(sessionId, text) { calls.push({ method: 'sendInput', sessionId, text }); },
    async cancelSession(sessionId) { calls.push({ method: 'cancel', sessionId }); },
    async setMode(sessionId, mode) { calls.push({ method: 'mode', sessionId, mode }); },
    async setPlan(sessionId, enabled) { calls.push({ method: 'plan', sessionId, enabled }); },
    async respond(requestId, result) { calls.push({ method: 'respond', requestId, result }); },
    closeAll() {},
    /** Drive the follow stream for a session. */
    emit(sessionId, event) { handlers.get(sessionId)?.onEvent?.(event); },
  };
}

let messageCounter = 0;

function inbound(text, { chatId = 'chat-1', threadId = '', messageId, openId = 'ou_me' } = {}) {
  // Every message needs its own id: sharing one would be dropped as a redelivery,
  // which is correct behaviour but makes a test look broken for the wrong reason.
  messageCounter += 1;
  const id = messageId ?? `om_in_${messageCounter}`;
  return {
    event: {
      sender: { sender_id: { open_id: openId } },
      message: {
        message_id: id,
        chat_id: chatId,
        chat_type: 'group',
        ...(threadId === '' ? {} : { thread_id: threadId }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

function harness(options = {}) {
  const rest = fakeRest();
  const sessions = fakeSessions();
  const routing = createRoutingStore({ now: () => 1000 });
  const quiet = createQuietHours({
    config: { enabled: options.quietEnabled === true, weekdayWindows: '00:00-23:59' },
    classifyDay: async () => ({ kind: 'workday', source: 'test' }),
  });
  const interactions = createInteractionManager({ now: () => 1000 });
  const progress = createProgressCard({ display: { thinkingMessages: true, toolMessages: true, mergeText: true } });

  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    quiet,
    interactions,
    progress,
    dedup: createDeduplicator({ now: () => 1000 }),
    logger: { info() {}, warn() {}, error() {} },
    now: () => 1000,
    flushMs: 1,
    notifyOnComplete: options.notifyOnComplete === true,
  });

  return { runtime, rest, sessions, routing, quiet, interactions, progress };
}

/** Wait for the coalesced card flush to run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

// --- normalisation ---------------------------------------------------------

test('the message body is parsed out of the JSON string Feishu sends', () => {
  const parsed = normalizeInbound(inbound('hello there'));
  assert.equal(parsed.text, 'hello there');
  assert.equal(parsed.chatId, 'chat-1');
  assert.equal(parsed.openId, 'ou_me');
});

test('a non-message payload normalises to null', () => {
  assert.equal(normalizeInbound({}), null);
  assert.equal(normalizeInbound(null), null);
  assert.equal(normalizeInbound({ event: { message: {} } }), null);
});

test('malformed content falls back to the raw string instead of emptying the message', () => {
  const payload = inbound('x');
  payload.event.message.content = 'not json';
  assert.equal(normalizeInbound(payload).text, 'not json');
});

// --- unbound chat ----------------------------------------------------------

test('an unbound chat is told how to bind instead of silently doing nothing', async () => {
  const { runtime, rest, sessions } = harness();
  const result = await runtime.handleInbound(inbound('hello'));

  assert.equal(result.kind, 'unbound');
  assert.equal(sessions.calls.filter((call) => call.method === 'create').length, 0, 'no session may be created for an unbound chat');
  assert.match(rest.texts()[0], /\/bind/);
  assert.match(rest.texts()[0], /1\. work/, 'the picker lists real workspaces by name');
});

// --- the round trip --------------------------------------------------------

test('a message in an unbound-then-bound chat creates a session and streams a card', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  assert.match(rest.lastMessage(), /已绑定工作区/);

  await runtime.handleInbound(inbound('fix the parser', { messageId: 'om_2' }));
  await tick();

  const create = sessions.calls.find((call) => call.method === 'create');
  assert.ok(create !== undefined, 'a session must be created');
  assert.equal(create.request.workspaceId, 'ws-1', 'created via the workspace form');
  assert.equal(create.request.cwd, 'D:/work');

  const sendInput = sessions.calls.find((call) => call.method === 'sendInput');
  assert.equal(sendInput.text, 'fix the parser', 'the prompt is forwarded verbatim');

  // v1 posts the progress card through the reply API, so it lands in the trigger's
  // thread rather than the group timeline.
  const card = rest.cards()[0];
  assert.ok(card !== undefined, 'a progress card must be sent');
  assert.equal(card.kind, 'reply-card', 'it replies to the trigger message');
  assert.equal(typeof card.messageId, 'string');
  assert.equal(card.card.schema, '2.0');
});

test('stream events update the same card instead of sending new ones', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));

  await runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  await tick();

  sessions.emit('session-1', { type: 'thinking', content: 'thinking hard' });
  await tick();
  sessions.emit('session-1', { type: 'text', content: 'done' });
  await tick();

  const cards = rest.cards().filter((entry) => entry.kind !== 'patch');
  const patches = rest.sent.filter((entry) => entry.kind === 'patch');
  assert.equal(cards.length, 1, 'only the first render creates a message');
  assert.ok(patches.length >= 1, 'later renders patch it');
  assert.ok(rest.sent.some((entry) => JSON.stringify(entry.card ?? {}).includes('thinking hard')));
});

test('a second message in the same conversation reuses the session', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('first', { messageId: 'om_a' }));
  await runtime.handleInbound(inbound('second', { messageId: 'om_b' }));

  const creates = sessions.calls.filter((call) => call.method === 'create');
  assert.equal(creates.length, 1, 'the conversation keeps its session');
  const sent = sessions.calls.filter((call) => call.method === 'sendInput');
  assert.deepEqual(sent.map((call) => call.text), ['first', 'second']);
});

test('a duplicate event does not start a second turn', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('once', { messageId: 'om_dup' }));
  const again = await runtime.handleInbound(inbound('once', { messageId: 'om_dup' }));

  assert.equal(again.reason, 'duplicate');
  assert.equal(sessions.calls.filter((call) => call.method === 'sendInput').length, 1);
});

// --- quiet hours -----------------------------------------------------------

test('quiet hours suppress the card but still run the session', async () => {
  const { runtime, rest, sessions } = harness({ quietEnabled: true });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  const result = await runtime.handleInbound(inbound('work quietly', { messageId: 'om_q' }));

  assert.equal(result.kind, 'quiet');
  assert.equal(sessions.calls.filter((call) => call.method === 'sendInput').length, 1, 'the work still happened');
  assert.equal(rest.sent.filter((entry) => entry.kind === 'card').length, 0, 'no card pushed to Feishu');
});

// --- commands --------------------------------------------------------------

test('/list renders the session list', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/list'));
  const text = rest.lastMessage();
  assert.match(text, /DSH 会话列表 \(2\)/);
  assert.match(text, /one/);
});

test('/switch rebinds the conversation to an existing session', async () => {
  const { runtime, rest, routing } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('/switch 2'));

  // The reply names the session by title when the host provides one.
  assert.match(rest.lastMessage(), /已切换到 two/);
  assert.equal(routing.resolve('chat-1', null).sessionId, 'session-2');
});

test('/switch works from a chat that has never been bound', async () => {
  // v1's exe could adopt a session from a fresh chat; requiring a binding first made
  // taking over a desktop session impossible, which is the difference people notice.
  const { runtime, rest, routing } = harness();
  await runtime.handleInbound(inbound('/switch 1'));

  assert.match(rest.lastMessage(), /已切换到 one/);
  assert.ok(routing.resolve('chat-1', null) !== null, 'the switch itself establishes the binding');
});

test('/switch on a bad index points at the listing', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/switch 99'));
  assert.match(rest.lastMessage(), /序号|没有/);
});

test('/mode without the host permission service says so instead of failing silently', async () => {
  // This harness has no host bridge (no ctx services), so `/mode` must say what it
  // cannot do rather than pretend. The real switch lives in permission-mode.test.js
  // against a stubbed host bridge; there is no phantom `session/mode` in either case.
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  await runtime.handleInbound(inbound('/mode read-only', { messageId: 'om_3' }));

  assert.equal(sessions.calls.filter((call) => call.method === 'mode').length, 0, 'no phantom RPC');
  assert.match(rest.lastMessage(), /宿主没有权限服务|不可读/);
});

test('/mode rejects an unknown preset before answering', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/mode turbo'));
  assert.match(rest.lastMessage(), /turbo|档位/);
});

test('/cancel cancels the session and marks the card cancelled', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('long job', { messageId: 'om_2' }));
  await tick();
  await runtime.handleInbound(inbound('/cancel', { messageId: 'om_3' }));

  assert.equal(sessions.calls.filter((call) => call.method === 'cancel').length, 1);
  const lastCard = [...rest.sent].reverse().find((entry) => entry.card !== undefined);
  // v1's word for this state is 已中断 (yellow); the point is that it is not 已完成.
  assert.match(JSON.stringify(lastCard.card), /已中断/);
});

test('/workspace show reports the binding', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('/workspace show'));
  assert.match(rest.lastMessage(), /D:\/work/);
  assert.match(rest.lastMessage(), /1\.\*\* D:\/work/, 'and still offers the picker');
});

test('/workspace show without a binding says so', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/workspace show'));
  assert.match(rest.lastMessage(), /还没有绑定/);
});

test('/bind with no argument lists the workspaces a group can pick from', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/bind'));
  const reply = rest.lastMessage();
  assert.match(reply, /还没有绑定工作区/);
  assert.match(reply, /1\.\*\* D:\/work/);
  assert.match(reply, /2\.\*\* D:\/other/);
  assert.match(reply, /\/workspace bind <绝对路径>/);
});

test('/bind <序号> binds that workspace to this group', async () => {
  const { runtime, rest, routing, sessions } = harness();
  await runtime.handleInbound(inbound('/bind 2'));

  assert.match(rest.lastMessage(), /已绑定工作区 D:\/other/);
  const binding = routing.resolve('chat-1', null);
  assert.ok(binding !== null, 'the chat is bound');
  assert.equal(binding.workspaceId, 'ws-1', 'the id came from the host, not from the number');
  const workspace = routing.workspaces().find((entry) => entry.id === 'ws-1');
  assert.equal(workspace.path, 'D:/other');
  const resolved = sessions.calls.find((call) => call.method === 'resolveWorkspace');
  assert.equal(resolved?.path, 'D:/other', 'the listed path is resolved through the host');
});

test('/bind rejects a number that is not on the list', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/bind 9'));
  assert.match(rest.lastMessage(), /超出范围/);
});

test('/bind after a turn clears the old session so the next message really starts in the new workspace', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('first', { messageId: 'om_bind_a' }));
  await runtime.handleInbound(inbound('/workspace bind D:/other', { messageId: 'om_bind_b' }));
  await runtime.handleInbound(inbound('second', { messageId: 'om_bind_c' }));

  const creates = sessions.calls.filter((call) => call.method === 'create');
  assert.equal(creates.length, 2, 'the second message must not reuse the session from before the rebind');
});

test('/unbind clears the binding so the next message asks again', async () => {
  const { runtime, rest, routing } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_x1' }));
  await runtime.handleInbound(inbound('/unbind', { messageId: 'om_x2' }));

  assert.equal(routing.resolve('chat-1', null), null);
  assert.match(rest.lastMessage(), /已解除/);
});
test('/new drops the session so the next message starts fresh', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('first', { messageId: 'om_a' }));
  await runtime.handleInbound(inbound('/new', { messageId: 'om_b' }));
  await runtime.handleInbound(inbound('second', { messageId: 'om_c' }));

  const creates = sessions.calls.filter((call) => call.method === 'create');
  assert.equal(creates.length, 2, 'a new session was created');
  assert.match(rest.texts().join('\n'), /新建会话/);
});

test('/help lists the commands', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/help'));
  assert.match(rest.lastMessage(), /\/switch/);
});

test('/whoami echoes the sender open id', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/whoami'));
  assert.match(rest.lastMessage(), /ou_me/);
});

test('an unknown command gets help rather than silence', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/nonsense'));
  assert.match(rest.lastMessage(), /unknown command/);
});

// --- failures --------------------------------------------------------------

test('a failing session surfaces the error in the chat instead of dropping it', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  sessions.createSession = async () => { throw new Error('host refused'); };

  const result = await runtime.handleInbound(inbound('go', { messageId: 'om_fail' }));
  assert.equal(result.handled, false);
  assert.match(rest.lastMessage(), /处理失败.*host refused/);
});

test('a card push failure does not abort the turn', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  rest.updateCard = async () => { throw new Error('rate limited'); };
  rest.sendCard = async () => { throw new Error('rate limited'); };

  await runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  await tick();
  sessions.emit('session-1', { type: 'text', content: 'still working' });
  await tick();

  // The prompt was still delivered; only the card display degraded.
  assert.equal(sessions.calls.filter((call) => call.method === 'sendInput').length, 1);
});

// --- card actions ----------------------------------------------------------

test('a stale card action is consumed, never treated as text', async () => {
  const { runtime, rest, sessions } = harness();
  const result = await runtime.handleCardAction({
    action: { value: { callback: 'askq:v2:abc:0:1' } },
    open_chat_id: 'chat-1',
  });

  assert.equal(result.kind, 'expired');
  assert.equal(sessions.calls.filter((call) => call.method === 'respond').length, 0);
  assert.match(rest.lastMessage(), /失效/);
});

test('a card action answers the pending question', async () => {
  const { runtime, interactions, rest, sessions } = harness();
  interactions.register({
    requestId: 'req-1',
    questions: [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
  });
  const callback = interactions.questionButtons(0)[0].callback;

  const result = await runtime.handleCardAction({ action: { value: { callback } }, open_chat_id: 'chat-1' });
  assert.equal(result.kind, 'answer');
  assert.match(rest.lastMessage(), /已作答/);
  assert.equal(sessions.calls.filter((call) => call.method === 'respond').length, 1, 'a single question submits at once');
});

test('a multi-question batch does not submit until the confirmation step', async () => {
  const { runtime, interactions, sessions } = harness();
  interactions.register({
    requestId: 'req-2',
    questions: [
      { id: 'q1', question: 'One?', options: [{ label: 'A' }] },
      { id: 'q2', question: 'Two?', options: [{ label: 'B' }] },
    ],
  });

  await runtime.handleCardAction({ action: { value: { callback: interactions.questionButtons(0)[0].callback } }, open_chat_id: 'c' });
  assert.equal(sessions.calls.filter((call) => call.method === 'respond').length, 0, 'not submitted yet');
  assert.equal(interactions.needsConfirmation(), true);

  await runtime.handleCardAction({ action: { value: { callback: interactions.questionButtons(1)[0].callback } }, open_chat_id: 'c' });
  assert.equal(sessions.calls.filter((call) => call.method === 'respond').length, 0, 'still waiting for the confirmation card');
  assert.equal(interactions.allAnswered(), true);
});

test('a card action without a callback is ignored', async () => {
  const { runtime } = harness();
  const result = await runtime.handleCardAction({ action: { value: {} } });
  assert.equal(result.handled, false);
});

// --- answer shape ----------------------------------------------------------

test('the permission answer is an allow with no question payload', () => {
  assert.deepEqual(buildAnswer({ kind: 'permission', questions: [], answers: [] }), { behavior: 'allow', answers: [] });
});

test('the question answer maps every question id to its selection', () => {
  const answer = buildAnswer({
    kind: 'question',
    questions: [{ id: 'q1' }, { id: 'q2' }],
    answers: [['A'], ['B']],
  });
  assert.deepEqual(answer.answers, [
    { id: 'q1', selected: ['A'] },
    { id: 'q2', selected: ['B'] },
  ]);
});

test('the plan answer carries the approve label', () => {
  assert.equal(buildAnswer({ kind: 'plan', approveLabel: 'Approve plan' }).approve, 'Approve plan');
});

// --- attachments and completion notices -------------------------------------

test('a completion notice is sent only when enabled', async () => {
  const off = harness();
  await off.runtime.handleInbound(inbound('/workspace bind D:/work'));
  await off.runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  await tick();
  off.sessions.emit('session-1', { type: 'result' });
  await tick();
  assert.doesNotMatch(off.rest.texts().join('\n'), /任务已完成/);

  const on = harness({ notifyOnComplete: true });
  await on.runtime.handleInbound(inbound('/workspace bind D:/work'));
  await on.runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  await tick();
  on.sessions.emit('session-1', { type: 'result' });
  await tick();
  assert.match(on.rest.texts().join('\n'), /任务已完成/);
});

test('a failed turn sends a failure notice when notices are on', async () => {
  const { runtime, rest, sessions } = harness({ notifyOnComplete: true });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  await tick();
  sessions.emit('session-1', { type: 'error', error: 'agent crashed' });
  await tick();

  assert.match(rest.texts().join('\n'), /任务失败.*agent crashed/);
});

test('a stream-level error still closes out the card', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  await tick();

  // The adapter reports a stream error through onError.
  const handler = sessions.calls.length;
  assert.ok(handler > 0);
  sessions.emit('session-1', { type: 'error', error: 'socket died' });
  await tick();

  const lastCard = [...rest.sent].reverse().find((entry) => entry.card !== undefined);
  assert.match(JSON.stringify(lastCard.card), /socket died/);
});

// --- shutdown --------------------------------------------------------------

test('shutdown clears timers and follows', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_2' }));
  runtime.shutdown();
  assert.equal(runtime.conversation('chat-1'), null);
  assert.ok(sessions.calls.length > 0);
});
