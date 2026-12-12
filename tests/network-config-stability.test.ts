import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, TOOL_NAMES, type CoreStatus, type SysProxyStatus } from '../packages/shared/src/index.js';
import { BackupManager } from '../packages/server/src/backup.js';
import { applyRuntimeConfig, buildRuntimeConfigObject } from '../packages/server/src/config-builder.js';
import { CoreManager, generateLaunchAgentRunner, isTcpPortListening, parseManagedMihomoPids } from '../packages/server/src/core-manager.js';
import { generateWatcherPlist, parseAntigravityPidsFromPs, runAppWatcherLoop } from '../packages/server/src/app-watcher.js';
import { createAppWatcherHandlers, createClashtoolServer } from '../packages/server/src/index.js';
import { OverrideEngine } from '../packages/server/src/override-engine.js';
import { ensureAppDirs, resolveAppPaths } from '../packages/server/src/paths.js';
import { ProfileManager } from '../packages/server/src/profile-manager.js';
import { PluginStore, writeFileAtomic } from '../packages/server/src/store.js';
import { buildTerminalProxyCommand, resolveActiveService, SysProxyManager, type SysProxyDaemonPayload } from '../packages/server/src/sysproxy.js';
import { TelemetryHub } from '../packages/server/src/telemetry-hub.js';
import { AssetUpdater } from '../packages/server/src/updater.js';

const requireServer = createRequire(new URL('../packages/server/package.json', import.meta.url));
const { Client } = requireServer('@modelcontextprotocol/sdk/client/index.js') as
  typeof import('../packages/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js');
const { InMemoryTransport } = requireServer('@modelcontextprotocol/sdk/inMemory.js') as
  typeof import('../packages/server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js');

const ROOT = process.cwd();
const tmpRoot = mkdtempSync(join(tmpdir(), 'clash-stability-'));
const cleanups: Array<() => Promise<void> | void> = [];

function makeFixture(name: string) {
  const homeDir = join(tmpRoot, name);
  mkdirSync(homeDir, { recursive: true });
  const paths = resolveAppPaths({ pluginRoot: ROOT, dataDir: join(homeDir, 'data'), homeDir });
  ensureAppDirs(paths);
  const store = new PluginStore(paths);
  const core = new CoreManager(paths, { launchctl: async () => { throw new Error('not loaded'); } });
  return { homeDir, paths, store, core };
}

function makeWatcherFixture(name: string, daemonRunning: boolean) {
  const fx = makeFixture(name);
  const { paths, store, core } = fx;
  const overrides = new OverrideEngine(paths, store, core);
  const profiles = new ProfileManager(paths, store, core, { overrideHook: overrides.createHook() });
  const proxyStatus: SysProxyStatus = {
    enabled: true, activeService: 'Wi-Fi', allServices: ['Wi-Fi'], host: '127.0.0.1', port: 17897, bypass: [], guardRunning: false
  };
  const sysProxy = {
    apply: vi.fn<SysProxyManager['apply']>().mockResolvedValue(proxyStatus),
    getStatus: vi.fn<SysProxyManager['getStatus']>().mockResolvedValue(proxyStatus),
    warmServiceCache: vi.fn<SysProxyManager['warmServiceCache']>().mockResolvedValue('Wi-Fi')
  };
  const api = { selectProxy: vi.fn(async (_group: string, _node: string) => {}) };
  const daemon = { isRunning: async () => daemonRunning };
  const handlers = createAppWatcherHandlers({ paths, store, core, overrides, profiles, sysProxy, api, daemon });
  const running: CoreStatus = {
    running: true, hostingMode: 'embedded', version: '', controllerUrl: 'http://127.0.0.1:9097', mixedPort: 17897,
    launchAgentInstalled: false, launchAgentLoaded: false, geoReady: true
  };
  return { ...fx, ...handlers, running, sysProxy, api, ensureRunning: vi.spyOn(core, 'ensureRunning') };
}

async function connectServer(homeDir: string, dataDir: string, autoStartCore = false) {
  const server = createClashtoolServer({ pluginRoot: ROOT, dataDir, homeDir, autoStartCore });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'stability-test', version: '1.0.0' });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await Promise.allSettled([client.close(), server.close()]);
  });
  return { server, client };
}

function generateSelfSignedCert(dir: string) {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost'
  ], { stdio: 'ignore' });
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

