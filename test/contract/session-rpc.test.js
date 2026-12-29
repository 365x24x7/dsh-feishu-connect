/**
 * The in-process session seam.
 *
 * The plugin's whole conversational path hangs off this file, and the first version of
 * it talked to a gateway client the host never gives a plugin (`ctx.get('sessionRpc')`).
 * These tests pin the mapping that replaced it, service by service, including the two
 * signature differences that fail *silently* in the UI when they are wrong:
 *
 *  - `workspace/create` is served by `workspaceController.create({path})` and returns
 *    `{workspace: {id}}`; calling the lower `workspaceRegistry.create` with the request
 *    object threw `The "path" argument must be of type string` and made a v1 migration
 *    import 0 of 91 bindings while still answering 200.
 *  - `session/follow` is an async generator, not a stream with `close()`.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { resolveSessionSeam, wrapFollowStream } from '../../src/host/session/rpc.js';
import { createSessionAdapter } from '../../src/host/session/adapter.js';

function fakeController(overrides = {}) {
  const calls = [];
  const controller = {
    calls,
    async create(params) { calls.push({ method: 'create', params }); return { sessionId: 'session-1' }; },
    async prompt(params) { calls.push({ method: 'prompt', params }); return { accepted: true }; },
    async cancel(params) { calls.push({ method: 'cancel', params }); return {}; },
    async list() { calls.push({ method: 'list' }); return { items: [] }; },
    async selectModel(params) { calls.push({ method: 'selectModel', params }); return {}; },
    async *follow(request, signal) {
      calls.push({ method: 'follow', request, signal: signal !== undefined });
      yield { type: 'snapshot', records: [] };
      yield { type: 'event', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } };
    },
    ...overrides,
  };
  return controller;
}

function fakeWorkspaceController() {
  const calls = [];
  return {
    calls,
    async create(request) {
      calls.push(request);
      return { workspace: { id: 'ws-1', path: request.path }, created: true };
    },
  };
}

function fakeCtx(services) {
  return {
    get(name) {
      return services[name];
    },
  };
}

test('session methods map onto the sessionController service', async () => {
  const controller = fakeController();
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller }) });
  assert.equal(seam.kind, 'session-controller');

  assert.deepEqual(await seam.rpc('session/create', { cwd: 'D:/work' }), { sessionId: 'session-1' });
  assert.deepEqual(await seam.rpc('session/prompt', { sessionId: 's', content: [{ type: 'text', text: 'hi' }] }), { accepted: true });
  await seam.rpc('session/cancel', { sessionId: 's' });
  assert.deepEqual(controller.calls.map((call) => call.method), ['create', 'prompt', 'cancel']);
});

test('the model catalogue comes from modelController, not sessionController', async () => {
  const controller = fakeController();
  const catalogCalls = [];
  const modelController = {
    async catalog() {
      catalogCalls.push(arguments.length);
      return { default: { provider: 'deepseek', model: 'v4' }, groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'v4', name: 'V4' }] }] };
    },
  };
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller, modelController }) });
  const adapter = createSessionAdapter({ rpc: seam.rpc });
  const catalog = await adapter.modelCatalog();
  assert.deepEqual(catalog, [{ provider: 'deepseek', model: 'v4', label: 'V4', efforts: [] }]);
  assert.deepEqual(await adapter.defaultModel(), { provider: 'deepseek', model: 'v4', reasoningEffort: '' });
  assert.equal(catalogCalls.length, 2);
  assert.equal(controller.calls.some((call) => call.method === 'modelCatalog'), false, 'no shrinking sessionController is called');
});

test('history calls sessionController.events with a live signal and its page request', async () => {
  let seen;
  const controller = fakeController({
    async events(request, signal) {
      seen = { request, signal };
      return { cursor: 3, hasMore: false, records: [] };
    },
  });
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller }) });
  const adapter = createSessionAdapter({ rpc: seam.rpc });
  await adapter.pageMessages('session-1', 4);
  assert.deepEqual(seen.request, {
    address: { kind: 'session', sessionId: 'session-1' }, maxMessages: 4,
  });
  assert.ok(seen.signal instanceof AbortSignal, 'the controller receives a real signal');
  assert.equal(seen.signal.aborted, false);
});

test('an omitted caller signal becomes a live AbortSignal for required-signal methods', async () => {
  // The installed DSH controller's prompt starts with signal.throwIfAborted(). Forwarding
  // `undefined` produced "Cannot read properties of undefined (reading 'throwIfAborted')"
  // for every message the plugin tried to deliver.
  let seen;
  const controller = fakeController({
    async prompt(params, signal) {
      seen = signal;
      signal.throwIfAborted();
      return { accepted: true };
    },
  });
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller }) });
  const adapter = createSessionAdapter({ rpc: seam.rpc });
  const result = await adapter.sendInput('session-1', 'hello from Feishu');
  assert.deepEqual(result, undefined);
  assert.ok(seen instanceof AbortSignal, 'the controller received a real signal');
  assert.equal(seen.aborted, false, 'and it is live unless the caller cancelled');
});

test('an explicit aborted caller signal is still honoured', async () => {
  const controller = fakeController({
    async prompt(_params, signal) {
      signal.throwIfAborted();
      return { accepted: true };
    },
  });
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller }) });
  const aborter = new AbortController();
  aborter.abort(new Error('caller cancelled'));
  await assert.rejects(
    () => seam.rpc('session/prompt', { sessionId: 's', content: [] }, aborter.signal),
    /caller cancelled/,
  );
});

test('the legacy {request} envelope is unwrapped', async () => {
  const controller = fakeController();
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller }) });
  await seam.rpc('session/create', { request: { workspaceId: 'ws-1' } });
  assert.deepEqual(controller.calls[0].params, { workspaceId: 'ws-1' });
});

test('workspace/create goes to workspaceController with a path and yields a workspace id', async () => {
  // The exact failure the migration hit: `workspaceRegistry` is the wrong service.
  const workspace = fakeWorkspaceController();
  const registry = { calls: [], async create() { throw new Error('the registry must not be used'); } };
  const seam = resolveSessionSeam({
    ctx: fakeCtx({ sessionController: fakeController(), workspaceController: workspace, workspaceRegistry: registry }),
  });

  const result = await seam.rpc('workspace/create', { path: 'D:\\work\\cc-work' });
  assert.deepEqual(result, { workspaceId: 'ws-1' });
  assert.deepEqual(workspace.calls, [{ path: 'D:\\work\\cc-work' }]);
});

test('a workspace controller that returns a bare id still works', async () => {
  const seam = resolveSessionSeam({
    ctx: fakeCtx({
      sessionController: fakeController(),
      workspaceController: { async create() { return { workspaceId: 'ws-2' }; } },
    }),
  });
  assert.deepEqual(await seam.rpc('workspace/create', { path: 'D:/x' }), { workspaceId: 'ws-2' });
});

test('the real controller shape {workspace: {workspaceId}} is understood', async () => {
  // read from workspaceView() in the host bundle: the id lives one level down.
  const seam = resolveSessionSeam({
    ctx: fakeCtx({
      sessionController: fakeController(),
      workspaceController: { async create() { return { workspace: { workspaceId: 'ws-3', path: 'D:/x' }, created: true }; } },
    }),
  });
  assert.deepEqual(await seam.rpc('workspace/create', { path: 'D:/x' }), { workspaceId: 'ws-3' });
});
test('a workspace create without an id is an error, not an empty string', async () => {
  const seam = resolveSessionSeam({
    ctx: fakeCtx({
      sessionController: fakeController(),
      workspaceController: { async create() { return { workspace: {} }; } },
    }),
  });
  await assert.rejects(() => seam.rpc('workspace/create', { path: 'D:/x' }), /no workspace id/);
});

test('workspace/list works even though the controller has no list method', async () => {
  // The live defect: the seam checked `service.list` first. The host's
  // `workspaceController` is the remote-client fence — it exposes create/delete/follow/
  // rename/pin but NO `list` — so `/bind` answered
  // 「读取工作区失败：dsh: host does not provide workspace/list (no list on the workspace service)」
  // and a chat could never see the numbered picker. The workspace set comes from
  // `workspaceRegistry.list()`, which is what the controller itself calls.
  const workspace = {
    async create() { return { workspace: { id: 'ws-x' }, created: true }; },
  };
  const registry = {
    async list() {
      return [
        { id: 'ws-1', path: 'D:/work/cc-work', title: 'cc-work', sessionIds: ['s1'] },
        { workspaceId: 'ws-2', path: 'D:/work/writing' },
      ];
    },
  };
  const seam = resolveSessionSeam({
    ctx: fakeCtx({ sessionController: fakeController(), workspaceController: workspace, workspaceRegistry: registry }),
  });

  const result = await seam.rpc('workspace/list', {});
  assert.deepEqual(result.workspaces.map((entry) => entry.path), ['D:/work/cc-work', 'D:/work/writing']);
  assert.equal(result.workspaces[0].workspaceId, 'ws-1', 'the registry entity id is normalised');
  assert.equal(result.workspaces[1].workspaceId, 'ws-2', 'and so is workspaceId');
  assert.deepEqual(result.workspaces[0].sessionIds, ['s1']);
});

test('workspace/list never falls into the controller\'s directory listing', async () => {
  // `workspaceController.list(path, signal)` enumerates a *directory*. Treating it as
  // the workspace set would show the user a list of files, so this pins the routing even
  // if a future controller gains the method.
  const directoryList = [];
  const workspace = {
    async list(path) { directoryList.push(path); return { items: ['README.md'] }; },
  };
  const registry = { async list() { return [{ id: 'ws-1', path: 'D:/work/cc-work' }]; } };
  const seam = resolveSessionSeam({
    ctx: fakeCtx({ sessionController: fakeController(), workspaceController: workspace, workspaceRegistry: registry }),
  });

  const result = await seam.rpc('workspace/list', {});
  assert.deepEqual(result.workspaces.map((entry) => entry.path), ['D:/work/cc-work']);
  assert.deepEqual(directoryList, [], 'the directory listing is never called');
});

test('workspace/list without a registry says which service is missing', async () => {
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: fakeController(), workspaceController: { async create() {} } }) });
  await assert.rejects(() => seam.rpc('workspace/list', {}), /workspaceRegistry/);
});

test('follow returns an iterable that also has close()', async () => {
  const controller = fakeController();
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller }) });
  const stream = await seam.rpc('session/follow', {
    request: { address: { kind: 'session', sessionId: 's' }, assistantStream: true },
  });

  assert.equal(typeof stream.close, 'function');
  const seen = [];
  for await (const frame of stream) seen.push(frame.type);
  assert.deepEqual(seen, ['snapshot', 'event']);
  // The wire envelope was unwrapped before reaching the host.
  assert.equal(controller.calls[0].request.address.sessionId, 's');
});

test('close() aborts the follow so the host stops producing', async () => {
  let aborted = false;
  const controller = fakeController({
    async *follow(request, signal) {
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      yield { type: 'snapshot', records: [] };
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield { type: 'event', event: { type: 'turn/end', data: {} } };
    },
  });
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: controller }) });
  const stream = await seam.rpc('session/follow', { request: { address: { kind: 'session', sessionId: 's' } } });
  const iterator = stream[Symbol.asyncIterator]();
  await iterator.next();
  stream.close();
  assert.equal(aborted, true);
  // A closed stream still terminates rather than hanging the consumer.
  const end = await iterator.return();
  assert.equal(end.done, true);
});

test('wrapFollowStream is lazy and idempotent on close', async () => {
  let created = 0;
  const stream = wrapFollowStream(function* make() { created += 1; });
  assert.equal(created, 0, 'the generator is not started until iterated');
  stream.close();
  stream.close();
  assert.equal(created, 0);
});

test('a host without sessionController reports missing, and the seam stays lazy', async () => {
  // Services can appear after activation: the rpc is handed out regardless, and starts
  // working the moment the host registers the service.
  const seam = resolveSessionSeam({ ctx: fakeCtx({}) });
  assert.equal(seam.kind, 'missing');
  await assert.rejects(() => seam.rpc('session/create', {}), /host has no session/);
});

test('once the service appears, the same rpc starts working', async () => {
  // The 17:44 boot registered the services after apply; an eager lookup would have
  // left the session path broken for the whole boot. `kind` is only the advisory
  // snapshot taken at resolve time — the per-call lookup is what matters.
  let controller = null;
  const ctx = { get: (name) => (name === 'sessionController' ? controller : undefined) };
  const seam = resolveSessionSeam({ ctx });
  assert.equal(seam.kind, 'missing');

  controller = fakeController();
  assert.deepEqual(await seam.rpc('session/create', {}), { sessionId: 'session-1' });
});

test('the verified controller wins over an undocumented sessionRpc', async () => {
  // Both can be present. The controller's signatures were read from the host bundle;
  // the function has no documented convention, and preferring it is how the plugin
  // went inert before.
  const hostRpc = async () => ({ via: 'host' });
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionRpc: hostRpc, sessionController: fakeController() }) });
  assert.equal(seam.kind, 'session-controller');
  assert.deepEqual(await seam.rpc('session/create', {}), { sessionId: 'session-1' });
});

test('sessionRpc is the fallback when the controller is absent at call time', async () => {
  const hostRpc = async () => ({ via: 'host' });
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionRpc: hostRpc }) });
  assert.equal(seam.kind, 'host-rpc');
  assert.deepEqual(await seam.rpc('session/create', {}), { via: 'host' });
});

test('an unknown namespace or method names itself in the error', async () => {
  const seam = resolveSessionSeam({ ctx: fakeCtx({ sessionController: fakeController() }) });
  await assert.rejects(() => seam.rpc('nope/thing', {}), /nope\/\*/);
  await assert.rejects(() => seam.rpc('session/teleport', {}), /session\/teleport/);
  await assert.rejects(() => seam.rpc('badmethod', {}), /malformed/);
});

test('a controller failure is rethrown rather than swallowed', async () => {
  const seam = resolveSessionSeam({
    ctx: fakeCtx({ sessionController: fakeController({ async prompt() { throw new Error('host said no'); } }) }),
  });
  await assert.rejects(() => seam.rpc('session/prompt', { sessionId: 's', content: [] }), /host said no/);
});
