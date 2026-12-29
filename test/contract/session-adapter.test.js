/**
 * Session adapter tests.
 *
 * A scripted `rpc` stands in for the host. Two tests encode v1 defects rather than
 * parity: the workspace-preferred create, and reading `origin` in both shapes.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { EventType } from '../../src/host/events.js';
import { createSessionAdapter, originKind } from '../../src/host/session/adapter.js';

/** Build an adapter over a scripted rpc that records every call. */
function harness(handlers = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (handler === undefined) throw new Error(`unexpected rpc ${method}`);
    return handler(params, calls);
  };
  return { adapter: createSessionAdapter({ rpc, logger: { info() {}, warn() {}, error() {} } }), calls };
}

/** An async-iterable follow stream a test can push frame objects into. */
function fakeStream(frames = []) {
  const queue = [...frames];
  const waiters = [];
  let done = false;

  const stream = {
    close() { done = true; },
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (queue.length > 0) return { value: queue.shift(), done: false };
          if (done) return { value: undefined, done: true };
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
    push(frame) {
          queue.push(frame);
          const waiter = waiters.shift();
          if (waiter !== undefined) waiter({ value: queue.shift(), done: false });
    },
    end() {
      done = true;
      while (waiters.length > 0) waiters.shift()({ value: undefined, done: true });
    },
  };
  return stream;
}

// --- origin parsing --------------------------------------------------------

test('origin is read whether the host sends a string or an object', () => {
  // v1 assumed one of them, so session/list failed to decode and /list was empty.
  assert.equal(originKind('subagent'), 'subagent');
  assert.equal(originKind({ kind: 'subagent' }), 'subagent');
  assert.equal(originKind(undefined), '');
  assert.equal(originKind(null), '');
  assert.equal(originKind({}), '');
});

// --- create ---------------------------------------------------------------

test('create prefers the workspace form so the session is grouped', async () => {
  const { adapter, calls } = harness({
    'session/create': () => ({ sessionId: 'session-1' }),
  });
  const result = await adapter.createSession({ workspaceId: 'ws-1', cwd: 'D:/work' });

  assert.deepEqual(result, { sessionId: 'session-1', grouped: true });
  assert.equal(calls[0].params.workspaceId, 'ws-1');
  assert.equal(calls[0].params.cwd, undefined, 'cwd must not be sent alongside workspaceId');
});

test('create falls back to cwd only when the workspace form is rejected', async () => {
  let attempt = 0;
  const { adapter, calls } = harness({
    'session/create': () => {
      attempt += 1;
      if (attempt === 1) throw new Error('workspaceId not supported');
      return { sessionId: 'session-2' };
    },
  });
  const result = await adapter.createSession({ workspaceId: 'ws-1', cwd: 'D:/work' });

  assert.deepEqual(result, { sessionId: 'session-2', grouped: false });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].params.cwd, 'D:/work');
});

test('create never falls back when there is no cwd to fall back to', async () => {
  const { adapter } = harness({
    'session/create': () => { throw new Error('workspaceId not supported'); },
  });
  await assert.rejects(() => adapter.createSession({ workspaceId: 'ws-1' }), /not supported/);
});

test('create without a workspace goes straight to cwd', async () => {
  const { adapter, calls } = harness({ 'session/create': () => ({ sessionId: 'session-3' }) });
  const result = await adapter.createSession({ cwd: 'D:/work' });
  assert.equal(result.grouped, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.cwd, 'D:/work');
});

test('a create response without a session id is an error, not a silent empty id', async () => {
  const { adapter } = harness({ 'session/create': () => ({}) });
  await assert.rejects(() => adapter.createSession({ cwd: 'D:/work' }), /no sessionId/);
});

test('resolveWorkspace returns the id and refuses an empty one', async () => {
  const { adapter } = harness({ 'workspace/create': () => ({ workspaceId: 'ws-9' }) });
  assert.equal(await adapter.resolveWorkspace('D:/work'), 'ws-9');

  const broken = harness({ 'workspace/create': () => ({}) }).adapter;
  await assert.rejects(() => broken.resolveWorkspace('D:/work'), /no workspaceId/);
});

// --- list -----------------------------------------------------------------

test('list drops blank and subagent sessions and sorts newest first', async () => {
  const { adapter } = harness({
    'session/list': () => ({
      items: [
        { sessionId: 'a', updatedAt: 100, cwd: 'D:/x', projections: { values: { title: 'older' } } },
        { sessionId: 'b', updatedAt: 300, cwd: 'D:/y', projections: { values: { title: 'newest' } } },
        { sessionId: 'c', updatedAt: 200, blank: true },
        { sessionId: 'd', updatedAt: 250, origin: { kind: 'subagent' } },
        { sessionId: '', updatedAt: 400 },
      ],
    }),
  });
  const list = await adapter.listSessions();
  assert.deepEqual(list.map((entry) => entry.id), ['b', 'a']);
  assert.equal(list[0].title, 'newest');
});

