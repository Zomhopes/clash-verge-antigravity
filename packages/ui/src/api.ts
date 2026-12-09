import type { App as McpApp } from '@modelcontextprotocol/ext-apps';
import {
  TOOL_NAMES as T, type BootstrapPayload, type CoreStatus, type ProfileItem, type ProxiesPayload,
  type ProxyMode, type Settings, type SysProxyConfig, type SysProxyStatus, type ToolName
} from '@clash-verge/shared';

export type ProfilePatch = Partial<Pick<ProfileItem, 'name' | 'url' | 'userAgent' | 'updateIntervalHours'
  | 'useProxyForUpdate' | 'allowInsecure'>>;
type DelayOptions = { url?: string; timeoutMs?: number };
type Ok = { ok: boolean };

export class ClashVergeApi {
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
  getSettings() { return this.call<Settings>(T.APP_SETTINGS_GET); }
  updateSettings(patch: Partial<Settings>) { return this.call<Settings>(T.APP_SETTINGS_UPDATE, { patch }); }
}
