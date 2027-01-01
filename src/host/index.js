/**
 * cc-connect v2 — host entry point.
 *
 * A DSH plugin. There is no external executable, no daemon, no scheduled
 * task and no discovery file: everything here runs inside the DSH host process and is
 * torn down with the plugin.
 *
 * The host owns three things: the settings API the page talks to, the Feishu long
 * connection, and the runtime that connects the two to DSH sessions.
 */

import { homedir } from 'node:os';
import { createDeduplicator } from './feishu/dedup.js';
import { createLongConnection } from './feishu/ws.js';
import { createRestClient } from './feishu/rest.js';
import { createInteractionManager } from './interaction/manager.js';
import { createInteractionBridge } from './interaction/bridge.js';
import { createGroupRouter } from './interaction/group-router.js';
import { toastFor } from './interaction/toast.js';
import { createOnboarding, validateCredentials } from './feishu/registration.js';
import { createProgressCard } from './progress/card.js';
import { createQuietHours, createHolidayClient } from './quiet/hours.js';
import { createRoutingStore } from './routing/store.js';
import { persistRouting } from './routing/persist.js';
import { createStateStore } from './storage/state.js';
import { createSessionAdapter } from './session/adapter.js';
import { resolveSessionSeam } from './session/rpc.js';
import { createSelfTest, createTempGroupRegistry } from './self-test/probe.js';
import { createTitleResolver } from './session/titles.js';
import { effectiveDisplay } from './display-mode.js';
import { probeClientHalf } from './diagnostics/client-probe.js';
import { detectV1Conflict } from './diagnostics/v1-conflict.js';
import { createRuntime as createOrchestrator } from './runtime.js';
import {
  applyUpdate,
  loadConfig,
  publicConfig,
  resolveConfigPath,
  saveConfig,
} from './config.js';
import {
  cleanUpLegacy,
  readLegacyBindings,
  readLegacyConfig,
  stripLegacyPluginBlocks,
} from './migrate.js';
import { trace } from './trace.js';

/**
 * Seconds to milliseconds, with `0` (and anything unusable) meaning "no deadline".
 * v1 spelled the same setting `wait_seconds`, where 0 was the unlimited default.
 */
function secondsToMs(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.round(seconds * 1000);
}

// Module-scope trace. If this line never reaches
// ~/.cc-connect-v2/last-activation.log, the Loader never evaluated the module — so the
// problem is composition, not anything below. That distinction is worth one file write
// because a plugin that fails silently has no other way to say so.
  trace('module-evaluated', { version: '1.0.1', pid: typeof process !== 'undefined' ? process.pid : undefined });

export const name = '@cc-connect/dsh-feishu';
// reload-marker v2: bumping this line forces the host to re-evaluate the whole module graph.

/**
 * Services this plugin needs before it can activate.
 *
 * Only services that provably exist in the host are listed. An `inject` naming a
 * service the host never provides makes the whole plugin silently inert — that is
 * exactly how the v1 settings plugin shipped a route that answered 404 while every
 * file-level assertion passed.
 */
export const inject = ['webServer'];

/** Route prefix owned by this plugin. Nothing else in the host may claim it. */
const ROUTE = '/cc-connect-api';

  const VERSION = '1.0.1';

/**
 * Build the plugin state. Exported so tests exercise the real routes with plain
 * stubs instead of a live host.
 *
 * @param {object} [options]
 * @param {object} [options.logger]
 * @param {Function} [options.fetchImpl] injected for tests
 * @param {Function} [options.WebSocketImpl] injected for tests
 * @param {object} [options.rpc] DSH session RPC, injected by the host binding
 * @param {object} [options.env] environment override for tests
 * @param {string} [options.home] home override for tests
 */
