import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, TOOL_NAMES, UI_RESOURCE_MIME, UI_RESOURCE_URI } from '../packages/shared/src/index.js';
import { applyRuntimeConfig, buildRuntimeConfigObject } from '../packages/server/src/config-builder.js';
import { CoreManager } from '../packages/server/src/core-manager.js';
import { resolveAppPaths } from '../packages/server/src/paths.js';
import { parseSubscriptionUserInfo, ProfileManager } from '../packages/server/src/profile-manager.js';
import { PluginStore, writeFileAtomic } from '../packages/server/src/store.js';

const requireServer = createRequire(new URL('../packages/server/package.json', import.meta.url));
const { Client } = requireServer('@modelcontextprotocol/sdk/client/index.js') as
  typeof import('../packages/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js');
const { StdioClientTransport } = requireServer('@modelcontextprotocol/sdk/client/stdio.js') as
  typeof import('../packages/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js');
const exec = promisify(execFile);
const root = process.cwd();
const directories: string[] = [];
const clients: InstanceType<typeof Client>[] = [];
const direct = 'proxies: []\nproxy-groups: []\nrules: ["MATCH,DIRECT"]\n';
const reject = direct.replace('MATCH,DIRECT', 'MATCH,REJECT');

function fixtures() {
  const homeDir = mkdtempSync(join(tmpdir(), 'clash-mcp-'));
  directories.push(homeDir);
  return resolveAppPaths({ pluginRoot: root, dataDir: join(homeDir, 'data'), homeDir });
}

afterEach(async () => {
  try {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  } finally {
    for (const directory of directories.splice(0)) rmSync(directory, { force: true, recursive: true });
    vi.restoreAllMocks();
  }
});

