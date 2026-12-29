/**
 * The in-process session seam.
 *
 * Every conversational path hangs off the methods this file dispatches. The mapping
 * was read from the host bundle (`@deepseek-ai/dsh-api-session-controller` registers
 * `sessionController` with `namespace: 'session'`), not guessed.
 *
 * Two signature differences from the wire protocol are absorbed here:
 *
 *  - `workspace/create` is served by `workspaceController.create({path})` and answers
 *    `{workspace: {workspaceId, ...}, created}` — read from `workspaceView()`. The lower
 *    `workspaceRegistry.create(path)` takes the path positionally; calling it with the
 *    request object threw 'The "path" argument must be of type string', which is why a
 *    v1 migration once imported 0 of 91 bindings.
 *  - `session/follow` is an async generator, not a stream with `close()`. It is wrapped
 *    so `close()` aborts the host-side subscription instead of leaking it.
 *
 * The service lookup happens on EVERY call: on some boots the host registers these
 * services after plugin activation, and an eager lookup at `apply` time would leave the
 * whole session path broken for that entire boot (observed live).
 */

/** Unwrap the legacy single-key `{request}` envelope. */
function unwrap(params) {
  if (params === null || typeof params !== 'object') return params ?? {};
  const keys = Object.keys(params);
  if (keys.length === 1 && keys[0] === 'request' && params.request !== null && typeof params.request === 'object') {
    return params.request;
  }
  return params;
}

const WORKSPACE_ADAPTERS = {
  async create(service, request, context) {
    const path = typeof request?.path === 'string' ? request.path : '';
    if (path === '') throw new Error('dsh: workspace/create needs a path');
    // The controller takes `{path}` and answers `{workspace, created}`; the registry takes
    // the path positionally and answers an entity. Prefer the controller, but do not
    // assume it is present: calling the registry with an object is exactly what once
    // made a v1 migration import 0 of 91 bindings.
    const controller = context?.controller;
    const writer = controller !== null && controller !== undefined && typeof controller.create === 'function'
      ? controller
      : context?.registry;
    if (writer === null || writer === undefined || typeof writer.create !== 'function') {
      throw new Error('dsh: no workspace service can create a workspace');
    }
    const positional = writer !== controller;
    const result = positional ? await writer.create(path) : await writer.create({ path });
    const workspaceId = result?.workspaceId
      ?? result?.workspace?.workspaceId
      ?? result?.workspace?.id
      ?? result?.id
      ?? '';
    if (typeof workspaceId !== 'string' || workspaceId === '') {
      throw new Error('dsh: workspace/create returned no workspace id');
    }
    return { workspaceId };
  },

  async list(_service, _request, context) {
    // Not `service.list`: the controller's `list(path, signal)` enumerates a *directory*.
    // The workspace set lives on the registry — the controller itself reads it that way.
    const registry = context?.registry;
    if (registry === undefined || registry === null || typeof registry.list !== 'function') {
      throw new Error('dsh: workspace/list needs the workspaceRegistry service');
    }
    const entities = await registry.list();
    return {
      workspaces: (Array.isArray(entities) ? entities : []).map((entity) => ({
        workspaceId: String(entity?.id ?? entity?.workspaceId ?? ''),
        path: String(entity?.path ?? ''),
        title: String(entity?.title ?? ''),
        sessionIds: Array.isArray(entity?.sessionIds) ? [...entity.sessionIds] : [],
      })),
    };
  },

  /**
   * `workspace/archiveSession` — the native, reversible way to retire a session.
   *
   * The controller takes `{sessionId}` and answers `{archivedSessionIds}`; the registry
   * takes the id positionally. Both refuse a running session with
   * `workspace/session-active`, which the caller turns into 「先 /cancel」.
   */
  async archiveSession(_service, request, context) {
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : '';
    if (sessionId === '') throw new Error('dsh: workspace/archiveSession needs a sessionId');
    const stopActivity = request?.stopActivity === true;
    const controller = context?.controller;
    if (controller !== null && controller !== undefined && typeof controller.archiveSession === 'function') {
      const result = await controller.archiveSession({ sessionId, ...(stopActivity ? { stopActivity: true } : {}) });
      return { archivedSessionIds: Array.isArray(result?.archivedSessionIds) ? result.archivedSessionIds : [] };
    }
    const registry = context?.registry;
    if (registry === null || registry === undefined || typeof registry.archiveSession !== 'function') {
      throw new Error('dsh: no workspace service can archive a session');
    }
    await registry.archiveSession(sessionId, stopActivity ? { stopActivity: true } : {});
    return { archivedSessionIds: [] };
  },
};

/**
 * Wrap an async generator in the stream shape the adapter consumes.
 * @param {(signal: AbortSignal) => AsyncGenerator<any>} make
 */
export function wrapFollowStream(make) {
  const controller = new AbortController();
  let created = null;
  const generator = () => {
    if (created === null) created = make(controller.signal);
    return created;
  };
  return {
    close() {
      try { controller.abort(); } catch { /* already aborted */ }
    },
    [Symbol.asyncIterator]() {
      const iterator = generator();
      return {
        next(value) { return iterator.next(value); },
        async return(value) {
          try { controller.abort(); } catch { /* already aborted */ }
          if (typeof iterator.return === 'function') {
            try { return await iterator.return(value); } catch { return { done: true, value: undefined }; }
          }
          return { done: true, value: undefined };
        },
      };
    },
  };
}

