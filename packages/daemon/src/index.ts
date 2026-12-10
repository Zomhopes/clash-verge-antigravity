import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DAEMON_SOCKET_PATH, DAEMON_SUPPORT_DIR } from '@clash-verge/shared';
import { installPrivilegedDaemon, uninstallPrivilegedDaemon } from './installer.js';

export const DAEMON_VERSION = '1.0.0';

const execFileAsync = promisify(execFile);
const MAX_BODY_BYTES = 64 * 1024;
const SAFE_HOST_RE = /^[a-zA-Z0-9.:-]+$/;
const SAFE_BYPASS_RE = /^[a-zA-Z0-9.*:/<>_-]{1,256}$/;
const PROXY_KINDS = ['webproxy', 'securewebproxy', 'socksfirewallproxy'] as const;

export interface DaemonConfig {
  version: string;
  ownerUid?: number;
  ownerGid?: number;
  allowedBinaries: string[];
  allowedWorkDir: string;
  requireRootBinaryOwner?: boolean;
}

export interface DaemonServerOptions {
  socketPath: string;
  tokenPath: string;
  supportDir: string;
  config: DaemonConfig;
  logDir?: string;
  runNetworksetup?: (args: string[]) => Promise<{ stdout: string }>;
}

export interface SysProxyRequest {
  enable: boolean;
  service: string;
  previousService?: string | null;
  host: string;
  port: number;
  bypass: string[];
}

export interface StartRequest {
  binaryPath?: string;
  workDir: string;
  configPath: string;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function safeTokenMatch(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Request body must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw Object.assign(new Error((error as Error).message || 'Invalid JSON body'), { statusCode: 400 });
  }
}

function isWithinDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function parseNetworkServices(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('*') && !line.startsWith('An asterisk'));
}

export function validateStartRequest(
  body: Record<string, unknown>,
  config: DaemonConfig
): { binaryPath: string; workDir: string; configPath: string } {
  const allowedRealWorkDir = realpathSync(config.allowedWorkDir);
  const allowedRealBinaries = config.allowedBinaries
    .filter((item) => existsSync(item))
    .map((item) => realpathSync(item));

  if (!allowedRealBinaries.length) {
    throw Object.assign(new Error('No whitelisted mihomo binary is available'), { statusCode: 500 });
  }

  const requestedBinary = typeof body.binaryPath === 'string' && body.binaryPath.trim()
    ? body.binaryPath.trim()
    : allowedRealBinaries[0]!;

  if (requestedBinary.includes('\0')) {
    throw Object.assign(new Error('Invalid binary path'), { statusCode: 400 });
  }

  let realBinary: string;
  try {
    realBinary = realpathSync(requestedBinary);
  } catch {
    throw Object.assign(new Error('Binary path does not exist'), { statusCode: 403 });
  }

  if (!allowedRealBinaries.includes(realBinary)) {
    throw Object.assign(new Error('Binary path is not in daemon whitelist'), { statusCode: 403 });
  }

  const binStat = statSync(realBinary);
  if (!binStat.isFile()) {
    throw Object.assign(new Error('Binary path must be a regular file'), { statusCode: 403 });
  }
  const requireRootOwner = config.requireRootBinaryOwner ?? (process.getuid?.() === 0);
  if (requireRootOwner && binStat.uid !== 0) {
    throw Object.assign(new Error('Whitelisted binary must be owned by root'), { statusCode: 403 });
  }
  if ((binStat.mode & 0o022) !== 0) {
    throw Object.assign(new Error('Whitelisted binary must not be group/world writable'), { statusCode: 403 });
  }

  if (typeof body.workDir !== 'string' || typeof body.configPath !== 'string') {
    throw Object.assign(new Error('workDir and configPath are required strings'), { statusCode: 400 });
  }
  if (body.workDir.includes('\0') || body.configPath.includes('\0')) {
    throw Object.assign(new Error('Invalid path characters'), { statusCode: 400 });
  }

  let realWorkDir: string;
  let realConfigPath: string;
  try {
    realWorkDir = realpathSync(body.workDir);
    realConfigPath = realpathSync(body.configPath);
  } catch {
    throw Object.assign(new Error('workDir or configPath does not exist'), { statusCode: 400 });
  }

  if (!isWithinDir(realWorkDir, allowedRealWorkDir)) {
    throw Object.assign(new Error('workDir escapes allowed directory'), { statusCode: 403 });
  }
  if (!isWithinDir(realConfigPath, realWorkDir)) {
    throw Object.assign(new Error('configPath escapes workDir'), { statusCode: 403 });
  }
  if (!['.yaml', '.yml'].includes(extname(realConfigPath).toLowerCase())) {
    throw Object.assign(new Error('configPath must be a YAML file'), { statusCode: 400 });
  }
  if (!statSync(realConfigPath).isFile()) {
    throw Object.assign(new Error('configPath must be a regular file'), { statusCode: 400 });
  }

  return { binaryPath: realBinary, workDir: realWorkDir, configPath: realConfigPath };
}

