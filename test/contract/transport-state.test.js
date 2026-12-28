/**
 * Transport state machine tests.
 *
 * Everything here is deterministic: no socket, no network. The behaviours pinned
 * are the ones where a mistake is user-visible (duplicate turns, lost messages,
 * reconnect storms) rather than merely inelegant.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createDeduplicator } from '../../src/host/feishu/dedup.js';
import {
  createBackoff,
  createConnectionState,
  createSendQueue,
} from '../../src/host/feishu/connection.js';

// --- deduplication ---------------------------------------------------------

test('a redelivered event id is refused inside the window', () => {
  let now = 1_000;
  const dedup = createDeduplicator({ now: () => now });

  assert.equal(dedup.accept('om_1'), true, 'first sighting must pass');
  assert.equal(dedup.accept('om_1'), false, 'redelivery must be refused');
  assert.equal(dedup.isDuplicate('om_1'), true);

  now += 4 * 60 * 1000;
  assert.equal(dedup.accept('om_1'), false, 'still inside the 5 minute window');

  now += 2 * 60 * 1000;
  assert.equal(dedup.accept('om_1'), true, 'outside the window it is a new event again');
});

test('the dedup cache is bounded and prefers recent ids', () => {
  let now = 1_000;
  const dedup = createDeduplicator({ maxEntries: 3, now: () => now });
  for (const id of ['a', 'b', 'c', 'd']) {
    now += 1;
    dedup.accept(id);
  }
  assert.equal(dedup.size, 3, 'cache must not exceed maxEntries');
  assert.equal(dedup.isDuplicate('a'), false, 'oldest entry was evicted');
  assert.equal(dedup.isDuplicate('d'), true, 'newest entry survives');
});

test('an id-less event is never treated as a duplicate', () => {
  const dedup = createDeduplicator();
  assert.equal(dedup.accept(''), false, 'empty id cannot be remembered');
  assert.equal(dedup.isDuplicate(''), false, 'empty id is never a duplicate');
  assert.equal(dedup.size, 0);
});

// --- backoff ---------------------------------------------------------------

test('backoff doubles and clamps at the maximum', () => {
  const backoff = createBackoff({ baseMs: 1_000, maxMs: 8_000, jitter: false });
  assert.equal(backoff.next(), 1_000);
  assert.equal(backoff.next(), 2_000);
  assert.equal(backoff.next(), 4_000);
  assert.equal(backoff.next(), 8_000);
  assert.equal(backoff.next(), 8_000, 'must clamp, not overflow');
});

test('backoff stays inside the jittered band and resets', () => {
  const backoff = createBackoff({ baseMs: 1_000, maxMs: 8_000, random: () => 0.5 });
  // Full jitter in [value/2, value].
  assert.equal(backoff.next(), 750);   // 1000/2 + 0.5*500
  assert.equal(backoff.next(), 1_500); // 2000/2 + 0.5*1000
  backoff.reset();
  assert.equal(backoff.attempt, 0);
  assert.equal(backoff.next(), 750, 'reset must restart from the base delay');
});

// --- send queue ------------------------------------------------------------

test('messages queued while offline are drained in order', () => {
  const queue = createSendQueue();
  queue.push({ id: 1 });
  queue.push({ id: 2 });
  assert.equal(queue.length, 2);
  assert.deepEqual(queue.drain().map((m) => m.id), [1, 2]);
  assert.equal(queue.length, 0, 'drain empties the queue');
  assert.equal(queue.dropped, 0, 'nothing was dropped');
});

test('the send queue is bounded and evicts the oldest', () => {
  const queue = createSendQueue({ limit: 3 });
  for (const id of [1, 2, 3, 4]) queue.push({ id });
  assert.equal(queue.length, 3);
  assert.equal(queue.dropped, 1);
  assert.deepEqual(queue.drain().map((m) => m.id), [2, 3, 4], 'oldest evicted, newest kept');
});

test('push reports eviction to the caller', () => {
  const queue = createSendQueue({ limit: 1 });
  assert.equal(queue.push({ id: 1 }), true, 'first push fits');
  assert.equal(queue.push({ id: 2 }), false, 'second push evicted the first');
});

// --- connection state ------------------------------------------------------

test('connection state reports one truth for the status endpoint', () => {
  const state = createConnectionState();
  assert.equal(state.state, 'disconnected');
  assert.equal(state.connected, false);

  state.markConnecting();
  assert.equal(state.state, 'connecting');
  assert.equal(state.connected, false);

  state.markConnected();
  assert.equal(state.connected, true);
  assert.ok(state.connectedAt > 0);

  state.markReconnecting(new Error('socket closed'));
  assert.equal(state.state, 'reconnecting');
  assert.equal(state.connected, false);
  assert.equal(state.lastError, 'socket closed');

  state.markConnected();
  assert.equal(state.lastError, null, 'a successful reconnect clears the error');

  state.markDisconnected();
  assert.equal(state.connectedAt, null);
});

test('in-flight dedup joins a redelivery and releases the id after a retryable failure', async () => {
  const dedup = createDeduplicator({ now: () => 1000 });
  let release;
  const first = dedup.start('om_retry', () => new Promise((resolve) => { release = resolve; }));
  assert.equal(first.state, 'new');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof release, 'function');
  // A concurrent redelivery must share the work, not start a second turn.
  const second = dedup.start('om_retry', () => { throw new Error('must not run twice'); });
  assert.equal(second.state, 'inflight');
  assert.equal(second.promise, first.promise);
  assert.equal(dedup.pending, 1);

  dedup.release('om_retry');
  release({ ok: false });
  await first.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(dedup.isDuplicate('om_retry'), false, 'a failed attempt stays retryable');

  const retry = dedup.start('om_retry', async () => ({ ok: true }));
  assert.equal(retry.state, 'new');
  await retry.promise;
  dedup.commit('om_retry');
  assert.equal(dedup.isDuplicate('om_retry'), true);
  assert.equal(dedup.start('om_retry', () => { throw new Error('must not run'); }).state, 'done', 'accepted messages are never run twice');
});
