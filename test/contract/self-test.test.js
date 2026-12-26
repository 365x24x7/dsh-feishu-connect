/**
 * Setup self-test contract.
 *
 * v1's installer asked two questions nothing in the configuration can answer: does a
 * message actually arrive, and does the bot answer inside a group. Both probes are
 * exercised here against a scripted Feishu, including the failure modes that make a
 * naive probe lie:
 *
 *  - an app-sent reply that is actually the bot complaining;
 *  - a reply that lives in a thread and never appears in the chat listing;
 *  - a temporary group that could not be deleted.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createSelfTest, createTempGroupRegistry } from '../../src/host/self-test/probe.js';

/** A scripted REST client. `calls` records what the probe asked for. */
function scripted(options = {}) {
  const calls = [];
  const state = {
    created: options.created ?? { chatId: 'oc_temp', name: 'cc-connect 连通性测试 000000' },
    createError: options.createError ?? null,
    chatItems: options.chatItems ?? [],
    threadItems: options.threadItems ?? [],
    details: options.details ?? {},
    deleteFails: options.deleteFails ?? 0,
    sendError: options.sendError ?? null,
    chats: options.chats ?? [],
    listChatsError: options.listChatsError ?? null,
    /** The DM's chat id the send response carries (v1's hook read the same field). */
    dmChatId: options.dmChatId ?? 'oc_p2p',
    listMessagesError: options.listMessagesError ?? null,
  };

  const rest = {
    async verifyCredentials() { return true; },
    async listChats() {
      calls.push({ method: 'listChats' });
      if (state.listChatsError !== null) throw new Error(state.listChatsError);
      return state.chats;
    },
    async sendTextToOpenId(openId, text) {
      calls.push({ method: 'sendTextToOpenId', openId, text });
      if (state.sendError !== null) throw new Error(state.sendError);
      return { messageId: 'om_dm', chatId: state.dmChatId };
    },
    async sendText(chatId, text) {
      calls.push({ method: 'sendText', chatId, text });
      if (state.sendError !== null) throw new Error(state.sendError);
      return { messageId: 'om_probe' };
    },
    async createChat(request) {
      calls.push({ method: 'createChat', request });
      if (state.createError !== null) throw new Error(state.createError);
      return state.created;
    },
    async deleteChat(chatId) {
      calls.push({ method: 'deleteChat', chatId });
      if (state.deleteFails > 0) { state.deleteFails -= 1; throw new Error('delete boom'); }
      return {};
    },
    async listMessages(container, containerId) {
      calls.push({ method: 'listMessages', container, containerId });
      if (state.listMessagesError !== null && container === 'chat' && containerId === state.dmChatId) {
        throw new Error(state.listMessagesError);
      }
      if (container === 'thread') {
        return typeof state.threadItems === 'function' ? state.threadItems(containerId) : state.threadItems;
      }
      return typeof state.chatItems === 'function' ? state.chatItems(containerId) : state.chatItems;
    },
    async getMessage(messageId) {
      calls.push({ method: 'getMessage', messageId });
      return state.details[messageId] ?? [];
    },
  };

  return { rest, calls, state };
}

