/**
 * DSH exposes scheduled tasks through `ctx.schedule`, not through invented
 * `/schedule_create` / `/schedule_list` slash commands. These tests pin the typed
 * bridge the Feishu `/remind` and `/reminders` commands use.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { createHostBridge } from '../../src/host/index.js';

function harness(schedule) {
  return createHostBridge({ get: (name) => (name === 'schedule' ? schedule : undefined) });
}

test('createReminder builds the real ScheduleCreateRequest and targets the current session', async () => {
  const calls = [];
  const schedule = {
    async create(request, actorSessionId) {
      calls.push({ request, actorSessionId });
      return { id: 'sched-1', scheduledAt: '2026-12-29T15:00:00.000Z', status: 'active' };
    },
  };
  const bridge = harness(schedule);
  const result = await bridge.createReminder('session-1', { afterSeconds: 600, task: '喝水' });

  assert.deepEqual(result, { ok: true, id: 'sched-1', scheduledAt: '2026-12-29T15:00:00.000Z' });
  assert.deepEqual(calls, [{
    actorSessionId: 'session-1',
    request: {
      title: '提醒：喝水',
      prompt: '提醒我：喝水',
      timing: { kind: 'after', after_seconds: 600 },
      target: { kind: 'session', sessionId: 'session-1' },
    },
  }]);
});

test('listReminders returns only tasks involving this session, without activating another one', async () => {
  const schedule = {
    async catalog() {
      return [
        { id: 'mine', target: { kind: 'session', sessionId: 'session-1' }, involvedSessionIds: ['session-1'] },
        { id: 'involved', target: { kind: 'new' }, involvedSessionIds: ['session-1'] },
        { id: 'other', target: { kind: 'session', sessionId: 'session-2' }, involvedSessionIds: ['session-2'] },
      ];
    },
  };
  const result = await harness(schedule).listReminders('session-1');
  assert.equal(result.ok, true);
  assert.deepEqual(result.items.map((item) => item.id), ['mine', 'involved']);
});

test('missing or failing schedule service is reported, never reported as an empty success', async () => {
  assert.equal((await harness(undefined).listReminders('s')).ok, false);
  assert.equal((await harness(undefined).createReminder('s', { afterSeconds: 1, task: 'x' })).ok, false);
  const failing = {
    async catalog() { throw new Error('schedule storage unavailable'); },
    async create() { throw new Error('invalid_rule'); },
  };
  const listed = await harness(failing).listReminders('s');
  assert.equal(listed.ok, false);
  assert.match(listed.error, /schedule storage unavailable/);
  const created = await harness(failing).createReminder('s', { afterSeconds: 1, task: 'x' });
  assert.equal(created.ok, false);
  assert.match(created.error, /invalid_rule/);
});
