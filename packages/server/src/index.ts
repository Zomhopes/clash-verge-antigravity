import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  APP_ONLY_META, LAUNCH_DAEMON_LABEL, OPEN_UI_META, TOOL_NAMES as T, UI_RESOURCE_MIME, UI_RESOURCE_URI,
  type BootstrapPayload, type PublicStatusSummary, type Settings, type ToolName
} from '@clashtool/shared';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema,
  type Tool
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { findAntigravityPids, installAppWatcher, runAppWatcherLoop, uninstallAppWatcher } from './app-watcher.js';
import { BackupManager } from './backup.js';
import { applyRuntimeConfig } from './config-builder.js';
import { CoreManager } from './core-manager.js';
import { DaemonClient } from './daemon-client.js';
import { formatProxiesPayload, MihomoApiClient } from './mihomo-api.js';
import { OverrideEngine } from './override-engine.js';
import { resolveAppPaths, type AppPaths } from './paths.js';
import { ProfileManager } from './profile-manager.js';
import { PluginStore } from './store.js';
import { buildTerminalProxyCommand, SysProxyManager } from './sysproxy.js';
import { TelemetryHub } from './telemetry-hub.js';
import { AssetUpdater } from './updater.js';

const text = z.string();
const name = text.min(1);
const httpUrl = z.url().refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https');
const safeHost = name.refine(
  (h) => !/\s/.test(h) && !h.startsWith('-') && !h.includes('://') && /^[a-zA-Z0-9.:\[\]-]+$/.test(h),
  'Invalid host'
);
const flag = z.boolean();
const strings = z.array(text);
const port = z.number().int().min(0).max(65535);
const mode = z.enum(['rule', 'global', 'direct']);
const timeout = z.number().int().min(1).max(120000);
const empty = z.object({});
const id = z.object({ id: name });
const sysProxyPatch = z.object({
  enable: flag, guard: flag, guardIntervalSec: z.number().int().positive(), bypass: strings, host: safeHost
}).partial();
const remoteOptions = z.object({
  name, userAgent: text, updateIntervalHours: z.number().nonnegative(), useProxyForUpdate: flag, allowInsecure: flag
}).partial();
const profilePatch = remoteOptions.extend({
  url: httpUrl.optional(), mergeOverrideId: text.optional(), scriptOverrideId: text.optional()
});
const optionalPort = port.nullable();
const webdavPatch = z.object({ url: text, username: text, password: text, directory: text }).partial();
const settingsPatch = z.object({
  language: z.enum(['auto', 'zh-CN', 'en-US']), mode, mixedPort: port.min(1), httpPort: optionalPort, socksPort: optionalPort,
  controllerHost: safeHost, controllerPort: port.min(1), controllerSecret: text,
  allowLan: flag, ipv6: flag, unifiedDelay: flag, tcpConcurrent: flag, geodataMode: flag,
  findProcessMode: z.enum(['strict', 'always', 'off']), logLevel: z.enum(['debug', 'info', 'warning', 'error', 'silent']),
  silentDaemon: flag, stopCoreOnExit: flag, defaultLatencyTestUrl: httpUrl, defaultLatencyTimeoutMs: timeout,
  mihomoChannel: z.enum(['release', 'alpha']), sysProxy: sysProxyPatch,
  tun: z.object({
    enable: flag, stack: z.enum(['gvisor', 'system', 'mixed']),
    device: text.refine((d) => d === '' || process.platform !== 'darwin' || /^utun\d*$/.test(d), 'macOS TUN device must be utun[0-9]* or empty'),
    autoRoute: flag, strictRoute: flag, autoDetectInterface: flag, dnsHijack: strings,
    mtu: z.number().int().min(1280).max(65535)
  }).partial(),
  dns: z.object({
    override: flag, enable: flag, ipv6: flag, enhancedMode: z.enum(['fake-ip', 'redir-host']), fakeIpRange: text,
    fakeIpFilter: strings, defaultNameserver: strings, nameserver: strings, fallback: strings,
    fallbackFilterGeoip: flag, fallbackFilterGeoipCode: text, rawYaml: text
  }).partial(),
  webdav: webdavPatch,
  selectedNodes: z.record(text, text),
  testSites: z.array(z.object({ id: name, name, url: httpUrl, builtin: flag.optional() }))
}).partial();

