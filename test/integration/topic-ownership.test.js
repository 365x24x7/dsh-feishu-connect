/**
 * A Feishu topic belongs to one DSH conversation.
 *
 * The live case: a desktop session titled 「20家订阅计划横向对比」 owned a topic, but a
 * text typed inside that topic created a different session and wrote it into the
 * group's default binding. Feishu sends both `thread_id` and `root_id`; the outbound
 * topic only stored the root message id. These tests drive the real runtime from that
 * shape and verify that ownership survives a restart and cache expiry.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createRuntime, normalizeInbound } from '../../src/host/runtime.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { seedTopicOwnersFromRoots } from '../../src/host/routing/topics.js';
import { emptyState, sweepState, SESSION_TOPIC_TTL_MS } from '../../src/host/storage/state.js';

const CHAT = 'oc_group';
const THREAD = 'omt_topic_1';
const ROOT = 'om_root_1';
const WORKSPACE = 'ws_work';
const DESKTOP = 'session-desktop';
const GROUP_SESSION = 'session-group';

let messageCounter = 0;
function message(text, { chatId = CHAT, threadId = THREAD, rootId = ROOT } = {}) {
  messageCounter += 1;
  return {
    event: {
      sender: { sender_id: { open_id: 'ou_me' } },
      message: {
        message_id: `om_${messageCounter}`,
        chat_id: chatId,
        chat_type: 'group',
        ...(threadId === '' ? {} : { thread_id: threadId }),
        ...(rootId === '' ? {} : { root_id: rootId }),
        ...(rootId === '' ? {} : { parent_id: rootId }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

function fixture({ state = emptyState(), sessionList = [], behaviour = {} } = {}) {
  const calls = { create: [], prompt: [], follow: [], sent: [] };
  const following = new Set();
  let next = 0;
  const sessions = {
    async createSession() {
      next += 1;
      const sessionId = `session-new-${next}`;
      calls.create.push(sessionId);
      return { sessionId };
    },
    async listSessions() { return sessionList; },
    async listWorkspaces() { return [{ workspaceId: WORKSPACE, path: 'D:/work', sessionIds: [DESKTOP] }]; },
    async followSession(sessionId) { calls.follow.push(sessionId); following.add(sessionId); return { close() {} }; },
    unfollowSession(sessionId) { following.delete(sessionId); },
    isFollowing(sessionId) { return following.has(sessionId); },
    async sendInput(sessionId, text) { calls.prompt.push({ sessionId, text }); },
    closeAll() {},
  };
  const rest = {
    async sendText(chatId, text) { calls.sent.push({ kind: 'text', chatId, text }); return { messageId: 'om_sent' }; },
    async replyText(messageId, text, options = {}) {
      calls.sent.push({ kind: 'reply', messageId, text, inThread: options.inThread === true });
      return {
        messageId: 'om_reply',
        ...(options.inThread === true ? { rootId: messageId, threadId: 'omt_reply_text' } : {}),
      };
    },
    async sendCard(chatId, card) { calls.sent.push({ kind: 'card', chatId, card }); return { messageId: 'om_card' }; },
    async replyCard(messageId, card, options = {}) {
      calls.sent.push({ kind: 'reply-card', messageId, card, inThread: options.inThread === true });
      return {
        messageId: 'om_reply_card',
        ...(options.inThread === true ? { rootId: messageId, threadId: 'omt_reply_card' } : {}),
      };
    },
    async updateCard() {},
  };
  const routing = createRoutingStore({});
  routing.registerWorkspace(WORKSPACE, 'D:/work');
  routing.bind(CHAT, null, WORKSPACE);
  routing.addSession(WORKSPACE, 'D:/work', GROUP_SESSION);
  routing.bindSession(CHAT, null, GROUP_SESSION);
  routing.addSession(WORKSPACE, 'D:/work', DESKTOP);
  let saves = 0;
  const stateStore = { state, scheduleSave() { saves += 1; } };
  let bridgeInput = null;
  const bridge = {
    async handleText(input) { bridgeInput = input; return { handled: false }; },
  };
  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    stateStore,
    quiet: { shouldSuppressPush: async () => false },
    interactions: { current: () => null, currentQuestionIndex: () => 0 },
    progress: {
      create: () => ({ sessionId: '' }),
      apply: () => false,
      takeDirty: () => true,
      cancel() {},
      render: () => ({ header: { title: { tag: 'plain_text', content: 'progress' } }, elements: [] }),
    },
    bridge,
    logger: { info() {}, warn() {}, error() {} },
    now: () => 1000,
    flushMs: 1,
    notifyOnComplete: false,
    behaviour: {
      groupOnly: false, groupReplyAll: true, replyToTrigger: true, replyInThread: true,
      threadIsolation: true,
      ...behaviour,
    },
  });
  return { runtime, calls, routing, stateStore, state, saves: () => saves, bridgeInput: () => bridgeInput };
}

function seedDesktopTopic(state) {
  state.topicRoots[`${CHAT}|${DESKTOP}`] = { rootId: ROOT, ts: 1, title: '20家订阅计划横向对比', titled: true };
  seedTopicOwnersFromRoots(state);
}

test('normalizeInbound keeps both ids Feishu uses for a topic', () => {
  const inbound = normalizeInbound(message('你好'));
  assert.equal(inbound.threadId, THREAD);
  assert.equal(inbound.rootId, ROOT);
});

test('the first threaded reply to a top-level message gives that new topic to the same session', async () => {
  const f = fixture();
  // A workspace row with no session is what the first top-level message meets.
  f.routing.clearSession(CHAT, null);
  const opening = message('开始一个新话题', { threadId: '', rootId: '' });
  const rootId = opening.event.message.message_id;
  const first = await f.runtime.handleInbound(opening);

  assert.equal(first.kind, 'prompt');
  assert.equal(first.route, 'topic-new', 'a top-level prompt opens its own topic and session');
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.state.topicOwners[CHAT][`r:${rootId}`]?.sessionId, first.sessionId);
  assert.equal(f.state.topicOwners[CHAT]['t:omt_reply_card']?.sessionId, first.sessionId,
    'the thread id returned by the reply is remembered too');
  assert.equal(f.state.topicRoots[`${CHAT}|${first.sessionId}`]?.rootId, rootId,
    'interaction cards can find the real topic root');

  // Restart from the same persisted state before the user continues in the new topic.
  const restarted = fixture({ state: f.state });
  const follow = await restarted.runtime.handleInbound(message('同话题继续', {
    threadId: 'omt_reply_card',
    rootId,
  }));
  assert.equal(follow.kind, 'prompt');
  assert.equal(follow.route, 'owner');
  assert.equal(follow.sessionId, first.sessionId);
  assert.equal(restarted.calls.create.length, 0, 'the topic must not fork a second session');
  assert.equal(restarted.calls.prompt.at(-1).sessionId, first.sessionId);
});

test('a text reply that opens a topic records the current chat session', async () => {
  const f = fixture();
  const opening = message('/whoami', { threadId: '', rootId: '' });
  const rootId = opening.event.message.message_id;
  const result = await f.runtime.handleInbound(opening);

  assert.equal(result.kind, 'command');
  assert.equal(f.state.topicOwners[CHAT][`r:${rootId}`]?.sessionId, GROUP_SESSION);
  assert.equal(f.state.topicOwners[CHAT]['t:omt_reply_text']?.sessionId, GROUP_SESSION);
  assert.equal(f.state.topicRoots[`${CHAT}|${GROUP_SESSION}`]?.rootId, rootId);

  const follow = await f.runtime.handleInbound(message('同一话题继续', {
    threadId: 'omt_reply_text',
    rootId,
  }));
  assert.equal(follow.route, 'owner');
  assert.equal(follow.sessionId, GROUP_SESSION);
  assert.equal(f.calls.create.length, 0);
});

test('an unthreaded reply does not claim a topic which was never created', async () => {
  const f = fixture({ behaviour: { replyInThread: false } });
  const result = await f.runtime.handleInbound(message('只回复到群时间线', { threadId: '', rootId: '' }));

  assert.equal(result.kind, 'prompt');
  assert.equal(f.calls.sent.some((entry) => entry.inThread === true), false);
  assert.deepEqual(f.state.topicOwners?.[CHAT] ?? {}, {}, 'no topic alias was written');
});

test('text in a desktop-owned topic reaches that desktop session, not the group session', async () => {
  const state = emptyState();
  seedDesktopTopic(state);
  const f = fixture({ state });

  const result = await f.runtime.handleInbound(message('你好，你还记得之前的对话吗'));
  assert.equal(result.handled, true);
  assert.equal(result.kind, 'prompt');
  assert.equal(result.route, 'owner');
  assert.equal(result.sessionId, DESKTOP);
  assert.deepEqual(f.calls.prompt.map((entry) => entry.sessionId), [DESKTOP]);
  assert.equal(f.calls.create.length, 0, 'an owned topic must not fork a session');
  assert.equal(f.routing.resolveExact(CHAT, null).sessionId, GROUP_SESSION, 'group default untouched');
  assert.equal(f.bridgeInput().topicScoped, true);
  assert.equal(f.bridgeInput().rootId, ROOT);
});

test('topic ownership survives a restart and the 24 h topic-root cache expiring', async () => {
  const state = emptyState();
  seedDesktopTopic(state);
  const first = fixture({ state });
  await first.runtime.handleInbound(message('first'));
  assert.equal(secondOwnerExists(state, first), true);

  // The reply root is rotated/dropped, but the topic is still alive in Feishu.
  sweepState(state, SESSION_TOPIC_TTL_MS + 10_000);
  assert.equal(state.topicRoots[`${CHAT}|${DESKTOP}`], undefined, 'transient creation cache is gone');

  const second = fixture({ state });
  const result = await second.runtime.handleInbound(message('after restart'));
  assert.equal(result.kind, 'prompt');
  assert.equal(result.route, 'owner');
  assert.equal(result.sessionId, DESKTOP);
  assert.equal(second.calls.create.length, 0);
  assert.equal(second.calls.prompt[0].sessionId, DESKTOP);
});

function secondOwnerExists(state) {
  const bucket = state.topicOwners?.[CHAT] ?? {};
  return bucket[`t:${THREAD}`]?.sessionId === DESKTOP && bucket[`r:${ROOT}`]?.sessionId === DESKTOP;
}

test('a new topic creates its own session and cannot bind or reuse the group session', async () => {
  const f = fixture();
  const result = await f.runtime.handleInbound(message('new topic', { threadId: 'omt_new', rootId: 'om_root_new' }));
  assert.equal(result.kind, 'prompt');
  assert.equal(result.route, 'topic-new');
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.prompt[0].sessionId, result.sessionId);
  assert.equal(result.sessionId === GROUP_SESSION, false);
  assert.equal(f.routing.resolveExact(CHAT, null).sessionId, GROUP_SESSION);
  assert.equal(f.routing.resolveExact(CHAT, 'omt_new').sessionId, result.sessionId);

  await f.runtime.handleInbound(message('follow-up', { threadId: 'omt_new', rootId: 'om_root_new' }));
  assert.equal(f.calls.create.length, 1, 'the same topic reuses the session it created');
  assert.equal(f.calls.prompt[1].sessionId, result.sessionId);

  const another = await f.runtime.handleInbound(message('another topic', { threadId: 'omt_other', rootId: 'om_root_other' }));
  assert.equal(another.route, 'topic-new');
  assert.equal(f.calls.create.length, 2, 'a different topic does not inherit topic-new sessions');
  assert.notEqual(another.sessionId, result.sessionId);
});

test('an explicit topic binding wins over durable ownership', async () => {
  const state = emptyState();
  seedDesktopTopic(state);
  const f = fixture({ state });
  f.routing.bind(CHAT, THREAD, WORKSPACE);
  f.routing.bindSession(CHAT, THREAD, GROUP_SESSION);

  const result = await f.runtime.handleInbound(message('use my explicit choice'));
  assert.equal(result.route, 'explicit');
  assert.equal(result.sessionId, GROUP_SESSION);
  assert.equal(f.calls.prompt[0].sessionId, GROUP_SESSION);
  assert.equal(f.calls.create.length, 0);
});

test('/new in an owned topic starts a fresh session instead of reusing the owner', async () => {
  const state = emptyState();
  seedDesktopTopic(state);
  const f = fixture({ state });
  await f.runtime.handleInbound(message('continue desktop'));
  assert.equal(f.calls.prompt[0].sessionId, DESKTOP);

  const reset = await f.runtime.handleInbound(message('/new 新的讨论'));
  assert.equal(reset.kind, 'command');
  assert.equal(f.routing.resolveExact(CHAT, THREAD), null);

  const fresh = await f.runtime.handleInbound(message('begin again'));
  assert.equal(fresh.route, 'topic-new');
  assert.notEqual(fresh.sessionId, DESKTOP);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.prompt.at(-1).sessionId, fresh.sessionId);
});

test('/unbind in an owned topic drops that ownership, not the other topics', async () => {
  const state = emptyState();
  seedDesktopTopic(state);
  state.topicRoots[`${CHAT}|session-other`] = { rootId: 'om_root_other', ts: 1, title: '另一个话题', titled: true };
  seedTopicOwnersFromRoots(state);
  const f = fixture({ state });

  const unbound = await f.runtime.handleInbound(message('/unbind'));
  assert.equal(unbound.kind, 'command');
  assert.equal(f.state.topicOwners[CHAT][`t:${THREAD}`], undefined);
  assert.equal(f.state.topicOwners[CHAT]['r:om_root_other'].sessionId, 'session-other');

  const fresh = await f.runtime.handleInbound(message('after unbind'));
  assert.equal(fresh.route, 'topic-new');
  assert.notEqual(fresh.sessionId, DESKTOP);
});