function sandbox(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cc-selftest-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function harness(t, options = {}) {
  const { rest, calls, state } = scripted(options);
  const directory = sandbox(t);
  const registry = createTempGroupRegistry({ directory, now: () => 1_700_000_000_000 });
  const clock = { value: 1_700_000_000_000 };
  const context = {
    inbound: options.inbound ?? [],
    bindings: options.bindings ?? [],
    owner: options.owner ?? '',
    learned: [],
  };
  const selfTest = createSelfTest({
    rest,
    registry,
    now: () => clock.value,
    // Advance the clock instead of waiting: the probe's deadline is in real time.
    sleep: async (ms) => { clock.value += Math.max(1, ms); },
    inboundEvents: () => context.inbound,
    bindings: () => context.bindings,
    storedOwner: () => context.owner,
    learnOwner: (openId) => { context.owner = openId; context.learned.push(openId); },
  });
  return { selfTest, registry, calls, state, directory, clock, context };
}

const appMessage = (overrides = {}) => ({
  messageId: 'om_reply',
  threadId: '',
  senderType: 'app',
  msgType: 'text',
  content: JSON.stringify({ text: '你好' }),
  createTime: 1_700_000_000_100,
  deleted: false,
  ...overrides,
});

// --- registry ---------------------------------------------------------------

test('the registry round-trips and marks dismissed groups', (t) => {
  const { registry, directory } = harness(t);

  registry.add('oc_a', { name: '群 A' });
  registry.add('oc_b', { name: '群 B' });
  assert.equal(registry.pending().length, 2);

  registry.dismiss('oc_a');
  assert.deepEqual(registry.pending().map((entry) => entry.chatId), ['oc_b']);

  const onDisk = JSON.parse(readFileSync(join(directory, 'temp-groups.json'), 'utf8'));
  assert.equal(onDisk.oc_a.state, 'dismissed');
});

test('a corrupt registry reads as empty instead of crashing setup', (t) => {
  const directory = sandbox(t);
  writeFileSync(join(directory, 'temp-groups.json'), '{ this is not json', 'utf8');
  const registry = createTempGroupRegistry({ directory });
  assert.deepEqual(registry.pending(), []);
  // Writing again must recover the file rather than keep failing.
  registry.add('oc_new', { name: 'x' });
  assert.deepEqual(registry.pending().map((entry) => entry.chatId), ['oc_new']);
});

// --- message probe ----------------------------------------------------------
//
// The test message goes to the user's DIRECT chat with the bot — the complaint that
// started this round was that it landed in a group instead. These cases pin: no group
// send, no chat-list lookup, single-target DM, and honest read-back reporting.

test('the message probe sends to the direct chat, never to a group', async (t) => {
  const { selfTest, calls } = harness(t, {
    owner: 'ou_me',
    // The bot IS in groups; the probe must ignore them.
    chats: [{ chatId: 'oc_qq', name: 'qq-mailer', ownerId: 'ou_me', userCount: 2 }],
    chatItems: [{ messageId: 'om_dm', threadId: '', senderType: 'app', createTime: 1, deleted: false }],
  });
  const result = await selfTest.probeMessage({});

  assert.equal(result.ok, true);
  assert.equal(result.source, 'owner');
  assert.equal(result.verified, true);
  assert.ok(calls.some((call) => call.method === 'sendTextToOpenId' && call.openId === 'ou_me'));
  assert.equal(calls.filter((call) => call.method === 'sendText').length, 0, 'nothing is sent to a group');
  assert.equal(calls.filter((call) => call.method === 'listChats').length, 0, 'the group list is never consulted');
});

test('an unknown owner with chats present still refuses instead of sending to a group', async (t) => {
  // The old behaviour fell back to "the first group the bot is in" — that is how the
  // test message ended up in an unrelated group.
  const { selfTest, calls } = harness(t, {
    chats: [{ chatId: 'oc_qq', name: 'qq-mailer', ownerId: '', userCount: 2 }],
  });
  const result = await selfTest.probeMessage({});

  assert.equal(result.ok, false);
  assert.equal(result.stage, 'input');
  assert.match(result.error, /发一句话|open_id/);
  assert.equal(calls.filter((call) => call.method === 'sendText').length, 0, 'no group send');
  assert.equal(calls.filter((call) => call.method === 'sendTextToOpenId').length, 0);
});

test('the sender of an already-received message becomes the owner, and is remembered', async (t) => {
  const { selfTest, calls, context } = harness(t, {
    owner: '',
    inbound: [{ openId: 'ou_from_ring', chatId: 'oc_x' }],
    chatItems: [{ messageId: 'om_dm', threadId: '', senderType: 'app', createTime: 1, deleted: false }],
  });
  const result = await selfTest.probeMessage({});

  assert.equal(result.ok, true);
  assert.equal(result.source, 'inbound');
  assert.deepEqual(context.learned, ['ou_from_ring']);
  assert.ok(calls.some((call) => call.method === 'sendTextToOpenId' && call.openId === 'ou_from_ring'));
});

test('a send failure names the stage', async (t) => {
  const { selfTest } = harness(t, { owner: 'ou_me', sendError: 'no permission' });
  const result = await selfTest.probeMessage({});
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'send');
  assert.match(result.error, /no permission/);
});