describe('profiles and runtime config', () => {
  it('parses case-insensitive counters and ignores malformed values', () => {
    expect(parseSubscriptionUserInfo('Upload=123; DOWNLOAD=456; total=789; ExPiRe=1700000000')).toEqual({
      upload: 123, download: 456, total: 789, expire: 1700000000
    });
    expect(parseSubscriptionUserInfo('unknown=999; total=-3; expire=broken')).toBeUndefined();
    expect(parseSubscriptionUserInfo(null)).toBeUndefined();
    expect(parseSubscriptionUserInfo('total=123; download=0')).toEqual({ upload: 0, download: 0, total: 123 });
  });

  it('forces settings after overrides and emits DNS and TUN mappings', async () => {
    const settings = createDefaultSettings('test');
    settings.controllerHost = '::1';
    settings.httpPort = 18880;
    settings.socksPort = 18881;
    settings.dns.override = true;
    const result = await buildRuntimeConfigObject(direct, settings, null, async (config, context) => ({
      config: { ...config, 'mixed-port': 1111, mode: 'global', marker: context.profile ?? 'fallback' },
      consoleLogs: ['override applied']
    }));
    expect(result.config).toMatchObject({
      'mixed-port': settings.mixedPort, port: 18880, 'socks-port': 18881,
      'external-controller': '[::1]:19097', mode: 'rule', secret: 'test', marker: 'fallback',
      dns: { 'enhanced-mode': 'fake-ip', 'fallback-filter': { geoip: true, 'geoip-code': 'CN' } },
      tun: { enable: false, 'auto-route': true, 'dns-hijack': ['any:53'] }
    });
    expect(result.consoleLogs).toEqual(['override applied']);
    settings.dns.rawYaml = 'enable: false';
    expect((await buildRuntimeConfigObject(null, settings, null)).config.dns).toEqual({ enable: false });
    await expect(buildRuntimeConfigObject('- invalid', settings, null)).rejects.toThrow('YAML mapping');
  });

  it('imports, selects, updates, edits and deletes profiles with subscription metadata', async () => {
    const paths = fixtures();
    const store = new PluginStore(paths);
    const core = new CoreManager(paths);
    vi.spyOn(core, 'validateConfig').mockResolvedValue({ ok: true, output: 'valid' });
    const reload = vi.spyOn(core, 'reloadOrRestart').mockResolvedValue({
      running: true, hostingMode: 'embedded', version: 'test', controllerUrl: 'http://127.0.0.1:9097',
      mixedPort: 7897, launchAgentInstalled: false, launchAgentLoaded: false, geoReady: true
    });
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(direct, { headers: {
        'content-disposition': "attachment; filename*=UTF-8''Office%20Proxy.yaml",
        'subscription-userinfo': 'upload=123; download=456; total=789; expire=1700000000',
        'profile-web-page-url': 'https://example.test/account'
      } }))
      .mockResolvedValueOnce(new Response('<!doctype html><html>Error</html>'))
      .mockResolvedValueOnce(new Response(reject, { headers: { 'subscription-userinfo': 'total=500' } }))
      .mockResolvedValueOnce(new Response('', { status: 503 }));
    const manager = new ProfileManager(paths, store, core, { fetchFn });
    const remote = await manager.importUrl({ url: 'https://example.test/sub' });
    expect(remote).toMatchObject({
      name: 'Office Proxy.yaml', type: 'remote', homeUrl: 'https://example.test/account',
      userInfo: { upload: 123, download: 456, total: 789, expire: 1700000000 }
    });
    expect(fetchFn.mock.calls[0]).toEqual(['https://example.test/sub', {
      headers: { 'User-Agent': 'clash-verge/v2' }, signal: expect.any(AbortSignal)
    }]);
    expect(manager.list().activeProfileId).toBe(remote.id);
    expect(manager.readFile(remote.id)).toBe(direct);
    await expect(manager.importUrl({ url: 'https://example.test/bad' })).rejects.toThrow('returned HTML');
    const local = await manager.importLocal({ name: 'Local', content: reject });
    expect(manager.list().activeProfileId).toBe(remote.id);
    expect((await manager.select(local.id)).activeProfileId).toBe(local.id);
    expect(await manager.getRuntimePreview()).toContain('MATCH,REJECT');
    await manager.saveFile(local.id, direct);
    expect(await manager.getRuntimePreview(local.id)).toContain('MATCH,DIRECT');
    expect(manager.editMeta(remote.id, { userAgent: 'custom agent' }).userAgent).toBe('custom agent');
    await manager.select(remote.id);
    expect((await manager.update(remote.id)).userInfo?.total).toBe(500);
    expect(fetchFn.mock.calls[2]?.[1]?.headers).toEqual({ 'User-Agent': 'custom agent' });
    expect(await manager.getRuntimePreview()).toContain('MATCH,REJECT');
    expect(await manager.updateAll()).toEqual({ updated: [], failed: [{ id: remote.id, error: 'Subscription request failed with HTTP 503' }] });
    await manager.remove(remote.id);
    expect(manager.list()).toEqual({ activeProfileId: local.id, items: [local] });
    expect(existsSync(join(paths.profilesDir, remote.file))).toBe(false);
    await manager.remove(local.id);
    expect(manager.list()).toEqual({ activeProfileId: null, items: [] });
    expect(reload).toHaveBeenCalledTimes(7);
  });

  it('keeps the current runtime when candidate YAML fails parsing or validation', async () => {
    const paths = fixtures();
    const core = new CoreManager(paths);
    const validate = vi.spyOn(core, 'validateConfig').mockResolvedValue({ ok: false, output: 'invalid rule' });
    const settings = createDefaultSettings('secret');
    writeFileAtomic(paths.runtimeConfigFile, direct);
    expect(await applyRuntimeConfig(paths, core, settings, 'proxies: [', null)).toMatchObject({ ok: false, yamlText: '' });
    expect(validate).not.toHaveBeenCalled();
    const invalidRule = 'rules: [invalid]';
    expect(await applyRuntimeConfig(paths, core, settings, invalidRule, null)).toMatchObject({
      ok: false, validationOutput: 'invalid rule', error: 'Mihomo rejected the runtime config'
    });
    expect(validate).toHaveBeenCalledWith(paths.runtimeCandidateFile);
    expect(existsSync(paths.runtimeCandidateFile)).toBe(false);
    expect(readFileSync(paths.runtimeConfigFile, 'utf8')).toBe(direct);
  });
});

