/**
 * Feishu command parsing.
 *
 * v1 accepted these through ad-hoc substring checks scattered through the engine,
 * which is how `/switch` once matched inside a longer sentence. Parsing is a pure
 * function here: the caller gets a structured intent or a reason it was rejected,
 * and unknown text simply is not a command.
 *
 * Commands are matched only at the start of the message (after the bot mention has
 * been stripped), because a user discussing `/list` in prose must not trigger it.
 */

export const COMMANDS = Object.freeze([
  'list', 'switch', 'current', 'new', 'mode', 'plan', 'goal', 'feedback', 'workspace', 'bind', 'unbind', 'cancel', 'stop',
  'help', 'whoami', 'version', 'quiet', 'hours', 'history', 'delete', 'archive',
  'model', 'reasoning', 'name', 'search', 'dir', 'status', 'config', 'lang', 'allow',
  'remind', 'reminders', 'todo',
]);

export const MODES = Object.freeze(['default', 'read-only', 'workspace-write', 'danger-full-access']);

/** Strip a leading `@bot` mention so `/list` works in a group. */
export function stripMention(text) {
  return String(text ?? '').replace(/^\s*(?:<at[^>]*>[^<]*<\/at>|@\S+)\s*/, '');
}

/**
 * Parse one inbound message.
 *
 * @param {string} raw
 * @returns {{isCommand: false, text: string}
 *          | {isCommand: true, name: string, args: string[], raw: string}
 *          | {isCommand: true, error: string, raw: string}}
 */
export function parseCommand(raw) {
  const text = stripMention(raw).trim();
  if (!text.startsWith('/')) return { isCommand: false, text: String(raw ?? '') };

  const [head, ...rest] = text.slice(1).split(/\s+/);
  const name = (head ?? '').toLowerCase();
  if (name === '') return { isCommand: true, error: 'empty command', raw: text };
  if (!COMMANDS.includes(name)) {
    return { isCommand: true, error: `unknown command /${name}`, raw: text };
  }
  return { isCommand: true, name, args: rest.filter((part) => part !== ''), raw: text };
}

/**
 * Validate `/mode <level>`.
 *
 * v1 accepted only the three DSH permission levels; `plan` is a separate command
 * because plan mode is orthogonal to the permission preset.
 *
 * @param {string[]} args
 */
export function parseMode(args) {
  if (args.length !== 1) {
    return { ok: false, error: `用法：/mode ${MODES.join(' | ')}` };
  }
  const mode = args[0].toLowerCase();
  if (!MODES.includes(mode)) {
    return { ok: false, error: `未知档位 ${args[0]}；可选 ${MODES.join(' / ')}` };
  }
  return { ok: true, mode };
}

/**
 * Validate `/workspace bind <path>` and `/workspace route <path>`.
 * @param {string[]} args
 */
export function parseWorkspace(args) {
  const action = (args[0] ?? '').toLowerCase();
  if (action === '' || action === 'show') return { ok: true, action: 'show' };
  if (action !== 'bind' && action !== 'route') {
    return { ok: false, error: '用法：/workspace [bind|route] <绝对路径>' };
  }
  const path = args.slice(1).join(' ').trim();
  if (path === '') return { ok: false, error: `/workspace ${action} 需要一个绝对路径` };
  return { ok: true, action, path };
}

/**
 * Resolve `/model <序号 | provider/model | 唯一前缀>` against the model catalog.
 *
 * An ambiguous prefix is refused, same rule as `/switch`: silently picking one of two
 * similarly named models is how a user ends up debugging a model they did not choose.
 *
 * @param {string[]} args
 * @param {{provider: string, model: string, label?: string, efforts?: string[]}[]} catalog
 * @returns {{ok: true, selection: {provider: string, model: string, efforts: string[]}} | {ok: false, error: string}}
 */
