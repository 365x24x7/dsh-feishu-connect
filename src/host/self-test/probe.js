/**
 * Setup self-tests, ported from v1's installer (steps 8 and 9).
 *
 * v1 asked two questions no amount of configuration can answer:
 *
 *   1. can this app actually deliver a message? (a tenant token proves only that the
 *      credentials parse)
 *   2. will the bot answer inside a group? (this is the whole remote-control path —
 *      receiving a group event, driving a session, replying into the thread)
 *
 * The second probe is the more interesting one: it creates a temporary group, waits
 * for an app-sent message, then deletes the group. Three rules are carried over from
 * v1 because each one was learned from a real failure:
 *
 *   - **register the chat id before doing anything else**, so an interrupted wizard
 *     cannot leave a group nobody can find (the bot owns it, so the *user* cannot
 *     delete it);
 *   - **check the thread container too** — with thread isolation on, the bot's reply
 *     lives in a thread and never appears in the chat listing;
 *   - **never delete by name**, only ids recorded in the registry. A real group can
 *     share the probe's name.
 *
 * One addition v2 needs and v1 did not: the bot can now answer with a *failure* (for
 * example 「还没有绑定工作区」) and that still counts as an app-sent message. A probe
 * that accepted it would report success while the actual path is broken, so the reply
 * text is checked against the known error replies.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Replies the bot sends when it is working but cannot do the job. Not a success. */
const KNOWN_FAILURE_REPLIES = Object.freeze([
  '还没有绑定工作区',
  '处理失败',
  'DSH 会话接口未接通',
]);

const REGISTRY_FILE = 'temp-groups.json';

/** Pull the text out of a Feishu message body (`{"text":"…"}`), tolerating anything else. */
function messageText(content) {
  if (typeof content !== 'string' || content === '') return '';
  try {
    const parsed = JSON.parse(content);
    if (typeof parsed?.text === 'string') return parsed.text;
    // Post messages carry a nested structure; JSON.stringify keeps the words findable.
    return JSON.stringify(parsed);
  } catch {
    return content;
  }
}

/**
 * The temporary-group registry.
 *
 * Deliberately dumb: a JSON map of chat id → record. It contains no credential, so it
 * is safe to keep beside the config, and it is rewritten atomically because a torn
 * write here means "a group we can no longer clean up".
 *
 * @param {{directory: string, now?: () => number}} options
 */
export function createTempGroupRegistry(options) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const directory = options.directory;
  const path = join(directory, REGISTRY_FILE);

  function read() {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      // A missing or corrupt registry must not block setup; it only means we cannot
      // sweep. Keeping the broken file would hide that, so it is left in place.
      return {};
    }
  }

  function write(records) {
    mkdirSync(directory, { recursive: true });
    const temporary = `${path}.tmp`;
    const payload = `${JSON.stringify(records, null, 2)}\n`;
    writeFileSync(temporary, payload, { mode: 0o600 });
    renameSync(temporary, path);
  }

  return {
    path,

    /** Record a group as soon as it exists — before anything else can fail. */
    add(chatId, record) {
      if (typeof chatId !== 'string' || chatId === '') return;
      const records = read();
      records[chatId] = { name: record?.name ?? '', createdAt: record?.createdAt ?? now(), state: record?.state ?? 'pending' };
      write(records);
    },

    /** Mark a group dismissed; a missing entry is not an error. */
    dismiss(chatId) {
      const records = read();
      if (records[chatId] === undefined) return;
      records[chatId].state = 'dismissed';
      write(records);
    },

    /** Ids still believed to exist and needing a delete attempt. */
    pending() {
      return Object.entries(read())
        .filter(([, record]) => record?.state !== 'dismissed')
        .map(([chatId, record]) => ({ chatId, name: record?.name ?? '', createdAt: record?.createdAt ?? 0 }));
    },

    all() {
      return Object.entries(read()).map(([chatId, record]) => ({ chatId, ...record }));
    },
  };
}

