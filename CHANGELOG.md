# Changelog

本项目的所有重要变更都将记录在本文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [1.0.0] - 2026-12-12

2026-12-10 首次发布，2026-12-12 在同一版本下更新了源码和 Apple Silicon 安装包。请重新下载 [v1.0.0](https://github.com/Zomhopes/clashtool/releases/tag/v1.0.0) 并核对新的 SHA-256。

### Added
- 新增 App Watcher，通过 macOS `NSWorkspace` 监听 Antigravity 启停，支持多实例存活计数和 `--install-watcher` / `--app-watcher` 命令。
- 缓存活跃网络服务名，启动时并行拉起 Mihomo 并应用已启用的系统代理。
- **网络与配置稳定性回归测试**：新增 `tests/network-config-stability.test.ts`，覆盖随动生命周期、端口冲突保护、纯 IP HTTPS 订阅、配置清理/回滚与路由变更代理清理等场景。
- **标准 GitHub 仓库结构**：补充 `README.md`、`LICENSE`、`CONTRIBUTING.md`、`SECURITY.md`、`CHANGELOG.md`、`.github/`（CI、Dependabot、Issue/PR 模板）以及 `.editorconfig`、`.gitattributes`、`.nvmrc`、完善 `.gitignore`。

### Changed
- JS 覆写要求 `main(config, profileName)` 同步返回配置对象，限制动态代码生成。Dry-Run 对不存在或无法读取的订阅返回校验失败。
- WebDAV 使用独立备份口令，拒绝重定向，非回环地址必须使用 HTTPS。旧明文备份需下载后在本地导入，再加密上传。
- 连接与日志面板在上次请求完成前不再重复轮询。批量关闭连接时只保留最近 200 条记录。

### Security
- 特权服务改用随包提供的专用 Node.js，安装时校验固定的 SHA-256，校验通过后才停止旧服务。由 root 持有运行时和服务文件。
- 特权 Mihomo 改用私有工作目录，不再递归更改用户文件属主。热重载传入配置内容，Geo 更新后重启特权内核。旧缓存和额外的本地 provider 文件不会自动复制。
- JS 覆写改用 QuickJS WebAssembly，每次执行使用独立上下文，限制堆内存为 64 MiB。
- WebDAV 上传前使用 scrypt 和 AES-256-GCM 加密。恢复时先校验密文，口令错误或文件被篡改时保留本地配置。本地导出仍为明文。
- 下载 Mihomo 时强制校验 SHA-256，校验值缺失或不匹配时中止更新。
- 收紧特权服务的启动参数与网络服务名校验，关闭期间拒绝迟到的管理操作。已安装服务的用户需在插件设置中选择「重新安装 / 同步内核」才能应用这些特权服务修复。
- 从 LaunchAgent 的 curl 参数和遥测 WebSocket 地址中移除认证密钥。端口冲突检查改用 TCP 探测，避免向其他监听服务发送控制器密钥。
- 公共 MCP 工具隐藏含 HTTP 或 HTTPS 链接的订阅名，读取状态失败时仅返回通用错误。JS 覆写的日志函数改在脚本上下文中创建。

### Fixed
- 修复启动失败、未取得应用 PID 或代理复查延迟时可能残留系统代理的问题。等待内核操作超时后保留活进程持有的锁。
- 为每次配置校验使用独立候选文件，防止并发写入相互覆盖。修复循环 YAML 别名、全局覆写改为订阅级后仍生效及重载失败时运行文件未恢复的问题。
- 本地与 WebDAV 恢复失败时回滚已写入的文件，并尝试恢复原内核和系统代理状态。如果索引引用的文件缺失，或备份中有索引未列出的文件，插件会拒绝导入。
- 修复订阅重定向未释放旧响应、测速重定向延长超时、WebSocket 握手中断触发未捕获错误，以及切换控制器后仍显示旧遥测数据的问题。
- 修复内核更新校验失败触发意外重启、Geo 重载失败后文件残留及资源下载中断覆盖已有文件的问题。
- 修复纯 IP HTTPS 订阅与站点测速时 TLS SNI `servername` 触发异常的问题，并兼容带 `text/html` 头的合法 YAML 订阅。
- 加固配置构建与持久化流程：清理订阅泄漏的 `port`/`socks-port`、TUN 模式自动注入 DNS、解包嵌套 `dns.rawYaml`、全局覆写去重、备份导入与覆写删除失败自动回滚，以及支持嵌套 WebDAV 目录。
- 加固端口冲突检测、损坏锁文件/异常配置的启动自愈、路由切换后的跨实例系统代理清理，以及特权守护进程的 `allowedWorkDir` 隔离校验。
- 修复 UI 中日志级别切换清空、单配置覆写作用域筛选、DNS 覆写关闭保存以及后台常驻守护开关文案。

### 首次发布（2026-12-10）
- Monorepo 架构拆分：`@clashtool/shared`、`@clashtool/server`、`@clashtool/daemon`、`@clashtool/ui`。
- Antigravity 插件清单（`plugin-manifest/`）、资产准备脚本（`scripts/prepare-assets.mjs`）与安装脚本（`scripts/install-plugin.mjs`）。
- Mihomo 内核管理、订阅管理、YAML/JS 覆写引擎、节点测速、系统代理、LaunchDaemon 提权守护进程、TUN/DNS、实时遥测面板与 WebDAV 备份。
