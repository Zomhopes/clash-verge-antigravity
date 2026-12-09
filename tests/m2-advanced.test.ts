import { createServer, type Server as HttpServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../packages/shared/src/index.js';
import { applyRuntimeConfig, buildRuntimeConfigObject } from '../packages/server/src/config-builder.js';
import { CoreManager } from '../packages/server/src/core-manager.js';
import {
  executeScriptOverride, mergeYamlConfig, OverrideEngine
} from '../packages/server/src/override-engine.js';
import { ensureAppDirs, resolveAppPaths } from '../packages/server/src/paths.js';
import { ProfileManager } from '../packages/server/src/profile-manager.js';
import { PluginStore, writeFileAtomic } from '../packages/server/src/store.js';
import { TelemetryHub } from '../packages/server/src/telemetry-hub.js';

const root = process.cwd();
const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function createFixture() {
  const homeDir = mkdtempSync(join(tmpdir(), 'clash-m2-'));
  dirs.push(homeDir);
  const paths = resolveAppPaths({ pluginRoot: root, dataDir: join(homeDir, 'data'), homeDir });
  ensureAppDirs(paths);
  const store = new PluginStore(paths);
  const core = new CoreManager(paths);
  return { paths, store, core };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
  vi.restoreAllMocks();
});

describe('M2 OverrideEngine', () => {
  it('merges YAML with prepend-*, append-*, deep objects, and blocks prototype pollution', () => {
    const base = {
      rules: ['DOMAIN,mid.test,DIRECT'],
      dns: { enable: true, nameserver: ['1.1.1.1'] }
    };
    const merged = mergeYamlConfig(base, {
      'prepend-rules': ['DOMAIN,first.test,REJECT'],
      'append-rules': ['MATCH,PROXY'],
      dns: { ipv6: false },
      __proto__: { polluted: true }
    } as Record<string, unknown>);

    expect(merged.rules).toEqual(['DOMAIN,first.test,REJECT', 'DOMAIN,mid.test,DIRECT', 'MATCH,PROXY']);
    expect(merged.dns).toEqual({ enable: true, nameserver: ['1.1.1.1'], ipv6: false });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(base.rules).toEqual(['DOMAIN,mid.test,DIRECT']);
  });

  it('executes JS main(config, profileName), captures console logs, and terminates infinite loops', () => {
    const executed = executeScriptOverride(
      { rules: ['MATCH,DIRECT'] },
      `
      function main(config, profileName) {
        console.log('profile=' + profileName);
        console.warn('count', config.rules.length);
        config.rules.unshift('DOMAIN,script.test,DIRECT');
        return config;
      }
      `,
      'Work Profile'
    );
    expect(executed.config.rules).toEqual(['DOMAIN,script.test,DIRECT', 'MATCH,DIRECT']);
    expect(executed.consoleLogs).toEqual(['profile=Work Profile', '[warn] count 1']);

    expect(() => executeScriptOverride({}, 'function main() { while (true) {} }', 'Loop', 150))
      .toThrow(/timed out/i);
    expect(() => executeScriptOverride({}, 'const x = 1;', 'MissingMain'))
      .toThrow(/must define a main/i);
  });

  it('applies full 6-step override pipeline in order and keeps runtime.yaml untouched on dryRun', async () => {
    const { paths, store, core } = createFixture();
    vi.spyOn(core, 'validateConfig').mockResolvedValue({ ok: true, output: 'ok' });
    const engine = new OverrideEngine(paths, store, core);
    const settings = createDefaultSettings('m2-secret');

    engine.save({
      name: 'Global Merge', kind: 'merge', scope: 'global', enabled: true,
      content: 'prepend-rules:\n  - DOMAIN,step1.test,DIRECT\n'
    });
    engine.save({
      name: 'Global JS', kind: 'script', scope: 'global', enabled: true,
      content: `function main(cfg, name) { console.log('gjs:' + name); cfg.rules.push('DOMAIN,step2.test,DIRECT'); return cfg; }`
    });
    const pMerge = engine.save({
      name: 'Profile Merge', kind: 'merge', scope: 'profile', enabled: true,
      content: 'append-rules:\n  - DOMAIN,step3.test,DIRECT\n'
    });
    const pScript = engine.save({
      name: 'Profile JS', kind: 'script', scope: 'profile', enabled: true,
      content: `function main(cfg) { cfg.rules.push('DOMAIN,step4.test,DIRECT'); cfg['mixed-port'] = 1234; return cfg; }`
    });

    const profile = {
      id: 'p1', name: 'Office', type: 'local' as const, file: 'p1.yaml',
      updatedAt: Date.now(), updateIntervalHours: 0, useProxyForUpdate: false,
      userAgent: '', allowInsecure: false, mergeOverrideId: pMerge.id, scriptOverrideId: pScript.id
    };
    const baseYaml = 'proxies: []\nproxy-groups: []\nrules:\n  - DOMAIN,base.test,DIRECT\n';
    writeFileAtomic(join(paths.profilesDir, 'p1.yaml'), baseYaml);
    store.saveProfiles({ activeProfileId: 'p1', items: [profile] });
    writeFileAtomic(paths.runtimeConfigFile, 'sentinel: unchanged\n');

    const built = await buildRuntimeConfigObject(baseYaml, settings, profile, engine.createHook());
    expect(built.config.rules).toEqual([
      'DOMAIN,step1.test,DIRECT',
      'DOMAIN,base.test,DIRECT',
      'DOMAIN,step2.test,DIRECT',
      'DOMAIN,step3.test,DIRECT',
      'DOMAIN,step4.test,DIRECT'
    ]);
    expect(built.config['mixed-port']).toBe(settings.mixedPort);
    expect(built.consoleLogs).toEqual(['[Global JS] gjs:Office']);

    const dryOk = await engine.dryRun({
      profileId: 'p1',
      draft: {
        kind: 'script', scope: 'global', name: 'DraftJS',
        content: `function main(cfg) { console.log('dryrun-ok'); return cfg; }`
      }
    }, (p) => readFileSync(join(paths.profilesDir, p.file), 'utf8'));
    expect(dryOk.valid).toBe(true);
    expect(dryOk.consoleLogs).toContain('[DraftJS] dryrun-ok');
    expect(dryOk.mergedYaml).toContain('DOMAIN,step4.test,DIRECT');

    const dryBad = await engine.dryRun({
      profileId: 'p1',
      draft: { kind: 'merge', scope: 'global', content: '- not-a-mapping' }
    }, (p) => readFileSync(join(paths.profilesDir, p.file), 'utf8'));
    expect(dryBad.valid).toBe(false);
    expect(dryBad.error).toContain('YAML mapping');

    expect(readFileSync(paths.runtimeConfigFile, 'utf8')).toBe('sentinel: unchanged\n');
  });
});