export function createRuntime(options = {}) {
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const env = options.env ?? process.env;
  /**
   * The plugin context, when the host passed one.
   *
   * `start()` needs it to subscribe to the host's global `session/event` stream (desktop
   * completion notices). It used to reference `ctx` — a name that only exists inside
   * `apply()` — so every activation logged 「desktop-session-watch registered=false error=ctx
   * is not defined」 and no desktop turn was ever announced.
   */
  const pluginCtx = options.ctx ?? null;
  /**
   * Diagnostics sink for the pieces built here. Defaults to the profile trace; tests
   * inject one so 「did the subscription register」 is assertable without reading a file.
   */
  const traceHost = typeof options.trace === 'function' ? options.trace : trace;

  const loaded = loadConfig({ home: options.home, environment: env });
  let config = loaded.ok ? loaded.config : null;
  const configErrors = loaded.ok ? [] : loaded.errors;

  // --- persisted runtime state --------------------------------------------
  //
  // Bindings, desktop-session suppression, the workspace→group cache and per-session
  // topic roots all have to survive a restart; they live in `state.json`, never in
  // `config.json` (whose merge drops keys it does not know). Before this existed the
  // routing store was built empty on every boot and `snapshot()` was never called, so
  // every restart silently forgot every `/bind`.
  const stateStore = createStateStore({
    home: options.home,
    environment: env,
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
  });
  if (stateStore.load.ok === false) logger.warn?.(`cc-connect: ${stateStore.load.error}`);
  if (stateStore.sweptAtStart > 0) logger.info?.(`cc-connect: swept ${stateStore.sweptAtStart} expired state entries`);

  // Persist after every mutating call, so "the binding survived the restart" is a
  // property of the store as used rather than of each call site remembering to flush.
  const routing = persistRouting(createRoutingStore({ state: stateStore.state.routing }), stateStore);

  const interactions = createInteractionManager({
    timeoutMs: config?.behaviour?.waitSeconds > 0 ? config.behaviour.waitSeconds * 1000 : undefined,
  });
  const holidayClient = createHolidayClient({ fetchImpl: options.fetchImpl });
  const quiet = createQuietHours({
    config: toQuietConfig(config),
    classifyDay: (date) => holidayClient.classify(date),
    onInvalidWindow: (entry) => logger.warn?.(`cc-connect: invalid quiet window ${entry.window}`),
  });

  let longConnection = null;
  let rest = null;
  let sessions = null;
  /** Session id → title, with the projection as the source of truth. */
  let titles = null;
  let orchestrator = null;
  /** The live Feishu answer channel; null until a connection exists. */
  let activeBridge = null;
  /** Workspace → group → topic resolution (v1 `group_qa`); per connection. */
  let groupRouter = null;
  /** Unsubscriber for the global `session/event` watch (desktop completion notices). */
  let desktopWatchDispose = null;
  /** Which session seam this host offers, for the status page. */
  let sessionSeam = 'unknown';
  /** Cached self-test instance; group probes keep their progress inside it. */
  let selfTestInstance = null;
  /** The REST client that instance was built for; a reconnect invalidates it. */
  let selfTestFor = null;
  /**
   * The host-service bridge (`/mode`, `/plan`), published by `apply()` after the
   * context exists. Nullable: test runtimes and pre-`apply` calls see `null`, and
   * every consumer must answer the honest 「宿主没有…服务」 instead of throwing.
   */
  let hostBridge = null;
  /** Whether a Feishu card callback has arrived since this connection started. */
  let cardCallbackSeen = null;

  // Temporary groups created by the setup probe. The registry outlives a restart on
  // purpose: a crash between 「建群」 and 「解散」 would otherwise leave a group the bot
  // owns and the user cannot delete.
  const tempGroups = createTempGroupRegistry({
    directory: resolveConfigPath({ home: options.home, environment: env }).directory,
    now: options.now,
  });

  const progressDisplay = effectiveDisplay(config?.display ?? {});
  const progress = createProgressCard({
    display: {
      thinkingMessages: progressDisplay.thinking,
      toolMessages: progressDisplay.tools,
      mergeText: progressDisplay.updates,
    },
    limits: {
      thinkingMaxLen: config?.display?.thinkingMaxLen,
      toolMaxLen: config?.display?.toolMaxLen,
    },
  });

  // QR onboarding is created eagerly: it needs no credentials and is the first thing
  // the page offers, so a missing instance would mean "no way to start" on a fresh
  // install — exactly the dead end the manual-entry form used to be.
  const onboarding = createOnboarding({
    fetchImpl: options.fetchImpl,
    now: options.now,
    renderQr: options.renderQr,
    timeoutSeconds: config?.behaviour?.onboardingTimeoutSeconds,
  });

  /** Start (or restart) the connection and the runtime from the current config. */
  async function start() {
    if (config === null || config.feishu.appId === '' || config.feishu.appSecret === '') {
      return { started: false, reason: 'not-configured' };
    }
    await stop();
    // The card-callback self-check is per connection: a fresh connection has seen no
    // click yet (`false`), while `null` means 「no connection has ever reported」.
    cardCallbackSeen = false;

    longConnection = createLongConnection({
      appId: config.feishu.appId,
      appSecret: config.feishu.appSecret,
      domain: config.feishu.region === 'lark' ? undefined : undefined,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
      logger,
      // Every inbound frame, decoded or not. Without this a socket that reports
      // 「connected」 but never decodes anything (Blob frames, an unsubscribed event,
      // a rejected auth) produces an empty chat and an empty log.
      // (Through the injected sink so a test can observe the dispatch layer — the
      // 2026-11-30 「buttons do nothing」 defect lived exactly here and no test could
      // see it. Defaults to the profile trace, so production is unchanged.)
      onFrame: (info) => traceHost('frame', info),
    });
    rest = createRestClient({
      appId: config.feishu.appId,
      appSecret: config.feishu.appSecret,
      fetchImpl: options.fetchImpl,
      logger,
    });
    sessions = createSessionAdapter({
      rpc: resolveRpc(options.rpc, options.ctx, (kind) => {
        sessionSeam = kind;
        traceHost('session-seam', { kind });
      }),
      logger,
    });
    // Session titles live in a projection, not on the session object; this resolves and
    // caches them (fed by `session/title` events, backed by `session/list`).
    titles = createTitleResolver({ sessions, now: options.now, logger });
    // A workspace row may predate the path column (or have been imported without
    // it). Repair those empty paths from DSH's own registry before any command,
    // approval card or answer footer asks routing.workspaces() for the folder.
    try {
      const knownWorkspaces = await sessions.listWorkspaces();
      for (const workspace of knownWorkspaces) {
        if (typeof workspace?.workspaceId !== 'string' || workspace.workspaceId === '') continue;
        if (typeof workspace.path !== 'string' || workspace.path === '') continue;
        const local = routing.workspaces().find((item) => item.id === workspace.workspaceId);
        if (local !== undefined && local.path === '') {
          routing.registerWorkspace(workspace.workspaceId, workspace.path);
        }
      }
    } catch (error) {
      logger.warn?.(`cc-connect: workspace path sync failed: ${error?.message ?? error}`);
    }

    // v1's `group_qa`: a desktop session's cards go into the group of its workspace,
    // and into a topic of that session's own. Created per connection because it needs
    // the REST client; its caches live in state.json so a restart does not create a
    // second group for the same workspace.
    groupRouter = createGroupRouter({
      rest,
      routing,
      stateStore,
      logger,
      now: options.now,
      // `takeoverDesktopTopic` is v1's name for this feature; `groupQa` is the new
      // switch. Either being off turns it off, so an old config can disable it.
      enabled: () => config.behaviour.groupQa !== false && config.behaviour.takeoverDesktopTopic !== false,
      createGroup: () => config.behaviour.groupCreate !== false,
      ownerOpenId: () => String(config.feishu.ownerOpenId ?? ''),
      lookupWorkspace: async (sessionId) => {
        // Our own store first (cheap); then the host, which is the only place that knows
        // where a desktop-created session lives.
        const local = routing.workspaceOfSession(sessionId);
        if (local !== null && typeof local.path === 'string' && local.path !== '') return local;
        try {
          const list = await sessions.listWorkspaces();
          const match = list.find((entry) => entry.sessionIds.includes(sessionId));
          // A local row with no path (sessions registered through a path-less route)
          // would otherwise name the group 「DSH 会话」; the host knows the folder.
          if (match !== undefined) return { id: match.workspaceId, path: match.path };
        } catch (error) {
          logger.warn?.(`cc-connect: workspace lookup failed: ${error?.message ?? error}`);
        }
        return local;
      },
    });

    // The bridge answers the host's approval and question waterfalls through
    // Feishu. It is created per connection because it needs the REST client; the
    // seam listeners themselves live on the plugin context and delegate here.
    activeBridge = createInteractionBridge({
      rest,
      routing,
      interactions,
      groupRouter,
      stateStore,
      logger,
      now: options.now,
      // The host's session object carries no title (it is a projection), so the bridge asks
      // for it instead of printing the session id.
      sessionTitle: (sessionId) => titles.get(sessionId),
      // A question/approval is about to be appended below the progress card. Freeze
      // that card first; the runtime puts a fresh one at the tail once the agent resumes.
      beforeCardPost: async (sessionId, kind) => {
        if (orchestrator !== null && typeof orchestrator.noteInteractionPosting === 'function') {
          await orchestrator.noteInteractionPosting(sessionId, kind);
        }
      },
      // A session can own an older topic as well as the one a top-level message just
      // opened. An interaction belongs to the topic of the turn that raised it.
      activeDelivery: (sessionId) => (
        orchestrator !== null && typeof orchestrator.deliveryForActiveTurn === 'function'
          ? orchestrator.deliveryForActiveTurn(sessionId)
          : null
      ),
      // 静默时段内不把审批/提问卡推进群里（v1 的 desktop_bridge 就是这么做的）。
      quiet,
      // `waitSeconds > 0` is v1's 不限时-off switch and overrides both windows.
      questionWaitMs: secondsToMs(config.behaviour.waitSeconds) || secondsToMs(config.behaviour.questionWaitSeconds),
      approvalWaitMs: secondsToMs(config.behaviour.waitSeconds) || secondsToMs(config.behaviour.approvalWaitSeconds),
      remindAfterMs: secondsToMs(config.behaviour.waitReminderSeconds),
      urgent: config.behaviour.urgent === true,
      approvalInFeishu: config.behaviour.approvalInFeishu !== false,
      questionInFeishu: config.behaviour.questionInFeishu !== false,
      fallbackToRecentChat: config.behaviour.bridgeFallbackToRecentChat !== false,
      // Show the session's current permission preset in the approval/plan card note
      // (「当前档位：…」). Best effort: missing host services return '' without delaying the card.
      currentPreset: async (sessionId) => {
        const bridge = createHostBridge(options.ctx ?? null);
        const current = await bridge.permissionCurrent(sessionId);
        return current?.ok === true ? String(current.preset ?? '') : '';
      },
      // Gear buttons (允许·工作区内修改 / 完全权限) switch the session preset through
      // the host's permissionPresets service — the same write path the desktop
      // /permission command takes. Best effort: a refusal is logged and the request is
      // still allowed once.
      setPreset: async (sessionId, preset) => {
        const bridge = createHostBridge(options.ctx ?? null);
        const applied = await bridge.permissionSet(sessionId, preset);
        // The service table may be absent (an older/composition-varied host); the host's
        // own `/permission` command reaches the same setters, so try it before giving up.
        if (applied?.ok === false && /permissionPresets 服务/.test(String(applied.error ?? ''))) {
          const viaCommand = await bridge.runCommand(sessionId, `/permission ${preset}`);
          if (viaCommand.ok === true) {
            return { ok: true, preset, note: 'via /permission command' };
          }
          return { ok: false, error: `${applied.error}（/permission 回退也失败：${viaCommand.error}）` };
        }
        return applied;
      },
      // Close the desktop's forwarded copy of a request this bridge answered
      // (2026-12-01): the gateway only cancels that delivery for REMOTE answers.
      closeRemote: (request, outcome) => {
        const closer = createRemoteEventCloser(options.ctx ?? null);
        return closer.settle(request, outcome);
      },
      // Gear outcomes belong in the trace: the host logger is invisible to the
      // settings page, and 「档位没切」 was unanswerable without it.
      trace: traceHost,
      // In-app urgent target (v1 escalated every waiting card).
      storedOwner: () => config?.feishu?.ownerOpenId ?? '',
    });
    orchestrator = createOrchestrator({
      rest,
      sessions,
      routing,
      quiet,
      interactions,
      progress,
      bridge: activeBridge,
      // The orchestrator reads the persisted 「回桌面·本会话」 list, and the group router
      // is needed by /unbind to forget the workspace's cached group.
      stateStore,
      groupRouter,
      // Desktop notices show the session title, never the raw id.
      sessionTitle: (sessionId) => titles.get(sessionId),
      // /quiet switches the display mode at runtime, exactly like v1's cmdQuiet.
      setDisplay: (display) => progress.setDisplay(display),
      // `/name` re-reads the title to prove the rename landed; the cache must not answer that.
      forgetSessionTitle: (sessionId) => titles.forget(sessionId),
      dedup: createDeduplicator(),
      logger,
      notifyOnComplete: config.behaviour.notifyOnComplete === true,
      // The behavioural switches are handed over whole: the orchestrator reads each
      // one at a specific point, and a key that reaches nobody is the defect this
      // project already shipped once.
      behaviour: config.behaviour,
      display: config.display,
      feishu: { allowFrom: config.feishu.allowFrom, ownerOpenId: config.feishu.ownerOpenId },
      // Desktop-session notices are only observable through the activation trace; the
      // host logger's output is not reachable from the settings page.
      trace: traceHost,
      // `/mode` / `/plan` / `/allow` reach the host's own services (permission presets,
      // commands) through this bridge. Read through the indirection: `apply()` publishes
      // it after the context exists, and an unset bridge means the feature answers
      // honestly instead of crashing.
      host: () => hostBridge,
      // The card-callback self-check (v1 installer's 「缺回调=卡片按钮无响应」 row):
      // null = the connection never carried a card frame, false = none seen yet,
      // true = at least one arrived.
      cardCallbackSeen: () => cardCallbackSeen,
      // Warn in `/status` when a v1 Go daemon is still running on the same Feishu app.
      v1Conflict: () => detectV1Conflict({
        appId: config?.feishu?.appId ?? '',
        home: options.home,
        now: options.now,
      }),
      // `/allow me` writes the allow-list; it needs the same persist-and-restart path
      // the settings page uses.
      updateAllowFrom: async (allowFrom) => {
        const saved = await this.updateConfig({ feishu: { allowFrom } });
        return saved.config?.feishu?.allowFrom ?? allowFrom;
      },
    });

    /**
     * One card click, wherever the platform put it.
     *
     * Feishu delivers `card.action.trigger` as an ordinary **event** frame
     * (`type=event`, `header.event_type='card.action.trigger'`) — that is what the
     * 2026-11-30 trace shows for all five clicks at 00:26. Only `im.message.receive_v1`
     * was dispatched from the event handler and the separate `'card'` emitter never
     * fired, so every click was traced and dropped: 「点击按钮没有任何交互产生」.
     * Both transports now land here, and the outcome is traced per click.
     */
    const dispatchCardAction = (payload, via) => {
      if (cardCallbackSeen === false || cardCallbackSeen === null) {
        cardCallbackSeen = true;
        traceHost('card-callback', { ok: true, via, messageId: payload?.context?.open_message_id ?? payload?.open_message_id ?? '' });
      }
      // The promise is RETURNED, not dropped: `ws.js` awaits it (bounded) and puts the
      // toast into the ACK frame, which is what folds the click bubble in the client
      // (v1's `CardActionTriggerResponse`). The trace still records every outcome.
      return Promise.resolve(orchestrator.handleCardAction(payload)).then((result) => {
        traceHost('card-action', {
          via,
          handled: result?.handled === true,
          kind: result?.kind ?? 'unknown',
          ...(result?.reason === undefined ? {} : { reason: String(result.reason) }),
          ...(result?.preset === undefined ? {} : { preset: String(result.preset) }),
          ...(result?.gear === undefined ? {} : { gearOk: result.gear?.ok === true }),
        });
        return { ...result, toast: toastFor(result) };
      }).catch((error) => {
        traceHost('card-action-failed', { via, error: error?.message ?? error });
        return { handled: false, toast: { type: 'error', content: `❌ 处理失败：${String(error?.message ?? error).slice(0, 120)}` } };
      });
    };

    longConnection.on('event', (event) => {
      const type = event?.payload?.header?.event_type ?? event?.payload?.event?.type ?? '';
      // Every event is recorded, including the ones we do not act on: "no reaction"
      // and "the event never arrived" look identical in a chat window.
      traceHost('event', {
        type: type || '(none)',
        schema: event?.payload?.schema ?? '',
        hasEvent: event?.payload?.event !== undefined,
      });
      if (type === 'im.message.receive_v1') {
        // Return the promise: ws.js acknowledges only after the prompt was accepted
        // (or definitively consumed), and returns a retryable status on a transient
        // failure so Feishu redelivers instead of the message vanishing.
        return orchestrator.handleInbound(event.payload).then((result) => {
          // `error` travels with the record: a 00:27 「处理失败」 was traced only as
          // `kind=error`, and the chat-side text was the sole copy of the reason.
          traceHost('inbound', {
            kind: result?.kind ?? result?.reason ?? 'unknown',
            handled: result?.handled === true,
            ...(typeof result?.route === 'string' ? { route: result.route } : {}),
            ...(typeof result?.sessionId === 'string' && result.sessionId !== '' ? { sessionId: result.sessionId } : {}),
            ...(typeof result?.threadId === 'string' && result.threadId !== '' ? { threadId: result.threadId } : {}),
            ...(typeof result?.rootId === 'string' && result.rootId !== '' ? { rootId: result.rootId } : {}),
            ...(result?.error === undefined ? {} : { error: String(result.error).slice(0, 200) }),
          });
          return result;
        }).catch((error) => {
          traceHost('inbound-failed', { error: error?.message ?? error });
          throw error;
        });
      }
      // A button click. Matched by prefix: the platform may qualify the type
      // (`card.action.trigger`), and nothing else on this channel is a card action.
      // The promise is RETURNED so the transport can put the toast into this frame's
      // ACK — that is what folds the click bubble in the client (v1's
      // `CardActionTriggerResponse`); dropping it left the bubble open.
      if (type.startsWith('card.action.')) {
        return dispatchCardAction(event.payload, 'event');
      }
    });
    longConnection.on('card', (event) => {
      dispatchCardAction(event.payload, 'card');
    });
    // The orchestrator reads `cardCallbackSeen` through its injected closure for the
    // `/status` self-check line (v1's 「缺回调=卡片按钮无响应」 checklist row). It is
    // the outer variable — a local `let` here used to shadow it, so `/status` said
    // 「未知」 forever even after clicks arrived.

    // Turns the user starts in the DSH window are invisible to the orchestrator: it
    // only knows the sessions it created from a chat message. The host publishes every
    // session event globally, so this is where a desktop turn's completion becomes a
    // Feishu notice (v1 did it through the desktop bridge).
    //
    // The disposer is kept because `start()` runs again whenever the config changes;
    // without it every save would add another identical listener.
    //
    // `{ global: true }` is how the host's own services subscribe to this event
    // (`dsh-api-session-controller` does exactly that), because the emitter is another
    // context. It is tried first and the plain form is the fallback: a cordis version
    // that rejects the option must not silently cost us every desktop notice, and the
    // trace records which form actually took.
    const watch = (session, event) => {
      // A rename arrives here first: remembering it means the very next card already shows
      // the new title, without waiting for a session/list round trip.
      const watchedId = String(session?.id ?? session?.sessionId ?? '');
      const renamed = titles?.fromEvent(event) ?? '';
      if (renamed !== '') titles.remember(watchedId, renamed);
      void orchestrator?.handleExternalSessionEvent(session, event).catch((error) => {
        traceHost('external-session-failed', { error: error?.message ?? error });
      });
    };
    let watchMode = '';
    if (pluginCtx === null || typeof pluginCtx.on !== 'function') {
      // The exact failure the first live build shipped (`ctx is not defined`): the
      // feature simply never ran. Say it in the trace instead of throwing, because a
      // missing notice must not take the connection down with it.
      traceHost('desktop-session-watch', { registered: false, error: 'the host passed no plugin context' });
    } else {
      try {
        const dispose = pluginCtx.on('session/event', watch, { global: true });
        if (typeof dispose === 'function') desktopWatchDispose = dispose;
        watchMode = 'global';
      } catch (error) {
        traceHost('desktop-session-watch-global-failed', { error: error?.message ?? error });
        try {
          const dispose = pluginCtx.on('session/event', watch);
          if (typeof dispose === 'function') desktopWatchDispose = dispose;
          watchMode = 'plain';
        } catch (inner) {
          traceHost('desktop-session-watch', { registered: false, error: inner?.message ?? inner });
        }
      }
      if (watchMode !== '') traceHost('desktop-session-watch', { registered: true, mode: watchMode });
    }

    await longConnection.start();
    return { started: true };
  }

  /** Stop everything the plugin started. Safe to call repeatedly. */
  async function stop() {
    // Persist synchronously first: a restart right after a `/bind` must not lose it, and
    // the debounce timer dies with the process.
    try { stateStore.flush(); } catch { /* a failed flush must not block shutdown */ }
    if (desktopWatchDispose !== null) {
      try { desktopWatchDispose(); } catch { /* the context is gone with the reload */ }
      desktopWatchDispose = null;
    }
    await activeBridge?.clear();
    activeBridge = null;
    groupRouter = null;
    await orchestrator?.shutdown();
    orchestrator = null;
    try { longConnection?.stop(); } catch { /* already down */ }
    longConnection = null;
    rest = null;
    sessions = null;
  }

  return {
    /** The live answer channel, or null before a connection exists. */
    bridge() {
      return activeBridge;
    },

    /**
     * The host-service bridge (`/mode`, `/plan`), set from `apply()` once the context
     * exists and cleared on teardown. Test runtimes simply never set it, and every
     * command answers 「宿主没有…服务」 — the honest failure for a headless runtime.
     */
    setHostBridge(bridge) {
      hostBridge = bridge;
    },

    /** Snapshot for the status route. Contains no secret and no endpoint URL. */
    status() {
      const connection = longConnection?.state;
      // Re-probe the session seam lazily: at `start()` time the host may not have
      // activated `sessionController` yet, leaving `sessionSeam` stuck at `'missing'`
      // even after the service came online.
      let liveSeam = sessionSeam;
      if (options.ctx !== undefined && options.ctx !== null && liveSeam === 'missing') {
        try {
          const probed = resolveSessionSeam({ ctx: options.ctx });
          if (probed?.kind && probed.kind !== 'missing') {
            sessionSeam = probed.kind;
            liveSeam = probed.kind;
          }
        } catch { /* keep the last recorded seam */ }
      }
      return {
        name,
        version: VERSION,
        configured: config !== null && config.feishu.appId !== '' && config.feishu.appSecret !== '',
        connected: connection?.connected === true,
        connectionState: connection?.state ?? 'disconnected',
        lastError: connection?.lastError ?? null,
        // Without this the page cannot tell "no message arrived" from "the session
        // seam is missing" — the failure that made v2 look completely dead.
        sessionSeam: liveSeam,
        cardCallbacks: cardCallbackSeen,
        // Live turn cards and recent outbound failures: enough to tell a queued
        // prompt from a dead follow stream or an answer Feishu refused.
        runtime: orchestrator?.diagnostics?.() ?? null,
        v1Conflict: detectV1Conflict({
          appId: config?.feishu?.appId ?? '',
          home: options.home,
          now: options.now,
        }),
        configErrors,
        quietHours: quiet.config(),
      };
    },

    /** The browser-safe configuration view. */
    config() {
      return config === null ? null : publicConfig(config);
    },

    /**
     * Apply a settings patch: validate, persist, restart the connection.
     * @param {object} patch
     */
    async updateConfig(patch) {
      const next = applyUpdate(config ?? {}, patch);
      const saved = saveConfig(next, { home: options.home, environment: env });
      config = { ...saved };
      delete config.paths;
      progress.display = {
        ...progress.display,
        thinking: config.display.thinkingMessages,
        tools: config.display.toolMessages,
        updates: config.display.mergeText,
        thinkingMaxLen: config.display.thinkingMaxLen,
        toolMaxLen: config.display.toolMaxLen,
      };
      quiet.update(toQuietConfig(config));
      const restarted = await start();
      return { ok: true, started: restarted.started, config: publicConfig(config) };
    },

    /** Verify the stored credentials against the Feishu API. */
    async verify() {
      if (config === null || config.feishu.appSecret === '') return { ok: false, error: '尚未填写 App ID / Secret' };
      const client = createRestClient({
        appId: config.feishu.appId,
        appSecret: config.feishu.appSecret,
        fetchImpl: options.fetchImpl,
        logger,
      });
      try {
        await client.verifyCredentials();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) };
      }
    },

    // --- QR onboarding ----------------------------------------------------

    /**
     * Start a scan-to-create flow and return the code to draw.
     *
     * This is the primary way to connect, matching v1: no developer console, no
     * copying secrets by hand.
     */
    async beginOnboarding(request = {}) {
      return onboarding.begin({ platform: request.platform === 'lark' ? 'lark' : 'feishu' });
    },

    /**
     * Poll one onboarding session. On success the credentials are persisted and the
     * connection is started, so the page's next status read shows 「已连接」.
     */
    async pollOnboarding(sessionId) {
      const result = await onboarding.poll(sessionId);
      if (result.status !== 'done') return result;

      const { appId, appSecret, platform } = result.credentials;
      const check = await validateCredentials({
        appId,
        appSecret,
        domain: platform === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
        fetchImpl: options.fetchImpl,
      });
      if (check.ok === false) {
        // The code was scanned but the issued credential does not work: say so rather
        // than saving something that will fail on the first message.
        return { status: 'error', error: `扫码成功但凭证校验失败：${check.error}` };
      }

      const saved = await this.updateConfig({
        feishu: {
          appId,
          appSecret,
          region: platform === 'lark' ? 'lark' : 'feishu',
          // Remember who scanned: the self-test's default recipient.
          ownerOpenId: result.credentials.ownerOpenId ?? '',
        },
      });
      return { ...result, configured: true, connected: saved.started === true };
    },

    /** Abandon an onboarding session. */
    cancelOnboarding(sessionId) {
      return onboarding.cancel(sessionId);
    },

    // --- setup self-test --------------------------------------------------
    //
    // v1's installer ended with two probes the settings page never had: does a message
    // arrive, and does the bot answer inside a group. Both need live API calls, so they
    // live here rather than in pure client code.

    /** A live probe needs credentials; say so instead of throwing on a null client. */
    selfTest() {
      if (rest === null) return { ok: false, error: '尚未连接飞书，先扫码或填写应用凭证。' };
      // One instance per connection: a group probe keeps its progress in the instance,
      // so a fresh object per request would lose the run the page is polling.
      if (selfTestInstance !== null && selfTestFor === rest) return selfTestInstance;
      const instance = createSelfTest({
        rest,
        registry: tempGroups,
        now: options.now,
        // The probe resolves WHO from the stored owner or the inbound ring — it never
        // picks a group: the test message belongs in the direct chat (v1 did the same).
        storedOwner: () => config?.feishu?.ownerOpenId ?? '',
        learnOwner: (openId) => {
          if (config === null || typeof openId !== 'string' || openId === '') return;
          if (config.feishu.ownerOpenId === openId) return;
          config.feishu.ownerOpenId = openId;
          try {
            const saved = saveConfig(config, { home: options.home, environment: env });
            config = { ...saved };
            delete config.paths;
          } catch (error) {
            logger.warn?.(`cc-connect: could not persist the learned owner: ${error?.message ?? error}`);
          }
        },
        inboundEvents: () => {
          try {
            return orchestrator?.inboundLog() ?? [];
          } catch {
            return [];
          }
        },
      });
      selfTestInstance = instance;
      selfTestFor = rest;
      return instance;
    },

    /** Send the test message to the user's direct chat and read it back when possible. */
    async probeMessage(request = {}) {
      const probe = this.selfTest();
      if (probe.ok === false) return probe;
      return probe.probeMessage({ openId: String(request.openId ?? '') });
    },

    /**
     * Start the group probe; the page polls `groupRun` for progress.
     * @param {{ownerOpenId?: string, waitSeconds?: number, intervalSeconds?: number}} request
     */
    async startGroupProbe(request = {}) {
      const probe = this.selfTest();
      if (probe.ok === false) return probe;
      return probe.startGroupProbe({
        ownerOpenId: String(request.ownerOpenId ?? config?.feishu?.ownerOpenId ?? ''),
        waitSeconds: request.waitSeconds,
        intervalSeconds: request.intervalSeconds,
      });
    },

    /** Progress of one running group probe. */
    groupRun(runId) {
      const probe = this.selfTest();
      // No connection means no such run either: the route turns this into a 404, which
      // is what the page needs to stop polling.
      if (probe.ok === false) return { found: false, ok: false, error: probe.error };
      return probe.groupRun(String(runId ?? ''));
    },

    /** Ask a group probe to stop. */
    cancelGroupRun(runId) {
      const probe = this.selfTest();
      if (probe.ok === false) return probe;
      return probe.cancelGroupRun(String(runId ?? ''));
    },

    /** What the plugin has actually received, for the diagnostics panel. */
    inboundLog() {
      try {
        return orchestrator?.inboundLog() ?? [];
      } catch {
        return [];
      }
    },

    /** Delete temporary groups a previous run could not remove. */
    async sweepTempGroups() {
      const probe = this.selfTest();
      if (probe.ok === false) return probe;
      return probe.sweep();
    },

    /**
     * What the host actually gives this plugin, and whether the session seam works.
     *
     * The plugin cannot print to a terminal and a broken seam only shows up as a chat
     * message failing later, so this reports the facts in one call: which services
     * exist, which seam won, and a real `workspace/create` round trip on a harmless
     * directory.
     *
     * @param {{path?: string}} [request]
     */
    async diagnose(request = {}) {
      const ctx = options.ctx ?? null;
      const names = ['sessionController', 'workspaceController', 'workspaceRegistry', 'agents',
        'sessions', 'sessionProjections', 'approval', 'userQuestions', 'permissionPresets',
        'commands', 'typertGateway', 'webServer'];
      const services = {};
      for (const name of names) {
        try {
          const value = ctx?.get?.(name);
          services[name] = value === undefined || value === null ? null : typeof value;
        } catch (error) {
          services[name] = `error:${error?.message ?? error}`;
        }
      }
      const report = { seam: sessionSeam, services, workspace: null };
      const target = String(request.path ?? homedir());
      if (sessions !== null) {
        try {
          const workspaceId = await sessions.resolveWorkspace(target);
          report.workspace = { ok: true, path: target, workspaceId };
        } catch (error) {
          report.workspace = { ok: false, path: target, error: String(error?.message ?? error) };
        }
      } else {
        report.workspace = { ok: false, path: target, error: '会话适配器未就绪（尚未连接）' };
      }
      return report;
    },

    /** What v1 left behind, so the page can offer an import. */
    previewMigration() {
      return readLegacyConfig({ home: options.home });
    },

    /** Import the v1 values into v2. Never writes to the v1 files. */
    async importLegacy() {
      const preview = readLegacyConfig({ home: options.home });
      if (preview.found === false || preview.patch === null) {
        return { ok: false, error: '没有找到 v1 配置' };
      }
      const next = applyUpdate(config ?? {}, preview.patch);
      // Persist and connect FIRST: resolving a workspace needs the session adapter, and
      // on a fresh install it does not exist until the credentials from v1 are in place.
      const saved = saveConfig(next, { home: options.home, environment: env });
      config = { ...saved };
      delete config.paths;
      await start();

      // v1 bindings are routing state, not config.
      const bindings = readLegacyBindings({ home: options.home });
      const skipped = [];
      const workspaceIds = new Map();
      for (const entry of bindings.entries) {
        // A made-up `legacy:<path>` id is not a DSH workspace: sessions created under
        // it land outside every group, which is the 未分组 defect all over again. The
        // real id comes from the host, once per directory.
        if (!workspaceIds.has(entry.path)) {
          try {
            const workspaceId = await sessions.resolveWorkspace(entry.path);
            workspaceIds.set(entry.path, workspaceId);
            routing.registerWorkspace(workspaceId, entry.path);
          } catch (error) {
            workspaceIds.set(entry.path, null);
            skipped.push({ key: `${entry.chatId}${entry.topicId === null ? '' : `:topic:${entry.topicId}`}`, path: entry.path, reason: `无法在 DSH 里打开目录：${error?.message ?? error}` });
            continue;
          }
        }
        const workspaceId = workspaceIds.get(entry.path);
        if (workspaceId === null) {
          skipped.push({ key: `${entry.chatId}${entry.topicId === null ? '' : `:topic:${entry.topicId}`}`, path: entry.path, reason: '同一目录已判定不可用' });
          continue;
        }
        routing.bind(entry.chatId, entry.topicId, workspaceId);
      }
      return {
        ok: true,
        warnings: [...preview.warnings, ...bindings.warnings],
        importedBindings: bindings.entries.length - skipped.length,
        workspaces: [...workspaceIds.entries()]
          .filter(([, workspaceId]) => workspaceId !== null)
          .map(([path, workspaceId]) => ({ path, workspaceId })),
        skipped,
      };
    },

    /** Stop the v1 runtime and move its files aside. */
    cleanUpLegacy(actionOptions = {}) {
      return cleanUpLegacy({ home: options.home, ...actionOptions });
    },

    start,
    stop,
    routing,
    interactions,
    quiet,
    orchestrator: () => orchestrator,
  };
}

