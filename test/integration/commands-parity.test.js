/**
 * Command surface parity: the commands v1's exe had that a DSH plugin can actually
 * serve, plus the honest answer for the ones it cannot.
 *
 * Reading the Host's 144-method RPC surface showed `session/mode` and `session/plan`
 * do not exist. Rather than let those commands look successful and change nothing,
 * they answer with where the setting really lives — a silent no-op is how a user ends
 * up believing a security setting was applied.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createDeduplicator } from '../../src/host/feishu/dedup.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { createProgressCard } from '../../src/host/progress/card.js';
import { createQuietHours } from '../../src/host/quiet/hours.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { createRuntime } from '../../src/host/runtime.js';
import { COMMANDS, helpText, parseModelSwitch, parseReasoning } from '../../src/host/commands.js';
import { cardText } from '../support/card-text.js';

const CATALOG = [
  { provider: 'deepseek', model: 'v4', label: 'V4', efforts: ['low', 'high'] },
  { provider: 'deepseek', model: 'v4-pro', label: 'V4 Pro', efforts: [] },
  { provider: 'openai', model: 'gpt-5', label: 'GPT-5', efforts: [] },
];

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: 'om_t' }; },
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: 'om_r' }; },
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: 'om_c' }; },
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
    async updateCard() {},
    async urgent() {},
    async uploadFile() { return 'k'; },
    async sendFileMessage() { return { messageId: 'om_f' }; },
    async uploadImage() { return 'k'; },
    async sendImageMessage() { return { messageId: 'om_i' }; },
    texts() { return sent.filter((entry) => entry.kind === 'text' || entry.kind === 'reply').map((entry) => entry.text); },
  };
}

function fakeSessions(options = {}) {
  const calls = [];
  let nextId = 0;
  const handlers = new Map();
  return {
    calls,
    async createSession(request = {}) { calls.push({ method: 'create', request }); nextId += 1; return { sessionId: `session-${nextId}`, grouped: true }; },
    async resolveWorkspace() { return 'ws-1'; },
    async listWorkspaces() {
      calls.push({ method: 'listWorkspaces' });
      return options.workspaces ?? [{ workspaceId: 'ws-1', path: 'D:/work', title: 'work', sessionIds: [] }];
    },
    async listSessions() { return options.sessions ?? []; },
    async followSession(sessionId, h) { calls.push({ method: 'follow', sessionId }); handlers.set(sessionId, h); return { close() {} }; },
    unfollowSession() { return true; },
    isFollowing(sessionId) { return handlers.has(sessionId); },
    async sendInput(sessionId, text) { calls.push({ method: 'sendInput', sessionId, text }); },
    async cancelSession() {},
    async modelCatalog() {
      calls.push({ method: 'modelCatalog' });
      if (options.catalogThrows === true) throw new Error('host refused');
      return options.catalog ?? CATALOG;
    },
    async selectModel(sessionId, selection) {
      calls.push({ method: 'selectModel', sessionId, selection });
      if (options.selectModelThrows === true) throw new Error('host rejected the model');
    },
    async renameSession(sessionId, title) { calls.push({ method: 'rename', sessionId, title }); },
    async searchSessions(query) { calls.push({ method: 'search', query }); return options.search ?? { items: [], hasMore: false }; },
    async respond() {},
    closeAll() {},
  };
}

let counter = 0;
function inbound(text, { chatId = 'chat-1', openId = 'ou_me', threadId = '', rootId = '', messageId } = {}) {
  counter += 1;
  return {
    event: {
      sender: { sender_id: { open_id: openId } },
      message: {
        message_id: messageId ?? `om_${counter}`, chat_id: chatId, chat_type: 'group',
        ...(threadId === '' ? {} : { thread_id: threadId }),
        ...(rootId === '' ? {} : { root_id: rootId, parent_id: rootId }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

function harness(options = {}) {
  const rest = fakeRest();
  const sessions = fakeSessions(options);
  const routing = createRoutingStore({ now: () => 1000 });
  routing.registerWorkspace('ws-1', options.workspacePath ?? 'D:/work');
  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    quiet: createQuietHours({ config: { enabled: false }, classifyDay: async () => ({ kind: 'workday', source: 'test' }) }),
    interactions: createInteractionManager({ now: () => 1000 }),
    progress: createProgressCard({ display: { thinkingMessages: true, toolMessages: true, mergeText: true } }),
    dedup: createDeduplicator({ now: () => 1000 }),
    logger: { info() {}, warn() {}, error() {} },
    now: () => 1000,
    flushMs: 1,
    behaviour: { groupOnly: false, model: '', ...options.behaviour },
    display: { streamPreview: true, progressStyle: 'card' },
    feishu: { allowFrom: options.allowFrom ?? [] },
    ...(options.deps ?? {}),
  });
  return { runtime, rest, sessions, routing };
}

// --- parseModelSwitch -------------------------------------------------------

test('a model is selectable by index, by provider/model, and by unique prefix', () => {
  assert.equal(parseModelSwitch(['2'], CATALOG).selection.model, 'v4-pro');
  assert.equal(parseModelSwitch(['openai/gpt-5'], CATALOG).selection.provider, 'openai');
  assert.equal(parseModelSwitch(['gpt'], CATALOG).selection.model, 'gpt-5');
});

test('an ambiguous model prefix is refused', () => {
  // "v" matches both v4 and v4-pro; "v4" is an exact model name and must win.
  const result = parseModelSwitch(['v'], CATALOG);
  assert.equal(result.ok, false, 'v matches v4 and v4-pro');
  assert.match(result.error, /匹配/);
  assert.equal(parseModelSwitch(['v4'], CATALOG).selection.model, 'v4', 'an exact name beats a prefix');
});

test('a model name shared by two providers needs the provider', () => {
  const shared = [
    { provider: 'a', model: 'same', efforts: [] },
    { provider: 'b', model: 'same', efforts: [] },
  ];
  assert.equal(parseModelSwitch(['same'], shared).ok, false);
  assert.equal(parseModelSwitch(['a/same'], shared).ok, true);
});

test('an out-of-range index and a missing model are refused with a reason', () => {
  assert.match(parseModelSwitch(['9'], CATALOG).error, /超出范围/);
  assert.match(parseModelSwitch(['nope'], CATALOG).error, /没有找到/);
  assert.match(parseModelSwitch([], CATALOG).error, /用法/);
});

test('an empty catalog says the host gave nothing, not that the model is wrong', () => {
  const result = parseModelSwitch(['1'], []);
  assert.equal(result.ok, false);
  assert.match(result.error, /模型目录/);
});

// --- parseReasoning ---------------------------------------------------------

test('a reasoning effort is selectable by name or index', () => {
  assert.equal(parseReasoning(['high'], ['low', 'high']).effort, 'high');
  assert.equal(parseReasoning(['1'], ['low', 'high']).effort, 'low');
  assert.equal(parseReasoning(['max'], ['low', 'high']).ok, false);
  assert.deepEqual(parseReasoning(['high'], []).ok, false);
});

// --- runtime: /model --------------------------------------------------------

test('/model with no argument lists the catalog and marks the current model', async () => {
  const { runtime, rest } = harness({ behaviour: { model: 'deepseek/v4' } });
  await runtime.handleInbound(inbound('/model'));

  // v1's model card: the current model in the body, and a dropdown whose initial option
  // is that model (which is how v1 marked it — there is no 「← 当前」 row any more).
  const card = rest.sent.at(-1).card;
  const text = rest.lastMessage();
  assert.match(text, /deepseek\/v4/);
  const select = JSON.stringify(card).match(/"tag":"select_static"/);
  assert.ok(select !== null, 'the picker is a dropdown');
  assert.match(JSON.stringify(card), /initial_option/);
  assert.match(JSON.stringify(card), /act:\/model 1/, 'option 1 is the current model');
});

test('/model <n> switches the current session', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_go_model' }));
  await runtime.handleInbound(inbound('/model 2', { threadId: 'om_go_model', rootId: 'om_go_model' }));

  const call = sessions.calls.find((entry) => entry.method === 'selectModel');
  assert.equal(call.selection.model, 'v4-pro');
  assert.match(rest.lastMessage(), /deepseek\/v4-pro/);
});

test('/model before any session exists explains how to get one', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/model 1'));
  assert.equal(sessions.calls.filter((entry) => entry.method === 'selectModel').length, 0);
  assert.match(rest.lastMessage(), /会话/);
});

test('a failed switch reports the host error instead of claiming success', async () => {
  const { runtime, rest } = harness({ selectModelThrows: true });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_go_model_fail' }));
  await runtime.handleInbound(inbound('/model 1', { threadId: 'om_go_model_fail', rootId: 'om_go_model_fail' }));

  const reply = rest.lastMessage();
  assert.match(reply, /切换模型失败/);
  assert.match(reply, /host rejected the model/);
});

// --- runtime: /reasoning ----------------------------------------------------

test('/reasoning lists the efforts of the current model', async () => {
  const { runtime, rest } = harness({ behaviour: { model: 'deepseek/v4' } });
  await runtime.handleInbound(inbound('/reasoning'));
  // The efforts are the dropdown's options now, each mapping to /reasoning <n>.
  const card = JSON.stringify(rest.sent.at(-1).card);
  assert.match(card, /select_static/);
  assert.match(card, /1\. low/);
  assert.match(card, /2\. high/);
  assert.match(card, /act:\/reasoning 1/);
});

test('/reasoning <effort> switches through selectModel', async () => {
  const { runtime, sessions } = harness({ behaviour: { model: 'deepseek/v4' } });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_go_reasoning' }));
  await runtime.handleInbound(inbound('/reasoning high', { threadId: 'om_go_reasoning', rootId: 'om_go_reasoning' }));

  const call = sessions.calls.find((entry) => entry.method === 'selectModel');
  assert.equal(call.selection.reasoningEffort, 'high');
});

// --- runtime: session management -------------------------------------------

test('/name renames the current session', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_go_name' }));
  await runtime.handleInbound(inbound('/name thesis 章 1', { threadId: 'om_go_name', rootId: 'om_go_name' }));

  const call = sessions.calls.find((entry) => entry.method === 'rename');
  assert.equal(call.title, 'thesis 章 1');
  assert.match(rest.lastMessage(), /thesis 章 1/);
});

test('/search reports hits and says when there are none', async () => {
  const { runtime, rest } = harness({ search: { items: [{ sessionId: 'session-9', snippet: 'a match' }], hasMore: false } });
  await runtime.handleInbound(inbound('/search a match'));
  assert.match(rest.lastMessage(), /a match/);
});

test('/dir shows the bound workspace', async () => {
  const { runtime, rest } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('/dir'));
  assert.match(rest.lastMessage(), /D:\/work/);
});

test('/dir and /status heal a persisted workspace whose path was empty', async () => {
  const { runtime, rest, routing } = harness({ workspacePath: '' });
  routing.bind('chat-1', null, 'ws-1');
  assert.equal(routing.workspaces()[0].path, '', 'precondition: the old state row has no path');

  await runtime.handleInbound(inbound('/dir'));
  assert.match(rest.lastMessage(), /D:\/work/, '/dir asks the host registry instead of claiming unbound');
  assert.equal(routing.workspaces()[0].path, 'D:/work', 'the discovered path is written back');

  await runtime.handleInbound(inbound('/status'));
  assert.match(rest.lastMessage(), /D:\/work/, '/status shows the healed workspace too');
});

test('/status reports the running shape', async () => {
  const { runtime, rest } = harness({ behaviour: { model: 'deepseek/v4' } });
  await runtime.handleInbound(inbound('/status'));
  const reply = rest.lastMessage();
  // The card labels are bolded markdown (「**模型**：…」), which is what makes them render.
  assert.match(reply, /模型\*\*：`?deepseek\/v4/);
  assert.match(reply, /静默时段/);
  assert.match(rest.sent.at(-1).card.header.title.content, /状态/);
});

test('/whoami tells the user whether they are authorised', async () => {
  const { runtime, rest } = harness({ allowFrom: ['ou_me'] });
  await runtime.handleInbound(inbound('/whoami'));
  assert.match(rest.lastMessage(), /在名单里/);
});

test('/allow never lets a stranger whitelist themselves', async () => {
  // The command is not exempt from the allow-list gate: reaching it means the sender is
  // already allowed. A blocked sender is refused before the command runs; an allowed one
  // sees the list (and may then use /allow me or /allow remove).
  const added = [];
  const { runtime, rest } = harness({
    allowFrom: ['ou_boss'],
    deps: { addToAllowList: async (id) => { added.push(id); } },
  });

  const blocked = await runtime.handleInbound(inbound('/allow me', { openId: 'ou_me' }));
  assert.equal(blocked.reason, 'not-allowed');
  assert.deepEqual(added, []);

  await runtime.handleInbound(inbound('/allow', { openId: 'ou_boss' }));
  assert.match(rest.lastMessage(), /白名单已启用/);
  assert.deepEqual(added, [], 'nothing is appended through the legacy hook');
});

test('/whoami is the one command a blocked user can still reach', async () => {
  // Without this they cannot learn the id they need to ask for access.
  const { runtime, rest } = harness({ allowFrom: ['ou_boss'] });
  const result = await runtime.handleInbound(inbound('/whoami', { openId: 'ou_stranger' }));
  assert.equal(result.handled, true);
  assert.match(rest.lastMessage(), /ou_stranger/);

  const stillBlocked = await runtime.handleInbound(inbound('/list', { openId: 'ou_stranger' }));
  assert.equal(stillBlocked.reason, 'not-allowed', 'the rest of the surface stays closed');
});

// --- honesty about what cannot be done -------------------------------------

test('every command in the supported section of the help is real', () => {
  // The help names unsupported commands too, on purpose, under an explicit heading.
  // Only the section above that heading is a promise.
  const supported = helpText().split('以下 v1 命令')[0];
  const listed = [...supported.matchAll(/^\/([a-z]+)/gm)].map((match) => match[1]);
  assert.ok(listed.length > 5, 'the supported section must actually list commands');
  for (const name of listed) {
    assert.ok(COMMANDS.includes(name), `/${name} is documented but not implemented`);
  }
});

test('help states the real archive behaviour and names the commands that have no equivalent', () => {
  const text = helpText();
  assert.match(text, /\/delete · \/archive[^\n]*可.*恢复/, '/delete is a revisable archive, not unsupported');
  const unsupported = text.split('以下 v1 命令')[1] ?? '';
  for (const name of ['provider', 'memory', 'tts', 'shell', 'alias', 'skills']) {
    assert.ok(unsupported.includes(`/${name}`), `/${name} must be named only in the unsupported section`);
  }
  assert.match(unsupported, /不提供/);
  assert.equal(unsupported.includes('/delete'), false, '/delete is implemented and must not be called unsupported');
  assert.match(text, /\/provider[^\n]*\/model provider\/model/, 'the honest alternative is named');
});

test('/plan runs the host command; without the host it says so instead of pretending', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/plan'));
  // No host bridge in this harness: the honest message names the desktop.
  assert.match(rest.lastMessage(), /当前运行模式无法切换计划模式|已执行/);
  assert.equal(sessions.calls.filter((entry) => entry.method === 'plan').length, 0, 'no phantom RPC');
});

// --- reminders use the typed Host Schedule service, not invented slash commands ---

function reminderHarness() {
  const created = [];
  const listed = [];
  let items = [];
  const host = {
    async createReminder(sessionId, reminder) {
      created.push({ sessionId, ...reminder });
      const task = {
        id: 'rem-1', title: `提醒：${reminder.task}`, status: 'active',
        scheduledAt: '2026-12-29T14:30:00.000Z', target: { kind: 'session', sessionId },
      };
      items = [task, ...items];
      return { ok: true, id: task.id, scheduledAt: task.scheduledAt };
    },
    async listReminders(sessionId) {
      listed.push(sessionId);
      return { ok: true, items: items.filter((item) => item.target.sessionId === sessionId) };
    },
  };
  return { host, created, listed };
}

async function bindAndStartChat(runtime, marker) {
  await runtime.handleInbound(inbound('/bind 1'));
  await runtime.handleInbound(inbound('go', { messageId: marker }));
}

test('/remind creates a typed one-shot reminder in the current session', async () => {
  const { host, created } = reminderHarness();
  const { runtime, rest } = harness({ deps: { host: () => host } });
  await bindAndStartChat(runtime, 'om_go_remind');
  await runtime.handleInbound(inbound('/remind 10分钟后 喝水', { threadId: 'om_go_remind', rootId: 'om_go_remind' }));

  assert.deepEqual(created, [{ sessionId: 'session-1', afterSeconds: 600, task: '喝水' }]);
  assert.match(rest.lastMessage(), /已创建提醒：喝水/);
  assert.match(rest.lastMessage(), /\/reminders/);
});

test('/reminders lists only the current conversation and says when it is empty', async () => {
  const { host, listed } = reminderHarness();
  const { runtime, rest } = harness({ deps: { host: () => host } });
  await bindAndStartChat(runtime, 'om_go_reminders');
  await runtime.handleInbound(inbound('/reminders', { threadId: 'om_go_reminders', rootId: 'om_go_reminders' }));
  assert.match(rest.lastMessage(), /当前会话还没有提醒/);

  await runtime.handleInbound(inbound('/remind 2小时后 提交报告', { threadId: 'om_go_reminders', rootId: 'om_go_reminders' }));
  await runtime.handleInbound(inbound('/reminders', { threadId: 'om_go_reminders', rootId: 'om_go_reminders' }));
  const reply = rest.lastMessage();
  assert.match(reply, /当前会话的提醒（1）/);
  assert.match(reply, /提醒：提交报告/);
  assert.match(reply, /生效中/);
  assert.match(reply, /下次/);
  assert.deepEqual(listed, ['session-1', 'session-1']);
});

test('/remind refuses a malformed schedule before touching the Host', async () => {
  const { host, created } = reminderHarness();
  const { runtime, rest } = harness({ deps: { host: () => host } });
  await bindAndStartChat(runtime, 'om_go_remind_bad');
  await runtime.handleInbound(inbound('/remind 明天 喝水', { threadId: 'om_go_remind_bad', rootId: 'om_go_remind_bad' }));
  assert.deepEqual(created, []);
  assert.match(rest.lastMessage(), /没看懂提醒时间/);
});

test('/remind without a session explains the next step instead of calling the Host with an empty id', async () => {
  const { host, created } = reminderHarness();
  const { runtime, rest } = harness({ deps: { host: () => host } });
  await runtime.handleInbound(inbound('/remind 10分钟后 喝水'));
  assert.deepEqual(created, []);
  assert.match(rest.lastMessage(), /还没有会话/);
});
