# Clash Verge for Antigravity

[简体中文](./README.md) | [English](./README.en.md)

> This is an independent, unofficial community plugin and is not affiliated with, endorsed by, or sponsored by Google, Antigravity, or the upstream Clash Verge project.

A self-contained **Mihomo (Clash.Meta)** proxy manager plugin built directly into **Antigravity**. It ships its own proxy core and a full-featured MCP App sidebar UI, with native macOS `NSWorkspace` 0ms lifecycle hooks that start and stop the proxy automatically with Antigravity—so you no longer need to launch an external proxy client manually before opening the app.

## Key Features

- **All-in-One & Self-Contained**: Bundles the Mihomo (Clash.Meta) core with a full React MCP App dashboard mounted in Antigravity's sidebar and auxiliary pane—no external Clash client required.
- **0ms Auto-Start / Auto-Stop with Antigravity (App Watcher)**: Uses a native macOS `NSWorkspace` event bridge (`willLaunch` / `didLaunch` / `didTerminate`) by default to start Mihomo and enable the system proxy in parallel the instant Antigravity launches, and cleanly stops both when Antigravity fully exits. You can also toggle on **Background Daemon (LaunchAgent)** mode to keep the proxy running after exit.
- **Privileged LaunchDaemon & TUN / DNS Mode**: One-time privileged daemon setup on macOS for passwordless system proxy switching and kernel-level TUN routing.
- **Subscriptions & Override Engine**: Remote subscription fetching (with IP-literal HTTPS and lenient `Content-Type` handling), local YAML import, YAML merge overrides, JavaScript script overrides (global/profile scopes, deduplication, and Dry-Run validation).
- **Latency Testing & Real-Time Telemetry**: Proxy group switching, node delay checks, concurrent site reachability probes (including IP-literal HTTPS targets), exit IP detection, plus live traffic, active connections, rules, and log viewers.
- **Updates & Backups**: In-app Mihomo core & Geo asset updates, local backup export/import, and WebDAV sync (supporting nested directories) with automatic rollback on failure.
- **Strict AI Permission Boundary**: 40+ management tools are restricted to the UI only (`visibility: ['app']`); only two safe tools (`open_clash_verge` and `clash_get_status`) are exposed to the chat model.

## Repository Structure

This project is organized as a `pnpm` monorepo:

```text
.
├── .github/                  # GitHub Actions CI, Dependabot, and Issue/PR templates
├── packages/
│   ├── shared/               # Shared TypeScript types and MCP tool contracts (@clash-verge/shared)
│   ├── server/               # MCP server, Mihomo core manager, App Watcher, config builder & telemetry hub (@clash-verge/server)
│   ├── daemon/               # Privileged macOS LaunchDaemon service (@clash-verge/daemon)
│   └── ui/                   # Single-file React + Vite MCP App UI (@clash-verge/ui)
├── plugin-manifest/          # Antigravity plugin manifest, MCP config, and logo asset
├── scripts/                  # Vendor asset downloader (prepare-assets) and plugin installer (install-plugin)
├── tests/                    # Vitest unit, integration, and network/config stability tests
├── package.json              # Root workspace scripts and devDependencies
├── pnpm-workspace.yaml       # pnpm workspace configuration
├── tsconfig.base.json        # Shared TypeScript compiler options
└── vitest.config.ts          # Vitest configuration
```

## Prerequisites

- **OS**: macOS (Apple Silicon or Intel; system proxy, LaunchDaemon, and `NSWorkspace` App Watcher target macOS)
- **Node.js**: `>= 22.0.0` (matches `.nvmrc`)
- **Package Manager**: `pnpm >= 9.0.0`
- **Host Application**: Antigravity installed locally

## Installation

### Option 1: Download & Drag-and-Drop Install (Recommended, No Build Required)

Best for most users—no Node.js or build tools required:

1. **Download the pre-packaged plugin**: Go to the **GitHub Releases** page and download the archive matching your Mac architecture, then unzip it:
   - Apple Silicon (M1 / M2 / M3 / M4): `clash-verge-antigravity-v*-darwin-arm64.zip`
   - Intel Mac: `clash-verge-antigravity-v*-darwin-x64.zip`
   - Unzipping produces a self-contained `clash-verge` folder (including the Mihomo core, Geo assets, and plugin UI).
2. **Open Antigravity's plugins folder**: In Finder, press `Cmd + Shift + G`, enter the path below, and press Enter (create the folder if it does not exist yet):
   ```text
   ~/.gemini/config/plugins
   ```
3. **Drag and drop**: Drag the extracted `clash-verge` folder directly into `~/.gemini/config/plugins/` (the resulting path should be `~/.gemini/config/plugins/clash-verge/plugin.json`).
4. **Clear macOS quarantine (if Gatekeeper blocks the bundled core)**: On first launch, if macOS warns about an unverified developer, run once in Terminal:
   ```bash
   xattr -dr com.apple.quarantine ~/.gemini/config/plugins/clash-verge
   ```
