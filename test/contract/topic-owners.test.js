import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  forgetTopicOwner,
  lookupTopicOwner,
  normaliseTopicOwners,
  pruneTopicOwners,
  recordTopicOwner,
  seedTopicOwnersFromRoots,
} from '../../src/host/routing/topics.js';
import { emptyState, normaliseState, sweepState, SESSION_TOPIC_TTL_MS } from '../../src/host/storage/state.js';

test('records the root message id, then the thread alias, and looks up both', () => {
  const state = emptyState();
  assert.equal(recordTopicOwner(state, { chatId: 'oc_1', rootId: 'om_root', sessionId: 'session-a', ts: 10 }), true);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_root' }).sessionId, 'session-a');
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', threadId: 'omt_thread' }), null);

  assert.equal(recordTopicOwner(state, {
    chatId: 'oc_1', threadId: 'omt_thread', rootId: 'om_root', sessionId: 'session-a', ts: 20,
  }), true);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', threadId: 'omt_thread' }).sessionId, 'session-a');
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_root' }).threadId, 'omt_thread');
});

test('ids only match inside their own chat and an alias cannot be stolen', () => {
  const state = emptyState();
  recordTopicOwner(state, { chatId: 'oc_1', rootId: 'om_root', threadId: 'omt_t', sessionId: 'session-a' });
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_2', rootId: 'om_root' }), null);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_2', threadId: 'omt_t' }), null);

  assert.equal(recordTopicOwner(state, {
    chatId: 'oc_1', rootId: 'om_root', threadId: 'omt_t', sessionId: 'session-b',
  }), false);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', threadId: 'omt_t' }).sessionId, 'session-a');
});

test('only the named topic is forgotten', () => {
  const state = emptyState();
  recordTopicOwner(state, { chatId: 'oc_1', rootId: 'om_a', sessionId: 'session-a' });
  recordTopicOwner(state, { chatId: 'oc_1', rootId: 'om_b', sessionId: 'session-b' });
  assert.equal(forgetTopicOwner(state, { chatId: 'oc_1', rootId: 'om_a' }), true);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_a' }), null);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_b' }).sessionId, 'session-b');
});

test('existing topicRoots are seeded and survive the transient cache expiry', () => {
  const state = emptyState();
  state.topicRoots['oc_1|session-a'] = { rootId: 'om_root', ts: 1, title: '20家订阅计划横向对比', titled: true };
  assert.equal(seedTopicOwnersFromRoots(state), 1);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_root' }).sessionId, 'session-a');

  sweepState(state, SESSION_TOPIC_TTL_MS + 10_000);
  assert.equal(state.topicRoots['oc_1|session-a'], undefined);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_root' }).sessionId, 'session-a');
});

test('state loading seeds ownership from an older state file', () => {
  const loaded = normaliseState({
    ...emptyState(),
    topicRoots: { 'oc_1|session-a': { rootId: 'om_root', ts: 7, title: 'A', titled: true } },
    topicOwners: undefined,
  });
  assert.equal(lookupTopicOwner(loaded, { chatId: 'oc_1', rootId: 'om_root' }).sessionId, 'session-a');
});

test('malformed owner entries are discarded and the registry is bounded', () => {
  const clean = normaliseTopicOwners({
    oc_1: {
      'r:om_ok': { sessionId: 'session-a', rootId: 'om_ok', ts: 1 },
      't:omt_ok': { sessionId: '', threadId: 'omt_ok' },
      bogus: { sessionId: 'session-x' },
    },
  });
  assert.deepEqual(Object.keys(clean.oc_1), ['r:om_ok']);

  const state = emptyState();
  for (let index = 0; index < 4; index += 1) {
    recordTopicOwner(state, { chatId: 'oc_1', rootId: `om_${index}`, sessionId: 'session-a', ts: index + 1 });
  }
  assert.equal(pruneTopicOwners(state, 2), 2);
  assert.equal(Object.keys(state.topicOwners.oc_1).length, 2);
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_0' }), null, 'oldest was evicted');
  assert.equal(lookupTopicOwner(state, { chatId: 'oc_1', rootId: 'om_3' }).sessionId, 'session-a');
});
