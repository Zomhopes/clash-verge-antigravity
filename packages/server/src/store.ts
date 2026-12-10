import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDefaultSettings, type CoreHostingMode, type OverrideItem, type ProfileItem, type Settings } from '@clash-verge/shared';
import type { AppPaths } from './paths.js';

export interface RuntimeLock {
  pid: number;
  hostingMode: CoreHostingMode;
  controllerUrl: string;
  mixedPort: number;
  startedAt: number;
  binaryPath: string;
}

type ProfilesState = { activeProfileId: string | null; items: ProfileItem[] };
type SettingsPatch = Omit<Partial<Settings>, 'sysProxy' | 'tun' | 'dns' | 'webdav'> & {
  sysProxy?: Partial<Settings['sysProxy']>;
  tun?: Partial<Settings['tun']>;
  dns?: Partial<Settings['dns']>;
  webdav?: Partial<Settings['webdav']>;
};

export function writeFileAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600 });
    renameSync(temporary, filePath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function readJson<T>(filePath: string, options?: { recoverOnCorrupt?: boolean }): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (options?.recoverOnCorrupt && error instanceof SyntaxError) {
      rmSync(filePath, { force: true });
      return undefined;
    }
    throw error;
  }
}

function writeJson<T>(filePath: string, value: T): T {
  writeFileAtomic(filePath, JSON.stringify(value, null, 2) + '\n');
  return value;
}

function mergeSettings(base: Settings, patch: SettingsPatch): Settings {
  return {
    ...base, ...patch,
    sysProxy: { ...base.sysProxy, ...patch.sysProxy },
    tun: { ...base.tun, ...patch.tun },
    dns: { ...base.dns, ...patch.dns },
    webdav: { ...base.webdav, ...patch.webdav },
    selectedNodes: { ...base.selectedNodes, ...patch.selectedNodes }
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class PluginStore {
  constructor(private readonly paths: AppPaths) {}

  private get managedSysProxyFile(): string {
    return join(this.paths.dataDir, 'sysproxy-services.json');
  }

  readManagedProxyServices(): string[] {
    const services = readJson<unknown>(this.managedSysProxyFile, { recoverOnCorrupt: true });
    return Array.isArray(services)
      ? services.filter((service): service is string => typeof service === 'string' && service.length > 0)
      : [];
  }

  writeManagedProxyServices(services: string[]): void {
    const unique = [...new Set(services.filter(Boolean))];
    if (unique.length) writeJson(this.managedSysProxyFile, unique);
    else this.clearManagedProxyServices();
  }

  clearManagedProxyServices(): void {
    rmSync(this.managedSysProxyFile, { force: true });
  }

  loadSettings(): Settings {
    const saved = readJson<SettingsPatch>(this.paths.settingsFile) ?? {};
    const defaults = createDefaultSettings(saved.controllerSecret ?? randomBytes(32).toString('hex'));
    const settings = mergeSettings(defaults, saved);
    return saved.controllerSecret === undefined ? this.saveSettings(settings) : settings;
  }

  saveSettings(next: Settings): Settings {
    return writeJson(this.paths.settingsFile, next);
  }

  updateSettings(patch: SettingsPatch): Settings {
    return this.saveSettings(mergeSettings(this.loadSettings(), patch));
  }

  loadProfiles(): ProfilesState {
    return readJson<ProfilesState>(this.paths.profilesIndexFile) ?? { activeProfileId: null, items: [] };
  }

  saveProfiles(state: ProfilesState): ProfilesState {
    return writeJson(this.paths.profilesIndexFile, state);
  }

  loadOverrides(): OverrideItem[] {
    return readJson<OverrideItem[]>(this.paths.overridesIndexFile) ?? [];
  }

  saveOverrides(items: OverrideItem[]): OverrideItem[] {
    return writeJson(this.paths.overridesIndexFile, items);
  }

  readLock(): RuntimeLock | null {
    return readJson<RuntimeLock>(this.paths.runtimeLockFile, { recoverOnCorrupt: true }) ?? null;
  }

  writeLock(lock: RuntimeLock): void {
    writeJson(this.paths.runtimeLockFile, lock);
  }

  clearLock(): void {
    rmSync(this.paths.runtimeLockFile, { force: true });
  }

  private pruneAndCountInstances(): number {
    let entries: string[];
    try {
      entries = readdirSync(this.paths.instancesDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
    let alive = 0;
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const file = join(this.paths.instancesDir, entry);
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number };
        if (typeof parsed.pid === 'number' && isPidAlive(parsed.pid)) {
          alive += 1;
        } else {
          rmSync(file, { force: true });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') rmSync(file, { force: true });
      }
    }
    return alive;
  }

  registerInstance(instanceId: string): void {
    mkdirSync(this.paths.instancesDir, { recursive: true });
    writeJson(join(this.paths.instancesDir, `${instanceId}.json`), { pid: process.pid, startedAt: Date.now() });
    this.pruneAndCountInstances();
  }

  unregisterInstance(instanceId: string): number {
    rmSync(join(this.paths.instancesDir, `${instanceId}.json`), { force: true });
    return this.pruneAndCountInstances();
  }

  countAliveInstances(): number {
    return this.pruneAndCountInstances();
  }

  private get watcherLockFile(): string {
    return join(this.paths.dataDir, 'app-watcher.lock');
  }

  readWatcherPid(): number | null {
    const parsed = readJson<{ pid?: number }>(this.watcherLockFile, { recoverOnCorrupt: true });
    if (typeof parsed?.pid === 'number' && isPidAlive(parsed.pid)) return parsed.pid;
    if (parsed !== undefined) rmSync(this.watcherLockFile, { force: true });
    return null;
  }

  writeWatcherPid(pid: number): void {
    writeJson(this.watcherLockFile, { pid, startedAt: Date.now() });
  }

  clearWatcherPid(expectedPid?: number): void {
    if (expectedPid !== undefined) {
      const parsed = readJson<{ pid?: number }>(this.watcherLockFile, { recoverOnCorrupt: true });
      if (parsed?.pid !== expectedPid) return;
    }
    rmSync(this.watcherLockFile, { force: true });
  }
}
