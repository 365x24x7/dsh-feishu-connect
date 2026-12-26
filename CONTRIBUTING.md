# 参与贡献 / Contributing

欢迎报告问题、改进文档或提交代码。参与本项目即表示你同意按根目录的 [MIT License](LICENSE) 提供你的贡献；不需要签署 CLA。

## 开始之前

- 复现问题前先查看已有 Issue 和最近提交，避免重复。
- 报告缺陷时写明 DSH 版本、Node.js 版本、操作系统、复现步骤、预期结果和实际结果。飞书开放平台的权限与事件订阅配置也会影响行为，请一并说明哪些权限已开通。
- 不要提交 App ID 对应的 App Secret、访问令牌、cookie、真实聊天记录、配置文件或日志原文。用 `cli_example`、`oc_example` 等占位符代替。
- 安全问题不要公开发 Issue，按 [SECURITY.md](SECURITY.md) 私下报告。

## 提交格式

提交使用 [Conventional Commits](https://www.conventionalcommits.org/)：

```text
<type>(<optional scope>): <summary>
```

常用类型：`feat`（用户可见的新功能）、`fix`（缺陷）、`docs`、`ci`、`chore`、`refactor`、`test`、`perf`、`build`、`revert`。

- 主题用一句话说明改了什么，使用祈使语气，不加句号，不写版本号前缀。
- 正文说明为什么改、影响范围，以及执行过的测试。有破坏性改动用 `!` 或 `BREAKING CHANGE:` 标出。
- 可以拆成有意义的多个提交，不要用“update”“fix stuff”或“vX.Y.Z: 一堆改动”这类无法审查的标题。
- 版本号和 `CHANGELOG.md` 由维护者在发布提交 `chore(release): vX.Y.Z` 中更新；普通功能提交不要自行改版本号。

示例：

```text
fix(topics): keep replies in the DSH session that owns the topic

Persist topic ownership separately from the 24-hour root-message cache so
a new thread reply cannot silently create another session. Scope plain-text
approval answers to the same topic.
```

## 分支、PR 与合并

1. 从最新的 `main` 创建短分支：`feat/…`、`fix/…`、`docs/…` 或 `chore/…`。
2. 代码、测试和文档随功能放在同一个分支。不要顺便格式化或重构无关文件。
3. 提交 PR 时按模板写清行为变化、测试证据、兼容性和隐私检查。PR 标题同样采用 Conventional Commits，因为 squash 合并会用标题作为 `main` 上的提交说明。
4. 等 CI 全绿并完成评审后再合入。默认保持线性历史，不要求把每个开发中的小修复分别合入。
5. 合入 `main` 后不要强推、改写或删除已有提交和已发布 tag。

## 本地验证

在仓库根目录运行：

```powershell
npm test
npm run test:contract
npm run test:integration
npm run test:unit
npm pack --dry-run --ignore-scripts
```

请说明实际执行了哪些命令。只做了静态检查、只验证了模拟接口，或没有真实飞书账号验收，都应如实写清，不能用前者代替后者。

涉及以下区域的改动要特别说明覆盖范围：

- 飞书消息结构与卡片回调（协议形态、ACK 编码、事件订阅）；
- 会话、工作区、群和话题的路由归属；
- 审批、提问、计划批准与权限档位；
- 凭证保存、日志脱敏和设置接口的访问边界；
- 客户端在真实 DSH 版本中的加载与渲染。

修改宿主服务接口时，先在独立 profile 中验证，不要直接替换正在运行的个人 profile。

## 文档和素材

- 用户可见行为变化请同步 README、INSTALL 或 CHANGELOG；中英文 README 要表达同一事实。
- 不要复制其他插件的文案、图标或截图。新增第三方素材必须能说清来源和许可，并在 [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md) 登记。
- 图片和日志示例要使用虚构数据，并去除本机路径、账号标识和会话内容。

## 行为守则

请保持讨论针对问题本身，尊重不同经验和背景的人。禁止骚扰、歧视、泄露他人隐私或发布凭据。维护者可以编辑、隐藏或移除违反这些边界的评论和贡献。
