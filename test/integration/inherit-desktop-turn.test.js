/**
 * End-to-end regression for the two reported "send a message" failures.
 *
 * This wires the real runtime, session adapter and RPC seam to a fake host whose
 * controller enforces the installed DSH contract (`signal.throwIfAborted()`), so a
 * fake-sessions test that never touches the seam cannot hide the missing-signal bug.
 * It covers both a fresh group turn and a topic switched onto an existing desktop
 * session, where the turn must go to that same session without creating another one.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createRuntime } from '../../src/host/runtime.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import { resolveSessionSeam } from '../../src/host/session/rpc.js';
import { createSessionAdapter } from '../../src/host/session/adapter.js';

const DESKTOP_SESSION = 'desktop-session-1';

function message(text, { chatId = 'chat-group', threadId = '' } = {}) {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: 'ou_me' } },
      message: {
        message_id: `om_${Math.random().toString(16).slice(2, 10)}`,
        chat_id: chatId,
        chat_type: 'group',
        thread_id: threadId,
        content: JSON.stringify({ text }),
      },
    },
  };
}

function buildHarness() {
  const calls = { prompt: [], create: [], list: [], follow: [] };
  const controller = {
    async prompt(request, signal) {
      // Exactly what the installed controller does first.
      signal.throwIfAborted();
      calls.prompt.push({ sessionId: request.sessionId, text: request.content.at(-1)?.text });
      return { accepted: true };
    },
    async create(request) {
      calls.create.push(request);
      return { sessionId: 'new-group-session' };
    },
    async list(_request, signal) {
      signal.throwIfAborted();
      calls.list.push(true);
      return {
        items: [
          {
            sessionId: DESKTOP_SESSION,
            cwd: 'D:/work/cc-work',
            updatedAt: 200,
            projections: { values: { title: 'desktop conversation' } },
          },
          {
            sessionId: 'new-group-session',
            cwd: 'D:/work/cc-work',
            updatedAt: 100,
            projections: { values: { title: 'new group conversation' } },
          },
        ],
      };
    },
    async *follow(request, signal) {
      signal.throwIfAborted();
      calls.follow.push(request.address.sessionId);
      // No turn events are needed to prove delivery; the prompt call is the assertion.
      return;
    },
  };
  const seam = resolveSessionSeam({ ctx: { get: (name) => (name === 'sessionController' ? controller : undefined) } });
  const sessions = createSessionAdapter({ rpc: seam.rpc, logger: { info() {}, warn() {}, error() {} } });

  const sent = [];
  const rest = {
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: `om_${sent.length}` }; },
    async replyText(messageId, text, options = {}) {
      sent.push({ kind: 'reply', messageId, text, inThread: options.inThread === true });
      return { messageId: `om_${sent.length}` };
    },
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: `om_${sent.length}` }; },
    async replyCard(messageId, card, options = {}) {
      sent.push({ kind: 'reply-card', messageId, card, inThread: options.inThread === true });
      return { messageId: `om_${sent.length}` };
    },
    async updateCard(messageId, card) { sent.push({ kind: 'patch', messageId, card }); },
  };
  const routing = createRoutingStore({});
  routing.registerWorkspace('ws-cc', 'D:/work/cc-work');
  routing.bind('chat-group', null, 'ws-cc');

  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    quiet: {
      evaluate: async () => ({ enabled: false, quiet: false }),
      shouldSuppressPush: async () => false,
    },
    interactions: { current: () => null, currentQuestionIndex: () => 0, answer: () => ({ accepted: false }) },
    progress: {
      create: (sessionId) => ({ sessionId }),
      apply: () => false,
      takeDirty: () => false,
      cancel: () => {},
      render: () => ({}),
    },
    notifyOnComplete: false,
    behaviour: { groupOnly: false, groupReplyAll: true, replyToTrigger: false, replyInThread: true },
    logger: { info() {}, warn() {}, error() {} },
  });
  return { runtime, sessions, calls, sent };
}

test('a direct group message reaches session/prompt with a valid signal', async () => {
  const { runtime, calls, sent } = buildHarness();
  const result = await runtime.handleInbound(message('hello from the group'));
  assert.equal(result.handled, true, JSON.stringify(result));
  assert.equal(result.kind, 'prompt');
  assert.equal(calls.create.length, 1, 'a fresh group conversation creates one session');
  assert.deepEqual(calls.prompt, [{ sessionId: 'new-group-session', text: 'hello from the group' }]);
  assert.equal(sent.some((entry) => typeof entry.text === 'string' && entry.text.includes('throwIfAborted')), false);
});

test('a topic switched onto a desktop conversation sends into that same session', async () => {
  const { runtime, calls, sent } = buildHarness();
  const topic = { chatId: 'chat-group', threadId: 'topic-1' };

  const switched = await runtime.handleInbound(message(`/switch ${DESKTOP_SESSION}`, topic));
  assert.equal(switched.handled, true);
  assert.equal(calls.create.length, 0, 'switching only binds an existing session');
  assert.match(sent.map((entry) => entry.text ?? '').join('\n'), /desktop conversation/);

  const result = await runtime.handleInbound(message('continue this desktop task', topic));
  assert.equal(result.handled, true, JSON.stringify(result));
  assert.equal(result.kind, 'prompt');
  assert.equal(calls.create.length, 0, 'the inherited turn must not create another session');
  assert.deepEqual(calls.prompt, [{ sessionId: DESKTOP_SESSION, text: 'continue this desktop task' }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.follow, [DESKTOP_SESSION], 'and it follows the inherited session');
  assert.equal(sent.some((entry) => typeof entry.text === 'string' && entry.text.includes('处理失败')), false);
});