/**
 * Resolve the DSH session RPC.
 *
 * The host binding is the one part of this plugin that cannot be verified offline:
 * what a DSH host plugin is actually handed for session control is not documented in
 * the asar I could inspect. Rather than throw at activation (which would make the
 * plugin silently disappear with no clue), a missing RPC produces a stub that fails
 * with a message naming the problem. The connection still comes up, `/status` still
 * answers, and the first Feishu message reports the gap in the chat.
 */
function resolveRpc(candidate, ctx, record) {
  if (typeof candidate === 'function') {
    record?.('host-rpc');
    return candidate;
  }
  const seam = resolveSessionSeam({ ctx, trace });
  if (seam.rpc !== null) {
    record?.(seam.kind);
    return seam.rpc;
  }
  record?.('missing');
  return async (method) => {
    throw new Error(
      `DSH 会话服务未接通（${method}）：宿主没有提供 sessionController 服务。`
      + (seam.detail?.reason === undefined ? '' : `（${seam.detail.reason}）`)
      + '请把这条报错反馈给插件作者——这是本插件唯一需要宿主内部接口的地方。',
    );
  };
}

function toQuietConfig(config) {
  if (config === null) return { enabled: false };
  return {
    enabled: config.quietHours.enabled === true,
    weekdayWindows: config.quietHours.weekdayWindows,
    holidayWindows: config.quietHours.holidayWindows,
    urgent: config.quietHours.urgent === true,
  };
}

