import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BackupEntry, OverrideItem, ProfileItem, Settings, WebDavConfig } from '@clashtool/shared';
import { ensureAppDirs, type AppPaths } from './paths.js';
import { PluginStore, writeFileAtomic } from './store.js';

export interface ClashtoolBackupBundle {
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
  return `clashtool-backup-${stamp}.json`;
}

const ENCRYPTED_FORMAT = 'clashtool-scrypt-aes256gcm-v1';

function backupKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

async function encryptBackup(content: string, passphrase: string): Promise<string> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await backupKey(passphrase, salt), iv);
  const data = Buffer.concat([cipher.update(content, 'utf8'), cipher.final()]);
  return JSON.stringify({
    format: ENCRYPTED_FORMAT, salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64')
  });
}

async function decryptBackup(raw: string, passphrase: string): Promise<string> {
  const envelope = JSON.parse(raw);
  if (envelope?.format !== ENCRYPTED_FORMAT) {
    throw new Error('Unsupported or unencrypted WebDAV backup. Import trusted legacy JSON locally.');
  }
  try {
    const { salt, iv, tag, data } = envelope;
    if (![salt, iv, tag, data].every(value => typeof value === 'string')) throw new Error();
    const saltBytes = Buffer.from(salt, 'base64');
    const ivBytes = Buffer.from(iv, 'base64');
    if (saltBytes.length !== 16 || ivBytes.length !== 12) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', await backupKey(passphrase, saltBytes), ivBytes, { authTagLength: 16 });
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Cannot decrypt WebDAV backup. Check the passphrase and file integrity.');
  }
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
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(loopback && parsed.protocol === 'http:')) {
    throw new Error('WebDAV requires HTTPS outside localhost');
  }
  const baseUrl = rawUrl.replace(/\/+$/, '');
  const rawSegments = (config.directory || '/clashtool')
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

  exportLocal(): { filename: string; content: string; bundle: ClashtoolBackupBundle } {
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

    const bundle: ClashtoolBackupBundle = {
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

  importLocal(rawContent: string) {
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
    const bundle = parsed as Partial<ClashtoolBackupBundle>;
    if (bundle.version !== 1 || !bundle.settings || typeof bundle.settings !== 'object' || Array.isArray(bundle.settings)
      || !bundle.profilesState || !Array.isArray(bundle.profilesState.items)) {
      throw new Error('Unsupported or malformed Clashtool backup bundle');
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
      if (!Object.hasOwn(profileFiles, safe)) {
        throw new Error(`Backup is missing profile file: ${safe}`);
      }
    }
    const overrides = Array.isArray(bundle.overrides) ? bundle.overrides : [];
    for (const item of overrides) {
      const safe = assertSafeDataFile(item.file, 'override');
      if (!Object.hasOwn(overrideFiles, safe)) {
        throw new Error(`Backup is missing override file: ${safe}`);
      }
    }
    const activeProfileId = bundle.profilesState.activeProfileId ?? null;
    if (activeProfileId !== null && !bundle.profilesState.items.some((item) => item.id === activeProfileId)) {
      throw new Error(`Backup activeProfileId does not exist in profiles: ${activeProfileId}`);
    }

    const profiles = new Set(bundle.profilesState.items.map(item => item.file));
    const scripts = new Set(overrides.map(item => item.file));
    if (Object.keys(profileFiles).some(file => !profiles.has(file))
      || Object.keys(overrideFiles).some(file => !scripts.has(file))) {
      throw new Error('Backup contains unreferenced files');
    }

    // Capture the actual destinations, including files absent from the previous indexes.
    const existing = this.store.loadSettings();
    const destinations = [
      ...[...profiles].map(file => join(this.paths.profilesDir, file)),
      ...[...scripts].map(file => join(this.paths.overridesDir, file)),
      this.paths.profilesIndexFile, this.paths.overridesIndexFile, this.paths.settingsFile, this.paths.runtimeConfigFile
    ];
    const snapshot = destinations.map(path => ({ path, content: existsSync(path) ? readFileSync(path, 'utf8') : null }));
    const rollback = () => {
      const errors: unknown[] = [];
      for (const { path, content } of snapshot) {
        try {
          if (content === null) rmSync(path, { force: true });
          else writeFileAtomic(path, content);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Failed to restore backup files');
    };

    try {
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
        settings: mergedSettings, previous: existing, rollback,
        profileCount: bundle.profilesState.items.length, overrideCount: overrides.length
      };
    } catch (error) {
      rollback();
      throw error;
    }
  }

  private async ensureWebDavDir(config: WebDavConfig): Promise<string> {
    const { baseUrl, dirUrl, segments } = normalizeWebDavUrl(config);
    const probe = await this.fetchFn(dirUrl, {
      method: 'PROPFIND', redirect: 'error',
      headers: webdavHeaders(config, { Depth: '0' }),
      signal: AbortSignal.timeout(15000)
    });
    if (probe.status === 404 || probe.status === 409) {
      let current = baseUrl;
      for (const segment of segments) {
        current = `${current}/${segment}`;
        const mk = await this.fetchFn(`${current}/`, {
          method: 'MKCOL', redirect: 'error',
          headers: webdavHeaders(config),
          signal: AbortSignal.timeout(15000)
        });
        if (!mk.ok && mk.status !== 405) {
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
      method: 'PROPFIND', redirect: 'error',
      headers: webdavHeaders(config, { Depth: '1' }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV list failed with HTTP ${res.status}`);
    }
    const xml = await res.text();
    return { entries: parseWebDavPropfind(xml) };
  }

  async uploadWebDav(config: WebDavConfig, passphrase: string): Promise<{ name: string; sizeBytes: number }> {
    if (!passphrase || passphrase.trim().length < 12 || passphrase === config.password) {
      throw new Error('Use a separate backup passphrase of at least 12 characters');
    }
    const dirUrl = await this.ensureWebDavDir(config);
    const { filename, content: plaintext } = this.exportLocal();
    const content = await encryptBackup(plaintext, passphrase);
    const targetUrl = `${dirUrl}${encodeURIComponent(filename)}`;
    const res = await this.fetchFn(targetUrl, {
      method: 'PUT', redirect: 'error',
      headers: webdavHeaders(config, { 'content-type': 'application/json; charset=utf-8' }),
      body: content,
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      throw new Error(`WebDAV upload failed with HTTP ${res.status}`);
    }
    return { name: filename, sizeBytes: Buffer.byteLength(content, 'utf8') };
  }

  async restoreWebDav(config: WebDavConfig, name: string, passphrase: string) {
    if (!passphrase) throw new Error('Backup passphrase is required');
    const safeName = assertSafeBackupName(name);
    const { dirUrl } = normalizeWebDavUrl(config);
    const res = await this.fetchFn(`${dirUrl}${encodeURIComponent(safeName)}`, {
      method: 'GET', redirect: 'error',
      headers: webdavHeaders(config),
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      throw new Error(`WebDAV download failed with HTTP ${res.status}`);
    }
    const raw = await res.text();
    return this.importLocal(await decryptBackup(raw, passphrase));
  }

  async deleteWebDav(config: WebDavConfig, name: string): Promise<{ ok: boolean }> {
    const safeName = assertSafeBackupName(name);
    const { dirUrl } = normalizeWebDavUrl(config);
    const res = await this.fetchFn(`${dirUrl}${encodeURIComponent(safeName)}`, {
      method: 'DELETE', redirect: 'error',
      headers: webdavHeaders(config),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`WebDAV delete failed with HTTP ${res.status}`);
    }
    return { ok: true };
  }
}