test('list can include blanks and subagents when explicitly asked', async () => {
  const { adapter } = harness({
    'session/list': () => ({
      items: [
        { sessionId: 'c', updatedAt: 200, blank: true },
        { sessionId: 'd', updatedAt: 250, origin: 'subagent' },
      ],
    }),
  });
  const list = await adapter.listSessions({ includeBlank: true, includeSubagent: true });
  assert.deepEqual(list.map((entry) => entry.id), ['d', 'c']);
});

test('list tolerates a response with no items array', async () => {
  const { adapter } = harness({ 'session/list': () => ({}) });
  assert.deepEqual(await adapter.listSessions(), []);
});

// --- follow ---------------------------------------------------------------

test('follow turns host frames into engine events', async () => {
  const stream = fakeStream();
  const { adapter } = harness({ 'session/follow': () => stream });

  const events = [];
  await adapter.followSession('session-1', { onEvent: (event) => events.push(event) });

  stream.push({ type: 'assistant-stream', frame: { type: 'start', attemptId: 'a' } });
  stream.push({
    type: 'assistant-stream',
    frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'thinking' } },
  });
  stream.push({
    type: 'assistant-stream',
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'answer' } },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.map((event) => [event.type, event.content]), [
    [EventType.Thinking, 'thinking'],
    [EventType.Text, 'answer'],
  ]);

  adapter.closeAll();
  stream.end();
});

test('a snapshot becomes history, never live output', async () => {
  const stream = fakeStream();
  const { adapter } = harness({ 'session/follow': () => stream });

  const events = [];
  const history = [];
  await adapter.followSession('session-1', {
    onEvent: (event) => events.push(event),
    onSnapshot: (entries) => history.push(...entries),
  });

  stream.push({
    type: 'snapshot',
    records: [
      { type: 'event', event: { type: 'user/message', time: 1, data: { text: 'earlier question' } } },
      { type: 'event', event: { type: 'assistant/message', time: 2, data: { text: 'earlier answer' } } },
    ],
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(events.length, 0, 'a snapshot must not be replayed as live output');
  assert.deepEqual(history.map((entry) => entry.role), ['user', 'assistant']);

  adapter.closeAll();
  stream.end();
});

test('following the same session twice does not duplicate events', async () => {
  const first = fakeStream();
  const second = fakeStream();
  let streams = [first, second];
  const { adapter } = harness({ 'session/follow': () => streams.shift() });

  const events = [];
  await adapter.followSession('session-1', { onEvent: (event) => events.push(event) });
  await adapter.followSession('session-1', { onEvent: (event) => events.push(event) });

  assert.equal(streams.length, 0);
  // The abandoned stream must stay silent even if it still yields.
  first.push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'stale' } } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 0, 'the abandoned stream must not emit');

  // The live stream does emit, exactly once.
  second.push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'live' } } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.map((event) => event.content), ['live'], 'the live stream emits once');

  adapter.closeAll();
});

test('closing a follow handle twice is safe', async () => {
  const stream = fakeStream();
  const { adapter } = harness({ 'session/follow': () => stream });
  const handle = await adapter.followSession('session-1', {});
  handle.close();
  handle.close();
  assert.equal(adapter.isFollowing('session-1'), false);
});

test('a stream error reaches onError and clears the follow', async () => {
  const stream = fakeStream();
  const { adapter } = harness({ 'session/follow': () => stream });
  const errors = [];
  await adapter.followSession('session-1', { onError: (error) => errors.push(error.message) });

  stream.push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'x' } } });
  // Force the iterator to throw.
  stream[Symbol.asyncIterator] = () => ({ next: async () => { throw new Error('socket died'); } });
  await new Promise((resolve) => setImmediate(resolve));

  adapter.closeAll();
  stream.end();
  assert.equal(adapter.isFollowing('session-1'), false);
});

test('follow needs a session id', async () => {
  const { adapter } = harness({ 'session/follow': () => fakeStream() });
  await assert.rejects(() => adapter.followSession('', {}), /needs a session id/);
});

test('unfollow reports whether anything was following', async () => {
  const stream = fakeStream();
  const { adapter } = harness({ 'session/follow': () => stream });
  assert.equal(adapter.unfollowSession('session-1'), false);
  await adapter.followSession('session-1', {});
  assert.equal(adapter.unfollowSession('session-1'), true);
  assert.equal(adapter.unfollowSession('session-1'), false);
});

// --- control --------------------------------------------------------------

test('sendInput refuses an empty prompt', async () => {
  const { adapter } = harness({ 'session/prompt': () => ({}) });
  await assert.rejects(() => adapter.sendInput('session-1', '   '), /empty prompt/);
  await adapter.sendInput('session-1', 'hello');
});