/**
 * Respond to one request on the plugin route.
 *
 * Write methods require `x-cc-connect-request: 1` and a same-origin `Origin`, the
 * pattern the existing `dshswitch` plugin uses. Without it a web page the user
 * happens to visit could POST credentials into the plugin.
 *
 * @param {object} runtime
 * @param {object} req
 * @param {object} res
 */
export async function handleRequest(runtime, req, res) {
  const send = (status, value) => {
    if (res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(value));
  };

  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = url.pathname.slice(ROUTE.length) || '/';
  const method = (req.method ?? 'GET').toUpperCase();

  if (method !== 'GET') {
    if (req.headers?.['x-cc-connect-request'] !== '1') {
      send(403, { ok: false, error: '缺少 cc-connect 请求头' });
      return;
    }
    const origin = req.headers?.origin;
    if (typeof origin === 'string' && origin !== '') {
      try {
        if (new URL(origin).host !== req.headers.host) {
          send(403, { ok: false, error: '跨站请求被拒绝' });
          return;
        }
      } catch {
        send(403, { ok: false, error: 'origin 不合法' });
        return;
      }
    }
  }

  const readBody = async () => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw.trim() === '') return undefined;
    return JSON.parse(raw);
  };

  try {
    if (pathname === '/status' && method === 'GET') {
      send(200, { ok: true, data: runtime.status() });
      return;
    }
    if (pathname === '/config' && method === 'GET') {
      send(200, { ok: true, data: runtime.config() });
      return;
    }
    if (pathname === '/config' && method === 'PATCH') {
      const patch = await readBody();
      const result = await runtime.updateConfig(patch ?? {});
      send(200, { ok: true, data: result });
      return;
    }
    if (pathname === '/verify' && method === 'POST') {
      const result = await runtime.verify();
      send(result.ok ? 200 : 400, { ok: result.ok, data: result });
      return;
    }
    // --- QR onboarding ---
    if (pathname === '/onboard' && method === 'POST') {
      const body = await readBody();
      const started = await runtime.beginOnboarding(body ?? {});
      send(200, { ok: true, data: started });
      return;
    }
    if (pathname === '/onboard' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      if (sessionId === '') {
        send(400, { ok: false, error: '缺少 sessionId' });
        return;
      }
      const result = await runtime.pollOnboarding(sessionId);
      // 200 for every conversational outcome; the page branches on `status`.
      send(result.status === 'error' ? 400 : 200, { ok: result.status !== 'error', data: result });
      return;
    }
    if (pathname === '/onboard' && method === 'DELETE') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      send(200, { ok: true, data: { cancelled: runtime.cancelOnboarding(sessionId) } });
      return;
    }
    if (pathname === '/migration' && method === 'GET') {
      send(200, { ok: true, data: runtime.previewMigration() });
      return;
    }
    if (pathname === '/migration' && method === 'POST') {
      const result = await runtime.importLegacy();
      send(result.ok ? 200 : 400, { ok: result.ok, data: result });
      return;
    }
    // --- setup self-test ---
    if (pathname === '/self-test/message' && method === 'POST') {
      const body = await readBody();
      const result = await runtime.probeMessage(body ?? {});
      send(200, { ok: result.ok !== false, data: result });
      return;
    }
    if (pathname === '/self-test/group' && method === 'POST') {
      const body = await readBody();
      const result = await runtime.startGroupProbe(body ?? {});
      send(200, { ok: result.ok !== false, data: result });
      return;
    }
    if (pathname === '/self-test/group' && method === 'GET') {
      const runId = url.searchParams.get('runId') ?? '';
      const result = runtime.groupRun(runId);
      // Only "no such run" is a 404; a run whose outcome is bad is a 200 report.
      send(result.found === false ? 404 : 200, { ok: result.found !== false, data: result });
      return;
    }
    if (pathname === '/self-test/group' && method === 'DELETE') {
      const body = await readBody();
      const result = runtime.cancelGroupRun(body?.runId ?? url.searchParams.get('runId') ?? '');
      send(200, { ok: result.ok !== false, data: result });
      return;
    }
    if (pathname === '/self-test/diagnose' && method === 'GET') {
      const result = await runtime.diagnose({ path: url.searchParams.get('path') ?? undefined });
      send(200, { ok: true, data: result });
      return;
    }
    if (pathname === '/self-test/inbound' && method === 'GET') {
      send(200, { ok: true, data: { events: runtime.inboundLog() } });
      return;
    }
    if (pathname === '/self-test/sweep' && method === 'POST') {
      const result = await runtime.sweepTempGroups();
      send(result.ok === false ? 409 : 200, { ok: result.ok !== false, data: result });
      return;
    }
    // ``Why is the settings page blank?`` is answered from inside the process, because the
    // three hops between the file on disk and the div in the browser each fail silently.
    if (pathname === '/client-probe' && method === 'GET') {
      const result = await probeClientHalf({
        ctx: getActiveCtx(),
        id: url.searchParams.get('id') ?? '@cc-connect/dsh-feishu',
        batches: url.searchParams.get('batches') === '1',
      });
      send(200, { ok: true, data: result });
      return;
    }
    if (pathname === '/cleanup' && method === 'POST') {
      const body = await readBody();
      send(200, { ok: true, data: runtime.cleanUpLegacy(body ?? {}) });
      return;
    }
    send(404, { ok: false, error: `unknown endpoint ${method} ${pathname}` });
  } catch (error) {
    send(500, { ok: false, error: String(error?.message ?? error) });
  }
}

