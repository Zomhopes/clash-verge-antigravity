import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  DAEMON_SOCKET_PATH,
  DAEMON_SUPPORT_DIR,
  LAUNCH_DAEMON_LABEL,
  type DaemonServiceStatus,
  type Settings
} from '@clashtool/shared';
import type { DaemonDelegate } from './core-manager.js';
import { ensureAppDirs, resolveActiveMihomoBinary, type AppPaths } from './paths.js';
import type { SysProxyDaemonDelegate, SysProxyDaemonPayload } from './sysproxy.js';

const execFileAsync = promisify(execFile);

export interface DaemonClientOptions {
  socketPath?: string;
  supportDir?: string;
  tokenPath?: string;
  plistPath?: string;
  passBinaryPath?: boolean;
  runDaemonCli?: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
}

interface DaemonStatusWire {
  installed?: boolean;
  running?: boolean;
  socketPath?: string;
  version?: string;
  mihomoRunning?: boolean;
  mihomoPid?: number;
  binaryPath?: string;
}

export class DaemonClient implements DaemonDelegate, SysProxyDaemonDelegate {
  readonly socketPath: string;
  readonly supportDir: string;
  readonly tokenPath: string;
  readonly plistPath: string;
  private readonly passBinaryPath: boolean;
  private readonly runDaemonCli?: (args: string[]) => Promise<{ stdout: string; stderr: string }>;

  constructor(private readonly paths: AppPaths, options: DaemonClientOptions = {}) {
    this.socketPath = options.socketPath ?? DAEMON_SOCKET_PATH;
    this.supportDir = options.supportDir ?? DAEMON_SUPPORT_DIR;
    this.tokenPath = options.tokenPath ?? join(this.supportDir, 'token');
    this.plistPath = options.plistPath ?? `/Library/LaunchDaemons/${LAUNCH_DAEMON_LABEL}.plist`;
    this.passBinaryPath = options.passBinaryPath ?? false;
    this.runDaemonCli = options.runDaemonCli;
  }

  private readToken(): string | null {
    try {
      const token = readFileSync(this.tokenPath, 'utf8').trim();
      return token || null;
    } catch {
      return null;
    }
  }

  private resolveDaemonBundle(): string {
    const candidates = [
      join(this.paths.pluginRoot, 'dist/daemon.mjs'),
      join(this.paths.pluginRoot, 'packages/daemon/dist/daemon.mjs')
    ];
    const found = candidates.find((candidate) => existsSync(candidate));
    if (!found) {
      throw new Error('Daemon bundle (dist/daemon.mjs) is missing. Run pnpm build first.');
    }
    return found;
  }

