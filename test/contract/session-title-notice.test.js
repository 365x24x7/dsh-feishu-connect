/**
 * Session titles and 「where does a desktop notice go」.
 *
 * Two reports, one root cause each:
 *
 *  1. 「任务完成的提示不是在群里说的」 — the notice resolved its destination from the
 *     plugin's own **bindings**, and those are the groups the plugin created for itself.
 *     It also posted into a topic, so nothing appeared in the chat timeline.
 *  2. 「为会话起标题时…飞书里显示会话 session」 — the title lives in a projection, not on
 *     the `session` object the watcher receives, so the card could only print the id.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createTitleResolver } from '../../src/host/session/titles.js';
import { createInteractionBridge } from '../../src/host/interaction/bridge.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { cardText } from '../support/card-text.js';

// --- titles -----------------------------------------------------------------

function titled(sessions, options = {}) {
  const calls = [];
  const resolver = createTitleResolver({
    sessions: {
      async listSessions(filter) {
        calls.push(filter);
        return sessions;
      },
    },
    now: () => options.now?.() ?? 1000,
    ttlMs: options.ttlMs,
  });
  return { resolver, calls };
}

test('a title comes from the session list projection', async () => {
  const { resolver, calls } = titled([{ id: 's1', title: '论文第三章' }]);
  assert.equal(await resolver.get('s1'), '论文第三章');
  assert.deepEqual(calls, [{ includeBlank: true }], 'blank sessions are included, or a fresh one looks untitled');
});

test('the title is cached, so one turn does not list every session per card', async () => {
  const { resolver, calls } = titled([{ id: 's1', title: '论文第三章' }]);
  await resolver.get('s1');
  await resolver.get('s1');
  assert.equal(calls.length, 1);
});

test('a cached title expires, and a rename replaces it immediately', async () => {
  let clock = 1000;
  const { resolver, calls } = titled([{ id: 's1', title: 'old' }], { now: () => clock, ttlMs: 100 });
  assert.equal(await resolver.get('s1'), 'old');
  assert.equal(calls.length, 1, 'the first lookup asks the host');

  // Past the TTL the host is asked again — the user may have renamed it in the desktop.
  clock += 500;
  assert.equal(await resolver.get('s1'), 'old');
  assert.equal(calls.length, 2);

  // A rename arrives as an event first; its title must win without another round trip.
  resolver.remember('s1', 'new');
  assert.equal(await resolver.get('s1'), 'new');
  assert.equal(calls.length, 2);
});

test('an untitled session resolves to an empty string, not an error', async () => {
  const { resolver } = titled([{ id: 's1', title: '' }]);
  assert.equal(await resolver.get('s1'), '');
  assert.equal(await resolver.get('missing'), '');
});

test('a host failure is not fatal: the title is simply unknown', async () => {
  const resolver = createTitleResolver({
    sessions: { async listSessions() { throw new Error('host down'); } },
    now: () => 1,
  });
  assert.equal(await resolver.get('s1'), '');
});

test('a session/title event yields the title in every shape the host may send', () => {
  const { resolver } = titled([]);
  assert.equal(resolver.fromEvent({ type: 'session/title', data: { title: '甲' } }), '甲');
  assert.equal(resolver.fromEvent({ type: 'session/title', data: { value: '乙' } }), '乙');
  assert.equal(resolver.fromEvent({ type: 'session/title', data: { text: '丙' } }), '丙');
  assert.equal(resolver.fromEvent({ type: 'session/title', data: {} }), '');
  assert.equal(resolver.fromEvent({ type: 'turn/end', data: { title: 'x' } }), '');
  assert.equal(resolver.fromEvent(null), '');
});

// --- where a desktop notice goes -------------------------------------------

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: `om_${sent.length}` }; },
    async replyCard(messageId, card) { sent.push({ kind: 'reply-card', messageId, card }); return { messageId: `om_${sent.length}` }; },
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: `om_${sent.length}` }; },
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: `om_${sent.length}` }; },
    async updateCard() {},
    async urgent() {},
  };
}

/** A router that records what it was asked to do, so `create: false` is visible. */
function fakeRouter(behaviour = {}) {
  const calls = [];
  return {
    calls,
    async resolveChannel(request) {
      calls.push({ ...request });
      if (request.create === false) return behaviour.bound ?? null;
      return behaviour.created ?? null;
    },
  };
}

