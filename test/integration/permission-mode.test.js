/**
 * `/mode`, `/plan`, `/allow` — the commands that reach the host's own services.
 *
 * v1 could switch the permission level and leave/enter plan mode; v2 answered
 * 「由 DSH 宿主控制，插件不能修改」 because the first protocol scan only looked at the
 * session RPC surface and missed the service layer. The host really has
 * `permissionPresets.set(session, name)` / `.current(session)` and
 * `commands.execute(agent, line)` — the same write paths the desktop UI uses.
 *
 * These cases drive the runtime with a stubbed host bridge and assert:
 *  - the command really calls the service, and reports the READ-BACK value;
 *  - a read-back that differs from the request is reported as a failure, not success;
 *  - a missing service produces an honest message;
 *  - `/allow me` persists through the injected writer and re-reads what landed.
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
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: 'om_r' }; },
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: 'om_card' }; },
    async replyCard(messageId, card) {
      sent.push({ kind: 'reply-card', messageId, card });
      return { messageId: 'om_rcard' };
    },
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
  };
}

function fakeSessions() {
  const calls = [];
  const handlers = new Map();
  let nextId = 0;
  return {
    calls,
    async createSession() { calls.push({ method: 'create' }); nextId += 1; return { sessionId: `session-${nextId}`, grouped: true }; },
    async resolveWorkspace() { return 'ws-1'; },
    async listSessions() { return []; },
    async followSession(sessionId, h) { handlers.set(sessionId, h); return { close() {} }; },
    unfollowSession() { return false; },
    isFollowing(sessionId) { return handlers.has(sessionId); },
    async sendInput() {},
    async cancelSession() {},
    closeAll() {},
    emit(sessionId, event) { handlers.get(sessionId)?.onEvent?.(event); },
  };
}

let counter = 0;
function inbound(text, { chatId = 'chat-1', chatType = 'group', openId = 'ou_me', mentions = [] } = {}) {
  counter += 1;
  return {
    event: {
      sender: { sender_id: { open_id: openId } },
      message: {
        message_id: `om_${counter}`,
        chat_id: chatId,
        chat_type: chatType,
        ...(mentions.length === 0 ? {} : { mentions }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

/**
 * A runtime whose host bridge is scripted. `permission` answers with the values the
 * test sets; `plan` records the command line it was asked to run.
 */
function harness(options = {}) {
  const rest = fakeRest();
  const sessions = fakeSessions();
  const routing = createRoutingStore({ now: () => 1000 });
  routing.registerWorkspace('ws-1', 'D:/work');
  routing.bind('chat-1', null, 'ws-1');

  const hostCalls = [];
  const state = { preset: options.preset ?? 'workspace-write', writable: options.writable !== false };
  let allowFrom = options.allowFrom ?? [];
  const writes = [];

  const host = options.noHost === true ? null : {
    async permissionCurrent() {
      hostCalls.push({ method: 'current' });
      return { ok: true, preset: state.preset, available: ['read-only', 'workspace-write', 'danger-full-access'] };
    },
    async permissionSet(sessionId, preset) {
      hostCalls.push({ method: 'set', sessionId, preset });
      if (state.writable) state.preset = preset;
      const after = state.preset;
      return after === preset
        ? { ok: true, preset: after, available: ['read-only', 'workspace-write', 'danger-full-access'] }
        : { ok: false, error: `宿主里的档位现在是 ${after}，不是 ${preset}——切换没有生效。` };
    },
    async runCommand(sessionId, line) {
      hostCalls.push({ method: 'runCommand', sessionId, line });
      return { ok: true, text: `preset ${line}` };
    },
  };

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
    behaviour: { groupOnly: false, groupReplyAll: true },
    display: { streamPreview: true, progressStyle: 'card' },
    feishu: { allowFrom },
    host: () => host,
    updateAllowFrom: async (next) => {
      writes.push([...next]);
      allowFrom = [...next];
      return allowFrom;
    },
  });

  return { runtime, rest, sessions, hostCalls, state, writes, host };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

// --- /mode ------------------------------------------------------------------