  private request<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 5000): Promise<T> {
    const token = this.readToken();
    if (!token) {
      return Promise.reject(new Error('Privileged service token is missing. Install the service first.'));
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<T>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          path,
          method,
          headers: {
            'x-clash-daemon-token': token,
            ...(payload !== undefined
              ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
              : {})
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.once('error', reject);
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(raw) as Record<string, unknown>;
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
            } catch {
              reject(new Error('Invalid privileged daemon response'));
              return;
            }
            const status = res.statusCode ?? 500;
            if (status >= 200 && status < 300) {
              resolve(parsed as T);
            } else {
              reject(new Error(typeof parsed.error === 'string' ? parsed.error : `Daemon HTTP ${status}`));
            }
          });
        }
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('Privileged daemon request timed out'));
      });
      req.once('error', (error) => reject(error));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async getStatus(): Promise<DaemonServiceStatus> {
    const installed = existsSync(this.plistPath) || existsSync(this.tokenPath);
    if (!existsSync(this.socketPath)) {
      return { installed, running: false, socketPath: this.socketPath };
    }
    try {
      const res = await this.request<DaemonStatusWire>('GET', '/status', undefined, 1500);
      return {
        installed: true,
        running: Boolean(res.running),
        socketPath: this.socketPath,
        version: res.version,
        mihomoRunning: Boolean(res.mihomoRunning),
        mihomoPid: res.mihomoPid
      };
    } catch (error) {
      return {
        installed,
        running: false,
        socketPath: this.socketPath,
        error: installed ? (error as Error).message : undefined
      };
    }
  }

  isWorkDirAllowed(workDir = this.paths.mihomoWorkDir): boolean {
    const configPath = join(this.supportDir, 'daemon.json');
    if (!existsSync(configPath)) return true;
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as { allowedWorkDir?: string };
      if (!parsed.allowedWorkDir) return true;
      const realAllowed = existsSync(parsed.allowedWorkDir) ? realpathSync(parsed.allowedWorkDir) : resolve(parsed.allowedWorkDir);
      const realTarget = existsSync(workDir) ? realpathSync(workDir) : resolve(workDir);
      const rel = relative(realAllowed, realTarget);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    } catch {
      return false;
    }
  }

  async isRunning(): Promise<boolean> {
    if (!this.isWorkDirAllowed(this.paths.mihomoWorkDir)) return false;
    return (await this.getStatus()).running;
  }

  async getPid(): Promise<number | undefined> {
    if (!this.isWorkDirAllowed(this.paths.mihomoWorkDir)) return undefined;
    const status = await this.getStatus();
    return status.running && status.mihomoRunning ? status.mihomoPid : undefined;
  }

  async start(_settings: Settings, binaryPath: string, workDir: string, configPath: string): Promise<number> {
    if (!this.isWorkDirAllowed(workDir)) {
      throw new Error('Privileged service is bound to a different data directory. Reinstall it in Settings -> TUN & Service.');
    }
    const status = await this.getStatus();
    if (!status.running) {
      throw new Error('Privileged service is not running. Install it in Settings -> TUN & Service first.');
    }
    const payload: Record<string, unknown> = { workDir, configPath };
    if (this.passBinaryPath) payload.binaryPath = binaryPath;
    const res = await this.request<{ pid: number }>('POST', '/start', payload, 8000);
    return res.pid;
  }

  async stop(): Promise<void> {
    if (!this.isWorkDirAllowed(this.paths.mihomoWorkDir)) return;
    const status = await this.getStatus();
    if (!status.running) return;
    await this.request<{ ok: boolean }>('POST', '/stop', {}, 8000);
  }

  async applySysProxy(payload: SysProxyDaemonPayload): Promise<boolean> {
    if (!existsSync(this.socketPath) || !this.readToken()) return false;
    try {
      await this.request<{ ok: boolean }>('POST', '/sysproxy', payload, 8000);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EACCES') {
        return false;
      }
      throw error;
    }
  }

  async install(): Promise<DaemonServiceStatus> {
    ensureAppDirs(this.paths);
    const mihomoBinary = resolveActiveMihomoBinary(this.paths);
    const cliArgs = [
      '--install',
      `--mihomo=${mihomoBinary}`,
      `--node-archive=${join(this.paths.vendorDir, 'daemon-node.tar.gz')}`,
      `--work-dir=${this.paths.mihomoWorkDir}`,
      `--support-dir=${this.supportDir}`,
      `--socket=${this.socketPath}`
    ];
    if (process.getuid) cliArgs.push(`--owner-uid=${process.getuid()}`);
    if (process.getgid) cliArgs.push(`--owner-gid=${process.getgid()}`);

    if (this.runDaemonCli) {
      await this.runDaemonCli(cliArgs);
    } else {
      const bundle = this.resolveDaemonBundle();
      try {
        await execFileAsync(process.execPath, [bundle, ...cliArgs], { timeout: 60000 });
      } catch (error) {
        const err = error as Error & { stderr?: string; stdout?: string };
        throw new Error((err.stderr || err.stdout || err.message || 'Daemon installation failed').trim());
      }
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const status = await this.getStatus();
      if (status.running) return status;
      await delay(200);
    }
    const finalStatus = await this.getStatus();
    if (!finalStatus.running) {
      throw new Error(finalStatus.error || 'Privileged service was installed but did not become ready');
    }
    return finalStatus;
  }

  async uninstall(): Promise<DaemonServiceStatus> {
    const cliArgs = [
      '--uninstall',
      `--support-dir=${this.supportDir}`,
      `--socket=${this.socketPath}`
    ];
    if (this.runDaemonCli) {
      await this.runDaemonCli(cliArgs);
    } else {
      const bundle = this.resolveDaemonBundle();
      try {
        await execFileAsync(process.execPath, [bundle, ...cliArgs], { timeout: 60000 });
      } catch (error) {
        const err = error as Error & { stderr?: string; stdout?: string };
        throw new Error((err.stderr || err.stdout || err.message || 'Daemon uninstall failed').trim());
      }
    }
    return this.getStatus();
  }
}