export function parseModelSwitch(args, catalog) {
  const list = Array.isArray(catalog) ? catalog : [];
  if (list.length === 0) return { ok: false, error: '宿主没有返回模型目录，暂时无法切换模型。' };
  // v1 accepted `/model switch <n>` and `/model <n>` alike (`parseModelSwitchArgs`); the
  // keyword is dropped here so the rest of the parser has one shape to handle.
  const words = Array.isArray(args) ? args.filter((word) => word !== '') : [];
  const normalized = words.length >= 2 && words[0].toLowerCase() === 'switch' ? words.slice(1) : words;
  if (normalized.length !== 1) return { ok: false, error: '用法：/model <序号 或 provider/model>' };

  const target = normalized[0];
  const index = Number(target);
  if (Number.isInteger(index) && String(index) === target) {
    if (index < 1 || index > list.length) {
      return { ok: false, error: `序号 ${index} 超出范围（1-${list.length}）` };
    }
    const chosen = list[index - 1];
    return { ok: true, selection: { provider: chosen.provider, model: chosen.model, efforts: chosen.efforts ?? [] } };
  }

  const full = list.filter((entry) => `${entry.provider}/${entry.model}` === target);
  if (full.length === 1) {
    return { ok: true, selection: { provider: full[0].provider, model: full[0].model, efforts: full[0].efforts ?? [] } };
  }
  if (full.length > 1) {
    return { ok: false, error: `${target} 匹配到多个模型，请写得更具体` };
  }

  // Unqualified id, matched against the model part only — that is what people type.
  const bare = list.filter((entry) => entry.model === target);
  if (bare.length === 1) {
    return { ok: true, selection: { provider: bare[0].provider, model: bare[0].model, efforts: bare[0].efforts ?? [] } };
  }
  if (bare.length > 1) {
    return { ok: false, error: `${target} 在多个 provider 下都有，请写成 provider/model` };
  }

  const prefix = list.filter((entry) => entry.model.startsWith(target));
  if (prefix.length === 0) return { ok: false, error: `没有找到模型 ${target}` };
  if (prefix.length > 1) return { ok: false, error: `${target} 匹配到 ${prefix.length} 个模型，请写得更长一些` };
  return { ok: true, selection: { provider: prefix[0].provider, model: prefix[0].model, efforts: prefix[0].efforts ?? [] } };
}

/**
 * Resolve `/reasoning <档位>` against the efforts the current model advertises.
 *
 * @param {string[]} args
 * @param {string[]} efforts
 * @returns {{ok: true, effort: string} | {ok: false, error: string}}
 */
export function parseReasoning(args, efforts) {
  const list = Array.isArray(efforts) ? efforts : [];
  if (list.length === 0) return { ok: false, error: '当前模型没有可选的思考档位。' };
  if (args.length !== 1) return { ok: false, error: `用法：/reasoning <${list.join('|')}>` };
  const target = args[0];
  const index = Number(target);
  if (Number.isInteger(index) && String(index) === target) {
    if (index < 1 || index > list.length) return { ok: false, error: `序号 ${index} 超出范围（1-${list.length}）` };
    return { ok: true, effort: list[index - 1] };
  }
  if (!list.includes(target)) return { ok: false, error: `档位 ${target} 不存在，可选：${list.join(' / ')}` };
  return { ok: true, effort: target };
}

/**
 * Resolve `/remind <delay> <task>` against the Host's structured Schedule API.
 *
 * DSH exposes reminders as model tools (`schedule_create` etc.) backed by the
 * `schedule` service; it does not install slash commands named `/schedule_create`
 * or `/schedule_list`. The Feishu command therefore builds the typed request
 * itself. This parser deliberately supports the relative delays the help text
 * promises instead of guessing at arbitrary natural-language dates.
 *
 * @param {string|string[]} input command arguments or the joined tail
 * @returns {{ok: true, afterSeconds: number, task: string} | {ok: false, error: string}}
 */
