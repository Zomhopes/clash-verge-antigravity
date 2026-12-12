import { createHash } from 'node:crypto';
import { readFileSync, createWriteStream, renameSync, rmSync, existsSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const VENDOR_DIR = join(ROOT_DIR, 'vendor');

const MIHOMO_API = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest';
const GEO_ASSETS = [
  {
    name: 'country.mmdb',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/country.mmdb'
  },
  {
    name: 'geoip.dat',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/geoip.dat'
  },
  {
    name: 'geosite.dat',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/geosite.dat'
  }
];

async function fetchOrThrow(url) {
  const headers = {
    'User-Agent': 'clashtool-builder/1.0'
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && url.startsWith('https://api.github.com/')) {
    headers.Authorization = `Bearer ${token}`;
    headers.Accept = 'application/vnd.github+json';
  }
  const res = await fetch(url, {
    headers,
    redirect: 'follow'
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  return res;
}

async function downloadFile(url, destPath, gunzip = false, sha256) {
  if (gunzip && !sha256) throw new Error('Missing Mihomo SHA256');
  const res = await fetchOrThrow(url);
  if (!res.body) throw new Error(`Empty body for ${url}`);
  const nodeStream = Readable.fromWeb(res.body);
  const temp = `${destPath}.${process.pid}.tmp`;
  try {
    const output = createWriteStream(temp, { flags: 'wx' });
    const hash = createHash('sha256');
    if (sha256) nodeStream.on('data', chunk => hash.update(chunk));
    if (gunzip) await pipeline(nodeStream, createGunzip(), output);
    else await pipeline(nodeStream, output);
    if (sha256 && hash.digest('hex') !== sha256) throw new Error(`SHA256 mismatch for ${url}`);
    renameSync(temp, destPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

async function ensureMihomo(force) {
  const targetPath = join(VENDOR_DIR, 'mihomo');
  const metaPath = join(VENDOR_DIR, 'mihomo-version.json');
  if (!force && existsSync(targetPath) && existsSync(metaPath)) {
    console.log('[prepare-assets] mihomo already exists, skipping.');
    return;
  }
  console.log('[prepare-assets] Fetching latest MetaCubeX/mihomo release metadata...');
  const release = await (await fetchOrThrow(MIHOMO_API)).json();
  const tag = release.tag_name;
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const expectedPrefix = `mihomo-darwin-${arch}-`;
  const asset = (release.assets || []).find(
    (a) =>
      a.name.startsWith(expectedPrefix) &&
      a.name.endsWith('.gz') &&
      !a.name.includes('go120') &&
      !a.name.includes('compatible')
  );
  if (!asset) {
    throw new Error(`Could not find darwin-${arch} asset in release ${tag}`);
  }
  console.log(`[prepare-assets] Downloading ${asset.name} (${tag})...`);
  const sha256 = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest ?? '')?.[1]?.toLowerCase();
  await downloadFile(asset.browser_download_url, targetPath, true, sha256);
  chmodSync(targetPath, 0o755);
  writeFileSync(
    metaPath,
    JSON.stringify({ version: tag, assetName: asset.name, downloadedAt: Date.now() }, null, 2)
  );
  console.log(`[prepare-assets] Installed mihomo ${tag} -> ${targetPath}`);
}

async function ensureGeo(force) {
  for (const item of GEO_ASSETS) {
    const destPath = join(VENDOR_DIR, item.name);
    if (!force && existsSync(destPath)) {
      console.log(`[prepare-assets] ${item.name} already exists, skipping.`);
      continue;
    }
    console.log(`[prepare-assets] Downloading ${item.name}...`);
    await downloadFile(item.url, destPath, false);
    console.log(`[prepare-assets] Installed ${item.name} -> ${destPath}`);
  }
}

async function ensureDaemonNode(force) {
  const { version, sha256 } = JSON.parse(readFileSync(join(ROOT_DIR, 'packages/daemon/src/runtime.json'), 'utf8'));
  const expected = sha256[process.arch];
  if (!expected) throw new Error(`Unsupported architecture: ${process.arch}`);
  const dest = join(VENDOR_DIR, 'daemon-node.tar.gz');
  if (!force && existsSync(dest) && createHash('sha256').update(readFileSync(dest)).digest('hex') === expected) return;
  console.log(`[prepare-assets] Downloading Node v${version} for LaunchDaemon...`);
  await downloadFile(`https://nodejs.org/dist/v${version}/node-v${version}-darwin-${process.arch}.tar.gz`, dest, false, expected);
}

async function main() {
  const force = process.argv.includes('--force');
  mkdirSync(VENDOR_DIR, { recursive: true });
  await ensureMihomo(force);
  await ensureGeo(force);
  await ensureDaemonNode(force);
  console.log('[prepare-assets] All vendor assets ready.');
}

main().catch((err) => {
  console.error('[prepare-assets] Failed:', err);
  process.exit(1);
});
