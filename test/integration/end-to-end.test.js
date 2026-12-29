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
import { emptyState } from '../../src/host/storage/state.js';
import { buildAnswer, createRuntime, normalizeInbound } from '../../src/host/runtime.js';
import { cardText } from '../support/card-text.js';

// --- fakes -----------------------------------------------------------------

function fakeRest(options = {}) {
  const sent = [];
  let cardCounter = 0;
  return {
    sent,
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: 'om_t' }; },
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: 'om_r' }; },
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: 'om_card' }; },
    // v1 routed cards through the reply API (and into the topic when isolated).
    async replyCard(messageId, card, options = {}) {
      cardCounter += 1;
      const assignedId = `om_rcard_${cardCounter}`;
      sent.push({ kind: 'reply-card', messageId, card, inThread: options.inThread === true, id: assignedId });
      return { messageId: assignedId };
    },
    async updateCard(messageId, card) { sent.push({ kind: 'patch', messageId, card }); },
    async urgent() {},
    async getMessageResource(messageId, fileKey, type = 'image') {
      sent.push({ kind: 'resource', messageId, fileKey, type });
      if (typeof options.getMessageResource === 'function') {
        return options.getMessageResource(messageId, fileKey, type);
      }
      const resource = options.images?.[fileKey];
      if (resource === undefined) throw new Error(`unexpected image resource ${fileKey}`);
      return resource;
    },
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
    error(sessionId, error) { handlers.get(sessionId)?.onError?.(error); },
    close(sessionId, reason = 'ended') { handlers.get(sessionId)?.onClose?.(reason); },
  };
}

let messageCounter = 0;

function inbound(text, { chatId = 'chat-1', threadId = '', rootId = '', messageId, openId = 'ou_me' } = {}) {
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
        ...(rootId === '' ? {} : { root_id: rootId, parent_id: rootId }),
        content: JSON.stringify({ text }),
      },
    },
  };
}

function attachmentInbound(messageType, content, { chatId = 'chat-1', messageId } = {}) {
  messageCounter += 1;
  return {
    event: {
      sender: { sender_id: { open_id: 'ou_me' } },
      message: {
        message_id: messageId ?? `om_attachment_${messageCounter}`,
        chat_id: chatId,
        chat_type: 'group',
        message_type: messageType,
        content: JSON.stringify(content),
      },
    },
  };
}

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x02]);