export function parseReminder(input) {
  const text = (Array.isArray(input) ? input.join(' ') : String(input ?? '')).trim().replace(/\s+/g, ' ');
  const usage = '用法：/remind <时间与事项>，例如 /remind 10分钟后 喝水。支持秒、分钟、小时、天、周（如 30秒后、2小时后、1天后）。';
  if (text === '') return { ok: false, error: usage };
  const matched = text.match(/^(\d+)\s*(秒|秒钟|分钟|分|小时|钟头|时|天|日|周|星期)\s*(?:后|之后|以后)\s*(.*)$/);
  if (matched === null) return { ok: false, error: `没看懂提醒时间。${usage}` };
  const amount = Number(matched[1]);
  const factors = {
    秒: 1, 秒钟: 1,
    分钟: 60, 分: 60,
    小时: 3600, 钟头: 3600, 时: 3600,
    天: 86400, 日: 86400,
    周: 604800, 星期: 604800,
  };
  const afterSeconds = amount * factors[matched[2]];
  if (!Number.isSafeInteger(afterSeconds) || afterSeconds <= 0) {
    return { ok: false, error: '提醒时间必须是大于 0 的整数，并且不能超出可表示的范围。' };
  }
  const task = matched[3].trim().replace(/^(?:请\s*)?(?:提醒我|提醒一下|提醒)\s*/, '').trim();
  if (task === '') return { ok: false, error: `缺少提醒事项。${usage}` };
  return { ok: true, afterSeconds, task };
}

/** Render the `/model` listing, marking the current selection. */
export function formatModelList(catalog, current = null) {
  const list = Array.isArray(catalog) ? catalog : [];
  if (list.length === 0) return '宿主没有返回模型目录。';
  const rows = list.map((entry, index) => {
    const name = `${entry.provider}/${entry.model}`;
    const mark = current !== null && current.provider === entry.provider && current.model === entry.model ? ' ← 当前' : '';
    const label = entry.label !== undefined && entry.label !== entry.model ? `（${entry.label}）` : '';
    return `${index + 1}. ${name}${label}${mark}`;
  });
  return [`共 ${list.length} 个模型，/model <序号> 切换：`, ...rows].join('\n');
}

/**
 * Resolve `/switch <n>` against the current listing.
 *
 * Accepts a 1-based index or an id prefix. An ambiguous prefix is refused rather
 * than resolved to whichever entry happened to come first — switching to the wrong
 * session mid-task is destructive.
 *
 * @param {string[]} args
 * @param {{id: string}[]} sessions
 * @returns {{ok: true, id: string} | {ok: false, error: string}}
 */
export function parseSwitch(args, sessions) {
  if (args.length !== 1) return { ok: false, error: '用法：/switch <序号 或 id 前缀>' };
  const target = args[0];
  const list = Array.isArray(sessions) ? sessions : [];

  const index = Number(target);
  if (Number.isInteger(index) && String(index) === target) {
    if (index < 1 || index > list.length) {
      return { ok: false, error: `序号 ${index} 超出范围（1-${list.length}）` };
    }
    return { ok: true, id: list[index - 1].id };
  }

  // v1's order (matchSession): index → exact name → id prefix. The name is what the user
  // sees in `/list`, so typing it must work; an exact title beats a shorter id prefix.
  const wanted = target.toLowerCase();
  const byName = list.filter((session) => (session.title ?? '').trim().toLowerCase() === wanted && (session.title ?? '').trim() !== '');
  if (byName.length === 1) return { ok: true, id: byName[0].id };
  if (byName.length > 1) {
    const names = byName.map((session) => `${session.id.slice(0, 8)}…`).join('、');
    return { ok: false, error: `有 ${byName.length} 个会话都叫「${target}」（${names}），请改用 /switch <序号>` };
  }

  const matches = list.filter((session) => session.id.startsWith(target));
  if (matches.length === 0) {
    return { ok: false, error: `没有匹配「${target}」的会话：可以填序号、标题或 id 前缀` };
  }
  if (matches.length > 1) return { ok: false, error: `${target} 匹配到 ${matches.length} 个会话，请写得更长一些` };
  return { ok: true, id: matches[0].id };
}

