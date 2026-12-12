import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { AssetVersionInfo, Settings, UpdateCheckResult } from '@clashtool/shared';
import type { CoreManager } from './core-manager.js';
import { ensureAppDirs, GEO_ASSETS, resolveActiveMihomoBinary, type AppPaths } from './paths.js';
import { writeFileAtomic } from './store.js';

const execFileAsync = promisify(execFile);

const MIHOMO_RELEASE_API = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest';
const MIHOMO_ALPHA_API = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/Prerelease-Alpha';
const GEO_RELEASE_API = 'https://api.github.com/repos/MetaCubeX/meta-rules-dat/releases/latest';
const USER_AGENT = 'clashtool/1.0';
const MAX_REDIRECTS = 5;

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
  updated_at?: string;
  digest?: string;
}

export interface GitHubRelease {
  tag_name: string;
  name?: string;
  published_at?: string;
  body?: string;
  assets: GitHubReleaseAsset[];
}

export interface UpdaterTransport {
  fetchBuffer(url: string, settings: Settings): Promise<Buffer>;
}

export interface ApplyUpdateResult {
  target: 'mihomo' | 'geo' | 'all';
  updated: string[];
  mihomoVersion?: string;
  geoTag?: string;
  daemonNeedsReinstall?: boolean;
}

interface VersionMeta {
  version: string;
  assetName?: string;
  downloadedAt?: number;
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex').toLowerCase();
}

function parseSha256FromText(text: string, assetName: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed);
    if (!match) continue;
    const [, hash, file] = match;
    if (file!.trim() === assetName || file!.trim().endsWith(`/${assetName}`)) {
      return hash!.toLowerCase();
    }
  }
  const bare = /^([a-fA-F0-9]{64})$/.exec(text.trim());
  return bare ? bare[1]!.toLowerCase() : undefined;
}

function parseAssetDigest(asset: GitHubReleaseAsset): string | undefined {
  if (typeof asset.digest === 'string') {
    const match = /^sha256:([a-fA-F0-9]{64})$/i.exec(asset.digest.trim());
    if (match) return match[1]!.toLowerCase();
  }
  return undefined;
}

async function fetchViaLocalProxy(targetUrl: string, proxyPort: number, redirects = 0): Promise<Buffer> {
  if (redirects > MAX_REDIRECTS) throw new Error('Too many redirects');
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported download protocol: ${parsed.protocol}`);
  }

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const cleanups: Array<() => void> = [];
    const finish = (err: Error | null, data?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        for (const cleanup of cleanups) {
          try { cleanup(); } catch {}
        }
        reject(err);
      } else {
        resolve(data!);
      }
    };
    const timer = setTimeout(() => finish(new Error('Proxy download timed out')), 90_000);

    const handleResponse = (res: IncomingMessage) => {
      const code = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        clearTimeout(timer);
        let nextUrl: string;
        try {
          const next = new URL(res.headers.location, targetUrl);
          if (next.protocol !== 'http:' && next.protocol !== 'https:') {
            throw new Error(`Blocked redirect to ${next.protocol}`);
          }
          nextUrl = next.toString();
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        fetchViaLocalProxy(nextUrl, proxyPort, redirects + 1)
          .then((buf) => finish(null, buf), (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        if (code >= 200 && code < 300) finish(null, Buffer.concat(chunks));
        else finish(new Error(`HTTP ${code} fetching ${targetUrl}`));
      });
      res.on('error', (err) => finish(err));
    };

    if (parsed.protocol === 'http:') {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: targetUrl,
          headers: { host: parsed.host, 'user-agent': USER_AGENT, 'accept-encoding': 'identity', connection: 'close' }
        },
        handleResponse
      );
      cleanups.push(() => req.destroy());
      req.once('error', (err) => finish(err));
      req.end();
      return;
    }

    const targetPort = Number(parsed.port || 443);
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const connectReq = httpRequest({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`
    });
    cleanups.push(() => connectReq.destroy());
    connectReq.setTimeout(15000, () => finish(new Error('Proxy CONNECT timed out')));
    connectReq.once('error', (err) => finish(err));
    connectReq.once('connect', (res, socket) => {
      cleanups.push(() => socket.destroy());
      socket.on('error', (err) => finish(err));
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      try {
        const tlsSocket = tlsConnect({
          socket,
          ...(isIP(rawHost) === 0 ? { servername: rawHost } : { host: rawHost })
        });
        cleanups.push(() => tlsSocket.destroy());
        tlsSocket.on('error', (err) => finish(err));
        const req = httpsRequest(
          {
            host: rawHost,
            port: targetPort,
            method: 'GET',
            path: `${parsed.pathname}${parsed.search}`,
            headers: {
              Host: parsed.host,
              'User-Agent': USER_AGENT,
              Accept: '*/*',
              'Accept-Encoding': 'identity',
              Connection: 'close'
            },
            createConnection: () => tlsSocket
          },
          handleResponse
        );
        cleanups.push(() => req.destroy());
        req.once('error', (err) => {
          tlsSocket.destroy();
          finish(err);
        });
        req.end();
      } catch (err) {
        socket.destroy();
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    connectReq.end();
  });
}