/**
 * Resolve the session seam for this host.
 *
 * The service lookup happens on EVERY call, deliberately: on some boots the host
 * registers `sessionController` and friends AFTER plugin activation, and an eager
 * lookup at `apply` time left the whole session path broken for that entire boot
 * (observed live). Resolving lazily means the seam starts working the moment the host
 * finishes its own startup.
 *
 * @param {{ctx?: object, logger?: object, trace?: (phase: string, fields?: object) => void}} options
 */
export function resolveSessionSeam({ ctx, logger, trace } = {}) {
  const mark = typeof trace === 'function' ? trace : () => {};
  const log = logger ?? { info() {}, warn() {}, error() {} };
  if (ctx === undefined || ctx === null || typeof ctx.get !== 'function') {
    return {
      rpc: async (method) => { throw new Error('dsh: ctx.get unavailable for ' + method); },
      kind: 'missing',
      detail: { reason: 'ctx.get is not a function' },
    };
  }

  const services = () => {
    const controller = ctx.get('sessionController') ?? null;
    const workspaceController = ctx.get('workspaceController') ?? null;
    const workspaceService = workspaceController ?? ctx.get('workspaceRegistry') ?? null;
    const modelController = ctx.get('modelController') ?? null;
    return {
      controller,
      workspaceService,
      workspaceController,
      workspaceRegistry: ctx.get('workspaceRegistry') ?? null,
      modelController,
      // The undocumented sessionRpc function is the last-resort fallback, used only
      // while the controller is absent — its calling convention was never documented,
      // and relying on it is what made this plugin inert the first time.
      legacyFallback: controller === null && typeof ctx.get('sessionRpc') === 'function'
        ? ctx.get('sessionRpc')
        : null,
    };
  };
  const initial = services();
  const kind = initial.controller !== null
    ? 'session-controller'
    : initial.legacyFallback !== null ? 'host-rpc' : 'missing';
  mark('session-seam-initial', { kind });

  const rpc = async (method, params, signal) => {
    mark('rpc-call', { method: String(method) });
    const name = String(method);
    const slash = name.indexOf('/');
    if (slash <= 0) throw new Error('dsh: malformed method "' + name + '"');
    const namespace = name.slice(0, slash);
    const operation = name.slice(slash + 1);
    // The controller's RPC methods receive the HTTP call's cancellation signal and
    // some of them require one: `prompt(request, signal)` starts with
    // `signal.throwIfAborted()`. An in-process caller has no HTTP request, so a
    // missing caller signal must not become `undefined` here (that was the
    // `reading 'throwIfAborted'` failure on every Feishu prompt). Give each unary
    // call its own live signal instead; explicit caller cancellation still wins.
    const activeSignal = signal ?? new AbortController().signal;

    // Re-resolve on every call - services can appear after activation.
    const current = services();
    // Each namespace belongs to the service that actually owns it in the running
    // host. In particular, the model catalogue is NOT a sessionController method
    // (`session/modelCatalog` does not exist on DSH 0.3.0-rc.5); the same model
    // list the desktop model picker shows comes from `modelController.catalog()`.
    const service = namespace === 'session' ? current.controller
      : namespace === 'workspace' ? current.workspaceService
        : namespace === 'model' ? current.modelController
          : null;
    if (service === null) {
      // While the controller is absent, the undocumented rpc is better than nothing;
      // whichever path answers, the caller surfaces errors either way.
      if (namespace === 'session' && current.legacyFallback !== null) {
        mark('rpc-fallback', { method: name });
        return await current.legacyFallback(method, params, activeSignal);
      }
      throw new Error('dsh: host has no ' + namespace + '/* service yet (' + name + '). It appears once the host finishes starting up; retry shortly.');
    }
    const request = unwrap(params);

    // The adapters come FIRST. `workspace/list` is not a method on the controller at
    // all — the controller's own `list(path, signal)` is a *directory* listing, and the
    // workspace set comes from `ctx.workspaceRegistry.list()` (the controller uses
    // exactly that call itself). Checking `service[operation]` first therefore rejected
    // `workspace/list` with 「no list on the workspace service」 and `/bind` could never
    // show its numbered picker — the one thing a chat needs to bind without typing an
    // absolute path.
    const adapter = namespace === 'workspace' ? WORKSPACE_ADAPTERS[operation] : undefined;
    if (typeof adapter === 'function') {
      mark('workspace-call', { operation, pathType: typeof request?.path });
      return await adapter(service, request, {
        registry: current.workspaceRegistry,
        controller: current.workspaceController,
      });
    }

    const fn = service[operation];
    if (typeof fn !== 'function') {
      throw new Error('dsh: host does not provide ' + name + ' (no ' + operation + ' on the ' + namespace + ' service)');
    }

    if (operation === 'follow') {
      return wrapFollowStream((controllerSignal) => fn.call(service, request, controllerSignal));
    }

    try {
      return await fn.call(service, request, activeSignal);
    } catch (error) {
      log.warn?.('cc-connect: ' + name + ' failed: ' + (error?.message ?? error));
      throw error;
    }
  };

  return { rpc, kind, detail: { workspaceService: initial.workspaceService !== null } };
}
