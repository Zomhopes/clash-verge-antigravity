import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, existsSync, openSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  DAEMON_SOCKET_PATH,
  DAEMON_SUPPORT_DIR,
  LAUNCH_AGENT_LABEL,
  type CoreHostingMode,
  type CoreStatus,
  type Settings
} from '@clash-verge/shared';
import { stringify } from 'yaml';
import { controllerAddress, MihomoApiClient } from './mihomo-api.js';
import { ensureAppDirs, ensureGeoAssets, GEO_ASSETS, resolveActiveMihomoBinary, type AppPaths } from './paths.js';
import { PluginStore, writeFileAtomic } from './store.js';

function isTcpPortListening(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: host === '0.0.0.0' ? '127.0.0.1' : host, port });
    let settled = false;
    const done = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export interface LaunchCtlExecutor {
  (args: string[]): Promise<{ stdout: string }>;
}

export interface DaemonDelegate {
  start(settings: Settings, binaryPath: string, workDir: string, configPath: string): Promise<number>;
  stop(): Promise<void>;
  getPid(): Promise<number | undefined>;
  isRunning?(): Promise<boolean>;
}

const exec = promisify(execFile);
const xmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export function generateLaunchAgentPlist(
  binaryPath: string, workDir: string, configPath: string, programArgs?: string[]
): string {
  const string = (value: string) => `<string>${value.replace(/[&<>"']/g, (char) => xmlEntities[char]!)}</string>`;
  const args = programArgs ?? [binaryPath, '-d', workDir, '-f', configPath];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(LAUNCH_AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>${args.map(string).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key>${string(join(workDir, 'mihomo.stdout.log'))}
  <key>StandardErrorPath</key>${string(join(workDir, 'mihomo.stderr.log'))}
</dict>
</plist>
`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function generateLaunchAgentRunner(binaryPath: string, workDir: string, configPath: string, settings: Settings): string {
  const tokenFile = shellQuote(join(DAEMON_SUPPORT_DIR, 'token'));
  const socketFile = shellQuote(DAEMON_SOCKET_PATH);
  const startPayload = shellQuote(JSON.stringify({ workDir, configPath }));
  const lines = ['#!/bin/sh'];
  if (settings.sysProxy.enable) {
    const host = settings.sysProxy.host || '127.0.0.1';
    const hostQuoted = shellQuote(host);
    const portQuoted = shellQuote(String(settings.mixedPort));
    const bypass = settings.sysProxy.bypass.length
      ? settings.sysProxy.bypass.map(shellQuote).join(' ')
      : "'Empty'";
    const bypassJson = JSON.stringify(settings.sysProxy.bypass);
    lines.push(
      'DEV=$(/sbin/route -n get default 2>/dev/null | /usr/bin/awk \'/interface:/{print $2; exit}\')',
      'SVC=""',
      'if [ -n "$DEV" ]; then',
      '  SVC=$(/usr/sbin/networksetup -listallhardwareports 2>/dev/null | /usr/bin/awk -v d="$DEV" \'/^Hardware Port:/{p=substr($0,16)} /^Device:/{if($2==d){print p; exit}}\')',
      'fi',
      'if [ -z "$SVC" ]; then SVC="Wi-Fi"; fi',
      `if [ -S ${socketFile} ] && [ -r ${tokenFile} ]; then`,
      `  TOKEN=$(/bin/cat ${tokenFile} | /usr/bin/tr -d '\\r\\n')`,
      '  SVC_ESC=$(printf \'%s\' "$SVC" | /usr/bin/sed \'s/\\\\/\\\\\\\\/g; s/"/\\\\"/g\')',
      `  PAYLOAD=$(printf '{"enable":true,"service":"%s","host":"%s","port":%d,"bypass":%s}' "$SVC_ESC" ${shellQuote(host)} ${settings.mixedPort} ${shellQuote(bypassJson)})`,
      `  /usr/bin/curl -fsS --max-time 3 --unix-socket ${socketFile} -H "x-clash-daemon-token: $TOKEN" -H "content-type: application/json" -X POST http://localhost/sysproxy -d "$PAYLOAD" >/dev/null 2>&1 || true`,
      'else',
      `  /usr/sbin/networksetup -setwebproxy "$SVC" ${hostQuoted} ${portQuoted} 2>/dev/null || true`,
      '  /usr/sbin/networksetup -setwebproxystate "$SVC" on 2>/dev/null || true',
      `  /usr/sbin/networksetup -setsecurewebproxy "$SVC" ${hostQuoted} ${portQuoted} 2>/dev/null || true`,
      '  /usr/sbin/networksetup -setsecurewebproxystate "$SVC" on 2>/dev/null || true',
      `  /usr/sbin/networksetup -setsocksfirewallproxy "$SVC" ${hostQuoted} ${portQuoted} 2>/dev/null || true`,
      '  /usr/sbin/networksetup -setsocksfirewallproxystate "$SVC" on 2>/dev/null || true',
      `  /usr/sbin/networksetup -setproxybypassdomains "$SVC" ${bypass} 2>/dev/null || true`,
      'fi'
    );
  }
  lines.push(
    `if [ -S ${socketFile} ] && [ -r ${tokenFile} ]; then`,
    `  TOKEN=$(/bin/cat ${tokenFile} | /usr/bin/tr -d '\\r\\n')`,
    `  STATUS=$(/usr/bin/curl -fsS --max-time 3 --unix-socket ${socketFile} -H "x-clash-daemon-token: $TOKEN" http://localhost/status 2>/dev/null || true)`,
    '  case "$STATUS" in',
    '    *\'"mihomoRunning":true\'*) exit 0 ;;',
    '  esac',
    `  if /usr/bin/curl -fsS --max-time 5 --unix-socket ${socketFile} -H "x-clash-daemon-token: $TOKEN" -H "content-type: application/json" -X POST http://localhost/start -d ${startPayload} >/dev/null 2>&1; then`,
    '    exit 0',
    '  fi',
    'fi',
    `exec ${shellQuote(binaryPath)} -d ${shellQuote(workDir)} -f ${shellQuote(configPath)}`
  );
  return lines.join('\n') + '\n';
}

