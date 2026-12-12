import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const target = resolve(args.find((arg) => arg.startsWith('--target='))?.slice('--target='.length)
  || join(homedir(), '.gemini/config/plugins/clashtool'));
const files = [
  ['packages/server/dist/server.mjs', 'dist/server.mjs'],
  ['packages/server/node_modules/@jitl/quickjs-singlefile-cjs-release-sync/LICENSE', 'licenses/quickjs.txt'],
  ['packages/daemon/dist/daemon.mjs', 'dist/daemon.mjs'],
  ['packages/ui/dist/index.html', 'dist/ui/index.html'],
  ['plugin-manifest/plugin.json', 'plugin.json'],
  ['plugin-manifest/mcp_config.json', 'mcp_config.json'],
  ['plugin-manifest/assets/logo.svg', 'assets/logo.svg']
];

if (!args.includes('--skip-vendor')) {
  for (const name of ['daemon-node.tar.gz', 'mihomo', 'mihomo-version.json', 'country.mmdb', 'geoip.dat', 'geosite.dat']) {
    const path = join('vendor', name);
    files.push([path, path]);
  }
}

try {
  const artifacts = files.map(([input, output]) => {
    const source = join(root, input);
    const stat = statSync(source, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`Missing plugin artifact: ${input}`);
    return { source, output, size: stat.size };
  });
  for (const { source, output } of artifacts) {
    const destination = join(target, output);
    mkdirSync(dirname(destination), { recursive: true });
    const temp = `${destination}.tmp.${process.pid}`;
    try {
      copyFileSync(source, temp);
      if (output === 'vendor/mihomo') {
        chmodSync(temp, 0o755);
        if (process.platform === 'darwin') {
          try { execFileSync('codesign', ['--force', '--sign', '-', temp], { stdio: 'ignore' }); } catch {}
        }
      }
      renameSync(temp, destination);
    } catch (err) {
      rmSync(temp, { force: true });
      throw err;
    }
  }
  console.log(`Installed Clashtool to ${target}`);
  for (const { output, size } of artifacts) console.log(`${output} (${size} bytes)`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