function harness(options = {}) {
  const rest = fakeRest(options.rest);
  const sessions = fakeSessions();
  const routing = createRoutingStore({ now: () => 1000 });
  const quiet = createQuietHours({
    config: { enabled: options.quietEnabled === true, weekdayWindows: '00:00-23:59' },
    classifyDay: async () => ({ kind: 'workday', source: 'test' }),
  });
  const interactions = createInteractionManager({ now: () => 1000 });
  const progress = createProgressCard({ display: { thinkingMessages: true, toolMessages: true, mergeText: true } });
  const stateStore = { state: emptyState(), scheduleSave() {} };

  const runtime = createRuntime({
    rest,
    sessions,
    routing,
    stateStore,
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

// --- inbound images --------------------------------------------------------

test('an image message downloads its resource and becomes a native DSH image part', async () => {
  const { runtime, rest } = harness({
    rest: { images: { img_one: { bytes: PNG_BYTES, contentType: 'image/png; charset=binary' } } },
  });
  const parsed = normalizeInbound(attachmentInbound('image', { image_key: 'img_one' }, { messageId: 'om_img_one' }));
  const prompt = await runtime.buildPromptFor(parsed);

  assert.equal(prompt.text, '（用户发来一张图片）');
  assert.equal(prompt.images.length, 1);
  assert.equal(prompt.images[0].mediaType, 'image/png');
  assert.equal(prompt.images[0].name, 'feishu-image-1.png');
  assert.deepEqual([...Buffer.from(prompt.images[0].base64, 'base64')], [...PNG_BYTES]);
  assert.deepEqual(
    rest.sent.filter((entry) => entry.kind === 'resource').map((entry) => [entry.messageId, entry.fileKey, entry.type]),
    [['om_img_one', 'img_one', 'image']],
  );
});

test('a rich-text post downloads every embedded image in reading order', async () => {
  const { runtime } = harness({
    rest: {
      images: {
        img_png: { bytes: PNG_BYTES, contentType: 'image/png' },
        img_jpeg: { bytes: JPEG_BYTES, contentType: 'image/jpeg' },
      },
    },
  });
  const parsed = normalizeInbound(attachmentInbound('post', {
    title: '两张图',
    content: [[
      { tag: 'text', text: '先看' },
      { tag: 'img', image_key: 'img_png' },
      { tag: 'img', image_key: 'img_jpeg' },
    ]],
  }, { messageId: 'om_post_two' }));
  const prompt = await runtime.buildPromptFor(parsed);

  assert.equal(prompt.text, '两张图\n先看');
  assert.deepEqual(prompt.images.map((image) => image.mediaType), ['image/png', 'image/jpeg']);
  assert.deepEqual(prompt.images.map((image) => image.name), ['feishu-image-1.png', 'feishu-image-2.jpg']);
});

test('an accepted image reaches session/prompt through the normal bound-chat flow', async () => {
  const { runtime, sessions } = harness({
    rest: { images: { img_flow: { bytes: PNG_BYTES, contentType: 'image/png' } } },
  });
  await runtime.handleInbound(inbound('/bind D:/work', { messageId: 'om_bind_flow' }));
  const result = await runtime.handleInbound(attachmentInbound(
    'image',
    { image_key: 'img_flow' },
    { messageId: 'om_image_flow' },
  ));
  const sent = sessions.calls.find((call) => call.method === 'sendInput');

  assert.equal(result.handled, true);
  assert.equal(sent.text.text, '（用户发来一张图片）');
  assert.deepEqual(sent.text.images.map((image) => image.mediaType), ['image/png']);
});

test('a downloaded image with an unsupported type is refused before session creation', async () => {
  const { runtime, sessions, rest } = harness({
    rest: { images: { img_bmp: { bytes: Uint8Array.from([0x42, 0x4d, 0x00]), contentType: 'image/bmp' } } },
  });
  await runtime.handleInbound(inbound('/bind D:/work', { messageId: 'om_bind_bmp' }));
  const created = sessions.calls.filter((call) => call.method === 'create').length;
  const result = await runtime.handleInbound(attachmentInbound('image', { image_key: 'img_bmp' }, { messageId: 'om_bmp' }));

  assert.equal(result.reason, 'error');
  assert.match(result.error, /图片格式不受支持/);
  assert.equal(sessions.calls.filter((call) => call.method === 'create').length, created);
  assert.match(rest.lastMessage(), /图片格式不受支持/);
});

test('a failed image download can be retried with the same Feishu message id', async () => {
  let attempts = 0;
  const { runtime, rest } = harness({
    rest: {
      getMessageResource: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient resource read failure');
        return { bytes: PNG_BYTES, contentType: 'image/png' };
      },
    },
  });
  await runtime.handleInbound(inbound('/bind D:/work', { messageId: 'om_bind_retry' }));
  const payload = attachmentInbound('image', { image_key: 'img_retry' }, { messageId: 'om_image_retry' });
  const first = await runtime.handleInbound(payload);
  const firstMessage = rest.lastMessage();
  const second = await runtime.handleInbound(payload);

  assert.equal(first.reason, 'error');
  assert.match(firstMessage, /图片取回失败：transient resource read failure/);
  assert.equal(second.handled, true, 'the deduplicator released the failed delivery');
  assert.equal(attempts, 2);
  assert.equal(runtime.inboundLog().filter((entry) => entry.kind === 'error').length, 1);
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

test('a session heals an empty persisted workspace path before creating and reporting', async () => {
  const { runtime, rest, sessions, routing } = harness();
  routing.registerWorkspace('ws-1', '');
  routing.bind('chat-1', null, 'ws-1');
  assert.equal(routing.workspaces()[0].path, '', 'precondition: the persisted row lost its path');

  await runtime.handleInbound(inbound('hello healed workspace', { messageId: 'om_heal_path' }));
  await tick();

  const create = sessions.calls.find((call) => call.method === 'create');
  assert.equal(create.request.cwd, 'D:/work', 'session creation already has the real folder');
  assert.equal(routing.workspaces()[0].path, 'D:/work', 'the workspace row is repaired');

  sessions.emit('session-1', { type: 'result', done: true, content: 'healed answer' });
  await tick();
  assert.match(rest.lastMessage(), /healed answer/);
  assert.match(rest.lastMessage(), /D:\/work/, 'the answer footer shows the real directory');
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
  await runtime.handleInbound(inbound('second', {
    messageId: 'om_b', threadId: 'omt_same', rootId: 'om_a',
  }));

  const creates = sessions.calls.filter((call) => call.method === 'create');
  assert.equal(creates.length, 1, 'the conversation keeps its session');
  const sent = sessions.calls.filter((call) => call.method === 'sendInput');
  assert.deepEqual(sent.map((call) => call.text), ['first', 'second']);
});

test('a new top-level prompt starts a new session even when the group binding names an old one', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  const first = await runtime.handleInbound(inbound('first topic', { messageId: 'om_topic_one' }));
  const second = await runtime.handleInbound(inbound('second topic', { messageId: 'om_topic_two' }));

  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(first.route, 'topic-new');
  assert.equal(second.route, 'topic-new');
  assert.equal(sessions.calls.filter((call) => call.method === 'create').length, 2);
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
  await runtime.handleInbound(inbound('/cancel', {
    messageId: 'om_3', threadId: 'omt_cancel', rootId: 'om_2',
  }));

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

// --- regressions: one turn, one card ---------------------------------------

test('a second prompt gets its own progress card and does not inherit the first terminal state', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('first request', { messageId: 'om_first' }));
  await tick();
  sessions.emit('session-1', { type: 'thinking', content: 'first thought' });
  sessions.emit('session-1', { type: 'result', done: true, content: 'answer one' });
  await tick();

  await runtime.handleInbound(inbound('second request', {
    messageId: 'om_second', threadId: 'omt_first', rootId: 'om_first',
  }));
  await tick();
  const progress = rest.sent.filter((entry) => entry.kind === 'reply-card'
    && JSON.stringify(entry.card).includes('本过程卡片') === false
    && !JSON.stringify(entry.card).includes('answer one')
    && (JSON.stringify(entry.card).includes('排队中') || JSON.stringify(entry.card).includes('进行中')));
  assert.equal(progress.length, 2, 'each prompt creates its own living process card');
  assert.notEqual(progress[0].id, progress[1].id, 'the two turns never share a card');
  assert.match(JSON.stringify(progress[1].card), /排队中/, 'a queued prompt says it is waiting');

  sessions.emit('session-1', { type: 'thinking', content: 'second thought' });
  await tick();
  const secondId = progress[1].id;
  assert.ok(rest.sent.some((entry) => entry.kind === 'patch' && entry.messageId === secondId && /second thought/.test(JSON.stringify(entry.card))), 'the second turn card shows its own thinking');
  const secondPatches = rest.sent.filter((entry) => entry.kind === 'patch' && entry.messageId === secondId);
  assert.ok(secondPatches.some((entry) => /进行中/.test(JSON.stringify(entry.card))), 'turn/stream start moves queued to running');
  assert.equal(secondPatches.some((entry) => /first thought/.test(JSON.stringify(entry.card))), false, 'no old content leaks in');

  sessions.emit('session-1', { type: 'result', done: true, content: 'answer two' });
  await tick();
  const firstCardId = progress[0].id;
  const finalFirst = rest.sent.filter((entry) => entry.kind === 'patch' && entry.messageId === firstCardId).at(-1);
  assert.match(JSON.stringify(finalFirst.card), /已完成/);
  assert.doesNotMatch(JSON.stringify(finalFirst.card), /second thought/, 'the old terminal card stays frozen');
  const finalSecond = rest.sent.filter((entry) => entry.kind === 'patch' && entry.messageId === secondId).at(-1);
  assert.match(JSON.stringify(finalSecond.card), /已完成/);
  assert.match(JSON.stringify(finalSecond.card), /second thought/);
  assert.match(JSON.stringify(rest.sent.filter((e) => e.kind === 'reply-card').at(-1)), /answer two/);
});

test('an interaction freezes the inline card and the resumed turn continues in a new tail card', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('ask me first', { messageId: 'om_question_turn' }));
  await tick();
  const firstCard = rest.sent.filter((entry) => entry.kind === 'reply-card').at(-1);
  const firstId = firstCard.id;
  sessions.emit('session-1', { type: 'thinking', content: 'before asking' });
  await tick();

  // This is the hook the bridge calls just before it appends the question card.
  await runtime.noteInteractionPosting('session-1');
  const waiting = rest.sent.filter((entry) => entry.kind === 'patch' && entry.messageId === firstId).at(-1);
  assert.match(JSON.stringify(waiting.card), /等待操作/);
  assert.match(JSON.stringify(waiting.card), /暂停更新/);

  // Simulate the question card that the bridge posts next.
  rest.sent.push({ kind: 'reply-card', id: 'om_question_card', card: { elements: [{ content: '请回答问题' }] } });
  const boundary = rest.sent.length;
  sessions.emit('session-1', { type: 'thinking', content: 'the user answered' });
  await tick();

  const resumed = rest.sent.slice(boundary).filter((entry) => entry.kind === 'reply-card');
  assert.equal(resumed.length, 1, 'resumed progress is posted as a fresh message');
  assert.notEqual(resumed[0].id, firstId);
  assert.ok(rest.sent.indexOf(resumed[0]) > rest.sent.findIndex((entry) => entry.id === 'om_question_card'));
  assert.match(JSON.stringify(resumed[0].card), /the user answered/);
  assert.equal(
    rest.sent.slice(boundary).some((entry) => entry.kind === 'patch' && entry.messageId === firstId),
    false,
    'the frozen card above the question is never updated again',
  );

  sessions.emit('session-1', { type: 'result', done: true, content: 'final answer' });
  await tick();
  const terminal = rest.sent.filter((entry) => entry.kind === 'patch' && entry.messageId === resumed[0].id).at(-1);
  assert.match(JSON.stringify(terminal.card), /已完成/);
  const answer = rest.sent.filter((entry) => entry.kind === 'reply-card').at(-1);
  assert.notEqual(answer.id, resumed[0].id, 'the final answer is still its own message at the tail');
  assert.ok(rest.sent.indexOf(answer) > rest.sent.indexOf(resumed[0]));
});

test('an interaction answered with an immediate final result still gets a completed tail card', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('answer this first', { messageId: 'om_question_result' }));
  await tick();
  sessions.emit('session-1', { type: 'thinking', content: 'working before asking' });
  await tick();
  const oldId = rest.sent.filter((entry) => entry.kind === 'reply-card').at(-1).id;
  await runtime.noteInteractionPosting('session-1');
  const boundary = rest.sent.length;

  sessions.emit('session-1', { type: 'result', done: true, content: 'answer after confirmation' });
  await tick();
  const resumed = rest.sent.slice(boundary).find((entry) => (
    entry.kind === 'reply-card' && /DSH/.test(JSON.stringify(entry.card))
  ));
  assert.ok(resumed, 'a fresh progress card is created after the answer');
  assert.match(JSON.stringify(resumed.card), /已完成/);
  assert.doesNotMatch(JSON.stringify(resumed.card), /等待操作/);
  assert.equal(
    rest.sent.slice(boundary).some((entry) => entry.kind === 'patch' && entry.messageId === oldId),
    false,
  );
});