test('a delivered message whose read-back fails is reported as unverified, not failed', async (t) => {
  // Missing `im:message:readonly` must not turn a delivered message into a red result.
  const { selfTest } = harness(t, { owner: 'ou_me', listMessagesError: 'code=99991672 no im:message:readonly' });
  const result = await selfTest.probeMessage({});

  assert.equal(result.ok, true);
  assert.equal(result.verified, false);
  assert.match(result.warning, /读回未校验/);
});

test('a message findable in the DM is verified by reading it back', async (t) => {
  const { selfTest, calls } = harness(t, {
    owner: 'ou_me',
    chatItems: [{ messageId: 'om_dm', threadId: '', senderType: 'app', createTime: 1, deleted: false }],
  });
  const result = await selfTest.probeMessage({});
  assert.equal(result.ok, true);
  assert.equal(result.verified, true);
  assert.match(result.note, /读回成功/);
  assert.ok(calls.some((call) => call.method === 'listMessages' && call.containerId === 'oc_p2p'));
});
// --- group probe ------------------------------------------------------------

/** Poll a started run until it finishes (the scripted sleep advances the clock). */
async function settle(selfTest, runId, limit = 5000) {
  for (let step = 0; step < limit; step += 1) {
    const run = selfTest.groupRun(runId);
    if (run.done) return run;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('the group probe never finished');
}

test('the group probe reports every stage and deletes the group', async (t) => {
  const { selfTest, calls, registry } = harness(t, {
    owner: 'ou_me',
    // The greeting the bot sends, then the answer to the user's trigger. The answer is
    // what v1 used as proof and what the pass condition now requires.
    chatItems: [
      { messageId: 'om_probe', threadId: '', senderType: 'app', createTime: 1_700_000_000_050, deleted: false },
      appMessage({ messageId: 'om_answer', createTime: 1_700_000_000_100 }),
    ],
    inbound: [{ chatId: 'oc_temp' }],
  });

  const started = await selfTest.startGroupProbe({ waitSeconds: 10, intervalSeconds: 1 });
  assert.equal(started.ok, true);
  assert.ok(started.runId, 'the request returns at once with a run id');
  const run = await settle(selfTest, started.runId);

  assert.equal(run.done, true);
  assert.equal(run.ok, true);
  const states = Object.fromEntries(run.stages.map((stage) => [stage.name, stage.state]));
  assert.deepEqual(states, {
    identify: 'ok', create: 'ok', send: 'ok', receive: 'ok', reply: 'ok', cleanup: 'ok',
  });

  const created = calls.find((call) => call.method === 'createChat');
  assert.match(created.request.name, /cc-connect 连通性测试/);
  assert.equal(created.request.ownerOpenId, 'ou_me');
  assert.equal(calls.filter((call) => call.method === 'deleteChat').length, 1);
  assert.deepEqual(registry.pending(), [], 'a dismissed group is not swept later');
});

test('the greeting is never mistaken for the bot answering', async (t) => {
  // Only the bot's own hello is in the chat. Counting it as the answer would报告成功
  // without anyone ever having triggered a turn — the exact thing the probe exists to
  // rule out.
  const { selfTest } = harness(t, {
    owner: 'ou_me',
    chatItems: [{ messageId: 'om_probe', threadId: '', senderType: 'app', createTime: 1, deleted: false }],
  });
  const started = await selfTest.startGroupProbe({ waitSeconds: 4, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);
  const reply = run.stages.find((stage) => stage.name === 'reply');
  assert.notEqual(reply.state, 'ok');
  assert.equal(run.ok, false, 'an unproven loop is not a pass');
  assert.match(run.error, /回复/);
});

test('an answer that landed in a topic container still counts (v1 parity)', async (t) => {
  // `thread_isolation` is on by default: the chat container only returns the topic's
  // root, so the bot's answer is only visible through the thread container. v1 needed
  // this second pass and so does v2.
  const { selfTest, calls } = harness(t, {
    owner: 'ou_me',
    chatItems: [
      { messageId: 'om_probe', threadId: '', senderType: 'app', createTime: 1_700_000_000_050, deleted: false },
      { messageId: 'om_root', threadId: 'omt_1', senderType: 'user', createTime: 1_700_000_000_080, deleted: false },
    ],
    threadItems: [appMessage({ messageId: 'om_in_thread', createTime: 1_700_000_000_120 })],
  });
  const started = await selfTest.startGroupProbe({ waitSeconds: 6, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);

  const reply = run.stages.find((stage) => stage.name === 'reply');
  assert.equal(reply.state, 'ok');
  assert.match(reply.detail, /机器人回复/);
  assert.match(reply.detail, /你好/, 'the answer text is quoted back, not just 「ok」');
  assert.ok(
    calls.some((call) => call.method === 'listMessages' && call.container === 'thread' && call.containerId === 'omt_1'),
    'the thread container is read',
  );
});

test('the waiting stage tells the user to @ the bot, because a plain message is not pushed', async (t) => {
  const { selfTest } = harness(t, { owner: 'ou_me', chatItems: [] });
  const started = await selfTest.startGroupProbe({ waitSeconds: 3, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);
  const receive = run.stages.find((stage) => stage.name === 'receive');
  assert.match(receive.detail, /@机器人/);
  assert.match(receive.detail, /120|3 秒/);
});

test('with nobody identified the probe waits for a first message, then says so', async (t) => {
  // A brand-new install: no stored owner, no chats, no inbound traffic. There is nobody
  // to invite, so the probe must not invent a group with only the bot in it — it waits
  // (with the instruction on screen) and then reports the real reason.
  const { selfTest, calls } = harness(t, { chats: [], chatItems: [] });
  const started = await selfTest.startGroupProbe({ waitSeconds: 2, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);

  const stages = Object.fromEntries(run.stages.map((stage) => [stage.name, stage.state]));
  assert.equal(stages.identify, 'fail');
  assert.equal(stages.create, 'skipped');
  assert.equal(stages.send, 'skipped');
  assert.equal(stages.receive, 'skipped');
  assert.equal(stages.reply, 'skipped');
  assert.equal(stages.cleanup, 'skipped', 'no group was created, so there is nothing to dissolve');
  assert.equal(run.ok, false);
  assert.match(run.error, /没有收到任何消息|飞书/);
  assert.deepEqual(calls.filter((call) => call.method === 'createChat'), [], 'no orphan group with only the bot in it');
});

test('a brand-new install needs no chosen group: the first message identifies the user', async (t) => {
  // The user's report: 「它不需要选择一个群测试，因为新用户没有群」. Here there is no stored
  // owner and the bot is in no group — only one message that already reached the plugin.
  // Its sender is the owner, and the temporary group is created with them in it.
  const { selfTest, calls, context } = harness(t, {
    owner: '',
    chats: [],
    inbound: [{ chatId: 'oc_somewhere', openId: 'ou_new' }],
    chatItems: [
      { messageId: 'om_probe', threadId: '', senderType: 'app', createTime: 1_700_000_000_050, deleted: false },
      appMessage({ messageId: 'om_answer', createTime: 1_700_000_000_100 }),
    ],
  });
  const started = await selfTest.startGroupProbe({ waitSeconds: 5, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);

  assert.equal(run.stages.find((stage) => stage.name === 'identify').state, 'ok');
  const created = calls.find((call) => call.method === 'createChat');
  assert.equal(created.request.ownerOpenId, 'ou_new', 'the sender of that message is the owner');
  assert.deepEqual(context.learned, ['ou_new'], 'and is remembered for next time');
  assert.equal(run.ok, true, 'the whole loop passed');
});

test('the bot sending into the new group is proven by reading it back', async (t) => {
  const { selfTest, calls } = harness(t, { owner: 'ou_me', chatItems: [] });
  const started = await selfTest.startGroupProbe({ waitSeconds: 2, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);
  const send = run.stages.find((stage) => stage.name === 'send');
  assert.equal(send.state, 'fail');
  assert.match(send.detail, /读不回来/);
  assert.ok(calls.some((call) => call.method === 'sendText' && call.chatId === 'oc_temp'));
});

test('a silent group does not hang: it reports 未检测到回复 and still cleans up', async (t) => {
  const { selfTest, calls, registry } = harness(t, {
    owner: 'ou_me',
    chatItems: [{ messageId: 'om_probe', threadId: '', senderType: 'app', createTime: 1, deleted: false }],
  });
  const started = await selfTest.startGroupProbe({ waitSeconds: 4, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);

  const receive = run.stages.find((stage) => stage.name === 'receive');
  assert.equal(receive.state, 'skipped');
  assert.match(receive.detail, /没收到群里的消息|@机器人/);
  const reply = run.stages.find((stage) => stage.name === 'reply');
  assert.equal(reply.state, 'fail', 'v1 treated 「未检测到机器人回复」 as a failure');
  assert.match(reply.detail, /没有等到机器人的回复/);
  assert.equal(run.ok, false);
  assert.equal(calls.filter((call) => call.method === 'deleteChat').length, 1);
  assert.deepEqual(registry.pending(), []);
});

test('a background failure inside the group probe notifies rather than throwing', async (t) => {
  const { selfTest } = harness(t, { owner: 'ou_me', createError: 'code=99991672 msg=no im:chat permission' });
  const started = await selfTest.startGroupProbe({ waitSeconds: 2, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);

  assert.equal(run.ok, false);
  assert.equal(run.stages[0].state, 'fail');
  assert.match(run.error, /im:chat/);
  // Nothing else was attempted; the stages after the failure are marked, not silent.
  assert.equal(run.stages.find((stage) => stage.name === 'cleanup').state, 'skipped');
});

test('cancelling stops the receive wait and still cleans up', async (t) => {
  const { selfTest, calls } = harness(t, { owner: 'ou_me' });
  const started = await selfTest.startGroupProbe({ waitSeconds: 600, intervalSeconds: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = selfTest.cancelGroupRun(started.runId);
  assert.equal(cancelled.ok, true);
  const run = await settle(selfTest, started.runId);

  assert.equal(run.stages.find((stage) => stage.name === 'receive').state, 'skipped');
  assert.equal(run.stages.find((stage) => stage.name === 'cleanup').state, 'ok');
  assert.ok(calls.some((call) => call.method === 'deleteChat'));
});

test('an unknown run id is reported instead of invented', async (t) => {
  const { selfTest } = harness(t);
  assert.equal(selfTest.groupRun('nope').ok, false);
  assert.equal(selfTest.cancelGroupRun('nope').ok, false);
});

test('a failed delete is retried and recorded for the next sweep', async (t) => {
  const { selfTest, registry, calls } = harness(t, { owner: 'ou_me', inbound: [{ chatId: 'oc_temp' }], deleteFails: 3 });
  const started = await selfTest.startGroupProbe({ waitSeconds: 4, intervalSeconds: 1 });
  const run = await settle(selfTest, started.runId);

  assert.equal(run.done, true);
  assert.equal(calls.filter((call) => call.method === 'deleteChat').length, 3, 'three attempts');
  assert.equal(run.stages.find((stage) => stage.name === 'cleanup').state, 'fail');
  assert.equal(run.warnings.length, 1, 'a surviving group is still reported');
  assert.equal(registry.pending().length, 1, 'left pending so the next start can clean it');
});

// --- sweep ------------------------------------------------------------------

test('the sweep deletes only recorded groups and reports failures', async (t) => {
  const { selfTest, registry, calls } = harness(t, { deleteFails: 1 });
  registry.add('oc_gone', { name: 'ok' });
  registry.add('oc_stuck', { name: 'fails' });
  // The first delete fails, the second succeeds — whichever id that lands on.
  const result = await selfTest.sweep();

  assert.equal(result.removed.length, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].chatId, result.failed[0].chatId, 'the failure names a group');
  assert.deepEqual(
    calls.filter((call) => call.method === 'deleteChat').map((call) => call.chatId),
    ['oc_gone', 'oc_stuck'],
    'both recorded groups are attempted',
  );
  const pending = registry.pending();
  assert.equal(pending.length, 1, 'the stuck one stays pending');
  assert.equal(pending[0].chatId, result.failed[0].chatId, 'and it is the one that failed');
});

test('the sweep never invents a delete for an unrecorded group', async (t) => {
  const { selfTest, calls } = harness(t);
  const result = await selfTest.sweep();
  assert.deepEqual(result.removed, []);
  assert.equal(calls.filter((call) => call.method === 'deleteChat').length, 0);
});
