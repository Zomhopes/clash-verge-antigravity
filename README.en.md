# Clashtool for Antigravity

[简体中文](./README.md) | [English](./README.en.md)

> This is an independent, unofficial community plugin and is not affiliated with, endorsed by, or sponsored by Google or Antigravity.

Clashtool is an Antigravity plugin that bundles the Mihomo (Clash.Meta) proxy core. Manage subscriptions, switch nodes, and monitor traffic from the sidebar without launching a separate proxy client.

## Key Features

- **All-in-One & Self-Contained**: Bundles the Mihomo (Clash.Meta) core with a full React MCP App dashboard mounted in Antigravity's sidebar and auxiliary pane—no external Clash client required.
- **App Watcher** uses macOS `NSWorkspace` events to follow Antigravity by default. It starts Mihomo and applies the system proxy in parallel if you enabled it. Once Antigravity fully exits, it stops Mihomo and clears the proxy. Enable **Background Daemon** to keep the proxy running after exit.
- **Privileged LaunchDaemon & TUN / DNS Mode**: One-time privileged daemon setup on macOS for passwordless system proxy switching and kernel-level TUN routing.
- **Subscriptions & Override Engine**: Remote subscription fetching (with IP-literal HTTPS and lenient `Content-Type` handling), local YAML import, YAML merge overrides, JavaScript script overrides (global/profile scopes, deduplication, and Dry-Run validation).
- **Latency Testing & Real-Time Telemetry**: Proxy group switching, node delay checks, concurrent site reachability probes (including IP-literal HTTPS targets), exit IP detection, plus live traffic, active connections, rules, and log viewers.
- **Updates & Backups**: In-app Mihomo core & Geo asset updates, local backup export/import, and WebDAV sync (supporting nested directories) with automatic rollback on failure.
- **MCP tool visibility** depends on the host honoring the plugin’s declarations. Only `open_clashtool` and `clash_get_status` are marked as visible to the chat model. Management tools use `visibility: ['app']` for the plugin UI.

## Repository Structure

This project is organized as a `pnpm` monorepo:

```text
.
├── .github/                  # GitHub Actions CI, Dependabot, and Issue/PR templates
├── packages/
│   ├── shared/               # Shared TypeScript types and MCP tool contracts (@clashtool/shared)
│   ├── server/               # MCP server, Mihomo core manager, App Watcher, config builder & telemetry hub (@clashtool/server)
│   ├── daemon/               # Privileged macOS LaunchDaemon service (@clashtool/daemon)
│   └── ui/                   # Single-file React + Vite MCP App UI (@clashtool/ui)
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
- **Package Manager**: `pnpm >= 9.0.0` (only required when building from source)
- **Host Application**: Antigravity installed locally

## Installation

### Option 1: Download & Drag-and-Drop Install (Recommended, No Build Required)

Best for most users—no `pnpm` or manual build required (only **Node.js >= 22** is needed locally):

1. **Download the pre-packaged plugin**: Go to the **GitHub Releases** page and download the archive matching your Mac architecture, then unzip it:
   - Apple Silicon (M1 / M2 / M3 / M4): `clashtool-v*-darwin-arm64.zip`
   - Intel Mac: `clashtool-v*-darwin-x64.zip`
   - Unzipping produces a self-contained `clashtool` folder (including Mihomo, Geo assets, a dedicated Node.js runtime for the privileged service, and the plugin UI).
2. **Open Antigravity's plugins folder**: In Finder, press `Cmd + Shift + G`, enter the path below, and press Enter (create the folder if it does not exist yet):
   ```text
   ~/.gemini/config/plugins
   ```
3. **Drag and drop**: Drag the extracted `clashtool` folder directly into `~/.gemini/config/plugins/` (the resulting path should be `~/.gemini/config/plugins/clashtool/plugin.json`).
4. **Clear macOS quarantine (if Gatekeeper blocks the bundled core)**: On first launch, if macOS warns about an unverified developer, run once in Terminal:
   ```bash
   xattr -dr com.apple.quarantine ~/.gemini/config/plugins/clashtool
   ```
5. Restart Antigravity and confirm that **Clashtool** is enabled in **Plugins Manager**. Open the plugin from the sidebar or auxiliary pane, import a subscription, and enable **System Proxy**. For passwordless proxy switching or TUN mode, install the optional service under **Settings → Privileged Service**.

---

### Option 2: Build from Source (Developers)

If you want to customize, build from source, or package a release yourself, make sure **Node.js >= 22** and **pnpm >= 9** are installed:

```bash
# 1. Clone and install dependencies
git clone https://github.com/Zomhopes/clashtool.git
cd clashtool
pnpm install

# 2. Download Mihomo, Geo assets and the service Node.js runtime into vendor/
pnpm prepare:assets

# 3. Build all workspace packages
pnpm build

