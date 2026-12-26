/**
 * v1's `group_qa`, rebuilt: workspace → group → per-session topic.
 *
 * What this pins, and why each case exists:
 *  - a bound workspace uses its group and never creates one;
 *  - an unbound workspace gets ONE group even under concurrent cards (v1 needed a file
 *    lock for this; here it is a promise map);
 *  - the group is named after the directory, the user is made owner first and the bot
 *    second (v1 patch 36), and the binding is written before anything else can fail;
 *  - each session gets its own topic root, cached for 24 h;
 *  - a dead group is skipped, and a failure returns null so the bridge falls back.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createGroupRouter, workspaceName, GROUP_ANNOUNCEMENT } from '../../src/host/interaction/group-router.js';
import { createRoutingStore } from '../../src/host/routing/store.js';

/** A REST stub that records calls and can be scripted to fail. */
function fakeRest(options = {}) {
  const calls = [];
  let counter = 0;
  return {
    calls,
    async createChat(request) {
      calls.push({ method: 'createChat', request });
      if (options.createError !== undefined) throw new Error(options.createError);
      if (request.ownerId !== undefined && options.refuseOwner === true) {
        return { chatId: '', name: request.name };
      }
      counter += 1;
      return { chatId: `oc_new_${counter}`, name: request.name };
    },
    async sendText(chatId, text) {
      calls.push({ method: 'sendText', chatId, text });
      if (options.sendError !== undefined) throw new Error(options.sendError);
      counter += 1;
      return { messageId: `om_${counter}` };
    },
    creates() { return calls.filter((call) => call.method === 'createChat'); },
    texts() { return calls.filter((call) => call.method === 'sendText'); },
  };
}

function fakeStateStore() {
  const state = {
    desktopSessions: {},
    groupCache: {},
    topicRoots: {},
    badChats: {},
  };
  return { state, saves: 0, scheduleSave() { this.saves += 1; } };
}

function harness(options = {}) {
  const rest = fakeRest(options);
  const routing = createRoutingStore({ now: () => 1000 });
  const stateStore = fakeStateStore();
  const workspaces = options.workspaces ?? {};
  const router = createGroupRouter({
    rest,
    routing,
    stateStore,
    logger: { info() {}, warn() {}, error() {} },
    now: options.now ?? (() => 1000),
    enabled: options.enabled ?? (() => true),
    createGroup: options.createGroup ?? (() => true),
    ownerOpenId: options.ownerOpenId ?? (() => 'ou_owner'),
    lookupWorkspace: (sessionId) => workspaces[sessionId] ?? null,
  });
  return { router, rest, routing, stateStore };
}

const work = { id: 'ws-1', path: 'D:\\work\\cc-work', sessionIds: ['s-desktop'] };

// --- which group wins (the 「提示不在群里」 fixes) ----------------------------

test('create:false never creates a group, so the caller can fall back to a real chat', async () => {
  const { router, rest } = harness({ workspaces: { 's-desktop': work } });
  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x', create: false });
  assert.equal(channel, null);
  assert.equal(rest.creates().length, 0, 'looking for a group must not open one');
});

test('a chat this session was already used in wins over the workspace group', async () => {
  const { router, routing, rest } = harness({ workspaces: { 's-desktop': work } });
  // The user talked to this session in their own group earlier.
  routing.bind('oc_user_group', null, 'ws-1');
  routing.addSession('ws-1', work.path, 's-desktop');
  routing.bindSession('oc_user_group', null, 's-desktop');

  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x' });
  assert.equal(channel.chatId, 'oc_user_group');
  assert.equal(rest.creates().length, 0, 'no group is created for a session that already has one');
});

test('a workspace bound under a different id but the same path is still found', async () => {
  const { router, routing, rest } = harness({ workspaces: { 's-desktop': work } });
  // Same folder, another workspace id (the upgrade case: an old binding and a fresh
  // workspace/create for the same directory).
  routing.registerWorkspace('ws-old', 'D:/work/cc-work');
  routing.bind('oc_user_group', null, 'ws-old');

  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x' });
  assert.equal(channel.chatId, 'oc_user_group');
  assert.equal(rest.creates().length, 0);
});

test('a group this plugin created is not preferred over a bound one', async () => {
  const { router, routing, stateStore } = harness({ workspaces: { 's-desktop': work } });
  // The plugin created a group for this workspace before the user bound their own.
  stateStore.state.groupCache['ws-1'] = { chatId: 'oc_created', created: true, ts: 1 };
  routing.bind('oc_user_group', null, 'ws-1');

  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x' });
  assert.equal(channel.chatId, 'oc_user_group', 'the group the person bound wins');
});

