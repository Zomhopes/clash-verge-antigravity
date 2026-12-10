import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BackupEntry, OverrideItem, ProfileItem, Settings, WebDavConfig } from '@clash-verge/shared';
import { ensureAppDirs, type AppPaths } from './paths.js';
import { PluginStore, writeFileAtomic } from './store.js';

export interface ClashVergeBackupBundle {
  version: 1;
  exportedAt: number;
  settings: Settings;
  profilesState: {
    activeProfileId: string | null;
    items: ProfileItem[];
  };
  profileFiles: Record<string, string>;
  overrides: OverrideItem[];
  overrideFiles: Record<string, string>;
}

export type FetchLike = typeof fetch;

const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]{1,128}\.json$/;
const SAFE_DATA_FILE_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function assertSafeDataFile(name: string, label: string): string {
  if (!SAFE_DATA_FILE_RE.test(name) || name === '.' || name === '..' || basename(name) !== name) {
    throw new Error(`Unsafe ${label} filename: ${name}`);
  }
  return name;
}

function assertSafeBackupName(name: string): string {
  if (!SAFE_BACKUP_NAME_RE.test(name) || name.includes('..') || basename(name) !== name) {
    throw new Error(`Invalid backup filename: ${name}`);
  }
  return name;
}

function formatBackupFilename(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate())
  ].join('') + '-' + [pad(date.getUTCHours()), pad(date.getUTCMinutes()), pad(date.getUTCSeconds())].join('');
  return `clash-verge-backup-${stamp}.json`;
}

function normalizeWebDavUrl(config: WebDavConfig): { baseUrl: string; dirUrl: string; segments: string[] } {
  const rawUrl = config.url.trim();
  if (!rawUrl) throw new Error('WebDAV URL is required');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid WebDAV URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WebDAV URL must use http or https');
  }
  const baseUrl = rawUrl.replace(/\/+$/, '');
  const rawSegments = (config.directory || '/clash-verge-antigravity')
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => encodeURIComponent(segment));
  const cleanDir = rawSegments.join('/');
  if (cleanDir && baseUrl.endsWith(`/${cleanDir}`)) {
    return { baseUrl: baseUrl.slice(0, -(cleanDir.length + 1)), dirUrl: `${baseUrl}/`, segments: rawSegments };
  }
  const dirUrl = cleanDir ? `${baseUrl}/${cleanDir}/` : `${baseUrl}/`;
  return { baseUrl, dirUrl, segments: rawSegments };
}

