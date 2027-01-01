# 验证记录

本页区分自动化结果、宿主加载检查和真实飞书环境验收。没有跑过的项目会明确标为未验证。

## 2026-12-26 — 1.0.0 首次公开发布

### 本地自动化

- 环境：Windows、Node.js 24.16.0、npm 11.13.0，DSH 0.3.0-rc.5。
- 从新仓库根目录执行 `npm test`：**827 项测试，827 通过，0 失败**。
- 执行 `node scripts/verify-package.mjs`：通过。npm tarball 共 43 个文件、212,100 字节，包含 `src/`、`cordis.patch.yml`、`README.md`、`LICENSE` 和包清单；不含测试、GitHub 模板、文档源码、日志或本地配置。
- 初次搬运时发现 `test/contract/qr-golden.test.js` 引用了旧 monorepo 的 `build/qr-golden.json`。现在参考数据保存在仓库内 `test/fixtures/qr-golden.json`，与原始文件 SHA-256 相同；修复后 17 项二维码测试和全套测试通过。
- 首次 GitHub Actions 运行在全新检出中暴露了两个本地已有目录掩盖的问题：结构测试要求两个不会进入 Git 的空目录；Windows 运行器从 PowerShell 7 启动 Windows PowerShell 5.1 后，`Get-Acl` 找不到自己的安全模块。已删除不存在的空目录要求，并在 ACL 子进程中限定 Windows PowerShell 5.1 的模块目录；相关修复由 CI 重新验证。
- **GitHub Actions**：CI 在 `ubuntu-latest` 与 `windows-latest` 的 Node 24 上都通过。后续仅修改文档时 CI 会再次运行，以分支保护结果为准。
- 用独立的 `%TEMP%\dsh-feishu-connect-smoke` DSH_HOME 和 `smoke` profile 运行 `dsh plugin --profile smoke add D:\work\dsh-feishu-connect`：安装成功，profile 的 bundles 加入 `@cc-connect/dsh-feishu`。`dsh --profile smoke --dump-config` 解析出 `id: cc-connect-feishu`、`name: '@cc-connect/dsh-feishu'`，没有改动正在使用的 desktop profile 或凭据目录。

自动化套件使用本地夹具和模拟接口。它证明了代码路径和协议处理，不代表已经用真实飞书租户、真实用户身份和线上卡片回调做过完整验收。

### 尚未验收

- 用新建的飞书应用完成扫码或手动授权、长连接事件、按钮回调、审批、计划批准和完成通知的端到端操作。
- 在全新 DSH profile 中从 GitHub URL 远程安装（本次用本地新仓库路径安装）；真实桌面页面交互。
- macOS 实机运行；GitHub Actions 只覆盖配置的操作系统。
- npm 发布或 DSH 插件市场收录；本版本不包含这两项操作。

## 2026-12-29 — 真实飞书 / DSH 会话交互回归

### 已实机验证

- 环境：Windows、DSH Desktop 0.3.0-rc.5、真实飞书企业自建应用与测试群。DSH「飞书」页显示已连接；「发一条测试消息」返回读回成功；「建群验证」完成建群、收到群内 @ 消息、机器人在群内回复并读回、解散临时群；「清理临时群」返回通过。
- 飞书测试群：顶部新消息创建独立话题与 DSH 会话，进度卡完成并送达最终答复；话题内继续发消息沿用同一会话；`/new` 后下一条消息创建另一会话；`/name` 重命名并用 `/current` 读回；`/switch` 按标题切换回旧会话；`/delete` 打开归档选择器、确认卡、点击「确认归档」成功移出可恢复会话。
- 已执行并核对回执：`/help`、`/config`、`/version`、`/whoami`、`/status`、`/hours`、`/dir`、`/current`、`/todo`、`/mode`、`/model`、`/reasoning`、`/list`、`/bind`、`/workspace`、`/search`、`/history`、`/allow`、`/quiet`（切换后恢复 full）、`/plan off`、`/goal`、`/feedback`、`/reminders`、`/remind`、`/new`、`/name`、`/switch`、`/delete`。
- 其中 `/search` 返回 DSH 部署关闭了会话查询索引的明确错误；`/goal` 返回当前未设置目标，`/feedback` 无正文返回用法提示，属于宿主预期行为。

### 本轮发现并修复

- `/model` 与 `/reasoning` 报 `session/modelCatalog` 不存在。模型目录实际来自 Host 的 `modelController.catalog()`；现在通过 `model/catalog` 命名空间调用。
- `/history` 返回「这个会话还没有消息」。原请求使用已弃用的 `session/page` 且带 `throughSeq: -1`，真实分页切片为空；现在调用 `session/events` 并省略 `throughSeq`，以读取最新消息页。
- `/remind`、`/reminders` 报宿主不认识 `/schedule_create`、`/schedule_list`。DSH 只提供 `schedule_*` 模型工具及 `schedule` 服务，不存在这些斜杠命令；现在由 `createHostBridge` 直接调用 `schedule.catalog()` 与 `schedule.create()`，以当前会话为投递目标，且列表只返回当前会话相关提醒。
- 保留同一分支先前未提交的修复：`/switch` 写入后在重启时保留显式选择；旧状态里工作区 `path` 为空时从 DSH 工作区注册表修复并在创建会话、`/dir`、`/status` 中使用真实目录。

### 自动化回归

- 标准模式下执行 `npm test`：**885 项测试，885 通过，0 失败**。
- `node scripts/verify-package.mjs`：通过，包清单 43 个文件、233,167 字节。
- 新增宿主契约测试覆盖 `modelController.catalog()`、`session/events` 分页参数、`schedule.catalog()` / `schedule.create()`，以及提醒命令解析与当前会话过滤。

### 生效说明

本轮实机验证时，运行中的 DSH Desktop 仍加载修复前已导入的 ESM 模块；源码修改后需要完全重启 DSH 才会生效。上述修复后的新契约已由标准自动化套件及对已安装 DSH 0.3.0-rc.5 源码/服务契约的只读核对验证，尚未在重启后的同一飞书应用上复测。

## 2027-01-01 — 1.0.1 发布验证

- 将 `package.json`、宿主版本常量、`/version` 与 `/status` 卡片、README 标题及对应契约测试统一为 **1.0.1**。
- 标准模式执行 `npm test`：**885 项测试，885 通过，0 失败**。
- `node scripts/verify-release.mjs v1.0.1`：通过，标签与 `package.json`、`CHANGELOG.md` 一致。
- `node scripts/verify-package.mjs`：通过；`CHANGELOG.md` 已记录自 1.0.0 以来的交互、卡片、会话路由和宿主契约修复。