export function validateSysProxyRequest(body: Record<string, unknown>, validServices: string[]): SysProxyRequest {
  if (typeof body.enable !== 'boolean') {
    throw Object.assign(new Error('enable must be a boolean'), { statusCode: 400 });
  }
  if (typeof body.service !== 'string' || !validServices.includes(body.service)) {
    throw Object.assign(new Error('Invalid or unknown network service'), { statusCode: 400 });
  }
  let previousService: string | null = null;
  if (body.previousService !== undefined && body.previousService !== null) {
    if (typeof body.previousService !== 'string' || !validServices.includes(body.previousService)) {
      throw Object.assign(new Error('Invalid previous network service'), { statusCode: 400 });
    }
    previousService = body.previousService;
  }
  if (typeof body.host !== 'string' || !SAFE_HOST_RE.test(body.host) || body.host.startsWith('-')) {
    throw Object.assign(new Error('Invalid proxy host'), { statusCode: 400 });
  }
  if (typeof body.port !== 'number' || !Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
    throw Object.assign(new Error('Invalid proxy port'), { statusCode: 400 });
  }
  if (!Array.isArray(body.bypass) || body.bypass.length > 256) {
    throw Object.assign(new Error('Invalid bypass list'), { statusCode: 400 });
  }
  const bypass: string[] = [];
  for (const item of body.bypass) {
    if (typeof item !== 'string' || !SAFE_BYPASS_RE.test(item) || item.startsWith('-')) {
      throw Object.assign(new Error('Invalid bypass domain entry'), { statusCode: 400 });
    }
    bypass.push(item);
  }
  return { enable: body.enable, service: body.service, previousService, host: body.host, port: body.port, bypass };
}

function repairWorkDirOwnership(workDir: string, ownerUid?: number, ownerGid?: number, depth = 0): void {
  if (process.getuid?.() !== 0 || ownerUid === undefined || ownerGid === undefined || depth > 4) return;
  try {
    for (const entry of readdirSync(workDir)) {
      const fullPath = join(workDir, entry);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (st.uid === 0) chownSync(fullPath, ownerUid, ownerGid);
        repairWorkDirOwnership(fullPath, ownerUid, ownerGid, depth + 1);
      } else if (st.isFile() && st.uid === 0 && st.nlink === 1) {
        chownSync(fullPath, ownerUid, ownerGid);
      }
    }
  } catch {
    // Best-effort ownership cleanup so user-mode mihomo can read cache.db and provider dirs after TUN stops.
  }
}

export class PrivilegedDaemon {
  private server?: Server;
  private child?: ChildProcess;
  private activeBinary?: string;
  private activeWorkDir?: string;
  private pending = Promise.resolve();
  private readonly runNetworksetup: (args: string[]) => Promise<{ stdout: string }>;
  private readonly logDir: string;