test('the active Feishu turn exposes its own root for cards, even when the session owns older topics', async () => {
  const { runtime, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  const started = await runtime.handleInbound(inbound('start here', { messageId: 'om_root_for_cards' }));
  sessions.emit('session-1', { type: 'thinking', content: 'choosing a question' });
  await tick();

  const target = runtime.deliveryForActiveTurn(started.sessionId);
  assert.equal(target.chatId, 'chat-1');
  assert.equal(target.rootId, 'om_root_for_cards', 'a top-level prompt becomes the root of its own new topic');
});

test('a closed follow stream releases its slot and closes the card instead of stranding the topic', async () => {
  const { runtime, rest, sessions } = harness({ behaviour: { queueMaxDepth: 1 } });
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  assert.equal((await runtime.handleInbound(inbound('long task', { messageId: 'om_long' }))).handled, true);
  await tick();
  sessions.close('session-1', 'transport lost');
  await tick();
  const lastCard = [...rest.sent].reverse().find((entry) => entry.card !== undefined);
  assert.match(JSON.stringify(lastCard.card), /失败|中断|已结束/);

  const next = await runtime.handleInbound(inbound('next task', { messageId: 'om_next' }));
  assert.equal(next.handled, true, 'the dead turn no longer fills queueMaxDepth');
  assert.match(rest.texts().join('\n'), /会话流已结束/);
});

test('a failed terminal PATCH keeps the card dirty and retries to the completed state', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('go', { messageId: 'om_retry' }));
  await tick();
  const original = rest.updateCard;
  let failures = 1;
  rest.updateCard = async (messageId, card) => {
    if (failures > 0) { failures -= 1; throw new Error('rate limited'); }
    return original(messageId, card);
  };
  sessions.emit('session-1', { type: 'thinking', content: 'kept after failure' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(rest.sent.some((entry) => entry.kind === 'patch' && /kept after failure/.test(JSON.stringify(entry.card))), 'the failed update was retried');
  sessions.emit('session-1', { type: 'result', done: true, content: 'done' });
  await tick();
  const lastPatch = rest.sent.filter((entry) => entry.kind === 'patch').at(-1);
  assert.match(JSON.stringify(lastPatch.card), /已完成/);
});

test('a failed final answer is retried and a permanent failure is reported, never dropped silently', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('write a lot', { messageId: 'om_answer' }));
  await tick();
  rest.replyCard = async () => { throw new Error('cards down'); };
  rest.sendCard = async () => { throw new Error('cards down'); };
  sessions.emit('session-1', { type: 'result', done: true, content: 'A'.repeat(4500) });
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.ok(rest.texts().some((text) => /完整答复发送失败/.test(text)), 'partial delivery is announced');
  const progress = [...rest.sent].reverse().find((entry) => entry.card !== undefined && /已完成/.test(JSON.stringify(entry.card)));
  assert.ok(progress !== undefined, 'the progress card still reaches its honest terminal state');
});