/**
 * The runtime the route dispatches to.
 *
 * **Process-global on purpose.** A hot reload evaluates a *new* module instance while
 * the earlier route registration may still be the live one. A module-level variable is
 * then per-instance: the surviving handler keeps its own `null` and either 503s or —
 * worse — keeps serving the runtime built by the previous module, so the API answers
 * from stale code after every reload. That is exactly what made a live migration keep
 * reporting the old failure after the fix had shipped. A `Symbol.for` slot is shared by
 * every instance in the process, so whichever handler is live dispatches to the newest
 * runtime.
 */
const RUNTIME_SLOT = Symbol.for('cc-connect.dsh-feishu.runtime');

/**
 * The live host context, published the same way and for the same reason.
 *
 * The diagnostics route needs `ctx.get('clientModules')`, and the handler that serves it
 * may be a registration from a *previous* activation. Keeping the context in the same
 * process-global form as the runtime means the newest activation always answers.
 */
const CTX_SLOT = Symbol.for('cc-connect.dsh-feishu.ctx');

function getActiveCtx() {
  return globalThis[CTX_SLOT] ?? null;
}

function setActiveCtx(ctx) {
  globalThis[CTX_SLOT] = ctx;
}

function getActiveRuntime() {
  return globalThis[RUNTIME_SLOT] ?? null;
}

