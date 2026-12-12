# 贡献指南

感谢你对 **Clashtool for Antigravity** 的关注与支持！本文档说明了在本仓库中提交 Issue 与 Pull Request 的推荐流程。

## 开发环境准备

1. 确保本地已安装 **Node.js >= 22** 与 **pnpm >= 9**。
2. Fork 本仓库并克隆到本地，然后安装依赖：

```bash
pnpm install
```

3. 准备运行时资源，然后构建并运行测试。集成测试会读取构建产物。

```bash
pnpm prepare:assets
pnpm typecheck
pnpm build
pnpm test
```

升级特权服务专用 Node.js 时，核对官方发布包的校验清单，同步更新 [runtime.json](./packages/daemon/src/runtime.json) 的版本及两个 macOS 架构的 `.tar.gz` SHA-256。重新执行 `pnpm prepare:assets` 和 `pnpm build`。安装脚本会再次校验归档，不接受外部 Node 路径。

## 验证发布包

在 Apple Silicon Mac 上执行 `pnpm package:plugin` 生成完整安装包。核对 `plugin.json` 的版本号、内置 Mihomo 和 Node.js 的架构，再用 `shasum -a 256` 计算 ZIP 校验值。将安装包上传到 GitHub Release，并在发布说明中列出对应的提交和校验值。仓库只跟踪源码和文档。

## 分支与提交规范

- 请从 `main` 分支切出特性或修复分支，命名建议如 `feat/<topic>`、`fix/<topic>` 或 `docs/<topic>`。
- Commit 信息请遵循 [Conventional Commits](https://www.conventionalcommits.org/) 规范：
  - `feat(scope): ...` 新功能
  - `fix(scope): ...` 问题修复
  - `docs(scope): ...` 文档更新
  - `refactor(scope): ...` 代码重构
  - `test(scope): ...` 测试补充或调整
  - `chore(scope): ...` 构建、脚本或工程维护

示例：

```text
fix(tun): keep Mihomo under launch_daemon to avoid cross-UID EADDRINUSE
```

## 提交 Pull Request 前的检查清单

1. 改动聚焦且最小化，不混入与本次 PR 无关的格式化或构建产物（例如 `vendor/`、`dist/`、`*.tsbuildinfo`）。
2. 为新增逻辑或修复的 Bug 补充对应的 `tests/*.test.ts` 自动化测试。
3. 在本地完整通过以下检查：
   - `pnpm typecheck`
   - `pnpm build`
   - `pnpm test`
4. 完整填写 PR 模板中的变更说明与验证步骤。

## 报告问题

提交 Bug 报告时，请使用 GitHub Issue 模板并尽量提供：

- 操作系统版本与芯片架构（如 macOS arm64 / x64）
- Node.js 与 pnpm 版本
- 复现步骤、预期行为与实际行为
- 脱敏后的相关日志（**请务必移除订阅链接、Token、密码和个人 IP 信息**）
