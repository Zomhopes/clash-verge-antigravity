import { constants, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_WATCHER_LABEL, LAUNCH_AGENT_LABEL } from '@clash-verge/shared';

export interface AppPaths {
  pluginRoot: string;
  dataDir: string;
  vendorDir: string;
  vendorMihomo: string;
  settingsFile: string;
  profilesIndexFile: string;
  profilesDir: string;
  overridesIndexFile: string;
  overridesDir: string;
  mihomoWorkDir: string;
  runtimeConfigFile: string;
  runtimeCandidateFile: string;
  runtimeLockFile: string;
  instancesDir: string;
  mihomoBinary: string;
  launchAgentPlist: string;
  watcherPlist: string;
  watcherLog: string;
  mihomoStdoutLog: string;
  mihomoStderrLog: string;
}

export const GEO_ASSETS = ['country.mmdb', 'geoip.dat', 'geosite.dat'] as const;

function cliPath(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.slice(2).find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

export function resolveAppPaths(options?: { pluginRoot?: string; dataDir?: string; homeDir?: string }): AppPaths {
  const homeDir = options?.homeDir ?? homedir();
  const pluginRoot = resolve(options?.pluginRoot ?? cliPath('plugin-root') ?? process.env.PLUGIN_ROOT
    ?? fileURLToPath(new URL('../../../', import.meta.url)));
  const dataDir = resolve(options?.dataDir ?? cliPath('data-dir') ?? process.env.PLUGIN_DATA
    ?? join(homeDir, '.gemini/config/plugin-data/clash-verge'));
  const vendorDir = join(pluginRoot, 'vendor');
  const vendorMihomo = join(vendorDir, 'mihomo');
  const mihomoWorkDir = join(dataDir, 'mihomo');
  return {
    pluginRoot, dataDir, vendorDir, vendorMihomo, mihomoWorkDir,
    settingsFile: join(dataDir, 'settings.json'),
    profilesIndexFile: join(dataDir, 'profiles.json'),
    profilesDir: join(dataDir, 'profiles'),
    overridesIndexFile: join(dataDir, 'overrides.json'),
    overridesDir: join(dataDir, 'overrides'),
    runtimeConfigFile: join(mihomoWorkDir, 'runtime.yaml'),
    runtimeCandidateFile: join(mihomoWorkDir, 'runtime.candidate.yaml'),
    runtimeLockFile: join(dataDir, 'runtime.lock.json'),
    instancesDir: join(dataDir, 'instances'),
    mihomoBinary: resolveActiveMihomoBinary({ dataDir, vendorMihomo }),
    launchAgentPlist: join(homeDir, 'Library/LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`),
    watcherPlist: join(homeDir, 'Library/LaunchAgents', `${APP_WATCHER_LABEL}.plist`),
    watcherLog: join(mihomoWorkDir, 'watcher.log'),
    mihomoStdoutLog: join(mihomoWorkDir, 'mihomo.stdout.log'),
    mihomoStderrLog: join(mihomoWorkDir, 'mihomo.stderr.log')
  };
}

export function resolveActiveMihomoBinary(paths: Pick<AppPaths, 'dataDir' | 'vendorMihomo'>): string {
  const updated = join(paths.dataDir, 'bin', 'mihomo');
  return existsSync(updated) ? updated : paths.vendorMihomo;
}

export function ensureAppDirs(paths: AppPaths): void {
  for (const dir of [paths.profilesDir, paths.overridesDir, paths.mihomoWorkDir, paths.instancesDir]) {
    mkdirSync(dir, { recursive: true });
  }
}

export function ensureGeoAssets(paths: AppPaths): { copied: string[]; ready: boolean } {
  mkdirSync(paths.mihomoWorkDir, { recursive: true });
  const copied: string[] = [];
  for (const name of GEO_ASSETS) {
    const source = join(paths.vendorDir, name);
    const destination = join(paths.mihomoWorkDir, name);
    if (existsSync(destination) || !existsSync(source)) continue;
    try {
      copyFileSync(source, destination, constants.COPYFILE_EXCL);
      copied.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return { copied, ready: GEO_ASSETS.every((name) => existsSync(join(paths.mihomoWorkDir, name))) };
}