function setActiveRuntime(runtime) {
  globalThis[RUNTIME_SLOT] = runtime;
}

/** Kept for the existing reload tests, which read the same slot. */
let activeRuntime = null;

/**
 * Attach ONE waterfall answerer on a sub-context whose injected service is active.
 *
 * The 2026-11-03 defect: registration used to happen directly on the plugin context
 * during `apply()`, before the approval service was up — `ctx.on` did not exist yet and
 * every boot logged 「registered=false reason=ctx.on missing」, so Feishu never saw a
 * single approval card. `ctx.inject([service], (sub) => …)` hands us a sub-context where
 * that service is live, which is the sanctioned timing.
 *
 * Inside the callback the listener is attached with `{ prepend: true }`: the desktop's
 * own terminal answerer sits on the same waterfall, and a listener registered after it
 * would never be reached. Prepending keeps the competitive model the bridge implements —
 * ask Feishu AND call `next()` (the desktop) at the same time, first answer wins.
 *
 * One seam at a time on purpose: asking one `inject` call for both services would let a
 * composition missing `userQuestions` silently cost the approval seam too.
 *
 * @param {object} sub the sub-context `ctx.inject` handed over
 * @param {string} eventName the waterfall event to listen on
 * @param {string} seam short name for the trace
 * @param {(request: object, next: Function) => Promise<unknown>} handler
 * @param {(phase: string, fields?: object) => void} trace trace sink
 * @returns {boolean} whether the listener was attached
 */
function registerAnswerSeam(sub, eventName, seam, handler, trace) {
  const listeners = [typeof sub?.on === 'function' ? sub.on.bind(sub) : null];
  // `ctx.on` is mixed in from the events service; a context that predates the mixin
  // still carries the service itself. Both spellings reach the same listener list.
  // Reading `sub.events` can throw on a context whose service is mid-teardown, hence
  // the guard: a failed lookup must fall through to the trace, not escape.
  try {
    if (typeof sub?.events?.on === 'function') listeners.push(sub.events.on.bind(sub.events));
  } catch { /* the events service is not reachable from here */ }
  for (const attachOn of listeners) {
    if (attachOn === null) continue;
    try {
      attachOn(eventName, handler, { prepend: true });
      return true;
    } catch (error) {
      trace('answer-seams-attach-failed', { seam, event: eventName, error: error?.message ?? error });
    }
  }
  trace('answer-seams-failed', { seam, event: eventName, reason: 'no usable on()' });
  return false;
}

/**
 * Close the desktop's forwarded copy of a waterfall request once Feishu answered it.
 *
 * `dsh-api-remotes` forwards `approval/request` / `user-questions/request` to the
 * desktop GUI through `typertGateway`; the gateway's `finishRemoteEvent` cancels the
 * delivery when a REMOTE client answers, the request signal aborts, or the agent
 * context is released — none of which an in-process answerer triggers. So a Feishu
 * click left the desktop dialog open (2026-12-01 report 「请求窗口没有消失」).
 *
 * This settles the matching pending delivery directly, which both closes the desktop
 * dialog and resolves the api-remotes promise (harmlessly: the waterfall has already
 * been answered by the bridge's return value). Best effort by contract: a gateway
 * whose internals differ answers `{ok:false, reason}` and the answer itself is
 * unaffected — the dialog then stays open exactly as it does today.
 *
 * @param {object} ctx the plugin context (the gateway is read lazily, per click:
 *   the service may become active after `apply()`)
 */
function createRemoteEventCloser(ctx) {
  const gateway = () => {
    try { return ctx?.get?.('typertGateway') ?? null; } catch { return null; }
  };
  return {
    /**
     * @param {object} request the waterfall request object this bridge answered
     * @param {unknown} outcome the value the answer carries
     */
    settle(request, outcome) {
      const table = gateway();
      if (table === null || typeof table.settleRemoteEvent !== 'function'
        || !(table.pendingRemoteEvents instanceof Map) || table.pendingRemoteEvents.size === 0) {
        return { ok: false, reason: 'gateway-unavailable' };
      }
      for (const pending of table.pendingRemoteEvents.values()) {
        if (pending?.source?.request !== request) continue;
        try {
          table.settleRemoteEvent(pending, { kind: 'result', value: outcome });
          return { ok: true, matched: pending.frame?.event ?? '' };
        } catch (error) {
          return { ok: false, reason: String(error?.message ?? error) };
        }
      }
      return { ok: false, reason: 'no-matching-pending' };
    },
  };
}

