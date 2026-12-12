import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const skipVendor = args.includes('--skip-vendor');
const pkg = JSON.parse(readFileSync(join(root, 'plugin-manifest/plugin.json'), 'utf8'));
const version = pkg.version || '1.0.0';
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const platform = process.platform;
const outDir = resolve(
  args.find((arg) => arg.startsWith('--out-dir='))?.slice('--out-dir='.length)
  || join(root, 'release')
);
const archiveBase = `clashtool-v${version}-${platform}-${arch}${skipVendor ? '-novendor' : ''}`;
const stagingRoot = join(outDir, `.staging-${process.pid}`);
const pluginDir = join(stagingRoot, 'clashtool');
const zipPath = join(outDir, `${archiveBase}.zip`);

const files = [
  ['packages/server/dist/server.mjs', 'dist/server.mjs'],
  ['packages/server/node_modules/@jitl/quickjs-singlefile-cjs-release-sync/LICENSE', 'licenses/quickjs.txt'],
  ['packages/daemon/dist/daemon.mjs', 'dist/daemon.mjs'],
  ['packages/ui/dist/index.html', 'dist/ui/index.html'],
  ['plugin-manifest/plugin.json', 'plugin.json'],
  ['plugin-manifest/mcp_config.json', 'mcp_config.json'],
  ['plugin-manifest/assets/logo.svg', 'assets/logo.svg']
];

if (!skipVendor) {
  for (const name of ['daemon-node.tar.gz', 'mihomo', 'mihomo-version.json', 'country.mmdb', 'geoip.dat', 'geosite.dat']) {
    const rel = join('vendor', name);
    files.push([rel, rel]);
  }
}

try {
  const artifacts = files.map(([input, output]) => {
    const source = join(root, input);
    const stat = statSync(source, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      throw new Error(`Missing artifact: ${input}. Run "pnpm prepare:assets && pnpm build" first.`);
    }
    return { source, output };
  });

  rmSync(stagingRoot, { recursive: true, force: true });
  mkdirSync(pluginDir, { recursive: true });

  for (const { source, output } of artifacts) {
    const dest = join(pluginDir, output);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest);
    if (output === 'vendor/mihomo') {
      chmodSync(dest, 0o755);
      if (process.platform === 'darwin') {
        try { execFileSync('codesign', ['--force', '--sign', '-', dest], { stdio: 'ignore' }); } catch {}
      }
    }
  }

  rmSync(zipPath, { force: true });
  execFileSync('zip', ['-r', '-q', zipPath, 'clashtool'], { cwd: stagingRoot });
  const zipSize = statSync(zipPath).size;
  console.log(`Packaged Clashtool plugin: ${zipPath} (${(zipSize / 1024 / 1024).toFixed(2)} MB)`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(stagingRoot, { recursive: true, force: true });
}