/**
 * Render the `/list` reply.
 *
 * Long ids are shortened to the shortest unambiguous prefix so a person can type
 * `/switch <prefix>` from what they see.
 *
 * @param {{id: string, title?: string, workspace?: string, blank?: boolean}[]} sessions
 * @param {object} [options]
 * @param {string} [options.empty] message when the list is empty
 */
export function formatSessionList(sessions, options = {}) {
  const list = (Array.isArray(sessions) ? sessions : []).filter((session) => session.blank !== true);
  if (list.length === 0) return options.empty ?? '当前没有会话。发一条消息即可新建。';

  const rows = list.map((session, index) => {
    const title = (session.title ?? '').trim() || '(无标题)';
    const workspace = session.workspace ? `${session.workspace} · ` : '';
    return `${index + 1}. ${workspace}${title}  \`${shortId(session.id, list)}\``;
  });
  return [`共 ${list.length} 个会话，/switch <序号> 切换：`, ...rows].join('\n');
}

/** Shortest prefix of `id` that no other id in `all` shares. */
export function shortId(id, all) {
  const others = all.map((session) => session.id).filter((other) => other !== id);
  for (let length = 8; length < id.length; length += 1) {
    const prefix = id.slice(0, length);
    if (!others.some((other) => other.startsWith(prefix))) return prefix;
  }
  return id;
}

/** Help text, kept in one place so it cannot drift from COMMANDS. */
export function helpText() {
  return [
    '可用命令：',
    '/list — 列出会话',
    '/switch <序号|id前缀> — 接管某个会话（不需要先绑定工作区）',
    '/current — 查看当前会话',
    '/dir — 查看当前会话目录',
    '/new — 新建会话',
    '/model — 列出模型；/model <序号|provider/model> 切换当前会话的模型',
    '/reasoning — 列出思考档；/reasoning <档位> 切换',
    '/name <标题> — 重命名当前会话',
    '/search <关键词> — 搜索会话内容',
    '/bind [序号|目录] — 绑定本群的工作区（不带参数列出可选工作区）',
    '/workspace — 同 /bind，查看当前绑定',
    '/unbind — 解除本群的工作区绑定',
    '/cancel — 取消当前回合',
    '/status — 连接与运行状态',
    '/config — 查看当前关键配置与运行开关',
    '/lang <zh|en> — 卡片语言',
    '/allow · /allow me · /allow remove <open_id> — 查看/加入/移除白名单',
    '/quiet [full|compact|quiet] — 显示档位（不带参数循环切换）',
    '/hours — 查看静默时段状态',
    '/history [条数] — 最近几条消息',
    '/delete · /archive — 选择会话归档（可在 DSH 桌面里恢复）',
    '/whoami — 查看你的 open_id',
    '/version — 版本信息',
    '',
    '/mode [read-only|workspace-write|danger-full-access] — 权限档位（真实切换，读回确认）',
    '/plan [off|消息] — 进入/退出计划模式（计划的批准在飞书里也能点）',
    '/goal [目标|pause|resume|complete] — 查看/创建/管理当前会话的长期目标',
    '/feedback <意见> — 向 DSH 提交会话反馈',
    '/remind <时间与事项> — 创建提醒（如 /remind 10分钟后 喝水）；/reminders 查看',
    '/todo — 查看当前会话的模型待办清单',
    '',
    '以下 v1 命令没有直接、安全的等价入口，本插件不提供：',
    '/provider /memory /tts /shell /alias /skills',
    '  /provider 的模型/提供方切换请用 /model provider/model；密钥仍由 DSH 配置管理',
    '/doctor 已由左侧栏「飞书」页的「连通性自检」取代',
  ].join('\n');
}