function bridgeWith(options) {
  const rest = fakeRest();
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000, questionWaitMs: 60_000 });
  const bridge = createInteractionBridge({
    rest,
    routing: { resolveDeliveryForSession: () => null, bindings: () => [] },
    interactions,
    now: () => 1000,
    logger: { info() {}, warn() {}, error() {} },
    ...options,
  });
  return { rest, bridge };
}

test('a session the user already used in a chat goes back to that chat', async () => {
  const router = fakeRouter({ bound: { chatId: 'oc_user_group', rootId: 'omt_topic', workspaceId: 'w1', path: 'D:/w' } });
  const { bridge } = bridgeWith({ groupRouter: router });

  const target = await bridge.deliveryForSession('s1', 'title');
  assert.equal(target.chatId, 'oc_user_group');
  assert.equal(router.calls[0].create, false, 'the group is only looked up, never created, at this step');
});

test('the workspace\'s own group wins over the chat the user last wrote in', async () => {
  // 2026-11-30: 「工作区对应的群聊不对，现在所有的都会转移到 dshswitch 上」. The
  // recent-chat fallback used to come BEFORE the workspace group, and since the one
  // chat the user had written in was dshswitch, every workspace's cards went there.
  const router = fakeRouter({ created: { chatId: 'oc_plugin_group', rootId: null, workspaceId: 'w1', path: 'D:/w' } });
  const stateStore = { state: { recentChats: { oc_dshswitch_group: { ts: 900 } }, desktopSessions: {}, badChats: {} }, scheduleSave() {} };
  const { bridge } = bridgeWith({ groupRouter: router, stateStore });

  const target = await bridge.deliveryForSession('s1', 'title');
  assert.equal(target.chatId, 'oc_plugin_group', 'the session\'s workspace decides where its cards go');
  assert.equal(target.fallback, false);
  assert.equal(router.calls.some((call) => call.create !== false), true, 'a workspace with no group gets one, rather than borrowing a chat');
});

test('a session with no workspace at all still reaches the chat the user last wrote in', async () => {
  const router = fakeRouter({ bound: null, created: null });
  const stateStore = { state: { recentChats: { oc_real_group: { ts: 900 } }, desktopSessions: {}, badChats: {} }, scheduleSave() {} };
  const { bridge } = bridgeWith({ groupRouter: router, stateStore });

  const target = await bridge.deliveryForSession('s1', 'title');
  assert.equal(target.chatId, 'oc_real_group', 'v1\'s 「最近与该 agent 交互过的聊天」 is the last resort, not the first');
  assert.equal(target.fallback, true);
});

test('create:false (the completion notice) uses a group that exists instead of the recent chat', async () => {
  // `create: false` now means 「do not OPEN a group」, not 「ignore the one this workspace
  // already has」 — the router returns the existing (even plugin-created) group at the
  // lookup step, so the notice never lands in a stranger's chat when a group exists.
  const router = fakeRouter({
    bound: { chatId: 'oc_plugin_group', rootId: null, workspaceId: 'w1', path: 'D:/w' },
    created: { chatId: 'oc_plugin_group', rootId: null, workspaceId: 'w1', path: 'D:/w' },
  });
  const stateStore = { state: { recentChats: { oc_dshswitch_group: { ts: 900 } }, desktopSessions: {}, badChats: {} }, scheduleSave() {} };
  const { bridge } = bridgeWith({ groupRouter: router, stateStore });

  const target = await bridge.deliveryForSession('s1', 'title', { create: false });
  assert.equal(target.chatId, 'oc_plugin_group');
  assert.equal(router.calls.length, 1, 'only the lookup ran; nothing was opened');
});

test('a plugin-created group is still used when nothing else exists', async () => {
  const router = fakeRouter({ created: { chatId: 'oc_plugin_group', rootId: null, workspaceId: 'w1', path: 'D:/w' } });
  const stateStore = { state: { recentChats: {}, desktopSessions: {}, badChats: {} }, scheduleSave() {} };
  const { bridge } = bridgeWith({ groupRouter: router, stateStore });

  const target = await bridge.deliveryForSession('s1');
  assert.equal(target.chatId, 'oc_plugin_group');
  assert.equal(router.calls.some((call) => call.create !== false), true, 'creation is only the last resort');
});

