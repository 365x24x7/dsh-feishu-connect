/**
 * cc-connect v2 — settings page.
 *
 * A thin same-origin client of the host half under `/cc-connect-api`. The Feishu app
 * secret never reaches this file: the page only ever receives the non-secret projection
 * the host chooses to expose.
 *
 * Connecting is **scan-first**, the way v1 worked: press 「扫码连接」, scan with the
 * Feishu mobile app, and the app is created and authorised for you. Typing an App ID and
 * Secret by hand is the fallback for people who already have an app.
 *
 * Every control here has a reader in the host half, and each one is covered by a test
 * that flips it and asserts the difference. That is a deliberate constraint: v1 shipped
 * settings that were saved and never read, and a switch that changes nothing is worse
 * than a missing switch.
 *
 * The QR image is an SVG string produced by our own host half from Feishu's
 * `verification_uri_complete` — never from user input — so rendering it with innerHTML
 * is safe. It is the only innerHTML in this file, and it is isolated on purpose.
 *
 * The factory must RETURN `{ inject, apply }`: the Loader treats a plugin bundle as a
 * client-side plugin, not as a script that runs at materialisation.
 */

window.__ModuleLoader__.load({
  id: '@cc-connect/dsh-feishu',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API = '/cc-connect-api';
    const WRITE_HEADERS = { 'content-type': 'application/json', 'x-cc-connect-request': '1' };
    // Use the host's light/dark theme tokens instead of fixed light-mode colors.
    const COLOR = {
      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l1)',
      surface: 'var(--dsw-alias-bg-layer-1)',
      base: 'var(--dsw-alias-bg-base)',
      accent: 'var(--dsw-alias-brand-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warning: 'var(--dsw-alias-state-warn-primary)',
      danger: 'var(--dsw-alias-state-error-primary)',
    };
    const tint = (color, percent) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;
    // Scoped to this plugin's own page; native controls otherwise stay white in dark mode.
    const PAGE_CSS = [
      '.cc-feishu-page { color: var(--dsw-alias-label-primary); }',
      '.cc-feishu-page input:not([type="checkbox"]), .cc-feishu-page select, .cc-feishu-page textarea { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; }',
      '.cc-feishu-page input[type="checkbox"] { accent-color: var(--dsw-alias-brand-primary); }',
      '.cc-feishu-page button { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)); border-radius: 6px; }',
      '.cc-feishu-page button:disabled { opacity: 0.55; }',
    ].join('\n');

    const COPY = {
      zh: {
        'nav.label': '飞书连接',
        'sidebar.label': '飞书',
        title: '飞书连接',
        subtitle: '扫码把飞书机器人接到 DSH。凭证只保存在本机，页面拿不到。',
        loading: '读取中…',
        retry: '重试',
        save: '保存',
        saving: '保存中…',
        saved: '已保存。',
        connected: '已连接',
        disconnected: '未连接',
        notConfigured: '尚未连接飞书',
        v1Conflict: '⚠️ 检测到 v1 守护进程（cc-connect.exe）仍在运行且共用同一飞书应用，会抢走点击和消息事件导致按钮无响应。请执行 cc-connect.exe daemon stop 并在管理员终端禁用 cc-connect 计划任务，然后重启 DSH。',
        refresh: '刷新状态',
        unavailable: '配置接口不可用',
        unavailableHint: '插件宿主半未响应，或当前 DSH 版本未加载该插件。',
        scanTitle: '用飞书手机 App 扫码',
        scanHint: '扫码会自动创建机器人并授权，不需要去开放平台手工复制密钥。',
        scanStart: '扫码连接',
        scanStarting: '正在生成二维码…',
        scanWaiting: '等待扫码…',
        scanExpired: '二维码已过期',
        scanDenied: '已取消授权',
        scanAgain: '重新生成',
        scanFail: '生成二维码失败',
        manualOpen: '已经有飞书应用？手动填写',
        manualClose: '收起',
        appId: 'App ID',
        appSecret: 'App Secret',
        secretKeep: '留空表示不修改已保存的密钥',
        reScan: '重新扫码',
        secSelfTest: '连通性自检',
        selfTestHint: '会真的发一条消息：测试消息发到你和机器人的私聊；「建群验证」会建一个临时群、等你在群里 @机器人 说一句话（最多 120 秒），最后把群删掉。',
        probeMessage: '发一条测试消息',
        probeGroup: '建群验证',
        probeSweep: '清理临时群',
        probeRunning: '测试中…',
        probeOk: '通过',
        probeFail: '未通过',
        probeSent: '已发到私聊',
        probeGroupOk: '建群、收到回复、解散成功',
        probeGroupOrphan: '回复收到了，但临时群没删掉，可点「清理临时群」重试',
        probeSweepResult: '已清理 / 失败',
        secDisplay: '过程卡显示',
        secBehaviour: '群聊与回复行为',
        secAgent: 'Agent 与语言',
        secLimits: '限流与超时',
        secQuiet: '静默时段',
        secSecurity: '访问控制',
        displayMode: '显示档位',
        thinkingMessages: '显示思考',
        toolMessages: '显示工具调用',
        mergeText: '中间文本合并进过程卡',
        thinkingMaxLen: '思考截断长度',
        toolMaxLen: '工具截断长度',
        streamPreview: '流式预览（运行中持续刷新）',
        streamInterval: '刷新间隔（毫秒）',
        progressStyle: '过程直播形态',
        groupOnly: '仅群聊（忽略与机器人的私聊）',
        groupReplyAll: '群里免 @ 响应',
        threadIsolation: '群内按话题隔离会话',
        replyToTrigger: '引用触发消息回复',
        replyInThread: '回复进话题',
        takeoverDesktopTopic: '接管桌面话题',
        groupQa: '群话题问答（桌面会话进工作区群）',
        groupQaHint: '桌面里发起的审批/提问发到这个会话的工作区群，并且每个会话一条专属话题。关掉后只发到「最近交互的群」。',
        groupCreate: '没有绑定群就自动建群',
        groupCreateHint: '按工作区目录名建一个群，把用户设为群主，并立刻把工作区绑到它上面。需要 im:chat 权限，缺权限时回退到最近交互的群。',
        completionThrottle: '完成通知节流（秒）',
        completionMin: '只通知跑满多少秒的任务（0=每回合都通知）',
        waitReminder: '等待提醒（秒，0=关）',
        approvalWait: '审批等待（秒，0=不限）',
        questionWait: '提问等待（秒，0=不限）',
        urgent: '卡片加急提醒',
        notifyOnComplete: '任务完成/失败通知',
        replyFooter: '答复末尾附耗时与目录',
        approvalInFeishu: '审批请求也发到飞书',
        questionInFeishu: '提问卡片发到飞书',
        bridgeFallback: '桌面发起的会话也发到最近聊天',
        language: '界面语言',
        logLevel: '日志级别',
        rateMax: '每人窗口内最多消息数',
        rateWindow: '窗口长度（秒）',
        queueDepth: '并发任务上限',
        maxTurn: '单轮最长分钟（0=不限）',
        idleTimeout: '会话空闲回收分钟（0=不回收）',
        waitSeconds: '交互等待秒数（0=不限）',
        historyMax: '会话列表条数上限',
        quietEnabled: '启用静默时段',
        weekdayWindows: '工作日窗口',
        holidayWindows: '节假日窗口',
        noWindow: '未设置时间段，表示该类型日不限制',
        addWindow: '+ 添加时间段',
        remove: '删除',
        incompleteWindow: '有未填完的时间段，保存时会被忽略',
        wrapHint: '结束时间早于开始时间表示跨夜（如 22:00–07:00）',
        allowFrom: '允许的 open_id（每行一个，留空=所有人）',
        allowFromHint: '用 /whoami 查自己的 open_id',
        on: '开',
        off: '关',
      },
      en: {
        'nav.label': 'Feishu',
        'sidebar.label': 'Feishu',
        title: 'Feishu connection',
        subtitle: 'Scan once to connect a Feishu bot to DSH. Credentials stay on this machine and never reach this page.',
        loading: 'Loading…',
        retry: 'Retry',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved.',
        connected: 'Connected',
        disconnected: 'Disconnected',
        notConfigured: 'Not connected to Feishu',
        v1Conflict: '⚠️ A v1 cc-connect daemon appears to be running on the same Feishu app and will steal clicks/messages. Run `cc-connect.exe daemon stop`, disable the `cc-connect` scheduled task in an elevated terminal, then restart DSH.',
        refresh: 'Refresh',
        unavailable: 'Configuration API unavailable',
        unavailableHint: 'The plugin host half did not answer, or this DSH build did not load the plugin.',
        scanTitle: 'Scan with the Feishu mobile app',
        scanHint: 'Scanning creates the bot and authorises it — no copying keys out of the developer console.',
        scanStart: 'Scan to connect',
        scanStarting: 'Generating QR code…',
        scanWaiting: 'Waiting for the scan…',
        scanExpired: 'The QR code expired',
        scanDenied: 'Authorisation was declined',
        scanAgain: 'Generate a new code',
        scanFail: 'Could not create the QR code',
        manualOpen: 'Already have a Feishu app? Enter it manually',
        manualClose: 'Hide',
        appId: 'App ID',
        appSecret: 'App Secret',
        secretKeep: 'Leave blank to keep the saved secret',
        reScan: 'Scan again',
        secSelfTest: 'Connection self-test',
        selfTestHint: 'It really sends. The test message goes to your direct chat with the bot; 「group check」 creates a temporary group, waits up to 120 s for you to @mention the bot there, then deletes the group.',
        probeMessage: 'Send a test message',
        probeGroup: 'Check a group',
        probeSweep: 'Delete leftover groups',
        probeRunning: 'Testing…',
        probeOk: 'Passed',
        probeFail: 'Failed',
        probeSent: 'Sent to your direct chat',
        probeGroupOk: 'Group created, reply received, group deleted',
        probeGroupOrphan: 'The reply arrived but the temporary group survived — click 「delete leftover groups」 to retry',
        probeSweepResult: 'Removed / failed',
        secDisplay: 'Progress card',
        secBehaviour: 'Group and reply behaviour',
        secAgent: 'Agent and language',
        secLimits: 'Rate limits and timeouts',
        secQuiet: 'Quiet hours',
        secSecurity: 'Access control',
        displayMode: 'Detail level',
        thinkingMessages: 'Show reasoning',
        toolMessages: 'Show tool calls',
        mergeText: 'Merge interim text into the card',
        thinkingMaxLen: 'Reasoning truncation',
        toolMaxLen: 'Tool truncation',
        streamPreview: 'Stream preview (update while running)',
        streamInterval: 'Update interval (ms)',
        progressStyle: 'Progress style',
        groupOnly: 'Groups only (ignore private chats)',
        groupReplyAll: 'Answer without an @ in groups',
        threadIsolation: 'One session per topic',
        replyToTrigger: 'Quote the triggering message',
        replyInThread: 'Reply inside the topic',
        takeoverDesktopTopic: 'Take over desktop topics',
        groupQa: 'Group topics for desktop sessions',
        groupQaHint: "Desktop approvals and questions go into the group of that session's workspace, one topic per session. Off: only the most recently used chat.",
        groupCreate: 'Create a group when none is bound',
        groupCreateHint: 'Creates a group named after the workspace directory, makes the user its owner and binds that workspace to it. Needs im:chat; without it the most recent chat is used.',
        completionThrottle: 'Completion notice throttle (s)',
      completionMin: 'Only notify turns longer than (s)',
        completionMin: 'Only notify turns longer than (s)',
        waitReminder: 'Waiting reminder (s, 0 = off)',
        approvalWait: 'Approval wait (s, 0 = forever)',
        questionWait: 'Question wait (s, 0 = forever)',
      groupQa: 'Group topics for desktop sessions',
      groupQaHint: 'Desktop approvals/questions go into the group of that session\'s workspace, one topic per session. Off: only the most recently used chat.',
      groupCreate: 'Create a group when none is bound',
      groupCreateHint: 'Creates a group named after the workspace directory, makes the user its owner and binds the workspace to it. Needs im:chat; falls back to the most recent chat.',
      completionThrottle: 'Completion notice throttle (s)',
      completionMin: 'Only notify turns longer than (s)',
      waitReminder: 'Waiting reminder (s, 0 = off)',
      approvalWait: 'Approval wait (s, 0 = forever)',
      questionWait: 'Question wait (s, 0 = forever)',
        urgent: 'Urgent alert on cards',
        notifyOnComplete: 'Completion / failure notice',
        replyFooter: 'Elapsed time and folder under the answer',
        approvalInFeishu: 'Send approvals to Feishu too',
        questionInFeishu: 'Send question cards to Feishu',
        bridgeFallback: 'Desktop-started sessions reach the most recent chat',
        language: 'Language',
        logLevel: 'Log level',
        rateMax: 'Messages per window',
        rateWindow: 'Window (seconds)',
        queueDepth: 'Concurrent turns',
        maxTurn: 'Max minutes per turn (0 = none)',
        idleTimeout: 'Idle session timeout (min, 0 = never)',
        waitSeconds: 'Interaction wait (s, 0 = forever)',
        historyMax: 'Session list limit',
        quietEnabled: 'Enable quiet hours',
        weekdayWindows: 'Weekday windows',
        holidayWindows: 'Holiday windows',
        noWindow: 'No ranges: this kind of day is unrestricted',
        addWindow: '+ Add a range',
        remove: 'Remove',
        incompleteWindow: 'An incomplete range will be ignored when saving',
        wrapHint: 'An end time earlier than the start means it crosses midnight (22:00-07:00)',
        allowFrom: 'Allowed open_ids (one per line, empty = anyone)',
        allowFromHint: 'Use /whoami to look yours up',
        on: 'On',
        off: 'Off',
      },
    };

    async function call(path, options = {}) {
      const response = await fetch(`${API}${path}`, options);
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body.ok !== true) {
        throw new Error(String(body?.error ?? body?.data?.error ?? `HTTP ${response.status}`));
      }
      return body.data;
    }

    // --- quiet-hour windows -------------------------------------------------
    //
    // The stored form is v1's comma-separated `HH:MM-HH:MM` string, because that is
    // what the host parser reads and what a migrated config already contains. The
    // *editor* is a list of rows with time pickers: asking someone to type a format
    // correctly, and to remember the separator, is a form that fails for no good
    // reason. Both directions are lossless for well-formed input and lenient about
    // the rest — a stray entry is dropped rather than blanking the whole field.

    const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

    /** `"08:00-11:30,19:00-21:00"` → `[{start, end}, …]`, dropping anything unparsable. */
    function splitWindows(text) {
      return String(text ?? '')
        .split(',')
        .map((piece) => piece.trim())
        .filter((piece) => piece !== '')
        .map((piece) => {
          const [start, end] = piece.split('-').map((part) => (part ?? '').trim());
          if (!TIME.test(start ?? '') || !TIME.test(end ?? '')) return null;
          return { start, end };
        })
        .filter((entry) => entry !== null);
    }

    /** The inverse. Empty rows and half-filled rows are dropped, not saved as garbage. */
    function joinWindows(ranges) {
      return ranges
        .map((range) => ({ start: String(range?.start ?? '').trim(), end: String(range?.end ?? '').trim() }))
        // A zero-length window means nothing and the host rejects it, so dropping it
        // here stops the page from writing a value its own daemon will call invalid.
        .filter((range) => TIME.test(range.start) && TIME.test(range.end) && range.start !== range.end)
        .map((range) => `${range.start}-${range.end}`)
        .join(',');
    }

    /** How many rows are malformed, so the page can say so instead of silently losing them. */
    function countIncomplete(ranges) {
      return ranges.filter((range) => {
        const start = String(range?.start ?? '').trim();
        const end = String(range?.end ?? '').trim();
        if (start === '' && end === '') return false;
        if (!(TIME.test(start) && TIME.test(end))) return true;
        return start === end;
      }).length;
    }

    // --- small controls ----------------------------------------------------

    const row = (label, control, hint) => h('div', { style: { marginBottom: '12px' } },
      h('label', { style: { display: 'block', fontSize: '13px', fontWeight: 500, marginBottom: '4px' } }, label),
      control,
      hint && h('div', { style: { fontSize: '12px', color: COLOR.muted, marginTop: '4px' } }, hint));

    const toggle = (label, value, onChange) => h('label', {
      style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', marginBottom: '10px', cursor: 'pointer' },
    },
      h('input', { type: 'checkbox', checked: value === true, onChange: (event) => onChange(event.target.checked) }),
      h('span', null, label));

    /** A paragraph of explanation under a switch or a number. */
    const hint = (text) => h('div', { style: { fontSize: '12px', color: COLOR.muted, margin: '-6px 0 12px' } }, text);

    const number = (label, value, onChange, extra = {}) => row(label,
      h('input', {
        type: 'number',
        value: value ?? 0,
        min: 0,
        onChange: (event) => onChange(Number(event.target.value)),
        style: { width: '140px', padding: '5px' },
        ...extra,
      }));

    const select = (label, value, options, onChange) => row(label,
      h('select', {
        value,
        onChange: (event) => onChange(event.target.value),
        style: { padding: '5px', minWidth: '200px' },
      }, options.map((option) => h('option', { key: option.value, value: option.value }, option.label))));

    /**
     * A list of time ranges with add / remove.
     *
     * Free-text entry was the wrong control: it requires knowing the separator, the
     * ordering and the zero padding, and one typo silently disables the whole window.
     * Rows with native time pickers cannot be malformed, and the count is unbounded.
     */
    function timeRanges(label, ranges, onChange, t) {
      const update = (index, key, value) => {
        const next = ranges.map((range, position) => (position === index ? { ...range, [key]: value } : range));
        onChange(next);
      };
      const add = () => onChange([...ranges, { start: '08:00', end: '11:30' }]);
      const remove = (index) => onChange(ranges.filter((_, position) => position !== index));

      const incomplete = countIncomplete(ranges);

      return h('div', { style: { marginBottom: '12px' } },
        h('div', { style: { fontSize: '13px', fontWeight: 500, marginBottom: '6px' } }, label),
        ranges.length === 0 && h('div', { style: { fontSize: '12px', color: COLOR.muted, marginBottom: '6px' } }, t('noWindow')),
        ranges.map((range, index) => h('div', {
          key: `range-${index}`,
          style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' },
        },
          h('input', {
            type: 'time',
            step: 60,
            value: range.start,
            onChange: (event) => update(index, 'start', event.target.value),
            style: { padding: '4px' },
          }),
          h('span', { style: { color: COLOR.muted } }, '–'),
          h('input', {
            type: 'time',
            step: 60,
            value: range.end,
            onChange: (event) => update(index, 'end', event.target.value),
            style: { padding: '4px' },
          }),
          h('button', {
            onClick: () => remove(index),
            style: { marginLeft: '6px', color: COLOR.danger, background: 'none', border: 'none', cursor: 'pointer' },
          }, t('remove')))),
        h('button', { onClick: add, style: { padding: '4px 10px', fontSize: '13px' } }, t('addWindow')),
        incomplete > 0 && h('div', {
          style: { fontSize: '12px', color: COLOR.danger, marginTop: '6px' },
        }, t('incompleteWindow')),
        ranges.length > 0 && h('div', { style: { fontSize: '12px', color: COLOR.muted, marginTop: '6px' } }, t('wrapHint')));
    }

    const text = (label, value, onChange, hint) => row(label,
      h('input', {
        value: value ?? '',
        onChange: (event) => onChange(event.target.value),
        style: { width: '100%', padding: '5px', boxSizing: 'border-box' },
      }), hint);

    const section = (title, children) => h('div', {
      style: { border: '1px solid ' + COLOR.border, borderRadius: '8px', padding: '14px', marginBottom: '14px', background: COLOR.surface },
    },
      h('div', { style: { fontWeight: 600, marginBottom: '10px' } }, title),
      ...children);

    function createPage(ctx, t, variant = 'settings') {
      return function Page() {
        // Layout only: the panel page lives directly in the main column and owns its
        // vertical scroll. The settings wrapper remains the fallback for older hosts.
        const panelHeader = h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: '4px',
            paddingTop: 'calc(28px + var(--dsh-frame-top-clearance, 0px))', marginBottom: '24px',
          },
        },
          h('h1', { style: { margin: 0, fontSize: '20px', lineHeight: '28px', fontWeight: 500 } }, t('title')),
          h('div', { style: { fontSize: '13px', color: COLOR.muted } }, t('subtitle')));
        const layout = (children) => {
          if (variant === 'panel') {
            return h('div', {
              className: 'cc-feishu-page',
              style: {
                display: 'flex', flexDirection: 'column', width: '100%', height: '100%',
                minWidth: 0, minHeight: 0, color: COLOR.text, background: COLOR.base,
              },
            },
              h('style', null, PAGE_CSS),
              h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', scrollbarGutter: 'stable' } },
                h('div', { style: { maxWidth: '960px', margin: '0 auto', padding: '0 clamp(24px, 4vw, 48px) 48px' } },
                  [panelHeader, ...children])));
          }
          return h('div', {
            className: 'cc-feishu-page',
            style: {
              padding: '20px', maxWidth: '720px', maxHeight: 'calc(100vh - 80px)', overflowY: 'auto',
              color: COLOR.text, background: COLOR.base,
            },
          }, h('style', null, PAGE_CSS), children);
        };

        const [status, setStatus] = React.useState(null);
        const [settings, setSettings] = React.useState(null);
        const [draft, setDraft] = React.useState(null);
        const [error, setError] = React.useState('');
        const [loading, setLoading] = React.useState(true);
        const [busy, setBusy] = React.useState(false);
        const [notice, setNotice] = React.useState('');

        const [scan, setScan] = React.useState(null);
        const [scanBusy, setScanBusy] = React.useState(false);
        const [scanError, setScanError] = React.useState('');
        const pollTimer = React.useRef(null);

        const [manualOpen, setManualOpen] = React.useState(false);
        const [probe, setProbe] = React.useState(null);
        const [probeBusy, setProbeBusy] = React.useState('');
        const [stages, setStages] = React.useState([]);
        const [appId, setAppId] = React.useState('');
        const [appSecret, setAppSecret] = React.useState('');

        const load = React.useCallback(async () => {
          setLoading(true);
          setError('');
          try {
            const [nextStatus, nextConfig] = await Promise.all([
              call('/status', { headers: { accept: 'application/json' } }),
              call('/config', { headers: { accept: 'application/json' } }),
            ]);
            setStatus(nextStatus);
            setSettings(nextConfig);
            setDraft(nextConfig);
            setAppId(nextConfig?.feishu?.appId ?? '');
          } catch (cause) {
            setError(cause?.message || t('unavailable'));
          } finally {
            setLoading(false);
          }
        }, []);

        React.useEffect(() => { void load(); }, [load]);
        React.useEffect(() => () => { if (pollTimer.current !== null) clearTimeout(pollTimer.current); }, []);

        const stopPolling = React.useCallback(() => {
          if (pollTimer.current !== null) { clearTimeout(pollTimer.current); pollTimer.current = null; }
        }, []);

        const poll = React.useCallback(async (sessionId) => {
          try {
            const result = await call(`/onboard?sessionId=${encodeURIComponent(sessionId)}`, { headers: { accept: 'application/json' } });
            if (result.status === 'done') {
              stopPolling(); setScan(null); setNotice(t('saved')); await load(); return;
            }
            if (result.status === 'expired' || result.status === 'denied' || result.status === 'error') {
              stopPolling();
              setScanError(result.error ?? (result.status === 'denied' ? t('scanDenied') : t('scanExpired')));
              setScan(null);
              return;
            }
            const next = Number(result.intervalSeconds) > 0 ? Number(result.intervalSeconds) : 5;
            pollTimer.current = setTimeout(() => { void poll(sessionId); }, Math.max(2, next) * 1000);
          } catch (cause) {
            stopPolling(); setScanError(String(cause?.message ?? cause)); setScan(null);
          }
        }, [load, stopPolling]);

        const startScan = React.useCallback(async () => {
          stopPolling(); setScanBusy(true); setScanError(''); setNotice('');
          try {
            const started = await call('/onboard', { method: 'POST', headers: WRITE_HEADERS, body: '{}' });
            setScan(started);
            pollTimer.current = setTimeout(
              () => { void poll(started.sessionId); },
              Math.max(2, Number(started.intervalSeconds) || 5) * 1000,
            );
          } catch (cause) {
            setScanError(String(cause?.message ?? cause));
          } finally {
            setScanBusy(false);
          }
        }, [poll, stopPolling]);

        const cancelScan = React.useCallback(async () => {
          stopPolling();
          const sessionId = scan?.sessionId;
          setScan(null);
          if (sessionId) {
            try { await call(`/onboard?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE', headers: WRITE_HEADERS }); } catch { /* best effort */ }
          }
        }, [scan, stopPolling]);

        /** Persist whatever section changed. The whole draft goes back, so a save from
            any section never clobbers another one's edits. */
        const save = React.useCallback(async (patch) => {
          setBusy(true); setNotice('');
          try {
            const payload = {
              feishu: { appId: draft.feishu.appId, region: draft.feishu.region, allowFrom: draft.feishu.allowFrom },
              display: draft.display,
              quietHours: draft.quietHours,
              behaviour: draft.behaviour,
              ...patch,
            };
            const result = await call('/config', { method: 'PATCH', headers: WRITE_HEADERS, body: JSON.stringify(payload) });
            setSettings(result.config);
            setDraft(result.config);
            setNotice(t('saved'));
            await load();
          } catch (cause) {
            setNotice(`${t('save')} ✗ ${cause?.message ?? cause}`);
          } finally {
            setBusy(false);
          }
        }, [draft, load]);

        const edit = (sectionName, key, value) => {
          setDraft((current) => ({ ...current, [sectionName]: { ...current[sectionName], [key]: value } }));
        };

        // ⚠️ Every hook in this component must be declared **before** the `if (loading)`
        // return below. A hook added under it makes the first render (loading) call one
        // fewer than the second — React answers that with 「Rendered more hooks than
        // during the previous render」 and unmounts the section, so the page goes from
        // 「读取中…」 straight to blank. `client-render.test.js` pins the hook count.

        if (loading) return layout([h('div', { style: { padding: '20px' } }, t('loading'))]);

        if (error !== '') {
          return layout([h('div', { style: { padding: '20px' } },
            h('div', { style: { color: COLOR.danger, fontWeight: 600 } }, error),
            h('div', { style: { color: COLOR.muted, marginTop: '6px', fontSize: '13px' } }, t('unavailableHint')),
            h('button', { onClick: () => void load(), style: { marginTop: '12px' } }, t('retry')))]);
        }

        const connected = status?.connected === true;
        const configured = status?.configured === true;
        const dirty = JSON.stringify(draft) !== JSON.stringify(settings);

        const statusRow = h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '14px' } },
          h('span', {
            style: {
              width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block',
              background: connected ? COLOR.success : configured ? COLOR.warning : COLOR.danger,
            },
          }),
          h('strong', null, connected ? t('connected') : configured ? t('disconnected') : t('notConfigured')),
          h('button', { onClick: () => void load(), style: { marginLeft: 'auto' } }, t('refresh')),
          h('button', {
            onClick: () => void save({}), disabled: busy || !dirty,
            style: { fontWeight: 600 },
          }, busy ? t('saving') : t('save')));

        const scanPanel = scan !== null
          ? h('div', { style: { padding: '14px', border: '1px solid ' + COLOR.border, borderRadius: '8px', marginBottom: '14px', background: COLOR.surface } },
            h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, t('scanTitle')),
            h('div', { style: { color: COLOR.muted, fontSize: '13px', marginBottom: '10px' } }, t('scanHint')),
            h('div', { style: { width: '200px', margin: '0 auto' }, dangerouslySetInnerHTML: { __html: scan.qr } }),
            h('div', { style: { textAlign: 'center', marginTop: '8px', fontSize: '12px', wordBreak: 'break-all' } },
              h('a', { href: scan.url, target: '_blank', rel: 'noreferrer' }, scan.url)),
            h('div', { style: { textAlign: 'center', marginTop: '8px', fontSize: '13px' } }, t('scanWaiting')),
            h('div', { style: { textAlign: 'center', marginTop: '10px' } },
              h('button', { onClick: () => void cancelScan() }, t('scanAgain'))))
          : h('div', { style: { padding: '14px', border: '1px solid ' + COLOR.border, borderRadius: '8px', marginBottom: '14px', background: COLOR.surface } },
            h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, t('scanTitle')),
            h('div', { style: { color: COLOR.muted, fontSize: '13px', marginBottom: '10px' } }, t('scanHint')),
            h('button', {
              onClick: () => void startScan(), disabled: scanBusy,
              style: { padding: '7px 14px', fontWeight: 600 },
            }, scanBusy ? t('scanStarting') : configured ? t('reScan') : t('scanStart')));

        /**
         * Run one live probe.
         *
         * The group probe is started and then polled: it used to block the request for
         * the whole wait with no progress, which is exactly what 「卡住没有任何反应」
         * described.
         */
        const runProbe = async (kind) => {
          setProbeBusy(kind);
          setProbe(null);
          setStages([]);
          try {
            if (kind === 'sweep') {
              const payload = await call('/self-test/sweep', { method: 'POST', headers: WRITE_HEADERS, body: '{}' });
              const data = payload?.data ?? payload ?? {};
              const removed = Array.isArray(data.removed) ? data.removed.length : 0;
              const failed = Array.isArray(data.failed) ? data.failed.length : 0;
              setProbe({ ok: failed === 0, text: t('probeSweepResult') + ' ' + removed + ' / ' + failed });
              return;
            }

            if (kind === 'message') {
              const payload = await call('/self-test/message', {
                method: 'POST',
                headers: WRITE_HEADERS,
                body: JSON.stringify({}),
              });
              const data = payload?.data ?? payload ?? {};
              const ok = data.ok !== false;
              setProbe({
                ok,
                text: ok ? (data.note ?? t('probeSent')) : (data.error ?? t('probeFail')),
                warning: data.warning,
              });
              return;
            }

            // Group probe: start, then poll the stages.
            const started = await call('/self-test/group', {
              method: 'POST',
              headers: WRITE_HEADERS,
              body: JSON.stringify({ waitSeconds: 120, intervalSeconds: 3 }),
            });
            const runId = (started?.data ?? started ?? {}).runId;
            setStages((started?.data ?? started ?? {}).stages ?? []);
            if (!runId) {
              setProbe({ ok: false, text: t('probeFail') });
              return;
            }
            for (let attempt = 0; attempt < 120; attempt += 1) {
              const polled = await call(`/self-test/group?runId=${encodeURIComponent(runId)}`, { headers: { accept: 'application/json' } });
              const data = polled?.data ?? polled ?? {};
              setStages(Array.isArray(data.stages) ? data.stages : []);
              if (data.done === true) {
                setProbe({
                  ok: data.ok !== false,
                  text: data.ok !== false ? t('probeGroupOk') : (data.error ?? t('probeFail')),
                  warning: data.warnings?.[0],
                });
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 1500));
            }
          } catch (cause) {
            setProbe({ ok: false, text: String(cause?.message ?? cause) });
          } finally {
            setProbeBusy('');
          }
        };

        const field = (label, value, onChange, hint) => text(label, value, onChange, hint);
        const check = (label, value, onChange) => toggle(label, value, onChange);
        const num = (label, value, onChange) => number(label, value, onChange);
        const pick = (label, value, options, onChange) => select(label, value, options, onChange);

        const display = draft.display;
        const behaviour = draft.behaviour;
        const quiet = draft.quietHours;

        // Only the legacy settings wrapper repeats the title inside its body; the panel
        // shell already renders it above the scrolling content.
        const loadedHeader = variant === 'settings'
          ? [
            h('h2', { style: { margin: '0 0 4px' } }, t('title')),
            h('p', { style: { color: COLOR.muted, margin: '0 0 14px', fontSize: '13px' } }, t('subtitle')),
          ]
          : [];
        return layout([
          ...loadedHeader,
          statusRow,
          status?.v1Conflict?.suspected === true && h('div', {
            style: { padding: '8px 10px', background: tint(COLOR.warning, 16), border: '1px solid ' + COLOR.warning, borderRadius: '6px', marginBottom: '12px', fontSize: '13px', color: COLOR.text },
          }, t('v1Conflict')),
          notice !== '' && h('div', {
            style: { padding: '8px 10px', background: tint(COLOR.success, 14), borderRadius: '6px', marginBottom: '12px', fontSize: '13px' },
          }, notice),
          scanError !== '' && h('div', {
            style: { padding: '8px 10px', background: tint(COLOR.danger, 14), borderRadius: '6px', marginBottom: '12px', fontSize: '13px' },
          }, `${t('scanFail')}: ${scanError}`),
          scanPanel,
          h('div', { style: { marginBottom: '8px' } },
            h('button', {
              onClick: () => setManualOpen((open) => !open),
              style: { background: 'none', border: 'none', color: COLOR.accent, cursor: 'pointer', padding: 0, fontSize: '13px' },
            }, manualOpen ? t('manualClose') : t('manualOpen'))),
          manualOpen && h('div', { style: { padding: '12px', border: '1px solid ' + COLOR.border, borderRadius: '8px', marginBottom: '14px' } },
            field(t('appId'), appId, setAppId),
            row(t('appSecret'),
              h('input', {
                type: 'password', value: appSecret, placeholder: configured ? '••••••••' : '',
                onChange: (event) => setAppSecret(event.target.value),
                style: { width: '100%', padding: '5px', boxSizing: 'border-box' },
              }), t('secretKeep')),
            h('button', {
              disabled: busy,
              onClick: () => void (async () => {
                setBusy(true);
                try {
                  await call('/config', {
                    method: 'PATCH',
                    headers: WRITE_HEADERS,
                    body: JSON.stringify({ feishu: { appId: appId.trim(), ...(appSecret === '' ? {} : { appSecret }) } }),
                  });
                  setAppSecret('');
                  setNotice(t('saved'));
                  await load();
                } catch (cause) {
                  setNotice(`${t('save')} ✗ ${cause?.message ?? cause}`);
                } finally {
                  setBusy(false);
                }
              })(),
            }, busy ? t('saving') : t('save'))),

          // --- self-test ---
          section(t('secSelfTest'), [
            h('div', { style: { color: COLOR.muted, fontSize: '13px', marginBottom: '8px' } }, t('selfTestHint')),
            // 发一条测试消息：发到与机器人的私聊（v1 的语义），不需要也不允许选群。
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
              h('button', {
                disabled: !configured || probeBusy !== '',
                onClick: () => void runProbe('message'),
              }, probeBusy === 'message' ? t('probeRunning') : t('probeMessage'))),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '12px' } },
              h('button', {
                disabled: !configured || probeBusy !== '',
                onClick: () => void runProbe('group'),
                style: { fontWeight: 600 },
              }, probeBusy === 'group' ? t('probeRunning') : t('probeGroup')),
              h('button', {
                disabled: !configured || probeBusy !== '',
                onClick: () => void runProbe('sweep'),
              }, probeBusy === 'sweep' ? t('probeRunning') : t('probeSweep'))),
            probe !== null && h('div', {
              style: {
                marginTop: '8px', padding: '8px 10px', borderRadius: '6px', fontSize: '13px',
                background: probe.ok ? tint(COLOR.success, 14) : tint(COLOR.danger, 14), whiteSpace: 'pre-wrap',
              },
            },
              h('div', {}, (probe.ok ? t('probeOk') : t('probeFail')) + (probe.text === '' ? '' : ' · ' + probe.text)),
              probe.warning !== undefined && h('div', { style: { marginTop: '4px', color: COLOR.warning } }, probe.warning)),
            stages.length > 0 && h('div', {
              style: { marginTop: '8px', fontSize: '13px', display: 'grid', gap: '4px' },
            }, stages.map((stage) => h('div', { key: stage.name, style: { display: 'flex', gap: '8px' } },
              h('span', { style: { width: '18px' } },
                stage.state === 'ok' ? '✓' : stage.state === 'fail' ? '✗' : stage.state === 'skipped' ? '–' : '…'),
              h('span', { style: { fontWeight: 500 } }, stage.label ?? stage.name),
              h('span', { style: { color: COLOR.muted } }, stage.detail ?? '')))),
          ]),

          // --- display ---
          section(t('secDisplay'), [
            pick(t('displayMode'), display.mode, [
              { value: 'full', label: 'full' }, { value: 'compact', label: 'compact' }, { value: 'quiet', label: 'quiet' },
            ], (value) => edit('display', 'mode', value)),
            pick(t('progressStyle'), display.progressStyle, [
              { value: 'card', label: 'card' }, { value: 'legacy', label: 'legacy' },
            ], (value) => edit('display', 'progressStyle', value)),
            check(t('thinkingMessages'), display.thinkingMessages, (value) => edit('display', 'thinkingMessages', value)),
            check(t('toolMessages'), display.toolMessages, (value) => edit('display', 'toolMessages', value)),
            check(t('mergeText'), display.mergeText, (value) => edit('display', 'mergeText', value)),
            num(t('thinkingMaxLen'), display.thinkingMaxLen, (value) => edit('display', 'thinkingMaxLen', value)),
            num(t('toolMaxLen'), display.toolMaxLen, (value) => edit('display', 'toolMaxLen', value)),
            check(t('streamPreview'), display.streamPreview, (value) => edit('display', 'streamPreview', value)),
            num(t('streamInterval'), display.streamPreviewIntervalMs, (value) => edit('display', 'streamPreviewIntervalMs', value)),
          ]),

          // --- behaviour ---
          section(t('secBehaviour'), [
            check(t('groupOnly'), behaviour.groupOnly, (value) => edit('behaviour', 'groupOnly', value)),
            check(t('groupReplyAll'), behaviour.groupReplyAll, (value) => edit('behaviour', 'groupReplyAll', value)),
            check(t('threadIsolation'), behaviour.threadIsolation, (value) => edit('behaviour', 'threadIsolation', value)),
            check(t('replyToTrigger'), behaviour.replyToTrigger, (value) => edit('behaviour', 'replyToTrigger', value)),
            check(t('replyInThread'), behaviour.replyInThread, (value) => edit('behaviour', 'replyInThread', value)),
            // v1 group_qa. The two hints are shown under the switches because the
            // difference between 「接管桌面话题」 and 「自动建群」 is not obvious.
            check(t('groupQa'), behaviour.groupQa, (value) => edit('behaviour', 'groupQa', value)),
            hint(t('groupQaHint')),
            check(t('takeoverDesktopTopic'), behaviour.takeoverDesktopTopic, (value) => edit('behaviour', 'takeoverDesktopTopic', value)),
            check(t('groupCreate'), behaviour.groupCreate, (value) => edit('behaviour', 'groupCreate', value)),
            hint(t('groupCreateHint')),
            check(t('urgent'), behaviour.urgent, (value) => edit('behaviour', 'urgent', value)),
            check(t('notifyOnComplete'), behaviour.notifyOnComplete, (value) => edit('behaviour', 'notifyOnComplete', value)),
            // v1's reply_footer: the small grey line under a finished answer.
            check(t('replyFooter'), behaviour.replyFooter, (value) => edit('behaviour', 'replyFooter', value)),
            check(t('approvalInFeishu'), behaviour.approvalInFeishu, (value) => edit('behaviour', 'approvalInFeishu', value)),
            check(t('questionInFeishu'), behaviour.questionInFeishu, (value) => edit('behaviour', 'questionInFeishu', value)),
            check(t('bridgeFallback'), behaviour.bridgeFallbackToRecentChat, (value) => edit('behaviour', 'bridgeFallbackToRecentChat', value)),
          ]),

          // --- agent ---
          section(t('secAgent'), [

            pick(t('language'), behaviour.language, [
              { value: 'zh', label: '中文' }, { value: 'en', label: 'English' },
            ], (value) => edit('behaviour', 'language', value)),
            pick(t('logLevel'), behaviour.logLevel, [
              { value: 'error', label: 'error' }, { value: 'warn', label: 'warn' },
              { value: 'info', label: 'info' }, { value: 'debug', label: 'debug' },
            ], (value) => edit('behaviour', 'logLevel', value)),
          ]),

          // --- limits ---
          section(t('secLimits'), [
            num(t('rateMax'), behaviour.rateLimitMaxMessages, (value) => edit('behaviour', 'rateLimitMaxMessages', value)),
            num(t('rateWindow'), behaviour.rateLimitWindowSecs, (value) => edit('behaviour', 'rateLimitWindowSecs', value)),
            num(t('queueDepth'), behaviour.queueMaxDepth, (value) => edit('behaviour', 'queueMaxDepth', value)),
            num(t('maxTurn'), behaviour.maxTurnTimeMins, (value) => edit('behaviour', 'maxTurnTimeMins', value)),
            num(t('idleTimeout'), behaviour.idleTimeoutMins, (value) => edit('behaviour', 'idleTimeoutMins', value)),
            num(t('waitSeconds'), behaviour.waitSeconds, (value) => edit('behaviour', 'waitSeconds', value)),
            num(t('approvalWait'), behaviour.approvalWaitSeconds, (value) => edit('behaviour', 'approvalWaitSeconds', value)),
            num(t('questionWait'), behaviour.questionWaitSeconds, (value) => edit('behaviour', 'questionWaitSeconds', value)),
            num(t('waitReminder'), behaviour.waitReminderSeconds, (value) => edit('behaviour', 'waitReminderSeconds', value)),
            num(t('completionThrottle'), behaviour.completionThrottleSeconds, (value) => edit('behaviour', 'completionThrottleSeconds', value)),
            num(t('completionMin'), behaviour.completionMinSeconds, (value) => edit('behaviour', 'completionMinSeconds', value)),
            num(t('historyMax'), behaviour.historyMaxLen, (value) => edit('behaviour', 'historyMaxLen', value)),
          ]),

          // --- quiet hours ---
          section(t('secQuiet'), [
            check(t('quietEnabled'), quiet.enabled, (value) => edit('quietHours', 'enabled', value)),
            // Rows of native time pickers, unbounded in count. The draft still stores
            // v1's `HH:MM-HH:MM,...` string, so a migrated config round-trips and the
            // host parser stays the single source of truth for what a window means.
            timeRanges(t('weekdayWindows'), splitWindows(quiet.weekdayWindows),
              (ranges) => edit('quietHours', 'weekdayWindows', joinWindows(ranges)), t),
            timeRanges(t('holidayWindows'), splitWindows(quiet.holidayWindows),
              (ranges) => edit('quietHours', 'holidayWindows', joinWindows(ranges)), t),
          ]),

          // --- security ---
          section(t('secSecurity'), [
            row(t('allowFrom'),
              h('textarea', {
                value: (draft.feishu.allowFrom ?? []).join('\n'),
                rows: 3,
                onChange: (event) => setDraft((current) => ({
                  ...current,
                  feishu: { ...current.feishu, allowFrom: event.target.value.split('\n') },
                })),
                style: { width: '100%', padding: '5px', boxSizing: 'border-box', fontFamily: 'monospace', fontSize: '12px' },
              }), t('allowFromHint')),
          ]),

          h('div', { style: { display: 'flex', gap: '8px', marginTop: '6px' } },
            h('button', { onClick: () => void save({}), disabled: busy || !dirty, style: { fontWeight: 600, padding: '7px 16px' } },
              busy ? t('saving') : t('save')),
            h('button', { onClick: () => setDraft(settings), disabled: busy || !dirty }, t('retry')))]);
      };
    }

    /** The sidebar glyph: a chat/connection mark drawn in the host's own foreground color. */
    function PanelIcon({ size } = {}) {
      const edge = Number.isFinite(size) && size > 0 ? size : 16;
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false', style: { display: 'block', flex: 'none' },
      },
        h('path', { d: 'M5.2 5.2h13.6a2.8 2.8 0 0 1 2.8 2.8v6.4a2.8 2.8 0 0 1-2.8 2.8h-5.4L9 20.4v-3.2H5.2A2.8 2.8 0 0 1 2.4 14.4V8a2.8 2.8 0 0 1 2.8-2.8Z' }),
        h('circle', { cx: 9, cy: 11.4, r: 1.1, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 15, cy: 11.4, r: 1.1, fill: 'currentColor', stroke: 'none' }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const disposers = [
            ctx.locale.register('cc-connect-feishu', 'zh', COPY.zh),
            ctx.locale.register('cc-connect-feishu', 'en', COPY.en),
          ];
          return () => { for (const dispose of disposers) dispose(); };
        });
        const t = ctx.locale.bind('cc-connect-feishu');
        const PANEL_ID = 'cc-connect-feishu';
        // DSH 0.3's full panel seat: a main-column page plus its sidebar row. The More
        // menu's customizable-panel controls are present once these three slots exist;
        // the sidebar itself owns pin/unpin, so this plugin registers no extra menu row.
        const PANEL_SLOTS = ['main', 'sidebar.panellist', 'sidebar.panellist.actions'];
        const SettingsPage = createPage(ctx, t, 'settings');
        const PanelPage = createPage(ctx, t, 'panel');
        const declared = new Set();
        let pageDispose;
        let rowDispose;
        let sectionDispose;

        const sync = () => {
          const panelSeat = PANEL_SLOTS.every((name) => declared.has(name));
          if (panelSeat) {
            if (pageDispose === undefined) {
              pageDispose = ctx.slots.register({ name: 'main', key: PANEL_ID }, PanelPage);
            }
            if (rowDispose === undefined) {
              rowDispose = ctx.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 30,
                label: () => t('sidebar.label'),
              }, PanelIcon);
            }
            if (sectionDispose !== undefined) {
              sectionDispose();
              sectionDispose = undefined;
            }
            return;
          }
          if (pageDispose !== undefined) { pageDispose(); pageDispose = undefined; }
          if (rowDispose !== undefined) { rowDispose(); rowDispose = undefined; }
          if (declared.has('settings.section')) {
            // Old DSH (or a composition without the panel seat) keeps the settings page.
            if (sectionDispose === undefined) {
              sectionDispose = ctx.slots.register({
                name: 'settings.section',
                id: PANEL_ID,
                order: 40,
                label: () => t('nav.label'),
              }, SettingsPage);
            }
          } else if (sectionDispose !== undefined) {
            sectionDispose();
            sectionDispose = undefined;
          }
        };

        for (const slot of [...PANEL_SLOTS, 'settings.section']) {
          ctx.slots.inject(slot, () => {
            declared.add(slot);
            sync();
            return () => {
              declared.delete(slot);
              sync();
            };
          });
        }
      },
    };
  },
});
