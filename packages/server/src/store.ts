import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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

function readJson<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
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

export class PluginStore {
  constructor(private readonly paths: AppPaths) {}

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
    return readJson<RuntimeLock>(this.paths.runtimeLockFile) ?? null;
  }

  writeLock(lock: RuntimeLock): void {
    writeJson(this.paths.runtimeLockFile, lock);
  }

  clearLock(): void {
    rmSync(this.paths.runtimeLockFile, { force: true });
  }
}
