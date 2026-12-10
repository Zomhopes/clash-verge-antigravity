export const UI_RESOURCE_URI = 'ui://clash-verge/app.html';
export const UI_RESOURCE_MIME = 'text/html;profile=mcp-app';
export const LAUNCH_AGENT_LABEL = 'com.clashtool.mihomo.agent';
export const APP_WATCHER_LABEL = 'com.clashtool.mihomo.watcher';
export const LAUNCH_DAEMON_LABEL = 'com.clashtool.mihomo.daemon';
export const DAEMON_SOCKET_PATH = '/var/run/clash-verge-agy.sock';
export const DAEMON_SUPPORT_DIR = '/Library/Application Support/clash-verge-agy';

export const TOOL_NAMES = {
  // Model + App visible (ONLY these 2 tools are exposed to chat AI)
  OPEN_UI: 'open_clash_verge',
  GET_STATUS: 'clash_get_status',

  // App-only (strictly hidden from model via visibility: ['app'])
  APP_BOOTSTRAP: 'app_bootstrap',
  APP_CORE_CONTROL: 'app_core_control',
  APP_SYSPROXY_CONTROL: 'app_sysproxy_control',
  APP_PROFILES_LIST: 'app_profiles_list',
  APP_PROFILES_IMPORT_URL: 'app_profiles_import_url',
  APP_PROFILES_IMPORT_LOCAL: 'app_profiles_import_local',
  APP_PROFILES_UPDATE: 'app_profiles_update',
  APP_PROFILES_UPDATE_ALL: 'app_profiles_update_all',
  APP_PROFILES_SELECT: 'app_profiles_select',
  APP_PROFILES_EDIT_META: 'app_profiles_edit_meta',
  APP_PROFILES_READ_FILE: 'app_profiles_read_file',
  APP_PROFILES_SAVE_FILE: 'app_profiles_save_file',
  APP_PROFILES_DELETE: 'app_profiles_delete',
  APP_PROFILES_RUNTIME_PREVIEW: 'app_profiles_runtime_preview',
  APP_PROXIES_GET: 'app_proxies_get',
  APP_PROXIES_SELECT: 'app_proxies_select',
  APP_PROXIES_TEST_NODE: 'app_proxies_test_node',
  APP_PROXIES_TEST_GROUP: 'app_proxies_test_group',
  APP_PROXIES_SET_MODE: 'app_proxies_set_mode',
  APP_PROXIES_UPDATE_PROVIDER: 'app_proxies_update_provider',
  APP_OVERRIDES_LIST: 'app_overrides_list',
  APP_OVERRIDES_READ: 'app_overrides_read',
  APP_OVERRIDES_SAVE: 'app_overrides_save',
  APP_OVERRIDES_DELETE: 'app_overrides_delete',
  APP_OVERRIDES_DRY_RUN: 'app_overrides_dry_run',
  APP_TELEMETRY_POLL: 'app_telemetry_poll',
  APP_CONNECTIONS_CLOSE: 'app_connections_close',
  APP_RULES_GET: 'app_rules_get',
  APP_RULES_UPDATE_PROVIDER: 'app_rules_update_provider',
  APP_TEST_SITES: 'app_test_sites',
  APP_TEST_IP: 'app_test_ip',
  APP_SETTINGS_GET: 'app_settings_get',
  APP_SETTINGS_UPDATE: 'app_settings_update',
  APP_SERVICE_STATUS: 'app_service_status',
  APP_SERVICE_INSTALL: 'app_service_install',
  APP_SERVICE_UNINSTALL: 'app_service_uninstall',
  APP_UPDATER_CHECK: 'app_updater_check',
  APP_UPDATER_APPLY: 'app_updater_apply',
  APP_BACKUP_EXPORT: 'app_backup_export',
  APP_BACKUP_IMPORT: 'app_backup_import',
  APP_BACKUP_WEBDAV: 'app_backup_webdav'
} as const;

export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

export const MODEL_VISIBLE_TOOLS: readonly ToolName[] = [
  TOOL_NAMES.OPEN_UI,
  TOOL_NAMES.GET_STATUS
];

export const OPEN_UI_META = {
  ui: {
    resourceUri: UI_RESOURCE_URI,
    visibility: ['model', 'app'] as const
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'global', title: 'Clash Verge' },
      { type: 'aux_pane', title: 'Clash Verge' }
    ]
  }
} as const;

export const APP_ONLY_META = {
  ui: {
    visibility: ['app'] as const
  }
} as const;
