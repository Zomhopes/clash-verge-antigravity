import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, LAUNCH_AGENT_LABEL } from '../packages/shared/src/index.js';
import { CoreManager, generateLaunchAgentPlist, type LaunchCtlExecutor } from '../packages/server/src/core-manager.js';
import { formatProxiesPayload, MihomoApiClient } from '../packages/server/src/mihomo-api.js';
import { ensureAppDirs, ensureGeoAssets, GEO_ASSETS, resolveActiveMihomoBinary, resolveAppPaths } from '../packages/server/src/paths.js';
import { PluginStore, writeFileAtomic } from '../packages/server/src/store.js';
import {
  buildTerminalProxyCommand, parseNetworkServices, resolveActiveService, SysProxyManager, type ExecCommandFn
} from '../packages/server/src/sysproxy.js';

const directories: string[] = [];
const managers: CoreManager[] = [];
const children = new Set<number>();
const unavailableAgent: LaunchCtlExecutor = async () => { throw new Error('Service is not loaded'); };

function fixtures() {
  const homeDir = mkdtempSync(join(tmpdir(), 'clash-server-'));
  directories.push(homeDir);
  return resolveAppPaths({ pluginRoot: process.cwd(), homeDir, dataDir: join(homeDir, 'data') });
}

function smokeSettings() {
  return { ...createDefaultSettings('isolated-smoke-secret'), silentDaemon: false, mixedPort: 27897, controllerPort: 29097 };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  try {
    for (const manager of managers.splice(0)) await manager.stop({ unloadLaunchAgent: true });
    for (const pid of children) {
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    }
  } finally {
    children.clear();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('paths and store', () => {
  it('resolves default paths and prefers a downloaded binary once present', () => {
    const paths = fixtures();
    vi.stubEnv('PLUGIN_ROOT', undefined);
    vi.stubEnv('PLUGIN_DATA', undefined);
    expect(resolveAppPaths().pluginRoot).toBe(process.cwd());
    expect(resolveAppPaths({ homeDir: paths.dataDir }).dataDir)
      .toBe(join(paths.dataDir, '.gemini/config/plugin-data/clash-verge'));
    expect(paths.launchAgentPlist).toContain(`Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist`);
    expect(paths.mihomoBinary).toBe(paths.vendorMihomo);
    vi.stubEnv('PLUGIN_ROOT', paths.dataDir);
    vi.stubEnv('PLUGIN_DATA', paths.profilesDir);
    expect(resolveAppPaths()).toMatchObject({ pluginRoot: paths.dataDir, dataDir: paths.profilesDir });
    const argv = process.argv;
    process.argv = [...argv.slice(0, 2), `--plugin-root=${paths.pluginRoot}`, `--data-dir=${paths.dataDir}`];
    try {
      expect(resolveAppPaths()).toMatchObject({ pluginRoot: paths.pluginRoot, dataDir: paths.dataDir });
      expect(resolveAppPaths({ pluginRoot: paths.vendorDir, dataDir: paths.overridesDir }))
        .toMatchObject({ pluginRoot: paths.vendorDir, dataDir: paths.overridesDir });
    } finally {
      process.argv = argv;
    }
    mkdirSync(join(paths.dataDir, 'bin'), { recursive: true });
    const binary = join(paths.dataDir, 'bin', 'mihomo');
    writeFileSync(binary, '');
    expect(resolveActiveMihomoBinary(paths)).toBe(binary);
  });

  it('writes atomically and merges settings, including older partial nested settings', () => {
    const paths = fixtures();
    const store = new PluginStore(paths);
    const initial = store.loadSettings();
    expect(initial.controllerSecret).toMatch(/^[a-f0-9]{64}$/);
    expect(store.loadSettings()).toEqual(initial);
    writeFileAtomic(paths.settingsFile, JSON.stringify({
      controllerSecret: initial.controllerSecret, sysProxy: { enable: true }, dns: { ipv6: true },
      selectedNodes: { Work: 'DIRECT' }
    }));
    const settings = store.updateSettings({
      sysProxy: { guard: true }, tun: { mtu: 1400 }, webdav: { username: 'user' },
      dns: { nameserver: ['1.1.1.1'] }, selectedNodes: { Home: 'REJECT' }
    });
    expect(settings).toMatchObject({
      sysProxy: { ...initial.sysProxy, enable: true, guard: true },
      tun: { ...initial.tun, mtu: 1400 }, webdav: { ...initial.webdav, username: 'user' },
      dns: { ...initial.dns, ipv6: true, nameserver: ['1.1.1.1'] },
      selectedNodes: { Work: 'DIRECT', Home: 'REJECT' }
    });
    expect(JSON.parse(readFileSync(paths.settingsFile, 'utf8'))).toEqual(settings);
    expect(readdirSync(paths.dataDir)).toEqual(['settings.json']);
    expect(store.loadProfiles()).toEqual({ activeProfileId: null, items: [] });
    store.saveProfiles({ activeProfileId: null, items: [] });
    expect(existsSync(paths.profilesIndexFile)).toBe(true);
    expect(store.loadOverrides()).toEqual([]);
    const overrides = [{ id: 'test', name: 'Test', kind: 'merge', scope: 'global', file: 'test.yaml', enabled: true, updatedAt: 1 }] as const;
    store.saveOverrides([...overrides]);
    expect(store.loadOverrides()).toEqual(overrides);
    expect(store.readLock()).toBeNull();
    const lock = { pid: 200, hostingMode: 'embedded', controllerUrl: 'http://127.0.0.1:19097', mixedPort: 17897,
      startedAt: 1, binaryPath: paths.vendorMihomo } as const;
    store.writeLock(lock);
    expect(store.readLock()).toEqual(lock);
    store.clearLock();
    expect(store.readLock()).toBeNull();
  });

  it('copies all bundled Geo assets offline without overwriting existing assets', () => {
    const paths = fixtures();
    ensureAppDirs(paths);
    expect(existsSync(paths.profilesDir)).toBe(true);
    expect(existsSync(paths.overridesDir)).toBe(true);
    expect(ensureGeoAssets(paths)).toEqual({ copied: [...GEO_ASSETS], ready: true });
    for (const name of GEO_ASSETS) {
      expect(statSync(join(paths.mihomoWorkDir, name)).size).toBe(statSync(join(paths.vendorDir, name)).size);
    }
    expect(ensureGeoAssets(paths)).toEqual({ copied: [], ready: true });
  });
});

describe('Mihomo API', () => {
  it('encodes names and delay URLs, attaches auth, and reports controller errors', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ delay: 123 }))
      .mockResolvedValueOnce(Response.json({ message: 'proxy not found' }, { status: 404 }));
    const api = new MihomoApiClient(() => ({ host: '127.0.0.1', port: 19097, secret: 'token' }));
    expect(await api.testProxyDelay('A/B', 'https://example.test?a=1&b=2', 1000)).toBe(123);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/proxies/A%2FB/delay?');
    expect(new URL(String(url)).searchParams.get('url')).toBe('https://example.test?a=1&b=2');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer token');
    await expect(api.selectProxy('A/B', 'Missing')).rejects.toThrow('Mihomo HTTP 404: proxy not found');
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe('{"name":"Missing"}');
  });

  it('orders groups by GLOBAL.all with GLOBAL last and filters Compatible providers', () => {
    const nodes = {
      GLOBAL: { name: 'GLOBAL', type: 'Selector', all: ['Work', 'Fast', 'DIRECT'] },
      DIRECT: { name: 'DIRECT', type: 'Direct' },
      Fast: { name: 'Fast', type: 'URLTest', all: ['DIRECT'], now: 'DIRECT' },
      Work: { name: 'Work', type: 'LoadBalance', all: ['DIRECT'] }
    };
    const providers = {
      default: { name: 'default', type: 'Proxy', vehicleType: 'Compatible', proxies: [] },
      airport: { name: 'airport', type: 'Proxy', vehicleType: 'HTTP', proxies: [] }
    };
    const result = formatProxiesPayload(nodes, providers, 'rule');
    expect(result.groups.map(({ name }) => name)).toEqual(['Work', 'Fast', 'GLOBAL']);
    expect(Object.keys(result.providers)).toEqual(['airport']);
    expect(result.nodes).toBe(nodes);
  });
});