  constructor(private readonly options: DaemonServerOptions) {
    this.logDir = options.logDir ?? join(options.supportDir, 'logs');
    this.runNetworksetup = options.runNetworksetup
      ?? ((args) => execFileAsync('/usr/sbin/networksetup', args, { timeout: 10000 }));
  }

  private readExpectedToken(): string {
    return readFileSync(this.options.tokenPath, 'utf8').trim();
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.pending.then(fn);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    const workDir = this.activeWorkDir;
    this.child = undefined;
    this.activeBinary = undefined;
    this.activeWorkDir = undefined;
    if (!child || !child.pid) return;
    const pid = child.pid;
    try {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        return;
      }
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
          await delay(50);
        } catch {
          break;
        }
      }
      try {
        process.kill(pid, 'SIGKILL');
        const killDeadline = Date.now() + 1000;
        while (Date.now() < killDeadline) {
          try {
            process.kill(pid, 0);
            await delay(50);
          } catch {
            break;
          }
        }
      } catch {
        // Already exited.
      }
    } finally {
      if (workDir) {
        repairWorkDirOwnership(workDir, this.options.config.ownerUid, this.options.config.ownerGid);
      }
    }
  }

  private async startChild(req: { binaryPath: string; workDir: string; configPath: string }): Promise<number> {
    await this.stopChild();
    mkdirSync(this.logDir, { recursive: true, mode: 0o750 });
    const out = openSync(join(this.logDir, 'mihomo.stdout.log'), 'a', 0o640);
    let err: number | undefined;
    try {
      err = openSync(join(this.logDir, 'mihomo.stderr.log'), 'a', 0o640);
      const child = spawn(req.binaryPath, ['-d', req.workDir, '-f', req.configPath], {
        detached: false,
        stdio: ['ignore', out, err]
      });
      this.child = child;
      this.activeBinary = req.binaryPath;
      this.activeWorkDir = req.workDir;
      child.once('close', () => {
        if (this.child === child) {
          this.child = undefined;
          repairWorkDirOwnership(req.workDir, this.options.config.ownerUid, this.options.config.ownerGid);
        }
      });
      return await new Promise<number>((resolvePid, reject) => {
        child.once('error', reject);
        child.once('spawn', () => resolvePid(child.pid!));
      });
    } finally {
      closeSync(out);
      if (err !== undefined) closeSync(err);
    }
  }

  private async applySysProxy(payload: SysProxyRequest): Promise<void> {
    const toDisable = new Set<string>();
    if (!payload.enable) toDisable.add(payload.service);
    if (payload.previousService && payload.previousService !== payload.service) {
      toDisable.add(payload.previousService);
    }
    for (const service of toDisable) {
      for (const kind of PROXY_KINDS) {
        await this.runNetworksetup([`-set${kind}state`, service, 'off']);
      }
    }
    if (payload.enable) {
      for (const kind of PROXY_KINDS) {
        await this.runNetworksetup([`-set${kind}`, payload.service, payload.host, String(payload.port)]);
        await this.runNetworksetup([`-set${kind}state`, payload.service, 'on']);
      }
      await this.runNetworksetup([
        '-setproxybypassdomains',
        payload.service,
        ...(payload.bypass.length ? payload.bypass : ['Empty'])
      ]);
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const provided = req.headers['x-clash-daemon-token'];
    const token = Array.isArray(provided) ? provided[0] : provided;
    let expected = '';
    try {
      expected = this.readExpectedToken();
    } catch {
      sendJson(res, 500, { error: 'Daemon token is unavailable' });
      return;
    }
    if (!safeTokenMatch(token, expected)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const url = req.url?.split('?')[0] ?? '/';
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && url === '/version') {
        sendJson(res, 200, { version: DAEMON_VERSION });
        return;
      }
      if (method === 'GET' && url === '/status') {
        sendJson(res, 200, {
          installed: true,
          running: true,
          socketPath: this.options.socketPath,
          version: DAEMON_VERSION,
          mihomoRunning: Boolean(this.child?.pid),
          mihomoPid: this.child?.pid,
          binaryPath: this.activeBinary ?? this.options.config.allowedBinaries[0]
        });
        return;
      }
      if (method === 'POST' && (url === '/start' || url === '/restart')) {
        const body = await readJsonBody(req);
        const validated = validateStartRequest(body, this.options.config);
        const pid = await this.serialize(() => this.startChild(validated));
        sendJson(res, 200, { pid });
        return;
      }
      if (method === 'POST' && url === '/stop') {
        await this.serialize(() => this.stopChild());
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && url === '/sysproxy') {
        const body = await readJsonBody(req);
        const { stdout } = await this.runNetworksetup(['-listallnetworkservices']);
        const services = parseNetworkServices(stdout);
        const validated = validateSysProxyRequest(body, services);
        await this.serialize(() => this.applySysProxy(validated));
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      const code = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      sendJson(res, code, { error: err.message || 'Daemon request failed' });
    }
  }

  async listen(): Promise<void> {
    const socketPath = this.options.socketPath;
    mkdirSync(dirname(socketPath), { recursive: true });
    if (existsSync(socketPath)) {
      const st = lstatSync(socketPath);
      if (st.isSymbolicLink() || !st.isSocket()) {
        throw new Error(`Refusing to remove non-socket file at ${socketPath}`);
      }
      unlinkSync(socketPath);
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolveListen();
      });
    });
    if (process.getuid?.() === 0 && this.options.config.ownerUid !== undefined && this.options.config.ownerGid !== undefined) {
      chownSync(socketPath, this.options.config.ownerUid, this.options.config.ownerGid);
    }
    chmodSync(socketPath, 0o600);
  }

  async close(): Promise<void> {
    await this.serialize(() => this.stopChild());
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    try {
      if (existsSync(this.options.socketPath) && lstatSync(this.options.socketPath).isSocket()) {
        unlinkSync(this.options.socketPath);
      }
    } catch {
      // Ignore cleanup errors on exit.
    }
  }
}