test('create:false returns a group the plugin created earlier — it only refuses to OPEN one', async () => {
  // Creation binds the group, so it LOOKS like a user binding — and until 2026-11-30 the
  // lookup ignored it for exactly that reason. With every workspace's group excluded, the
  // bridge fell through to 「the chat the user last wrote in」 for all of them at once
  // (「所有的都会转移到 dshswitch 上」). 「Do not create」 must not mean 「ignore what exists」.
  const { router, routing, stateStore, rest } = harness({ workspaces: { 's-desktop': work } });
  stateStore.state.groupCache['ws-1'] = { chatId: 'oc_created', created: true, ts: 1 };
  routing.bind('oc_created', null, 'ws-1');

  const lookup = await router.resolveChannel({ sessionId: 's-desktop', title: 'x', create: false });
  assert.equal(lookup.chatId, 'oc_created', 'the workspace\'s own group is the answer, not a stranger\'s chat');
  assert.equal(rest.creates().length, 0, 'looking for a group must not open one');
  // The cache entry must keep saying `created`: it is what keeps the group from expiring
  // after ten minutes (a created group has no binding behind it to re-resolve).
  assert.equal(stateStore.state.groupCache['ws-1'].created, true, 'a lookup never downgrades a created group');
});

test('create:false also returns a bound group that is only in the cache (fresh, inside its TTL)', async () => {
  // Resolved a moment ago, cached as `created: false`, and the binding itself is gone
  // from the routing store (or never persisted). The fresh cache entry is still the
  // answer, and nothing is opened.
  const { router, stateStore, rest } = harness({ workspaces: { 's-desktop': work } });
  stateStore.state.groupCache['ws-1'] = { chatId: 'oc_user_group', created: false, ts: 999 };

  const lookup = await router.resolveChannel({ sessionId: 's-desktop', title: 'x', create: false });
  assert.equal(lookup.chatId, 'oc_user_group');
  assert.equal(rest.creates().length, 0);
});

test('a created group is still used when it is all there is', async () => {
  const { router, rest, stateStore } = harness({ workspaces: { 's-desktop': work } });
  stateStore.state.groupCache['ws-1'] = { chatId: 'oc_created', created: true, ts: 1 };

  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x' });
  assert.equal(channel.chatId, 'oc_created');
  assert.equal(rest.creates().length, 0, 'nothing new is created');
});


test('an unbound workspace gets a group named after the directory, with the user as owner', async () => {
  const { router, rest, routing, stateStore } = harness({ workspaces: { 's-desktop': work } });
  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: '修一下登录' });

  assert.ok(channel !== null);
  assert.equal(channel.chatId, 'oc_new_1');
  assert.equal(channel.workspaceId, 'ws-1');

  const created = rest.creates()[0].request;
  assert.equal(created.name, 'cc-work', 'v1: the group name is the workspace directory');
  assert.equal(created.ownerId, 'ou_owner', 'v1 patch 36: the user owns it');
  assert.deepEqual(created.memberOpenIds, undefined, 'the owner is not also listed as a member');

  // 建群即绑定: without this the group routes nowhere and messages in it would be lost.
  assert.deepEqual(routing.bindings().map((entry) => entry.chatId), ['oc_new_1']);
  assert.equal(routing.bindings()[0].workspaceId, 'ws-1');
  assert.equal(stateStore.state.groupCache['ws-1'].created, true);
  // The announcement is v1's seed message, posted once, in the main timeline.
  assert.match(rest.texts()[0].text, /本群是对应工作区的飞书会话群/);
});

test('the session gets its own topic, and a second render reuses it', async () => {
  const { router, rest, stateStore } = harness({
    workspaces: { 's-desktop': work, 's-other': { ...work, sessionIds: ['s-other'] } },
  });

  const first = await router.resolveChannel({ sessionId: 's-desktop', title: '修一下登录' });
  assert.ok(first.rootId !== null, 'a topic root is created on first use');
  const rootText = rest.texts().find((call) => call.text === '修一下登录');
  assert.ok(rootText !== undefined, 'v1: the topic root message is the session title');
  const owner = stateStore.state.topicOwners[first.chatId][`r:${first.rootId}`];
  assert.equal(owner.sessionId, 's-desktop', 'the root message is also the durable topic → session handle');

  const second = await router.resolveChannel({ sessionId: 's-desktop', title: '修一下登录' });
  assert.equal(second.rootId, first.rootId, 'the same session reuses its topic');
  assert.equal(rest.texts().filter((call) => call.text === '修一下登录').length, 1);

  const other = await router.resolveChannel({ sessionId: 's-other', title: '另一个会话' });
  assert.notEqual(other.rootId, first.rootId, 'a different session gets a different topic');
  assert.equal(other.chatId, first.chatId, 'in the same workspace group');
});

test('concurrent cards in one workspace create exactly one group', async () => {
  const { router, rest } = harness({ workspaces: { 's-a': { ...work, id: 'ws-1' }, 's-b': { ...work, id: 'ws-1' } } });
  const [a, b] = await Promise.all([
    router.resolveChannel({ sessionId: 's-a', title: 'A' }),
    router.resolveChannel({ sessionId: 's-b', title: 'B' }),
  ]);
  assert.equal(rest.creates().length, 1, `one group, got ${rest.creates().length}`);
  assert.equal(a.chatId, b.chatId);
});

test('a bound workspace uses its group and never creates one', async () => {
  const { router, rest, routing } = harness({ workspaces: { 's-desktop': work } });
  routing.registerWorkspace('ws-1', work.path);
  routing.bind('oc_bound', null, 'ws-1');

  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x' });
  assert.equal(channel.chatId, 'oc_bound');
  assert.equal(rest.creates().length, 0, 'a binding is authoritative');
});