test('a chat on the 24h blacklist is skipped', async () => {
  const stateStore = {
    state: {
      recentChats: { oc_dead: { ts: 900 }, oc_alive: { ts: 800 } },
      badChats: { oc_dead: { ts: 999 } },
      desktopSessions: {},
    },
    scheduleSave() {},
  };
  const { bridge } = bridgeWith({ stateStore });
  const target = await bridge.deliveryForSession('s1');
  assert.equal(target.chatId, 'oc_alive');
});

test('a session sent back to the desktop is not delivered at all', async () => {
  const stateStore = {
    state: { recentChats: { oc_real: { ts: 900 } }, badChats: {}, desktopSessions: { s1: { until: 2000 } } },
    scheduleSave() {},
  };
  const { bridge } = bridgeWith({ stateStore });
  assert.equal(await bridge.deliveryForSession('s1'), null);
});

// --- remembering where the user talks ---------------------------------------

test('a message dropped by a gate still records the chat as the place to reach the user', async () => {
  const rest = fakeRest();
  const { createRuntime } = await import('../../src/host/runtime.js');
  const { createRoutingStore } = await import('../../src/host/routing/store.js');
  const state = { recentChats: {}, desktopSessions: {}, badChats: {}, groupCache: {}, topicRoots: {}, routing: createRoutingStore({}).snapshot() };
  const stateStore = { state, scheduleSave() {} };
  const runtime = createRuntime({
    rest,
    sessions: { async listSessions() { return []; }, async followSession() { return { close() {} }; }, unfollowSession() {}, isFollowing() { return false; }, closeAll() {} },
    routing: createRoutingStore({}),
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }) },
    interactions: { current: () => null },
    progress: { create: () => ({}), apply: () => false, render: () => ({}), takeDirty: () => false },
    stateStore,
    notifyOnComplete: false,
    behaviour: { groupOnly: false, groupReplyAll: false },
    logger: { info() {}, warn() {}, error() {} },
  });
  const result = await runtime.handleInbound({
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: 'ou_me' } },
      message: { message_id: 'om_1', chat_id: 'oc_quiet_group', chat_type: 'group', content: JSON.stringify({ text: '没有 @ 的一句话' }) },
    },
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'needs-mention');
  assert.deepEqual(Object.keys(state.recentChats), ['oc_quiet_group'], 'the group is remembered anyway');
});

// --- the notice card --------------------------------------------------------

test('the notice shows the session title, not the id', async () => {
  const card = await noticeCardFor({ title: '论文第三章返修' });
  const text = cardText(card);
  assert.match(text, /论文第三章返修/);
  assert.doesNotMatch(text, /session-[0-9a-f]{8}/, 'the raw id is not what identifies the work');
  // The header says what happened; the session's name is the body's first line.
  assert.equal(card.header.title.content, '✅ [DSH] 任务完成');
  assert.match(text, /\*\*会话\*\*：论文第三章返修/);
});

test('without a title the id is a footnote, and the header stays readable', async () => {
  const card = await noticeCardFor({ title: '' });
  const text = cardText(card);
  assert.match(text, /会话 ID/);
  assert.equal(card.header.title.content, '✅ [DSH] 任务完成');
});

/**
 * Build the card the same way the runtime does, without standing up the whole orchestrator:
 * `desktopNoticeCard` is private, so this goes through the public path — an external turn end
 * for a session whose title resolver returns `title`.
 */
async function noticeCardFor({ title }) {
  const rest = fakeRest();
  const { createRuntime } = await import('../../src/host/runtime.js');
  const { createRoutingStore } = await import('../../src/host/routing/store.js');
  const runtime = createRuntime({
    rest,
    sessions: {
      async listSessions() { return []; },
      async followSession() { return { close() {} }; },
      unfollowSession() {}, isFollowing() { return false; }, closeAll() {},
    },
    routing: createRoutingStore({}),
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }) },
    interactions: { current: () => null },
    progress: { create: () => ({}), apply: () => false, render: () => ({}), takeDirty: () => false },
    notifyOnComplete: true,
    behaviour: { groupOnly: false },
    logger: { info() {}, warn() {}, error() {} },
    sessionTitle: async () => title,
    bridge: { deliveryForSession: async () => ({ chatId: 'oc_group', rootId: 'omt_topic' }) },
  });
  await runtime.handleExternalSessionEvent(
    { id: 'session-abcdef12' },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  );
  if (rest.sent.length === 0) throw new Error('no notice was sent');
  if (process.env.DEBUG_NOTICE === '1') console.log('SENT:', JSON.stringify(rest.sent));
  return rest.sent[0].card;
}
