# 安全策略

## 支持的版本

当前仅对 `main` 分支与最新发布的 `1.x` 版本提供安全修复。

| 版本 | 是否支持 |
| :--- | :--- |
| `1.x` | 是 |
| `< 1.0` | 否 |

## 报告安全漏洞

由于本项目涉及本地代理内核管理、macOS 系统代理设置、LaunchDaemon 特权守护进程、TUN/DNS 网络配置以及订阅与 WebDAV 备份凭据，请**不要**在公开 Issue 中披露潜在安全漏洞。

请通过以下方式私密反馈：

1. 使用 GitHub 仓库的 **Security Advisories（Private vulnerability reporting）** 功能提交漏洞报告；
2. 或直接联系仓库维护者说明问题详情。

提交报告时，请尽可能提供：

- 受影响的组件或文件路径（如 `packages/daemon`、`packages/server`）
- 漏洞复现步骤或最小 PoC
- 潜在影响范围与建议修复思路（如有）

我们会在收到报告后尽快确认并跟进修复。
