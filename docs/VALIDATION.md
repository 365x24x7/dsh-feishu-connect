# 验证记录

本页区分自动化结果、宿主加载检查和真实飞书环境验收。没有跑过的项目会明确标为未验证。

## 2026-12-26 — 2.2.1 独立仓库快照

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