test('a retryable sendInput failure releases dedup so Feishu redelivery is accepted', async () => {
  const { runtime, sessions, rest } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  const original = sessions.sendInput;
  let failures = 1;
  sessions.sendInput = async (...args) => {
    if (failures > 0) { failures -= 1; throw new Error('host busy'); }
    return original(...args);
  };
  const first = await runtime.handleInbound(inbound('retry me', { messageId: 'om_retry_prompt' }));
  assert.equal(first.handled, false);
  assert.equal(first.reason, 'error');
  assert.equal(first.ack, 'retry', 'the transport is told to ask Feishu for redelivery');
  assert.match(rest.texts().join('\n'), /处理失败/);

  const delivered = await runtime.handleInbound(inbound('retry me', { messageId: 'om_retry_prompt' }));
  assert.equal(delivered.handled, true, 'the failed attempt did not poison the message id');
  assert.equal(delivered.kind, 'prompt');
  assert.equal(sessions.calls.filter((call) => call.method === 'sendInput').length, 1, 'exactly one turn reached the host');
});

test('a retired follow stream cannot write old events or answers into the rebound session', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('old task', { messageId: 'om_old' }));
  await tick();

  await runtime.handleInbound(inbound('/new', {
    messageId: 'om_rebind', threadId: 'omt_old', rootId: 'om_old',
  }));
  await runtime.handleInbound(inbound('new task', {
    messageId: 'om_new', threadId: 'omt_old', rootId: 'om_old',
  }));
  await tick();

  // The old follow handle is still held by the fake host; after a rebind its late
  // events must be ignored instead of filling the new session's card/answer buffer.
  sessions.emit('session-1', { type: 'thinking', content: 'ghost from old session' });
  sessions.emit('session-1', { type: 'result', done: true, content: 'ghost answer' });
  await tick();
  assert.equal(rest.sent.some((entry) => /ghost/.test(JSON.stringify(entry.card ?? {}))), false);

  sessions.emit('session-2', { type: 'thinking', content: 'fresh work' });
  sessions.emit('session-2', { type: 'result', done: true, content: 'fresh answer' });
  await tick();
  assert.match(JSON.stringify(rest.sent), /fresh answer/);
  assert.equal(JSON.stringify(rest.sent).includes('ghost'), false);
});

