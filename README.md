# Clashtool for Antigravity

[简体中文](./README.md) | [English](./README.en.md)

> 本项目为独立的第三方开源社区插件，与 Google 及 Antigravity 无官方关联。

Clashtool 是一款 Antigravity 代理管理插件，内置 Mihomo（Clash.Meta）内核。你可以直接在侧边栏管理订阅、切换节点和查看流量，无需另开代理客户端。

## 核心特性

- **完全自包含，无需外部代理客户端**：内置 Mihomo（Clash.Meta）内核与完整的 React 侧边栏 / 辅助栏 MCP App 面板。
- **随 Antigravity 启停（App Watcher）**。默认通过 macOS `NSWorkspace` 监听启动和退出。启动时，插件并行启动 Mihomo 并应用已启用的系统代理。确认应用完全退出后，插件停止内核并清理代理。开启「后台常驻守护」可在退出后保持运行。
- **特权 LaunchDaemon 与 TUN / DNS 模式**：支持一次性安装 macOS 特权守护进程，提供免密系统代理切换与内核级 TUN 透明代理。
- **多订阅与覆写引擎（Overrides）**：支持远程订阅拉取（兼容纯 IP HTTPS 与异常 `Content-Type`）、本地配置导入、YAML 合并与 JavaScript 脚本覆写（含作用域隔离、全局去重与 Dry-Run 校验）。
- **节点测速与实时遥测**：支持代理组节点切换、节点延迟测试、多站点并发测速（兼容纯 IP HTTPS 站点）、出口 IP 检测，以及实时流量、活跃连接（Connections）、分流规则（Rules）与日志（Logs）面板。
- **更新与备份**：支持 Mihomo 内核与 Geo 资源更新，支持本地导入/导出与 WebDAV（含嵌套目录）备份及失败自动回滚。
- **MCP 工具可见性**。插件只将 `open_clashtool` 和 `clash_get_status` 标记为聊天模型可见。其余管理工具使用 `visibility: ['app']`，由宿主按此标记向插件界面提供。

## 仓库结构

本项目采用 `pnpm` Monorepo 结构：

```text
.
├── .github/                  # GitHub Actions CI、Dependabot 与 Issue/PR 模板
├── packages/
│   ├── shared/               # 共享类型定义与 MCP 工具契约 (@clashtool/shared)
│   ├── server/               # MCP 服务端、Mihomo 管理、App Watcher 随动监听、配置构建与遥测中心 (@clashtool/server)
│   ├── daemon/               # macOS 特权 LaunchDaemon 守护进程 (@clashtool/daemon)
│   └── ui/                   # React + Vite 单文件前端面板 (@clashtool/ui)
├── plugin-manifest/          # Antigravity 插件清单、MCP 配置与图标资源
├── scripts/                  # 资源准备 (prepare-assets) 与本地插件安装 (install-plugin) 脚本
├── tests/                    # Vitest 单元测试与网络/配置稳定性回归测试
├── package.json              # 根工作区脚本与开发依赖
├── pnpm-workspace.yaml       # pnpm 工作区配置
├── tsconfig.base.json        # 共享 TypeScript 编译配置
└── vitest.config.ts          # Vitest 测试配置
```

## 环境要求

- **操作系统**：macOS（Apple Silicon / Intel；系统代理、LaunchDaemon 与 `NSWorkspace` 随动监听面向 macOS）
- **Node.js**：`>= 22.0.0`（可配合 `.nvmrc` 使用）
- **包管理器**：`pnpm >= 9.0.0`（仅从源码构建需要）
- **宿主应用**：已安装 Antigravity

## 安装教程

### 方式一：直接下载插件包拖入安装（推荐，无需编译）

适合绝大多数用户，无需安装 `pnpm` 或手动编译（仅需本机已安装 **Node.js >= 22**）：

1. **下载预打包插件**：前往本仓库的 **GitHub Releases** 页面，下载对应你 Mac 芯片架构的完整插件包并解压：
   - Apple Silicon（M1 / M2 / M3 / M4）：`clashtool-v*-darwin-arm64.zip`
   - Intel Mac：`clashtool-v*-darwin-x64.zip`
   - 解压后会得到一个完整的 `clashtool` 文件夹（已内置 Mihomo 内核、Geo 数据、特权服务专用 Node.js 和插件界面）。
