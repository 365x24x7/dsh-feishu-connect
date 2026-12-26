# dsh-feishu-connect — 在飞书里使用 DeepSeek Harness（v2.2.1）

**简体中文** · [English](README.en.md)

在 DeepSeek Harness（DSH）的「飞书」页配置飞书或 Lark，然后在飞书里向 DSH 会话发消息、回答问题、审批工具调用，并接收过程卡和完成通知。

这是一个纯 DSH 插件。它直接运行在宿主进程里，不需要外部守护进程、计划任务或额外安装的 Node 服务。

> **名称说明**：本仓库的 npm 包名是 `@cc-connect/dsh-feishu`。npm 上另有一个同名的 `dsh-feishu-connect` 项目，与本仓库无关。请不要用 `dsh plugin add dsh-feishu-connect` 安装本仓库，请使用下面的 GitHub 地址或离线安装方式。

## 功能

- **飞书 / Lark 双向会话**：私聊直接发消息，群聊 @机器人；回复收进同一话题，群话题拥有独立的 DSH 会话归属。
- **原生工作台入口**：DSH 左侧栏的「飞书」页集中管理凭证、工作区绑定、过程卡、静默时段、通知和自检。
- **在飞书里回答问题**：审批、提问和计划批准以卡片呈现，按钮或文字都能作答；同一请求在飞书和桌面同时存在，先答的一方生效。
- **真实的权限档位**：`/mode` 使用宿主自己的权限预设，切换后读回确认；`/plan` 使用宿主的计划模式。
- **实时过程卡**：可以显示思考、工具调用和阶段更新，回合结束后保留最终答复。
- **完成通知与静默时段**：可配置任务时长门槛和节流；静默时段内不把桌面发起的审批或提问推到飞书，完成通知不受影响。
- **会话与工作区命令**：查看、切换、新建和归档会话，绑定已有工作区或新目录。

## 安装

在已经安装 DSH 的机器上执行：

```powershell
dsh plugin --profile desktop add github:365x24x7/dsh-feishu-connect
```

网页版把 `desktop` 改为 `web`。安装后重启一次 DSH。

也可以使用仓库内的离线安装脚本。适合不能直接从 GitHub 安装、或需要把目录链接到现有 profile 的环境：

```powershell
node install.mjs
```

脚本会把当前目录作为 bundle 注册到 DSH profile。具体步骤、Windows 与 Linux 路径以及卸载方法见 [INSTALL.md](INSTALL.md)。离线安装不会替你删除现有数据。

> npm 上同名的 `dsh-feishu-connect` 属于其他项目，本仓库没有发布同名 npm 包。等上游或本仓库以后明确提供 npm 安装方式之前，请使用 GitHub 地址。

## 配置飞书应用

1. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，启用机器人。
2. 按需开通权限：`im:message`（收发消息）、`im:chat`（群与话题）、`im:resource`（图片和文件），以及事件订阅 `card.action.trigger`。群聊不 @ 也响应需要敏感权限 `im:message.group_msg`；应用内加急可选。
3. 事件与回调订阅选择**长连接**，不需要公网地址；发布应用的一个版本。
4. 打开 DSH 左侧栏的「飞书」页，填写 App ID 和 App Secret，选择飞书（中国）或 Lark（国际），验证并保存。
5. 在飞书里给机器人发一条消息，或先在「飞书」页运行连通性自检。

权限名称可能随飞书平台调整。以开放平台当前页面和 `/status`、自检结果为准。

## 开始使用

先在 DSH 或飞书里准备一个工作区。没有绑定时，可以这样开始：

```text
/bind                     列出 DSH 已有的工作区
/bind 2                   绑定列表中的第 2 个
/workspace bind D:\work\my-project   绑定一个新目录
/list                     查看会话
/switch 1                 切换到第 1 个会话
```

群里需要 @机器人，私聊直接发送。命令必须单独成为一条消息。

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `/list` · `/switch <编号或 id 前缀>` · `/new [标题]` | 查看、切换、新建会话 |
| `/bind` · `/workspace bind <绝对路径>` · `/workspace show` | 选择或查看工作区 |
| `/mode [read-only\|workspace-write\|danger-full-access]` | 查看或切换权限档位 |
| `/plan [off\|任务]` · `/allow` · `/remind` · `/todo` | 计划模式、白名单、提醒和待办 |
| `/cancel` · `/stop` · `/delete` | 取消回合、停止任务、归档会话 |
| `/quiet` · `/hours` · `/whoami` · `/status` · `/help` | 显示档位、静默时段、身份、状态和帮助 |

