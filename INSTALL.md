# 安装 dsh-feishu-connect

本插件（`@cc-connect/dsh-feishu`）可以从 GitHub 安装，也可以离线注册到 DSH 桌面或网页 profile。整包**零第三方运行时依赖**，不需要 `npm install`，不需要 Go 守护进程，也不需要计划任务。

在线安装时先打开 DSH 并执行：

```powershell
dsh plugin --profile desktop add github:365x24x7/dsh-feishu-connect
```

网页版把 `desktop` 换成 `web`，安装后重启 DSH。npm 上另有一个无关的 `dsh-feishu-connect` 包，请不要用那个名字安装本仓库。下面的步骤用于离线安装、目录链接和排障。

---

## 一、前提条件

1. 目标电脑已经安装 **DSH 桌面端**，并且**至少打开过一次**（首次启动会初始化桌面 profile 目录）：
   - Windows：`%USERPROFILE%\.dsh\profiles\desktop\package.json`
   - Linux / macOS：`~/.dsh/profiles/desktop/package.json`
   （如设置了环境变量 `DSH_HOME`，则在 `$DSH_HOME/profiles/desktop`。）
2. 目标电脑可以运行 **Node.js ≥ 18**（终端输入 `node -v` 验证）。
   - 如果系统没单独装 Node，可直接用 DSH 桌面自带的 Node 可执行文件调用 `install.mjs`。

---

## 二、把插件目录拷到目标电脑

把本仓库整个文件夹打包（zip / U 盘 / `scp` 等任意方式）复制到目标电脑的**稳定目录**，例如：

- Windows：`D:\dsh-plugins\dsh-feishu-connect`
- Linux / macOS：`~/dsh-plugins/dsh-feishu-connect`

> ⚠️ **注意两件事**
> 1. **不要放到 `.dsh\profiles\desktop` 里面**，放到独立目录即可，装完不要移动或删除这个目录（Windows 用 Junction / Linux·macOS 用软链接指向它）。
> 2. **绝对不要把旧电脑的 `%USERPROFILE%\.cc-connect-v2\config.json` 拷到新电脑！**
>    - 该文件里存的是旧电脑的飞书 **App Secret**；
>    - 更关键的是：**一个飞书应用同时只能被一条长连接占用**，两台电脑共用同一个飞书应用会互相抢事件，表现为点击按钮无反应、消息时有时无。每台电脑必须用**独立的飞书应用**。

---

## 三、注册插件到 DSH

在目标电脑打开终端，进入拷贝好的 `dsh-feishu-connect` 目录，执行：

```bash
node install.mjs
```

正常会看到类似输出：

```text
cc-connect v2 installed as a bundle in C:\Users\<你的用户名>\.dsh\profiles\desktop
  manifest updated : true
  package linked   : true
  legacy insert    : none
  v1 plugins       : none
Restart DSH Desktop to load it. The Feishu page will then appear in the sidebar.
Activation trace: C:\Users\<你的用户名>\.cc-connect-v2\last-activation.log
```

说明：
- Windows 下使用目录联接（Junction），**不需要管理员权限**；Linux / macOS 使用软链接。
- 重复执行 `node install.mjs` 是幂等的，不会产生重复项。
- 如果目标电脑自定义了 DSH 目录，可用参数指定：
  - `node install.mjs --profile-dir "E:\custom\profiles\desktop"`
  - 或设置环境变量 `DSH_HOME` 后直接跑 `node install.mjs`。
- 卸载：`node install.mjs --uninstall`（随后重启 DSH 桌面即可；配置目录 `~/.cc-connect-v2/` 默认保留）。

如果报错 `is not an initialized DSH profile`，说明 DSH 桌面还没打开过一次，先启动一次 DSH 桌面再重跑 `node install.mjs`。

---

## 四、重启 DSH 桌面

**完全退出并重新打开 DSH 桌面端**（不要只刷新页面）。

打开后点左侧栏的 **飞书** 图标，能看到插件配置页即表示加载成功。（DSH 0.3.0 起是左侧栏面板；缺少该面板席位的旧版才回退到 **设置 → 飞书连接**。）

---

## 五、在飞书侧准备应用（每台电脑独立一个）

有两种方式，推荐方式 A（最省事）：

### 方式 A：扫码自动创建（推荐）

1. 在 DSH 左侧栏的 **飞书** 页点「扫码连接」。
2. 用手机飞书 App 扫码授权，自动创建并绑定机器人，App ID / App Secret 会直接写进本机 `~/.cc-connect-v2/config.json` 并自动连接。

### 方式 B：在飞书开放平台手动创建应用

