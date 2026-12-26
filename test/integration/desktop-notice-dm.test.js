/**
 * Where a desktop completion notice goes, and when it is worth sending at all.
 *
 * Three corrections, each from a report:
 *
 *  1. 「任务完成的提示不应在群里说，应该在智能体里说」 — v1's hook posted to the owner's DM
 *     (`/im/v1/messages?receive_id_type=open_id`); a group is simply the wrong place for a
 *     personal completion notice.
 *  2. 「现在会话智能体完成都会发送提醒」 — the trace showed twelve notices in eleven minutes,
 *     three of them in the same millisecond: subagents finishing in a batch. A subagent is
 *     machinery, not a conversation, and a two-second reply is not a job.
 *  3. The title must be there (it is now resolved from the projection).
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createRuntime } from '../../src/host/runtime.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { cardText } from '../support/card-text.js';

const OWNER = 'ou_owner';

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: `om_${sent.length}` }; },
    async sendCardToOpenId(openId, card) { sent.push({ kind: 'dm-card', openId, card }); return { messageId: `om_${sent.length}` }; },
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: `om_${sent.length}` }; },
    async sendTextToOpenId(openId, text) { sent.push({ kind: 'dm-text', openId, text }); return { messageId: `om_${sent.length}` }; },
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: `om_${sent.length}` }; },
    async replyCard(messageId, card) { sent.push({ kind: 'reply-card', messageId, card }); return { messageId: `om_${sent.length}` }; },
    async updateCard() {},
    async urgent(messageId, openId) { sent.push({ kind: 'urgent', messageId, openId }); },
    lastCard() { return this.sent.filter((entry) => entry.card !== undefined).at(-1)?.card; },
  };
}

function harness(options = {}) {
  const rest = fakeRest();
  const clock = options.clock ?? (() => 1_000_000);
  const runtime = createRuntime({
    rest,
    sessions: {
      async listSessions() { return options.sessions ?? []; },
      async followSession() { return { close() {} }; },
      unfollowSession() {}, isFollowing() { return false; }, closeAll() {},
    },
    routing: createRoutingStore({}),
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }) },
    interactions: { current: () => null },
    progress: { create: () => ({}), apply: () => false, render: () => ({}), takeDirty: () => false, cancel: (card) => card },
    notifyOnComplete: true,
    behaviour: { groupOnly: false, ...(options.behaviour ?? {}) },
    feishu: { allowFrom: [], ownerOpenId: options.owner ?? OWNER },
    logger: { info() {}, warn() {}, error() {} },
    now: clock,
    sessionTitle: async () => options.title ?? '论文第三章',
    bridge: { deliveryForSession: async () => options.chat ?? { chatId: 'oc_group', rootId: null } },
  });
  return { runtime, rest };
}

const start = (at = 1_000_000) => ({ type: 'turn/start', time: at, data: {} });
const end = (at = 1_010_000, kind = 'completed') => ({ type: 'turn/end', time: at, data: { reason: { kind } } });

test('a completed desktop turn is announced in the bot DM, never in a group', async () => {
  const { runtime, rest } = harness();
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, start(1_000_000));
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, end(1_200_000));

  assert.equal(rest.sent.length, 1);
  const notice = rest.sent[0];
  assert.equal(notice.kind, 'dm-card', 'v1 posted the notice to the owner open_id');
  assert.equal(notice.openId, OWNER);
  assert.match(cardText(notice.card), /论文第三章/);
});

test('the header is the news, and the title is the body\'s first line', async () => {
  const { runtime, rest } = harness({ title: '第三章返修' });
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, start(1_000_000));
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, end(1_200_000));

  const card = rest.lastCard();
  assert.equal(card.header.title.content, '✅ [DSH] 任务完成', 'the header carries no title suffix');
  assert.match(cardText(card), /\*\*会话\*\*：第三章返修/, 'the title still identifies the session');
});

test('a subagent finishing never notifies', async () => {
  const { runtime, rest } = harness();
  const subagent = { id: '87654321-4321-4321-8321-cba987654321', header: { origin: 'subagent' } };
  await runtime.handleExternalSessionEvent(subagent, start(1_000_000));
  await runtime.handleExternalSessionEvent(subagent, end(1_200_000));
  assert.deepEqual(rest.sent, [], 'subagents are machinery, not conversations');
});

test('a short turn stays quiet, a long one is announced', async () => {
  const { runtime, rest } = harness({ behaviour: { completionMinSeconds: 60 } });

  await runtime.handleExternalSessionEvent({ id: 'quick' }, start(1_000_000));
  await runtime.handleExternalSessionEvent({ id: 'quick' }, end(1_010_000)); // 10 s
  assert.deepEqual(rest.sent, [], 'a two-second reply is not a task');

  await runtime.handleExternalSessionEvent({ id: 'long' }, start(2_000_000));
  await runtime.handleExternalSessionEvent({ id: 'long' }, end(2_200_000)); // 200 s
  assert.equal(rest.sent.length, 1);
  assert.equal(rest.sent[0].kind, 'dm-card');
});

test('the threshold can be switched off, which restores v1\'s every-turn behaviour', async () => {
  const { runtime, rest } = harness({ behaviour: { completionMinSeconds: 0 } });
  await runtime.handleExternalSessionEvent({ id: 'quick' }, start(1_000_000));
  await runtime.handleExternalSessionEvent({ id: 'quick' }, end(1_000_001));
  assert.equal(rest.sent.length, 1);
});

test('a turn that started before the plugin was watching is still announced', async () => {
  // No `turn/start` seen: the elapsed time is unknown, and swallowing the notice for a job
  // that was already running when the plugin activated is the worse mistake.
  const { runtime, rest } = harness();
  await runtime.handleExternalSessionEvent({ id: 'orphan' }, end(1_200_000));
  assert.equal(rest.sent.length, 1);
});

test('without an owner the notice falls back to the chat resolution', async () => {
  const { runtime, rest } = harness({ owner: '' });
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, start(1_000_000));
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, end(1_200_000));
  assert.equal(rest.sent[0].kind, 'card');
  assert.equal(rest.sent[0].chatId, 'oc_group');
});

test('a failed DM still reaches the user through the fallback chat', async () => {
  const { runtime, rest } = harness();
  rest.sendCardToOpenId = async () => { throw new Error('bot has no DM channel'); };
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, start(1_000_000));
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, end(1_200_000));

  const fallback = rest.sent.find((entry) => entry.kind === 'card');
  assert.ok(fallback !== undefined, 'the notice is not lost');
  assert.equal(fallback.chatId, 'oc_group');
});

test('the per-session throttle still applies to the DM path', async () => {
  let clock = 1_000_000;
  const { runtime, rest } = harness({ clock: () => clock, behaviour: { completionThrottleSeconds: 180 } });
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, start(clock));
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, end(clock + 200_000));
  assert.equal(rest.sent.length, 1);

  clock += 10_000;
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, start(clock));
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, end(clock + 200_000));
  assert.equal(rest.sent.length, 1, 'inside the throttle window it stays quiet');

  clock += 200_000;
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, start(clock));
  await runtime.handleExternalSessionEvent({ id: 'session-1' }, end(clock + 200_000));
  assert.equal(rest.sent.length, 2);
});

test('a subagent message never overwrites the parent notice text either', async () => {
  const { runtime, rest } = harness();
  const subagent = { id: 'child-1', header: { origin: 'subagent' } };
  await runtime.handleExternalSessionEvent(subagent, { type: 'assistant/message', data: { content: [{ type: 'text', text: '内部的' }] } });
  await runtime.handleExternalSessionEvent({ id: 'parent-1' }, { type: 'assistant/message', data: { content: [{ type: 'text', text: '真正的结果' }] } });
  await runtime.handleExternalSessionEvent({ id: 'parent-1' }, end(1_200_000));
  assert.match(cardText(rest.lastCard()), /真正的结果/);
});

test('the notice fallback never creates a group just to deliver itself', async () => {
  // The DM is the primary channel; if the chat fallback were allowed to create, a failed
  // DM would produce exactly the 「通知跑到一个陌生群里」 the user reported.
  const asked = [];
  const { runtime, rest } = harness({ owner: '' });
  runtime; // the harness runtime is built with a bridge that records nothing: rebuild below
  const { createRuntime } = await import('../../src/host/runtime.js');
  const { createRoutingStore } = await import('../../src/host/routing/store.js');
  const local = createRuntime({
    rest,
    sessions: { async listSessions() { return []; }, async followSession() { return { close() {} }; }, unfollowSession() {}, isFollowing() { return false; }, closeAll() {} },
    routing: createRoutingStore({}),
    quiet: { evaluate: async () => ({ enabled: false, quiet: false }) },
    interactions: { current: () => null },
    progress: { create: () => ({}), apply: () => false, render: () => ({}), takeDirty: () => false, cancel: (c) => c },
    notifyOnComplete: true,
    behaviour: { groupOnly: false, completionMinSeconds: 0 },
    feishu: { allowFrom: [], ownerOpenId: '' },
    logger: { info() {}, warn() {}, error() {} },
    now: () => 1_000_000,
    bridge: {
      deliveryForSession: async (sessionId, title, options = {}) => {
        asked.push(options);
        return { chatId: 'oc_existing', rootId: null };
      },
    },
  });
  await local.handleExternalSessionEvent({ id: 'session-9' }, end(1_200_000));
  assert.deepEqual(asked[0], { create: false }, 'the notice must not be allowed to open a group');
  assert.equal(rest.sent[0].kind, 'card');
});