`/delete` 使用宿主提供的可恢复归档，不进行不可恢复的硬删除。切换到 `danger-full-access` 会关闭宿主的逐次工具审批，请只在明确需要时使用。

### 审批、提问和计划

- 审批卡提供允许、限定范围内修改、完全权限、本次或本会话免打扰、拒绝等选择。
- 选择题可以点按钮，也可以直接回复文字；多题批次在提交前有汇总确认。
- 计划审批支持批准并选择权限档位，或把文字回复作为修改意见交回模型。
- 回答后卡片会变成结果卡，旧按钮不再可操作。
- 同时有多个待处理请求时，用「1 允许」这种带编号的回复消歧。
- 飞书侧发送失败、超时或被静默时段抑制时，请求仍留在桌面，不会因为飞书不可用而被自动拒绝。

### 通知与静默时段

飞书发起的回合完成后会收到结果通知；桌面发起的回合也可以通知到绑定聊天或最近交互的聊天。通知可以按时长门槛、节流和开关控制。

静默时段只抑制桌面发起的交互卡片，不抑制任务完成通知。具体开关和数值在「飞书」页设置。

## 数据与隐私

- 凭证保存在 `~/.cc-connect-v2/config.json`。Windows 上目录仅当前用户可访问；插件只向浏览器返回「是否已配置」，不返回 App Secret 原文。
- 工作区绑定、群缓存、话题归属和免打扰状态保存在 `~/.cc-connect-v2/state.json`，权限为 `0600`。删除后需要重新绑定。
- 卸载插件不会删除这些文件。「删除全部数据」需要额外确认。
- 连接使用飞书官方的长连接事件通道。插件的网络请求只面向所选区域的飞书开放平台；调试日志可能包含会话 ID 和工作区路径，提交 Issue 前请先脱敏。
- 不要提交配置文件、日志、App Secret、访问令牌或真实会话记录。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 从 cc-connect v1 迁移

如果以前安装过带 Go 守护进程的 cc-connect v1，新版的「飞书」页会识别旧配置并显示导入预览。导入保存到独立目录，不会原地改写旧文件。确认新版正常后，可以在页面中清理旧运行时。

同一应用同时只能有一条长连接，不要让 v1 守护进程和新插件一起运行。详细说明见 [INSTALL.md](INSTALL.md)。

## 兼容性

- 当前发布在 **DSH 0.3.0-rc.5**、Node.js 24.16.0 下验证；更早的 DSH 版本可能没有侧栏面板席位或所需服务，插件会按能力回退或明确提示。
- 源码直接使用 ESM，无第三方运行时依赖，面向 Windows、Linux 和 macOS；当前在 Windows 上验证，CI 覆盖 Windows 与 Ubuntu，macOS 尚未单独实测。
- 更新插件源码后，请重启 DSH 再检查页面或行为；当前版本不依赖客户端构建步骤。

## 开发

```powershell
# 在本仓库根目录运行全部测试
npm test

# 分组运行
npm run test:contract
npm run test:integration
npm run test:unit
```

测试使用 Node 内置测试运行器，不需要安装依赖。CI 在 Windows 和 Ubuntu 上运行同一套检查。当前宿主服务接口和调试入口见 [INSTALL.md](INSTALL.md)。

欢迎提交 Issue 和 Pull Request。开始前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；提交日志、测试证据和隐私边界也写在那里。

## 参考与许可

本仓库的公开目录、发布说明和贡献流程参考了以下项目；仅参考工程组织方式，没有复制它们的业务实现、文案或美术素材：

- [STARDUSTLC666/dsh-slack](https://github.com/STARDUSTLC666/dsh-slack)（MIT）
- [STARDUSTLC666/dsh-email](https://github.com/STARDUSTLC666/dsh-email)（MIT）
- [STARDUSTLC666/dsh-hyperframes](https://github.com/STARDUSTLC666/dsh-hyperframes)（MIT）
- [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的收录规则（目录内容为 CC0-1.0）

完整说明见 [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md)。

本项目使用 [MIT License](LICENSE)。代码和文档中的既有版权及贡献者归属继续保留。