2. **打开 Antigravity 插件目录**：打开 macOS 访达（Finder），按下快捷键 `Cmd + Shift + G`，输入以下路径并回车（如果目录不存在，请先新建）：
   ```text
   ~/.gemini/config/plugins
   ```
3. **直接拖入安装**：将解压得到的 `clashtool` 文件夹直接拖入 `~/.gemini/config/plugins/` 中（最终路径应为 `~/.gemini/config/plugins/clashtool/plugin.json`）。
4. **解除 macOS 安全隔离（如系统拦截内置内核）**：如果首次启动时 macOS 提示无法验证开发者，在终端执行一次：
   ```bash
   xattr -dr com.apple.quarantine ~/.gemini/config/plugins/clashtool
   ```
5. 重启 Antigravity，在 **Plugins Manager** 中确认 **Clashtool** 已启用。从侧边栏或辅助栏打开插件，导入订阅并开启系统代理。如需免密切换代理或使用 TUN，可在 **设置 → 特权系统服务** 中安装可选服务。

---

### 方式二：从源码构建并安装（开发者）

如果你想二次开发、自行编译或打包发布给他人，请确保本地已安装 **Node.js >= 22** 与 **pnpm >= 9**：

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/Zomhopes/clashtool.git
cd clashtool
pnpm install

# 2. 下载对应架构的 Mihomo、Geo 数据和特权服务专用 Node.js 到 vendor/
pnpm prepare:assets

# 3. 构建全部工作区包
pnpm build

