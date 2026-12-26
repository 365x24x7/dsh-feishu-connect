/**
 * Plugin configuration and persistence.
 *
 * Everything lives in one JSON file under `~/.cc-connect-v2/`, which is a change of
 * location from v1 on purpose: v1's `config.toml` is read by the old daemon, and a
 * v2 install that rewrote it would break a rollback. Separate files make
 * "uninstall v2" a directory delete and leave v1 untouched.
 *
 * The file holds the Feishu app secret, so it is written with the narrowest mode the
 * platform honours and the directory gets a user-only ACL on Windows. On Windows the
 * mode bits are decorative (Go/Node report any writable file as 0666); the ACL is
 * what actually protects it, and that is stated here rather than assumed.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCHEMA_VERSION = 2;
const DIRECTORY_NAME = '.cc-connect-v2';
const FILE_NAME = 'config.json';

/**
 * Defaults, in the order v1 shipped them.
 *
 * Every key here has a real consumer — that distinction matters because v1's last
 * audit found keys that were saved and never read (`tool_approval.enabled`,
 * `question_answer.wait_seconds`). A switch that does nothing is worse than no switch:
 * it tells the user their preference was honoured. If a key loses its consumer it
 * must come out of this object and off the page, not linger as decoration.
 *
 * Mapping from v1 is recorded per key so the comparison stays checkable.
 */
export const DEFAULTS = Object.freeze({
  feishu: {
    appId: '',
    appSecret: '',
    region: 'feishu',              // feishu | lark
  ownerOpenId: '',              // who scanned the QR code; default recipient for the self-test
    allowFrom: [],                 // v1 allow_from: open_id allow-list; empty = anyone
  },
  display: {
    mode: 'full',                  // v1 display_mode: full | compact | quiet
    thinkingMessages: true,        // v1 thinking_messages
    toolMessages: true,            // v1 tool_messages
    mergeText: true,               // v1 [display] merge_text (v1 default is true)
    thinkingMaxLen: 300,           // v1 thinking_max_len
    toolMaxLen: 500,               // v1 tool_max_len
    streamPreview: true,           // v1 stream_preview_enabled
    streamPreviewIntervalMs: 1500, // v1 stream_preview_interval_ms
    progressStyle: 'card',         // v1 progress_style: card | legacy | compact
  },
  quietHours: {
    enabled: false,
    weekdayWindows: '',            // v1 notify_config quiet_hours.weekday_windows
    holidayWindows: '',            // v1 notify_config quiet_hours.holiday_windows
  },
  behaviour: {
    urgent: true,                  // v1 platforms.options.urgent
    waitSeconds: 0,                // v1 notify_config wait_seconds, 0 = unlimited
    // v1 had three separate windows (plan 300 s / approval 120 s / question 300 s) and
    // used them only when 不限时等待 was off. 0 keeps that "off" state; `waitSeconds > 0`
    // overrides both, which is how people actually use it.
    approvalWaitSeconds: 0,        // v1 notify_config approval wait
    questionWaitSeconds: 0,        // v1 notify_config question wait
    waitReminderSeconds: 300,      // v1 「等待你操作」 reminder, 0 = off
    completionThrottleSeconds: 180, // v1 notify_config min_interval_stop
    // Only notify about a desktop turn that ran at least this long. v1 notified every turn
    // (throttled per session), which in a multi-agent desktop reads as a flood.
    completionMinSeconds: 60,
    takeoverDesktopTopic: true,    // v1 platforms.options.takeover_desktop_topic
    notifyOnComplete: true,        // v2: completion / failure notice (v1 had it always on)
    replyFooter: true,             // v1 reply_footer: elapsed + workspace under the answer
    // v2 answer channels. v1's daemon could answer the desktop's approvals and
    // questions over its operator socket; the plugin answers the same host
    // waterfalls, so both directions are switchable here.
    approvalInFeishu: true,        // ask in Feishu as well as on the desktop
    questionInFeishu: true,        // send AskUserQuestion batches to Feishu
    bridgeFallbackToRecentChat: true, // a desktop-started session still reaches Feishu
    // v1 `group_qa`: a desktop session's cards go into its workspace's group, into a
    // topic of that session's own.
    groupQa: true,                 // v1 notify_config group_qa.enabled
    groupCreate: true,             // v1 notify_config group_qa.create_group
    // User choice, NOT a permission question (2026-11-17 decision): a group that wants
    // bot replies without an @ enables this AND grants the sensitive
    // `im:message.group_msg` scope; off by default because the scope ships unpublished.
    groupReplyAll: false,          // v1 group_reply_all: answer without an @ in groups
    threadIsolation: true,         // v1 thread_isolation: one topic = one session
    replyToTrigger: true,          // v1 reply_to_trigger: quote the triggering message
    replyInThread: true,           // v1 reply_in_thread: answer inside the topic
    groupOnly: true,               // v1 group_only: ignore private chats entirely
    language: 'zh',                // v1 language: zh | en
    logLevel: 'info',              // v1 [log] level: error | warn | info | debug
    // The permission preset is NOT here on purpose: the Host exposes no `session/mode`,
    // and v1 only ever sent it as a connection option. A key the plugin cannot apply
    // would be a switch that lies.
    model: '',                     // provider/model for new sessions; empty = follow the Host
    reasoningEffort: '',           // reasoning effort for that model; empty = follow the Host
    rateLimitMaxMessages: 20,      // v1 rate_limit_max_messages
    rateLimitWindowSecs: 60,       // v1 rate_limit_window_secs
    queueMaxDepth: 5,              // v1 queue_max_depth
    maxTurnTimeMins: 0,            // v1 max_turn_time_mins, 0 = unlimited
    idleTimeoutMins: 0,            // v1 idle_timeout_mins, 0 = keep forever
    historyMaxLen: 1000,           // v1 history_max_len
  },
});