1. 登录 [飞书开放平台](https://open.feishu.cn/) → 开发者后台 → **创建企业自建应用**（给这台电脑起个好区分的名字，例如 `DSH-办公室` / `DSH-笔记本`）。
2. 左侧 **添加应用能力 → 机器人**，开启机器人。
3. 左侧 **权限管理**，开通以下权限：

| 权限 | 必填 | 用途 |
|---|---|---|
| `im:message` | 是 | 收发消息 |
| `im:chat` | 是 | 创建与管理工作区群 / 话题 |
| `im:resource` | 是 | 接收图片、上传计划 `.md` 附件 |
| `im:message.group_msg` | 可选 | 群里不 `@机器人` 也能收到消息（敏感权限，需发布版本并经管理员审批；默认关闭，平时 `@机器人` 即可） |
| `im:message.p2p_msg:readonly` / `im:message:readonly` | 推荐 | 连通性自检读回校验 |
| 加急（`im:message.urgent`） | 可选 | 审批/提问卡片送达后应用内加急（未开通会自动降级，不影响发卡） |

4. 左侧 **事件与回调**（**关键，漏配则按钮点不动**）：
   - **事件配置 → 订阅方式**：选 **使用长连接接收事件**（无需公网域名）。
   - 添加事件：**接收消息 `im.message.receive_v1`**。
   - **回调配置 → 订阅方式**：选 **使用长连接接收回调**。
   - 添加回调：**卡片回传交互 `card.action.trigger`**。
   > 注意：保存长连接订阅前，需要先在 DSH 里填好凭证让插件连上一次（飞书要求至少有一条在线长连接才能保存长连接订阅）。
5. 左侧 **版本管理与发布** → 创建版本并发布，使新权限与事件生效。
6. 复制「凭证与基础信息」里的 **App ID** 和 **App Secret**，回到 DSH 左侧栏的 **飞书** 页 → 点「已经有飞书应用？手动填写」→ 粘贴并保存。

---

## 六、连通性自检与首次绑定

1. 在左侧栏 **飞书** 页确认顶部状态灯变绿并显示 **已连接**。
2. 依次运行页面上的两项自检：
   - **发一条测试消息**：会发到你和机器人的私聊，确认能发能收。
   - **建群验证**：自动建临时群、你在群里 `@机器人` 说一句话、验证收件后再自动解散。
3. 正式使用：
   - 建一个飞书群并把机器人拉进去（或者直接让桌面会话触发审批，开启「自动建群」时会自动为工作区建群）。
   - 在群里发送 `/bind` 查看 DSH 工作区列表，再发 `/bind <序号>`（或 `/bind <绝对路径>`）绑定目录。
   - 发消息或 `@机器人` 即可远程对话；桌面触发审批/提问时，飞书卡片按钮与桌面弹窗竞争应答，谁先答用谁。

---

## 七、后续升级插件

当本机有新版本时：

1. 把新的仓库文件覆盖到目标电脑的原目录（不要改路径，也不用删 `~/.cc-connect-v2/`）。
2. **完全重启 DSH 桌面端**使新版生效（宿主只会重估入口模块，被 import 过的文件和客户端页面都必须重启桌面才会加载新字节）。

---

## 八、排障速查

| 现象 | 排查方式 |
|---|---|
| 左侧栏没有「飞书」或页面打开是空白 | 1. 确认已重启 DSH；2. 检查 `%USERPROFILE%\.cc-connect-v2\last-activation.log` 是否有 `apply-completed`；3. 浏览器访问 `http://127.0.0.1:<DSH端口>/cc-connect-api/client-probe` 查看组合与语法状态；旧版 DSH 没有侧栏面板席位时回退到设置页。 |
| 卡片按钮点了没有任何反应 | 1. 聊天里发 `/status`，看「卡片回调」行；2. 确认飞书开放平台【回调配置】已订阅长连接 `card.action.trigger` 并发布版本；3. 确认**没有旧版 v1 `cc-connect.exe` 守护进程或其他电脑**同时连着同一个 App ID（若本机检测到 v1 冲突，「飞书」页和 `/status` 会直接给出警告）；4. 看 `~/.cc-connect-v2/last-activation.log` 是否有 `card-callback` / `card-action` 记录。 |
| 群里说话没反应 | 默认只响应 `@机器人` 和 `/` 命令；如需免 `@`，在「飞书」页开启并确认已开通 `im:message.group_msg` 且发布版本。 |
| 如果目标机以前装过 v1（Go 守护进程） | `node install.mjs` 会自动清理 `cordis.patch.yml` 里的 v1 插件条目，但**必须手动停掉 v1 守护进程并禁用计划任务**：先执行 `cc-connect.exe daemon stop`，再在**管理员 PowerShell** 执行 `Disable-ScheduledTask -TaskName cc-connect`（或 `cc-connect.exe daemon uninstall`）。 |
