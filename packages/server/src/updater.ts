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
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { AssetVersionInfo, Settings, UpdateCheckResult } from '@clash-verge/shared';
import type { CoreManager } from './core-manager.js';
import { ensureAppDirs, GEO_ASSETS, resolveActiveMihomoBinary, type AppPaths } from './paths.js';
import { writeFileAtomic } from './store.js';

const execFileAsync = promisify(execFile);

const MIHOMO_RELEASE_API = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest';
const MIHOMO_ALPHA_API = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/Prerelease-Alpha';
const GEO_RELEASE_API = 'https://api.github.com/repos/MetaCubeX/meta-rules-dat/releases/latest';
const USER_AGENT = 'clash-verge-antigravity/1.0';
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
  if (parsed.protocol === 'http:') {
    return new Promise<Buffer>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: targetUrl,
          headers: { host: parsed.host, 'user-agent': USER_AGENT }
        },
        (res) => {
          const code = res.statusCode ?? 0;
          if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
            res.resume();
            resolve(fetchViaLocalProxy(new URL(res.headers.location, targetUrl).toString(), proxyPort, redirects + 1));
            return;
          }
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            if (code >= 200 && code < 300) resolve(Buffer.concat(chunks));
            else reject(new Error(`HTTP ${code} fetching ${targetUrl}`));
          });
        }
      );
      req.setTimeout(30000, () => req.destroy(new Error('Proxy request timed out')));
      req.once('error', reject);
      req.end();
    });
  }

  return new Promise<Buffer>((resolve, reject) => {
    const targetPort = Number(parsed.port || 443);
    const connectReq = httpRequest({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`
    });
    connectReq.setTimeout(15000, () => connectReq.destroy(new Error('Proxy CONNECT timed out')));
    connectReq.once('error', reject);
    connectReq.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      const tlsSocket = tlsConnect({ socket, servername: parsed.hostname });
      tlsSocket.setTimeout(30000, () => tlsSocket.destroy(new Error('TLS download timed out')));
      tlsSocket.once('error', reject);
      tlsSocket.once('secureConnect', () => {
        const path = `${parsed.pathname}${parsed.search}`;
        tlsSocket.write(
          `GET ${path} HTTP/1.1\r\nHost: ${parsed.host}\r\nUser-Agent: ${USER_AGENT}\r\nAccept: */*\r\nConnection: close\r\n\r\n`
        );
      });
      const chunks: Buffer[] = [];
      tlsSocket.on('data', (chunk: Buffer) => chunks.push(chunk));
      tlsSocket.once('end', () => {
        const raw = Buffer.concat(chunks);
        const sep = raw.indexOf('\r\n\r\n');
        if (sep < 0) {
          reject(new Error('Malformed HTTP response via proxy'));
          return;
        }
        const headerBlock = raw.subarray(0, sep).toString('latin1');
        const bodyRaw = raw.subarray(sep + 4);
        const [statusLine, ...headerLines] = headerBlock.split('\r\n');
        const statusCode = Number(statusLine?.split(' ')[1] ?? 0);
        const headers = new Map<string, string>();
        for (const line of headerLines) {
          const idx = line.indexOf(':');
          if (idx > 0) headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
        }
        if ([301, 302, 303, 307, 308].includes(statusCode) && headers.get('location')) {
          resolve(fetchViaLocalProxy(new URL(headers.get('location')!, targetUrl).toString(), proxyPort, redirects + 1));
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          reject(new Error(`HTTP ${statusCode} fetching ${targetUrl}`));
          return;
        }
        if (headers.get('transfer-encoding')?.toLowerCase().includes('chunked')) {
          try {
            resolve(decodeChunked(bodyRaw));
          } catch (error) {
            reject(error);
          }
        } else {
          resolve(bodyRaw);
        }
      });
    });
    connectReq.end();
  });
}

function decodeChunked(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const sizeHex = buf.subarray(offset, lineEnd).toString('ascii').split(';')[0]!.trim();
    const size = Number.parseInt(sizeHex, 16);
    if (Number.isNaN(size)) throw new Error('Invalid chunked encoding');
    offset = lineEnd + 2;
    if (size === 0) break;
    parts.push(buf.subarray(offset, offset + size));
    offset += size + 2;
  }
  return Buffer.concat(parts);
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
    signal: AbortSignal.timeout(30000)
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

    if (target === 'mihomo' || target === 'all') {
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
      daemonNeedsReinstall: updated.includes('mihomo') && settings.tun.enable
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

    const downloaded = await this.transport.fetchBuffer(asset.browser_download_url, settings);
    if (!downloaded.length) throw new Error('Downloaded mihomo archive is empty');

    const expectedSha = await this.resolveExpectedSha256(release, asset, settings);
    if (expectedSha) {
      const actualSha = sha256Hex(downloaded);
      if (actualSha !== expectedSha) {
        throw new Error(`SHA256 mismatch for ${asset.name}: expected ${expectedSha}, got ${actualSha}`);
      }
    }

    const binaryData = asset.name.endsWith('.gz') ? gunzipSync(downloaded) : downloaded;
    if (!binaryData.length) throw new Error('Extracted mihomo binary is empty');

    mkdirSync(this.updatedBinDir, { recursive: true });
    const tempPath = join(this.updatedBinDir, `mihomo.new.${process.pid}.${randomBytes(6).toString('hex')}`);
    const backupPath = `${this.updatedMihomoPath}.bak`;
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
      writeFileAtomic(
        this.updatedMihomoMetaPath,
        JSON.stringify({ version, assetName: asset.name, downloadedAt: Date.now() }, null, 2) + '\n'
      );

      const currentStatus = await this.core.getStatus(settings);
      if (currentStatus.running) {
        const restarted = await this.core.restart(settings);
        if (!restarted.running) {
          throw new Error(restarted.lastError || 'Updated mihomo failed health probe');
        }
      }
      rmSync(backupPath, { force: true });
      return version;
    } catch (error) {
      rmSync(tempPath, { force: true });
      if (hadPrevious && existsSync(backupPath)) {
        const restoreTmp = `${this.updatedMihomoPath}.restore.${process.pid}`;
        copyFileSync(backupPath, restoreTmp);
        chmodSync(restoreTmp, 0o755);
        await adHocSign(restoreTmp);
        renameSync(restoreTmp, this.updatedMihomoPath);
        if (previousMeta) {
          writeFileAtomic(this.updatedMihomoMetaPath, JSON.stringify(previousMeta, null, 2) + '\n');
        }
        rmSync(backupPath, { force: true });
      } else if (!hadPrevious) {
        rmSync(this.updatedMihomoPath, { force: true });
        rmSync(this.updatedMihomoMetaPath, { force: true });
      }
      await this.core.restart(settings).catch(() => {});
      throw new Error(`Mihomo update failed and was rolled back: ${(error as Error).message}`);
    }
  }

  private async updateGeo(settings: Settings): Promise<string> {
    const release = await this.fetchJson<GitHubRelease>(GEO_RELEASE_API, settings);
    const tag = release.tag_name || 'latest';
    const staged: Array<{ name: string; temp: string; dest: string; bak: string; hadExisting: boolean }> = [];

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
        const bak = `${dest}.bak`;
        writeFileSync(temp, data);
        staged.push({ name, temp, dest, bak, hadExisting: existsSync(dest) });
      }

      for (const item of staged) {
        if (item.hadExisting) {
          rmSync(item.bak, { force: true });
          copyFileSync(item.dest, item.bak);
        }
        renameSync(item.temp, item.dest);
      }

      if (existsSync(this.paths.runtimeConfigFile)) {
        const validation = await this.core.validateConfig(this.paths.runtimeConfigFile);
        if (!validation.ok) {
          throw new Error(validation.output || 'Geo database validation failed');
        }
      }

      const now = Date.now();
      const meta = Object.fromEntries(GEO_ASSETS.map((name) => [name, { version: tag, updatedAt: now }]));
      writeFileAtomic(this.geoVersionsPath, JSON.stringify(meta, null, 2) + '\n');
      for (const item of staged) rmSync(item.bak, { force: true });

      const status = await this.core.getStatus(settings);
      if (status.running) {
        await this.core.reloadOrRestart(settings, false).catch(() => {});
      }
      return tag;
    } catch (error) {
      for (const item of staged) {
        rmSync(item.temp, { force: true });
        if (item.hadExisting && existsSync(item.bak)) {
          renameSync(item.bak, item.dest);
        }
      }
      throw new Error(`Geo update failed and was rolled back: ${(error as Error).message}`);
    }
  }
}