5. **Restart & enable**: Restart Antigravity and confirm **Clash Verge** is enabled in the **Plugins Manager**. Open **Clash Verge** from the sidebar or auxiliary pane, import your subscription, and enable **System Proxy** (for passwordless system proxy or TUN mode, install the privileged `LaunchDaemon` under **Settings → TUN & Service**).

---

### Option 2: Build from Source (Developers)

If you want to customize, build from source, or package a release yourself, make sure **Node.js >= 22** and **pnpm >= 9** are installed:

```bash
# 1. Clone and install dependencies
git clone https://github.com/Zomhopes/clash-verge-antigravity.git
cd clash-verge-antigravity
pnpm install

# 2. Download the Mihomo core and Geo assets into vendor/
#    (If offline, manually place files from MetaCubeX/mihomo & MetaCubeX/meta-rules-dat into vendor/)
pnpm prepare:assets

# 3. Build all workspace packages
pnpm build

# 4. Install into ~/.gemini/config/plugins/clash-verge
pnpm install:plugin
```

> To package a ready-to-drag release archive (`release/*.zip`) for GitHub Releases, run:
> ```bash
> pnpm package:plugin
> ```

### Manually Install or Restart the App Watcher (Optional)

The plugin installs the `com.clashtool.mihomo.watcher` LaunchAgent automatically on startup. If you want to install or reload it manually after an update:

```bash
node ~/.gemini/config/plugins/clash-verge/dist/server.mjs --install-watcher \
  --plugin-root=~/.gemini/config/plugins/clash-verge \
  --data-dir=~/.gemini/antigravity/plugin_data/clash-verge
```

### Uninstalling

1. If you installed the privileged daemon, uninstall it first from **Settings → TUN & Service** inside the plugin UI.
2. Unload and remove user LaunchAgents (if present):
   ```bash
   launchctl bootout "gui/$(id -u)/com.clashtool.mihomo.watcher" 2>/dev/null || true
   launchctl bootout "gui/$(id -u)/com.clashtool.mihomo.agent" 2>/dev/null || true
   rm -f ~/Library/LaunchAgents/com.clashtool.mihomo.watcher.plist \
         ~/Library/LaunchAgents/com.clashtool.mihomo.agent.plist
   ```
3. Disable the plugin in Antigravity and remove `~/.gemini/config/plugins/clash-verge`.

## Development Scripts

| Command | Description |
| :--- | :--- |
| `pnpm typecheck` | Run TypeScript typechecking across all workspace packages |
| `pnpm test` | Run all Vitest unit, integration, and stability regression tests |
| `pnpm build` | Build `shared`, `daemon`, `server`, and `ui` in dependency order |
| `pnpm build:shared` | Build `@clash-verge/shared` only |
| `pnpm build:daemon` | Build `@clash-verge/daemon` only |
| `pnpm build:server` | Build `@clash-verge/server` only |
| `pnpm build:ui` | Build `@clash-verge/ui` (single-file HTML bundle) only |
| `pnpm prepare:assets` | Download the latest Mihomo core and GeoIP/GeoSite data files |
| `pnpm install:plugin` | Install built artifacts and manifests into the local Antigravity plugins directory |
| `pnpm package:plugin` | Package the complete plugin directory into a drag-and-drop `release/*.zip` archive |

## Contributing

Issues and Pull Requests are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) for branch conventions, Conventional Commits guidelines, and pre-PR checks.

## Security

Because this project manages a local proxy core, macOS system proxy settings, a privileged LaunchDaemon, TUN/DNS networking, and subscription/WebDAV credentials, please report security vulnerabilities privately as described in [SECURITY.md](./SECURITY.md) rather than opening a public issue.

## Disclaimer

- **Unofficial & Trademark Notice**: This project is an independent third-party community plugin and is not affiliated with, endorsed by, or sponsored by Google, Antigravity, or the original Clash Verge / Clash Verge Rev projects. All product names, logos, and trademarks belong to their respective owners.
- **Compliance & Acceptable Use**: This software is provided solely as a local network proxy management and debugging tool. It does not bundle, provide, or endorse any proxy nodes or subscription services. You are solely responsible for ensuring that your use complies with all applicable local laws and regulations as well as the Terms of Service of Google, Antigravity, and any third-party services (including regional availability and anti-abuse policies). Any account restrictions, service interruptions, or legal consequences arising from misuse are solely the user's responsibility.
- **System Privileges & No Warranty**: This plugin interacts with macOS background services (`LaunchAgent`), system proxy settings, an optional privileged `LaunchDaemon` (for TUN mode and passwordless proxy switching), and user-supplied YAML/JavaScript overrides. Only import subscriptions and override scripts from sources you trust. The software is provided "AS IS", without warranty of any kind, express or implied; the authors and contributors shall not be liable for any direct or indirect damages arising from its use.

## License

The source code in this repository is released under the [MIT License](./LICENSE).

Third-party components downloaded via `pnpm prepare:assets` or bundled in pre-packaged Releases remain subject to their respective upstream licenses, including:

- **[MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo)**: Licensed under **GPL-3.0**; see the upstream repository for full source code and license text.
- **[MetaCubeX/meta-rules-dat](https://github.com/MetaCubeX/meta-rules-dat)**: GeoIP / GeoSite data files, subject to the upstream repository's license.