it('exposes the M1 tools, UI resource and typed responses over real stdio', async () => {
  const paths = fixtures();
  const store = new PluginStore(paths);
  store.saveSettings({
    ...createDefaultSettings('stdio-test-secret'), silentDaemon: false, stopCoreOnExit: true,
    mixedPort: 17898, controllerPort: 19098
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'packages/server/dist/server.mjs'), `--plugin-root=${root}`, `--data-dir=${paths.dataDir}`, '--no-autostart'],
    env: { CLASH_VERGE_UI_HTML: '' },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'clash-test', version: '1.0.0' });
  clients.push(client);
  await client.connect(transport, { timeout: 10000 });
  const { tools } = await client.listTools();
  const visibility = (tool: typeof tools[number]) => (tool._meta?.ui as { visibility?: string[] })?.visibility;
  expect(tools.filter((tool) => visibility(tool)?.includes('model')).map((tool) => tool.name).sort())
    .toEqual(['clash_get_status', 'open_clash_verge']);
  const appTools = tools.filter((tool) => tool.name.startsWith('app_'));
  const expectedAppTools = Object.values(TOOL_NAMES).filter((name) => name.startsWith('app_'));
  expect(appTools.map(({ name }) => name).sort()).toEqual(expectedAppTools.sort());
  for (const tool of appTools) expect(visibility(tool)).toEqual(['app']);
  expect(tools.find((tool) => tool.name === TOOL_NAMES.OPEN_UI)?._meta).toMatchObject({
    ui: { resourceUri: UI_RESOURCE_URI, visibility: ['model', 'app'] },
    'com.google.antigravity/ui': { entrypoints: [
      { type: 'global', title: 'Clash Verge' }, { type: 'aux_pane', title: 'Clash Verge' }
    ] }
  });
  expect((await client.listResources()).resources).toEqual([{
    uri: UI_RESOURCE_URI, name: 'Clash Verge UI', mimeType: UI_RESOURCE_MIME, _meta: { ui: { prefersBorder: false } }
  }]);
  const [resource] = (await client.readResource({ uri: UI_RESOURCE_URI })).contents;
  expect(resource).toMatchObject({ uri: UI_RESOURCE_URI, mimeType: 'text/html;profile=mcp-app', _meta: { ui: { prefersBorder: false } } });
  const html = String(resource?.text);
  expect(html).toContain('<!doctype html>');
  expect(Buffer.byteLength(html)).toBeLessThan(10 * 1024 * 1024);
  const status = await client.callTool({ name: TOOL_NAMES.GET_STATUS });
  expect(status.structuredContent).toMatchObject({ running: false, mode: 'rule', activeProfileName: null, mixedPort: 17898 });
  expect(status.structuredContent).not.toHaveProperty('settings');
  expect((await client.callTool({ name: TOOL_NAMES.OPEN_UI })).structuredContent).toMatchObject({ running: false });
  expect((await client.callTool({ name: TOOL_NAMES.APP_BOOTSTRAP })).structuredContent).toMatchObject({
    settings: { mode: 'rule' }, core: { running: false }, sysProxy: { enabled: expect.any(Boolean) },
    daemon: { installed: expect.any(Boolean), running: expect.any(Boolean) }, profiles: [], activeProfileId: null, overrides: [], proxies: null,
    dataDir: paths.dataDir, pluginRoot: root, terminalProxyCommand: expect.stringContaining('17898')
  });
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }, undefined, { timeout: 12000 });
  const first = await call(TOOL_NAMES.APP_PROFILES_IMPORT_LOCAL, { name: 'First', content: direct });
  expect(first.structuredContent).toMatchObject({ id: expect.any(String), name: 'First' });
  const second = await call(TOOL_NAMES.APP_PROFILES_IMPORT_LOCAL, { name: 'Second', content: reject });
  const secondId = second.structuredContent?.id;
  expect(typeof secondId).toBe('string');
  expect((await call(TOOL_NAMES.APP_PROFILES_SELECT, { id: secondId })).structuredContent)
    .toMatchObject({ activeProfileId: secondId, core: { running: true, hostingMode: 'embedded' } });
  expect((await call(TOOL_NAMES.APP_PROFILES_RUNTIME_PREVIEW, {})).structuredContent)
    .toMatchObject({ yamlText: expect.stringContaining('MATCH,REJECT') });
  const firstPid = store.readLock()?.pid;
  expect(firstPid).toBeTypeOf('number');
  expect((await call(TOOL_NAMES.APP_SETTINGS_UPDATE, { patch: { logLevel: 'warning' } })).structuredContent)
    .toMatchObject({ logLevel: 'warning' });
  expect(store.readLock()?.pid).toBe(firstPid);
  expect((await call(TOOL_NAMES.APP_SETTINGS_UPDATE, { controllerPort: 19099 })).structuredContent)
    .toMatchObject({ controllerPort: 19099 });
  expect(() => process.kill(firstPid!, 0)).toThrow(/ESRCH/);
  expect((await call(TOOL_NAMES.APP_PROXIES_SET_MODE, { mode: 'global' })).structuredContent)
    .toEqual({ mode: 'global' });
  expect(store.loadSettings().mode).toBe('global');
  const savedOverride = await call(TOOL_NAMES.APP_OVERRIDES_SAVE, {
    name: 'Global Merge', kind: 'merge', scope: 'global', enabled: true,
    content: 'prepend-rules:\n  - DOMAIN,override.test,DIRECT\n'
  });
  const overrideId = savedOverride.structuredContent?.id as string;
  expect(typeof overrideId).toBe('string');
  expect((await call(TOOL_NAMES.APP_PROFILES_RUNTIME_PREVIEW, {})).structuredContent)
    .toMatchObject({ yamlText: expect.stringContaining('DOMAIN,override.test,DIRECT') });
  expect((await call(TOOL_NAMES.APP_OVERRIDES_DRY_RUN, {
    draft: { kind: 'script', scope: 'global', content: 'function main(cfg, name) { console.log(name); return cfg; }' }
  })).structuredContent).toMatchObject({ valid: true, consoleLogs: [expect.stringContaining('Second')] });
  expect((await call(TOOL_NAMES.APP_RULES_GET, {})).structuredContent)
    .toMatchObject({ rules: expect.any(Array), providers: expect.any(Object) });
  expect((await call(TOOL_NAMES.APP_TELEMETRY_POLL, {})).structuredContent)
    .toMatchObject({ activeConnections: expect.any(Array), closedConnections: expect.any(Array), logs: expect.any(Array) });
  expect((await call(TOOL_NAMES.APP_OVERRIDES_DELETE, { id: overrideId })).structuredContent).toEqual({ ok: true });
  expect(await call(TOOL_NAMES.APP_PROFILES_IMPORT_LOCAL, { name: 'Broken', content: '- invalid' })).toMatchObject({
    isError: true, structuredContent: { error: 'Clash profile must be a YAML mapping' }
  });
  const pid = store.readLock()?.pid;
  expect(pid).toBeTypeOf('number');
  await client.close();
  expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/);
});

it('installs the bundle, UI, manifest and logo without vendor assets when requested', async () => {
  const { dataDir: target } = fixtures();
  const { stdout } = await exec(process.execPath, ['scripts/install-plugin.mjs', `--target=${target}`, '--skip-vendor'], {
    cwd: root, timeout: 10000
  });
  expect(stdout).toContain(`Installed Clash Verge to ${target}`);
  for (const [source, destination] of [
    ['packages/server/dist/server.mjs', 'dist/server.mjs'],
    ['packages/ui/dist/index.html', 'dist/ui/index.html'],
    ['plugin-manifest/plugin.json', 'plugin.json'],
    ['plugin-manifest/mcp_config.json', 'mcp_config.json'],
    ['plugin-manifest/assets/logo.svg', 'assets/logo.svg']
  ] as const) {
    expect(readFileSync(join(target, destination))).toEqual(readFileSync(join(root, source)));
    expect(stdout).toContain(`${destination} (${statSync(join(target, destination)).size} bytes)`);
  }
  expect(existsSync(join(target, 'vendor'))).toBe(false);
});