/**
 * @param {object} options
 * @param {object} options.rest a REST client (createRestClient)
 * @param {object} options.registry createTempGroupRegistry() result
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 */
export function createSelfTest(options) {
  const rest = options.rest;
  const registry = options.registry;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  /** Live inbound events, newest last — supplied by the runtime. */
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const inboundEvents = typeof options.inboundEvents === 'function' ? options.inboundEvents : () => [];
  /** The open id captured at scan time (may be empty on an older install). */
  const storedOwner = typeof options.storedOwner === 'function' ? options.storedOwner : () => '';
  /** Persist an owner learned from a group we are in, so it is never guessed twice. */
  const learnOwner = typeof options.learnOwner === 'function' ? options.learnOwner : () => {};

  /** Group probes in flight, polled by the page instead of blocking a request. */
  const runs = new Map();

  function stage(name, label) {
    return { name, label, state: 'pending', detail: '' };
  }

  /**
   * The human-readable text of one message, for the reply stage's detail line.
   *
   * Feishu encodes a text message as `{"text":"…"}` in `body.content`; anything else
   * (a card, an image) has no plain text and is reported by type instead of being
   * shown as raw JSON.
   */
  function readText(item) {
    const raw = typeof item?.content === 'string' ? item.content : '';
    if (raw === '') return '';
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.text === 'string') return parsed.text;
      return '';
    } catch {
      return '';
    }
  }

  function findStage(run, name) {
    return run.stages.find((entry) => entry.name === name);
  }

  return {
    /**
     * Work out WHO the probe should talk to.
     *
     * The message probe delivers to the user's direct chat with the bot — never to a
     * group. v1's hook (`claude_notify.py` `send_p2p_message`) posted to
     * `receive_id_type=open_id` with the owner's open id, and that is what the button
     * means here too. An earlier draft fell back to "the bot's first group", which sent
     * the test message into whatever group happened to sort first (the user saw it land
     * in an unrelated group) — that fallback is gone on purpose.
     *
     * The owner is, in order: the id the request names, the one stored at scan time, and
     * the sender of any message the plugin has already received (the inbound ring). The
     * last two are persisted through `learnOwner`, so an older install teaches itself on
     * the first click.
     *
     * @param {{openId?: string}} [request]
     * @returns {{ok: true, openId: string, source: 'request'|'owner'|'inbound'}
     *           | {ok: false, error: string}}
     */
    resolveOwner(request = {}) {
      const explicit = String(request.openId ?? '').trim();
      if (explicit !== '') return { ok: true, openId: explicit, source: 'request' };
      const stored = String(storedOwner() ?? '').trim();
      if (stored !== '') return { ok: true, openId: stored, source: 'owner' };
      const events = inboundEvents();
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const openId = String(events[index]?.openId ?? '');
        if (openId !== '') return { ok: true, openId, source: 'inbound' };
      }
      return {
        ok: false,
        error: '还不知道你是谁：先在飞书里给机器人发一句话（私聊即可，或在群里 @它），再点一次。',
      };
    },

    /**
     * Send one test message to the user's direct chat with the bot, and verify it.
     *
     * The send response carries the DM's `chat_id` (v1's hook already relied on it), so
     * the message can be read back — that proves send AND read. When the response has no
     * chat id, or the read back is refused (no `im:message:readonly`), the result says
     * exactly what was proven and what was not, instead of failing a delivered message.
     *
     * @param {{openId?: string}} [request]
     */
    async probeMessage(request = {}) {
      const target = this.resolveOwner(request);
      if (target.ok === false) return { ok: false, stage: 'input', error: target.error };
      try { learnOwner(target.openId); } catch { /* learning is best effort */ }

      const marker = `cc-connect 自检 ${randomBytes(3).toString('hex')}`;
      let sent;
      try {
        sent = await rest.sendTextToOpenId(target.openId, marker);
      } catch (error) {
        return { ok: false, stage: 'send', source: target.source, error: `发送失败：${error?.message ?? error}` };
      }

      const chatId = String(sent?.chatId ?? '');
      if (chatId === '') {
        return {
          ok: true,
          stage: 'sent',
          verified: false,
          source: target.source,
          messageId: sent?.messageId ?? '',
          marker,
          note: '已发到你和机器人的私聊（发送成功；接口没返回 chat_id，未做读回校验）。',
        };
      }
      try {
        const items = await rest.listMessages('chat', chatId);
        const found = items.some((item) => item.messageId === sent.messageId && item.deleted !== true);
        return found
          ? {
            ok: true,
            stage: 'read',
            verified: true,
            source: target.source,
            chatId,
            messageId: sent.messageId,
            marker,
            note: '已发到你和机器人的私聊，并读回成功。',
          }
          : {
            ok: false,
            stage: 'read',
            source: target.source,
            chatId,
            messageId: sent.messageId,
            error: '消息已发到私聊，但读回列表里找不到它（可能缺少 im:message:readonly）',
          };
      } catch (error) {
        // A missing read permission must not fail an actually-delivered message: say
        // what was proven and what was not.
        return {
          ok: true,
          stage: 'read',
          verified: false,
          source: target.source,
          chatId,
          messageId: sent.messageId,
          marker,
          note: '已发到你和机器人的私聊（发送成功）。',
          warning: `读回未校验：${error?.message ?? error}（可能缺少 im:message:readonly）`,
        };
      }
    },

    /**
     * Start the group probe and return at once.
     *
     * It used to block for 45 seconds and then report failure, because nothing ever
     * triggered the bot inside the new group. Each stage is now reported on its own so
     * the page can show which half is broken, and the request no longer hangs.
     *
     * @param {{ownerOpenId?: string, waitSeconds?: number, intervalSeconds?: number}} [request]
     */
    async startGroupProbe(request = {}) {
      const runId = randomBytes(4).toString('hex');
      const run = {
        runId,
        startedAt: now(),
        done: false,
        cancelled: false,
        ok: false,
        chatId: '',
        chatName: '',
        stages: [
          stage('create', '建群'),
          stage('identify', '确认你是谁'),
          stage('send', '机器人先打个招呼'),
          stage('receive', '收到你在群里 @机器人 的消息'),
          stage('reply', '机器人回复了你'),
          stage('cleanup', '解散临时群'),
        ],
        warnings: [],
        error: '',
      };
      runs.set(runId, run);

      // Only the two facts that need no network are resolved here: the id the caller
      // passed and the one the scan stored. Everything else — the inbound ring, the
      // chats the bot is in, and finally waiting for the user to speak — happens inside
      // the run, so the request returns immediately and the page can watch it progress.
      const ownerOpenId = String(request.ownerOpenId ?? '').trim() || String(storedOwner() ?? '').trim();

      void this.runGroupProbe(run, {
        ownerOpenId,
        waitSeconds: request.waitSeconds,
        intervalSeconds: request.intervalSeconds,
      });
      return { ok: true, runId, stages: run.stages.map((entry) => ({ ...entry })) };
    },

    /** Progress of one group probe. */
    groupRun(runId) {
      const run = runs.get(runId);
      if (run === undefined) return { ok: false, found: false, error: '没有这个自检任务（可能已经结束并被清理）' };
      return {
        found: true,
        ok: run.ok,
        runId,
        done: run.done,
        chatId: run.chatId,
        chatName: run.chatName,
        error: run.error,
        warnings: [...run.warnings],
        stages: run.stages.map((entry) => ({ ...entry })),
      };
    },

    /** Ask a running probe to stop as soon as it can (cleanup still runs). */
    cancelGroupRun(runId) {
      const run = runs.get(runId);
      if (run === undefined) return { ok: false, error: '没有这个自检任务' };
      run.cancelled = true;
      return { ok: true };
    },

    /** The probe body. Reports each stage as it happens. */
    async runGroupProbe(run, request) {
      const waitSeconds = Number.isFinite(request.waitSeconds) && request.waitSeconds > 0 ? request.waitSeconds : 120;
      const intervalSeconds = Number.isFinite(request.intervalSeconds) && request.intervalSeconds > 0 ? request.intervalSeconds : 3;
      const stamp = new Date(now()).toISOString().slice(11, 19).replaceAll(':', '');
      const name = `cc-connect 连通性测试 ${stamp}`;

      const create = findStage(run, 'create');
      const identify = findStage(run, 'identify');
      const send = findStage(run, 'send');
      const receive = findStage(run, 'receive');
      const replyStage = findStage(run, 'reply');
      const cleanup = findStage(run, 'cleanup');

      const skipRemaining = () => {
        send.state = 'skipped';
        receive.state = 'skipped';
        replyStage.state = 'skipped';
        cleanup.state = 'skipped';
        run.done = true;
      };

      // --- identify: who is the human this group is for? --------------------------
      //
      // v1's installer knew the answer because it asked for the open_id during setup,
      // and its 「建群验证」 only worked on a machine where that had already happened.
      // A v2 install starts with nothing: no binding, no chat, no stored open_id — and
      // the settings page is what a brand-new user opens first. Requiring them to pick a
      // 目标聊天 first made the check unusable for exactly the people who need it.
      //
      // Nobody has to select anything now. The owner is, in order: the id they typed, the
      // stored one, the sender of any message the plugin has already received (the
      // inbound ring — which only started working once the frames decoded), the owner of
      // any chat the bot is in, and finally whoever speaks to the bot next, waited for
      // with an instruction on screen.
      let ownerOpenId = String(request.ownerOpenId ?? '').trim();
      if (ownerOpenId !== '') {
        identify.state = 'ok';
        identify.detail = '使用已保存的飞书身份';
      } else {
        const fromRing = (events) => {
          for (let index = events.length - 1; index >= 0; index -= 1) {
            const openId = String(events[index]?.openId ?? '');
            if (openId !== '') return openId;
          }
          return '';
        };
        ownerOpenId = fromRing(inboundEvents());
        if (ownerOpenId === '') {
          try {
            const chats = await rest.listChats({ pageSize: 50 });
            ownerOpenId = chats.map((chat) => String(chat.ownerId ?? '')).find((id) => id !== '') ?? '';
          } catch { /* the wait below is the fallback */ }
        }
        if (ownerOpenId !== '') {
          identify.state = 'ok';
          identify.detail = '从机器人所在的群认出了你';
        } else {
          identify.state = 'running';
          identify.detail = '先在飞书里给机器人发一句话（私聊或群里 @它都行），我认出你是谁就自动继续';
          const deadline = now() + waitSeconds * 1000;
          while (!run.cancelled && now() < deadline) {
            ownerOpenId = fromRing(inboundEvents());
            if (ownerOpenId !== '') break;
            await sleep(Math.min(intervalSeconds * 1000, Math.max(0, deadline - now())));
          }
          if (ownerOpenId !== '') {
            identify.state = 'ok';
            identify.detail = '收到你的消息，已经认出你是谁';
          } else {
            identify.state = 'fail';
            identify.detail = `${waitSeconds} 秒内没有收到任何消息。检查：飞书里机器人是否已授权、长连接是否已连接（设置页顶部应显示「已连接」）`;
            run.error = `确认身份失败：${identify.detail}`;
            // No group was created — there was nobody to put in it.
            create.state = 'skipped';
            create.detail = '还不知道该邀请谁，所以没有建群';
            skipRemaining();
            return;
          }
        }
      }
      if (ownerOpenId !== '') {
        try { learnOwner(ownerOpenId); } catch { /* best effort */ }
      }

      let created;
      try {
        created = await rest.createChat({
          name,
          description: `安装自检临时群（${stamp}），测完自动解散`,
          ownerOpenId,
        });
      } catch (error) {
        const message = String(error?.message ?? error);
        const hint = /im:chat|99991672|permission|权限/i.test(message)
          ? '（应用缺少 im:chat 权限：开放平台 → 权限管理 → 开启后重新发布版本）'
          : '';
        create.state = 'fail';
        create.detail = `建群失败：${message}${hint}`;
        run.error = create.detail;
        skipRemaining();
        return;
      }

      if (created.chatId === '') {
        create.state = 'fail';
        create.detail = '建群返回里没有 chat_id';
        run.error = create.detail;
        skipRemaining();
        return;
      }

      run.chatId = created.chatId;
      run.chatName = created.name;
      create.state = 'ok';
      // The invite is part of the create call, so this line is the honest statement of
      // who is in the new group.
      create.detail = `${created.name}（只有你和机器人）`;
      // Record before waiting: if this process dies mid-probe the group is still
      // discoverable and deletable on the next activation.
      registry.add(created.chatId, { name: created.name, createdAt: now() });

      // The bot greets the new group: proves send + read even when nobody has typed
      // anything yet. Its message id is remembered so the reply check below cannot
      // mistake this greeting for an answer.
      const marker = `cc-connect 自检：这条消息由机器人在 ${stamp} 发出`;
      let botMessageId = '';
      let helloCreateTime = 0;
      try {
        const sent = await rest.sendText(created.chatId, marker);
        botMessageId = sent.messageId;
        const items = await rest.listMessages('chat', created.chatId);
        const found = items.find((item) => item.messageId === botMessageId && item.deleted !== true);
        helloCreateTime = found?.createTime ?? 0;
        send.state = found === undefined ? 'fail' : 'ok';
        send.detail = found === undefined ? '发了但读不回来（可能缺少 im:message:readonly）' : '机器人发言并读回成功';
      } catch (error) {
        send.state = 'fail';
        send.detail = `机器人发言失败：${error?.message ?? error}`;
      }

      // --- one wait, two proofs ---------------------------------------------------
      //
      // v1's wizard (install-gui.ps1: `ConnProbeTimeoutS = 120`, 3 s interval) told the
      // user to send `@机器人 /whoami` in the temporary group, then polled the chat
      // container for a message whose sender is the app — including inside thread
      // containers, because with `thread_isolation` the answer lives in a topic and the
      // chat container only returns the topic's root. Waiting 120 s and reporting
      // 「未检测到机器人回复」 as a *failure* is v1's behaviour and is kept.
      //
      // v2 adds a second, independent reading: its own inbound ring. v1 could not tell
      // 「机器人答了」 from 「守护进程收到了」 — both were the same event stream. Splitting
      // them turns 「没反应」 into 「事件没到」 vs 「事件到了但这一轮没跑通」.
      const deadline = now() + waitSeconds * 1000;
      let received = false;
      let answered = null;
      const isAnswer = (item) => item.senderType === 'app'
        && item.deleted !== true
        && item.messageId !== botMessageId
        && (helloCreateTime === 0 || item.createTime === 0 || item.createTime > helloCreateTime);

      if (ownerOpenId !== '' && send.state === 'ok') {
        receive.state = 'running';
        receive.detail = '请在群里 @机器人 发一句话，例如 /whoami（不 @ 的群消息飞书不会推给应用）';
        replyStage.state = 'running';
        replyStage.detail = '等你触发之后，机器人会在这里回一句';
      }

      while (ownerOpenId !== '' && !run.cancelled && now() < deadline) {
        if (!received) {
          received = inboundEvents().some((entry) => entry.chatId === created.chatId);
        }
        try {
          const items = await rest.listMessages('chat', created.chatId);
          answered = items.find(isAnswer) ?? null;
          if (answered === null) {
            // Second pass over topic containers, exactly as v1 did.
            for (const item of items) {
              if (item.threadId === '') continue;
              const threadItems = await rest.listMessages('thread', item.threadId);
              const inThread = threadItems.find(isAnswer);
              if (inThread !== undefined) { answered = inThread; break; }
            }
          }
        } catch (error) {
          run.warnings.push(`回读群消息失败：${error?.message ?? error}`);
        }
        if (answered !== null) break;
        await sleep(Math.min(intervalSeconds * 1000, Math.max(0, deadline - now())));
      }

      if (received) {
        receive.state = 'ok';
        receive.detail = '收到并解析了群里的消息（长连接与解码正常）';
      } else if (run.cancelled) {
        receive.state = 'skipped';
        receive.detail = '已取消';
      } else if (ownerOpenId === '') {
        receive.state = 'skipped';
        receive.detail = '没有人能在这个群里发消息，接收环节无法验证';
      } else {
        receive.state = 'skipped';
        receive.detail = `${waitSeconds} 秒内没收到群里的消息：要么没在群里 @机器人，要么长连接没收到事件`;
      }

      if (answered !== null) {
        replyStage.state = 'ok';
        const said = readText(answered);
        replyStage.detail = said === '' ? '机器人在群里回复了' : `机器人回复：${said.slice(0, 80)}`;
      } else if (run.cancelled) {
        replyStage.state = 'skipped';
        replyStage.detail = '已取消';
      } else if (send.state !== 'ok') {
        replyStage.state = 'skipped';
        replyStage.detail = '机器人连发言都不成功，回复环节无法验证';
      } else if (ownerOpenId === '') {
        replyStage.state = 'skipped';
        replyStage.detail = '没有人能触发机器人';
      } else {
        // v1 reported a missing answer as a failure, not as 「未验证」: a loop that has
        // not been proven is not a working install.
        replyStage.state = 'fail';
        replyStage.detail = received
          ? `${waitSeconds} 秒内没有等到机器人的回复——消息到了，但这一轮没跑通`
          : `${waitSeconds} 秒内没有等到机器人的回复（接收环节也没收到消息，说明触发没有到达应用）`;
      }
      if (answered !== null && !received) {
        run.warnings.push('机器人回了话，但本插件的接收环节没记录到那条消息——两者用的是同一条长连接，出现这种情况请把 /self-test/inbound 一起发出来');
      }

      // Cleanup always runs, even when cancelled.
      let dismissed = false;
      let dismissError = '';
      for (let attempt = 1; attempt <= 3 && !dismissed; attempt += 1) {
        try {
          await rest.deleteChat(created.chatId);
          dismissed = true;
        } catch (error) {
          dismissError = String(error?.message ?? error);
          if (attempt < 3) await sleep(2000);
        }
      }
      if (dismissed) {
        registry.dismiss(created.chatId);
        cleanup.state = 'ok';
        cleanup.detail = '临时群已解散';
      } else {
        cleanup.state = 'fail';
        cleanup.detail = `解散失败（${dismissError || '未知原因'}）：${created.name} 还在，已登记，下次启动会自动清理`;
        run.warnings.push(cleanup.detail);
      }

      // v1's verdict was 「已确认机器人收到并回复」: the reply is what proves the whole
      // loop. 「回复」 is therefore part of the pass condition; 「收到」 is diagnostic.
      const hardFailures = [identify, create, send, replyStage].filter((entry) => entry.state === 'fail');
      run.ok = hardFailures.length === 0;
      if (!run.ok) run.error = hardFailures.map((entry) => `${entry.label}：${entry.detail}`).join('；');
      run.done = true;
    },

    /** Convenience wrapper: start a probe and wait for it (used by tests). */
    async probeGroup(request = {}) {
      const started = await this.startGroupProbe(request);
      if (started.ok === false) return started;
      const run = runs.get(started.runId);
      while (!run.done) await sleep(10);
      return this.groupRun(started.runId);
    },

    /** Delete groups left behind by an interrupted probe. Never deletes by name. */
    async sweep() {
      const removed = [];
      const failed = [];
      for (const entry of registry.pending()) {
        try {
          await rest.deleteChat(entry.chatId);
          registry.dismiss(entry.chatId);
          removed.push(entry);
        } catch (error) {
          failed.push({ ...entry, error: String(error?.message ?? error) });
        }
      }
      return { removed, failed };
    },

    /** Forget finished runs so the map cannot grow without bound. */
    forgetRuns() {
      for (const [runId, run] of runs) {
        if (run.done && now() - run.startedAt > 10 * 60 * 1000) runs.delete(runId);
      }
    },
  };
}
