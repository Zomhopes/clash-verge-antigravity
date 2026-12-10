export type ProxyMode = 'rule' | 'global' | 'direct';
export type CoreHostingMode = 'embedded' | 'launch_agent' | 'launch_daemon';
export type UiLanguage = 'auto' | 'zh-CN' | 'en-US';
export type LogLevel = 'debug' | 'info' | 'warning' | 'error' | 'silent';
export type FindProcessMode = 'strict' | 'always' | 'off';
export type TunStack = 'gvisor' | 'system' | 'mixed';
export type DnsEnhancedMode = 'fake-ip' | 'redir-host';
export type MihomoChannel = 'release' | 'alpha';
export type PageId =
  | 'home'
  | 'proxies'
  | 'profiles'
  | 'overrides'
  | 'connections'
  | 'rules'
  | 'logs'
  | 'test'
  | 'settings';

export interface DnsConfig {
  override: boolean;
  enable: boolean;
  ipv6: boolean;
  enhancedMode: DnsEnhancedMode;
  fakeIpRange: string;
  fakeIpFilter: string[];
  defaultNameserver: string[];
  nameserver: string[];
  fallback: string[];
  fallbackFilterGeoip: boolean;
  fallbackFilterGeoipCode: string;
  rawYaml?: string;
}

export interface TunConfig {
  enable: boolean;
  stack: TunStack;
  device: string;
  autoRoute: boolean;
  strictRoute: boolean;
  autoDetectInterface: boolean;
  dnsHijack: string[];
  mtu: number;
}

export interface SysProxyConfig {
  enable: boolean;
  guard: boolean;
  guardIntervalSec: number;
  bypass: string[];
  host: string;
}

export interface WebDavConfig {
  url: string;
  username: string;
  password: string;
  directory: string;
}

export interface TestSiteItem {
  id: string;
  name: string;
  url: string;
  builtin?: boolean;
}

export interface Settings {
  language: UiLanguage;
  mode: ProxyMode;
  mixedPort: number;
  httpPort?: number;
  socksPort?: number;
  controllerHost: string;
  controllerPort: number;
  controllerSecret: string;
  allowLan: boolean;
  ipv6: boolean;
  unifiedDelay: boolean;
  tcpConcurrent: boolean;
  findProcessMode: FindProcessMode;
  geodataMode: boolean;
  logLevel: LogLevel;
  silentDaemon: boolean;
  stopCoreOnExit: boolean;
  defaultLatencyTestUrl: string;
  defaultLatencyTimeoutMs: number;
  mihomoChannel: MihomoChannel;
  sysProxy: SysProxyConfig;
  tun: TunConfig;
  dns: DnsConfig;
  webdav: WebDavConfig;
  testSites: TestSiteItem[];
  selectedNodes: Record<string, string>;
}

export interface SubscriptionUserInfo {
  upload: number;
  download: number;
  total: number;
  expire?: number;
}

export type ProfileType = 'remote' | 'local';

export interface ProfileItem {
  id: string;
  name: string;
  type: ProfileType;
  url?: string;
  file: string;
  updatedAt: number;
  updateIntervalHours: number;
  useProxyForUpdate: boolean;
  userAgent: string;
  allowInsecure: boolean;
  userInfo?: SubscriptionUserInfo;
  homeUrl?: string;
  mergeOverrideId?: string;
  scriptOverrideId?: string;
}

export type OverrideKind = 'merge' | 'script';

export interface OverrideItem {
  id: string;
  name: string;
  kind: OverrideKind;
  scope: 'global' | 'profile';
  file: string;
  enabled: boolean;
  updatedAt: number;
}

export interface ProxyDelayRecord {
  time: string;
  delay: number;
}

export interface ProxyNode {
  name: string;
  type: string;
  udp?: boolean;
  xudp?: boolean;
  tfo?: boolean;
  now?: string;
  all?: string[];
  history?: ProxyDelayRecord[];
  delay?: number;
  alive?: boolean;
}

export interface ProxyGroup {
  name: string;
  type: string;
  now: string;
  all: string[];
  icon?: string;
  hidden?: boolean;
  testUrl?: string;
}

export interface ProxyProvider {
  name: string;
  type: string;
  vehicleType: string;
  proxies: ProxyNode[];
  updatedAt?: string;
  subscriptionInfo?: SubscriptionUserInfo;
}

export interface ProxiesPayload {
  mode: ProxyMode;
  groups: ProxyGroup[];
  nodes: Record<string, ProxyNode>;
  providers: Record<string, ProxyProvider>;
}

export interface RuleItem {
  type: string;
  payload: string;
  proxy: string;
  size?: number;
}

export interface RuleProvider {
  name: string;
  type: string;
  behavior: string;
  format?: string;
  vehicleType: string;
  ruleCount: number;
  updatedAt?: string;
}

export interface RulesPayload {
  rules: RuleItem[];
  providers: Record<string, RuleProvider>;
}

export interface TrafficPoint {
  ts: number;
  up: number;
  down: number;
}

export interface ConnectionMetadata {
  network: string;
  type: string;
  sourceIP: string;
  destinationIP: string;
  sourcePort: string;
  destinationPort: string;
  host: string;
  dnsMode?: string;
  process?: string;
  processPath?: string;
  remoteDestination?: string;
}

export interface ConnectionItem {
  id: string;
  metadata: ConnectionMetadata;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  closedAt?: number;
}

export interface LogEntry {
  id: number;
  ts: number;
  type: 'debug' | 'info' | 'warning' | 'error';
  payload: string;
}

