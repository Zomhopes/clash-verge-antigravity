import { existsSync, readFileSync } from 'node:fs';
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

function normalizeWebDavUrl(config: WebDavConfig): { baseUrl: string; dirUrl: string } {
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
  const cleanDir = (config.directory || '/clash-verge-antigravity')
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const dirUrl = cleanDir ? `${baseUrl}/${cleanDir}/` : `${baseUrl}/`;
  return { baseUrl, dirUrl };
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
    if (bundle.version !== 1 || !bundle.settings || !bundle.profilesState || !Array.isArray(bundle.profilesState.items)) {
      throw new Error('Unsupported or malformed Clash Verge backup bundle');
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
      assertSafeDataFile(item.file, 'profile');
    }
    const overrides = Array.isArray(bundle.overrides) ? bundle.overrides : [];
    for (const item of overrides) {
      assertSafeDataFile(item.file, 'override');
    }

    for (const [fileName, fileContent] of Object.entries(profileFiles)) {
      writeFileAtomic(join(this.paths.profilesDir, fileName), fileContent);
    }
    for (const [fileName, fileContent] of Object.entries(overrideFiles)) {
      writeFileAtomic(join(this.paths.overridesDir, fileName), fileContent);
    }

    this.store.saveProfiles({
      activeProfileId: bundle.profilesState.activeProfileId ?? null,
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
      selectedNodes: { ...existing.selectedNodes, ...bundle.settings.selectedNodes }
    });

    return {
      settings: mergedSettings,
      profileCount: bundle.profilesState.items.length,
      overrideCount: overrides.length
    };
  }

  private async ensureWebDavDir(config: WebDavConfig): Promise<string> {
    const { dirUrl } = normalizeWebDavUrl(config);
    const probe = await this.fetchFn(dirUrl, {
      method: 'PROPFIND',
      headers: webdavHeaders(config, { Depth: '0' }),
      signal: AbortSignal.timeout(15000)
    });
    if (probe.status === 404 || probe.status === 409) {
      const mk = await this.fetchFn(dirUrl, {
        method: 'MKCOL',
        headers: webdavHeaders(config),
        signal: AbortSignal.timeout(15000)
      });
      if (!mk.ok && mk.status !== 405) {
        throw new Error(`WebDAV MKCOL failed with HTTP ${mk.status}`);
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
