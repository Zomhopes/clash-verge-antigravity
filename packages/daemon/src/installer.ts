import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DAEMON_SOCKET_PATH, DAEMON_SUPPORT_DIR, LAUNCH_DAEMON_LABEL } from '@clash-verge/shared';
import { DAEMON_VERSION } from './index.js';

const execFileAsync = promisify(execFile);
const XML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export const LAUNCH_DAEMON_PLIST_PATH = `/Library/LaunchDaemons/${LAUNCH_DAEMON_LABEL}.plist`;

export interface DaemonInstallOptions {
  daemonScriptSource: string;
  mihomoBinarySource: string;
  allowedWorkDir: string;
  nodePath?: string;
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

export function generateInstallScript(options: DaemonInstallOptions): {
  script: string;
  plistContent: string;
  configJson: string;
  token: string;
} {
  const supportDir = options.supportDir ?? DAEMON_SUPPORT_DIR;
  const socketPath = options.socketPath ?? DAEMON_SOCKET_PATH;
  const plistPath = options.plistPath ?? LAUNCH_DAEMON_PLIST_PATH;
  const nodePath = options.nodePath ?? process.execPath;
  const ownerUid = options.ownerUid ?? process.getuid?.() ?? 501;
  const ownerGid = options.ownerGid ?? process.getgid?.() ?? 20;
  if (!Number.isSafeInteger(ownerUid) || ownerUid < 0 || !Number.isSafeInteger(ownerGid) || ownerGid < 0) {
    throw new Error('ownerUid and ownerGid must be non-negative integers');
  }
  for (const field of [supportDir, socketPath, plistPath, nodePath, options.allowedWorkDir, options.daemonScriptSource, options.mihomoBinarySource]) {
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
    `/bin/launchctl bootout system/${LAUNCH_DAEMON_LABEL} 2>/dev/null || true`,
    '/bin/sleep 0.3',
    `/bin/mkdir -p ${shellQuote(supportDir)} ${shellQuote(logsDir)}`,
    `/usr/sbin/chown root:wheel ${shellQuote(supportDir)} ${shellQuote(logsDir)}`,
    `/bin/chmod 0755 ${shellQuote(supportDir)}`,
    `/bin/chmod 0750 ${shellQuote(logsDir)}`,
    `TMP_DAEMON=${shellQuote(installedDaemonScript + '.tmp')}`,
    `/bin/cp ${shellQuote(options.daemonScriptSource)} "$TMP_DAEMON"`,
    '/usr/sbin/chown root:wheel "$TMP_DAEMON"',
    '/bin/chmod 0644 "$TMP_DAEMON"',
    `/bin/mv -f "$TMP_DAEMON" ${shellQuote(installedDaemonScript)}`,
    `TMP_MIHOMO=${shellQuote(installedMihomo + '.tmp')}`,
    `/bin/cp ${shellQuote(options.mihomoBinarySource)} "$TMP_MIHOMO"`,
    '/usr/sbin/chown root:wheel "$TMP_MIHOMO"',
    '/bin/chmod 0755 "$TMP_MIHOMO"',
    '/usr/bin/codesign --force --sign - "$TMP_MIHOMO" >/dev/null 2>&1 || true',
    `/bin/mv -f "$TMP_MIHOMO" ${shellQuote(installedMihomo)}`,
    `cat <<'__CV_CONFIG_EOF__' > ${shellQuote(configPath + '.tmp')}`,
    configJson.trimEnd(),
    '__CV_CONFIG_EOF__',
    `/usr/sbin/chown root:wheel ${shellQuote(configPath + '.tmp')}`,
    `/bin/chmod 0644 ${shellQuote(configPath + '.tmp')}`,
    `/bin/mv -f ${shellQuote(configPath + '.tmp')} ${shellQuote(configPath)}`,
    `(umask 077 && printf '%s\\n' ${shellQuote(token)} > ${shellQuote(tokenPath + '.tmp')})`,
    `/usr/sbin/chown ${ownerUid}:${ownerGid} ${shellQuote(tokenPath + '.tmp')}`,
    `/bin/chmod 0600 ${shellQuote(tokenPath + '.tmp')}`,
    `/bin/mv -f ${shellQuote(tokenPath + '.tmp')} ${shellQuote(tokenPath)}`,
    `cat <<'__CV_PLIST_EOF__' > ${shellQuote(plistPath + '.tmp')}`,
    plistContent.trimEnd(),
    '__CV_PLIST_EOF__',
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
  const dir = mkdtempSync(join(tmpdir(), 'clash-verge-daemon-'));
  chmodSync(dir, 0o700);
  const scriptPath = join(dir, 'run.sh');
  try {
    writeFileSync(scriptPath, scriptContent, { mode: 0o700 });
    const command = `/bin/sh ${shellQuote(scriptPath)}`;
    const appleScript = `do shell script ${JSON.stringify(command)} with administrator privileges`;
    await execFn('osascript', ['-e', appleScript]);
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