const uiMeta = { ui: { prefersBorder: false } };
const delayOptions = z.object({ url: httpUrl.optional(), timeoutMs: timeout.optional() });

function assertDistinctPorts(settings: Settings): void {
  const entries: Array<[string, number]> = [
    ['Mixed port', settings.mixedPort],
    ['Controller port', settings.controllerPort]
  ];
  if (settings.httpPort !== undefined) entries.push(['HTTP port', settings.httpPort]);
  if (settings.socksPort !== undefined) entries.push(['SOCKS port', settings.socksPort]);
  const seen = new Map<number, string>();
  for (const [label, value] of entries) {
    const existing = seen.get(value);
    if (existing) {
      throw new Error(`Port conflict: ${label} and ${existing} cannot both use port ${value}`);
    }
    seen.set(value, label);
  }
}

export function createClashtoolServer(options?: {
  pluginRoot?: string; dataDir?: string; homeDir?: string; autoStartCore?: boolean;
}): Server {
  const paths = resolveAppPaths(options);
  const store = new PluginStore(paths);
  const instanceId = `${process.pid}-${randomBytes(6).toString('hex')}`;
  try { store.registerInstance(instanceId); } catch {}
  const daemon = new DaemonClient(paths);
  const core = new CoreManager(paths, { daemonDelegate: daemon });
  const overrides = new OverrideEngine(paths, store, core);
  const overrideHook = overrides.createHook();
  const profiles = new ProfileManager(paths, store, core, { overrideHook });
  const sysProxy = new SysProxyManager(undefined, daemon, store);
  const updater = new AssetUpdater(paths, core);
  const backup = new BackupManager(paths, store);
  const getControllerEndpoint = () => {
    const settings = store.loadSettings();
    return { host: settings.controllerHost, port: settings.controllerPort, secret: settings.controllerSecret };
  };
  const api = new MihomoApiClient(getControllerEndpoint);
  const telemetry = new TelemetryHub(getControllerEndpoint);
  const server = new Server({ name: 'clashtool', version: '1.0.0' }, { capabilities: { tools: {}, resources: {} } });
  const tools = new Map<string, { definition: Tool; call: (args: unknown) => object | Promise<object> }>();
  let autoStartPromise: Promise<void> = Promise.resolve();
  const autoStartEnabled = options?.autoStartCore !== false;
  const shouldManageWatcher = isDirectRun && autoStartEnabled;
  const syncWatcherState = (silentDaemon: boolean) => {
    if (!shouldManageWatcher) return;
    if (silentDaemon) void uninstallAppWatcher(paths).catch(reportError);
    else void installAppWatcher(paths, fileURLToPath(import.meta.url)).catch(reportError);
  };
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

  async function awaitAutoStart(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        autoStartPromise,
        new Promise<void>((resolveWait) => {
          timer = setTimeout(resolveWait, 10_000);
          timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function syncActiveRuntimeConfig(targetSettings: Settings) {
    const { items, activeProfileId } = profiles.list();
    const profile = items.find((item) => item.id === activeProfileId) ?? null;
    return applyRuntimeConfig(
      paths, core, targetSettings, profile ? profiles.readFile(profile.id) : null, profile, overrideHook
    );
  }

  async function restoreSelectedNodes(settings: Settings): Promise<void> {
    const entries = Object.entries(settings.selectedNodes);
    if (!entries.length) return;
    await Promise.allSettled(entries.map(([group, node]) => api.selectProxy(group, node)));
  }

  async function publicStatus(): Promise<PublicStatusSummary> {
    await awaitAutoStart();
    const settings = store.loadSettings();
    const { items, activeProfileId } = profiles.list();
    const profileName = items.find((item) => item.id === activeProfileId)?.name;
    const [status, proxy] = await Promise.all([core.getStatus(settings), sysProxy.getStatus(settings.sysProxy, settings.mixedPort)]);
    return {
      running: status.running, hostingMode: status.hostingMode, version: status.version, mode: settings.mode,
      activeProfileName: profileName && !/https?:\/\//i.test(profileName) ? profileName : null,
      mixedPort: settings.mixedPort, sysProxyEnabled: proxy.enabled, tunEnabled: settings.tun.enable,
      silentDaemonEnabled: settings.silentDaemon
    };
  }

  async function proxyPayload(settings: Settings) {
    const [{ proxies }, { providers }] = await Promise.all([api.getProxies(), api.getProxyProviders()]);
    return formatProxiesPayload(proxies, providers, settings.mode);
  }

  async function applySettings(next: Settings, previous: Settings): Promise<Settings> {
    assertDistinctPorts(next);
    const coreKeys: Array<keyof Settings> = [
      'mode', 'mixedPort', 'httpPort', 'socksPort', 'controllerHost', 'controllerPort', 'controllerSecret',
      'allowLan', 'ipv6', 'unifiedDelay', 'tcpConcurrent', 'findProcessMode', 'geodataMode', 'logLevel',
      'silentDaemon', 'tun', 'dns'
    ];
    if (next.tun.enable) {
      if (!daemon.isWorkDirAllowed()) {
        throw new Error('Privileged service is bound to a different data directory. Reinstall it in Settings -> TUN & Service.');
      }
      const daemonStatus = await daemon.getStatus();
      if (!daemonStatus.running) {
        throw new Error('Privileged service is not running. Install it in Settings -> TUN & Service first.');
      }
    }
    const coreChanged = coreKeys.some((k) => JSON.stringify(previous[k]) !== JSON.stringify(next[k]));
    if (coreChanged) {
      const wasRunning = (await core.getStatus(previous)).running;
      const applied = await syncActiveRuntimeConfig(next);
      if (!applied.ok) throw new Error(applied.validationOutput.trim() || applied.error);
      const controllerChanged = previous.controllerHost !== next.controllerHost
        || previous.controllerPort !== next.controllerPort || previous.controllerSecret !== next.controllerSecret;
      try {
        const status = previous.silentDaemon !== next.silentDaemon
          ? await core.setSilentDaemon(next.silentDaemon, next)
          : await core.reloadOrRestart(next, controllerChanged, previous);
        if (!status.running || status.lastError) {
          throw new Error(status.lastError || 'Mihomo did not start');
        }
        await restoreSelectedNodes(next);
      } catch (error) {
        await syncActiveRuntimeConfig(previous).catch(() => {});
        if (wasRunning && !(await core.getStatus(previous)).running) {
          await core.ensureRunning(previous).catch(() => {});
        }
        throw error;
      }
    }
    if (JSON.stringify(previous.sysProxy) !== JSON.stringify(next.sysProxy)
      || (next.sysProxy.enable && previous.mixedPort !== next.mixedPort)) {
      if (previous.sysProxy.enable || next.sysProxy.enable) {
        const proxyStatus = await sysProxy.apply(next.sysProxy, next.mixedPort);
        if (proxyStatus.error) {
          if (coreChanged) {
            const rollback = await syncActiveRuntimeConfig(previous);
            if (!rollback.ok) throw new Error(rollback.validationOutput.trim() || rollback.error);
            const status = previous.silentDaemon !== next.silentDaemon
              ? await core.setSilentDaemon(previous.silentDaemon, previous)
              : await core.restart(previous);
            if (!status.running || status.lastError) throw new Error(status.lastError || 'Mihomo rollback failed');
          }
          throw new Error(proxyStatus.error);
        }
      }
      sysProxy.configureGuard(next.sysProxy, next.mixedPort);
    }
    const saved = store.saveSettings({ ...next, stopCoreOnExit: !next.silentDaemon });
    if (saved.silentDaemon) core.syncLaunchAgentRunner(saved);
    syncWatcherState(saved.silentDaemon);
    return saved;
  }

  register(T.OPEN_UI, 'Open the Clashtool app', empty, publicStatus);
  register(T.GET_STATUS, 'Read Clashtool status', empty, publicStatus);
  register(T.APP_BOOTSTRAP, 'Load app state', empty, async (): Promise<BootstrapPayload> => {
    await awaitAutoStart();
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
      proxies: status.running ? await proxyPayload(settings).catch(() => null) : null,
      dataDir: paths.dataDir, pluginRoot: paths.pluginRoot,
      terminalProxyCommand: buildTerminalProxyCommand(settings.sysProxy.host, settings.mixedPort)
    };
  });
  register(T.APP_CORE_CONTROL, 'Control Mihomo', z.object({
    action: z.enum(['start', 'stop', 'restart', 'set_silent_daemon']), silentDaemon: flag.optional()
  }), async ({ action, silentDaemon }) => {
    const settings = store.loadSettings();
    const syncConfig = async (targetSettings: Settings) => {
      const applied = await syncActiveRuntimeConfig(targetSettings);
      if (!applied.ok) throw new Error(applied.validationOutput.trim() || applied.error || 'Failed to build runtime config');
    };
    switch (action) {
      case 'start': {
        await syncConfig(settings);
        const status = await core.ensureRunning(settings);
        if (status.running && !status.lastError) {
          await restoreSelectedNodes(settings);
          if (settings.sysProxy.enable) {
            const sp = await sysProxy.getStatus(settings.sysProxy, settings.mixedPort);
            if (!sp.enabled) await sysProxy.apply(settings.sysProxy, settings.mixedPort, { allowElevation: false });
            sysProxy.configureGuard(settings.sysProxy, settings.mixedPort);
          }
        }
        return status;
      }
      case 'stop': {
        sysProxy.stopGuard();
        if (settings.sysProxy.enable) {
          await sysProxy.apply({ ...settings.sysProxy, enable: false }, settings.mixedPort, { allowElevation: false }).catch(() => {});
        }
        return core.stop({ unloadLaunchAgent: true });
      }
      case 'restart': {
        await syncConfig(settings);
        const status = await core.restart(settings);
        if (status.running && !status.lastError) {
          await restoreSelectedNodes(settings);
        }
        return status;
      }
      case 'set_silent_daemon': {
        if (silentDaemon === undefined) throw new Error('silentDaemon is required for set_silent_daemon');
        const nextSettings = { ...settings, silentDaemon };
        await syncConfig(nextSettings);
        const status = await core.setSilentDaemon(silentDaemon, nextSettings);
        if (status.running && !status.lastError) {
          store.updateSettings({ silentDaemon, stopCoreOnExit: !silentDaemon });
          await restoreSelectedNodes(nextSettings);
          syncWatcherState(silentDaemon);
        }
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
  register(T.APP_PROFILES_IMPORT_URL, 'Import a subscription', remoteOptions.extend({ url: httpUrl }), (args) => profiles.importUrl(args));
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
    const next = store.updateSettings({ mode });
    await syncActiveRuntimeConfig(next).catch(() => {});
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
    const affectsActive = (saved.scope === 'global' && saved.enabled)
      || (existing?.scope === 'global' && existing.enabled)
      || (activeProfile?.mergeOverrideId === saved.id || activeProfile?.scriptOverrideId === saved.id);

    if (affectsActive) {
      const settings = store.loadSettings();
      const status = await core.getStatus(settings);
      try {
        if (status.running) {
          await profiles.reapplyActive();
        } else {
          const applied = await syncActiveRuntimeConfig(settings);
          if (!applied.ok) throw new Error(applied.validationOutput.trim() || applied.error);
        }
      } catch (error) {
        if (existing && existing.file !== saved.file) {
          rmSync(join(paths.overridesDir, saved.file), { force: true });
        }
        overrides.restoreSnapshot(previousList, {
          path: previousFilePath ?? join(paths.overridesDir, saved.file),
          content: previousFileContent
        });
        throw error;
      }
    }
    return saved;
  });
  register(T.APP_OVERRIDES_DELETE, 'Delete an override', id, async ({ id }) => {
    const previousList = overrides.list();
    const target = previousList.find((entry) => entry.id === id);
    const previousFilePath = target ? join(paths.overridesDir, target.file) : null;
    const previousFileContent = previousFilePath && existsSync(previousFilePath)
      ? readFileSync(previousFilePath, 'utf8')
      : null;
    const previousProfiles = store.loadProfiles();
    const { affectedActive } = overrides.remove(id);
    if (affectedActive) {
      const settings = store.loadSettings();
      try {
        if ((await core.getStatus(settings)).running) {
          await profiles.reapplyActive();
        } else {
          const applied = await syncActiveRuntimeConfig(settings);
          if (!applied.ok) throw new Error(applied.validationOutput.trim() || applied.error);
        }
      } catch (error) {
        if (previousFilePath) {
          overrides.restoreSnapshot(previousList, { path: previousFilePath, content: previousFileContent });
        }
        store.saveProfiles(previousProfiles);
        throw error;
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
    sites: z.array(z.object({ id: name, name, url: httpUrl, builtin: flag.optional() })).optional(),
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

  async function applyRestoredSettings(result: ReturnType<BackupManager['importLocal']>) {
    const { previous, settings: restored, profileCount, overrideCount } = result;
    let coreChanged = false;
    let proxyChanged = false;
    const proxyOptions = { allowElevation: false };
    sysProxy.stopGuard();
    try {
      settingsPatch.parse(restored);
      assertDistinctPorts(restored);
      const next = restored.tun.enable && !(await daemon.isRunning())
        ? store.updateSettings({ tun: { enable: false } })
        : restored;
      const applied = await syncActiveRuntimeConfig(next);
      if (!applied.ok) throw new Error(applied.validationOutput.trim() || applied.error);
      if ((await core.getStatus(previous)).running) {
        const controllerChanged = previous.controllerHost !== next.controllerHost
          || previous.controllerPort !== next.controllerPort || previous.controllerSecret !== next.controllerSecret;
        coreChanged = true;
        const status = previous.silentDaemon !== next.silentDaemon
          ? await core.setSilentDaemon(next.silentDaemon, next)
          : await core.reloadOrRestart(next, controllerChanged, previous);
        if (!status.running || status.lastError) {
          throw new Error(status.lastError || 'Mihomo did not start after restore');
        }
        await restoreSelectedNodes(next);
      }
      if ((previous.sysProxy.enable || next.sysProxy.enable)
        && (JSON.stringify(previous.sysProxy) !== JSON.stringify(next.sysProxy) || previous.mixedPort !== next.mixedPort)) {
        proxyChanged = true;
        const proxy = await sysProxy.apply(next.sysProxy, next.mixedPort, proxyOptions);
        if (proxy.error) throw new Error(proxy.error);
      }
      if (next.silentDaemon) core.syncLaunchAgentRunner(next);
      sysProxy.configureGuard(next.sysProxy, next.mixedPort);
      syncWatcherState(next.silentDaemon);
      return { ok: true, profileCount, overrideCount };
    } catch (error) {
      result.rollback();
      const failures: string[] = [];
      if (coreChanged) {
        try {
          const status = previous.silentDaemon !== restored.silentDaemon
            ? await core.setSilentDaemon(previous.silentDaemon, previous)
            : await core.restart(previous);
          if (!status.running || status.lastError) throw new Error(status.lastError || 'Mihomo did not restart');
          await restoreSelectedNodes(previous);
        } catch (failure) {
          failures.push(String(failure));
        }
      }
      if (proxyChanged) {
        const proxy = await sysProxy.apply(previous.sysProxy, previous.mixedPort, proxyOptions);
        if (proxy.error) failures.push(proxy.error);
      }
      sysProxy.configureGuard(previous.sysProxy, previous.mixedPort);
      if (failures.length) throw new Error(`${String(error)}. Rollback failed: ${failures.join(', ')}`);
      throw error;
    }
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
    const wasRunningUnderDaemon = Boolean(await daemon.getPid());
    if (wasRunningUnderDaemon) {
      await daemon.stop();
    }
    let effective = previous;
    if (previous.tun.enable) {
      effective = store.updateSettings({ tun: { enable: false } });
      await syncActiveRuntimeConfig(effective).catch(() => {});
    }
    const status = await daemon.uninstall();
    if (wasRunningUnderDaemon) {
      await syncActiveRuntimeConfig(effective).catch(() => {});
      await core.ensureRunning(effective).catch(reportError);
    }
    return status;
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
    return applyRestoredSettings(backup.importLocal(content));
  });
  register(T.APP_BACKUP_WEBDAV, 'Manage WebDAV configuration backups', z.object({
    action: z.enum(['test', 'list', 'upload', 'restore', 'delete']),
    name: name.optional(),
    config: webdavPatch.optional(),
    passphrase: text.optional()
  }), async ({ action, name: backupName, config, passphrase = '' }) => {
    const previous = store.loadSettings();
    const effective = { ...previous.webdav, ...config };
    switch (action) {
      case 'test': return backup.testWebDav(effective);
      case 'list': return backup.listWebDav(effective);
      case 'upload': return backup.uploadWebDav(effective, passphrase);
      case 'restore': {
        if (!backupName) throw new Error('Backup name is required for restore');
        return applyRestoredSettings(await backup.restoreWebDav(effective, backupName, passphrase));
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
      const message = params.name === T.OPEN_UI ? 'Clashtool UI is ready.'
        : params.name === T.GET_STATUS ? `Mihomo is ${structuredContent.running ? 'running' : 'stopped'}.` : 'Done.';
      return { content: [{ type: 'text' as const, text: message }], structuredContent };
    } catch (error) {
      const message = params.name === T.OPEN_UI || params.name === T.GET_STATUS
        ? 'Unable to read Clashtool status.'
        : error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: 'text' as const, text: message }], structuredContent: { error: message } };
    }
  });
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [{ uri: UI_RESOURCE_URI, name: 'Clashtool UI', mimeType: UI_RESOURCE_MIME, _meta: uiMeta }]
  }));
  server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
    if (params.uri !== UI_RESOURCE_URI) throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${params.uri}`);
    const configured = process.env.CLASHTOOL_UI_HTML ?? process.env.CLASH_VERGE_UI_HTML;
    const file = [configured, join(paths.pluginRoot, 'dist/ui/index.html'), join(paths.pluginRoot, 'packages/ui/dist/index.html')]
      .find((candidate) => candidate && existsSync(candidate));
    const html = configured?.trimStart().startsWith('<') ? configured : file ? readFileSync(file, 'utf8') : undefined;
    if (!html) throw new McpError(ErrorCode.InternalError, 'Clashtool UI artifact is missing');
    return { contents: [{ uri: UI_RESOURCE_URI, mimeType: UI_RESOURCE_MIME, text: html, _meta: uiMeta }] };
  });

  function reportError(error: unknown): void {
    console.error(error instanceof Error ? error.message : String(error));
  }

  if (options?.autoStartCore !== false) {
    autoStartPromise = Promise.resolve().then(async () => {
      if (disposed) return;
      let settings = store.loadSettings();
      if (settings.tun.enable && !(await daemon.isRunning())) {
        reportError('Privileged daemon is unavailable at startup; starting proxy without TUN mode');
        settings = store.updateSettings({ tun: { enable: false } });
      }
      if (disposed) return;
      const synced = await syncActiveRuntimeConfig(settings);
      if (!synced.ok) {
        reportError('Active profile failed validation on startup. Check the profile in the UI.');
        if (!existsSync(paths.runtimeConfigFile)) {
          await applyRuntimeConfig(paths, core, settings, null, null);
        }
      }
      if (disposed) return;
      const status = await core.ensureRunning(settings);
      if (status.lastError) reportError(status.lastError);
      if (!disposed && status.running && !status.lastError) {
        await restoreSelectedNodes(settings);
        if (!disposed && settings.sysProxy.enable) {
          const sp = await sysProxy.getStatus(settings.sysProxy, settings.mixedPort);
          if (!disposed && !sp.enabled) {
            await sysProxy.apply(settings.sysProxy, settings.mixedPort, { allowElevation: false });
          }
        }
      }
      if (!disposed) {
        if (status.running && !status.lastError) sysProxy.configureGuard(settings.sysProxy, settings.mixedPort);
        profiles.startAutoUpdateScheduler(reportError);
        syncWatcherState(settings.silentDaemon);
      }
    }).catch(reportError);
  }
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= (async () => {
    disposed = true;
    telemetry.dispose();
    profiles.stopAutoUpdateScheduler();
    sysProxy.stopGuard();
    let waitTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        autoStartPromise,
        new Promise<void>((resolveWait) => {
          waitTimer = setTimeout(resolveWait, 3000);
          waitTimer.unref();
        })
      ]);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }
    profiles.stopAutoUpdateScheduler();
    sysProxy.stopGuard();
    const remainingInstances = store.unregisterInstance(instanceId);
    if (remainingInstances > 0) return;
    const settings = store.loadSettings();
    const shouldStopCore = !settings.silentDaemon;
    if (shouldStopCore) {
      if (shouldManageWatcher && store.readWatcherPid() && (await findAntigravityPids()).length > 0) {
        return;
      }
      await Promise.allSettled([
        settings.sysProxy.enable
          ? sysProxy.apply(
            { ...settings.sysProxy, enable: false },
            settings.mixedPort,
            { allowElevation: false, skipStatusRefresh: true }
          )
          : Promise.resolve(),
        core.dispose(true, { stopDaemon: true, unloadStaleLaunchAgent: true })
      ]);
    } else {
      await core.dispose(false);
    }
  })();
  server.onclose = () => { void dispose().catch(reportError); };
  if (isDirectRun) {
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const forceExit = setTimeout(() => process.exit(0), 5000);
      forceExit.unref();
      void dispose().then(() => server.close()).then(() => {
        clearTimeout(forceExit);
        process.exit(0);
      }, (error) => {
        clearTimeout(forceExit);
        reportError(error);
        process.exit(1);
      });
    };
    process.stdin.once('end', shutdown);
    process.stdin.once('close', shutdown);
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.once('SIGHUP', shutdown);
  }
  return server;
}

export function createAppWatcherHandlers({ paths, store, daemon, core, overrides, profiles, sysProxy, api }: {
  paths: AppPaths;
  store: PluginStore;
  daemon: Pick<DaemonClient, 'isRunning'>;
  core: CoreManager;
  overrides: OverrideEngine;
  profiles: ProfileManager;
  sysProxy: Pick<SysProxyManager, 'apply' | 'getStatus' | 'warmServiceCache'>;
  api: Pick<MihomoApiClient, 'selectProxy'>;
}) {
  const onAppStarted = async () => {
    const daemonPlist = `/Library/LaunchDaemons/${LAUNCH_DAEMON_LABEL}.plist`;
    if (existsSync(daemonPlist) && !(await daemon.isRunning())) {
      for (let i = 0; i < 6; i++) {
        await delay(500);
        if (await daemon.isRunning()) break;
      }
    }
    let settings = store.loadSettings();
    let tunDowngraded = false;
    if (settings.tun.enable && !(await daemon.isRunning())) {
      settings = store.updateSettings({ tun: { enable: false } });
      tunDowngraded = true;
    }
    if (tunDowngraded || !existsSync(paths.runtimeConfigFile)) {
      const { items, activeProfileId } = profiles.list();
      const activeProfile = items.find((item) => item.id === activeProfileId) ?? null;
      const synced = await applyRuntimeConfig(
        paths, core, settings, activeProfile ? profiles.readFile(activeProfile.id) : null, activeProfile, overrides.createHook()
      );
      if (!synced.ok && (tunDowngraded || !existsSync(paths.runtimeConfigFile))) {
        const fallback = await applyRuntimeConfig(paths, core, settings, null, null);
        if (tunDowngraded && !fallback.ok) return;
      }
    }
    const proxyPromise = settings.sysProxy.enable
      ? sysProxy.apply(settings.sysProxy, settings.mixedPort, {
        allowElevation: false,
        skipStatusRefresh: true,
        preferCachedService: true
      }).catch(() => undefined)
      : Promise.resolve(undefined);
    const [startup] = await Promise.allSettled([core.ensureRunning(settings), proxyPromise]);
    if (startup.status === 'rejected' || !startup.value.running || startup.value.lastError) {
      if (settings.sysProxy.enable) {
        await sysProxy.apply(
          { ...settings.sysProxy, enable: false },
          settings.mixedPort,
          { allowElevation: false, skipStatusRefresh: true }
        ).catch(() => {});
      }
      if (startup.status === 'rejected') throw startup.reason;
      return;
    }
    if (Object.keys(settings.selectedNodes).length) {
      await Promise.allSettled(
        Object.entries(settings.selectedNodes).map(([group, node]) => api.selectProxy(group, node))
      );
    }
    if (settings.sysProxy.enable) {
      await sysProxy.getStatus(settings.sysProxy, settings.mixedPort).then((sp) => {
        if (!sp.enabled) {
          return sysProxy.apply(settings.sysProxy, settings.mixedPort, { allowElevation: false, skipStatusRefresh: true });
        }
        return undefined;
      }).catch(() => {});
    }
  };

  const onAppExited = async () => {
    const settings = store.loadSettings();
    const hasManagedProxy = settings.sysProxy.enable || store.readManagedProxyServices().length > 0;
    await Promise.allSettled([
      hasManagedProxy
        ? sysProxy.apply(
          { ...settings.sysProxy, enable: false },
          settings.mixedPort,
          { allowElevation: false, skipStatusRefresh: true }
        )
        : Promise.resolve(),
      core.dispose(true, { stopDaemon: true, unloadStaleLaunchAgent: true })
    ]);
    void sysProxy.warmServiceCache().catch(() => {});
  };

  return { onAppStarted, onAppExited };
}

export async function runAppWatcherDaemon(options?: {
  pluginRoot?: string;
  dataDir?: string;
  homeDir?: string;
  pollIdleMs?: number;
  pollActiveMs?: number;
  confirmExitMs?: number;
  maxTicks?: number;
}): Promise<void> {
  const paths = resolveAppPaths(options);
  const store = new PluginStore(paths);
  const daemon = new DaemonClient(paths);
  const core = new CoreManager(paths, { daemonDelegate: daemon });
  const overrides = new OverrideEngine(paths, store, core);
  const profiles = new ProfileManager(paths, store, core, { overrideHook: overrides.createHook() });
  const sysProxy = new SysProxyManager(undefined, daemon, store);
  const api = new MihomoApiClient(() => {
    const s = store.loadSettings();
    return { host: s.controllerHost, port: s.controllerPort, secret: s.controllerSecret };
  });
  void sysProxy.warmServiceCache().catch(() => {});
  const { onAppStarted, onAppExited } = createAppWatcherHandlers({ paths, store, daemon, core, overrides, profiles, sysProxy, api });
  await runAppWatcherLoop({
    paths,
    store,
    serverScriptPath: fileURLToPath(import.meta.url),
    onAppStarted,
    onAppExited,
    onSilentDaemonEnabled: () => uninstallAppWatcher(paths),
    pollIdleMs: options?.pollIdleMs,
    pollActiveMs: options?.pollActiveMs,
    confirmExitMs: options?.confirmExitMs,
    maxTicks: options?.maxTicks,
    log: (message) => console.log(`[${new Date().toISOString()}] [app-watcher] ${message}`)
  });
}

const isDirectRun = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  if (process.argv.includes('--app-watcher')) {
    await runAppWatcherDaemon();
  } else if (process.argv.includes('--install-watcher')) {
    await installAppWatcher(resolveAppPaths(), fileURLToPath(import.meta.url), { forceRestart: true });
  } else {
    const server = createClashtoolServer({ autoStartCore: !process.argv.includes('--no-autostart') });
    await server.connect(new StdioServerTransport());
  }
}
