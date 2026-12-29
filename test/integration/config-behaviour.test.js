/**
 * Behavioural switches — one test per switch, each asserting the difference it makes.
 *
 * v1's last audit found configuration keys that were saved and never read
 * (`tool_approval.enabled`, `question_answer.wait_seconds`). A switch that changes
 * nothing is worse than a missing one: it tells the user their preference was honoured.
 * These tests exist so that every key on the settings page has a reader, and flipping it
 * is observable.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createDeduplicator } from '../../src/host/feishu/dedup.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { createProgressCard } from '../../src/host/progress/card.js';
import { createQuietHours } from '../../src/host/quiet/hours.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { createRuntime } from '../../src/host/runtime.js';
import { cardText } from '../support/card-text.js';

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: 'om_t' }; },
    async replyText(messageId, text, options = {}) { sent.push({ kind: 'reply', messageId, text, inThread: options.inThread === true }); return { messageId: 'om_r' }; },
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
    async urgent(messageId, openId) { sent.push({ kind: 'urgent', messageId, openId }); },
    async uploadFile() { return 'file_key'; },
    async sendFileMessage(chatId, key) { sent.push({ kind: 'file', chatId, key }); return { messageId: 'om_f' }; },
    async uploadImage() { return 'img_key'; },
    async sendImageMessage(chatId, key) { sent.push({ kind: 'image', chatId, key }); return { messageId: 'om_i' }; },
    texts() { return sent.filter((entry) => entry.kind === 'text' || entry.kind === 'reply').map((entry) => entry.text); },
  };
}

function fakeSessions() {
  const calls = [];
  let nextId = 0;
  const handlers = new Map();
  return {
    calls,
    async createSession(request = {}) { calls.push({ method: 'create', request }); nextId += 1; return { sessionId: `session-${nextId}`, grouped: true }; },
    async resolveWorkspace() { return 'ws-1'; },
    async listSessions() { return []; },
    async followSession(sessionId, h) { calls.push({ method: 'follow', sessionId }); handlers.set(sessionId, h); return { close() {} }; },
    unfollowSession() { return false; },
    isFollowing(sessionId) { return handlers.has(sessionId); },
    async sendInput(sessionId, text) { calls.push({ method: 'sendInput', sessionId, text }); },
    async cancelSession(sessionId) { calls.push({ method: 'cancel', sessionId }); },
    async setMode(sessionId, mode) { calls.push({ method: 'mode', sessionId, mode }); },
    async setPlan() {},
    async respond() {},
    closeAll() {},
    emit(sessionId, event) { handlers.get(sessionId)?.onEvent?.(event); },
  };
}

let counter = 0;

function inbound(text, { chatId = 'chat-1', chatType = 'group', threadId = '', rootId = '', mentions = [], openId = 'ou_me', messageId } = {}) {
  counter += 1;
  return {
    event: {
      sender: { sender_id: { open_id: openId } },
      message: {
        message_id: messageId ?? `om_${counter}`,
        chat_id: chatId,
        chat_type: chatType,
        ...(threadId === '' ? {} : { thread_id: threadId }),
        ...(rootId === '' ? {} : { root_id: rootId, parent_id: rootId }),
        ...(mentions.length === 0 ? {} : { mentions }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

function harness(options = {}) {
  const rest = fakeRest();
  const sessions = fakeSessions();
  const routing = createRoutingStore({ now: () => 1000 });
  routing.registerWorkspace('ws-1', 'D:/work');
  routing.bind('chat-1', null, 'ws-1');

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
    behaviour: { groupOnly: false, groupReplyAll: true, ...options.behaviour },
    display: { streamPreview: true, progressStyle: 'card', ...options.display },
    feishu: { allowFrom: options.allowFrom ?? [] },
  });

  return { runtime, rest, sessions, routing };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

// --- group_only -------------------------------------------------------------

test('group_only ignores private chats entirely', async () => {
  const { runtime, sessions } = harness({ behaviour: { groupOnly: true } });
  const result = await runtime.handleInbound(inbound('hello', { chatType: 'p2p' }));
  assert.equal(result.reason, 'group-only');
  assert.equal(sessions.calls.length, 0, 'no session may be created for a private chat');

  const group = await runtime.handleInbound(inbound('hello'));
  assert.equal(group.handled, true, 'groups still work');
});

test('group_only off lets a private chat drive a session', async () => {
  const { runtime, sessions } = harness({ behaviour: { groupOnly: false } });
  const result = await runtime.handleInbound(inbound('hello', { chatType: 'p2p' }));
  assert.equal(result.handled, true);
  assert.ok(sessions.calls.some((call) => call.method === 'create'));
});

// --- allow_from -------------------------------------------------------------

test('an allow-list refuses everyone who is not on it', async () => {
  const { runtime, sessions } = harness({ allowFrom: ['ou_boss'] });
  const denied = await runtime.handleInbound(inbound('hello', { openId: 'ou_stranger' }));
  assert.equal(denied.reason, 'not-allowed');
  assert.equal(sessions.calls.length, 0);

  const allowed = await runtime.handleInbound(inbound('hello', { openId: 'ou_boss' }));
  assert.equal(allowed.handled, true);
});

test('an empty allow-list allows everyone', async () => {
  const { runtime } = harness({ allowFrom: [] });
  assert.equal((await runtime.handleInbound(inbound('hi', { openId: 'anyone' }))).handled, true);
});

test('the allow-list also silences commands, which leak chat titles', async () => {
  const { runtime, rest } = harness({ allowFrom: ['ou_boss'] });
  const result = await runtime.handleInbound(inbound('/list', { openId: 'ou_stranger' }));
  assert.equal(result.reason, 'not-allowed');
  assert.equal(rest.texts().length, 0);
});

// --- group_reply_all --------------------------------------------------------

test('group_reply_all off means a group message needs an @', async () => {
  const { runtime, sessions } = harness({ behaviour: { groupReplyAll: false } });
  const plain = await runtime.handleInbound(inbound('just chatting'));
  assert.equal(plain.reason, 'needs-mention');
  assert.equal(sessions.calls.length, 0);

  const mentioned = await runtime.handleInbound(inbound('hey bot', { mentions: [{ key: '@_user_1' }] }));
  assert.equal(mentioned.handled, true);
});

test('group_reply_all on answers without an @', async () => {
  const { runtime } = harness({ behaviour: { groupReplyAll: true } });
  assert.equal((await runtime.handleInbound(inbound('no mention here'))).handled, true);
});

test('a command works in a group even without an @ when group_reply_all is off', async () => {
  const { runtime, rest } = harness({ behaviour: { groupReplyAll: false } });
  const result = await runtime.handleInbound(inbound('/help'));
  assert.equal(result.kind, 'command');
  assert.ok(rest.sent.length > 0, 'the command answers even without an @');
});

// --- thread_isolation -------------------------------------------------------

test('thread_isolation gives each topic its own session', async () => {
  const { runtime, sessions } = harness({ behaviour: { threadIsolation: true } });
  await runtime.handleInbound(inbound('a', { threadId: 'topic-a' }));
  await runtime.handleInbound(inbound('b', { threadId: 'topic-b' }));
  assert.equal(sessions.calls.filter((call) => call.method === 'create').length, 2, 'two topics, two sessions');
});

test('thread_isolation off shares one session across topics', async () => {
  const { runtime, sessions } = harness({ behaviour: { threadIsolation: false } });
  await runtime.handleInbound(inbound('a', { threadId: 'topic-a' }));
  await runtime.handleInbound(inbound('b', { threadId: 'topic-b' }));
  assert.equal(sessions.calls.filter((call) => call.method === 'create').length, 1, 'one shared session');
});

// --- reply_to_trigger / reply_in_thread -------------------------------------

test('reply_to_trigger uses the reply API', async () => {
  const { runtime, rest } = harness({ behaviour: { replyToTrigger: true, replyInThread: false } });
  await runtime.handleInbound(inbound('/whoami'));
  assert.ok(rest.sent.some((entry) => entry.kind === 'reply'), 'must quote the triggering message');
});

test('reply_to_trigger off sends a plain message', async () => {
  const { runtime, rest } = harness({ behaviour: { replyToTrigger: false, replyInThread: false } });
  await runtime.handleInbound(inbound('/whoami'));
  assert.equal(rest.sent.filter((entry) => entry.kind === 'reply').length, 0);
  assert.ok(rest.sent.some((entry) => entry.kind === 'text'));
});

test('reply_in_thread answers inside the topic', async () => {
  const { runtime, rest } = harness({ behaviour: { replyInThread: true } });
  await runtime.handleInbound(inbound('/whoami', { threadId: 'topic-1', messageId: 'om_topic_msg' }));
  // Feishu has no `receive_id_type=thread`: answering inside a topic means replying to a
  // message with `reply_in_thread`. Passing the thread id to `sendText` (what v2 used to
  // do) is a 400 for every message that arrives in a topic.
  const reply = rest.sent.find((entry) => entry.kind === 'reply');
  assert.ok(reply !== undefined, 'the answer is a reply, not a new message');
  assert.equal(typeof reply.messageId, 'string', 'it replies to the message it answers');
  assert.equal(reply.inThread, true, 'and asks Feishu to keep it in the topic');
  assert.equal(rest.sent.some((entry) => entry.kind === 'text'), false, 'nothing is posted to a thread id as if it were a chat');
});

// --- rate limit -------------------------------------------------------------

test('the rate limit stops a sender who floods', async () => {
  let clock = 1_000_000;
  const { runtime } = harness({
    now: () => clock,
    behaviour: { rateLimitMaxMessages: 2, rateLimitWindowSecs: 60 },
  });

  assert.equal((await runtime.handleInbound(inbound('one'))).handled, true);
  assert.equal((await runtime.handleInbound(inbound('two'))).handled, true);
  const third = await runtime.handleInbound(inbound('three'));
  assert.equal(third.reason, 'rate-limited');

  // After the window passes the sender is welcome again.
  clock += 61_000;
  assert.equal((await runtime.handleInbound(inbound('four'))).handled, true);
});

test('a rate limit of zero disables the limit', async () => {
  // Queue depth is off too: otherwise the sixth message would be refused for a
  // different reason and the test would pass without proving anything about the limit.
  const { runtime } = harness({ behaviour: { rateLimitMaxMessages: 0, queueMaxDepth: 0 } });
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await runtime.handleInbound(inbound(`m${i}`))).handled, true);
  }
});

// --- queue depth ------------------------------------------------------------

test('queue depth refuses a turn when too many are running', async () => {
  const { runtime, rest } = harness({ behaviour: { queueMaxDepth: 1 } });
  await runtime.handleInbound(inbound('first', { messageId: 'om_queue_first' }));
  const second = await runtime.handleInbound(inbound('second', {
    threadId: 'om_queue_first', rootId: 'om_queue_first',
  }));
  assert.equal(second.reason, 'queue-full');
  assert.match(rest.lastMessage(), /队列上限/);
});

// --- progress style ---------------------------------------------------------

test('progress_style card renders one living card', async () => {
  const { runtime, rest, sessions } = harness({ display: { progressStyle: 'card' } });
  await runtime.handleInbound(inbound('go'));
  await tick();
  sessions.emit('session-1', { type: 'thinking', content: 'hmm' });
  await tick();

  // The progress card is posted through the reply API now (v1's SendCard → ReplyCard), so
  // it lands in the trigger's topic instead of the group timeline.
  assert.ok(rest.sent.some((entry) => entry.card !== undefined), 'a card is created');
  assert.ok(rest.sent.some((entry) => entry.kind === 'patch'), 'and patched in place');
});

test('progress_style legacy sends plain text lines instead of a card', async () => {
  const { runtime, rest, sessions } = harness({ display: { progressStyle: 'legacy' } });
  await runtime.handleInbound(inbound('go'));
  await tick();
  sessions.emit('session-1', { type: 'thinking', content: 'pondering' });
  await tick();

  assert.equal(rest.sent.filter((entry) => entry.kind === 'card').length, 0, 'no card in legacy mode');
  assert.ok(rest.texts().some((text) => text.includes('pondering')));
});

// --- stream preview ---------------------------------------------------------

test('stream preview off does not push middle-of-turn updates', async () => {
  const { runtime, rest, sessions } = harness({ display: { streamPreview: false } });
  await runtime.handleInbound(inbound('go'));
  await tick();
  const before = rest.sent.length;

  sessions.emit('session-1', { type: 'thinking', content: 'quiet thinking' });
  await tick();
  assert.equal(rest.sent.length, before, 'nothing pushed while running');

  sessions.emit('session-1', { type: 'result' });
  await tick();
  assert.ok(rest.sent.length > before, 'the final state is still pushed');
});

// --- model selection at creation --------------------------------------------

test('a configured model is passed when the session is created', async () => {
  // v1 sent the model as an option at session creation (agent/dsh/dsh.go BaseOpts);
  // the Host's `session/create` accepts `model` and `reasoning_effort`, so no extra
  // round trip is needed.
  const { runtime, sessions } = harness({ behaviour: { model: 'deepseek/v4', reasoningEffort: 'high' } });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go'));

  const created = sessions.calls.find((call) => call.method === 'create');
  assert.equal(created.request.model, 'deepseek/v4');
  assert.equal(created.request.reasoningEffort, 'high');
});

test('no configured model means the Host default is used', async () => {
  const { runtime, sessions } = harness({ behaviour: {} });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go'));

  const created = sessions.calls.find((call) => call.method === 'create');
  assert.equal(created.request.model, undefined);
  assert.equal(created.request.reasoningEffort, undefined);
});

// --- turn timeout -----------------------------------------------------------

test('max_turn_time cancels a turn that overruns', async () => {
  const { runtime, sessions } = harness({ behaviour: { maxTurnTimeMins: 0.002 } }); // ~120ms
  await runtime.handleInbound(inbound('long job'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(sessions.calls.some((call) => call.method === 'cancel'), 'the turn must be cancelled');
});

test('a turn inside the limit is not cancelled', async () => {
  const { runtime, sessions } = harness({ behaviour: { maxTurnTimeMins: 0 } });
  await runtime.handleInbound(inbound('quick'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sessions.calls.filter((call) => call.method === 'cancel').length, 0);
});

// --- urgent -----------------------------------------------------------------

test('urgent fires for a terminal card when enabled', async () => {
  const { runtime, rest, sessions } = harness({ behaviour: { urgent: true } });
  await runtime.handleInbound(inbound('go'));
  await tick();
  sessions.emit('session-1', { type: 'result' });
  await tick();
  assert.ok(rest.sent.some((entry) => entry.kind === 'urgent'), 'a finished card is worth an urgent ping');
});

test('urgent off sends nothing extra', async () => {
  const { runtime, rest, sessions } = harness({ behaviour: { urgent: false } });
  await runtime.handleInbound(inbound('go'));
  await tick();
  sessions.emit('session-1', { type: 'result' });
  await tick();
  assert.equal(rest.sent.filter((entry) => entry.kind === 'urgent').length, 0);
});

// --- idle timeout -----------------------------------------------------------

test('idle_timeout drops a conversation that has gone quiet', async () => {
  let clock = 1_000_000;
  const { runtime } = harness({ now: () => clock, behaviour: { idleTimeoutMins: 1 } });
  await runtime.handleInbound(inbound('start'));

  clock += 61_000;
  // Any inbound triggers the sweep; this one is for a different chat so it does not
  // refresh the target conversation's clock.
  await runtime.handleInbound(inbound('ping', { chatId: 'chat-other' }));

  assert.equal(runtime.conversation('chat-1'), null, 'the idle conversation is gone');
});