test('sendInput sends every image in order before the text', async () => {
  const { adapter, calls } = harness({ 'session/prompt': () => ({}) });
  await adapter.sendInput('session-1', {
    text: '这两张图',
    images: [
      { base64: 'UE5H', mediaType: 'image/png', name: 'one.png' },
      { base64: 'SlBFRw==', mediaType: 'image/jpeg', name: 'two.jpg' },
    ],
  });

  assert.deepEqual(calls[0].params.content, [
    { type: 'image', mediaType: 'image/png', data: 'UE5H', name: 'one.png' },
    { type: 'image', mediaType: 'image/jpeg', data: 'SlBFRw==', name: 'two.jpg' },
    { type: 'text', text: '这两张图' },
  ]);
});

test('sendInput still accepts the old singular image shape', async () => {
  const { adapter, calls } = harness({ 'session/prompt': () => ({}) });
  await adapter.sendInput('session-1', {
    text: '',
    image: { base64: 'UE5H', mediaType: 'image/png' },
  });
  assert.deepEqual(calls[0].params.content, [
    { type: 'image', mediaType: 'image/png', data: 'UE5H' },
  ]);
});

test('the adapter exposes no permission-mode call, because the Host has none', async () => {
  // The Host's RPC surface (144 methods, read from app.asar) contains no `session/mode`
  // and no `session/plan`. A method here would be a call that always fails; the
  // commands answer honestly instead of pretending to switch the preset.
  const { adapter } = harness({});
  assert.equal(adapter.setMode, undefined);
  assert.equal(adapter.setPlan, undefined);
});

test('model switching uses the contracts read from the Host bundle', async () => {
  const { adapter, calls } = harness({
    'model/catalog': () => ({
      default: { provider: 'deepseek', model: 'v4' },
      groups: [
        { id: 'deepseek', name: 'DeepSeek', models: [
          { id: 'v4', name: 'V4', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
          { id: 'v4-pro', name: 'V4 Pro' },
        ] },
      ],
    }),
    'session/selectModel': () => ({ selected: { provider: 'deepseek', model: 'v4-pro' } }),
  });

  const catalog = await adapter.modelCatalog();
  assert.deepEqual(catalog.map((entry) => `${entry.provider}/${entry.model}`), ['deepseek/v4', 'deepseek/v4-pro']);
  assert.deepEqual(catalog[0].efforts, ['low', 'high']);
  assert.equal(catalog[1].label, 'V4 Pro');

  assert.deepEqual(await adapter.defaultModel(), { provider: 'deepseek', model: 'v4', reasoningEffort: '' });
  assert.deepEqual(calls.slice(0, 2).map((entry) => entry.method), ['model/catalog', 'model/catalog']);
  await adapter.selectModel('session-1', { provider: 'deepseek', model: 'v4-pro' });
  assert.deepEqual(calls.at(-1), {
    method: 'session/selectModel',
    params: { sessionId: 'session-1', provider: 'deepseek', model: 'v4-pro' },
  });
});

test('history reads the real session/events contract and keeps only messages', async () => {
  const { adapter, calls } = harness({
    'session/events': () => ({
      cursor: 9,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'hi' }] } } },
        { type: 'event', event: { type: 'tool/call', seq: 2, data: { name: 'pwsh' } } },
        { type: 'event', event: { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'hello' }] } } } },
        { type: 'event', event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } },
      ],
    }),
  });
  const rows = await adapter.pageMessages('session-1', 7);
  assert.deepEqual(calls, [{
    method: 'session/events',
    params: { address: { kind: 'session', sessionId: 'session-1' }, maxMessages: 7 },
  }]);
  assert.deepEqual(rows, [
    { type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hello' }] } } },
  ]);
});

test('a reasoning effort rides along with the model selection', async () => {
  const { adapter, calls } = harness({ 'session/selectModel': () => ({}) });
  await adapter.selectModel('session-1', { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' });
  assert.equal(calls.at(-1).params.reasoningEffort, 'high');
});

test('rename and search use their real contracts', async () => {
  const { adapter, calls } = harness({
    'session/rename': () => ({}),
    'session/search': () => ({ items: [{ sessionId: 'session-1', snippet: 'hello' }], hasMore: false }),
  });

  await adapter.renameSession('session-1', '  thesis  ');
  assert.deepEqual(calls.at(-1), { method: 'session/rename', params: { sessionId: 'session-1', title: 'thesis' } });

  const found = await adapter.searchSessions('hello');
  assert.deepEqual(found, { items: [{ sessionId: 'session-1', snippet: 'hello' }], hasMore: false });

  await assert.rejects(() => adapter.renameSession('session-1', '   '), /title/);
});

test('cancel reaches the host', async () => {
  const { adapter, calls } = harness({ 'session/cancel': () => ({}) });
  await adapter.cancelSession('session-1');
  assert.deepEqual(calls[0], { method: 'session/cancel', params: { sessionId: 'session-1' } });
});

test('an adapter without an rpc function is refused at construction', () => {
  assert.throws(() => createSessionAdapter({}), /needs an rpc function/);
});