# 4. 一键安装到 ~/.gemini/config/plugins/clashtool
pnpm install:plugin
```

> 如需生成用于 GitHub Releases 的完整拖放安装包（输出到 `release/*.zip`），运行：
> ```bash
> pnpm package:plugin
> ```

### 更新插件与使用注意事项

- **插件更新**。替换插件文件后重启 Antigravity。若已安装特权服务，更新插件目录不会同步该服务的独立副本。要应用服务修复或同步新版内核，请在 **设置 → 特权系统服务** 中点击 **重新安装 / 同步内核**，并按提示授权。
- **特权服务**使用插件随附、经 SHA-256 校验的独立 Node.js。普通插件进程仍需本机 Node.js 22 或更高版本。服务在私有目录中运行 Mihomo，启动时只复制运行配置和三份 Geo 数据。依赖用户目录中本地文件的 provider 请在升级后检查，服务不会迁移旧缓存或其他文件。
- **内核更新**要求有效的 SHA-256。缺少校验值或校验失败时，插件保留原内核。请等待上游发布可验证的版本。
- **JS 覆写**在独立的 QuickJS WebAssembly 环境中运行。每次执行默认限时 3 秒，堆内存上限为 64 MiB。脚本不能访问 Node.js、文件系统或网络，也不能使用 `eval` 或 `new Function`。`main(config, profileName)` 必须同步返回配置对象。Dry-Run 会执行脚本并校验结果，保留现有 `runtime.yaml`。脚本能改写代理规则，请只运行可信脚本。

### 备份与旧数据迁移

- **WebDAV** 需填写最终 HTTPS 地址，仅回环地址允许 HTTP。插件拒绝重定向。上传前输入至少 12 个字符的独立加密口令，与 WebDAV 登录密码分开。上传采用 scrypt 和 AES-256-GCM，恢复时输入同一口令。插件不保存该口令，遗失后无法找回。
- **本地导出与旧版云端备份仍是明文 JSON**，可能含订阅链接、节点凭据、控制器密钥和 WebDAV 密码。升级不会自动加密旧文件。迁移前先导出当前配置并妥善保管。下载可信旧备份，在插件中本地导入，再加密上传。确认新备份可用后，清理旧明文副本。

更多变化见[更新日志](./CHANGELOG.md)。

### 随动监听手动安装/重启（可选）

默认随动模式会自动安装监听服务。更新后如需手动重启，请先查看 **设置 → 界面与语言 → 数据目录**，将下方 `--data-dir` 的示例值换成界面显示的实际路径。

```bash
node "$HOME/.gemini/config/plugins/clashtool/dist/server.mjs" --install-watcher \
  --plugin-root="$HOME/.gemini/config/plugins/clashtool" \
  --data-dir="$HOME/.gemini/config/plugin-data/clashtool"
```

### 卸载插件

1. 如曾安装特权守护服务，先在插件 **设置 → 特权系统服务** 中点击卸载。
2. 卸载用户级 LaunchAgent（如存在）：
   ```bash
   launchctl bootout "gui/$(id -u)/com.clashtool.mihomo.watcher" 2>/dev/null || true
   launchctl bootout "gui/$(id -u)/com.clashtool.mihomo.agent" 2>/dev/null || true
   rm -f ~/Library/LaunchAgents/com.clashtool.mihomo.watcher.plist \
         ~/Library/LaunchAgents/com.clashtool.mihomo.agent.plist
   ```
3. 在 Antigravity 中禁用并删除 `~/.gemini/config/plugins/clashtool`。

## 常用开发命令

首次运行 `pnpm test` 前，请先执行 `pnpm prepare:assets` 和 `pnpm build`。集成测试会启动本地 Mihomo，并读取已构建的服务端和 UI。修改源码后请重新构建，以免测到旧产物。

| 命令 | 说明 |
| :--- | :--- |
| `pnpm typecheck` | 对所有工作区子包执行 TypeScript 类型检查 |
| `pnpm test` | 使用 Vitest 运行全部单元测试与稳定性回归测试 |
| `pnpm build` | 依次构建 `shared`、`daemon`、`server` 与 `ui` |
| `pnpm build:shared` | 单独构建 `@clashtool/shared` |
| `pnpm build:daemon` | 单独构建 `@clashtool/daemon` |
| `pnpm build:server` | 单独构建 `@clashtool/server` |
| `pnpm build:ui` | 单独构建 `@clashtool/ui`（单文件 HTML 产物） |
| `pnpm prepare:assets` | 下载 Mihomo、Geo 数据和特权服务专用 Node.js |
| `pnpm install:plugin` | 将构建产物与插件清单安装到本地 Antigravity 插件目录 |
| `pnpm package:plugin` | 将完整插件目录打包为可直接拖放安装的 `release/*.zip` |

## 参与贡献

欢迎提交 Issue 和 Pull Request！请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 了解分支规范、Commit 约定与提交流程。

## 安全策略

如发现涉及权限提升、代理配置泄漏或凭据处理的安全问题，请参考 [SECURITY.md](./SECURITY.md) 进行私密披露，切勿直接在公开 Issue 中披露细节。

## 免责声明

- **非官方与商标声明**：本项目为独立的第三方开源社区插件，与 Google 及 Antigravity 无任何官方隶属、赞助或背书关系。文档中提及的所有产品名称、标识与商标均归各自权利人所有。
- **合规与合法使用**：本项目仅作为本地网络代理配置与调试管理工具，不内置、不提供、也不推荐任何代理节点或订阅服务。用户须自行确保其使用行为遵守所在国家/地区的法律法规，以及 Google、Antigravity 与其他第三方服务的服务条款（包括但不限于地域可用性及反滥用政策）。因违反相关法律法规或第三方服务条款导致的账号受限、服务中断或其他后果，均由用户自行承担。
- **系统权限与使用风险**：本插件涉及 macOS 后台随动进程（`LaunchAgent`）、系统代理设置、可选的管理员特权守护进程（`LaunchDaemon` / TUN 模式）以及用户自定义的 YAML/JS 覆写脚本。请仅导入可信来源的订阅与覆写脚本。本软件按“现状（AS IS）”提供，不附带任何明示或暗示的担保；作者及贡献者不对因使用本软件造成的任何直接或间接损失承担责任。

## 开源协议

本项目源代码基于 [MIT License](./LICENSE) 开源。

通过 `pnpm prepare:assets` 下载或随预打包 Release 一同分发的第三方组件遵循其各自原开源协议，包括但不限于：

- **[MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo)**：遵循 **GPL-3.0** 协议，源代码与完整许可文本请见上游仓库。
- **[MetaCubeX/meta-rules-dat](https://github.com/MetaCubeX/meta-rules-dat)**：GeoIP / GeoSite 数据文件，遵循上游仓库对应许可协议。
- **[Node.js](https://nodejs.org/)** 的许可文本随运行时归档提供。**[QuickJS 与 quickjs-emscripten](https://github.com/justjake/quickjs-emscripten)** 的许可文本见插件内的 `licenses/quickjs.txt`。