test('/mode lists the presets with the current one marked', async () => {
  const { runtime, rest } = harness({ preset: 'read-only' });
  await runtime.handleInbound(inbound('/mode'));
  await tick();
  const text = rest.lastMessage();
  assert.match(text, /当前档位：`read-only`/);
  assert.match(text, /workspace-write/);
  assert.match(text, /danger-full-access/);
});

test('/mode <preset> really switches and confirms by reading the value back', async () => {
  const { runtime, rest, hostCalls, state } = harness({ preset: 'workspace-write' });
  await runtime.handleInbound(inbound('/mode read-only'));
  await tick();
  assert.deepEqual(hostCalls.filter((call) => call.method === 'set').map((call) => call.preset), ['read-only']);
  assert.equal(state.preset, 'read-only');
  assert.match(rest.lastMessage(), /已切到 read-only（读回确认）/);
});

test('a switch the host ignored is reported as a failure, never as success', async () => {
  // The read-back disagrees with the request: this is exactly the 「假成功」 shape that
  // made v2 believe a preset had been applied when the host never wrote it.
  const { runtime, rest } = harness({ preset: 'workspace-write', writable: false });
  await runtime.handleInbound(inbound('/mode read-only'));
  await tick();
  const text = rest.lastMessage();
  assert.match(text, /❌/);
  assert.match(text, /不是 read-only/);
  assert.doesNotMatch(text, /已切到/);
});

test('an unknown preset is named instead of silently ignored', async () => {
  const { runtime, rest, hostCalls } = harness();
  await runtime.handleInbound(inbound('/mode turbo'));
  await tick();
  assert.match(rest.lastMessage(), /未知档位/);
  assert.equal(hostCalls.filter((call) => call.method === 'set').length, 0);
});

test('without a permission service /mode says so', async () => {
  const { runtime, rest } = harness({ noHost: true });
  await runtime.handleInbound(inbound('/mode'));
  await tick();
  assert.match(rest.lastMessage(), /宿主没有权限服务/);
});

// --- /plan ------------------------------------------------------------------

test('/plan runs the host command instead of refusing', async () => {
  const { runtime, rest, hostCalls } = harness();
  await runtime.handleInbound(inbound('/plan off'));
  await tick();
  const run = hostCalls.find((call) => call.method === 'runCommand');
  assert.equal(run.line, '/plan off');
  assert.match(rest.lastMessage(), /已执行 \/plan off/);
});

test('/plan off with no argument still goes to the host as bare /plan', async () => {
  const { runtime, hostCalls } = harness();
  await runtime.handleInbound(inbound('/plan'));
  await tick();
  assert.equal(hostCalls.find((call) => call.method === 'runCommand').line, '/plan');
});

// --- /allow -----------------------------------------------------------------

test('/allow me adds the sender, persists it and re-reads what landed', async () => {
  const { runtime, rest, writes } = harness({ allowFrom: [] });
  await runtime.handleInbound(inbound('/allow me', { openId: 'ou_new' }));
  await tick();
  assert.deepEqual(writes, [['ou_new']]);
  assert.match(rest.lastMessage(), /已加入白名单/);
});

test('/allow me is idempotent and says so', async () => {
  const { runtime, rest, writes } = harness({ allowFrom: ['ou_me'] });
  await runtime.handleInbound(inbound('/allow me'));
  await tick();
  assert.equal(writes.length, 0, 'nothing is written when the id is already listed');
  assert.match(rest.lastMessage(), /已经在白名单里/);
});

test('/allow remove takes an id out and confirms the new list', async () => {
  const { runtime, rest, writes } = harness({ allowFrom: ['ou_me', 'ou_other'] });
  await runtime.handleInbound(inbound('/allow remove ou_other'));
  await tick();
  assert.deepEqual(writes, [['ou_me']]);
  assert.match(rest.lastMessage(), /已移除 ou_other/);
});

test('a stranger still cannot whitelist themselves: the gate runs first', async () => {
  const { runtime, rest, writes } = harness({ allowFrom: ['ou_boss'] });
  const result = await runtime.handleInbound(inbound('/allow me', { openId: 'ou_stranger' }));
  await tick();
  assert.equal(result.reason, 'not-allowed');
  assert.equal(writes.length, 0);
  assert.equal(rest.sent.length, 0);
});