async function defaultFetchBuffer(url: string, settings: Settings): Promise<Buffer> {
  if (settings.mixedPort > 0) {
    try {
      return await fetchViaLocalProxy(url, settings.mixedPort);
    } catch {
      // Fall back to direct fetch when local proxy is unavailable.
    }
  }
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    redirect: 'follow',
    signal: AbortSignal.timeout(90_000)
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

export function selectMihomoAsset(release: GitHubRelease, arch: string = process.arch): GitHubReleaseAsset | undefined {
  const targetArch = arch === 'arm64' ? 'arm64' : 'amd64';
  const prefix = `mihomo-darwin-${targetArch}-`;
  return (release.assets ?? []).find(
    (asset) =>
      asset.name.startsWith(prefix) &&
      asset.name.endsWith('.gz') &&
      !asset.name.includes('go120') &&
      !asset.name.includes('compatible')
  );
}

function adHocSign(binaryPath: string): Promise<void> {
  if (process.platform !== 'darwin') return Promise.resolve();
  return execFileAsync('/usr/bin/codesign', ['--force', '--sign', '-', binaryPath], { timeout: 10000 })
    .then(() => undefined)
    .catch(() => undefined);
}

export class AssetUpdater {
  private readonly transport: UpdaterTransport;

  constructor(
    private readonly paths: AppPaths,
    private readonly core: CoreManager,
    options?: {
      transport?: UpdaterTransport;
      verifyBinary?: (binaryPath: string) => Promise<void>;
    }
  ) {
    this.transport = options?.transport ?? { fetchBuffer: defaultFetchBuffer };
    this.verifyBinaryFn = options?.verifyBinary;
  }

  private readonly verifyBinaryFn?: (binaryPath: string) => Promise<void>;

  private get updatedBinDir(): string {
    return join(this.paths.dataDir, 'bin');
  }

  private get updatedMihomoPath(): string {
    return join(this.updatedBinDir, 'mihomo');
  }

  private get updatedMihomoMetaPath(): string {
    return join(this.updatedBinDir, 'mihomo-version.json');
  }

  private get geoVersionsPath(): string {
    return join(this.paths.mihomoWorkDir, 'geo-versions.json');
  }

  private readJsonFile<T>(filePath: string): T | undefined {
    try {
      return JSON.parse(readFileSync(filePath, 'utf8')) as T;
    } catch {
      return undefined;
    }
  }

  private async fetchJson<T>(url: string, settings: Settings): Promise<T> {
    const buf = await this.transport.fetchBuffer(url, settings);
    return JSON.parse(buf.toString('utf8')) as T;
  }

  private async currentMihomoVersion(): Promise<string> {
    const active = resolveActiveMihomoBinary(this.paths);
    const metaPath = active === this.updatedMihomoPath
      ? this.updatedMihomoMetaPath
      : join(this.paths.vendorDir, 'mihomo-version.json');
    const meta = this.readJsonFile<VersionMeta>(metaPath);
    if (meta?.version) return meta.version;
    try {
      const { stdout } = await execFileAsync(active, ['-v'], { timeout: 5000 });
      return /Mihomo Meta\s+(\S+)/i.exec(stdout)?.[1] ?? stdout.trim().split('\n')[0] ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private async verifyBinary(binaryPath: string): Promise<void> {
    if (this.verifyBinaryFn) {
      await this.verifyBinaryFn(binaryPath);
      return;
    }
    await execFileAsync(binaryPath, ['-v'], { timeout: 5000 });
  }

  private async resolveExpectedSha256(
    release: GitHubRelease,
    asset: GitHubReleaseAsset,
    settings: Settings
  ): Promise<string | undefined> {
    const directDigest = parseAssetDigest(asset);
    if (directDigest) return directDigest;
    const sumAsset = release.assets.find(
      (candidate) =>
        candidate.name === `${asset.name}.sha256sum` ||
        candidate.name === `${asset.name}.sha256` ||
        /^sha256sums?(\.txt)?$/i.test(candidate.name)
    );
    if (sumAsset) {
      try {
        const text = (await this.transport.fetchBuffer(sumAsset.browser_download_url, settings)).toString('utf8');
        const parsed = parseSha256FromText(text, asset.name);
        if (parsed) return parsed;
      } catch {
        // Ignore checksum lookup failure if checksum asset is unreachable.
      }
    }
    if (release.body) {
      return parseSha256FromText(release.body, asset.name);
    }
    return undefined;
  }

  async checkUpdates(settings: Settings): Promise<UpdateCheckResult> {
    const mihomoApi = settings.mihomoChannel === 'alpha' ? MIHOMO_ALPHA_API : MIHOMO_RELEASE_API;
    const [currentMihomo, mihomoRelease, geoRelease] = await Promise.all([
      this.currentMihomoVersion(),
      this.fetchJson<GitHubRelease>(mihomoApi, settings),
      this.fetchJson<GitHubRelease>(GEO_RELEASE_API, settings)
    ]);

    const mihomoAsset = selectMihomoAsset(mihomoRelease);
    const latestMihomo = mihomoRelease.tag_name === 'Prerelease-Alpha' && mihomoAsset
      ? /-(alpha-[^./]+)\.gz$/i.exec(mihomoAsset.name)?.[1] ?? mihomoRelease.tag_name
      : mihomoRelease.tag_name;
    const activeBinStat = existsSync(resolveActiveMihomoBinary(this.paths))
      ? statSync(resolveActiveMihomoBinary(this.paths))
      : undefined;

    const geoMeta = this.readJsonFile<Record<string, { version: string; updatedAt: number }>>(this.geoVersionsPath) ?? {};
    const latestGeoTag = geoRelease.tag_name || 'latest';
    const geo: AssetVersionInfo[] = GEO_ASSETS.map((name) => {
      const localPath = join(this.paths.mihomoWorkDir, name);
      const st = existsSync(localPath) ? statSync(localPath) : undefined;
      const currentVersion = geoMeta[name]?.version ?? (st ? 'bundled' : 'missing');
      return {
        name,
        currentVersion,
        latestVersion: latestGeoTag,
        hasUpdate: currentVersion !== latestGeoTag,
        sizeBytes: st?.size,
        updatedAt: geoMeta[name]?.updatedAt ?? st?.mtimeMs
      };
    });

    return {
      mihomo: {
        name: 'mihomo',
        currentVersion: currentMihomo,
        latestVersion: latestMihomo,
        hasUpdate: Boolean(latestMihomo && latestMihomo !== currentMihomo),
        sizeBytes: activeBinStat?.size,
        updatedAt: activeBinStat?.mtimeMs
      },
      geo,
      checkedAt: Date.now()
    };
  }

  async applyUpdate(target: 'mihomo' | 'geo' | 'all', settings: Settings): Promise<ApplyUpdateResult> {
    ensureAppDirs(this.paths);
    const updated: string[] = [];
    let mihomoVersion: string | undefined;
    let geoTag: string | undefined;
    let runningUnderDaemon = false;

    if (target === 'mihomo' || target === 'all') {
      const beforeStatus = await this.core.getStatus(settings).catch(() => undefined);
      runningUnderDaemon = beforeStatus?.hostingMode === 'launch_daemon';
      mihomoVersion = await this.updateMihomo(settings);
      updated.push('mihomo');
    }
    if (target === 'geo' || target === 'all') {
      geoTag = await this.updateGeo(settings);
      updated.push(...GEO_ASSETS);
    }

    return {
      target,
      updated,
      mihomoVersion,
      geoTag,
      daemonNeedsReinstall: updated.includes('mihomo') && (settings.tun.enable || runningUnderDaemon)
    };
  }

  private async updateMihomo(settings: Settings): Promise<string> {
    const apiUrl = settings.mihomoChannel === 'alpha' ? MIHOMO_ALPHA_API : MIHOMO_RELEASE_API;
    const release = await this.fetchJson<GitHubRelease>(apiUrl, settings);
    const asset = selectMihomoAsset(release);
    if (!asset) {
      throw new Error(`No macOS ${process.arch} mihomo asset found in ${release.tag_name}`);
    }
    const version = release.tag_name === 'Prerelease-Alpha'
      ? /-(alpha-[^./]+)\.gz$/i.exec(asset.name)?.[1] ?? release.tag_name
      : release.tag_name;

    const expectedSha = await this.resolveExpectedSha256(release, asset, settings);
    if (!expectedSha) throw new Error(`Missing SHA256 for ${asset.name}. Mihomo update cancelled.`);
    const downloaded = await this.transport.fetchBuffer(asset.browser_download_url, settings);
    if (!downloaded.length) throw new Error('Downloaded mihomo archive is empty');
    const actualSha = sha256Hex(downloaded);
    if (actualSha !== expectedSha) {
      throw new Error(`SHA256 mismatch for ${asset.name}: expected ${expectedSha}, got ${actualSha}`);
    }

    const binaryData = asset.name.endsWith('.gz') ? gunzipSync(downloaded) : downloaded;
    if (!binaryData.length) throw new Error('Extracted mihomo binary is empty');

    mkdirSync(this.updatedBinDir, { recursive: true });
    const tempPath = join(this.updatedBinDir, `mihomo.new.${process.pid}.${randomBytes(6).toString('hex')}`);
    const backupPath = `${tempPath}.bak`;
    let installed = false;
    let restartAttempted = false;
    const hadPrevious = existsSync(this.updatedMihomoPath);
    const previousMeta = this.readJsonFile<VersionMeta>(this.updatedMihomoMetaPath);

    try {
      writeFileSync(tempPath, binaryData, { mode: 0o755 });
      chmodSync(tempPath, 0o755);
      await adHocSign(tempPath);
      await this.verifyBinary(tempPath);

      if (hadPrevious) {
        rmSync(backupPath, { force: true });
        copyFileSync(this.updatedMihomoPath, backupPath);
        chmodSync(backupPath, 0o755);
      }

      renameSync(tempPath, this.updatedMihomoPath);
      installed = true;
      writeFileAtomic(
        this.updatedMihomoMetaPath,
        JSON.stringify({ version, assetName: asset.name, downloadedAt: Date.now() }, null, 2) + '\n'
      );

      const currentStatus = await this.core.getStatus(settings);
      if (currentStatus.running) {
        restartAttempted = true;
        const restarted = await this.core.restart(settings);
        if (!restarted.running || restarted.lastError) {
          throw new Error(restarted.lastError || 'Updated mihomo failed health probe');
        }
      }
      rmSync(backupPath, { force: true });
      return version;
    } catch (error) {
      rmSync(tempPath, { force: true });
      if (!installed) {
        rmSync(backupPath, { force: true });
        throw error;
      }
      if (hadPrevious && existsSync(backupPath)) {
        const restoreTmp = `${this.updatedMihomoPath}.restore.${process.pid}`;
        copyFileSync(backupPath, restoreTmp);
        chmodSync(restoreTmp, 0o755);
        await adHocSign(restoreTmp);
        renameSync(restoreTmp, this.updatedMihomoPath);
        if (previousMeta) {
          writeFileAtomic(this.updatedMihomoMetaPath, JSON.stringify(previousMeta, null, 2) + '\n');
        } else {
          rmSync(this.updatedMihomoMetaPath, { force: true });
        }
        rmSync(backupPath, { force: true });
      } else if (!hadPrevious) {
        rmSync(this.updatedMihomoPath, { force: true });
        rmSync(this.updatedMihomoMetaPath, { force: true });
      }
      if (restartAttempted) await this.core.restart(settings).catch(() => {});
      throw new Error(`Mihomo update failed and was rolled back: ${(error as Error).message}`);
    }
  }

  private async updateGeo(settings: Settings): Promise<string> {
    const release = await this.fetchJson<GitHubRelease>(GEO_RELEASE_API, settings);
    const tag = release.tag_name || 'latest';
    let restartDaemon = false;
    const staged: Array<{ name: string; temp: string; dest: string; bak: string; hadExisting: boolean; installed: boolean }> = [];

    try {
      for (const name of GEO_ASSETS) {
        const asset = release.assets.find((item) => item.name === name);
        if (!asset) throw new Error(`Missing ${name} in meta-rules-dat release ${tag}`);
        const data = await this.transport.fetchBuffer(asset.browser_download_url, settings);
        if (!data.length) throw new Error(`Downloaded ${name} is empty`);

        const expectedSha = await this.resolveExpectedSha256(release, asset, settings);
        if (expectedSha) {
          const actualSha = sha256Hex(data);
          if (actualSha !== expectedSha) {
            throw new Error(`SHA256 mismatch for ${name}: expected ${expectedSha}, got ${actualSha}`);
          }
        }

        const dest = join(this.paths.mihomoWorkDir, name);
        const temp = `${dest}.new.${process.pid}.${randomBytes(4).toString('hex')}`;
        const bak = `${temp}.bak`;
        staged.push({ name, temp, dest, bak, hadExisting: existsSync(dest), installed: false });
        writeFileSync(temp, data);
      }

      for (const item of staged) {
        if (item.hadExisting) {
          rmSync(item.bak, { force: true });
          copyFileSync(item.dest, item.bak);
        }
        renameSync(item.temp, item.dest);
        item.installed = true;
      }

      if (existsSync(this.paths.runtimeConfigFile)) {
        const validation = await this.core.validateConfig(this.paths.runtimeConfigFile);
        if (!validation.ok) {
          throw new Error(validation.output || 'Geo database validation failed');
        }
      }

      const status = await this.core.getStatus(settings);
      if (status.running) {
        restartDaemon = status.hostingMode === 'launch_daemon';
        const reloaded = restartDaemon ? await this.core.restart(settings) : await this.core.reloadOrRestart(settings, false);
        if (!reloaded.running || reloaded.lastError) throw new Error(reloaded.lastError || 'Geo reload failed');
      }
      const now = Date.now();
      const meta = Object.fromEntries(GEO_ASSETS.map((name) => [name, { version: tag, updatedAt: now }]));
      writeFileAtomic(this.geoVersionsPath, JSON.stringify(meta, null, 2) + '\n');
      for (const item of staged) rmSync(item.bak, { force: true });
      return tag;
    } catch (error) {
      for (const item of staged) {
        rmSync(item.temp, { force: true });
        if (!item.installed) rmSync(item.bak, { force: true });
        else if (item.hadExisting) renameSync(item.bak, item.dest);
        else rmSync(item.dest, { force: true });
      }
      if (restartDaemon) await this.core.restart(settings).catch(() => {});
      throw new Error(`Geo update failed and was rolled back: ${(error as Error).message}`);
    }
  }
}
