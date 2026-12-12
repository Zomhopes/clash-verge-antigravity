import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../packages/shared/src/index.js';
import { PrivilegedDaemon, validateStartRequest, validateSysProxyRequest } from '../packages/daemon/src/index.js';
import { generateInstallScript, generateUninstallScript, installPrivilegedDaemon } from '../packages/daemon/src/installer.js';
import { BackupManager } from '../packages/server/src/backup.js';
import { CoreManager, generateLaunchAgentRunner } from '../packages/server/src/core-manager.js';
import { DaemonClient } from '../packages/server/src/daemon-client.js';
import { MihomoApiClient } from '../packages/server/src/mihomo-api.js';
import { ensureAppDirs, ensureGeoAssets, resolveAppPaths } from '../packages/server/src/paths.js';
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
  it('rejects option-like service names even when present in the service list', () => {
    const request = { enable: true, host: '127.0.0.1', port: 17897, bypass: [], service: 'Wi-Fi' };
    const services = ['Wi-Fi', '-option'];
    expect(() => validateSysProxyRequest({ ...request, service: '-option' }, services)).toThrow(/service/);
    expect(() => validateSysProxyRequest({ ...request, previousService: '-option' }, services)).toThrow(/service/);
  });

  it('rejects invalid binary fields and non-directory daemon work paths', () => {
    const dir = makeTempDir('ct-validate-');
    const file = join(dir, 'config.yaml');
    writeFileSync(file, 'proxies: []', { mode: 0o600 });
    const config = { version: '1', allowedBinaries: [process.execPath], allowedWorkDir: dir, requireRootBinaryOwner: false };
    expect(() => validateStartRequest({ workDir: dir, configPath: file, binaryPath: false }, config)).toThrow(/binary path/i);
    expect(() => validateStartRequest({ workDir: file, configPath: file }, config)).toThrow(/directory/);
  });

  it('refuses late proxy changes when shutdown starts during network service detection', async () => {
    const root = makeTempDir('ct-closing-');
    const socketPath = join(root, 'daemon.sock');
    const tokenPath = join(root, 'token');
    writeFileSync(tokenPath, 'test');
    const detecting = Promise.withResolvers<void>();
    const services = Promise.withResolvers<{ stdout: string }>();
    const runNetworksetup = vi.fn(async (args: string[]) => {
      if (args[0] !== '-listallnetworkservices') return { stdout: '' };
      detecting.resolve();
      return services.promise;
    });
    const daemon = new PrivilegedDaemon({
      socketPath, tokenPath, supportDir: root, runNetworksetup,
      config: { version: '1', allowedBinaries: [], allowedWorkDir: root }
    });
    await daemon.listen();
    const request = unixRequest(socketPath, 'POST', '/sysproxy', 'test', {
      enable: true, service: 'Wi-Fi', host: '127.0.0.1', port: 17897, bypass: []
    });
    await detecting.promise;
    const closing = daemon.close();
    services.resolve({ stdout: 'Wi-Fi' });
    const [response] = await Promise.all([request, closing]);
    expect(response.status).toBe(503);
    expect(runNetworksetup).toHaveBeenCalledOnce();
    expect(existsSync(socketPath)).toBe(false);
  });

  it('rejects interrupted and malformed daemon responses without leaving requests pending', async () => {
    const root = makeTempDir('ct-wire-');
    const paths = resolveAppPaths({ pluginRoot: root, dataDir: root, homeDir: root });
    const socketPath = join(root, 'd.sock');
    writeFileSync(join(root, 'token'), 'test');
    let broken = false;
    const server = createHttpServer((_req, res) => {
      if (!broken) return res.end('invalid');
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('{');
      setImmediate(() => res.destroy());
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const client = new DaemonClient(paths, { socketPath, supportDir: root });
    await expect(client.getStatus()).resolves.toMatchObject({ running: false, error: expect.any(String) });
    broken = true;
    await expect(client.getStatus()).resolves.toMatchObject({ running: false, error: expect.any(String) });
  }, 3000);

  it('keeps daemon credentials out of curl arguments in the LaunchAgent runner', () => {
    const settings = createDefaultSettings('test');
    settings.sysProxy.enable = true;
    const runner = generateLaunchAgentRunner('/bin/mihomo', '/work', '/work/config.yaml', settings);
    const calls = runner.split('\n').filter(line => line.includes('/usr/bin/curl'));
    expect(calls).toHaveLength(3);
    for (const line of calls) {
      expect(line).toContain('| /usr/bin/curl -q');
      expect(line.split('/usr/bin/curl')[1]).not.toContain('$TOKEN');
      expect(line).toContain('-H @-');
    }
  });

  it('enforces token auth, binary whitelist, path traversal protection, and passwordless sysproxy', async () => {
    const root = makeTempDir('ct-m3-daemon-');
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
    const privateDir = join(supportDir, 'mihomo-data');
    expect(readFileSync(join(privateDir, 'runtime.yaml'), 'utf8')).toBe('mixed-port: 27897\n');
    expect(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }))
      .toContain(`-d ${privateDir} -f ${privateDir}/runtime.yaml`);
    await client.stop();
    expect(await client.getPid()).toBeUndefined();
  });

  it('runs real Mihomo in private storage, reloads via payload and leaves the user cache untouched', async () => {
    const root = makeTempDir('ct-private-');
    const paths = resolveAppPaths({ pluginRoot: process.cwd(), dataDir: join(root, 'data'), homeDir: root });
    ensureAppDirs(paths);
    expect(ensureGeoAssets(paths).ready).toBe(true);
    const supportDir = join(root, 'service');
    const socketPath = join(root, 'private.sock');
    const tokenPath = join(root, 'token');
    const token = 'test-token-for-private-mihomo';
    writeFileSync(tokenPath, token);
    const probe = createHttpServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const config = `external-controller: 127.0.0.1:${port}\nsecret: test-key\nmode: rule\nrules: ["MATCH,DIRECT"]\n`;
    writeFileSync(paths.runtimeConfigFile, config);
    const cache = join(paths.mihomoWorkDir, 'cache.db');
    writeFileSync(cache, 'user-owned');
    const daemon = new PrivilegedDaemon({
      supportDir, tokenPath, socketPath,
      config: {
        version: '1', allowedBinaries: [paths.vendorMihomo], allowedWorkDir: paths.mihomoWorkDir,
        requireRootBinaryOwner: false
      }
    });
    await daemon.listen();
    cleanups.push(() => daemon.close());
    const start = () => unixRequest(socketPath, 'POST', '/start', token, {
      workDir: paths.mihomoWorkDir, configPath: paths.runtimeConfigFile
    });
    const privateDir = join(supportDir, 'mihomo-data');
    mkdirSync(supportDir);
    symlinkSync(paths.mihomoWorkDir, privateDir);
    expect((await start()).json.error).toMatch(/Unsafe private/);
    rmSync(privateDir);
    expect((await start()).status).toBe(200);
    expect(statSync(privateDir).mode & 0o777).toBe(0o700);
    const api = new MihomoApiClient(() => ({ host: '127.0.0.1', port, secret: 'test-key' }));
    await vi.waitFor(async () => expect((await api.getConfigs()).mode).toBe('rule'), { timeout: 3000 });
    await api.reloadConfig({ payload: config.replace('mode: rule', 'mode: direct') });
    expect((await api.getConfigs()).mode).toBe('direct');
    expect((await unixRequest(socketPath, 'POST', '/stop', token)).status).toBe(200);
    expect(readFileSync(cache, 'utf8')).toBe('user-owned');
  });

  it('rejects an unverified runtime before asking for administrator authorization', async () => {
    const dir = makeTempDir('ct-runtime-');
    const file = join(dir, 'unverified');
    writeFileSync(file, 'corrupt');
    const authorize = vi.fn();
    await expect(installPrivilegedDaemon({
      daemonScriptSource: file, mihomoBinarySource: file, nodeArchive: file, allowedWorkDir: dir
    }, authorize)).rejects.toThrow(/Invalid SHA256/);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('generates secure LaunchDaemon install and uninstall scripts with ad-hoc codesign', () => {
    const dir = makeTempDir('ct-installer-');
    writeFileSync(join(dir, 'daemon.mjs'), 'daemon');
    writeFileSync(join(dir, 'mihomo'), 'binary');
    const { script, plistContent } = generateInstallScript({
      daemonScriptSource: join(dir, 'daemon.mjs'),
      mihomoBinarySource: join(dir, 'mihomo'),
      allowedWorkDir: '/Users/alice/.gemini/antigravity/plugin_data/clashtool/mihomo',
      nodeArchive: '/opt/plugin/vendor/daemon-node.tar.gz',
      ownerUid: 501,
      ownerGid: 20
    });
    expect(plistContent).toContain('/Library/Application Support/clashtool-agy/node</string>');
    expect(plistContent).not.toContain(process.execPath);
    expect(script).toContain('/usr/bin/shasum -a 256');
    expect(script).toContain('/usr/sbin/chown root:wheel "$TMP_NODE"');
    expect(script.indexOf('/usr/bin/shasum')).toBeLessThan(script.indexOf('/bin/launchctl bootout'));
    execFileSync('/bin/sh', ['-n'], { input: script });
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
    const root = makeTempDir('ct-m3-updater-');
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
    let missingDigest = true;
    const makeRelease = (): GitHubRelease => ({
      tag_name: 'v1.19.99',
      assets: [
        {
          name: assetName,
          browser_download_url: `https://example.test/${assetName}`,
          digest: missingDigest ? undefined : `sha256:${badDigestMode ? '0'.repeat(64) : validSha}`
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

    const verifyBinary = vi.fn(async () => {});
    const updater = new AssetUpdater(paths, fakeCore, {
      transport: {
        async fetchBuffer(url) {
          if (url.includes('mihomo/releases')) return Buffer.from(JSON.stringify(makeRelease()));
          if (url.includes('meta-rules-dat')) return Buffer.from(JSON.stringify(geoRelease));
          if (url.endsWith(assetName)) return newArchive;
          return Buffer.from(`GEO-DATA-${url}`);
        }
      },
      verifyBinary
    });

    const settings = createDefaultSettings('secret');
    const check = await updater.checkUpdates(settings);
    expect(check.mihomo.currentVersion).toBe('v1.19.0');
    expect(check.mihomo.latestVersion).toBe('v1.19.99');
    expect(check.mihomo.hasUpdate).toBe(true);

    await expect(updater.applyUpdate('mihomo', settings)).rejects.toThrow(/Missing SHA256/);
    expect(verifyBinary).not.toHaveBeenCalled();
    expect(restartMock).not.toHaveBeenCalled();
    missingDigest = false;
    // SHA256 mismatch aborts cleanly without altering previous binary
    await expect(updater.applyUpdate('mihomo', settings)).rejects.toThrow(/SHA256 mismatch/);
    expect(readFileSync(activeBin, 'utf8')).toBe('PREVIOUS-GOOD-BINARY');

    // Valid SHA256 but failed restart triggers automatic rollback to PREVIOUS-GOOD-BINARY
    badDigestMode = false;
    verifyBinary.mockRejectedValueOnce(new Error('invalid binary'));
    await expect(updater.applyUpdate('mihomo', settings)).rejects.toThrow(/invalid binary/);
    expect(restartMock).not.toHaveBeenCalled();
    await expect(updater.applyUpdate('mihomo', settings)).rejects.toThrow(/rolled back/);
    expect(readFileSync(activeBin, 'utf8')).toBe('PREVIOUS-GOOD-BINARY');
    expect(JSON.parse(readFileSync(join(paths.dataDir, 'bin', 'mihomo-version.json'), 'utf8')).version).toBe('v1.19.0');
    expect(restartMock).toHaveBeenCalledTimes(2);

    vi.mocked(fakeCore.reloadOrRestart).mockRejectedValueOnce(new Error('reload failed'));
    await expect(updater.applyUpdate('geo', settings)).rejects.toThrow(/reload failed/);
    for (const file of ['country.mmdb', 'geoip.dat', 'geosite.dat', 'geo-versions.json']) {
      expect(existsSync(join(paths.mihomoWorkDir, file))).toBe(false);
    }

    // Geo update succeeds and writes geo-versions.json
    const geoRes = await updater.applyUpdate('geo', settings);
    expect(geoRes.geoTag).toBe('20261209');
    vi.mocked(fakeCore.getStatus).mockResolvedValue({ running: true, hostingMode: 'launch_daemon' } as Awaited<ReturnType<CoreManager['getStatus']>>);
    restartMock.mockClear().mockRejectedValueOnce(new Error('daemon restart failed')).mockResolvedValue({ running: true });
    await expect(updater.applyUpdate('geo', settings)).rejects.toThrow(/daemon restart failed/);
    expect(restartMock).toHaveBeenCalledTimes(2);
    expect(existsSync(join(paths.mihomoWorkDir, 'country.mmdb'))).toBe(true);
    expect(existsSync(join(paths.mihomoWorkDir, 'geo-versions.json'))).toBe(true);
  });
});

describe('M3 BackupManager local and WebDAV backup/restore', () => {
  it('rejects unindexed and inherited files and undoes partial writes during import', () => {
    const root = makeTempDir('ct-rollback-');
    const paths = resolveAppPaths({ pluginRoot: root, dataDir: root, homeDir: root });
    const store = new PluginStore(paths);
    const backup = new BackupManager(paths, store);
    const { bundle } = backup.exportLocal();
    const item = {
      id: 'p', type: 'local' as const, file: 'p.yaml', name: 'p', updatedAt: 0,
      userAgent: '', updateIntervalHours: 0, allowInsecure: false, useProxyForUpdate: false
    };
    bundle.profilesState.items = [{ ...item, file: 'constructor' }];
    expect(() => backup.importLocal(JSON.stringify(bundle))).toThrow(/missing profile file/);
    bundle.profilesState.items = [item];
    bundle.profileFiles = { 'p.yaml': 'new', 'extra.yaml': 'ignored' };
    expect(() => backup.importLocal(JSON.stringify(bundle))).toThrow(/unreferenced/i);
    bundle.profileFiles = { 'p.yaml': 'new' };
    bundle.overrideFiles = { 'o.js': 'new' };
    bundle.overrides = [{ id: 'o', file: 'o.js', enabled: false, kind: 'script', scope: 'global', name: 'o', updatedAt: 1 }];
    writeFileSync(join(paths.profilesDir, item.file), 'old');
    vi.spyOn(store, 'saveOverrides').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => backup.importLocal(JSON.stringify(bundle))).toThrow('disk full');
    expect(readFileSync(join(paths.profilesDir, item.file), 'utf8')).toBe('old');
    expect(existsSync(join(paths.overridesDir, 'o.js'))).toBe(false);
    expect(store.loadProfiles().items).toEqual([]);
  });

  it('refuses to forward a WebDAV backup body through an HTTP redirect', async () => {
    const root = makeTempDir('ct-put-');
    const paths = resolveAppPaths({ pluginRoot: root, dataDir: root, homeDir: root });
    const backup = new BackupManager(paths, new PluginStore(paths));
    let forwarded = false;
    const server = createHttpServer((req, res) => {
      if (req.method === 'PROPFIND') res.writeHead(207);
      else if (req.url === '/other') forwarded = true;
      else res.writeHead(307, { Location: '/other' });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    await expect(backup.uploadWebDav({ url: `http://127.0.0.1:${port}`, username: '', password: '', directory: '/' }, 'backup-test-secret'))
      .rejects.toThrow();
    expect(forwarded).toBe(false);
  });

  it('exports/imports local bundles safely and completes full WebDAV PROPFIND/MKCOL/PUT/GET/DELETE cycle', async () => {
    const root = makeTempDir('ct-m3-backup-');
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
    expect(exported.filename).toMatch(/^clashtool-backup-.*\.json$/);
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
    await expect(backup.testWebDav({ ...davConfig, url: 'http://example.test' })).rejects.toThrow(/requires HTTPS/);
    store.updateSettings({ webdav: { password: 'stored-webdav-credential' } });
    const key = 'independent backup key';
    await expect(backup.uploadWebDav(davConfig, '')).rejects.toThrow(/passphrase/i);
    await expect(backup.uploadWebDav({ ...davConfig, password: key }, key)).rejects.toThrow(/passphrase/i);
    expect(davFiles.size).toBe(0);
    const uploaded = await backup.uploadWebDav(davConfig, key);
    const snapshot = davFiles.get(uploaded.name)!;
    const encrypted = snapshot.body;
    expect(encrypted).not.toContain('TestSub');
    expect(encrypted).not.toContain('stored-webdav-credential');
    expect(encrypted).not.toContain(store.loadSettings().controllerSecret);
    expect(encrypted).not.toContain(key);
    expect(uploaded.sizeBytes).toBeGreaterThan(0);

    const listed = await backup.listWebDav(davConfig);
    expect(listed.entries.map((e) => e.name)).toContain(uploaded.name);

    // Mutate local state, then restore from WebDAV and confirm recovery
    store.updateSettings({ mixedPort: 19999 });
    store.saveProfiles({ activeProfileId: null, items: [] });

    await expect(backup.restoreWebDav(davConfig, uploaded.name, 'wrong passphrase')).rejects.toThrow(/decrypt/i);
    expect(readFileSync(paths.settingsFile, 'utf8')).not.toContain(key);
    const modified = JSON.parse(encrypted);
    modified.tag = Buffer.alloc(16).toString('base64');
    snapshot.body = JSON.stringify(modified);
    await expect(backup.restoreWebDav(davConfig, uploaded.name, key)).rejects.toThrow(/decrypt/i);
    snapshot.body = exported.content;
    await expect(backup.restoreWebDav(davConfig, uploaded.name, key)).rejects.toThrow(/unencrypted/i);
    expect(store.loadSettings().mixedPort).toBe(19999);
    expect(store.loadProfiles().items).toHaveLength(0);
    snapshot.body = encrypted;
    const restored = await backup.restoreWebDav(davConfig, uploaded.name, key);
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
    const root = makeTempDir('ct-m3-tun-toggle-');
    const paths = resolveAppPaths({ pluginRoot: process.cwd(), dataDir: join(root, 'data'), homeDir: root });
    ensureAppDirs(paths);

    const runtime = 'tun: {enable: false}';
    writeFileSync(paths.runtimeConfigFile, runtime);
    const reloaded: unknown[] = [];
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
          reloaded.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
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
    expect(reloaded).toEqual([{ payload: runtime }]);
    expect(stopMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();

    const runner = generateLaunchAgentRunner('/bin/mihomo', paths.mihomoWorkDir, paths.runtimeConfigFile, settings);
    expect(runner).toContain('http://localhost/status');
    expect(runner).toContain('http://localhost/start');
    expect(runner).toContain('exit 0');
  });
});
