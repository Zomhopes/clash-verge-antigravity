import type { App as McpApp } from '@modelcontextprotocol/ext-apps';
import {
  TOOL_NAMES as T, type BackupEntry, type BootstrapPayload, type CoreStatus, type DaemonServiceStatus,
  type IpInfoResult, type LogLevel, type OverrideDryRunResult, type OverrideItem, type OverrideKind,
  type ProfileItem, type ProxiesPayload, type ProxyMode, type RulesPayload, type Settings,
  type SiteTestResult, type SysProxyConfig, type SysProxyStatus, type TelemetryPayload, type TestSiteItem,
  type ToolName, type UpdateCheckResult, type WebDavConfig
} from '@clashtool/shared';

export type ProfilePatch = Partial<Pick<ProfileItem, 'name' | 'url' | 'userAgent' | 'updateIntervalHours'
  | 'useProxyForUpdate' | 'allowInsecure' | 'mergeOverrideId' | 'scriptOverrideId'>>;
type DelayOptions = { url?: string; timeoutMs?: number };
type Ok = { ok: boolean };

export type SettingsUpdate = Omit<Partial<Settings>, 'httpPort' | 'socksPort'> & {
  httpPort?: number | null;
  socksPort?: number | null;
};

export function startTelemetryPolling(read: () => Promise<TelemetryPayload>, commit: (data: TelemetryPayload) => void) {
  let stopped = false;
  let pending = false;
  const tick = async () => {
    if (pending || stopped) return;
    pending = true;
    try {
      const data = await read();
      if (!stopped) commit(data);
    } catch {
      // Retry on the next tick when the controller is temporarily unavailable.
    } finally {
      pending = false;
    }
  };
  void tick();
  const timer = setInterval(tick, 1000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

export class ClashtoolApi {
  constructor(private readonly mcpApp: McpApp) {}

  private async call<T>(name: ToolName, args?: Record<string, unknown>): Promise<T> {
    const res = await this.mcpApp.callServerTool({ name, arguments: args ?? {} });
    if (res.isError) {
      const detail = res.content?.[0];
      throw new Error((res.structuredContent as { error?: string })?.error
        || (detail?.type === 'text' ? detail.text : undefined) || 'Request failed');
    }
    return res.structuredContent as T;
  }

  bootstrap() { return this.call<BootstrapPayload>(T.APP_BOOTSTRAP); }
  controlCore(args: { action: 'start' | 'stop' | 'restart' | 'set_silent_daemon'; silentDaemon?: boolean }) {
    return this.call<CoreStatus>(T.APP_CORE_CONTROL, args);
  }
  controlSysProxy(patch: Partial<SysProxyConfig>) { return this.call<SysProxyStatus>(T.APP_SYSPROXY_CONTROL, patch); }
  listProfiles() { return this.call<{ activeProfileId: string | null; items: ProfileItem[] }>(T.APP_PROFILES_LIST); }
  importProfileUrl(args: ProfilePatch & { url: string }) { return this.call<ProfileItem>(T.APP_PROFILES_IMPORT_URL, args); }
  importProfileLocal(args: { name: string; content: string }) { return this.call<ProfileItem>(T.APP_PROFILES_IMPORT_LOCAL, args); }
  updateProfile(id: string) { return this.call<ProfileItem>(T.APP_PROFILES_UPDATE, { id }); }
  updateAllProfiles() {
    return this.call<{ updated: string[]; failed: Array<{ id: string; error: string }> }>(T.APP_PROFILES_UPDATE_ALL);
  }
  selectProfile(id: string) { return this.call<{ activeProfileId: string; core: CoreStatus }>(T.APP_PROFILES_SELECT, { id }); }
  editProfileMeta(id: string, patch: ProfilePatch) { return this.call<ProfileItem>(T.APP_PROFILES_EDIT_META, { id, patch }); }
  readProfileFile(id: string) { return this.call<{ content: string }>(T.APP_PROFILES_READ_FILE, { id }); }
  saveProfileFile(id: string, content: string) { return this.call<Ok>(T.APP_PROFILES_SAVE_FILE, { id, content }); }
  deleteProfile(id: string) { return this.call<Ok>(T.APP_PROFILES_DELETE, { id }); }
  getRuntimePreview(id?: string) { return this.call<{ yamlText: string }>(T.APP_PROFILES_RUNTIME_PREVIEW, { id }); }
  getProxies() { return this.call<ProxiesPayload>(T.APP_PROXIES_GET); }
  selectProxy(groupName: string, proxyName: string) { return this.call<Ok>(T.APP_PROXIES_SELECT, { groupName, proxyName }); }
  testProxyNode(proxyName: string, options?: DelayOptions) {
    return this.call<{ delay: number }>(T.APP_PROXIES_TEST_NODE, { proxyName, ...options });
  }
  testProxyGroup(groupName: string, options?: DelayOptions) {
    return this.call<{ delays: Record<string, number> }>(T.APP_PROXIES_TEST_GROUP, { groupName, ...options });
  }
  setProxyMode(mode: ProxyMode) { return this.call<{ mode: ProxyMode }>(T.APP_PROXIES_SET_MODE, { mode }); }
  updateProxyProvider(name: string) { return this.call<Ok>(T.APP_PROXIES_UPDATE_PROVIDER, { name }); }
  listOverrides() { return this.call<{ items: OverrideItem[] }>(T.APP_OVERRIDES_LIST); }
  readOverride(id: string) { return this.call<{ item: OverrideItem; content: string }>(T.APP_OVERRIDES_READ, { id }); }
  saveOverride(args: { id?: string; name: string; kind: OverrideKind; scope: 'global' | 'profile'; enabled?: boolean; content: string }) {
    return this.call<OverrideItem>(T.APP_OVERRIDES_SAVE, args);
  }
  deleteOverride(id: string) { return this.call<Ok>(T.APP_OVERRIDES_DELETE, { id }); }
  dryRunOverride(args: {
    profileId?: string;
    draft?: { id?: string; name?: string; kind: OverrideKind; scope: 'global' | 'profile'; enabled?: boolean; content: string };
  }) {
    return this.call<OverrideDryRunResult>(T.APP_OVERRIDES_DRY_RUN, args);
  }
  pollTelemetry(args?: { sinceLogId?: number; logLevel?: LogLevel; clearLogs?: boolean; clearClosed?: boolean }) {
    return this.call<TelemetryPayload>(T.APP_TELEMETRY_POLL, args);
  }
  closeConnection(id?: string) { return this.call<Ok>(T.APP_CONNECTIONS_CLOSE, id ? { id } : {}); }
  getRules() { return this.call<RulesPayload>(T.APP_RULES_GET); }
  updateRuleProvider(name?: string) {
    return this.call<{ ok: boolean; updated: string[]; failed?: Array<{ name: string; error: string }> }>(
      T.APP_RULES_UPDATE_PROVIDER, name ? { name } : {}
    );
  }
  testSites(sites?: TestSiteItem[], timeoutMs?: number) {
    return this.call<{ results: SiteTestResult[] }>(T.APP_TEST_SITES, {
      ...(sites ? { sites } : {}),
      ...(timeoutMs ? { timeoutMs } : {})
    });
  }
  testIp(timeoutMs?: number) {
    return this.call<IpInfoResult>(T.APP_TEST_IP, timeoutMs ? { timeoutMs } : {});
  }
  getSettings() { return this.call<Settings>(T.APP_SETTINGS_GET); }
  updateSettings(patch: SettingsUpdate) { return this.call<Settings>(T.APP_SETTINGS_UPDATE, { patch }); }
  getServiceStatus() { return this.call<DaemonServiceStatus>(T.APP_SERVICE_STATUS); }
  installService() { return this.call<DaemonServiceStatus>(T.APP_SERVICE_INSTALL); }
  uninstallService() { return this.call<DaemonServiceStatus>(T.APP_SERVICE_UNINSTALL); }
  checkUpdates() { return this.call<UpdateCheckResult>(T.APP_UPDATER_CHECK); }
  applyUpdate(target: 'mihomo' | 'geo' | 'all') {
    return this.call<{ target: string; updated: string[]; mihomoVersion?: string; geoTag?: string; daemonNeedsReinstall?: boolean }>(
      T.APP_UPDATER_APPLY, { target }
    );
  }
  exportBackup() { return this.call<{ filename: string; content: string }>(T.APP_BACKUP_EXPORT); }
  importBackup(content: string) {
    return this.call<{ ok: boolean; profileCount: number; overrideCount: number }>(T.APP_BACKUP_IMPORT, { content });
  }
  webdavAction(args: { action: 'test' | 'list' | 'upload' | 'restore' | 'delete'; name?: string; passphrase?: string; config?: Partial<WebDavConfig> }) {
    return this.call<{ ok?: boolean; entries?: BackupEntry[]; name?: string; sizeBytes?: number; profileCount?: number }>(
      T.APP_BACKUP_WEBDAV, args
    );
  }
}