test('the user being refused as owner falls back to a bot-owned group', async () => {
  const { router, rest } = harness({ workspaces: { 's-desktop': work }, refuseOwner: true });
  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x' });
  assert.ok(channel !== null, 'a refusal is not a failure');
  assert.equal(rest.creates().length, 2, 'first with owner_id, then without');
  assert.equal(rest.creates()[1].request.ownerId, undefined);
  assert.deepEqual(rest.creates()[1].request.memberOpenIds, ['ou_owner'], 'and the user still ends up in it');
});

test('a dead group is skipped and the next resolution creates a fresh one', async () => {
  const { router, rest, routing, stateStore } = harness({ workspaces: { 's-desktop': work } });
  routing.registerWorkspace('ws-1', work.path);
  routing.bind('oc_dead', null, 'ws-1');
  stateStore.state.badChats.oc_dead = { ts: 1000, error: '232009 dissolved' };

  const channel = await router.resolveChannel({ sessionId: 's-desktop', title: 'x' });
  assert.notEqual(channel.chatId, 'oc_dead');
  assert.equal(rest.creates().length, 1);

  router.noteBad('oc_new_1', new Error('232009'));
  assert.equal(router.isBad('oc_new_1'), true);
});

test('a create failure returns null instead of throwing', async () => {
  const { router } = harness({ workspaces: { 's-desktop': work }, createError: 'code=99991672 no im:chat' });
  assert.equal(await router.resolveChannel({ sessionId: 's-desktop', title: 'x' }), null);
});

test('the master switch and the create switch are both honoured', async () => {
  const off = harness({ workspaces: { 's-desktop': work }, enabled: () => false });
  assert.equal(await off.router.resolveChannel({ sessionId: 's-desktop', title: 'x' }), null);

  const noCreate = harness({ workspaces: { 's-desktop': work }, createGroup: () => false });
  assert.equal(await noCreate.router.resolveChannel({ sessionId: 's-desktop', title: 'x' }), null);
  assert.equal(noCreate.rest.creates().length, 0, 'the switch is about the side effect');
});

test('a session with no workspace resolves to nothing', async () => {
  const { router, rest } = harness({ workspaces: {} });
  assert.equal(await router.resolveChannel({ sessionId: 's-unknown', title: 'x' }), null);
  assert.equal(rest.creates().length, 0);
});

test('the topic root falls back to a generated heading when the session has no title', async () => {
  const { router, rest } = harness({ workspaces: { 's-desktop': work } });
  await router.resolveChannel({ sessionId: 's-desktop', title: '' });
  const heading = rest.texts().find((call) => call.text !== GROUP_ANNOUNCEMENT);
  assert.match(heading.text, /cc-work 会话 s-deskto/);
});

test('the generated heading drops DSH\'s `session-` prefix (it was the whole heading)', async () => {
  // 2026-12-09: a DSH id is `session-<uuid>`; the v1-era 8-character cut produced the
  // literal 「cc-work 会话 session-：」 — a topic root with no usable identity at all.
  const session = 'session-12345678-1234-4234-8234-123456789abc';
  const { router, rest } = harness({ workspaces: { [session]: work } });
  await router.resolveChannel({ sessionId: session, title: '' });
  const heading = rest.texts().find((call) => call.text !== GROUP_ANNOUNCEMENT);
  assert.match(heading.text, /cc-work 会话 12345678/, 'the id part that identifies the session');
  assert.doesNotMatch(heading.text, /session-/, 'never the bare prefix');
});

test('a session whose id is nothing but the prefix still gets a non-empty heading', async () => {
  const { router, rest } = harness({ workspaces: { 'session-': work } });
  await router.resolveChannel({ sessionId: 'session-', title: '' });
  const heading = rest.texts().find((call) => call.text !== GROUP_ANNOUNCEMENT);
  assert.match(heading.text, /cc-work 会话 session-/, 'falls back to the old cut rather than an empty name');
});

test('the topic root is the session title, and the record says so', async () => {
  const { router, rest, stateStore } = harness({ workspaces: { 's-desktop': work } });
  await router.resolveChannel({ sessionId: 's-desktop', title: '修一下登录' });
  const heading = rest.texts().find((call) => call.text !== GROUP_ANNOUNCEMENT);
  assert.equal(heading.text, '修一下登录');
  const records = Object.values(stateStore.state.topicRoots);
  assert.equal(records.length, 1);
  assert.deepEqual(
    { title: records[0].title, titled: records[0].titled },
    { title: '修一下登录', titled: true },
  );
});

test('workspaceName takes the last path segment on either separator', () => {
  assert.equal(workspaceName('D:\\work\\cc-work'), 'cc-work');
  assert.equal(workspaceName('D:/work/cc-work/'), 'cc-work');
  assert.equal(workspaceName('/home/me/project'), 'project');
  assert.equal(workspaceName(''), '');
  assert.equal(workspaceName(undefined), '');
});
