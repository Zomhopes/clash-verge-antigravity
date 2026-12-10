# Changelog

本项目的所有重要变更都将记录在本文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added
- **Antigravity 生命周期随动启停（App Watcher）**：新增 `packages/server/src/app-watcher.ts`（`com.clashtool.mihomo.watcher`），通过 macOS 原生 `NSWorkspace` 事件桥接实现 0ms 响应 Antigravity 启动与退出，默认随 App 自动启停内核与系统代理，支持多实例存活计数与 `--install-watcher` / `--app-watcher` CLI 模式。
- **并发秒启与网络服务缓存**：预热缓存活跃网络服务名，在应用启动第 0ms 与 Mihomo 内核并发开启系统代理，压缩冷启动就绪窗口，并在端口冲突或启动失败时自动回滚。
- **网络与配置稳定性回归测试**：新增 `tests/network-config-stability.test.ts`，覆盖随动生命周期、端口冲突保护、纯 IP HTTPS 订阅、配置清理/回滚与路由变更代理清理等场景。
- **标准 GitHub 仓库结构**：补充 `README.md`、`LICENSE`、`CONTRIBUTING.md`、`SECURITY.md`、`CHANGELOG.md`、`.github/`（CI、Dependabot、Issue/PR 模板）以及 `.editorconfig`、`.gitattributes`、`.nvmrc`、完善 `.gitignore`。

### Fixed
- 修复纯 IP HTTPS 订阅与站点测速时 TLS SNI `servername` 触发异常的问题，并兼容带 `text/html` 头的合法 YAML 订阅。
- 加固配置构建与持久化流程：清理订阅泄漏的 `port`/`socks-port`、TUN 模式自动注入 DNS、解包嵌套 `dns.rawYaml`、全局覆写去重、备份导入与覆写删除失败自动回滚，以及支持嵌套 WebDAV 目录。
- 加固端口冲突检测、损坏锁文件/异常配置的启动自愈、路由切换后的跨实例系统代理清理，以及特权守护进程递归目录属主修复与 `allowedWorkDir` 隔离校验。
- 修复 UI 中日志级别切换清空、单配置覆写作用域筛选、DNS 覆写关闭保存以及后台常驻守护开关文案。

## [1.0.0] - 2026-12-10

### Added
- Monorepo 架构拆分：`@clash-verge/shared`、`@clash-verge/server`、`@clash-verge/daemon`、`@clash-verge/ui`。
- Antigravity 插件清单（`plugin-manifest/`）、资产准备脚本（`scripts/prepare-assets.mjs`）与安装脚本（`scripts/install-plugin.mjs`）。
- Mihomo 内核管理、订阅管理、YAML/JS 覆写引擎、节点测速、系统代理、LaunchDaemon 提权守护进程、TUN/DNS、实时遥测面板与 WebDAV 备份。