describe('system proxy', () => {
  const hardware = 'Hardware Port: Wi-Fi\nDevice: en0\n\nHardware Port: Ethernet\nDevice: en1';
  const services = 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n*Inactive\nEthernet';

  function network() {
    let device = 'en0';
    let enabled = false;
    let bypass = 'localhost';
    let host = '127.0.0.1';
    let port = '17897';
    const run = vi.fn<ExecCommandFn>(async (command, [option, , value, ...rest]) => {
      if (command === 'route') return { stdout: `   interface: ${device}\n` };
      switch (option) {
        case '-listallhardwareports': return { stdout: hardware };
        case '-listallnetworkservices': return { stdout: services };
        case '-setwebproxy': host = value!; port = rest[0]!; break;
        case '-setwebproxystate': enabled = value === 'on'; break;
        case '-setproxybypassdomains': bypass = [value, ...rest].join('\n'); break;
        case '-getwebproxy': return { stdout: `Enabled: ${enabled ? 'Yes' : 'No'}\nServer: ${host}\nPort: ${port}\n` };
        case '-getproxybypassdomains': return { stdout: bypass };
      }
      return { stdout: '' };
    });
    return {
      run, manager: new SysProxyManager(run),
      move: () => { device = 'en1'; },
      drift: () => { enabled = false; port = '9999'; }
    };
  }

  it('parses the active device and falls back to an enabled service', () => {
    expect(parseNetworkServices(services)).toEqual(['Wi-Fi', 'Ethernet']);
    expect(resolveActiveService('   interface: en0', hardware, parseNetworkServices(services))).toBe('Wi-Fi');
    expect(resolveActiveService('   interface: en0', hardware, ['Ethernet'])).toBe('Ethernet');
    expect(buildTerminalProxyCommand('127.0.0.1', 17897)).toBe(
      'export https_proxy=http://127.0.0.1:17897 http_proxy=http://127.0.0.1:17897 all_proxy=socks5://127.0.0.1:17897'
    );
  });

  it('configures all three proxy types and disables both services after a route change', async () => {
    const { manager, run, move } = network();
    const config = { ...createDefaultSettings('').sysProxy, enable: true, bypass: ['localhost', '*.local'] };
    expect(await manager.apply(config, 17897)).toMatchObject({
      enabled: true, activeService: 'Wi-Fi', port: 17897, bypass: config.bypass
    });
    for (const kind of ['webproxy', 'securewebproxy', 'socksfirewallproxy']) {
      expect(run).toHaveBeenCalledWith('networksetup', [`-set${kind}`, 'Wi-Fi', '127.0.0.1', '17897']);
      expect(run).toHaveBeenCalledWith('networksetup', [`-set${kind}state`, 'Wi-Fi', 'on']);
    }
    expect(run).toHaveBeenCalledWith('networksetup', ['-setproxybypassdomains', 'Wi-Fi', 'localhost', '*.local']);
    move();
    expect(await manager.apply({ ...config, enable: false }, 17897)).toMatchObject({ enabled: false, activeService: 'Ethernet' });
    for (const service of ['Wi-Fi', 'Ethernet']) {
      for (const kind of ['webproxy', 'securewebproxy', 'socksfirewallproxy']) {
        expect(run).toHaveBeenCalledWith('networksetup', [`-set${kind}state`, service, 'off']);
      }
    }
  });

  it('reapplies settings after drift at the five-second guard boundary', async () => {
    vi.useFakeTimers();
    const { manager, run, drift } = network();
    const config = { ...createDefaultSettings('').sysProxy, enable: true, guard: true, guardIntervalSec: 1 };
    await manager.apply(config, 17897);
    try {
      manager.configureGuard(config, 17897);
      drift();
      run.mockClear();
      await vi.advanceTimersByTimeAsync(4999);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledWith('networksetup', ['-setwebproxy', 'Wi-Fi', config.host, '17897']);
      expect(await manager.getStatus(config, 17897)).toMatchObject({ enabled: true, port: 17897, guardRunning: true });
    } finally {
      manager.stopGuard();
    }
  });

  it('reports externalProxy instead of enabled when another app owns system proxy on a different port', async () => {
    const { manager } = network();
    const config = { ...createDefaultSettings('').sysProxy, enable: true };
    await manager.apply(config, 7900);
    expect(await manager.getStatus(config, 7897)).toMatchObject({
      enabled: false,
      port: 7897,
      externalProxy: '127.0.0.1:7900'
    });
  });

  it('batches commands into a single osascript elevation on macOS privilege error and skips prompt when allowElevation is false', async () => {
    let elevated = false;
    const run = vi.fn<ExecCommandFn>(async (command, args) => {
      if (command === 'route') return { stdout: '   interface: en0\n' };
      if (command === 'osascript') {
        elevated = true;
        expect(args[1]).toContain('with administrator privileges');
        expect(args[1]).toContain('-setwebproxy');
        expect(args[1]).toContain('-setsocksfirewallproxy');
        return { stdout: '' };
      }
      if (args[0] === '-listallhardwareports') return { stdout: hardware };
      if (args[0] === '-listallnetworkservices') return { stdout: services };
      if (args[0] === '-getwebproxy') {
        return { stdout: `Enabled: ${elevated ? 'Yes' : 'No'}\nServer: 127.0.0.1\nPort: 17897\n` };
      }
      if (args[0] === '-getproxybypassdomains') return { stdout: 'localhost\n' };
      const err = Object.assign(new Error('Command failed'), {
        code: 14, stderr: '** Error: Command requires admin privileges.\n'
      });
      throw err;
    });
    const manager = new SysProxyManager(run);
    const config = { ...createDefaultSettings('').sysProxy, enable: true, bypass: ['localhost'] };

    const denied = await manager.apply(config, 17897, { allowElevation: false });
    expect(denied.error).toContain('Command requires admin privileges');
    expect(run).not.toHaveBeenCalledWith('osascript', expect.anything());

    const ok = await manager.apply(config, 17897, { allowElevation: true });
    expect(ok.error).toBeUndefined();
    expect(ok.enabled).toBe(true);
    expect(run.mock.calls.filter(([cmd]) => cmd === 'osascript')).toHaveLength(1);
  });
});