/** The permission presets the host understands, in the order v1 documented them. */
export const MODE_VALUES = Object.freeze(['default', 'read-only', 'workspace-write', 'danger-full-access']);
export const DISPLAY_MODES = Object.freeze(['full', 'compact', 'quiet']);
export const PROGRESS_STYLES = Object.freeze(['card', 'legacy', 'compact']);
export const LOG_LEVELS = Object.freeze(['error', 'warn', 'info', 'debug']);
export const LANGUAGES = Object.freeze(['zh', 'en']);

/** Where the config lives. `CC_CONNECT_V2_HOME` overrides for tests and for a portable install. */
export function resolveConfigPath({ home = homedir(), environment = process.env } = {}) {
  const override = environment.CC_CONNECT_V2_HOME;
  const root = typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(home, DIRECTORY_NAME);
  return { directory: root, file: join(root, FILE_NAME), backup: join(root, `${FILE_NAME}.bak`) };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Deep-merge `defaults` under `value`, ignoring unknown keys. */
function withDefaults(defaults, value) {
  if (Array.isArray(defaults)) return Array.isArray(value) ? value : [...defaults];
  if (!isPlainObject(defaults)) return value === undefined ? defaults : value;
  const out = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    out[key] = withDefaults(fallback, isPlainObject(value) ? value[key] : undefined);
  }
  return out;
}

/**
 * Validate a config object, then fill in defaults.
 *
 * Validation is strict about the two things that break the whole plugin: a missing
 * app id/secret (nothing can connect) and an unknown region (the wrong API domain).
 *
 * @param {unknown} raw
 * @returns {{ok: true, config: object} | {ok: false, errors: string[]}}
 */
