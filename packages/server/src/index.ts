import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_ONLY_META, OPEN_UI_META, TOOL_NAMES as T, UI_RESOURCE_MIME, UI_RESOURCE_URI,
  type BootstrapPayload, type PublicStatusSummary, type Settings, type ToolName
} from '@clash-verge/shared';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema,
  type Tool
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { BackupManager } from './backup.js';
import { applyRuntimeConfig } from './config-builder.js';
import { CoreManager } from './core-manager.js';
import { DaemonClient } from './daemon-client.js';
import { formatProxiesPayload, MihomoApiClient } from './mihomo-api.js';
import { OverrideEngine } from './override-engine.js';
import { resolveAppPaths } from './paths.js';
import { ProfileManager } from './profile-manager.js';
import { PluginStore } from './store.js';
import { buildTerminalProxyCommand, SysProxyManager } from './sysproxy.js';
import { TelemetryHub } from './telemetry-hub.js';
import { AssetUpdater } from './updater.js';

const text = z.string();
const name = text.min(1);
const flag = z.boolean();
const strings = z.array(text);
const port = z.number().int().min(0).max(65535);
const mode = z.enum(['rule', 'global', 'direct']);
const timeout = z.number().int().min(1).max(120000);
const empty = z.object({});
const id = z.object({ id: name });
const sysProxyPatch = z.object({
  enable: flag, guard: flag, guardIntervalSec: z.number().int().positive(), bypass: strings, host: name
}).partial();
const remoteOptions = z.object({
  name, userAgent: text, updateIntervalHours: z.number().nonnegative(), useProxyForUpdate: flag, allowInsecure: flag
}).partial();
const profilePatch = remoteOptions.extend({
  url: z.url().optional(), mergeOverrideId: text.optional(), scriptOverrideId: text.optional()
});
const optionalPort = port.nullable();
const webdavPatch = z.object({ url: text, username: text, password: text, directory: text }).partial();
const settingsPatch = z.object({
  language: z.enum(['auto', 'zh-CN', 'en-US']), mode, mixedPort: port.min(1), httpPort: optionalPort, socksPort: optionalPort,
  controllerHost: name, controllerPort: port.min(1), controllerSecret: text,
  allowLan: flag, ipv6: flag, unifiedDelay: flag, tcpConcurrent: flag, geodataMode: flag,
  findProcessMode: z.enum(['strict', 'always', 'off']), logLevel: z.enum(['debug', 'info', 'warning', 'error', 'silent']),
  silentDaemon: flag, stopCoreOnExit: flag, defaultLatencyTestUrl: z.url(), defaultLatencyTimeoutMs: timeout,
  mihomoChannel: z.enum(['release', 'alpha']), sysProxy: sysProxyPatch,
  tun: z.object({
    enable: flag, stack: z.enum(['gvisor', 'system', 'mixed']), device: text, autoRoute: flag,
    strictRoute: flag, autoDetectInterface: flag, dnsHijack: strings, mtu: z.number().int().positive()
  }).partial(),
  dns: z.object({
    override: flag, enable: flag, ipv6: flag, enhancedMode: z.enum(['fake-ip', 'redir-host']), fakeIpRange: text,
    fakeIpFilter: strings, defaultNameserver: strings, nameserver: strings, fallback: strings,
    fallbackFilterGeoip: flag, fallbackFilterGeoipCode: text, rawYaml: text
  }).partial(),
  webdav: webdavPatch,
  selectedNodes: z.record(text, text),
  testSites: z.array(z.object({ id: name, name, url: z.url(), builtin: flag.optional() }))
}).partial();

const uiMeta = { ui: { prefersBorder: false } };
const delayOptions = z.object({ url: z.url().optional(), timeoutMs: timeout.optional() });