function signal(pid: number, value: NodeJS.Signals | 0): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

export class CoreManager {
  private readonly store: PluginStore;
  private readonly launchctl: LaunchCtlExecutor;
  private readonly daemonDelegate?: DaemonDelegate;
  private readonly domain = `gui/${process.getuid?.() ?? 0}`;
  private readonly service = `${this.domain}/${LAUNCH_AGENT_LABEL}`;
  private child?: ChildProcess;
  private settings?: Settings;
  private pending = Promise.resolve();

  constructor(private readonly paths: AppPaths, options?: {
    launchctl?: LaunchCtlExecutor;
    daemonDelegate?: DaemonDelegate;
  }) {
    this.store = new PluginStore(paths);
    this.launchctl = options?.launchctl ?? ((args) => exec('launchctl', args, { timeout: 5000 }));
    this.daemonDelegate = options?.daemonDelegate;
  }

  syncLaunchAgentRunner(settings: Settings): string {
    const runnerPath = join(this.paths.mihomoWorkDir, 'launch-agent.sh');
    const binaryPath = resolveActiveMihomoBinary(this.paths);
    writeFileAtomic(runnerPath, generateLaunchAgentRunner(binaryPath, this.paths.mihomoWorkDir, this.paths.runtimeConfigFile, settings));
    chmodSync(runnerPath, 0o755);
    return runnerPath;
  }

  generateLaunchAgentPlist(binaryPath: string, workDir: string, configPath: string, programArgs?: string[]): string {
    return generateLaunchAgentPlist(binaryPath, workDir, configPath, programArgs);
  }

