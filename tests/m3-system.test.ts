import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../packages/shared/src/index.js';
import { PrivilegedDaemon } from '../packages/daemon/src/index.js';
import { generateInstallScript, generateUninstallScript } from '../packages/daemon/src/installer.js';
import { BackupManager } from '../packages/server/src/backup.js';
import { CoreManager, generateLaunchAgentRunner } from '../packages/server/src/core-manager.js';
import { DaemonClient } from '../packages/server/src/daemon-client.js';
import { ensureAppDirs, resolveAppPaths } from '../packages/server/src/paths.js';
import { PluginStore } from '../packages/server/src/store.js';
import { SysProxyManager } from '../packages/server/src/sysproxy.js';
import { AssetUpdater, type GitHubRelease } from '../packages/server/src/updater.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function unixRequest(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  token?: string,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
          ...(token ? { 'x-clash-daemon-token': token } : {}),
          ...(payload !== undefined
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      }
    );
    req.once('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M3 PrivilegedDaemon & DaemonClient security and sysproxy', () => {
  it('enforces token auth, binary whitelist, path traversal protection, and passwordless sysproxy', async () => {
    const root = makeTempDir('cv-m3-daemon-');
    const supportDir = join(root, 'support');
    const workDir = join(root, 'data', 'mihomo');
    const socketPath = join(root, 'daemon.sock');
    const tokenPath = join(supportDir, 'token');
    const token = 'test-secret-token-1234567890abcdef';
    mkdirSync(supportDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });

    const fakeBinary = join(supportDir, 'mihomo');
    writeFileSync(fakeBinary, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    chmodSync(fakeBinary, 0o755);

    const rogueBinary = join(root, 'rogue-bin');
    writeFileSync(rogueBinary, '#!/bin/sh\necho pwned\n', { mode: 0o755 });

    const validConfig = join(workDir, 'runtime.yaml');
    writeFileSync(validConfig, 'mixed-port: 27897\n');
    const outsideConfig = join(root, 'outside.yaml');
    writeFileSync(outsideConfig, 'mixed-port: 27897\n');
    const symlinkConfig = join(workDir, 'escape.yaml');
    symlinkSync(outsideConfig, symlinkConfig);

    const networkCalls: string[][] = [];
    const daemon = new PrivilegedDaemon({
      socketPath,
      tokenPath,
      supportDir,
      config: {
        version: '1.0.0',
        allowedBinaries: [fakeBinary],
        allowedWorkDir: workDir,
        requireRootBinaryOwner: false
      },
      runNetworksetup: async (args) => {
        networkCalls.push(args);
        if (args[0] === '-listallnetworkservices') {
          return { stdout: 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\nUSB LAN\n' };
        }
        return { stdout: '' };
      }
    });
    await daemon.listen();
    cleanups.push(() => daemon.close());

    // 1. Unauthorized token rejection
    const noAuth = await unixRequest(socketPath, 'GET', '/status');
    expect(noAuth.status).toBe(401);
    const badAuth = await unixRequest(socketPath, 'GET', '/status', 'wrong-token');
    expect(badAuth.status).toBe(401);

    // 2. Non-whitelisted binary rejected
    const badBin = await unixRequest(socketPath, 'POST', '/start', token, {
      binaryPath: rogueBinary,
      workDir,
      configPath: validConfig
    });
    expect(badBin.status).toBe(403);

    // 3. Path traversal & symlink escape rejected
    const traverse = await unixRequest(socketPath, 'POST', '/start', token, {
      workDir: join(workDir, '..'),
      configPath: outsideConfig
    });
    expect(traverse.status).toBe(403);

    const symlinkEscape = await unixRequest(socketPath, 'POST', '/start', token, {
      workDir,
      configPath: symlinkConfig
    });
    expect(symlinkEscape.status).toBe(403);

    const nonYaml = await unixRequest(socketPath, 'POST', '/start', token, {
      workDir,
      configPath: fakeBinary
    });
    expect(nonYaml.status).toBe(403);

    // 4. Sysproxy input validation rejects unknown service and flag injection
    const badService = await unixRequest(socketPath, 'POST', '/sysproxy', token, {
      enable: true,
      service: 'Wi-Fi; rm -rf /',
      host: '127.0.0.1',
      port: 17897,
      bypass: ['localhost']
    });
    expect(badService.status).toBe(400);

    const badBypass = await unixRequest(socketPath, 'POST', '/sysproxy', token, {
      enable: true,
      service: 'Wi-Fi',
      host: '127.0.0.1',
      port: 17897,
      bypass: ['-setwebproxy']
    });
    expect(badBypass.status).toBe(400);

    // 5. SysProxyManager delegates to DaemonClient with ZERO osascript elevation prompts
    const paths = resolveAppPaths({ pluginRoot: root, dataDir: join(root, 'data'), homeDir: root });
    const client = new DaemonClient(paths, { socketPath, supportDir, tokenPath });
    const status = await client.getStatus();
    expect(status.running).toBe(true);
    expect(status.installed).toBe(true);

    let osascriptCalled = false;
    const sysProxy = new SysProxyManager(async (cmd, args) => {
      if (cmd === 'osascript') {
        osascriptCalled = true;
        throw new Error('osascript must not be called when daemon is running');
      }
      if (cmd === 'route') return { stdout: '   interface: en0\n' };
      if (args[0] === '-listallhardwareports') return { stdout: 'Hardware Port: Wi-Fi\nDevice: en0\n' };
      if (args[0] === '-listallnetworkservices') return { stdout: 'Wi-Fi\n' };
      if (args[0] === '-getwebproxy') return { stdout: 'Enabled: Yes\nServer: 127.0.0.1\nPort: 17897\n' };
      if (args[0] === '-getproxybypassdomains') return { stdout: '127.0.0.1\nlocalhost\n' };
      return { stdout: '' };
    }, client);

    const applied = await sysProxy.apply(
      { enable: true, guard: false, guardIntervalSec: 15, host: '127.0.0.1', bypass: ['127.0.0.1', 'localhost'] },
      17897
    );
    expect(osascriptCalled).toBe(false);
    expect(applied.enabled).toBe(true);
    expect(networkCalls.some((c) => c[0] === '-setwebproxy' && c[1] === 'Wi-Fi' && c[3] === '17897')).toBe(true);

    // 6. Start & stop whitelisted binary cleanly via DaemonClient
    const pid = await client.start(createDefaultSettings('sec'), rogueBinary, workDir, validConfig);
    expect(pid).toBeGreaterThan(0);
    expect(await client.getPid()).toBe(pid);
    await client.stop();
    expect(await client.getPid()).toBeUndefined();
  });

  it('generates secure LaunchDaemon install and uninstall scripts with ad-hoc codesign', () => {
    const { script, plistContent } = generateInstallScript({
      daemonScriptSource: '/opt/plugin/dist/daemon.mjs',
      mihomoBinarySource: '/opt/plugin/vendor/mihomo',
      allowedWorkDir: '/Users/alice/.gemini/antigravity/plugin_data/clash-verge/mihomo',
      nodePath: '/opt/homebrew/bin/node',
      ownerUid: 501,
      ownerGid: 20
    });
    expect(plistContent).toContain('<key>RunAtLoad</key><true/>');
    expect(plistContent).toContain('<key>KeepAlive</key><true/>');
    expect(script).toContain('/usr/bin/codesign --force --sign - "$TMP_MIHOMO"');
    expect(script).toContain('/usr/sbin/chown 501:20');
    expect(script).toContain('/bin/chmod 0600');
    expect(script).toContain('/bin/launchctl bootstrap system');

    const uninstall = generateUninstallScript();
    expect(uninstall).toContain('/bin/launchctl bootout system/com.clashtool.mihomo.daemon');
    expect(uninstall).toContain('/Library/LaunchDaemons/com.clashtool.mihomo.daemon.plist');
  });
});

describe('M3 AssetUpdater SHA256 verification and automatic rollback', () => {
  it('verifies SHA256 and automatically rolls back Mihomo when health restart fails', async () => {
    const root = makeTempDir('cv-m3-updater-');
    const paths = resolveAppPaths({ pluginRoot: root, dataDir: join(root, 'data'), homeDir: root });
    ensureAppDirs(paths);
    mkdirSync(join(paths.dataDir, 'bin'), { recursive: true });
    const activeBin = join(paths.dataDir, 'bin', 'mihomo');
    writeFileSync(activeBin, 'PREVIOUS-GOOD-BINARY', { mode: 0o755 });
    writeFileSync(join(paths.dataDir, 'bin', 'mihomo-version.json'), JSON.stringify({ version: 'v1.19.0' }));

    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const assetName = `mihomo-darwin-${arch}-v1.19.99.gz`;
    const newArchive = gzipSync(Buffer.from('NEW-BROKEN-BINARY'));
    const validSha = createHash('sha256').update(newArchive).digest('hex');

    let badDigestMode = true;
    const makeRelease = (): GitHubRelease => ({
      tag_name: 'v1.19.99',
      assets: [
        {
          name: assetName,
          browser_download_url: `https://example.test/${assetName}`,
          digest: `sha256:${badDigestMode ? '0'.repeat(64) : validSha}`
        }
      ]
    });
    const geoRelease: GitHubRelease = {
      tag_name: '20261209',
      assets: ['country.mmdb', 'geoip.dat', 'geosite.dat'].map((name) => ({
        name,
        browser_download_url: `https://example.test/${name}`
      }))
    };

    const restartMock = vi.fn()
      .mockResolvedValueOnce({ running: false, lastError: 'health probe failed' })
      .mockResolvedValueOnce({ running: true });
    const fakeCore = {
      getStatus: vi.fn().mockResolvedValue({ running: true }),
      restart: restartMock,
      validateConfig: vi.fn().mockResolvedValue({ ok: true, output: '' }),
      reloadOrRestart: vi.fn().mockResolvedValue({ running: true })
    } as unknown as CoreManager;

    const updater = new AssetUpdater(paths, fakeCore, {
      transport: {
        async fetchBuffer(url) {
          if (url.includes('mihomo/releases')) return Buffer.from(JSON.stringify(makeRelease()));
          if (url.includes('meta-rules-dat')) return Buffer.from(JSON.stringify(geoRelease));
          if (url.endsWith(assetName)) return newArchive;
          return Buffer.from(`GEO-DATA-${url}`);
        }
      },
      verifyBinary: async () => {}
    });

    const settings = createDefaultSettings('secret');
    const check = await updater.checkUpdates(settings);
    expect(check.mihomo.currentVersion).toBe('v1.19.0');
    expect(check.mihomo.latestVersion).toBe('v1.19.99');
    expect(check.mihomo.hasUpdate).toBe(true);

    // SHA256 mismatch aborts cleanly without altering previous binary
    await expect(updater.applyUpdate('mihomo', settings)).rejects.toThrow(/SHA256 mismatch/);
    expect(readFileSync(activeBin, 'utf8')).toBe('PREVIOUS-GOOD-BINARY');

    // Valid SHA256 but failed restart triggers automatic rollback to PREVIOUS-GOOD-BINARY
    badDigestMode = false;
    await expect(updater.applyUpdate('mihomo', settings)).rejects.toThrow(/rolled back/);
    expect(readFileSync(activeBin, 'utf8')).toBe('PREVIOUS-GOOD-BINARY');
    expect(JSON.parse(readFileSync(join(paths.dataDir, 'bin', 'mihomo-version.json'), 'utf8')).version).toBe('v1.19.0');
    expect(restartMock).toHaveBeenCalledTimes(2);

    // Geo update succeeds and writes geo-versions.json
    const geoRes = await updater.applyUpdate('geo', settings);
    expect(geoRes.geoTag).toBe('20261209');
    expect(existsSync(join(paths.mihomoWorkDir, 'country.mmdb'))).toBe(true);
    expect(existsSync(join(paths.mihomoWorkDir, 'geo-versions.json'))).toBe(true);
  });
});

describe('M3 BackupManager local and WebDAV backup/restore', () => {
  it('exports/imports local bundles safely and completes full WebDAV PROPFIND/MKCOL/PUT/GET/DELETE cycle', async () => {
    const root = makeTempDir('cv-m3-backup-');
    const paths = resolveAppPaths({ pluginRoot: root, dataDir: join(root, 'data'), homeDir: root });
    ensureAppDirs(paths);
    const store = new PluginStore(paths);
    const backup = new BackupManager(paths, store);

    store.updateSettings({ mixedPort: 18888, logLevel: 'debug' });
    writeFileSync(join(paths.profilesDir, 'p1.yaml'), 'proxies: []\nrules:\n  - MATCH,DIRECT\n');
    store.saveProfiles({
      activeProfileId: 'p1',
      items: [{
        id: 'p1', name: 'TestSub', type: 'local', file: 'p1.yaml', updatedAt: Date.now(),
        updateIntervalHours: 0, useProxyForUpdate: false, userAgent: 'clash-verge/v2', allowInsecure: false
      }]
    });

    // Local export + path-traversal rejection
    const exported = backup.exportLocal();
    expect(exported.filename).toMatch(/^clash-verge-backup-.*\.json$/);
    const malicious = JSON.parse(exported.content) as Record<string, unknown>;
    malicious.profileFiles = { '../evil.yaml': 'bad' };
    expect(() => backup.importLocal(JSON.stringify(malicious))).toThrow(/Unsafe profile filename/);

    // Mock WebDAV server
    const davFiles = new Map<string, { body: string; modified: string }>();
    let dirCreated = false;
    const server: HttpServer = createHttpServer((req, res) => {
      if (req.headers.authorization !== `Basic ${Buffer.from('alice:secret').toString('base64')}`) {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }
      const reqPath = req.url ?? '/';
      if (req.method === 'PROPFIND') {
        if (!dirCreated) {
          res.writeHead(404);
          res.end();
          return;
        }
        const itemsXml = [...davFiles.entries()].map(([name, info]) => `
          <d:response>
            <d:href>/dav/backups/${encodeURIComponent(name)}</d:href>
            <d:propstat><d:prop>
              <d:getcontentlength>${Buffer.byteLength(info.body)}</d:getcontentlength>
              <d:getlastmodified>${info.modified}</d:getlastmodified>
            </d:prop></d:propstat>
          </d:response>
        `).join('');
        res.writeHead(207, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/backups/</d:href></d:response>${itemsXml}</d:multistatus>`);
        return;
      }
      if (req.method === 'MKCOL') {
        dirCreated = true;
        res.writeHead(201);
        res.end();
        return;
      }
      const fileName = decodeURIComponent(reqPath.split('/').pop() ?? '');
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          davFiles.set(fileName, { body: Buffer.concat(chunks).toString('utf8'), modified: new Date().toUTCString() });
          res.writeHead(201);
          res.end();
        });
        return;
      }
      if (req.method === 'GET') {
        const entry = davFiles.get(fileName);
        if (!entry) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(entry.body);
        return;
      }
      if (req.method === 'DELETE') {
        davFiles.delete(fileName);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');

    const davConfig = {
      url: `http://127.0.0.1:${addr.port}/dav`,
      username: 'alice',
      password: 'secret',
      directory: '/backups'
    };

    expect(await backup.testWebDav(davConfig)).toEqual({ ok: true });
    const uploaded = await backup.uploadWebDav(davConfig);
    expect(uploaded.sizeBytes).toBeGreaterThan(0);

    const listed = await backup.listWebDav(davConfig);
    expect(listed.entries.map((e) => e.name)).toContain(uploaded.name);

    // Mutate local state, then restore from WebDAV and confirm recovery
    store.updateSettings({ mixedPort: 19999 });
    store.saveProfiles({ activeProfileId: null, items: [] });

    const restored = await backup.restoreWebDav(davConfig, uploaded.name);
    expect(restored.profileCount).toBe(1);
    expect(store.loadSettings().mixedPort).toBe(18888);
    expect(store.loadProfiles().activeProfileId).toBe('p1');

    // Delete snapshot
    await backup.deleteWebDav(davConfig, uploaded.name);
    const afterDelete = await backup.listWebDav(davConfig);
    expect(afterDelete.entries).toHaveLength(0);
  });
});

describe('M3 TUN toggle under running LaunchDaemon', () => {
  it('stays in launch_daemon mode when disabling TUN so macOS never hits root->user TIME_WAIT EADDRINUSE', async () => {
    const root = makeTempDir('cv-m3-tun-toggle-');
    const paths = resolveAppPaths({ pluginRoot: process.cwd(), dataDir: join(root, 'data'), homeDir: root });
    ensureAppDirs(paths);

    let reloadedPaths: string[] = [];
    const controllerServer: HttpServer = createHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: 'v1.19.34' }));
        return;
      }
      if (req.method === 'PUT' && req.url?.startsWith('/configs')) {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          reloadedPaths.push(JSON.parse(Buffer.concat(chunks).toString('utf8')).path as string);
          res.writeHead(204);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => controllerServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => controllerServer.close(() => resolve())));
    const addr = controllerServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');

    const startMock = vi.fn().mockResolvedValue(42424);
    const stopMock = vi.fn().mockResolvedValue(undefined);
    const launchctlMock = vi.fn().mockRejectedValue(new Error('should not invoke launchctl for launch_agent'));

    const core = new CoreManager(paths, {
      launchctl: launchctlMock,
      daemonDelegate: {
        isRunning: async () => true,
        getPid: async () => 42424,
        start: startMock,
        stop: stopMock
      }
    });

    const settings = {
      ...createDefaultSettings('tun-secret'),
      controllerPort: addr.port,
      silentDaemon: true,
      tun: { ...createDefaultSettings('tun-secret').tun, enable: false }
    };

    const status = await core.reloadOrRestart(settings, false);
    expect(status.running).toBe(true);
    expect(status.hostingMode).toBe('launch_daemon');
    expect(reloadedPaths).toEqual([paths.runtimeConfigFile]);
    expect(stopMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();

    const runner = generateLaunchAgentRunner('/bin/mihomo', paths.mihomoWorkDir, paths.runtimeConfigFile, settings);
    expect(runner).toContain('http://localhost/status');
    expect(runner).toContain('http://localhost/start');
    expect(runner).toContain('exit 0');
  });
});