test('durable turn numbers keep queued prompts separate and stale terminal events are ignored', async () => {
  const { runtime, rest, sessions } = harness();
  await runtime.handleInbound(inbound('/workspace bind D:/work'));
  await runtime.handleInbound(inbound('prompt one', { messageId: 'om_turn_1' }));
  await tick();
  sessions.emit('session-1', { type: 'turn-start', turn: 1 });
  sessions.emit('session-1', { type: 'thinking', content: 'work one' });
  await tick();

  // Second prompt is accepted into the queue while turn 1 is active.
  await runtime.handleInbound(inbound('prompt two', {
    messageId: 'om_turn_2', threadId: 'omt_turn', rootId: 'om_turn_1',
  }));
  await tick();
  assert.match(JSON.stringify(rest.sent.filter((entry) => entry.kind === 'reply-card').at(-1).card), /排队中/);
  // A duplicate start for turn 1 must not wake the queued second prompt.
  sessions.emit('session-1', { type: 'turn-start', turn: 1 });
  await tick();
  assert.match(JSON.stringify(rest.sent.filter((entry) => entry.kind === 'reply-card').at(-1).card), /排队中/);

  sessions.emit('session-1', { type: 'result', done: true, turn: 1, content: 'answer one' });
  await tick();
  assert.match(JSON.stringify(rest.sent), /answer one/);
  assert.doesNotMatch(JSON.stringify(rest.sent), /answer two/);

  sessions.emit('session-1', { type: 'turn-start', turn: 2 });
  sessions.emit('session-1', { type: 'thinking', content: 'work two' });
  sessions.emit('session-1', { type: 'result', done: true, turn: 2, content: 'answer two' });
  await tick();
  assert.match(JSON.stringify(rest.sent), /answer two/);
  const delivered = rest.sent.filter((entry) => /answer two/.test(JSON.stringify(entry.card ?? entry.text ?? '')));
  assert.equal(delivered.length, 1);

  // A duplicate terminal event carrying the closed turn id is consumed silently.
  sessions.emit('session-1', { type: 'result', done: true, turn: 2, content: 'ghost duplicate' });
  await tick();
  assert.equal(rest.sent.filter((entry) => /ghost duplicate/.test(JSON.stringify(entry))).length, 0);

  // turn 1 belongs to the first card, turn 2 to the second.
  const created = rest.sent.filter((entry) => entry.kind === 'reply-card' && entry.id);
  const processCards = created.filter((entry) => /排队中|进行中|已完成/.test(JSON.stringify(entry.card))
    && JSON.stringify(entry.card).includes('body'));
  assert.equal(processCards.length, 2);
  const end1 = rest.sent.filter((entry) => entry.kind === 'patch' && entry.messageId === processCards[0].id).at(-1);
  const end2 = rest.sent.filter((entry) => entry.kind === 'patch' && entry.messageId === processCards[1].id).at(-1);
  assert.match(JSON.stringify(end1.card), /work one/);
  assert.doesNotMatch(JSON.stringify(end1.card), /work two/);
  assert.match(JSON.stringify(end2.card), /work two/);
  assert.doesNotMatch(JSON.stringify(end2.card), /work one/);
});