export interface TelemetryPayload {
  traffic: TrafficPoint;
  history: TrafficPoint[];
  memoryBytes: number;
  uploadTotal: number;
  downloadTotal: number;
  activeConnections: ConnectionItem[];
  closedConnections: ConnectionItem[];
  logs: LogEntry[];
  lastLogId: number;
}

export interface SiteTestResult {
  id: string;
  name: string;
  url: string;
  ok: boolean;
  statusCode?: number;
  delayMs?: number;
  error?: string;
  testedAt: number;
}

export interface IpInfoResult {
  ip: string;
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  isp?: string;
  asn?: string;
  viaProxy: boolean;
  checkedAt: number;
}

export interface CoreStatus {
  running: boolean;
  hostingMode: CoreHostingMode;
  version: string;
  pid?: number;
  controllerUrl: string;
  mixedPort: number;
  uptimeSec?: number;
  lastError?: string;
  launchAgentInstalled: boolean;
  launchAgentLoaded: boolean;
  geoReady: boolean;
}

export interface SysProxyStatus {
  enabled: boolean;
  activeService: string | null;
  allServices: string[];
  host: string;
  port: number;
  bypass: string[];
  guardRunning: boolean;
  externalProxy?: string;
  error?: string;
}

export interface DaemonServiceStatus {
  installed: boolean;
  running: boolean;
  socketPath: string;
  version?: string;
  mihomoRunning?: boolean;
  mihomoPid?: number;
  error?: string;
}

export interface PublicStatusSummary {
  running: boolean;
  hostingMode: CoreHostingMode;
  version: string;
  mode: ProxyMode;
  activeProfileName: string | null;
  mixedPort: number;
  sysProxyEnabled: boolean;
  tunEnabled: boolean;
  silentDaemonEnabled: boolean;
}

export interface BootstrapPayload {
  settings: Settings;
  core: CoreStatus;
  sysProxy: SysProxyStatus;
  daemon: DaemonServiceStatus;
  profiles: ProfileItem[];
  activeProfileId: string | null;
  overrides: OverrideItem[];
  proxies: ProxiesPayload | null;
  dataDir: string;
  pluginRoot: string;
  terminalProxyCommand: string;
}

export interface OverrideDryRunResult {
  valid: boolean;
  mergedYaml: string;
  consoleLogs: string[];
  error?: string;
  validationOutput?: string;
}

export interface AssetVersionInfo {
  name: string;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  sizeBytes?: number;
  updatedAt?: number;
}

export interface UpdateCheckResult {
  mihomo: AssetVersionInfo;
  geo: AssetVersionInfo[];
  checkedAt: number;
}

export interface BackupEntry {
  name: string;
  sizeBytes: number;
  lastModified: string;
}

export const DEFAULT_BYPASS_DOMAINS: string[] = [
  '127.0.0.1',
  'localhost',
  '*.local',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  'fe80::/10',
  '<local>'
];

export const DEFAULT_TEST_SITES: TestSiteItem[] = [
  { id: 'google', name: 'Google', url: 'https://www.google.com/generate_204', builtin: true },
  { id: 'github', name: 'GitHub', url: 'https://github.com', builtin: true },
  { id: 'youtube', name: 'YouTube', url: 'https://www.youtube.com/generate_204', builtin: true },
  { id: 'openai', name: 'OpenAI', url: 'https://api.openai.com', builtin: true },
  { id: 'claude', name: 'Claude', url: 'https://claude.ai', builtin: true },
  { id: 'cloudflare', name: 'Cloudflare', url: 'https://1.1.1.1/cdn-cgi/trace', builtin: true }
];

export function createDefaultSettings(secret: string): Settings {
  return {
    language: 'auto',
    mode: 'rule',
    mixedPort: 17897,
    controllerHost: '127.0.0.1',
    controllerPort: 19097,
    controllerSecret: secret,
    allowLan: false,
    ipv6: false,
    unifiedDelay: true,
    tcpConcurrent: true,
    findProcessMode: 'strict',
    geodataMode: true,
    logLevel: 'info',
    silentDaemon: false,
    stopCoreOnExit: true,
    defaultLatencyTestUrl: 'https://www.gstatic.com/generate_204',
    defaultLatencyTimeoutMs: 5000,
    mihomoChannel: 'release',
    sysProxy: {
      enable: false,
      guard: false,
      guardIntervalSec: 15,
      bypass: [...DEFAULT_BYPASS_DOMAINS],
      host: '127.0.0.1'
    },
    tun: {
      enable: false,
      stack: 'mixed',
      device: 'utun198',
      autoRoute: true,
      strictRoute: false,
      autoDetectInterface: true,
      dnsHijack: ['any:53'],
      mtu: 9000
    },
    dns: {
      override: false,
      enable: true,
      ipv6: false,
      enhancedMode: 'fake-ip',
      fakeIpRange: '198.18.0.1/16',
      fakeIpFilter: ['*.lan', '*.local', 'localhost.ptlogin2.qq.com'],
      defaultNameserver: ['223.5.5.5', '119.29.29.29'],
      nameserver: ['https://doh.pub/dns-query', 'https://dns.alidns.com/dns-query'],
      fallback: ['https://1.1.1.1/dns-query', 'https://dns.google/dns-query'],
      fallbackFilterGeoip: true,
      fallbackFilterGeoipCode: 'CN'
    },
    webdav: {
      url: '',
      username: '',
      password: '',
      directory: '/clash-verge-antigravity'
    },
    testSites: DEFAULT_TEST_SITES.map((item) => ({ ...item })),
    selectedNodes: {}
  };
}