/**
 * The thin bridge to the host's own services that `/mode` and `/plan` need.
 *
 * Read from the installed host bundle, not guessed:
 *
 *  - `ctx.permissionPresets` (@deepseek-ai/dsh-permission-presets) owns the preset
 *    table v1 exposed — `set(session, name)` appends `sandbox/mode` + `approval/policy`
 *    through the canonical setters (exactly what the host's own `/permission` command
 *    does), and `current(session)` folds the session projection.
 *  - `ctx.agents.get(sessionId)` resolves the live agent a session id names.
 *  - `ctx.commands.execute(agent, line, attachments, signal)` runs one of the host's
 *    own commands — which is how `/plan` reaches dsh-plan-mode.
 *
 * Every lookup is lazy: services can appear after activation (observed live for the
 * session seam; the same holds here). A missing service answers with an explicit error
 * instead of pretending.
 *
 * @param {object} ctx the plugin context
 */
export function createHostBridge(ctx) {
  const service = (name) => {
    try { return ctx.get?.(name) ?? null; } catch { return null; }
  };
  const agents = () => service('agents');
  const presets = () => service('permissionPresets');
  const commands = () => service('commands');
  const schedules = () => service('schedule');

  /** Resolve the live agent for a session id, or explain why not. */
  function agentOf(sessionId) {
    const id = String(sessionId ?? '');
    if (id === '') return { ok: false, error: '还没有会话。先发一条消息，或 /bind 后再试。' };
    const registry = agents();
    if (registry === null || typeof registry.get !== 'function') {
      return { ok: false, error: '宿主没有 agents 服务，无法定位会话。' };
    }
    let agent = null;
    try { agent = registry.get(id) ?? null; } catch { agent = null; }
    if (agent === null || agent === undefined) {
      return { ok: false, error: `会话 ${id} 不在运行（可能已被回收），无法修改它的设置。` };
    }
    return { ok: true, agent };
  }

  return {
    /**
     * The session's current permission preset.
     * @param {string} sessionId
     * @returns {Promise<{ok: boolean, preset?: string, available?: string[], error?: string}>}
     */
    async permissionCurrent(sessionId) {
      const table = presets();
      if (table === null || typeof table.current !== 'function') {
        return { ok: false, error: '宿主没有 permissionPresets 服务（该 DSH 版本可能未启用权限档位）。' };
      }
      const resolved = agentOf(sessionId);
      if (resolved.ok === false) return resolved;
      try {
        return {
          ok: true,
          preset: String(table.current(resolved.agent.session) ?? ''),
          available: typeof table.names === 'object' && Array.isArray(table.names) ? [...table.names] : [],
        };
      } catch (error) {
        return { ok: false, error: `读取权限档位失败：${error?.message ?? error}` };
      }
    },

    /**
     * Switch the session's permission preset, then read it back — a write that cannot
     * be confirmed is reported as such, never as success.
     * @param {string} sessionId
     * @param {string} preset
     */
    async permissionSet(sessionId, preset) {
      const table = presets();
      if (table === null || typeof table.set !== 'function') {
        return { ok: false, error: '宿主没有 permissionPresets 服务（该 DSH 版本可能未启用权限档位）。' };
      }
      const resolved = agentOf(sessionId);
      if (resolved.ok === false) return resolved;
      try {
        table.set(resolved.agent.session, String(preset));
      } catch (error) {
        return { ok: false, error: `切换失败：${error?.message ?? error}` };
      }
      let now = '';
      try { now = String(table.current(resolved.agent.session) ?? ''); } catch { /* read-back is best effort */ }
      if (now !== String(preset)) {
        return { ok: false, error: `宿主里的档位现在是 ${now === '' ? '(未知)' : now}，不是 ${preset}——切换没有生效。` };
      }
      return { ok: true, preset: now, available: Array.isArray(table.names) ? [...table.names] : [] };
    },

    /**
     * Run one of the host's own commands in the session's agent (`/plan …`).
     * @param {string} sessionId
     * @param {string} line a full command line, e.g. `/plan off`
     * @returns {Promise<{ok: boolean, text?: string, error?: string}>}
     */
    async runCommand(sessionId, line) {
      const registry = commands();
      if (registry === null || typeof registry.execute !== 'function') {
        return { ok: false, error: '宿主没有 commands 服务，无法代为执行。' };
      }
      const resolved = agentOf(sessionId);
      if (resolved.ok === false) return resolved;
      try {
        const settled = await registry.execute(resolved.agent, String(line), [], AbortSignal.timeout(30_000));
        // `undefined` means the line was not a command (bad name/syntax) — say so
        // rather than inventing a success.
        if (settled === undefined || settled === null) {
          return { ok: false, error: `宿主不认识这条命令：${line}` };
        }
        const result = settled.result ?? settled;
        const text = typeof result?.text === 'string' ? result.text : '';
        if (result?.kind === 'error') return { ok: false, error: text === '' ? '宿主拒绝了这条命令。' : text };
        return { ok: true, text: text === '' ? '（宿主已执行，无附加说明）' : text };
      } catch (error) {
        return { ok: false, error: `执行失败：${error?.message ?? error}` };
      }
    },

    /**
     * Reminders belonging to this conversation. DSH's Schedule service is host-wide;
     * filtering here prevents a chat from listing tasks created in another session.
     * @param {string} sessionId
     */
    async listReminders(sessionId) {
      const schedule = schedules();
      if (schedule === null || typeof schedule.catalog !== 'function') {
        return { ok: false, error: '宿主没有 schedule 服务（当前运行模式可能未启用定时任务）。' };
      }
      try {
        const entries = await schedule.catalog();
        const items = (Array.isArray(entries) ? entries : []).filter((item) => (
          item?.target?.sessionId === sessionId
          || (Array.isArray(item?.involvedSessionIds) && item.involvedSessionIds.includes(sessionId))
        ));
        return { ok: true, items };
      } catch (error) {
        return { ok: false, error: `读取提醒失败：${error?.message ?? error}` };
      }
    },

    /**
     * Create a one-shot reminder targeted at the current Session. The typed Schedule
     * request is built by the Feishu command; there is no `/schedule_create` command.
     * @param {string} sessionId
     * @param {{afterSeconds: number, task: string}} reminder
     */
    async createReminder(sessionId, reminder) {
      const schedule = schedules();
      if (schedule === null || typeof schedule.create !== 'function') {
        return { ok: false, error: '宿主没有 schedule 服务（当前运行模式可能未启用定时任务）。' };
      }
      try {
        const task = String(reminder.task ?? '').trim();
        const title = Array.from(`提醒：${task}`).slice(0, 120).join('');
        const created = await schedule.create({
          title,
          prompt: `提醒我：${task}`,
          timing: { kind: 'after', after_seconds: reminder.afterSeconds },
          target: { kind: 'session', sessionId },
        }, sessionId);
        return { ok: true, id: String(created?.id ?? ''), scheduledAt: String(created?.scheduledAt ?? '') };
      } catch (error) {
        return { ok: false, error: `创建提醒失败：${error?.message ?? error}` };
      }
    },
  };
}


/**
 * Register the route once per process, tolerating a live registration from an earlier
 * activation.
 * @returns {{registered: boolean, dispose: (() => void) | null}}
 */
function registerRouteOnce(ctx) {
  const handler = (req, res) => {
    const runtime = getActiveRuntime();
    if (runtime === null) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'cc-connect 正在重载，请稍后再试' }));
      return;
    }
    return handleRequest(runtime, req, res);
  };

  try {
    const dispose = ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler });
    return { registered: true, dispose: typeof dispose === 'function' ? dispose : null };
  } catch (error) {
    // The only acceptable failure is our own path already being taken by a previous
    // activation whose handler now dispatches to the new runtime.
    if (/duplicate prefix route/i.test(String(error?.message ?? ''))) {
      trace('route-reused', { path: ROUTE });
      return { registered: true, dispose: null };
    }
    throw error;
  }
}

/**
 * Host activation. Safe to call more than once in one process (hot reload).
 *
 * `options` exists for tests: without it, activation reads the real
 * `~/.cc-connect-v2/config.json`, and once that file holds credentials it opens a real
 * Feishu connection — which keeps the process alive and makes a test suite hang
 * instead of fail. The host calls `apply(ctx)` and gets the defaults.
 *
 * @param {object} ctx DSH host context
 * @param {object} [options] passed through to {@link createRuntime}
 */