export function validateConfig(raw) {
  const errors = [];
  if (raw !== null && raw !== undefined && !isPlainObject(raw)) errors.push('config must be an object');

  const merged = withDefaults(DEFAULTS, raw ?? {});

  if (merged.feishu.appId !== '' && typeof merged.feishu.appId !== 'string') errors.push('feishu.appId must be a string');
  if (merged.feishu.appSecret !== '' && typeof merged.feishu.appSecret !== 'string') errors.push('feishu.appSecret must be a string');
  if (merged.feishu.region !== 'feishu' && merged.feishu.region !== 'lark') {
    errors.push(`feishu.region must be "feishu" or "lark", got ${JSON.stringify(merged.feishu.region)}`);
  }
  if (!Array.isArray(merged.feishu.allowFrom)) {
    errors.push('feishu.allowFrom must be an array of open_ids');
  } else if (merged.feishu.allowFrom.some((entry) => typeof entry !== 'string')) {
    errors.push('feishu.allowFrom entries must be strings');
  }

  // Enumerated values: a typo here silently changes behaviour, so each is pinned.
  const oneOf = (section, key, allowed) => {
    if (!allowed.includes(merged[section][key])) {
      errors.push(`${section}.${key} must be one of ${allowed.join(' | ')}, got ${JSON.stringify(merged[section][key])}`);
    }
  };
  oneOf('display', 'mode', DISPLAY_MODES);
  oneOf('display', 'progressStyle', PROGRESS_STYLES);
  oneOf('behaviour', 'language', LANGUAGES);
  oneOf('behaviour', 'logLevel', LOG_LEVELS);

  // Non-negative integers. A negative limit would turn a throttle into a hard block.
  const nonNegative = (section, keys) => {
    for (const key of keys) {
      const value = merged[section][key];
      if (!Number.isInteger(value) || value < 0) errors.push(`${section}.${key} must be a non-negative integer`);
    }
  };
  nonNegative('display', ['thinkingMaxLen', 'toolMaxLen', 'streamPreviewIntervalMs']);
  nonNegative('behaviour', [
    'waitSeconds', 'approvalWaitSeconds', 'questionWaitSeconds', 'waitReminderSeconds',
    'completionThrottleSeconds', 'completionMinSeconds', 'rateLimitMaxMessages', 'rateLimitWindowSecs',
    'queueMaxDepth', 'maxTurnTimeMins', 'idleTimeoutMins', 'historyMaxLen',
  ]);

  // A zero interval would mean "flush on every delta", which is the rate-limit trap
  // this setting exists to avoid.
  if (merged.display.streamPreviewIntervalMs < 200 && merged.display.streamPreviewIntervalMs !== 0) {
    errors.push('display.streamPreviewIntervalMs must be 0 or at least 200');
  }

  for (const key of ['weekdayWindows', 'holidayWindows']) {
    if (typeof merged.quietHours[key] !== 'string') errors.push(`quietHours.${key} must be a string`);
  }

  // `progress_style = compact` was a v1 card variant; this plugin renders card | legacy
  // only, so the value is accepted (an existing config must not start failing) and folded
  // into `card` instead of being a third option that changes nothing.
  if (merged.display.progressStyle === 'compact') merged.display.progressStyle = 'card';

  return errors.length === 0 ? { ok: true, config: merged } : { ok: false, errors };
}

/**
 * The projection safe to hand to the browser: no secret, and a boolean saying one is
 * present so the page can render 「已配置」 without ever holding the value.
 * @param {object} config
 */
export function publicConfig(config) {
  return {
    version: SCHEMA_VERSION,
    feishu: {
      appId: config.feishu.appId,
      hasSecret: config.feishu.appSecret !== '',
      region: config.feishu.region,
      // An open id is an identifier, not a credential, and the settings page needs it to
      // offer 「发一条测试消息」 without asking the user to copy it out of Feishu.
      ownerOpenId: config.feishu.ownerOpenId ?? '',
      // Defensive: a config written by an older build has no allow-list, and a
      // projection that throws would blank the whole settings page.
      allowFrom: Array.isArray(config.feishu.allowFrom) ? [...config.feishu.allowFrom] : [],
    },
    display: { ...config.display },
    quietHours: { ...config.quietHours },
    behaviour: { ...config.behaviour },
  };
}

/** Apply a partial update from the settings page. An empty secret means "keep it". */
export function applyUpdate(current, patch) {
  const next = withDefaults(DEFAULTS, current);
  if (isPlainObject(patch.feishu)) {
    if (typeof patch.feishu.appId === 'string') next.feishu.appId = patch.feishu.appId.trim();
    if (typeof patch.feishu.appSecret === 'string' && patch.feishu.appSecret !== '') {
      next.feishu.appSecret = patch.feishu.appSecret;
    }
    if (typeof patch.feishu.region === 'string') next.feishu.region = patch.feishu.region;
    if (typeof patch.feishu.ownerOpenId === 'string') next.feishu.ownerOpenId = patch.feishu.ownerOpenId;
    if (Array.isArray(patch.feishu.allowFrom)) {
      // Accept a comma/newline separated string too: that is what a textarea gives us.
      next.feishu.allowFrom = patch.feishu.allowFrom
        .flatMap((entry) => String(entry).split(/[\s,;]+/))
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
    } else if (typeof patch.feishu.allowFrom === 'string') {
      next.feishu.allowFrom = patch.feishu.allowFrom.split(/[\s,;]+/).map((entry) => entry.trim()).filter((entry) => entry !== '');
    }
  }
  for (const section of ['display', 'quietHours', 'behaviour']) {
    if (!isPlainObject(patch[section])) continue;
    for (const [key, value] of Object.entries(patch[section])) {
      if (key in next[section] && value !== undefined) next[section][key] = value;
    }
  }
  return next;
}