describe('LaunchAgent', () => {
  it('generates a plist with escaped paths, log files and the required lifecycle keys', () => {
    const plist = generateLaunchAgentPlist('/a&b/mihomo', '/work', '/work/<config>.yaml');
    expect(plist).toContain(`<key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>`);
    expect(plist).toContain('/a&amp;b/mihomo');
    expect(plist).toContain('/work/&lt;config&gt;.yaml');
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).toContain('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>');
    expect(plist).toContain('/work/mihomo.stdout.log');
    expect(plist).toContain('/work/mihomo.stderr.log');
  });

  it('switches both ways with no overlap and preserves a running agent on dispose', async () => {
    const paths = fixtures();
    let agentLoaded = false;
    let embeddedPid: number | undefined;
    const domain = `gui/${process.getuid?.() ?? 0}`;
    const launchctl = vi.fn<LaunchCtlExecutor>(async ([command]) => {
      if (command === 'print' && !agentLoaded) throw new Error('Service is not loaded');
      if (command === 'bootstrap') {
        expect(embeddedPid).toBeDefined();
        expect(() => process.kill(embeddedPid!, 0)).toThrow(/ESRCH/);
        agentLoaded = true;
      }
      if (command === 'bootout') agentLoaded = false;
      return { stdout: agentLoaded ? '  pid = 2147483647\n' : '' };
    });
    const request = MihomoApiClient.prototype.request;
    vi.spyOn(MihomoApiClient.prototype, 'request').mockImplementation(function <T>(
      this: MihomoApiClient, path: string, init?: RequestInit & { timeoutMs?: number }
    ): Promise<T> {
      if (agentLoaded && path === '/version') return Promise.resolve({ version: '1.19.mock' } as T);
      return request.call(this, path, init) as Promise<T>;
    });
    const manager = new CoreManager(paths, { launchctl });
    managers.push(manager);
    const settings = smokeSettings();
    const embedded = await manager.ensureRunning(settings);
    expect(embedded).toMatchObject({ running: true, hostingMode: 'embedded' });
    embeddedPid = embedded.pid!;
    children.add(embeddedPid);
    expect(await manager.setSilentDaemon(true, settings)).toMatchObject({
      running: true, hostingMode: 'launch_agent', launchAgentInstalled: true, launchAgentLoaded: true
    });
    expect(launchctl).toHaveBeenCalledWith(['bootstrap', domain, paths.launchAgentPlist]);
    await manager.dispose(true);
    expect(agentLoaded).toBe(true);
    const switched = await manager.setSilentDaemon(false, settings);
    expect(launchctl).toHaveBeenCalledWith(['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`]);
    expect(switched).toMatchObject({ running: true, hostingMode: 'embedded', launchAgentLoaded: false, launchAgentInstalled: false });
    children.add(switched.pid!);
    expect(agentLoaded).toBe(false);
  });
});

it('runs real Mihomo offline, adopts it, patches its mode and validates both YAML cases', async () => {
  const paths = fixtures();
  const settings = smokeSettings();
  const manager = new CoreManager(paths, { launchctl: unavailableAgent });
  managers.push(manager);
  const status = await manager.ensureRunning(settings);
  if (status.pid) children.add(status.pid);
  expect(status).toMatchObject({ running: true, hostingMode: 'embedded', geoReady: true, mixedPort: 27897 });
  expect(new PluginStore(paths).readLock()?.pid).toBe(status.pid);
  expect((await manager.ensureRunning(settings)).pid).toBe(status.pid);
  const reconnect = new CoreManager(paths, { launchctl: unavailableAgent });
  expect((await reconnect.ensureRunning(settings)).pid).toBe(status.pid);
  const api = new MihomoApiClient(() => ({ host: '127.0.0.1', port: 29097, secret: settings.controllerSecret }));
  expect((await api.getVersion()).version).toContain('1.19');
  await api.patchConfigs({ mode: 'global' });
  expect((await api.getConfigs()).mode).toBe('global');
  expect(await manager.validateConfig(paths.runtimeConfigFile)).toMatchObject({ ok: true });
  writeFileAtomic(paths.runtimeCandidateFile, 'rules: [\n');
  expect(await manager.validateConfig(paths.runtimeCandidateFile)).toMatchObject({ ok: false, output: expect.stringMatching(/yaml/i) });
});