export function apply(ctx, options = {}) {
  const profileName = ctx.get('profileContext')?.name;
  /** Trace sink for the activation-time effects below (tests inject their own). */
  const traceHere = typeof options.trace === 'function' ? options.trace : trace;
  traceHere('apply-called', { profile: profileName, hasWebServer: ctx.webServer !== undefined });

  if (profileName !== 'desktop') {
    traceHere('apply-skipped', { reason: 'not the desktop profile', profile: profileName });
    return;
  }

  try {
    const runtime = createRuntime({
      ...options,
      logger: options.logger ?? ctx.logger,
      // The context, not a guessed RPC function: the seam is resolved from the
      // services the host actually registers (`sessionController`), and a missing
      // seam is reported instead of being papered over with a stub.
      ctx,
      ...(options.rpc === undefined ? {} : { rpc: options.rpc }),
    });
    activeRuntime = runtime;
    setActiveRuntime(runtime);
    setActiveCtx(ctx);
    ctx.logger?.info?.(`cc-connect: activating v${VERSION}`);

    // --- seam discovery ---------------------------------------------------
    //
    // The plugin runs inside the host, so the approval and question channels v1 reached
    // over the desktop's operator WebSocket are available here as services. Their exact
    // names are the one thing no document states outright, so they are discovered and
    // recorded instead of guessed: a wrong guess would look like a working plugin that
    // silently never asks anyone.
    ctx.effect(() => {
      const names = ['approval', 'userQuestions', 'sessions', 'agents', 'webServer', 'logger', 'lifecycle', 'events',
        'sessionController', 'modelController', 'workspaceRegistry', 'sessionProjections', 'rpc', 'sessionRpc'];
      const found = {};
      for (const name of names) {
        try {
          const value = ctx.get?.(name);
          found[name] = value === undefined || value === null ? null : typeof value;
        } catch (error) {
          found[name] = `error:${error?.message ?? error}`;
        }
      }
      // Method names, not just types: the seam's API is the one thing no document states.
      const describe = (value) => {
        if (value === undefined || value === null || typeof value !== 'object') return null;
        const names = new Set();
        for (let cursor = value; cursor !== null && cursor !== Object.prototype; cursor = Object.getPrototypeOf(cursor)) {
          for (const key of Object.getOwnPropertyNames(cursor)) {
            if (key !== 'constructor') names.add(key);
          }
        }
        return [...names].sort().slice(0, 40);
      };
      found['approval.methods'] = describe(ctx.get?.('approval'));
      found['userQuestions.methods'] = describe(ctx.get?.('userQuestions'));
      found['rpc.methods'] = describe(ctx.get?.('rpc'));
      found['sessionRpc.methods'] = describe(ctx.get?.('sessionRpc'));
      traceHere('ctx-services', found);
    }, 'cc-connect: seam discovery');

    // The answer channels. v1 reached these over the desktop operator WebSocket; a
    // plugin answers the host's own waterfalls: `approval/request` returns a closed
    // outcome, `user-questions/request` returns the whole answer batch.
    //
    // ⚠️ Registration timing is THE defect of 2026-11-03: the code used to call
    // `ctx.on(...)` directly, but at `apply()` time the host's approval service is not
    // active yet, so `ctx.on` did not exist and EVERY boot logged
    // 「answer-seams registered=false reason=ctx.on missing」 — no card was ever pushed
    // to Feishu and nobody could answer anything from the chat. DSH's own plugins
    // (dsh-user-approval, dsh-permission-presets) take services through
    // `ctx.inject([...], callback)`, whose callback runs once the service is active;
    // that is the sanctioned way to reach a service that is not up yet. Each seam is
    // wrapped so one unavailable seam cannot cost the other.
    ctx.effect(() => {
      const registered = { approval: false, questions: false };
      const canInject = typeof ctx.inject === 'function';
      const seamHandler = (seam, invoke) => (request, next) => {
        const bridge = runtime.bridge();
        if (bridge === null) return next();
        return invoke(bridge, request, next).catch((error) => {
          traceHere(`${seam}-handler-failed`, { error: error?.message ?? error });
          return next();
        });
      };
      const arm = (service, seam, eventName, invoke) => {
        if (!canInject) return;
        try {
          ctx.inject([service], (sub) => {
            registered[seam] = registerAnswerSeam(sub, eventName, seam, seamHandler(seam, invoke), traceHere);
            traceHere('answer-seams', { seam, registered: registered[seam] });
          });
        } catch (error) {
          // `inject` exists but refused: record it and keep everything else running.
          traceHere('answer-seams-error', { seam, error: error?.message ?? error });
        }
      };
      // One `inject` per service: a composition missing `userQuestions` must not cost
      // the approval seam, and vice versa.
      arm('approval', 'approval', 'approval/request', (bridge, request, next) => bridge.onApproval(request, next));
      arm('userQuestions', 'questions', 'user-questions/request', (bridge, request, next) => bridge.onQuestions(request, next));

      // Last-resort fallback for a host without `ctx.inject`: wait (bounded) until the
      // services are active, then attach on the plugin context itself. This is the
      // behaviour the old code assumed — it just checked once, at the worst moment.
      let poll = null;
      if (!canInject) {
        traceHere('answer-seams-error', { error: 'ctx.inject missing; waiting for the services instead' });
        let tries = 0;
        poll = setInterval(() => {
          tries += 1;
          const ready = typeof ctx.on === 'function'
            && (ctx.get?.('approval') !== undefined || ctx.get?.('userQuestions') !== undefined);
          if (ready) {
            clearInterval(poll);
            poll = null;
            const attach = (seam, eventName, invoke) => {
              if (registered[seam]) return;
              const handler = (request, next) => {
                const bridge = runtime.bridge();
                if (bridge === null) return next();
                return invoke(bridge, request, next).catch(() => next());
              };
              registered[seam] = registerAnswerSeam(ctx, eventName, seam, handler, traceHere);
              traceHere('answer-seams', { seam, registered: registered[seam], via: 'retry' });
            };
            if (ctx.get?.('approval') !== undefined) attach('approval', 'approval/request', (b, r, n) => b.onApproval(r, n));
            if (ctx.get?.('userQuestions') !== undefined) attach('questions', 'user-questions/request', (b, r, n) => b.onQuestions(r, n));
            return;
          }
          if (tries >= 120) {
            clearInterval(poll);
            poll = null;
            traceHere('answer-seams-failed', { reason: 'services never became active' });
          }
        }, 250);
        poll.unref?.();
      }
      return () => {
        registered.approval = false;
        registered.questions = false;
        if (poll !== null) clearInterval(poll);
      };
    }, 'cc-connect: approval and question channels');

    // `/mode` — the permission presets. The service (`ctx.permissionPresets`,
    // @deepseek-ai/dsh-permission-presets) owns the read-only / workspace-write /
    // danger-full-access table v1 exposed; `set()` is the same write path the desktop
    // 「/permission」 command uses, and `current()` folds the session projection. The
    // seam is resolved lazily inside `createHostBridge`, so the command starts working
    // the moment the host finishes its own startup.
    ctx.effect(() => {
      runtime.setHostBridge(createHostBridge(ctx));
      return () => runtime.setHostBridge(null);
    }, 'cc-connect: host permission bridge');
    ctx.effect(() => {
      const route = registerRouteOnce(ctx);
      traceHere('route-registered', { path: ROUTE, fresh: route.registered && route.dispose !== null });
      return () => {
        // Only clear the dispatcher if this activation is still the current one; a
        // reload installs its own runtime before disposing the old fiber.
        if (activeRuntime === runtime) activeRuntime = null;
        if (getActiveRuntime() === runtime) setActiveRuntime(null);
        if (getActiveCtx() === ctx) setActiveCtx(null);
        route.dispose?.();
      };
    }, 'cc-connect: settings api');

    ctx.effect(() => {
      void runtime.start()
        .then((result) => trace('runtime-start', { started: result.started, reason: result.reason }))
        .catch((error) => {
          trace('runtime-start-failed', { error: error?.message ?? error });
          ctx.logger?.warn?.(`cc-connect: start deferred: ${error?.message ?? error}`);
        });
      return () => { void runtime.stop(); };
    }, 'cc-connect: feishu runtime');

    ctx.logger?.info?.('cc-connect: settings api ready');
    trace('apply-completed');
  } catch (error) {
    // Rethrowing would make the plugin vanish with no explanation; the trace is the
    // only channel available, so record it and let the rest of the host keep working.
    trace('apply-threw', { error: error?.message ?? error, stack: String(error?.stack ?? '').slice(0, 400) });
    throw error;
  }
}

export { stripLegacyPluginBlocks, createRemoteEventCloser };