  async validateConfig(configPath: string): Promise<{ ok: boolean; output: string }> {
    ensureAppDirs(this.paths);
    ensureGeoAssets(this.paths);
    try {
      const { stdout, stderr } = await exec(resolveActiveMihomoBinary(this.paths),
        ['-d', this.paths.mihomoWorkDir, '-t', '-f', configPath], { timeout: 10000, killSignal: 'SIGKILL' });
      return { ok: true, output: stdout + stderr };
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      return { ok: false, output: [failure.stdout, failure.stderr].filter(Boolean).join('') || failure.message };
    }
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.pending.then(action);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private async resolveDesiredMode(settings: Settings): Promise<CoreHostingMode> {
    if (this.daemonDelegate) {
      if (settings.tun.enable) return 'launch_daemon';
      if (this.daemonDelegate.isRunning && await this.daemonDelegate.isRunning()) return 'launch_daemon';
    }
    return settings.silentDaemon ? 'launch_agent' : 'embedded';
  }

  private api(settings: Settings): MihomoApiClient {
    return new MihomoApiClient(() => ({
      host: settings.controllerHost, port: settings.controllerPort, secret: settings.controllerSecret
    }));
  }

  private async agentStatus(): Promise<{ loaded: boolean; pid?: number; exitReason?: string }> {
    try {
      const { stdout } = await this.launchctl(['print', this.service]);
      const pid = /^\s*pid\s*=\s*(\d+)/m.exec(stdout)?.[1];
      const exitReason = /^\s*last exit reason\s*=\s*(.+)$/m.exec(stdout)?.[1]?.trim();
      return { loaded: true, pid: pid ? Number(pid) : undefined, exitReason };
    } catch {
      return { loaded: false };
    }
  }

  private async embeddedPid(settings?: Settings, knownVersion?: string): Promise<number | undefined> {
    if (this.child?.pid) return this.child.pid;
    const lock = this.store.readLock();
    if (lock?.hostingMode !== 'embedded' || !signal(lock.pid, 0)) return undefined;
    try {
      const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(lock.pid), '-o', 'command='], { timeout: 1000 });
      return stdout.trim() === `${lock.binaryPath} -d ${this.paths.mihomoWorkDir} -f ${this.paths.runtimeConfigFile}`
        ? lock.pid : undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code === 'EPERM' || code === 'EACCES') && settings
        && lock.controllerUrl === `http://${controllerAddress(settings.controllerHost, settings.controllerPort)}`
        && (knownVersion ?? await this.version(settings))) return lock.pid;
      return undefined;
    }
  }

  private async version(settings: Settings, timeoutMs = 1000): Promise<string> {
    try {
      return (await this.api(settings).getVersion(timeoutMs)).version || '';
    } catch {
      return '';
    }
  }

  async getStatus(settings: Settings): Promise<CoreStatus> {
    const [version, agent, daemon, proxyListening] = await Promise.all([
      this.version(settings, 1000),
      this.agentStatus(),
      this.daemonDelegate?.getPid(),
      isTcpPortListening('127.0.0.1', settings.mixedPort, 300)
    ]);
    const embedded = await this.embeddedPid(settings, version);
    const lock = this.store.readLock();
    const controllerUrl = `http://${controllerAddress(settings.controllerHost, settings.controllerPort)}`;
    const hostingMode = daemon ? 'launch_daemon' : agent.loaded ? 'launch_agent'
      : embedded ? 'embedded' : await this.resolveDesiredMode(settings);
    const pid = daemon ?? (agent.loaded ? agent.pid : embedded);
    const portWarning = version && !proxyListening
      ? `Proxy port ${settings.mixedPort} is not listening (port conflict — close conflicting proxy app or change Mixed Port in Settings)`
      : undefined;
    return {
      running: !!version, hostingMode, version, pid, controllerUrl, mixedPort: settings.mixedPort,
      uptimeSec: version && pid && lock?.pid === pid && lock.controllerUrl === controllerUrl
        ? Math.max(0, Math.floor((Date.now() - lock.startedAt) / 1000)) : undefined,
      ...(portWarning ? { lastError: portWarning } : {}),
      launchAgentInstalled: existsSync(this.paths.launchAgentPlist),
      launchAgentLoaded: agent.loaded,
      geoReady: GEO_ASSETS.every((name) => existsSync(join(this.paths.mihomoWorkDir, name)))
    };
  }

  ensureRunning(settings: Settings): Promise<CoreStatus> {
    return this.serialize(() => this.start(settings));
  }

  private async start(settings: Settings, explicitMode?: CoreHostingMode): Promise<CoreStatus> {
    const mode = explicitMode ?? await this.resolveDesiredMode(settings);
    ensureAppDirs(this.paths);
    ensureGeoAssets(this.paths);
    const configPath = this.paths.runtimeConfigFile;
    const binaryPath = resolveActiveMihomoBinary(this.paths);
    if (!existsSync(configPath)) {
      writeFileAtomic(configPath, stringify({
        'mixed-port': settings.mixedPort,
        'external-controller': controllerAddress(settings.controllerHost, settings.controllerPort),
        secret: settings.controllerSecret,
        mode: settings.mode,
        'log-level': settings.logLevel,
        proxies: [], 'proxy-groups': [], rules: ['MATCH,DIRECT']
      }));
    }
    const existing = await this.getStatus(settings);
    const lock = this.store.readLock();
    if (existing.running && existing.pid && existing.hostingMode === mode
      && !existing.lastError && (!lock || lock.controllerUrl === existing.controllerUrl)) {
      this.store.writeLock({
        pid: existing.pid, hostingMode: mode, controllerUrl: existing.controllerUrl,
        mixedPort: settings.mixedPort, startedAt: lock?.pid === existing.pid ? lock.startedAt : Date.now(),
        binaryPath: lock?.pid === existing.pid ? lock.binaryPath : binaryPath
      });
      this.settings = settings;
      return existing;
    }
    await this.stopManaged(true, this.settings ?? settings);
    this.settings = settings;
    if (await this.version(settings, 500)) {
      return { ...await this.getStatus(settings), lastError: `Mihomo controller port ${settings.controllerPort} is already in use` };
    }
    if (await isTcpPortListening('127.0.0.1', settings.mixedPort, 300)) {
      return {
        ...await this.getStatus(settings),
        lastError: `Mixed port ${settings.mixedPort} is already in use by another app (e.g. standalone Clash Verge). Close it or change Mixed Port in Settings.`
      };
    }
    try {
      let pid: number | undefined;
      if (mode === 'launch_agent') {
        const runnerPath = this.syncLaunchAgentRunner(settings);
        writeFileAtomic(this.paths.launchAgentPlist, this.generateLaunchAgentPlist(
          binaryPath, this.paths.mihomoWorkDir, configPath, ['/bin/sh', runnerPath]
        ));
        let lastBootstrapErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await this.launchctl(['bootstrap', this.domain, this.paths.launchAgentPlist]);
            lastBootstrapErr = undefined;
            break;
          } catch (err) {
            lastBootstrapErr = err;
            await this.launchctl(['bootout', this.service]).catch(() => {});
            await delay(250);
          }
        }
        if (lastBootstrapErr) throw lastBootstrapErr;
      } else if (mode === 'launch_daemon') {
        if (settings.silentDaemon) {
          const runnerPath = this.syncLaunchAgentRunner(settings);
          writeFileAtomic(this.paths.launchAgentPlist, this.generateLaunchAgentPlist(
            binaryPath, this.paths.mihomoWorkDir, configPath, ['/bin/sh', runnerPath]
          ));
        }
        pid = await this.daemonDelegate!.start(settings, binaryPath, this.paths.mihomoWorkDir, configPath);
      } else {
        pid = await this.startEmbedded(binaryPath, configPath);
      }
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (mode === 'embedded' && !this.child) throw new Error('Mihomo exited during startup');
        const remaining = Math.max(200, deadline - Date.now());
        const version = await this.version(settings, Math.min(1000, remaining));
        if (version) {
          pid ??= (await this.agentStatus()).pid;
          if (mode !== 'embedded' || this.child) {
            this.store.writeLock({
              pid: pid ?? 0, hostingMode: mode, controllerUrl: existing.controllerUrl,
              mixedPort: settings.mixedPort, startedAt: Date.now(), binaryPath
            });
            return this.getStatus(settings);
          }
        }
        if (mode === 'launch_agent') {
          const agent = await this.agentStatus();
          if (agent.exitReason && /CODESIGNING/i.test(agent.exitReason)) {
            throw new Error(`macOS killed mihomo with ${agent.exitReason}; reinstall or ad-hoc sign the binary`);
          }
        }
        await delay(150);
      }
      throw new Error('Mihomo controller did not become ready within 8000 ms');
    } catch (error) {
      await this.stopManaged(true);
      return { ...await this.getStatus(settings), lastError: (error as Error).message };
    }
  }

  private async startEmbedded(binaryPath: string, configPath: string): Promise<number> {
    const out = openSync(this.paths.mihomoStdoutLog, 'a');
    let err: number | undefined;
    try {
      err = openSync(this.paths.mihomoStderrLog, 'a');
      const child = spawn(binaryPath, ['-d', this.paths.mihomoWorkDir, '-f', configPath], {
        detached: false, stdio: ['ignore', out, err]
      });
      this.child = child;
      child.once('close', () => {
        if (this.child === child) this.child = undefined;
      });
      return await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', () => resolve(child.pid!));
      });
    } finally {
      closeSync(out);
      if (err !== undefined) closeSync(err);
    }
  }

  private async stopEmbedded(settings = this.settings): Promise<void> {
    const pid = await this.embeddedPid(settings);
    if (!pid) return;
    signal(pid, 'SIGTERM');
    for (const sig of ['SIGKILL', null] as const) {
      const deadline = Date.now() + 2000;
      while (signal(pid, 0) && Date.now() < deadline) await delay(25);
      if (!signal(pid, 0)) return;
      if (sig) signal(pid, sig);
    }
    throw new Error(`Mihomo process ${pid} did not exit`);
  }

  private async stopManaged(unloadLaunchAgent: boolean, settings = this.settings): Promise<void> {
    await this.stopEmbedded(settings);
    if (unloadLaunchAgent) {
      const agent = await this.agentStatus();
      if (agent.loaded) {
        await this.launchctl(['bootout', this.service]).catch(() => {});
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          const alive = agent.pid ? signal(agent.pid, 0) : false;
          const status = await this.agentStatus();
          if (!alive && !status.loaded) break;
          await delay(50);
        }
      }
    }
    if (await this.daemonDelegate?.getPid()) {
      await this.daemonDelegate?.stop();
      if (settings) {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const [ctlUp, proxyUp] = await Promise.all([
            this.version(settings, 200),
            isTcpPortListening('127.0.0.1', settings.mixedPort, 200)
          ]);
          if (!ctlUp && !proxyUp) break;
          await delay(50);
        }
      }
    }
    this.store.clearLock();
  }

  stop(options?: { unloadLaunchAgent?: boolean }): Promise<CoreStatus> {
    return this.serialize(async () => {
      await this.stopManaged(options?.unloadLaunchAgent ?? false);
      return this.getStatus(this.settings ?? this.store.loadSettings());
    });
  }

  restart(settings: Settings): Promise<CoreStatus> {
    return this.serialize(async () => {
      await this.stopManaged(true);
      return this.start(settings);
    });
  }

  setSilentDaemon(enabled: boolean, settings: Settings): Promise<CoreStatus> {
    return this.serialize(async () => {
      const next = { ...settings, silentDaemon: enabled };
      const targetMode = await this.resolveDesiredMode(next);
      if (!enabled) {
        if (targetMode !== 'launch_daemon') await this.stopManaged(true, next);
        rmSync(this.paths.launchAgentPlist, { force: true });
      }
      if (targetMode === 'launch_daemon' && enabled) {
        const runnerPath = this.syncLaunchAgentRunner(next);
        writeFileAtomic(this.paths.launchAgentPlist, this.generateLaunchAgentPlist(
          resolveActiveMihomoBinary(this.paths), this.paths.mihomoWorkDir, this.paths.runtimeConfigFile, ['/bin/sh', runnerPath]
        ));
      }
      return this.start(next, targetMode);
    });
  }

  reloadOrRestart(settings: Settings, controllerChanged: boolean): Promise<CoreStatus> {
    return this.serialize(async () => {
      const [status, targetMode] = await Promise.all([this.getStatus(settings), this.resolveDesiredMode(settings)]);
      if (!controllerChanged && status.running && status.hostingMode === targetMode) {
        await this.api(settings).reloadConfig(this.paths.runtimeConfigFile, true);
        this.settings = settings;
        return this.getStatus(settings);
      }
      await this.stopManaged(true, this.settings ?? settings);
      return this.start(settings, targetMode);
    });
  }

  async dispose(stopOnExit: boolean): Promise<void> {
    await this.serialize(async () => {
      if (this.child || (stopOnExit && this.store.readLock()?.hostingMode === 'embedded')) {
        await this.stopEmbedded();
        if (this.store.readLock()?.hostingMode === 'embedded') this.store.clearLock();
      }
    });
  }
}