export function createClashVergeServer(options?: {
  pluginRoot?: string; dataDir?: string; homeDir?: string; autoStartCore?: boolean;
}): Server {
  const paths = resolveAppPaths(options);
  const store = new PluginStore(paths);
  const daemon = new DaemonClient(paths);
  const core = new CoreManager(paths, { daemonDelegate: daemon });
  const overrides = new OverrideEngine(paths, store, core);
  const overrideHook = overrides.createHook();
  const profiles = new ProfileManager(paths, store, core, { overrideHook });
  const sysProxy = new SysProxyManager(undefined, daemon);
  const updater = new AssetUpdater(paths, core);
  const backup = new BackupManager(paths, store);
  const getControllerEndpoint = () => {
    const settings = store.loadSettings();
    return { host: settings.controllerHost, port: settings.controllerPort, secret: settings.controllerSecret };
  };
  const api = new MihomoApiClient(getControllerEndpoint);
  const telemetry = new TelemetryHub(getControllerEndpoint);
  const server = new Server({ name: 'clash-verge', version: '1.0.0' }, { capabilities: { tools: {}, resources: {} } });
  const tools = new Map<string, { definition: Tool; call: (args: unknown) => object | Promise<object> }>();
  let autoStartPromise: Promise<void> = Promise.resolve();
  let disposed = false;

  function register<S extends z.ZodObject>(
    toolName: ToolName, description: string, schema: S, call: (args: z.output<S>) => object | Promise<object>
  ): void {
    const _meta = toolName === T.OPEN_UI ? OPEN_UI_META : toolName === T.GET_STATUS
      ? { ui: { visibility: ['model', 'app'] } } : APP_ONLY_META;
    const { $schema, properties, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
    const propertySchemas = Object.fromEntries(Object.entries(properties ?? {}).map(([key, value]) => [
      key, typeof value === 'boolean' ? (value ? {} : { not: {} }) : value
    ]));
    tools.set(toolName, {
      definition: { name: toolName, description, inputSchema: { ...inputSchema, type: 'object', properties: propertySchemas }, _meta },
      call: (args) => call(schema.parse(args))
    });
  }

  async function publicStatus(): Promise<PublicStatusSummary> {
    const settings = store.loadSettings();
    const { items, activeProfileId } = profiles.list();
    const [status, proxy] = await Promise.all([core.getStatus(settings), sysProxy.getStatus(settings.sysProxy, settings.mixedPort)]);
    return {
      running: status.running, hostingMode: status.hostingMode, version: status.version, mode: settings.mode,
      activeProfileName: items.find((item) => item.id === activeProfileId)?.name ?? null,
      mixedPort: settings.mixedPort, sysProxyEnabled: proxy.enabled, tunEnabled: settings.tun.enable,
      silentDaemonEnabled: settings.silentDaemon
    };
  }

  async function proxyPayload(settings: Settings) {
    const [{ proxies }, { providers }] = await Promise.all([api.getProxies(), api.getProxyProviders()]);
    return formatProxiesPayload(proxies, providers, settings.mode);
  }

  async function applySettings(next: Settings, previous: Settings): Promise<Settings> {
    const coreKeys: Array<keyof Settings> = [
      'mode', 'mixedPort', 'httpPort', 'socksPort', 'controllerHost', 'controllerPort', 'controllerSecret',
      'allowLan', 'ipv6', 'unifiedDelay', 'tcpConcurrent', 'findProcessMode', 'geodataMode', 'logLevel',
      'silentDaemon', 'tun', 'dns'
    ];
    if (next.tun.enable) {
      const daemonStatus = await daemon.getStatus();
      if (!daemonStatus.running) {
        throw new Error('Privileged service is not running. Install it in Settings -> TUN & Service first.');
      }
    }
    const coreChanged = coreKeys.some((k) => JSON.stringify(previous[k]) !== JSON.stringify(next[k]));
    if (coreChanged) {
      const { items, activeProfileId } = profiles.list();
      const profile = items.find((item) => item.id === activeProfileId) ?? null;
      const applied = await applyRuntimeConfig(
        paths, core, next, profile ? profiles.readFile(profile.id) : null, profile, overrideHook
      );
      if (!applied.ok) throw new Error(applied.validationOutput.trim() || applied.error);
      const controllerChanged = previous.controllerHost !== next.controllerHost
        || previous.controllerPort !== next.controllerPort || previous.controllerSecret !== next.controllerSecret;
      try {
        const status = previous.silentDaemon !== next.silentDaemon
          ? await core.setSilentDaemon(next.silentDaemon, next)
          : await core.reloadOrRestart(next, controllerChanged);
        if (!status.running) throw new Error(status.lastError || 'Mihomo did not start');
      } catch (error) {
        await applyRuntimeConfig(
          paths, core, previous, profile ? profiles.readFile(profile.id) : null, profile, overrideHook
        ).catch(() => {});
        throw error;
      }
    }
    store.saveSettings(next);
    if (next.silentDaemon) core.syncLaunchAgentRunner(next);
    if (JSON.stringify(previous.sysProxy) !== JSON.stringify(next.sysProxy)
      || (next.sysProxy.enable && previous.mixedPort !== next.mixedPort)) {
      if (previous.sysProxy.enable || next.sysProxy.enable) await sysProxy.apply(next.sysProxy, next.mixedPort);
      sysProxy.configureGuard(next.sysProxy, next.mixedPort);
    }
    return next;
  }

  register(T.OPEN_UI, 'Open the Clash Verge app', empty, publicStatus);
  register(T.GET_STATUS, 'Read Clash Verge status', empty, publicStatus);
  register(T.APP_BOOTSTRAP, 'Load app state', empty, async (): Promise<BootstrapPayload> => {
    const settings = store.loadSettings();
    const { items, activeProfileId } = profiles.list();
    const [status, proxy, daemonStatus] = await Promise.all([
      core.getStatus(settings),
      sysProxy.getStatus(settings.sysProxy, settings.mixedPort),
      daemon.getStatus()
    ]);
    return {
      settings, core: status, sysProxy: proxy, daemon: daemonStatus,
      profiles: items, activeProfileId, overrides: store.loadOverrides(),
      proxies: status.running ? await proxyPayload(settings) : null, dataDir: paths.dataDir, pluginRoot: paths.pluginRoot,
      terminalProxyCommand: buildTerminalProxyCommand(settings.sysProxy.host, settings.mixedPort)
    };
  });
  register(T.APP_CORE_CONTROL, 'Control Mihomo', z.object({
    action: z.enum(['start', 'stop', 'restart', 'set_silent_daemon']), silentDaemon: flag.optional()
  }), async ({ action, silentDaemon }) => {
    const settings = store.loadSettings();
    const syncConfig = async (targetSettings: Settings) => {
      const { items, activeProfileId } = profiles.list();
      const profile = items.find((item) => item.id === activeProfileId) ?? null;
      await applyRuntimeConfig(
        paths, core, targetSettings, profile ? profiles.readFile(profile.id) : null, profile, overrideHook
      );
    };
    switch (action) {
      case 'start':
        await syncConfig(settings);
        return core.ensureRunning(settings);
      case 'stop': return core.stop({ unloadLaunchAgent: true });
      case 'restart':
        await syncConfig(settings);
        return core.restart(settings);
      case 'set_silent_daemon': {
        if (silentDaemon === undefined) throw new Error('silentDaemon is required for set_silent_daemon');
        const nextSettings = { ...settings, silentDaemon };
        await syncConfig(nextSettings);
        const status = await core.setSilentDaemon(silentDaemon, nextSettings);
        if (status.running) store.updateSettings({ silentDaemon });
        return status;
      }
    }
  });
  register(T.APP_SYSPROXY_CONTROL, 'Configure the system proxy', sysProxyPatch, async (patch) => {
    const settings = store.loadSettings();
    const next = { ...settings.sysProxy, ...patch };
    const result = await sysProxy.apply(next, settings.mixedPort);
    if (result.error) throw new Error(result.error);
    store.updateSettings({ sysProxy: next });
    if (settings.silentDaemon) core.syncLaunchAgentRunner({ ...settings, sysProxy: next });
    sysProxy.configureGuard(next, settings.mixedPort);
    return { ...result, guardRunning: next.enable && next.guard };
  });
  register(T.APP_PROFILES_LIST, 'List profiles', empty, () => profiles.list());
  register(T.APP_PROFILES_IMPORT_URL, 'Import a subscription', remoteOptions.extend({ url: z.url() }), (args) => profiles.importUrl(args));
  register(T.APP_PROFILES_IMPORT_LOCAL, 'Import a YAML profile', z.object({ name, content: text }), (args) => profiles.importLocal(args));
  register(T.APP_PROFILES_UPDATE, 'Refresh a subscription', id, ({ id }) => profiles.update(id));
  register(T.APP_PROFILES_UPDATE_ALL, 'Refresh all subscriptions', empty, () => profiles.updateAll());
  register(T.APP_PROFILES_SELECT, 'Activate a profile', id, ({ id }) => profiles.select(id));
  register(T.APP_PROFILES_EDIT_META, 'Edit profile metadata', id.extend({ patch: profilePatch }), async ({ id, patch }) => {
    const before = profiles.list().items.find((item) => item.id === id);
    const normalizedPatch = {
      ...patch,
      ...(patch.mergeOverrideId === '' ? { mergeOverrideId: undefined } : {}),
      ...(patch.scriptOverrideId === '' ? { scriptOverrideId: undefined } : {})
    };
    const updated = profiles.editMeta(id, normalizedPatch);
    const isActive = profiles.list().activeProfileId === id;
    const overrideBindingChanged = before
      && (before.mergeOverrideId !== updated.mergeOverrideId || before.scriptOverrideId !== updated.scriptOverrideId);
    if (isActive && overrideBindingChanged) {
      try {
        await profiles.reapplyActive();
      } catch (error) {
        if (before) {
          profiles.editMeta(id, {
            mergeOverrideId: before.mergeOverrideId,
            scriptOverrideId: before.scriptOverrideId
          });
        }
        throw error;
      }
    }
    return updated;
  });
  register(T.APP_PROFILES_READ_FILE, 'Read profile YAML', id, ({ id }) => ({ content: profiles.readFile(id) }));
  register(T.APP_PROFILES_SAVE_FILE, 'Save profile YAML', id.extend({ content: text }), async ({ id, content }) => {
    await profiles.saveFile(id, content);
    return { ok: true };
  });
  register(T.APP_PROFILES_DELETE, 'Delete a profile', id, async ({ id }) => {
    await profiles.remove(id);
    return { ok: true };
  });
  register(T.APP_PROFILES_RUNTIME_PREVIEW, 'Read generated Mihomo YAML', id.partial(), async ({ id }) => ({
    yamlText: await profiles.getRuntimePreview(id)
  }));
  register(T.APP_PROXIES_GET, 'List proxy groups, nodes and providers', empty, () => proxyPayload(store.loadSettings()));
  register(T.APP_PROXIES_SELECT, 'Select a proxy node', z.object({ groupName: name, proxyName: name }), async ({ groupName, proxyName }) => {
    await api.selectProxy(groupName, proxyName);
    store.updateSettings({ selectedNodes: { [groupName]: proxyName } });
    return { ok: true };
  });
  register(T.APP_PROXIES_TEST_NODE, 'Measure proxy delay', delayOptions.extend({ proxyName: name }), async ({ proxyName, url, timeoutMs }) => {
    const settings = store.loadSettings();
    return { delay: await api.testProxyDelay(proxyName, url ?? settings.defaultLatencyTestUrl, timeoutMs ?? settings.defaultLatencyTimeoutMs) };
  });
  register(T.APP_PROXIES_TEST_GROUP, 'Measure proxy group delays', delayOptions.extend({ groupName: name }), async ({ groupName, url, timeoutMs }) => {
    const settings = store.loadSettings();
    return { delays: await api.testGroupDelay(groupName, url ?? settings.defaultLatencyTestUrl, timeoutMs ?? settings.defaultLatencyTimeoutMs) };
  });
  register(T.APP_PROXIES_SET_MODE, 'Change proxy mode', z.object({ mode }), async ({ mode }) => {
    await api.patchConfigs({ mode });
    store.updateSettings({ mode });
    return { mode };
  });
  register(T.APP_PROXIES_UPDATE_PROVIDER, 'Refresh a proxy provider', z.object({ name }), async ({ name }) => {
    await api.updateProxyProvider(name);
    return { ok: true };
  });

  const overrideKind = z.enum(['merge', 'script']);
  const overrideScope = z.enum(['global', 'profile']);
  register(T.APP_OVERRIDES_LIST, 'List config overrides', empty, () => ({ items: overrides.list() }));
  register(T.APP_OVERRIDES_READ, 'Read an override file', id, ({ id }) => overrides.read(id));
  register(T.APP_OVERRIDES_SAVE, 'Create or update an override', z.object({
    id: name.optional(),
    name,
    kind: overrideKind,
    scope: overrideScope,
    enabled: flag.optional(),
    content: text
  }), async (input) => {
    const previousList = overrides.list();
    const existing = input.id ? previousList.find((entry) => entry.id === input.id) : undefined;
    const previousFilePath = existing ? join(paths.overridesDir, existing.file) : null;
    const previousFileContent = previousFilePath && existsSync(previousFilePath)
      ? readFileSync(previousFilePath, 'utf8')
      : null;

    const saved = overrides.save(input);
    const { items: profileItems, activeProfileId } = profiles.list();
    const activeProfile = profileItems.find((item) => item.id === activeProfileId) ?? null;
    const affectsActive = (saved.scope === 'global' && (saved.enabled || existing?.enabled))
      || (activeProfile?.mergeOverrideId === saved.id || activeProfile?.scriptOverrideId === saved.id);

    if (affectsActive) {
      const settings = store.loadSettings();
      const status = await core.getStatus(settings);
      if (status.running) {
        try {
          await profiles.reapplyActive();
        } catch (error) {
          overrides.restoreSnapshot(previousList, {
            path: previousFilePath ?? join(paths.overridesDir, saved.file),
            content: previousFileContent
          });
          throw error;
        }
      }
    }
    return saved;
  });
  register(T.APP_OVERRIDES_DELETE, 'Delete an override', id, async ({ id }) => {
    const { affectedActive } = overrides.remove(id);
    if (affectedActive) {
      const settings = store.loadSettings();
      if ((await core.getStatus(settings)).running) {
        await profiles.reapplyActive();
      }
    }
    return { ok: true };
  });
  register(T.APP_OVERRIDES_DRY_RUN, 'Dry-run override pipeline without replacing runtime config', z.object({
    profileId: name.optional(),
    draft: z.object({
      id: name.optional(),
      name: text.optional(),
      kind: overrideKind,
      scope: overrideScope,
      enabled: flag.optional(),
      content: text
    }).optional()
  }), ({ profileId, draft }) => overrides.dryRun({ profileId, draft }, (profile) => profiles.readFile(profile.id)));

  register(T.APP_TELEMETRY_POLL, 'Poll live traffic, memory, connections and logs', z.object({
    sinceLogId: z.number().int().nonnegative().optional(),
    logLevel: z.enum(['debug', 'info', 'warning', 'error', 'silent']).optional(),
    clearLogs: flag.optional(),
    clearClosed: flag.optional()
  }), (args) => telemetry.poll({
    ...args,
    logLevel: args.logLevel ?? store.loadSettings().logLevel
  }));
  register(T.APP_CONNECTIONS_CLOSE, 'Close one or all active connections', z.object({
    id: name.optional()
  }), async ({ id: connId }) => {
    if (connId) await api.closeConnection(connId);
    else await api.closeAllConnections();
    return { ok: true };
  });
  register(T.APP_RULES_GET, 'List active routing rules and rule providers', empty, async () => {
    const [{ rules }, { providers }] = await Promise.all([api.getRules(), api.getRuleProviders()]);
    return { rules: rules ?? [], providers: providers ?? {} };
  });
  register(T.APP_RULES_UPDATE_PROVIDER, 'Refresh one or all rule providers', z.object({
    name: name.optional()
  }), async ({ name: providerName }) => {
    if (providerName && providerName !== '__all__') {
      await api.updateRuleProvider(providerName);
      return { ok: true, updated: [providerName] };
    }
    const { providers } = await api.getRuleProviders();
    const names = Object.keys(providers ?? {});
    const updated: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    for (const itemName of names) {
      try {
        await api.updateRuleProvider(itemName);
        updated.push(itemName);
      } catch (error) {
        failed.push({ name: itemName, error: (error as Error).message });
      }
    }
    return { ok: failed.length === 0, updated, failed };
  });
  register(T.APP_TEST_SITES, 'Test site reachability and latency via local proxy', z.object({
    sites: z.array(z.object({ id: name, name, url: z.url(), builtin: flag.optional() })).optional(),
    timeoutMs: timeout.optional()
  }), async ({ sites, timeoutMs }) => {
    const settings = store.loadSettings();
    const targetSites = sites?.length ? sites : settings.testSites;
    return { results: await telemetry.testSites(targetSites, settings, timeoutMs ?? 8000) };
  });
  register(T.APP_TEST_IP, 'Check current exit IP and location via proxy', z.object({
    timeoutMs: timeout.optional()
  }), ({ timeoutMs }) => telemetry.testIp(store.loadSettings(), { timeoutMs }));
  register(T.APP_SETTINGS_GET, 'Read app settings', empty, () => store.loadSettings());
  register(T.APP_SETTINGS_UPDATE, 'Update app settings', settingsPatch.extend({ patch: settingsPatch.optional() }), (args) => {
    const { patch, ...direct } = args;
    const updates = patch ?? direct;
    const previous = store.loadSettings();
    const cleaned: Partial<Settings> = {
      ...updates,
      ...(updates.httpPort === null || updates.httpPort === 0 ? { httpPort: undefined } : {}),
      ...(updates.socksPort === null || updates.socksPort === 0 ? { socksPort: undefined } : {})
    } as Partial<Settings>;
    return applySettings({
      ...previous, ...cleaned,
      sysProxy: { ...previous.sysProxy, ...cleaned.sysProxy },
      tun: { ...previous.tun, ...cleaned.tun },
      dns: { ...previous.dns, ...cleaned.dns },
      webdav: { ...previous.webdav, ...cleaned.webdav },
      selectedNodes: { ...previous.selectedNodes, ...cleaned.selectedNodes }
    }, previous);
  });

  async function applyRestoredSettings(previous: Settings, restored: Settings): Promise<void> {
    const safeRestored = restored.tun.enable && !(await daemon.getStatus()).running
      ? store.updateSettings({ tun: { enable: false } })
      : restored;
    const { items, activeProfileId } = profiles.list();
    const profile = items.find((item) => item.id === activeProfileId) ?? null;
    const applied = await applyRuntimeConfig(
      paths, core, safeRestored, profile ? profiles.readFile(profile.id) : null, profile, overrideHook
    );
    if (!applied.ok) throw new Error(applied.validationOutput.trim() || applied.error);
    const current = await core.getStatus(previous);
    if (current.running) {
      const controllerChanged = previous.controllerHost !== safeRestored.controllerHost
        || previous.controllerPort !== safeRestored.controllerPort
        || previous.controllerSecret !== safeRestored.controllerSecret;
      await core.reloadOrRestart(safeRestored, controllerChanged);
    }
    if (safeRestored.silentDaemon) core.syncLaunchAgentRunner(safeRestored);
    sysProxy.configureGuard(safeRestored.sysProxy, safeRestored.mixedPort);
  }

  register(T.APP_SERVICE_STATUS, 'Read privileged daemon status', empty, () => daemon.getStatus());
  register(T.APP_SERVICE_INSTALL, 'Install privileged LaunchDaemon service', empty, async () => {
    const status = await daemon.install();
    const settings = store.loadSettings();
    if (settings.silentDaemon) core.syncLaunchAgentRunner(settings);
    return status;
  });
  register(T.APP_SERVICE_UNINSTALL, 'Uninstall privileged LaunchDaemon service', empty, async () => {
    const previous = store.loadSettings();
    if (await daemon.getPid()) {
      await daemon.stop();
    }
    if (previous.tun.enable) {
      const next = store.updateSettings({ tun: { enable: false } });
      const { items, activeProfileId } = profiles.list();
      const profile = items.find((item) => item.id === activeProfileId) ?? null;
      await applyRuntimeConfig(
        paths, core, next, profile ? profiles.readFile(profile.id) : null, profile, overrideHook
      ).catch(() => {});
    }
    return daemon.uninstall();
  });
  register(T.APP_UPDATER_CHECK, 'Check Mihomo and Geo database updates', empty, () => updater.checkUpdates(store.loadSettings()));
  register(T.APP_UPDATER_APPLY, 'Apply Mihomo or Geo database update', z.object({
    target: z.enum(['mihomo', 'geo', 'all'])
  }), ({ target }) => updater.applyUpdate(target, store.loadSettings()));
  register(T.APP_BACKUP_EXPORT, 'Export local configuration backup', empty, () => {
    const { filename, content } = backup.exportLocal();
    return { filename, content };
  });
  register(T.APP_BACKUP_IMPORT, 'Import local configuration backup', z.object({ content: text }), async ({ content }) => {
    const previous = store.loadSettings();
    const restored = backup.importLocal(content);
    await applyRestoredSettings(previous, restored.settings);
    return { ok: true, profileCount: restored.profileCount, overrideCount: restored.overrideCount };
  });
  register(T.APP_BACKUP_WEBDAV, 'Manage WebDAV configuration backups', z.object({
    action: z.enum(['test', 'list', 'upload', 'restore', 'delete']),
    name: name.optional(),
    config: webdavPatch.optional()
  }), async ({ action, name: backupName, config }) => {
    const previous = store.loadSettings();
    const effective = { ...previous.webdav, ...config };
    switch (action) {
      case 'test': return backup.testWebDav(effective);
      case 'list': return backup.listWebDav(effective);
      case 'upload': return backup.uploadWebDav(effective);
      case 'restore': {
        if (!backupName) throw new Error('Backup name is required for restore');
        const restored = await backup.restoreWebDav(effective, backupName);
        await applyRestoredSettings(previous, restored.settings);
        return { ok: true, profileCount: restored.profileCount, overrideCount: restored.overrideCount };
      }
      case 'delete': {
        if (!backupName) throw new Error('Backup name is required for delete');
        return backup.deleteWebDav(effective, backupName);
      }
    }
  });

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...tools.values()].map(({ definition }) => definition) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const tool = tools.get(params.name);
      if (!tool) throw new Error(`Unknown tool: ${params.name}`);
      const structuredContent: Record<string, unknown> = { ...await tool.call(params.arguments ?? {}) };
      const message = params.name === T.OPEN_UI ? 'Clash Verge UI is ready.'
        : params.name === T.GET_STATUS ? `Mihomo is ${structuredContent.running ? 'running' : 'stopped'}.` : 'Done.';
      return { content: [{ type: 'text' as const, text: message }], structuredContent };
    } catch (error) {
      const message = (error as Error).message;
      return { isError: true, content: [{ type: 'text' as const, text: message }], structuredContent: { error: message } };
    }
  });
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [{ uri: UI_RESOURCE_URI, name: 'Clash Verge UI', mimeType: UI_RESOURCE_MIME, _meta: uiMeta }]
  }));
  server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
    if (params.uri !== UI_RESOURCE_URI) throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${params.uri}`);
    const configured = process.env.CLASH_VERGE_UI_HTML;
    const file = [configured, join(paths.pluginRoot, 'dist/ui/index.html'), join(paths.pluginRoot, 'packages/ui/dist/index.html')]
      .find((candidate) => candidate && existsSync(candidate));
    const html = configured?.trimStart().startsWith('<') ? configured : file ? readFileSync(file, 'utf8') : undefined;
    if (!html) throw new McpError(ErrorCode.InternalError, 'Clash Verge UI artifact is missing');
    return { contents: [{ uri: UI_RESOURCE_URI, mimeType: UI_RESOURCE_MIME, text: html, _meta: uiMeta }] };
  });

  function reportError(error: unknown): void {
    console.error(error instanceof Error ? error.message : String(error));
  }

  if (options?.autoStartCore !== false) {
    autoStartPromise = Promise.resolve().then(async () => {
      const settings = store.loadSettings();
      const status = await core.ensureRunning(settings);
      if (status.lastError) reportError(status.lastError);
      if (!disposed && status.running && settings.sysProxy.enable) {
        await sysProxy.apply(settings.sysProxy, settings.mixedPort, { allowElevation: false });
      }
      if (!disposed) {
        sysProxy.configureGuard(settings.sysProxy, settings.mixedPort);
        profiles.startAutoUpdateScheduler(reportError);
      }
    }).catch(reportError);
  }
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= (async () => {
    disposed = true;
    telemetry.dispose();
    profiles.stopAutoUpdateScheduler();
    sysProxy.stopGuard();
    await autoStartPromise;
    profiles.stopAutoUpdateScheduler();
    sysProxy.stopGuard();
    await core.dispose(store.loadSettings().stopCoreOnExit);
  })();
  server.onclose = () => { void dispose().catch(reportError); };
  if (isDirectRun) {
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void dispose().then(() => server.close()).then(() => process.exit(0), (error) => {
        reportError(error);
        process.exit(1);
      });
    };
    process.stdin.once('end', shutdown);
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }
  return server;
}

const isDirectRun = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const server = createClashVergeServer({ autoStartCore: !process.argv.includes('--no-autostart') });
  await server.connect(new StdioServerTransport());
}
