/**
 * `state.json`: the file that makes a `/bind` survive a restart.
 *
 * The defect this pins is concrete: `createRoutingStore()` used to be called with no
 * state and `snapshot()` had no caller, so every desktop restart silently dropped every
 * chat → workspace binding. The tests below cover what the file must survive, what it
 * must tolerate (a corrupt file must not stop the plugin), and the TTLs that keep it
 * from growing forever.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { persistRouting, ROUTING_WRITERS } from '../../src/host/routing/persist.js';
import { createRoutingStore } from '../../src/host/routing/store.js';
import {
  BAD_CHAT_TTL_MS,
  BOUND_GROUP_TTL_MS,
  DESKTOP_SESSION_TTL_MS,
  SESSION_TOPIC_TTL_MS,
  STATE_VERSION,
  createStateStore,
  emptyState,
  normaliseState,
  resolveStatePath,
  sweepState,
} from '../../src/host/storage/state.js';

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'cc-state-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('a missing file yields a fresh, complete state', (t) => {
  const home = sandbox(t);
  const store = createStateStore({ home, environment: {}, debounceMs: 1 });
  assert.equal(store.load.created, true);
  assert.equal(store.state.version, STATE_VERSION);
  assert.deepEqual(store.state.routing, { version: 2, workspaces: [], bindings: [] });
  assert.deepEqual(store.state.desktopSessions, {});
  assert.equal(store.path, resolveStatePath({ home, environment: {} }).file);
});

test('what is written comes back, including the routing section', (t) => {
  const home = sandbox(t);
  const clock = () => 7;
  const first = createStateStore({ home, environment: {}, debounceMs: 1, now: clock });
  first.state.routing.workspaces.push({ id: 'ws-1', path: 'D:/work/cc-work', sessionIds: ['s1'] });
  first.state.routing.bindings.push({ chatId: 'oc_a', topicId: null, workspaceId: 'ws-1', sessionId: 's1', boundAt: 7 });
  first.state.groupCache['ws-1'] = { chatId: 'oc_a', created: true, ts: 7 };
  first.state.topicRoots['oc_a|s1'] = { rootId: 'om_root', ts: 7 };
  first.state.badChats.oc_dead = { ts: 7, error: '232009' };
  assert.equal(first.flush(), true);

  const second = createStateStore({ home, environment: {}, debounceMs: 1, now: clock });
  assert.deepEqual(second.state.routing.bindings.map((entry) => entry.chatId), ['oc_a']);
  assert.equal(second.state.groupCache['ws-1'].created, true);
  assert.equal(second.state.topicRoots['oc_a|s1'].rootId, 'om_root');
  assert.equal(second.state.badChats.oc_dead.error, '232009');
});

test('a one-shot repair journal fixes an already-split topic and is consumed', (t) => {
  const home = sandbox(t);
  const clock = () => 50;
  const first = createStateStore({ home, environment: {}, debounceMs: 1, now: clock });
  first.state.routing.workspaces.push({ id: 'ws-1', path: 'D:/work', sessionIds: ['s-good', 's-wrong'] });
  first.state.routing.bindings.push(
    { chatId: 'oc_a', topicId: 'omt_topic', workspaceId: 'ws-1', sessionId: 's-wrong', boundAt: 2 },
  );
  assert.equal(first.flush(), true);
  const dir = join(home, '.cc-connect-v2');
  writeFileSync(join(dir, 'pending-topic-repair.json'), JSON.stringify({
    version: 1,
    repairs: [{
      chatId: 'oc_a', threadId: 'omt_topic', rootId: 'om_root',
      fromSessionId: 's-wrong', toSessionId: 's-good',
    }],
  }));

  const repaired = createStateStore({ home, environment: {}, debounceMs: 1, now: clock });
  assert.ok(repaired.topicRepairs > 0);
  assert.equal(repaired.state.routing.bindings[0].sessionId, 's-good');
  assert.equal(repaired.state.topicOwners.oc_a['r:om_root'].sessionId, 's-good');
  assert.equal(repaired.state.topicOwners.oc_a['t:omt_topic'].sessionId, 's-good');
  assert.equal(repaired.state.topicRoots['oc_a|s-good'].rootId, 'om_root');
  assert.equal(existsSync(join(dir, 'pending-topic-repair.json')), false, 'the journal is consumed');
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('pending-topic-repair.json.applied-')).length, 1);

  const reopened = createStateStore({ home, environment: {}, debounceMs: 1, now: clock });
  assert.equal(reopened.state.routing.bindings[0].sessionId, 's-good');
});

test('a topic root remembers whether it was headed by the real title, across a restart', (t) => {
  // Diagnostic record added 2026-12-09: 「首次创建话题没有会话标题」 is answerable from
  // state alone only if `titled`/`title` survive the round trip. An entry written by an
  // older build (neither field) must still load.
  const home = sandbox(t);
  const clock = () => 7;
  const first = createStateStore({ home, environment: {}, debounceMs: 1, now: clock });
  first.state.topicRoots['oc_a|s1'] = { rootId: 'om_titled', ts: 7, title: '修一下登录', titled: true };
  first.state.topicRoots['oc_a|s2'] = { rootId: 'om_generated', ts: 7, title: 'cc-work 会话 12345678', titled: false };
  first.state.topicRoots['oc_a|s3'] = { rootId: 'om_old', ts: 7 };
  assert.equal(first.flush(), true);

  const second = createStateStore({ home, environment: {}, debounceMs: 1, now: clock });
  assert.deepEqual(
    { title: second.state.topicRoots['oc_a|s1'].title, titled: second.state.topicRoots['oc_a|s1'].titled },
    { title: '修一下登录', titled: true },
  );
  assert.equal(second.state.topicRoots['oc_a|s2'].titled, false);
  assert.equal(second.state.topicRoots['oc_a|s3'].rootId, 'om_old', 'an older entry without the fields still loads');
  assert.equal(second.state.topicRoots['oc_a|s3'].titled, undefined);
});

test('the file is written with 0600 and cannot be read by other users', (t) => {
  const home = sandbox(t);
  const store = createStateStore({ home, environment: {}, debounceMs: 1 });
  store.flush();
  const stats = statSync(store.path);
  assert.equal(stats.isFile(), true, 'flushing creates the file');
  if (process.platform !== 'win32') {
    // Windows permissions come from the profile ACL, not the mode bits.
    assert.equal(stats.mode & 0o777, 0o600);
  }
  assert.equal(JSON.parse(readFileSync(store.path, 'utf8')).version, STATE_VERSION);
});

test('a corrupt file is moved aside instead of stopping the plugin', (t) => {
  const home = sandbox(t);
  const store = createStateStore({ home, environment: {}, debounceMs: 1 });
  store.flush();
  writeFileSync(store.path, '{ this is not json', 'utf8');

  const reopened = createStateStore({ home, environment: {}, debounceMs: 1 });
  assert.equal(reopened.load.ok, false);
  assert.match(reopened.load.error, /unreadable/);
  assert.deepEqual(reopened.state.routing.bindings, [], 'and it starts from empty state');
  // The evidence is kept, not deleted.
  const dir = join(home, '.cc-connect-v2');
  assert.ok(existsSync(store.path) === false || readFileSync(store.path, 'utf8').startsWith('{'));
  const moved = readdirSync(dir).filter((name) => name.startsWith('state.json.corrupt-'));
  assert.equal(moved.length, 1, 'the broken file is preserved for diagnosis');
});

test('an unknown version is discarded, not half-read', () => {
  const state = normaliseState({ version: 99, routing: { workspaces: [{ id: 'x', path: 'y', sessionIds: [] }], bindings: [] } });
  assert.deepEqual(state.routing.bindings, []);
  assert.deepEqual(state.routing.workspaces, []);
});

test('the sweep drops exactly the expired entries', () => {
  const state = emptyState();
  const now = 1_000_000_000;
  state.desktopSessions.live = { until: now + 1000, reason: '' };
  state.desktopSessions.dead = { until: now - 1000, reason: '' };
  state.topicRoots.fresh = { rootId: 'om_1', ts: now - 1000 };
  state.topicRoots.stale = { rootId: 'om_2', ts: now - SESSION_TOPIC_TTL_MS - 1 };
  state.groupCache.bound = { chatId: 'oc_b', created: false, ts: now - BOUND_GROUP_TTL_MS - 1 };
  state.groupCache.mine = { chatId: 'oc_c', created: true, ts: now - BOUND_GROUP_TTL_MS - 1 };
  state.badChats.old = { ts: now - BAD_CHAT_TTL_MS - 1, error: '' };

  const removed = sweepState(state, now);
  assert.equal(removed, 4);
  assert.deepEqual(Object.keys(state.desktopSessions), ['live']);
  assert.deepEqual(Object.keys(state.topicRoots), ['fresh']);
  assert.deepEqual(Object.keys(state.groupCache), ['mine'], 'a group we created never expires');
  assert.deepEqual(Object.keys(state.badChats), []);
  assert.equal(DESKTOP_SESSION_TTL_MS, 24 * 60 * 60 * 1000, 'v1 kept 「回桌面·本会话」 for 24h');
});

test('writes are coalesced: ten changes are one file write', (t) => {
  const home = sandbox(t);
  const store = createStateStore({ home, environment: {}, debounceMs: 1000 });
  for (let index = 0; index < 10; index += 1) {
    store.state.badChats[`oc_${index}`] = { ts: 1, error: '' };
    store.scheduleSave();
  }
  assert.equal(store.pending, true);
  assert.equal(existsSync(store.path), false, 'nothing is written until the debounce fires');
  assert.equal(store.flush(), true);
  assert.equal(Object.keys(JSON.parse(readFileSync(store.path, 'utf8')).badChats).length, 10);
  assert.equal(store.pending, false);
});

test('every routing writer persists, so a /bind survives the restart', (t) => {
  const home = sandbox(t);
  const stateStore = createStateStore({ home, environment: {}, debounceMs: 1, now: () => 7 });
  const store = createRoutingStore({ state: stateStore.state.routing });
  // The wrapper's list and the store's API must not drift apart.
  for (const method of ROUTING_WRITERS) assert.equal(typeof store[method], 'function', `store is missing ${method}`);
  const routing = persistRouting(store, stateStore);

  routing.registerWorkspace('ws-1', 'D:/work/cc-work');
  routing.bind('oc_work', null, 'ws-1');
  routing.addSession('ws-1', 'D:/work/cc-work', 's1');
  routing.bindSession('oc_work', null, 's1');
  routing.addSession('ws-1', 'D:/work/cc-work', 's2');
  routing.selectSession('oc_work', null, 's2');
  stateStore.flush();

  // A fresh process (which is what a desktop restart is) reads it back.
  const reopened = createStateStore({ home, environment: {}, debounceMs: 1, now: () => 7 });
  const restored = createRoutingStore({ state: reopened.state.routing });
  assert.deepEqual(restored.bindings().map((entry) => entry.chatId), ['oc_work']);
  assert.equal(restored.bindings()[0].sessionId, 's2');
  assert.equal(restored.bindings()[0].explicit, true, 'a /switch choice survives a restart');
  assert.deepEqual(restored.workspaces().map((entry) => entry.id), ['ws-1']);
  assert.equal(restored.resolveDeliveryForSession('s1').chatId, 'oc_work', 'and it still resolves');
});

test('the chats the user talks in survive a restart, and an old file stays usable', async () => {
  const { createStateStore, emptyState, normaliseState } = await import('../../src/host/storage/state.js');
  // A state file written before recentChats existed must still load (and gain the field).
  const legacy = emptyState();
  delete legacy.recentChats;
  const normalised = normaliseState({ ...legacy, version: legacy.version });
  assert.deepEqual(normalised.recentChats, {}, 'the section appears with an empty default');

  normalised.recentChats = { oc_a: { ts: 5, chatType: 'group' }, '': { ts: 6 } };
  const reloaded = normaliseState({ ...normalised, version: normalised.version });
  assert.deepEqual(Object.keys(reloaded.recentChats), ['oc_a'], 'empty chat ids are dropped');
  assert.equal(reloaded.recentChats.oc_a.ts, 5);
  assert.equal(typeof createStateStore, 'function');
});