describe('M2 Profile auto-update scheduler', () => {
  it('only refreshes due remote profiles with updateIntervalHours > 0', async () => {
    const { paths, store, core } = createFixture();
    vi.spyOn(core, 'validateConfig').mockResolvedValue({ ok: true, output: 'ok' });
    vi.spyOn(core, 'reloadOrRestart').mockResolvedValue({
      running: true, hostingMode: 'embedded', version: 'test', controllerUrl: 'http://127.0.0.1:19097',
      mixedPort: 17897, launchAgentInstalled: false, launchAgentLoaded: false, geoReady: true
    });
    const fetchFn = vi.fn<typeof fetch>()
      .mockImplementation(async () => new Response('proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n'));
    const manager = new ProfileManager(paths, store, core, { fetchFn });

    const due = await manager.importUrl({ url: 'https://example.test/due', updateIntervalHours: 2 });
    const fresh = await manager.importUrl({ url: 'https://example.test/fresh', updateIntervalHours: 12 });
    const manual = await manager.importUrl({ url: 'https://example.test/manual', updateIntervalHours: 0 });
    fetchFn.mockClear();

    const now = Date.now();
    const state = store.loadProfiles();
    store.saveProfiles({
      ...state,
      items: state.items.map((item) => item.id === due.id
        ? { ...item, updatedAt: now - 3 * 3600_000 }
        : item.id === manual.id
          ? { ...item, updatedAt: now - 48 * 3600_000 }
          : { ...item, updatedAt: now - 1000 })
    });

    const result = await manager.checkDueAutoUpdates(now);
    expect(result).toEqual({ updated: [due.id], failed: [] });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[0]).toBe('https://example.test/due');
    expect(fresh.id).not.toBe(due.id);
  });
});