afterAll(async () => {
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch {}
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('System proxy and app watcher regressions', () => {
  it('clears managed proxies across instances after a route change, locally and via the daemon', async () => {
    for (const useDaemon of [false, true]) {
      const { paths, store } = makeFixture(useDaemon ? 'daemon-proxy-state' : 'local-proxy-state');
      const stateFile = join(paths.dataDir, 'sysproxy-services.json');
      const settings = store.updateSettings({ sysProxy: { enable: true } });
      let device = 'en0';
      const run = vi.fn(async (command: string, args: string[]) => {
        if (command === 'route') return { stdout: `interface: ${device}\n` };
        if (args[0] === '-listallhardwareports') {
          return { stdout: 'Hardware Port: Wi-Fi\nDevice: en0\nHardware Port: USB LAN\nDevice: en1\n' };
        }
        if (args[0] === '-listallnetworkservices') return { stdout: 'Wi-Fi\nUSB LAN\nThunderbolt Bridge\n' };
        return { stdout: '' };
      });
      const applySysProxy = vi.fn(async (_payload: SysProxyDaemonPayload) => true);
      const daemon = useDaemon ? { applySysProxy } : undefined;
      const first = new SysProxyManager(run, daemon, store);
      const options = { preferCachedService: true, skipStatusRefresh: true, allowElevation: false };
      expect(await first.warmServiceCache()).toBe('Wi-Fi');
      store.writeManagedProxyServices(['Removed Ethernet']);
      run.mockClear();
      applySysProxy.mockClear();
      expect((await first.apply(settings.sysProxy, settings.mixedPort, options)).error).toBeUndefined();
      expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual(['Wi-Fi']);
      if (useDaemon) {
        expect(applySysProxy).toHaveBeenCalledWith({
          enable: true,
          service: 'Wi-Fi',
          previousService: null,
          host: settings.sysProxy.host,
          port: settings.mixedPort,
          bypass: settings.sysProxy.bypass
        });
      }

      const secondStore = new PluginStore(paths);
      const second = new SysProxyManager(run, daemon, secondStore);
      expect(await second.warmServiceCache()).toBe('Wi-Fi');
      secondStore.writeManagedProxyServices(['Wi-Fi', 'Thunderbolt Bridge', 'Removed Ethernet', 'Wi-Fi', '']);
      expect(store.readManagedProxyServices()).toEqual(['Wi-Fi', 'Thunderbolt Bridge', 'Removed Ethernet']);
      device = 'en1';
      run.mockClear();
      applySysProxy.mockClear();
      expect((await second.apply({ ...settings.sysProxy, enable: false }, settings.mixedPort, options)).error).toBeUndefined();
      expect(run).toHaveBeenCalledWith('route', ['-n', 'get', 'default']);
      const changes = run.mock.calls.map(([, args]) => args).filter(([command]) => command.startsWith('-set'));
      if (useDaemon) {
        const payload = { enable: false, host: settings.sysProxy.host, port: settings.mixedPort, bypass: settings.sysProxy.bypass };
        expect(applySysProxy.mock.calls).toEqual([
          [{ ...payload, service: 'USB LAN', previousService: 'Wi-Fi' }],
          [{ ...payload, service: 'Thunderbolt Bridge', previousService: null }]
        ]);
        expect(changes).toEqual([]);
      } else {
        expect(changes).toEqual(['USB LAN', 'Wi-Fi', 'Thunderbolt Bridge'].flatMap((service) => [
          ['-setwebproxystate', service, 'off'],
          ['-setsecurewebproxystate', service, 'off'],
          ['-setsocksfirewallproxystate', service, 'off']
        ]));
      }
      expect(existsSync(stateFile)).toBe(false);
      expect(store.readManagedProxyServices()).toEqual([]);
    }
  });

  it('waits for a slow proxy before rolling back a rejected watcher start', async () => {
    const fx = makeWatcherFixture('watcher-throw', true);
    fx.store.updateSettings({ sysProxy: { enable: true } });
    writeFileAtomic(fx.paths.runtimeConfigFile, 'proxies: []');
    const pending = Promise.withResolvers<SysProxyStatus>();
    fx.sysProxy.apply.mockReturnValueOnce(pending.promise);
    fx.ensureRunning.mockRejectedValueOnce(new Error('start failed'));
    const start = fx.onAppStarted().catch((error: Error) => error.message);
    await vi.waitFor(() => expect(fx.ensureRunning).toHaveBeenCalledOnce());
    expect(fx.sysProxy.apply).toHaveBeenCalledOnce();
    pending.resolve(await fx.sysProxy.getStatus(fx.store.loadSettings().sysProxy, 17897));
    expect(await start).toBe('start failed');
    expect(fx.sysProxy.apply.mock.calls.map(([config]) => config.enable)).toEqual([true, false]);
  });

  it('keeps the final proxy recheck inside the watcher start sequence', async () => {
    const fx = makeWatcherFixture('watcher-recheck', true);
    const settings = fx.store.updateSettings({ sysProxy: { enable: true } });
    writeFileAtomic(fx.paths.runtimeConfigFile, 'proxies: []');
    const pending = Promise.withResolvers<SysProxyStatus>();
    const status = await fx.sysProxy.apply(settings.sysProxy, 17897);
    fx.sysProxy.getStatus.mockReturnValueOnce(pending.promise);
    fx.ensureRunning.mockResolvedValueOnce(fx.running);
    const done = vi.fn();
    const start = fx.onAppStarted().then(done);
    await vi.waitFor(() => expect(fx.sysProxy.getStatus).toHaveBeenCalledOnce());
    pending.resolve({ ...status, enabled: false });
    await start;
    expect(fx.sysProxy.apply).toHaveBeenCalledTimes(3);
    expect(fx.sysProxy.apply.mock.invocationCallOrder.at(-1)).toBeLessThan(done.mock.invocationCallOrder[0]!);
  });

  it('starts watcher proxy in parallel with core and rolls back on port conflicts', async () => {
    const fx = makeWatcherFixture('watcher-proxy-start', true);
    const settings = fx.store.updateSettings({ sysProxy: { enable: true }, selectedNodes: { Proxy: 'DIRECT' } });
    writeFileAtomic(fx.paths.runtimeConfigFile, 'rules: [MATCH,DIRECT]\n');
    let finishStartup!: (status: CoreStatus) => void;
    const startup = new Promise<CoreStatus>((resolve) => { finishStartup = resolve; });
    fx.ensureRunning.mockReturnValueOnce(startup);
    const starting = fx.onAppStarted();
    await vi.waitFor(() => expect(fx.ensureRunning).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(fx.sysProxy.apply).toHaveBeenCalledOnce());
    finishStartup(fx.running);
    await starting;
    expect(fx.api.selectProxy).toHaveBeenCalledWith('Proxy', 'DIRECT');
    expect(fx.sysProxy.apply).toHaveBeenCalledExactlyOnceWith(settings.sysProxy, settings.mixedPort, {
      allowElevation: false, skipStatusRefresh: true, preferCachedService: true
    });
    expect(fx.sysProxy.apply).toHaveBeenCalledBefore(fx.sysProxy.getStatus);

    fx.sysProxy.apply.mockClear();
    fx.sysProxy.getStatus.mockClear();
    fx.api.selectProxy.mockClear();
    fx.ensureRunning.mockResolvedValueOnce({ ...fx.running, lastError: 'Mixed port is already in use' });
    await fx.onAppStarted();
    expect(fx.sysProxy.apply.mock.calls).toEqual([
      [settings.sysProxy, settings.mixedPort, { allowElevation: false, skipStatusRefresh: true, preferCachedService: true }],
      [{ ...settings.sysProxy, enable: false }, settings.mixedPort, { allowElevation: false, skipStatusRefresh: true }]
    ]);
    expect(fx.sysProxy.getStatus).not.toHaveBeenCalled();
    expect(fx.api.selectProxy).not.toHaveBeenCalled();
  });

  it('rewrites an existing TUN runtime before starting the watcher core without a daemon', async () => {
    const fx = makeWatcherFixture('watcher-tun-downgrade', false);
    const settings = fx.store.updateSettings({ tun: { enable: true }, sysProxy: { enable: false } });
    const { yamlText } = await buildRuntimeConfigObject(null, settings, null);
    writeFileAtomic(fx.paths.runtimeConfigFile, yamlText);
    expect(yamlText).toMatch(/^tun:\n  enable: true$/m);

    fx.ensureRunning.mockImplementationOnce(async (next) => {
      expect(next.tun.enable).toBe(false);
      expect(readFileSync(fx.paths.runtimeConfigFile, 'utf8')).toMatch(/^tun:\n  enable: false$/m);
      return fx.running;
    });
    await fx.onAppStarted();
    expect(fx.ensureRunning).toHaveBeenCalledOnce();
    expect(fx.store.loadSettings().tun.enable).toBe(false);
  });
});

describe('Network & Startup Stability Regressions', () => {
  let certPair: { key: Buffer; cert: Buffer };
  let sharedSettings: ReturnType<typeof createDefaultSettings>;
  let sharedFx: ReturnType<typeof makeFixture>;

  beforeAll(async () => {
    certPair = generateSelfSignedCert(tmpRoot);
    sharedFx = makeFixture('shared-core');
    sharedSettings = {
      ...createDefaultSettings('stability-secret'),
      silentDaemon: false,
      stopCoreOnExit: true,
      mixedPort: 28301,
      controllerPort: 29301
    };
    sharedFx.store.saveSettings(sharedSettings);
    const applied = await applyRuntimeConfig(sharedFx.paths, sharedFx.core, sharedSettings, 'proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n', null);
    expect(applied.ok).toBe(true);
    const st = await sharedFx.core.ensureRunning(sharedSettings);
    expect(st.running).toBe(true);
    cleanups.push(() => sharedFx.core.dispose(true));
  });

  it('bounds closed connection bursts and drops stale telemetry on controller changes', async () => {
    const { WebSocketServer } = requireServer('ws') as typeof import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>(resolve => server.once('listening', resolve));
    const port = (server.address() as { port: number }).port;
    let secret = 'first';
    const hub = new TelemetryHub(() => ({ host: '127.0.0.1', port, secret }));
    cleanups.push(() => {
      hub.dispose();
      return new Promise<void>(resolve => server.close(() => resolve()));
    });
    server.on('connection', (socket, req) => {
      if (req.url === '/connections') {
        socket.send(JSON.stringify({ connections: Array.from({ length: 1000 }, (_, i) => ({ id: String(i) })) }));
        socket.send(JSON.stringify({ connections: [{ id: 'live' }], uploadTotal: 100 }));
      } else if (req.url?.startsWith('/logs')) {
        socket.send(JSON.stringify({ type: 'info', payload: 'first log' }));
      }
    });
    hub.poll();
    await vi.waitFor(() => {
      const data = hub.poll();
      expect(data.logs).toHaveLength(1);
      expect(data.closedConnections).toHaveLength(200);
      expect(data.closedConnections[0]?.id).toBe('999');
      expect(data.closedConnections.at(-1)?.id).toBe('800');
    });
    secret = 'second';
    expect(hub.poll()).toMatchObject({ activeConnections: [], closedConnections: [], logs: [], uploadTotal: 0 });
  });

  it('fetches IP-literal HTTPS subscription via local proxy without TLS SNI crash and accepts valid YAML with text/html header', async () => {
    const httpsServer: HttpsServer = createHttpsServer(certPair, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n');
    });
    await new Promise<void>((r) => httpsServer.listen(0, '127.0.0.1', r));
    cleanups.push(() => { httpsServer.closeAllConnections(); return new Promise<void>((r) => httpsServer.close(() => r())); });
    const port = (httpsServer.address() as { port: number }).port;

    const pm = new ProfileManager(sharedFx.paths, sharedFx.store, sharedFx.core);
    const imported = await pm.importUrl({
      url: `https://127.0.0.1:${port}/sub.yaml`,
      useProxyForUpdate: true,
      allowInsecure: true
    });
    expect(imported.type).toBe('remote');
    expect(pm.readFile(imported.id)).toContain('MATCH,DIRECT');
  });

  it('strips leaked subscription port/socks-port, injects DNS for TUN, unwraps nested dns.rawYaml, and deduplicates global overrides', async () => {
    const settings = createDefaultSettings('cfg-sec');
    settings.tun.enable = true;
    settings.dns.override = false;
    const subYaml = 'port: 7890\nsocks-port: 7891\nexternal-controller-unix: /tmp/bad.sock\nproxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n';
    const built = await buildRuntimeConfigObject(subYaml, settings, null);
    expect(built.config.port).toBeUndefined();
    expect(built.config['socks-port']).toBeUndefined();
    expect(built.config['external-controller-unix']).toBeUndefined();
    expect((built.config.dns as Record<string, unknown>)?.enable).toBe(true);
    expect((built.config.profile as Record<string, unknown>)?.['store-selected']).toBe(true);

    // Unwrap nested dns: in rawYaml
    settings.dns.override = true;
    settings.dns.rawYaml = 'dns:\n  enable: true\n  nameserver:\n    - 223.5.5.5\n';
    const unwrapped = await buildRuntimeConfigObject(null, settings, null);
    expect(unwrapped.config.dns).toEqual({ enable: true, nameserver: ['223.5.5.5'] });

    // Deduplicate global override if also bound to profile
    const fx = makeFixture('ov-dedupe');
    const engine = new OverrideEngine(fx.paths, fx.store, fx.core);
    const globalOv = engine.save({
      name: 'GlobalRule', kind: 'merge', scope: 'global', enabled: true,
      content: 'prepend-rules:\n  - DOMAIN,once.test,DIRECT\n'
    });
    const prof = {
      id: 'p1', name: 'P1', type: 'local' as const, file: 'p1.yaml', updatedAt: 1,
      updateIntervalHours: 0, useProxyForUpdate: false, userAgent: '', allowInsecure: false,
      mergeOverrideId: globalOv.id
    };
    const merged = await buildRuntimeConfigObject('proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n', createDefaultSettings('s'), prof, engine.createHook());
    expect(merged.config.rules).toEqual(['DOMAIN,once.test,DIRECT', 'MATCH,DIRECT']);

    // Strict mode JS validation catches duplicate param names on save
    expect(() => engine.validateSource('script', 'function main(a, a) { return a; }')).toThrow();
  });

  it('does not install a guard after failed automatic startup', async () => {
    const fx = makeFixture('guard-failure');
    fx.store.updateSettings({ sysProxy: { enable: true, guard: true }, mixedPort: 28712, controllerPort: 29712 });
    const guard = vi.spyOn(SysProxyManager.prototype, 'configureGuard');
    const apply = vi.spyOn(SysProxyManager.prototype, 'apply').mockRejectedValue(new Error('unexpected apply'));
    const start = vi.spyOn(CoreManager.prototype, 'ensureRunning').mockResolvedValue({
      running: false, lastError: 'blocked'
    } as CoreStatus);
    try {
      const { client, server } = await connectServer(fx.homeDir, fx.paths.dataDir, true);
      await client.callTool({ name: TOOL_NAMES.APP_BOOTSTRAP, arguments: {} });
      expect(start).toHaveBeenCalledOnce();
      expect(guard).not.toHaveBeenCalled();
      fx.store.updateSettings({ sysProxy: { enable: false } });
      await client.close();
      await server.close();
    } finally {
      fx.store.updateSettings({ sysProxy: { enable: false } });
      start.mockRestore();
      guard.mockRestore();
      apply.mockRestore();
    }
  });

  it('destroys unfinished redirect bodies and omits sensitive Location values from errors', async () => {
    const fx = makeFixture('sub-redirect');
    let closed = false;
    const server = createHttpServer((req, res) => {
      if (req.url === '/invalid') return res.writeHead(302, { Location: 'http://[bad?token=private' }).end();
      if (req.url === '/end') return res.writeHead(503).end();
      res.on('close', () => { closed = true; });
      res.writeHead(302, { Location: '/end' });
      res.write('unfinished');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const manager = new ProfileManager(fx.paths, fx.store, fx.core);
    await expect(manager.importUrl({ url, allowInsecure: true })).rejects.toThrow(/503/);
    await vi.waitFor(() => expect(closed).toBe(true));
    await expect(manager.importUrl({ url: url + '/invalid', allowInsecure: true })).rejects.toThrow(/^Invalid redirect location$/);
  });

  it('auto-starts cleanly on server open even with corrupt lock file or broken active profile and waits in bootstrap', async () => {
    const fx = makeFixture('auto-start-heal');
    const s = {
      ...createDefaultSettings('heal-sec'),
      silentDaemon: false,
      stopCoreOnExit: true,
      mixedPort: 28302,
      controllerPort: 29302
    };
    fx.store.saveSettings(s);
    writeFileSync(fx.paths.runtimeLockFile, '{corrupt json');
    writeFileAtomic(join(fx.paths.profilesDir, 'broken.yaml'), 'rules:\n  - INVALID_RULE,a,DIRECT\n');
    fx.store.saveProfiles({
      activeProfileId: 'broken',
      items: [{ id: 'broken', name: 'Broken', type: 'local', file: 'broken.yaml', updatedAt: 1, updateIntervalHours: 0, useProxyForUpdate: false, userAgent: '', allowInsecure: false }]
    });

    const report = vi.spyOn(console, 'error');
    const { client } = await connectServer(fx.homeDir, fx.paths.dataDir, true);
    const boot = await client.callTool({ name: TOOL_NAMES.APP_BOOTSTRAP, arguments: {} });
    expect(boot.isError).toBeFalsy();
    const coreStatus = (boot.structuredContent as { core: { running: boolean; mixedPort: number } }).core;
    expect(coreStatus.running).toBe(true);
    expect(coreStatus.mixedPort).toBe(28302);
    expect(report.mock.calls.flat().join(' ')).not.toContain('INVALID_RULE');
    report.mockRestore();
  });

  it('rejects duplicate/occupied ports without killing or hijacking running Mihomo, and syncs mode to runtime.yaml', async () => {
    const blockerSockets = new Set<import('node:net').Socket>();
    const blocker: NetServer = createNetServer((sock) => {
      blockerSockets.add(sock);
      sock.once('close', () => blockerSockets.delete(sock));
    });
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      for (const s of blockerSockets) s.destroy();
      return new Promise<void>((r) => blocker.close(() => r()));
    });
    const occupiedPort = (blocker.address() as { port: number }).port;

    const foreignRequests: string[] = [];
    const fakeMihomo: HttpServer = createHttpServer((req, res) => {
      if (req.headers.authorization) foreignRequests.push(req.method!);
      if (req.url === '/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: 'other-mihomo' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => fakeMihomo.listen(0, '127.0.0.1', r));
    cleanups.push(() => { fakeMihomo.closeAllConnections(); return new Promise<void>((r) => fakeMihomo.close(() => r())); });
    const otherCtrlPort = (fakeMihomo.address() as { port: number }).port;

    const foreign = makeFixture('foreign-controller');
    const conflict = foreign.store.updateSettings({ mixedPort: 28314, controllerPort: otherCtrlPort });
    expect((await foreign.core.getStatus(conflict)).running).toBe(false);
    expect((await foreign.core.ensureRunning(conflict)).lastError).toMatch(/already in use/);
    expect(foreignRequests).toEqual([]);

    const fx = makeFixture('port-guard');
    fx.store.saveSettings({
      ...createDefaultSettings('pg-sec'),
      silentDaemon: false,
      stopCoreOnExit: true,
      mixedPort: 28303,
      controllerPort: 29303
    });
    const { client } = await connectServer(fx.homeDir, fx.paths.dataDir, false);
    const started = await client.callTool({ name: TOOL_NAMES.APP_CORE_CONTROL, arguments: { action: 'start' } });
    expect((started.structuredContent as { running: boolean }).running).toBe(true);

    // 1. Reject mixedPort === httpPort
    const dupRes = await client.callTool({
      name: TOOL_NAMES.APP_SETTINGS_UPDATE,
      arguments: { patch: { httpPort: 28303 } }
    });
    expect(dupRes.isError).toBe(true);

    // 2. Reject hot-reloading mixedPort onto occupied port
    const busyMixRes = await client.callTool({
      name: TOOL_NAMES.APP_SETTINGS_UPDATE,
      arguments: { patch: { mixedPort: occupiedPort } }
    });
    expect(busyMixRes.isError).toBe(true);
    expect(fx.store.loadSettings().mixedPort).toBe(28303);

    // 3. Reject changing controllerPort onto another Mihomo — keep original Mihomo alive!
    const hijackRes = await client.callTool({
      name: TOOL_NAMES.APP_SETTINGS_UPDATE,
      arguments: { patch: { controllerPort: otherCtrlPort } }
    });
    expect(hijackRes.isError).toBe(true);
    expect(foreignRequests).toEqual([]);
    expect(fx.store.loadSettings().controllerPort).toBe(29303);

    // 4. Reject changing controllerPort onto non-Mihomo blocker — keep original Mihomo alive!
    const blockedCtrlRes = await client.callTool({
      name: TOOL_NAMES.APP_SETTINGS_UPDATE,
      arguments: { patch: { controllerPort: occupiedPort } }
    });
    expect(blockedCtrlRes.isError).toBe(true);
    const statusAfter = await client.callTool({ name: TOOL_NAMES.GET_STATUS, arguments: {} });
    expect((statusAfter.structuredContent as { running: boolean; version: string }).running).toBe(true);
    expect((statusAfter.structuredContent as { version: string }).version).not.toBe('other-mihomo');

    // 5. Reject invalid controllerHost, file:// URL, bad mtu, bad sysProxy.host
    const badInputs = await client.callTool({
      name: TOOL_NAMES.APP_SETTINGS_UPDATE,
      arguments: { patch: { controllerHost: 'http://127.0.0.1' } }
    });
    expect(badInputs.isError).toBe(true);
    const badFileUrl = await client.callTool({
      name: TOOL_NAMES.APP_SETTINGS_UPDATE,
      arguments: { patch: { defaultLatencyTestUrl: 'file:///etc/passwd' } }
    });
    expect(badFileUrl.isError).toBe(true);
    const badSysHost = await client.callTool({
      name: TOOL_NAMES.APP_SETTINGS_UPDATE,
      arguments: { patch: { sysProxy: { host: 'http://127.0.0.1 -flag' } } }
    });
    expect(badSysHost.isError).toBe(true);

    // 6. Mode switch syncs runtime.yaml
    await client.callTool({ name: TOOL_NAMES.APP_PROXIES_SET_MODE, arguments: { mode: 'global' } });
    expect(readFileSync(fx.paths.runtimeConfigFile, 'utf8')).toContain('mode: global');
  });

  it('keeps previous settings on failed proxy enable or disable', async () => {
    const fx = makeFixture('proxy-setting-failure');
    const { client } = await connectServer(fx.homeDir, fx.paths.dataDir);
    const apply = vi.spyOn(SysProxyManager.prototype, 'apply').mockResolvedValue({
      enabled: false, host: '127.0.0.1', port: 17897, activeService: null, allServices: [], guardRunning: false,
      bypass: [], error: 'proxy rejected'
    });
    try {
      for (const enable of [true, false]) {
        const previous = fx.store.updateSettings({ sysProxy: { enable: !enable } });
        const result = await client.callTool({ name: TOOL_NAMES.APP_SETTINGS_UPDATE, arguments: { patch: { sysProxy: { enable } } } });
        expect(result.isError).toBe(true);
        expect(fx.store.loadSettings()).toEqual(previous);
      }
    } finally {
      fx.store.updateSettings({ sysProxy: { enable: false } });
      apply.mockRestore();
    }
  });

  it('restores runtime bytes, settings and proxy guard when WebDAV proxy activation fails', async () => {
    const fx = makeFixture('webdav-rollback');
    const previous = fx.store.updateSettings({ mixedPort: 28711, controllerPort: 29711 });
    const passphrase = 'rollback backup key';
    writeFileAtomic(fx.paths.runtimeConfigFile, 'original: true\n');
    let snapshot = '';
    const dav = createHttpServer((req, res) => {
      if (req.method === 'PUT') {
        req.setEncoding('utf8');
        req.on('data', chunk => { snapshot += chunk; });
        req.on('end', () => res.end());
      } else res.end(snapshot);
    });
    await new Promise<void>((resolve) => dav.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => dav.close(() => resolve())));
    const port = (dav.address() as { port: number }).port;
    const { client } = await connectServer(fx.homeDir, fx.paths.dataDir);
    const apply = vi.spyOn(SysProxyManager.prototype, 'apply').mockImplementation(async config => ({
      enabled: false, host: config.host, port: 28711, activeService: null, allServices: [], guardRunning: false,
      bypass: [], error: config.enable ? 'proxy rejected' : undefined
    }));
    const guard = vi.spyOn(SysProxyManager.prototype, 'configureGuard');
    try {
      const config = { url: `http://127.0.0.1:${port}` };
      fx.store.updateSettings({ sysProxy: { enable: true } });
      const upload = await client.callTool({ name: TOOL_NAMES.APP_BACKUP_WEBDAV, arguments: {
        action: 'upload', config, passphrase
      } });
      expect(upload.isError).toBeFalsy();
      expect(snapshot).not.toContain(previous.controllerSecret);
      fx.store.updateSettings(previous);
      const result = await client.callTool({ name: TOOL_NAMES.APP_BACKUP_WEBDAV, arguments: {
        action: 'restore', name: upload.structuredContent?.name, config, passphrase
      } });
      expect(result.structuredContent).toEqual({ error: 'proxy rejected' });
      expect(fx.store.loadSettings()).toEqual(previous);
      expect(readFileSync(fx.paths.runtimeConfigFile, 'utf8')).toBe('original: true\n');
      expect(apply.mock.calls.map(([config]) => config.enable)).toEqual([true, false]);
      expect(guard).toHaveBeenLastCalledWith(previous.sysProxy, previous.mixedPort);
    } finally {
      apply.mockRestore();
      guard.mockRestore();
    }
  });

  it('brings back a previously running core when a restored controller fails to start', async () => {
    const fx = makeFixture('restart-restore');
    const previous = fx.store.updateSettings({ mixedPort: 28713, controllerPort: 29713 });
    const bundle = new BackupManager(fx.paths, fx.store).exportLocal().bundle;
    bundle.settings.controllerPort = 29714;
    const { client } = await connectServer(fx.homeDir, fx.paths.dataDir, true);
    const boot = await client.callTool({ name: TOOL_NAMES.APP_BOOTSTRAP, arguments: {} });
    expect(boot.structuredContent).toMatchObject({ core: { running: true } });
    const original = readFileSync(fx.paths.runtimeConfigFile, 'utf8');
    const reload = vi.spyOn(CoreManager.prototype, 'reloadOrRestart').mockImplementationOnce(async function (this: CoreManager) {
      await this.stop();
      throw new Error('controller failed');
    });
    try {
      const result = await client.callTool({ name: TOOL_NAMES.APP_BACKUP_IMPORT, arguments: { content: JSON.stringify(bundle) } });
      expect(result.structuredContent).toEqual({ error: 'controller failed' });
      expect(fx.store.loadSettings()).toEqual(previous);
      expect(readFileSync(fx.paths.runtimeConfigFile, 'utf8')).toBe(original);
      expect((await fx.core.getStatus(previous)).running).toBe(true);
    } finally {
      reload.mockRestore();
    }
  });

  it('rolls back failed backup imports and failed override deletions, and supports nested WebDAV directories', async () => {
    const fx = makeFixture('rollback-and-dav');
    const s = {
      ...createDefaultSettings('rb-sec'),
      silentDaemon: false,
      stopCoreOnExit: true,
      mixedPort: 28304,
      controllerPort: 29304
    };
    fx.store.saveSettings(s);
    const { client } = await connectServer(fx.homeDir, fx.paths.dataDir, false);

    // Backup rollback on invalid YAML
    const badBackup = JSON.stringify({
      version: 1,
      exportedAt: Date.now(),
      settings: { ...s, mixedPort: 19999 },
      profilesState: {
        activeProfileId: 'bad1',
        items: [{ id: 'bad1', name: 'Bad', type: 'local', file: 'bad1.yaml', updatedAt: 1, updateIntervalHours: 0, useProxyForUpdate: false, userAgent: '', allowInsecure: false }]
      },
      profileFiles: { 'bad1.yaml': 'rules:\n  - INVALID_RULE,foo,DIRECT\n' },
      overrides: [],
      overrideFiles: {}
    });
    const imp = await client.callTool({ name: TOOL_NAMES.APP_BACKUP_IMPORT, arguments: { content: badBackup } });
    expect(imp.isError).toBe(true);
    expect(fx.store.loadSettings().mixedPort).toBe(28304);
    expect(fx.store.loadProfiles().activeProfileId).toBeNull();

    // Override deletion rollback
    const ov = await client.callTool({
      name: TOOL_NAMES.APP_OVERRIDES_SAVE,
      arguments: {
        name: 'ReqGroup', kind: 'merge', scope: 'global', enabled: true,
        content: 'proxy-groups:\n  - name: NeededProxy\n    type: select\n    proxies: [DIRECT]\n'
      }
    });
    const ovId = (ov.structuredContent as { id: string }).id;
    await client.callTool({
      name: TOOL_NAMES.APP_PROFILES_IMPORT_LOCAL,
      arguments: { name: 'Depends', content: 'proxies: []\nrules:\n  - MATCH,NeededProxy\n' }
    });
    const del = await client.callTool({ name: TOOL_NAMES.APP_OVERRIDES_DELETE, arguments: { id: ovId } });
    expect(del.isError).toBe(true);
    const listAfter = await client.callTool({ name: TOOL_NAMES.APP_OVERRIDES_LIST, arguments: {} });
    expect((listAfter.structuredContent as { items: unknown[] }).items).toHaveLength(1);

    // Nested WebDAV directory creation (RFC 4918 segment-by-segment MKCOL)
    const created = new Set<string>(['/dav/']);
    const davServer: HttpServer = createHttpServer((req, res) => {
      const p = req.url ?? '/';
      if (req.method === 'PROPFIND') {
        res.writeHead(created.has(p) ? 207 : 404);
        res.end();
        return;
      }
      if (req.method === 'MKCOL') {
        const parent = p.replace(/[^/]+\/?$/, '');
        if (!created.has(parent)) {
          res.writeHead(409);
          res.end();
          return;
        }
        created.add(p);
        res.writeHead(201);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end();
    });
    await new Promise<void>((r) => davServer.listen(0, '127.0.0.1', r));
    cleanups.push(() => { davServer.closeAllConnections(); return new Promise<void>((r) => davServer.close(() => r())); });
    const davPort = (davServer.address() as { port: number }).port;
    const bm = new BackupManager(fx.paths, fx.store);
    expect(await bm.testWebDav({
      url: `http://127.0.0.1:${davPort}/dav`, username: '', password: '', directory: '/backups/clashtool'
    })).toEqual({ ok: true });
    expect(created.has('/dav/backups/clashtool/')).toBe(true);
  });

  it('handles SysProxy renamed services, TUN routes, HTTPS/SOCKS drift, IPv6 commands, 4xx site probes, boot wait, and daemon update hint', async () => {
    // 1. Renamed macOS network service via -listnetworkserviceorder
    const svcOrder = '(1) Office Network\n(Hardware Port: Wi-Fi, Device: en0)\n';
    expect(resolveActiveService('   interface: en0\n', 'Hardware Port: Wi-Fi\nDevice: en0\n', ['Office Network'], svcOrder))
      .toBe('Office Network');
    // 2. TUN utun198 active route falls back to USB LAN
    expect(resolveActiveService('   interface: utun198\n', '', ['USB 10/100/1000 LAN', 'Thunderbolt Bridge']))
      .toBe('USB 10/100/1000 LAN');
    // 3. HTTPS/SOCKS drift detected
    const sp = new SysProxyManager(async (cmd, args) => {
      if (cmd === 'route') return { stdout: '   interface: en0\n' };
      if (args[0] === '-listallhardwareports') return { stdout: 'Hardware Port: Wi-Fi\nDevice: en0\n' };
      if (args[0] === '-listallnetworkservices') return { stdout: 'Wi-Fi\n' };
      if (args[0] === '-getwebproxy') return { stdout: 'Enabled: Yes\nServer: 127.0.0.1\nPort: 17897\n' };
      if (args[0] === '-getsecurewebproxy') return { stdout: 'Enabled: No\nServer: \nPort: 0\n' };
      if (args[0] === '-getsocksfirewallproxy') return { stdout: 'Enabled: Yes\nServer: 127.0.0.1\nPort: 9999\n' };
      if (args[0] === '-getproxybypassdomains') return { stdout: 'localhost\n' };
      return { stdout: '' };
    });
    const st = await sp.getStatus({ enable: true, guard: true, guardIntervalSec: 15, bypass: ['localhost'], host: '127.0.0.1' }, 17897);
    expect(st.enabled).toBe(false);
    expect(st.externalProxy).toBe('127.0.0.1:9999');

    // 4. IPv6 terminal proxy command
    expect(buildTerminalProxyCommand('::1', 17897)).toContain('http://[::1]:17897');

    // 5. LaunchAgent runner waits for LaunchDaemon socket at boot
    const runner = generateLaunchAgentRunner('/bin/mihomo', '/tmp/w', '/tmp/w/runtime.yaml', createDefaultSettings('s'));
    expect(runner).toContain('WAIT_COUNT');
    expect(runner).toContain('/Library/LaunchDaemons/');

    // 6. TelemetryHub testSites treats 403/404 as reachable (ok: true) and 500 as failed
    const probeSrv: HttpServer = createHttpServer((req, res) => {
      res.writeHead(req.url === '/403' ? 403 : 500);
      res.end();
    });
    await new Promise<void>((r) => probeSrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => { probeSrv.closeAllConnections(); return new Promise<void>((r) => probeSrv.close(() => r())); });
    const probePort = (probeSrv.address() as { port: number }).port;
    const hub = new TelemetryHub(() => ({ host: '127.0.0.1', port: 29301, secret: 'stability-secret' }));
    const results = await hub.testSites([
      { id: 'c', name: '403', url: `http://127.0.0.1:${probePort}/403` },
      { id: 'e', name: '500', url: `http://127.0.0.1:${probePort}/500` }
    ], sharedSettings, 5000);
    expect(results[0]).toMatchObject({ ok: true, statusCode: 403 });
    expect(results[1]).toMatchObject({ ok: false, statusCode: 500 });

    // 7. AssetUpdater flags daemonNeedsReinstall when hostingMode is launch_daemon even if tun.enable is false
    const fx = makeFixture('updater-daemon-hint');
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const assetName = `mihomo-darwin-${arch}-v1.20.0.gz`;
    const archive = gzipSync(Buffer.from('#!/bin/sh\necho v1.20.0\n'));
    const digest = 'sha256:' + createHash('sha256').update(archive).digest('hex');
    const mockCore = {
      getStatus: async () => ({ running: true, hostingMode: 'launch_daemon' }),
      restart: async () => ({ running: true, hostingMode: 'launch_daemon' }),
      validateConfig: async () => ({ ok: true, output: '' }),
      reloadOrRestart: async () => ({ running: true, hostingMode: 'launch_daemon' })
    } as unknown as CoreManager;
    const updater = new AssetUpdater(fx.paths, mockCore, {
      transport: {
        async fetchBuffer(url) {
          if (url.includes('mihomo/releases')) {
            return Buffer.from(JSON.stringify({
              tag_name: 'v1.20.0',
              assets: [{ name: assetName, digest, browser_download_url: `https://example.test/${assetName}` }]
            }));
          }
          return archive;
        }
      },
      verifyBinary: async () => {}
    });
    const upd = await updater.applyUpdate('mihomo', { ...sharedSettings, tun: { ...sharedSettings.tun, enable: false } });
    expect(upd.daemonNeedsReinstall).toBe(true);
  });

  it('follows Antigravity lifecycle by default: keeps core alive while another instance exists, stops embedded/daemon/sysproxy on last exit', async () => {
    // 1. Default settings follow Antigravity start/exit lifecycle
    const defaults = createDefaultSettings('lifecycle-sec');
    expect(defaults.silentDaemon).toBe(false);
    expect(defaults.stopCoreOnExit).toBe(true);

    // 2. Multi-instance server sharing one dataDir (even with legacy stopCoreOnExit: false):
    // closing 1st keeps Mihomo alive, closing last stops Mihomo
    const fx = makeFixture('multi-instance-exit');
    const settings = {
      ...createDefaultSettings('multi-sec'),
      silentDaemon: false,
      stopCoreOnExit: false,
      mixedPort: 27319,
      controllerPort: 29319
    };
    fx.store.saveSettings(settings);
    const server1 = createClashtoolServer({ pluginRoot: ROOT, dataDir: fx.paths.dataDir, homeDir: join(tmpRoot, 'multi-instance-exit'), autoStartCore: true });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: 'c1', version: '1.0.0' });
    await Promise.all([server1.connect(st1), client1.connect(ct1)]);
    cleanups.push(async () => { await Promise.allSettled([client1.close(), server1.close()]); });

    const b1 = (await client1.callTool({ name: TOOL_NAMES.APP_BOOTSTRAP, arguments: {} })).structuredContent as { core: { running: boolean; pid?: number } };
    expect(b1.core.running).toBe(true);
    const livePid = b1.core.pid!;
    expect(livePid).toBeGreaterThan(0);

    // Second instance attaches to same dataDir
    const server2 = createClashtoolServer({ pluginRoot: ROOT, dataDir: fx.paths.dataDir, homeDir: join(tmpRoot, 'multi-instance-exit'), autoStartCore: true });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: 'c2', version: '1.0.0' });
    await Promise.all([server2.connect(st2), client2.connect(ct2)]);
    cleanups.push(async () => { await Promise.allSettled([client2.close(), server2.close()]); });
    const b2 = (await client2.callTool({ name: TOOL_NAMES.APP_BOOTSTRAP, arguments: {} })).structuredContent as { core: { running: boolean; pid?: number } };
    expect(b2.core.running).toBe(true);
    expect(b2.core.pid).toBe(livePid);

    // Close first instance -> Mihomo must keep running because second instance is alive
    await Promise.allSettled([client1.close(), server1.close()]);
    await new Promise((r) => setTimeout(r, 250));
    const afterFirstClose = (await client2.callTool({ name: TOOL_NAMES.APP_BOOTSTRAP, arguments: {} })).structuredContent as { core: { running: boolean; pid?: number } };
    expect(afterFirstClose.core.running).toBe(true);
    expect(afterFirstClose.core.pid).toBe(livePid);

    // Close last instance -> Mihomo must stop automatically and clear runtime lock
    await Promise.allSettled([client2.close(), server2.close()]);
    const deadline = Date.now() + 3000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(livePid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
    expect(fx.store.readLock()).toBeNull();

    // 3. CoreManager.dispose with stopDaemon + unloadStaleLaunchAgent stops LaunchDaemon core & cleans stale LaunchAgent plist
    const daemonFx = makeFixture('daemon-dispose');
    mkdirSync(join(tmpRoot, 'daemon-dispose', 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(daemonFx.paths.launchAgentPlist, '<plist/>');
    let daemonRunningPid: number | undefined = 424242;
    let bootoutCalled = false;
    const daemonCore = new CoreManager(daemonFx.paths, {
      launchctl: async ([cmd]) => {
        if (cmd === 'print') return { stdout: '  pid = 515151\n' };
        if (cmd === 'bootout') bootoutCalled = true;
        return { stdout: '' };
      },
      daemonDelegate: {
        start: async () => 424242,
        stop: async () => { daemonRunningPid = undefined; },
        getPid: async () => daemonRunningPid,
        isRunning: async () => true
      }
    });
    daemonFx.store.writeLock({
      pid: 424242,
      hostingMode: 'launch_daemon',
      controllerUrl: 'http://127.0.0.1:29320',
      mixedPort: 27320,
      startedAt: Date.now(),
      binaryPath: daemonFx.paths.vendorMihomo
    });
    await daemonCore.dispose(true, { stopDaemon: true, unloadStaleLaunchAgent: true });
    expect(daemonRunningPid).toBeUndefined();
    expect(bootoutCalled).toBe(true);
    expect(existsSync(daemonFx.paths.launchAgentPlist)).toBe(false);
    expect(daemonFx.store.readLock()).toBeNull();

    // 4. SysProxyManager.apply with skipStatusRefresh turns proxy off without running -getwebproxy probes
    const seenCmds: string[] = [];
    const fastSp = new SysProxyManager(async (cmd, args) => {
      seenCmds.push(`${cmd}:${args[0] ?? ''}`);
      if (cmd === 'route') return { stdout: '   interface: en0\n' };
      if (args[0] === '-listallhardwareports') return { stdout: 'Hardware Port: Wi-Fi\nDevice: en0\n' };
      if (args[0] === '-listallnetworkservices') return { stdout: 'Wi-Fi\n' };
      return { stdout: '' };
    });
    await fastSp.apply(
      { enable: false, guard: false, guardIntervalSec: 15, bypass: ['localhost'], host: '127.0.0.1' },
      17897,
      { allowElevation: false, skipStatusRefresh: true }
    );
    expect(seenCmds).toContain('networksetup:-setwebproxystate');
    expect(seenCmds).not.toContain('networksetup:-getwebproxy');

    // 5. App watcher follows Antigravity start/exit edges: idle stays off, launch starts real Mihomo, quit stops it, relaunch starts it again
    const watchFx = makeFixture('app-watcher-cycle');
    const watchSettings = {
      ...createDefaultSettings('watch-sec'),
      silentDaemon: false,
      mixedPort: 27321,
      controllerPort: 29321
    };
    watchFx.store.saveSettings(watchSettings);
    const plistXml = generateWatcherPlist('/opt/homebrew/bin/node', '/plugin/dist/server.mjs', watchFx.paths);
    expect(plistXml).toContain('com.clashtool.mihomo.watcher');
    expect(plistXml).toContain('--app-watcher');
    expect(plistXml).toContain('/opt/homebrew/bin/node');
    expect(parseAntigravityPidsFromPs([
      '95174 /Applications/Antigravity.app/Contents/MacOS/Antigravity',
      '95189 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper',
      '95204 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Renderer).app/Contents/MacOS/Antigravity Helper (Renderer)',
      '95341 /Applications/Antigravity.app/Contents/Resources/bin/language_server'
    ].join('\n'))).toEqual([95174]);

    let simulatedAppPid: number | null = null;
    const events: string[] = [];
    let liveWatcherPid: number | undefined;
    let tick = 0;
    await runAppWatcherLoop({
      paths: watchFx.paths,
      store: watchFx.store,
      checkInitialRunning: false,
      pollIdleMs: 20,
      pollActiveMs: 20,
      confirmExitMs: 20,
      maxTicks: 9,
      findAppPids: async () => {
        tick += 1;
        // Tick 1: IDLE (Antigravity closed)
        // Tick 2..3: Antigravity opens (pid 1001)
        // Tick 4..5: Antigravity closes completely
        // Tick 6+: Antigravity reopens (pid 1002)
        if (tick === 2 || tick === 3) simulatedAppPid = 1001;
        else if (tick === 4 || tick === 5 || tick === 6) simulatedAppPid = null;
        else if (tick >= 7) simulatedAppPid = 1002;
        return simulatedAppPid ? [simulatedAppPid] : [];
      },
      isAppPidAlive: (pid) => {
        tick += 1;
        if (pid === 1001 && tick >= 4) {
          simulatedAppPid = null;
          return false;
        }
        return simulatedAppPid === pid;
      },
      onAppStarted: async () => {
        events.push(`start:${simulatedAppPid}`);
        const st = await watchFx.core.ensureRunning(watchSettings);
        expect(st.running).toBe(true);
        liveWatcherPid = st.pid;
        if (liveWatcherPid) cleanups.push(() => { try { process.kill(liveWatcherPid!, 'SIGKILL'); } catch {} });
      },
      onAppExited: async () => {
        events.push('exit');
        await watchFx.core.dispose(true, { stopDaemon: true, unloadStaleLaunchAgent: true });
        if (liveWatcherPid) {
          expect(() => process.kill(liveWatcherPid!, 0)).toThrow();
        }
        expect(watchFx.store.readLock()).toBeNull();
      }
    });
    expect(events).toEqual(['start:1001', 'exit', 'start:1002']);
    await watchFx.core.dispose(true);
    expect(watchFx.store.readWatcherPid()).toBeNull();
  });

  it('times out without stealing an old lock held by a live process', async () => {
    const fx = makeFixture('live-lock');
    const path = join(fx.paths.dataDir, 'core-op.lock');
    const lock = JSON.stringify({ pid: process.pid, token: 'live', startedAt: Date.now() - 60000 });
    writeFileAtomic(path, lock);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(now).mockReturnValueOnce(now).mockReturnValue(now + 16000);
    try {
      await expect(fx.core.dispose(false)).rejects.toThrow(/timed out/i);
      expect(readFileSync(path, 'utf8')).toBe(lock);
    } finally {
      clock.mockRestore();
    }
  });

  it('serializes concurrent CoreManager starts via cross-process lock and recovers lockless orphan Mihomo instances', async () => {
    const uid = process.getuid?.() ?? 501;
    expect(parseManagedMihomoPids([
      `41001 ${uid} /plugin/vendor/mihomo -d /data/mihomo -f /data/mihomo/runtime.yaml`,
      `41002 ${uid} /plugin/vendor/mihomo -d /data/mihomo -t -f /data/mihomo/runtime.yaml`,
      `41003 0 /Library/Application Support/clashtool-agy/mihomo -d /data/mihomo -f /data/mihomo/runtime.yaml`,
      `41004 ${uid} /Applications/Other/mihomo -d /other/mihomo -f /other/mihomo/runtime.yaml`,
      `41006 ${uid} /other/tool -d /data/mihomo -f /data/mihomo/runtime.yaml`,
      `41007 ${uid} /plugin/vendor/mihomo -d /data/mihomo -f /data/mihomo/runtime.yaml.extra`,
      `41005 ${uid} /plugin/vendor/mihomo -d /data/mihomo -f /data/mihomo/runtime.yaml`
    ].join('\n'), '/data/mihomo', '/data/mihomo/runtime.yaml', {
      currentUid: uid,
      excludePids: [41005]
    })).toEqual([41001]);

    const fx = makeFixture('concurrent-start-and-orphan');
    const settings = {
      ...createDefaultSettings('race-sec'),
      silentDaemon: false,
      mixedPort: 27322,
      controllerPort: 29322
    };
    fx.store.saveSettings(settings);

    const coreA = new CoreManager(fx.paths, { launchctl: async () => { throw new Error('not loaded'); } });
    const coreB = new CoreManager(fx.paths, { launchctl: async () => { throw new Error('not loaded'); } });
    const [statusA, statusB] = await Promise.all([
      coreA.ensureRunning(settings),
      coreB.ensureRunning(settings)
    ]);
    const livePid = statusA.pid!;
    cleanups.push(() => { try { process.kill(livePid, 'SIGKILL'); } catch {} });

    expect(statusA.running).toBe(true);
    expect(statusB.running).toBe(true);
    expect(statusA.lastError).toBeUndefined();
    expect(statusB.lastError).toBeUndefined();
    expect(livePid).toBeGreaterThan(0);
    expect(statusB.pid).toBe(livePid);
    expect(await isTcpPortListening('127.0.0.1', settings.mixedPort, 500)).toBe(true);

    // Simulate a lockless orphan Mihomo: remove runtime.lock.json and use a fresh CoreManager with no child reference
    fx.store.clearLock();
    const coreC = new CoreManager(fx.paths, { launchctl: async () => { throw new Error('not loaded'); } });
    const afterStop = await coreC.stop();
    expect(afterStop.running).toBe(false);
    expect(() => process.kill(livePid, 0)).toThrow();

    // Fresh start after orphan cleanup succeeds cleanly with both controller and proxy port listening
    const restarted = await coreC.ensureRunning(settings);
    if (restarted.pid) cleanups.push(() => { try { process.kill(restarted.pid!, 'SIGKILL'); } catch {} });
    expect(restarted.running).toBe(true);
    expect(restarted.lastError).toBeUndefined();
    expect(await isTcpPortListening('127.0.0.1', settings.mixedPort, 500)).toBe(true);
    await coreC.stop();
  });

  it('cleans up an abandoned launch that never receives a PID', async () => {
    const fx = makeFixture('pending-launch');
    const started = vi.fn(async () => {});
    const exited = vi.fn(async () => {});
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let checks = 0;
    try {
      await runAppWatcherLoop({
        paths: fx.paths, store: fx.store, checkInitialRunning: false, maxTicks: 2,
        pollActiveMs: 1, pollIdleMs: 1, confirmExitMs: 1,
        findAppPids: async () => {
          if (++checks === 1) return [0];
          clock.mockReturnValue(now + 5000);
          return [];
        },
        onAppStarted: started, onAppExited: exited
      });
    } finally {
      clock.mockRestore();
    }
    expect(started).toHaveBeenCalledOnce();
    expect(exited).toHaveBeenCalledOnce();
  });

  it('waits for an exiting watcher lock during hot restart instead of exiting immediately', async () => {
    const fx = makeFixture('watcher-hot-restart');
    fx.store.saveSettings({ ...createDefaultSettings('watcher-race-sec'), silentDaemon: false });
    // Simulate previous watcher still alive briefly while shutting down
    fx.store.writeWatcherPid(process.ppid);
    const logs: string[] = [];
    const timer = setTimeout(() => {
      fx.store.clearWatcherPid(process.ppid);
    }, 120);
    try {
      await runAppWatcherLoop({
        paths: fx.paths,
        store: fx.store,
        checkInitialRunning: false,
        enableWorkspaceEvents: false,
        pollIdleMs: 20,
        pollActiveMs: 20,
        maxTicks: 1,
        findAppPids: async () => [],
        onAppStarted: async () => {},
        onAppExited: async () => {},
        log: (msg) => logs.push(msg)
      });
    } finally {
      clearTimeout(timer);
    }
    expect(logs.some((line) => line.startsWith(`ready pid=${process.pid}`))).toBe(true);
    expect(fx.store.readWatcherPid()).toBeNull();
  });
});