function webdavHeaders(config: WebDavConfig, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (config.username || config.password) {
    const encoded = Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

export function parseWebDavPropfind(xml: string): BackupEntry[] {
  const entries: BackupEntry[] = [];
  const responseRe = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  let match: RegExpExecArray | null;
  while ((match = responseRe.exec(xml)) !== null) {
    const block = match[1]!;
    const hrefMatch = /<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?href>/i.exec(block);
    if (!hrefMatch) continue;
    const href = hrefMatch[1]!.trim();
    if (href.endsWith('/')) continue;
    let decodedName: string;
    try {
      decodedName = decodeURIComponent(href.split('/').filter(Boolean).pop() ?? '');
    } catch {
      continue;
    }
    if (!SAFE_BACKUP_NAME_RE.test(decodedName)) continue;
    const lenMatch = /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i.exec(block);
    const modMatch = /<(?:[a-zA-Z0-9_-]+:)?getlastmodified\b[^>]*>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?getlastmodified>/i.exec(block);
    entries.push({
      name: decodedName,
      sizeBytes: lenMatch ? Number(lenMatch[1]) : 0,
      lastModified: modMatch ? modMatch[1]!.trim() : ''
    });
  }
  return entries.sort((a, b) => b.name.localeCompare(a.name));
}

export class BackupManager {
  private readonly fetchFn: FetchLike;

  constructor(
    private readonly paths: AppPaths,
    private readonly store: PluginStore,
    options?: { fetchFn?: FetchLike }
  ) {
    this.fetchFn = options?.fetchFn ?? fetch;
  }

  exportLocal(): { filename: string; content: string; bundle: ClashVergeBackupBundle } {
    ensureAppDirs(this.paths);
    const settings = this.store.loadSettings();
    const profilesState = this.store.loadProfiles();
    const overrides = this.store.loadOverrides();

    const profileFiles: Record<string, string> = {};
    for (const item of profilesState.items) {
      const safeFile = assertSafeDataFile(item.file, 'profile');
      const fullPath = join(this.paths.profilesDir, safeFile);
      if (existsSync(fullPath)) {
        profileFiles[safeFile] = readFileSync(fullPath, 'utf8');
      }
    }

    const overrideFiles: Record<string, string> = {};
    for (const item of overrides) {
      const safeFile = assertSafeDataFile(item.file, 'override');
      const fullPath = join(this.paths.overridesDir, safeFile);
      if (existsSync(fullPath)) {
        overrideFiles[safeFile] = readFileSync(fullPath, 'utf8');
      }
    }

    const bundle: ClashVergeBackupBundle = {
      version: 1,
      exportedAt: Date.now(),
      settings,
      profilesState,
      profileFiles,
      overrides,
      overrideFiles
    };

    return {
      filename: formatBackupFilename(),
      content: JSON.stringify(bundle, null, 2) + '\n',
      bundle
    };
  }

  importLocal(rawContent: string): { settings: Settings; profileCount: number; overrideCount: number } {
    ensureAppDirs(this.paths);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      throw new Error('Backup content must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Backup bundle must be a JSON object');
    }
    const bundle = parsed as Partial<ClashVergeBackupBundle>;
    if (bundle.version !== 1 || !bundle.settings || typeof bundle.settings !== 'object' || Array.isArray(bundle.settings)
      || !bundle.profilesState || !Array.isArray(bundle.profilesState.items)) {
      throw new Error('Unsupported or malformed Clash Verge backup bundle');
    }
    const candidateSettings = bundle.settings as Partial<Settings>;
    if (candidateSettings.mixedPort !== undefined
      && (!Number.isInteger(candidateSettings.mixedPort) || candidateSettings.mixedPort < 1 || candidateSettings.mixedPort > 65535)) {
      throw new Error('Invalid mixedPort in backup settings');
    }
    if (candidateSettings.controllerPort !== undefined
      && (!Number.isInteger(candidateSettings.controllerPort) || candidateSettings.controllerPort < 1 || candidateSettings.controllerPort > 65535)) {
      throw new Error('Invalid controllerPort in backup settings');
    }
    if (candidateSettings.mode !== undefined && !['rule', 'global', 'direct'].includes(candidateSettings.mode)) {
      throw new Error('Invalid proxy mode in backup settings');
    }

    const profileFiles = bundle.profileFiles ?? {};
    const overrideFiles = bundle.overrideFiles ?? {};
    for (const [fileName, fileContent] of Object.entries(profileFiles)) {
      assertSafeDataFile(fileName, 'profile');
      if (typeof fileContent !== 'string') throw new Error(`Invalid profile file content for ${fileName}`);
    }
    for (const [fileName, fileContent] of Object.entries(overrideFiles)) {
      assertSafeDataFile(fileName, 'override');
      if (typeof fileContent !== 'string') throw new Error(`Invalid override file content for ${fileName}`);
    }
    for (const item of bundle.profilesState.items) {
      const safe = assertSafeDataFile(item.file, 'profile');
      if (!(safe in profileFiles)) {
        throw new Error(`Backup is missing profile file: ${safe}`);
      }
    }
    const overrides = Array.isArray(bundle.overrides) ? bundle.overrides : [];
    for (const item of overrides) {
      const safe = assertSafeDataFile(item.file, 'override');
      if (!(safe in overrideFiles)) {
        throw new Error(`Backup is missing override file: ${safe}`);
      }
    }
    const activeProfileId = bundle.profilesState.activeProfileId ?? null;
    if (activeProfileId !== null && !bundle.profilesState.items.some((item) => item.id === activeProfileId)) {
      throw new Error(`Backup activeProfileId does not exist in profiles: ${activeProfileId}`);
    }

    for (const [fileName, fileContent] of Object.entries(profileFiles)) {
      writeFileAtomic(join(this.paths.profilesDir, fileName), fileContent);
    }
    for (const [fileName, fileContent] of Object.entries(overrideFiles)) {
      writeFileAtomic(join(this.paths.overridesDir, fileName), fileContent);
    }

    this.store.saveProfiles({
      activeProfileId,
      items: bundle.profilesState.items
    });
    this.store.saveOverrides(overrides);

    const existing = this.store.loadSettings();
    const mergedSettings = this.store.saveSettings({
      ...existing,
      ...bundle.settings,
      controllerSecret: bundle.settings.controllerSecret || existing.controllerSecret,
      sysProxy: { ...existing.sysProxy, ...bundle.settings.sysProxy },
      tun: { ...existing.tun, ...bundle.settings.tun },
      dns: { ...existing.dns, ...bundle.settings.dns },
      webdav: { ...existing.webdav, ...bundle.settings.webdav },
      selectedNodes: bundle.settings.selectedNodes ? { ...bundle.settings.selectedNodes } : {}
    });

    return {
      settings: mergedSettings,
      profileCount: bundle.profilesState.items.length,
      overrideCount: overrides.length
    };
  }

  restoreBundleSnapshot(snapshot: ClashVergeBackupBundle): void {
    ensureAppDirs(this.paths);
    const currentProfiles = this.store.loadProfiles();
    const currentOverrides = this.store.loadOverrides();
    for (const item of currentProfiles.items) {
      if (!(item.file in snapshot.profileFiles)) {
        rmSync(join(this.paths.profilesDir, assertSafeDataFile(item.file, 'profile')), { force: true });
      }
    }
    for (const item of currentOverrides) {
      if (!(item.file in snapshot.overrideFiles)) {
        rmSync(join(this.paths.overridesDir, assertSafeDataFile(item.file, 'override')), { force: true });
      }
    }
    for (const [fileName, fileContent] of Object.entries(snapshot.profileFiles)) {
      writeFileAtomic(join(this.paths.profilesDir, assertSafeDataFile(fileName, 'profile')), fileContent);
    }
    for (const [fileName, fileContent] of Object.entries(snapshot.overrideFiles)) {
      writeFileAtomic(join(this.paths.overridesDir, assertSafeDataFile(fileName, 'override')), fileContent);
    }
    this.store.saveProfiles(snapshot.profilesState);
    this.store.saveOverrides(snapshot.overrides);
    this.store.saveSettings(snapshot.settings);
  }

  private async ensureWebDavDir(config: WebDavConfig): Promise<string> {
    const { baseUrl, dirUrl, segments } = normalizeWebDavUrl(config);
    const probe = await this.fetchFn(dirUrl, {
      method: 'PROPFIND',
      headers: webdavHeaders(config, { Depth: '0' }),
      signal: AbortSignal.timeout(15000)
    });
    if (probe.status === 404 || probe.status === 409) {
      let current = baseUrl;
      for (const segment of segments) {
        current = `${current}/${segment}`;
        const mk = await this.fetchFn(`${current}/`, {
          method: 'MKCOL',
          headers: webdavHeaders(config),
          signal: AbortSignal.timeout(15000)
        });
        if (!mk.ok && mk.status !== 405 && mk.status !== 301 && mk.status !== 302) {
          throw new Error(`WebDAV MKCOL failed with HTTP ${mk.status}`);
        }
      }
      return dirUrl;
    }
    if (!probe.ok && probe.status !== 207) {
      throw new Error(`WebDAV connection failed with HTTP ${probe.status}`);
    }
    return dirUrl;
  }

  async testWebDav(config: WebDavConfig): Promise<{ ok: boolean }> {
    await this.ensureWebDavDir(config);
    return { ok: true };
  }

  async listWebDav(config: WebDavConfig): Promise<{ entries: BackupEntry[] }> {
    const dirUrl = await this.ensureWebDavDir(config);
    const res = await this.fetchFn(dirUrl, {
      method: 'PROPFIND',
      headers: webdavHeaders(config, { Depth: '1' }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV list failed with HTTP ${res.status}`);
    }
    const xml = await res.text();
    return { entries: parseWebDavPropfind(xml) };
  }

  async uploadWebDav(config: WebDavConfig): Promise<{ name: string; sizeBytes: number }> {
    const dirUrl = await this.ensureWebDavDir(config);
    const { filename, content } = this.exportLocal();
    const targetUrl = `${dirUrl}${encodeURIComponent(filename)}`;
    const res = await this.fetchFn(targetUrl, {
      method: 'PUT',
      headers: webdavHeaders(config, { 'content-type': 'application/json; charset=utf-8' }),
      body: content,
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      throw new Error(`WebDAV upload failed with HTTP ${res.status}`);
    }
    return { name: filename, sizeBytes: Buffer.byteLength(content, 'utf8') };
  }

  async restoreWebDav(config: WebDavConfig, name: string): Promise<{ settings: Settings; profileCount: number; overrideCount: number }> {
    const safeName = assertSafeBackupName(name);
    const { dirUrl } = normalizeWebDavUrl(config);
    const res = await this.fetchFn(`${dirUrl}${encodeURIComponent(safeName)}`, {
      method: 'GET',
      headers: webdavHeaders(config),
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      throw new Error(`WebDAV download failed with HTTP ${res.status}`);
    }
    const raw = await res.text();
    return this.importLocal(raw);
  }

  async deleteWebDav(config: WebDavConfig, name: string): Promise<{ ok: boolean }> {
    const safeName = assertSafeBackupName(name);
    const { dirUrl } = normalizeWebDavUrl(config);
    const res = await this.fetchFn(`${dirUrl}${encodeURIComponent(safeName)}`, {
      method: 'DELETE',
      headers: webdavHeaders(config),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`WebDAV delete failed with HTTP ${res.status}`);
    }
    return { ok: true };
  }
}
