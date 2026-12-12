import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DAEMON_SOCKET_PATH, DAEMON_SUPPORT_DIR, LAUNCH_DAEMON_LABEL } from '@clashtool/shared';
import runtime from './runtime.json';
import { DAEMON_VERSION } from './index.js';

const execFileAsync = promisify(execFile);
const XML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export const LAUNCH_DAEMON_PLIST_PATH = `/Library/LaunchDaemons/${LAUNCH_DAEMON_LABEL}.plist`;

export interface DaemonInstallOptions {
  daemonScriptSource: string;
  mihomoBinarySource: string;
  allowedWorkDir: string;
  nodeArchive: string;
  ownerUid?: number;
  ownerGid?: number;
  supportDir?: string;
  socketPath?: string;
  plistPath?: string;
}

export interface DaemonUninstallOptions {
  supportDir?: string;
  socketPath?: string;
  plistPath?: string;
}

function xmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ENTITIES[char]!);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function generateLaunchDaemonPlist(
  nodePath: string,
  daemonScriptPath: string,
  supportDir: string,
  socketPath: string
): string {
  const str = (value: string) => `<string>${xmlEscape(value)}</string>`;
  const args = [
    nodePath,
    daemonScriptPath,
    `--support-dir=${supportDir}`,
    `--socket=${socketPath}`
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LAUNCH_DAEMON_LABEL)}
  <key>ProgramArguments</key>
  <array>${args.map(str).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key>${str(join(supportDir, 'logs', 'daemon.stdout.log'))}
  <key>StandardErrorPath</key>${str(join(supportDir, 'logs', 'daemon.stderr.log'))}
</dict>
</plist>
`;
}

function daemonNodeDigest(): string {
  const arch = process.arch;
  if (arch !== 'arm64' && arch !== 'x64') throw new Error('Unsupported daemon architecture');
  return runtime.sha256[arch];
}

export function generateInstallScript(options: DaemonInstallOptions): {
  script: string;
  plistContent: string;
  configJson: string;
  token: string;
} {
  const supportDir = options.supportDir ?? DAEMON_SUPPORT_DIR;
  const socketPath = options.socketPath ?? DAEMON_SOCKET_PATH;
  const plistPath = options.plistPath ?? LAUNCH_DAEMON_PLIST_PATH;
  const nodePath = join(supportDir, 'node');
  const nodeDigest = daemonNodeDigest();
  const ownerUid = options.ownerUid ?? process.getuid?.() ?? 501;
  const ownerGid = options.ownerGid ?? process.getgid?.() ?? 20;
  if (!Number.isSafeInteger(ownerUid) || ownerUid < 0 || !Number.isSafeInteger(ownerGid) || ownerGid < 0) {
    throw new Error('ownerUid and ownerGid must be non-negative integers');
  }
  for (const field of [supportDir, socketPath, plistPath, options.nodeArchive, options.allowedWorkDir, options.daemonScriptSource, options.mihomoBinarySource]) {
    if (/[\r\n\0]/.test(field)) {
      throw new Error('Daemon install paths must not contain newlines or NUL bytes');
    }
  }
  const installedDaemonScript = join(supportDir, 'daemon.mjs');
  const installedMihomo = join(supportDir, 'mihomo');
  const configPath = join(supportDir, 'daemon.json');
  const tokenPath = join(supportDir, 'token');
  const logsDir = join(supportDir, 'logs');
  const token = randomBytes(32).toString('hex');

  const plistContent = generateLaunchDaemonPlist(nodePath, installedDaemonScript, supportDir, socketPath);
  const configJson = JSON.stringify(
    {
      version: DAEMON_VERSION,
      ownerUid,
      ownerGid,
      allowedBinaries: [installedMihomo],
      allowedWorkDir: options.allowedWorkDir,
      requireRootBinaryOwner: true
    },
    null,
    2
  ) + '\n';

  const lines = [
    '#!/bin/sh',
    'set -eu',
    'umask 077',
    `SUPPORT=${shellQuote(supportDir)}`,
    '[ ! -L "$SUPPORT" ] || exit 1',
    '/bin/mkdir -p "$SUPPORT"',
    '[ "$(/usr/bin/stat -f %u "$SUPPORT")" = 0 ] || exit 1',
    '/bin/chmod 0755 "$SUPPORT"',
    'STAGE=$(/usr/bin/mktemp -d "$SUPPORT/install.XXXXXXXX")',
    `trap '/bin/rm -rf "$STAGE"' EXIT`,
    'TMP_NODE="$STAGE/node"',
    'TMP_DAEMON="$STAGE/daemon.mjs"',
    'TMP_MIHOMO="$STAGE/mihomo"',
    `/bin/cat ${shellQuote(options.nodeArchive)} > "$STAGE/node.tar.gz"`,
    `/bin/cat ${shellQuote(options.daemonScriptSource)} > "$TMP_DAEMON"`,
    `/bin/cat ${shellQuote(options.mihomoBinarySource)} > "$TMP_MIHOMO"`,
    'verify() {',
    '  hash=$(/usr/bin/shasum -a 256 < "$1")',
    '  [ "${hash%% *}" = "$2" ] || { echo "Invalid SHA256: $1" >&2; exit 1; }',
    '}',
    `verify "$STAGE/node.tar.gz" ${nodeDigest}`,
    `verify "$TMP_DAEMON" ${createHash('sha256').update(readFileSync(options.daemonScriptSource)).digest('hex')}`,
    `verify "$TMP_MIHOMO" ${createHash('sha256').update(readFileSync(options.mihomoBinarySource)).digest('hex')}`,
    `/usr/bin/tar -xOzf "$STAGE/node.tar.gz" node-v${runtime.version}-darwin-${process.arch}/bin/node > "$TMP_NODE"`,
    '/usr/sbin/chown root:wheel "$TMP_NODE" "$TMP_DAEMON" "$TMP_MIHOMO"',
    '/bin/chmod 0755 "$TMP_NODE" "$TMP_MIHOMO"',
    '/bin/chmod 0644 "$TMP_DAEMON"',
    '/usr/bin/codesign --force --sign - "$TMP_MIHOMO"',
    `[ ! -L ${shellQuote(logsDir)} ] || exit 1`,
    `/bin/mkdir -p ${shellQuote(logsDir)}`,
    `/bin/chmod 0750 ${shellQuote(logsDir)}`,
    `/bin/launchctl bootout system/${LAUNCH_DAEMON_LABEL} 2>/dev/null || true`,
    '/bin/sleep 0.3',
    `/bin/mv -f "$TMP_NODE" ${shellQuote(nodePath)}`,
    `/bin/mv -f "$TMP_DAEMON" ${shellQuote(installedDaemonScript)}`,
    `/bin/mv -f "$TMP_MIHOMO" ${shellQuote(installedMihomo)}`,
    `cat <<'__CT_CONFIG_EOF__' > ${shellQuote(configPath + '.tmp')}`,
    configJson.trimEnd(),
    '__CT_CONFIG_EOF__',
    `/usr/sbin/chown root:wheel ${shellQuote(configPath + '.tmp')}`,
    `/bin/chmod 0644 ${shellQuote(configPath + '.tmp')}`,
    `/bin/mv -f ${shellQuote(configPath + '.tmp')} ${shellQuote(configPath)}`,
    `(umask 077 && printf '%s\\n' ${shellQuote(token)} > ${shellQuote(tokenPath + '.tmp')})`,
    `/usr/sbin/chown ${ownerUid}:${ownerGid} ${shellQuote(tokenPath + '.tmp')}`,
    `/bin/chmod 0600 ${shellQuote(tokenPath + '.tmp')}`,
    `/bin/mv -f ${shellQuote(tokenPath + '.tmp')} ${shellQuote(tokenPath)}`,
    `cat <<'__CT_PLIST_EOF__' > ${shellQuote(plistPath + '.tmp')}`,
    plistContent.trimEnd(),
    '__CT_PLIST_EOF__',
    `/usr/sbin/chown root:wheel ${shellQuote(plistPath + '.tmp')}`,
    `/bin/chmod 0644 ${shellQuote(plistPath + '.tmp')}`,
    `/bin/mv -f ${shellQuote(plistPath + '.tmp')} ${shellQuote(plistPath)}`,
    `/bin/rm -f ${shellQuote(socketPath)}`,
    `/bin/launchctl enable system/${LAUNCH_DAEMON_LABEL} 2>/dev/null || true`,
    `/bin/launchctl bootstrap system ${shellQuote(plistPath)}`,
    `/bin/launchctl kickstart -k system/${LAUNCH_DAEMON_LABEL}`
  ];

  return { script: lines.join('\n') + '\n', plistContent, configJson, token };
}

export function generateUninstallScript(options: DaemonUninstallOptions = {}): string {
  const supportDir = options.supportDir ?? DAEMON_SUPPORT_DIR;
  const socketPath = options.socketPath ?? DAEMON_SOCKET_PATH;
  const plistPath = options.plistPath ?? LAUNCH_DAEMON_PLIST_PATH;
  return [
    '#!/bin/sh',
    'set -eu',
    `/bin/launchctl bootout system/${LAUNCH_DAEMON_LABEL} 2>/dev/null || true`,
    `/bin/rm -f ${shellQuote(plistPath)} ${shellQuote(socketPath)}`,
    `/bin/rm -rf ${shellQuote(supportDir)}`
  ].join('\n') + '\n';
}

async function runPrivilegedScript(
  scriptContent: string,
  execFn: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'clashtool-daemon-'));
  chmodSync(dir, 0o700);
  const scriptPath = join(dir, 'run.sh');
  try {
    writeFileSync(scriptPath, scriptContent, { mode: 0o700 });
    const hash = createHash('sha256').update(scriptContent).digest('hex');
    const command = [
      'set -eu',
      'tmp=$(/usr/bin/mktemp /private/tmp/clashtool.XXXXXXXX)',
      `trap '/bin/rm -f "$tmp"' EXIT`,
      `/bin/cat ${shellQuote(scriptPath)} > "$tmp"`,
      'actual=$(/usr/bin/shasum -a 256 < "$tmp")',
      `[ "\${actual%% *}" = "${hash}" ] || exit 1`,
      '/bin/sh "$tmp"'
    ].join('; ');
    const appleScript = `do shell script ${JSON.stringify(command)} with administrator privileges`;
    await execFn('/usr/bin/osascript', ['-e', appleScript]);
  } catch (error) {
    const err = error as Error & { stderr?: string; stdout?: string };
    const detail = (err.stderr || err.stdout || '').trim();
    throw new Error(detail || err.message || 'Administrator authorization failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function installPrivilegedDaemon(
  options: DaemonInstallOptions,
  execFn: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }> = (f, a) =>
    execFileAsync(f, a, { timeout: 60000 })
): Promise<void> {
  if (!existsSync(options.daemonScriptSource)) {
    throw new Error(`Missing daemon bundle: ${options.daemonScriptSource}`);
  }
  if (!existsSync(options.mihomoBinarySource)) {
    throw new Error(`Missing mihomo binary: ${options.mihomoBinarySource}`);
  }
  if (!existsSync(options.nodeArchive)) {
    throw new Error('Missing daemon Node archive. Install a complete plugin package or run pnpm prepare:assets.');
  }
  if (createHash('sha256').update(readFileSync(options.nodeArchive)).digest('hex') !== daemonNodeDigest()) {
    throw new Error('Invalid SHA256 for daemon Node archive. Check the plugin architecture and package integrity.');
  }
  const { script } = generateInstallScript(options);
  await runPrivilegedScript(script, execFn);
}

export async function uninstallPrivilegedDaemon(
  options: DaemonUninstallOptions = {},
  execFn: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }> = (f, a) =>
    execFileAsync(f, a, { timeout: 60000 })
): Promise<void> {
  const script = generateUninstallScript(options);
  await runPrivilegedScript(script, execFn);
}