function cliFlag(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.slice(2).find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const isDirectRun = Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const supportDir = resolve(cliFlag('support-dir') ?? DAEMON_SUPPORT_DIR);
  const socketPath = resolve(cliFlag('socket') ?? DAEMON_SOCKET_PATH);
  if (process.argv.includes('--install')) {
    const mihomoBinarySource = cliFlag('mihomo');
    const allowedWorkDir = cliFlag('work-dir');
    if (!mihomoBinarySource || !allowedWorkDir) {
      console.error('--mihomo and --work-dir are required with --install');
      process.exit(1);
    }
    const uidRaw = cliFlag('owner-uid');
    const gidRaw = cliFlag('owner-gid');
    try {
      await installPrivilegedDaemon({
        daemonScriptSource: fileURLToPath(import.meta.url),
        mihomoBinarySource: resolve(mihomoBinarySource),
        allowedWorkDir: resolve(allowedWorkDir),
        nodePath: cliFlag('node-path') ?? process.execPath,
        ownerUid: uidRaw !== undefined ? Number(uidRaw) : undefined,
        ownerGid: gidRaw !== undefined ? Number(gidRaw) : undefined,
        supportDir,
        socketPath
      });
      process.exit(0);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
  }
  if (process.argv.includes('--uninstall')) {
    try {
      await uninstallPrivilegedDaemon({ supportDir, socketPath });
      process.exit(0);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
  }
  const configPath = join(supportDir, 'daemon.json');
  const tokenPath = join(supportDir, 'token');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as DaemonConfig;
  const daemon = new PrivilegedDaemon({ socketPath, tokenPath, supportDir, config });
  await daemon.listen();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void daemon.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
