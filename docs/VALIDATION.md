# 验证记录

本页区分自动化结果、宿主加载检查和真实飞书环境验收。没有跑过的项目会明确标为未验证。

## 2026-12-26 — 2.2.1 独立仓库快照

### 本地自动化

- 环境：Windows、Node.js 24.16.0、npm 11.13.0，DSH 0.3.0-rc.5。
- 从新仓库根目录执行 `npm test`：**827 项测试，827 通过，0 失败**。
- 执行 `node scripts/verify-package.mjs`：通过。npm tarball 共 43 个文件、212,100 字节，包含 `src/`、`cordis.patch.yml`、`README.md`、`LICENSE` 和包清单；不含测试、GitHub 模板、文档源码、日志或本地配置。
- 初次搬运时发现 `test/contract/qr-golden.test.js` 引用了旧 monorepo 的 `build/qr-golden.json`。现在参考数据保存在仓库内 `test/fixtures/qr-golden.json`，与原始文件 SHA-256 相同；修复后 17 项二维码测试和全套测试通过。

自动化套件使用本地夹具和模拟接口。它证明了代码路径和协议处理，不代表已经用真实飞书租户、真实用户身份和线上卡片回调做过完整验收。

### 尚未验收

- 用新建的飞书应用完成扫码或手动授权、长连接事件、按钮回调、审批、计划批准和完成通知的端到端操作。
- 在全新 DSH profile 中从 GitHub 安装后的真实桌面页面交互。
- macOS 实机运行；GitHub Actions 只覆盖配置的操作系统。
- npm 发布或 DSH 插件市场收录；本版本不包含这两项操作。