# 4. Install into ~/.gemini/config/plugins/clashtool
pnpm install:plugin
```

> To package a ready-to-drag release archive (`release/*.zip`) for GitHub Releases, run:
> ```bash
> pnpm package:plugin
> ```

### Updating and using the plugin

- **Plugin updates** take effect after you replace the plugin files and restart Antigravity. The optional privileged service runs a separate copy. If you installed it, choose **Settings → Privileged Service → Reinstall / Sync Core** and authorize the update to apply service fixes or sync a new core.
- **The privileged service** uses a dedicated copy of Node.js bundled with the plugin and verified with SHA-256. The plugin itself still needs a local Node.js 22 or later. At startup, the service copies only the runtime configuration and three Geo files into a private Mihomo directory. Check any providers that rely on local files after upgrading. The service does not migrate old caches or other files.
- **Core updates** require a valid SHA-256 checksum. If verification fails or the checksum is missing, the plugin keeps the previous core. Wait for a verifiable upstream release.
- **JavaScript overrides** run in a fresh QuickJS WebAssembly environment with a default three-second timeout and a 64 MiB heap limit. Scripts cannot access Node.js, files or the network, or use `eval` or `new Function`. The `main(config, profileName)` function must return a configuration object synchronously. Dry-Run executes the script and validates the result without replacing `runtime.yaml`. Only use trusted scripts because they can change proxy rules.

### Backups and migration

- **WebDAV** requires the final HTTPS URL. Only loopback addresses support HTTP. The plugin rejects redirects. Choose a separate backup passphrase of at least 12 characters, different from your WebDAV password. Uploads use scrypt and AES-256-GCM. Restore with the same passphrase. The plugin does not store it and cannot recover it.
- **Local exports and legacy cloud backups remain plaintext JSON** and can contain subscription URLs, node credentials, the controller secret and WebDAV password. Upgrading does not encrypt old files. Before migrating, export the current settings and keep them safe. Download a trusted legacy backup, import it locally, then upload an encrypted copy. Verify the new backup before removing old plaintext copies.

See the [changelog](./CHANGELOG.md) for more details.

### Manually Install or Restart the App Watcher (Optional)

The plugin installs the watcher automatically in its default mode. To restart it manually after an update, replace the example `--data-dir` value below with the path shown under **Settings → Interface & Language → Data directory**.

```bash
node "$HOME/.gemini/config/plugins/clashtool/dist/server.mjs" --install-watcher \
  --plugin-root="$HOME/.gemini/config/plugins/clashtool" \
  --data-dir="$HOME/.gemini/config/plugin-data/clashtool"
```

### Uninstalling

1. If you installed the privileged daemon, uninstall it first from **Settings → Privileged Service** in the plugin.
2. Unload and remove user LaunchAgents (if present):
   ```bash
   launchctl bootout "gui/$(id -u)/com.clashtool.mihomo.watcher" 2>/dev/null || true
   launchctl bootout "gui/$(id -u)/com.clashtool.mihomo.agent" 2>/dev/null || true
   rm -f ~/Library/LaunchAgents/com.clashtool.mihomo.watcher.plist \
         ~/Library/LaunchAgents/com.clashtool.mihomo.agent.plist
   ```
3. Disable the plugin in Antigravity and remove `~/.gemini/config/plugins/clashtool`.

## Development Scripts

Run `pnpm prepare:assets` and `pnpm build` before the first `pnpm test`. Integration tests start the local Mihomo binary and read the built server and UI. Rebuild after source changes to test the latest artifacts.

| Command | Description |
| :--- | :--- |
| `pnpm typecheck` | Run TypeScript typechecking across all workspace packages |
| `pnpm test` | Run all Vitest unit, integration, and stability regression tests |
| `pnpm build` | Build `shared`, `daemon`, `server`, and `ui` in dependency order |
| `pnpm build:shared` | Build `@clashtool/shared` only |
| `pnpm build:daemon` | Build `@clashtool/daemon` only |
| `pnpm build:server` | Build `@clashtool/server` only |
| `pnpm build:ui` | Build `@clashtool/ui` (single-file HTML bundle) only |
| `pnpm prepare:assets` | Download Mihomo, Geo assets and the service Node.js runtime |
| `pnpm install:plugin` | Install built artifacts and manifests into the local Antigravity plugins directory |
| `pnpm package:plugin` | Package the complete plugin directory into a drag-and-drop `release/*.zip` archive |

## Contributing

Issues and Pull Requests are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) for branch conventions, Conventional Commits guidelines, and pre-PR checks.

## Security

Because this project manages a local proxy core, macOS system proxy settings, a privileged LaunchDaemon, TUN/DNS networking, and subscription/WebDAV credentials, please report security vulnerabilities privately as described in [SECURITY.md](./SECURITY.md) rather than opening a public issue.

## Disclaimer

- **Unofficial & Trademark Notice**: This project is an independent third-party community plugin and is not affiliated with, endorsed by, or sponsored by Google or Antigravity. All product names, logos, and trademarks belong to their respective owners.
- **Compliance & Acceptable Use**: This software is provided solely as a local network proxy management and debugging tool. It does not bundle, provide, or endorse any proxy nodes or subscription services. You are solely responsible for ensuring that your use complies with all applicable local laws and regulations as well as the Terms of Service of Google, Antigravity, and any third-party services (including regional availability and anti-abuse policies). Any account restrictions, service interruptions, or legal consequences arising from misuse are solely the user's responsibility.
- **System Privileges & No Warranty**: This plugin interacts with macOS background services (`LaunchAgent`), system proxy settings, an optional privileged `LaunchDaemon` (for TUN mode and passwordless proxy switching), and user-supplied YAML/JavaScript overrides. Only import subscriptions and override scripts from sources you trust. The software is provided "AS IS", without warranty of any kind, express or implied; the authors and contributors shall not be liable for any direct or indirect damages arising from its use.

## License

The source code in this repository is released under the [MIT License](./LICENSE).

Third-party components downloaded via `pnpm prepare:assets` or bundled in pre-packaged Releases remain subject to their respective upstream licenses, including:

- **[MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo)**: Licensed under **GPL-3.0**; see the upstream repository for full source code and license text.
- **[MetaCubeX/meta-rules-dat](https://github.com/MetaCubeX/meta-rules-dat)**: GeoIP / GeoSite data files, subject to the upstream repository's license.
- **[Node.js](https://nodejs.org/)** includes license notices in the runtime archive. The plugin ships notices for **[QuickJS and quickjs-emscripten](https://github.com/justjake/quickjs-emscripten)** in `licenses/quickjs.txt`.