describe('M2 TelemetryHub & proxy probes with real Mihomo', () => {
  it('streams WS traffic/logs, disconnects on idle, and probes sites & exit IP through local proxy', async () => {
    const { paths, store, core } = createFixture();
    const settings = {
      ...createDefaultSettings('m2-live-secret'),
      silentDaemon: false,
      stopCoreOnExit: true,
      mixedPort: 27898,
      controllerPort: 29098,
      logLevel: 'info' as const
    };
    store.saveSettings(settings);

    const applied = await applyRuntimeConfig(
      paths, core, settings, 'proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n', null
    );
    expect(applied.ok).toBe(true);
    const status = await core.ensureRunning(settings);
    expect(status.running).toBe(true);
    cleanups.push(() => core.dispose(true));

    const mockServer: HttpServer = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/ip') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ip: '203.0.113.42',
          country: 'Japan',
          country_code: 'JP',
          region: 'Tokyo',
          city: 'Tokyo',
          connection: { asn: 13335, isp: 'Cloudflare Test' }
        }));
        return;
      }
      res.writeHead(500);
      res.end('fail');
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())));
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Mock server address unavailable');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const hub = new TelemetryHub(
      () => ({ host: settings.controllerHost, port: settings.controllerPort, secret: settings.controllerSecret }),
      { idleDisconnectMs: 1800 }
    );
    cleanups.push(() => hub.dispose());

    hub.poll({ logLevel: 'info' });
    expect(hub.getActiveSocketCount()).toBeGreaterThan(0);

    const [siteResults, ipInfo] = await Promise.all([
      hub.testSites([
        { id: 'ok', name: 'Mock OK', url: `${baseUrl}/ok` },
        { id: 'bad', name: 'Mock 500', url: `${baseUrl}/bad` },
        { id: 'ip-https', name: 'IP HTTPS', url: `https://127.0.0.1:${addr.port}/ok` }
      ], settings, 5000),
      hub.testIp(settings, { providers: [`${baseUrl}/ip`], timeoutMs: 5000 })
    ]);

    expect(siteResults[0]).toMatchObject({ id: 'ok', ok: true, statusCode: 204 });
    expect(siteResults[0]?.delayMs).toBeGreaterThanOrEqual(0);
    expect(siteResults[1]).toMatchObject({ id: 'bad', ok: false, statusCode: 500 });
    expect(siteResults[2]).toMatchObject({ id: 'ip-https', ok: false });
    expect(siteResults[2]?.error ?? '').not.toMatch(/ERR_INVALID_ARG_VALUE|ServerName/i);

    expect(ipInfo).toMatchObject({
      ip: '203.0.113.42',
      country: 'Japan',
      countryCode: 'JP',
      city: 'Tokyo',
      asn: 'AS13335',
      isp: 'Cloudflare Test',
      viaProxy: true
    });

    await new Promise((resolve) => setTimeout(resolve, 1300));
    const snapshot = hub.poll({ logLevel: 'info' });
    expect(snapshot.traffic.ts).toBeGreaterThan(0);
    expect(snapshot.history.length).toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 2100));
    expect(hub.getActiveSocketCount()).toBe(0);
  }, 20000);
});