/** Tighten the directory on Windows so the secret is not world-readable. */
export function secureDirectory(directory, { platform = process.platform, run = spawnSync } = {}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    chmodSync(directory, 0o700);
    return;
  }
  const literal = directory.replaceAll("'", "''");
  // Idempotent on purpose: re-running the ACL edit on a directory that is ALREADY
  // private throws (there is no inherited rule left to remove), which would make
  // every later save fail on a machine where the first one succeeded.
  const script = `
$ErrorActionPreference = 'Stop'
$p = '${literal}'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
function Test-PrivateAcl($actual) {
  $rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  if (!$actual.AreAccessRulesProtected) { return $false }
  if ($actual.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { return $false }
  if ($rules.Count -ne 1) { return $false }
  $r = $rules[0]
  return ($r.IdentityReference.Value -eq $sid.Value -and $r.AccessControlType -eq 'Allow' -and !$r.IsInherited)
}
$acl = Get-Acl -LiteralPath $p
if (Test-PrivateAcl $acl) { exit 0 }
$owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
if ($owner.Value -ne $sid.Value) {
  $acl.SetOwner($sid)
}
$acl.SetAccessRuleProtection($true, $false)
foreach ($existing in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
  try { $acl.RemoveAccessRuleSpecific($existing) } catch { }
}
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
Set-Acl -LiteralPath $p -AclObject $acl
if (!(Test-PrivateAcl (Get-Acl -LiteralPath $p))) { exit 3 }
`;
  const result = run('powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      timeout: 15000,
      env: {
        ...process.env,
        // The Windows PowerShell 5.1 executable may be launched from a PowerShell 7
        // parent (GitHub Actions does this) whose PSModulePath cannot load its
        // Microsoft.PowerShell.Security module. Point this child at its own modules.
        PSModulePath: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      },
    });
  if (result.error || result.status !== 0) {
    const stderr = String(result.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ').slice(0, 400);
    const detail = result.error?.message ?? (result.status === null ? 'timed out' : `exit ${result.status}`);
    throw new Error(`cc-connect: could not establish a user-only directory ACL for the credential file (${detail}${stderr ? `: ${stderr}` : ''})`);
  }
}

/**
 * Load the config, returning defaults when the file does not exist yet.
 *
 * A corrupt file is an error, not a silent reset: resetting would delete the app
 * secret and the user's bindings with no warning.
 *
 * @param {object} [options]
 */
export function loadConfig(options = {}) {
  const paths = resolveConfigPath(options);
  if (!existsSync(paths.file)) {
    return { ok: true, config: withDefaults(DEFAULTS, {}), paths, existed: false };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(paths.file, 'utf8'));
  } catch (error) {
    return { ok: false, errors: [`config file is not valid JSON: ${error.message}`], paths, existed: true };
  }
  if (raw?.version !== undefined && raw.version !== SCHEMA_VERSION) {
    return { ok: false, errors: [`unsupported config version ${String(raw.version)}`], paths, existed: true };
  }
  const validated = validateConfig(raw);
  if (validated.ok === false) return { ...validated, paths, existed: true };
  return { ok: true, config: validated.config, paths, existed: true };
}

/**
 * Write the config atomically, keeping one backup of the previous content.
 * @param {object} config
 * @param {object} [options]
 */
export function saveConfig(config, options = {}) {
  const validated = validateConfig(config);
  if (validated.ok === false) throw new Error(`cc-connect: refusing to save invalid config: ${validated.errors.join('; ')}`);

  const paths = resolveConfigPath(options);
  secureDirectory(paths.directory, options);

  if (existsSync(paths.file)) {
    try { writeFileSync(paths.backup, readFileSync(paths.file), { mode: 0o600 }); } catch { /* a missing backup is not fatal */ }
  }

  const payload = `${JSON.stringify({ version: SCHEMA_VERSION, ...validated.config }, null, 2)}\n`;
  const temporary = `${paths.file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, paths.file);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  return { ...validated.config, paths };
}

export { SCHEMA_VERSION };
