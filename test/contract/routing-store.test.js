/**
 * Routing store tests.
 *
 * Two of these encode corrections of real v1 behaviour rather than parity:
 *   - a desktop session's card must go to its OWN workspace's chat, never to
 *     "whichever group spoke to the agent most recently";
 *   - resolution must never invent a binding.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { SCHEMA_VERSION, createRoutingStore, validateState } from '../../src/host/routing/store.js';

function store(options = {}) {
  return createRoutingStore({ now: () => 1000, ...options });
}

// --- binding ---------------------------------------------------------------

test('a chat-level binding covers every topic in that chat', () => {
  const routing = store();
  routing.bind('chat-a', null, 'ws-1');
  assert.equal(routing.resolve('chat-a', null).workspaceId, 'ws-1');
  assert.equal(routing.resolve('chat-a', 'topic-9').workspaceId, 'ws-1', 'topics inherit the chat binding');
});

test('a topic binding overrides the chat default for that topic only', () => {
  const routing = store();
  routing.bind('chat-a', null, 'ws-default');
  routing.bind('chat-a', 'topic-1', 'ws-special');

  assert.equal(routing.resolve('chat-a', 'topic-1').workspaceId, 'ws-special');
  assert.equal(routing.resolve('chat-a', 'topic-2').workspaceId, 'ws-default');
  assert.equal(routing.resolve('chat-a', null).workspaceId, 'ws-default');
});

test('re-binding moves the binding instead of duplicating it', () => {
  const routing = store();
  routing.bind('chat-a', null, 'ws-1');
  routing.bind('chat-a', null, 'ws-2');
  assert.equal(routing.bindings().length, 1, 'no duplicate row');
  assert.equal(routing.resolve('chat-a', null).workspaceId, 'ws-2');
});

test('unbind removes only the requested key', () => {
  const routing = store();
  routing.bind('chat-a', null, 'ws-1');
  routing.bind('chat-a', 'topic-1', 'ws-2');

  assert.equal(routing.unbind('chat-a', 'topic-1'), true);
  assert.equal(routing.resolve('chat-a', 'topic-1').workspaceId, 'ws-1', 'falls back to the chat binding');
  assert.equal(routing.unbind('chat-a', 'topic-1'), false, 'second unbind is a no-op');
  assert.equal(routing.bindings().length, 1);
});

test('an unbound chat resolves to null rather than guessing', () => {
  const routing = store();
  assert.equal(routing.resolve('chat-unknown', null), null);
});

test('resolution never creates a binding', () => {
  const routing = store();
  routing.resolve('chat-a', 'topic-1');
  routing.resolve('chat-b', null);
  assert.equal(routing.bindings().length, 0, 'a read path must not write');
});

test('binding to an unknown workspace is allowed but never guessed at delivery', () => {
  // bind() deliberately does not require the workspace row to exist yet: the
  // desktop may bind before the first session lands.
  const routing = store();
  routing.bind('chat-a', null, 'ws-not-yet');
  assert.equal(routing.resolve('chat-a', null).workspaceId, 'ws-not-yet');
  assert.equal(routing.resolveDeliveryForSession('session-x'), null, 'no session ⇒ no delivery target');
});

// --- sessions --------------------------------------------------------------

test('a session joins its workspace and is removed from it', () => {
  const routing = store();
  const created = routing.addSession('ws-1', 'D:/work/a', 'session-1');
  assert.deepEqual(created.sessionIds, ['session-1']);
  assert.equal(routing.workspaceOfSession('session-1').path, 'D:/work/a');

  routing.addSession('ws-1', 'D:/work/a', 'session-1');
  assert.deepEqual(routing.workspaceOfSession('session-1').sessionIds, ['session-1'], 'adding twice is idempotent');

  assert.equal(routing.removeSession('ws-1', 'session-1'), true);
  assert.equal(routing.workspaceOfSession('session-1'), null);
  assert.equal(routing.removeSession('ws-1', 'session-1'), false);
});

test('removing a session clears any binding that pointed at it', () => {
  const routing = store();
  routing.bind('chat-a', null, 'ws-1');
  routing.addSession('ws-1', 'D:/work/a', 'session-1');
  routing.bindSession('chat-a', null, 'session-1');

  routing.removeSession('ws-1', 'session-1');
  assert.equal(routing.resolve('chat-a', null).sessionId, null, 'a dangling session id must not survive');
  assert.equal(routing.resolve('chat-a', null).workspaceId, 'ws-1', 'the workspace binding itself stays');
});

test('binding a session to an unbound chat is an error, not a silent create', () => {
  const routing = store();
  assert.throws(() => routing.bindSession('chat-a', null, 'session-1'), /no binding/);
  assert.throws(() => routing.bindSession('chat-a', 'topic-1', 'session-1'), /no binding/);
});

test('clearSession forgets the old session for /new but keeps the workspace binding', () => {
  const routing = store();
  routing.bind('chat-a', 'topic-1', 'ws-1');
  routing.bindSession('chat-a', 'topic-1', 'session-1');
  assert.equal(routing.clearSession('chat-a', 'topic-1'), true);
  assert.equal(routing.resolveExact('chat-a', 'topic-1').sessionId, null);
  assert.equal(routing.resolve('chat-a', 'topic-1').workspaceId, 'ws-1');
  assert.equal(routing.clearSession('chat-a', 'missing'), false);
});

test('bindSession is exact: a topic must not write its session into the group default', () => {
  // The old fallback fixed 「no binding」 by sending every topic into the group's DSH
  // conversation. Topic resolution now creates its own workspace row first.
  const routing = store();
  routing.bind('chat-a', null, 'ws-1');
  assert.equal(routing.resolveExact('chat-a', 'topic-9'), null);
  assert.throws(() => routing.bindSession('chat-a', 'topic-9', 'session-1'), /no binding/);
  assert.equal(routing.resolve('chat-a', null).sessionId, null, 'the group default was not changed');

  routing.bind('chat-a', 'topic-9', 'ws-2');
  const exact = routing.bindSession('chat-a', 'topic-9', 'session-2');
  assert.equal(exact.topicId, 'topic-9');
  assert.equal(exact.sessionId, 'session-2');
  assert.equal(routing.resolveExact('chat-a', 'topic-9').sessionId, 'session-2');
  assert.equal(routing.resolve('chat-a', null).sessionId, null, 'chat binding untouched');
});

// --- desktop delivery (the v1 defect) --------------------------------------

test('a desktop interaction goes to its own workspace, not the newest chat', () => {
  const routing = store();
  routing.addSession('ws-writing', 'D:/work/writing', 'session-writing');
  routing.addSession('ws-checker', 'D:/work/checker', 'session-checker');

  routing.bind('chat-checker', null, 'ws-checker');
  routing.bind('chat-writing', null, 'ws-writing');
  // The checker chat spoke last — v1 would have picked it for the writing session.
  routing.bind('chat-checker', null, 'ws-checker');

  const target = routing.resolveDeliveryForSession('session-writing');
  assert.equal(target.chatId, 'chat-writing', 'delivery must follow the workspace, never recency');
  assert.equal(target.workspaceId, 'ws-writing');
});

test('a session in an unbound workspace gets NO delivery target', () => {
  // Refusing is correct: a card contains tool arguments and file paths.
  const routing = store();
  routing.addSession('ws-private', 'D:/work/private', 'session-private');
  routing.bind('chat-other', null, 'ws-other');

  assert.equal(routing.resolveDeliveryForSession('session-private'), null);
});

test('within one workspace a topic binding wins over the chat binding', () => {
  const routing = store();
  routing.addSession('ws-1', 'D:/work', 'session-1');
  routing.bind('chat-a', null, 'ws-1');
  routing.bind('chat-a', 'topic-7', 'ws-1');

  const target = routing.resolveDeliveryForSession('session-1');
  assert.equal(target.topicId, 'topic-7', 'the specific conversation is preferred');
});

test('a session-attached conversation wins over another session in the same workspace', () => {
  const routing = store();
  routing.addSession('ws-1', 'D:/work', 'session-1');
  routing.addSession('ws-1', 'D:/work', 'session-2');
  routing.bind('chat-1', null, 'ws-1');
  routing.bindSession('chat-1', null, 'session-2');
  routing.bind('chat-2', null, 'ws-1');
  routing.bindSession('chat-2', null, 'session-1');

  const target = routing.resolveDeliveryForSession('session-1');
  assert.equal(target.chatId, 'chat-2', 'never another session\'s attached conversation');
});

test('two chats on one workspace resolve to the most recently bound', () => {
  let clock = 1;
  const routing = createRoutingStore({ now: () => clock });
  routing.addSession('ws-1', 'D:/work', 'session-1');
  routing.bind('chat-old', null, 'ws-1');
  clock = 2;
  routing.bind('chat-new', null, 'ws-1');

  assert.equal(routing.resolveDeliveryForSession('session-1').chatId, 'chat-new');
});

test('delivery is deterministic for equal timestamps', () => {
  // Same clock for both binds: sorting must not depend on insertion luck alone.
  const routing = createRoutingStore({ now: () => 5 });
  routing.addSession('ws-1', 'D:/work', 'session-1');
  routing.bind('chat-1', null, 'ws-1');
  routing.bind('chat-1', 'topic-1', 'ws-1');

  assert.equal(routing.resolveDeliveryForSession('session-1').topicId, 'topic-1');
});

// --- persistence -----------------------------------------------------------

test('a snapshot round-trips through validation', () => {
  const routing = store();
  routing.bind('chat-a', null, 'ws-1');
  routing.addSession('ws-1', 'D:/work', 'session-1');

  const restored = createRoutingStore({ state: routing.snapshot() });
  assert.equal(restored.resolve('chat-a', null).workspaceId, 'ws-1');
  assert.equal(restored.workspaceOfSession('session-1').path, 'D:/work');
});

test('snapshots are detached from the live store', () => {
  const routing = store();
  routing.bind('chat-a', null, 'ws-1');
  const snapshot = routing.snapshot();
  snapshot.bindings[0].workspaceId = 'tampered';
  assert.equal(routing.resolve('chat-a', null).workspaceId, 'ws-1', 'a snapshot must be a copy');
});

test('corrupt state is refused with a specific reason', () => {
  assert.throws(() => validateState(null), /must be an object/);
  assert.throws(() => validateState({ version: 1, workspaces: [], bindings: [] }), /unsupported schema version/);
  assert.throws(() => validateState({ version: SCHEMA_VERSION, workspaces: {}, bindings: [] }), /workspaces must be an array/);
  assert.throws(
    () => validateState({ version: SCHEMA_VERSION, workspaces: [], bindings: [{ workspaceId: 'ws-1' }] }),
    /no chat id/,
  );
  assert.throws(
    () => validateState({
      version: SCHEMA_VERSION,
      workspaces: [],
      bindings: [
        { chatId: 'c', topicId: null, workspaceId: 'w' },
        { chatId: 'c', topicId: null, workspaceId: 'w' },
      ],
    }),
    /duplicate binding/,
  );
});

test('a binding without a topic is normalised to null', () => {
  const routing = createRoutingStore({
    state: { version: SCHEMA_VERSION, workspaces: [], bindings: [{ chatId: 'c', workspaceId: 'w' }] },
  });
  assert.equal(routing.resolve('c', null).topicId, null);
  assert.equal(routing.resolve('c', 'ignored-topic').workspaceId, 'w');
});
