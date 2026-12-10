import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SysProxyConfig, SysProxyStatus } from '@clash-verge/shared';

export interface ExecCommandFn {
  (command: string, args: string[]): Promise<{ stdout: string }>;
}

export interface SysProxyDaemonPayload {
  enable: boolean;
  service: string;
  previousService?: string | null;
  host: string;
  port: number;
  bypass: string[];
}

export interface SysProxyDaemonDelegate {
  applySysProxy(payload: SysProxyDaemonPayload): Promise<boolean>;
}

export interface SysProxyStateStore {
  readManagedProxyServices(): string[];
  writeManagedProxyServices(services: string[]): void;
  clearManagedProxyServices(): void;
}

const exec = promisify(execFile);
const proxyKinds = ['webproxy', 'securewebproxy', 'socksfirewallproxy'] as const;

export function parseNetworkServices(output: string): string[] {
  return output.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('*') && !line.startsWith('An asterisk'));
}

export function parseServiceOrder(output: string): Map<string, string> {
  const map = new Map<string, string>();
  const pattern = /^\(\d+\)\s+(.+)\r?\n\(Hardware Port:.*,\s*Device:\s*([^)\s]+)\)/gm;
  for (const match of output.matchAll(pattern)) {
    const service = match[1]?.trim();
    const device = match[2]?.trim();
    if (service && device && !map.has(device)) {
      map.set(device, service);
    }
  }
  return map;
}

export function resolveActiveService(
  route: string, hardware: string, services: string[], serviceOrder = ''
): string | null {
  const device = /^\s*interface:\s*(\S+)/m.exec(route)?.[1];
  if (device) {
    const orderedService = parseServiceOrder(serviceOrder).get(device);
    if (orderedService && services.includes(orderedService)) return orderedService;
    const ports = [...hardware.matchAll(/^Hardware Port: (.+)\r?\nDevice: (\S+)/gm)];
    const port = ports.find((entry) => entry[2] === device)?.[1]?.trim();
    if (port && services.includes(port)) return port;
  }
  return services.find((name) => /wi-fi|ethernet|lan|usb|thunderbolt/i.test(name))
    ?? services[0]
    ?? null;
}

function parseProxy(stdout: string): { enabled: boolean; host: string; port: number } {
  return {
    enabled: /^Enabled:\s*Yes\s*$/mi.test(stdout),
    host: /^Server:[ \t]*(.*)$/m.exec(stdout)?.[1]?.trim() ?? '',
    port: Number(/^Port:[ \t]*(\d+)/m.exec(stdout)?.[1] ?? 0)
  };
}

export function buildTerminalProxyCommand(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `export https_proxy=http://${formattedHost}:${port} http_proxy=http://${formattedHost}:${port} all_proxy=socks5://${formattedHost}:${port}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatExecError(error: unknown): string {
  const err = error as Error & { stderr?: string; stdout?: string; code?: number | string };
  const detail = (err.stderr || err.stdout || '').trim();
  return detail || err.message || String(error);
}

function isPrivilegeError(error: unknown): boolean {
  const err = error as Error & { stderr?: string; code?: number | string };
  const text = `${err.stderr ?? ''} ${err.message ?? ''}`;
  return err.code === 14 || /requires admin privileges|authorization|operation not permitted|permission denied/i.test(text);
}

export class SysProxyManager {
  private previousService: string | null = null;
  private lastDetectedService: string | null = null;
  private guard?: ReturnType<typeof setInterval>;
  private checking = false;

  constructor(
    private readonly run: ExecCommandFn = (command, args) => exec(command, args, { timeout: 15000 }),
    private readonly daemon?: SysProxyDaemonDelegate,
    private readonly stateStore?: SysProxyStateStore
  ) {}

  private async network(...args: string[]): Promise<string> {
    return (await this.run('networksetup', args)).stdout;
  }

  private async runElevatedNetworkCommands(commandList: string[][]): Promise<void> {
    if (!commandList.length) return;
    const script = commandList
      .map((args) => ['/usr/sbin/networksetup', ...args].map(shellQuote).join(' '))
      .join(' && ');
    const appleScript = `do shell script ${JSON.stringify(script)} with administrator privileges`;
    await this.run('osascript', ['-e', appleScript]);
  }

  private async detect() {
    const [route, hardware, services, serviceOrder] = await Promise.all([
      this.run('route', ['-n', 'get', 'default']).then(({ stdout }) => stdout, () => ''),
      this.network('-listallhardwareports'),
      this.network('-listallnetworkservices'),
      this.network('-listnetworkserviceorder').catch(() => '')
    ]);
    const allServices = parseNetworkServices(services);
    const activeService = resolveActiveService(route, hardware, allServices, serviceOrder);
    if (activeService) this.lastDetectedService = activeService;
    return { allServices, activeService };
  }

  async warmServiceCache(): Promise<string | null> {
    try {
      const { activeService } = await this.detect();
      return activeService;
    } catch {
      return this.lastDetectedService;
    }
  }

  async apply(
    config: SysProxyConfig,
    port: number,
    options?: { allowElevation?: boolean; skipStatusRefresh?: boolean; preferCachedService?: boolean }
  ): Promise<SysProxyStatus> {
    const allowElevation = options?.allowElevation ?? true;
    const skipStatusRefresh = options?.skipStatusRefresh ?? false;
    try {
      const persisted = this.stateStore?.readManagedProxyServices() ?? [];
      const hasStaleCachedCandidates = Boolean(
        this.lastDetectedService
        && [this.previousService, ...persisted].some((service) => !!service && service !== this.lastDetectedService)
      );
      const { activeService, allServices } = config.enable && options?.preferCachedService && this.lastDetectedService && !hasStaleCachedCandidates
        ? { activeService: this.lastDetectedService, allServices: [] }
        : await this.detect();
      const candidates = config.enable
        ? [this.previousService, ...persisted].filter((service) => service !== activeService)
        : [activeService, this.previousService, ...persisted];
      const toDisable = [...new Set(candidates)].filter((service): service is string =>
        !!service && (!allServices.length || allServices.includes(service))
      );
      if (!config.enable && !toDisable.length && activeService) toDisable.push(activeService);

      const service = config.enable ? activeService : toDisable[0];
      let handled = false;
      if (this.daemon && service) {
        const remaining = config.enable ? toDisable : toDisable.slice(1);
        const proxy = { host: config.host, port, bypass: config.bypass };
        handled = await this.daemon.applySysProxy({
          ...proxy,
          enable: config.enable,
          service,
          previousService: remaining[0] ?? null
        });
        for (const staleService of remaining.slice(1)) {
          if (!handled) break;
          handled = await this.daemon.applySysProxy({ ...proxy, enable: false, service: staleService, previousService: null });
        }
      }
      if (!handled) {
        const commands: string[][] = [];
        for (const service of toDisable) {
          for (const kind of proxyKinds) commands.push([`-set${kind}state`, service, 'off']);
        }
        if (config.enable && activeService) {
          for (const kind of proxyKinds) {
            commands.push([`-set${kind}`, activeService, config.host, String(port)]);
            commands.push([`-set${kind}state`, activeService, 'on']);
          }
          commands.push(['-setproxybypassdomains', activeService, ...(config.bypass.length ? config.bypass : ['Empty'])]);
        }
        try {
          for (const args of commands) await this.network(...args);
        } catch (error) {
          if (allowElevation && process.platform === 'darwin' && isPrivilegeError(error)) {
            await this.runElevatedNetworkCommands(commands);
          } else {
            throw error;
          }
        }
      }
      this.previousService = config.enable ? activeService : null;
      if (!config.enable) this.stateStore?.clearManagedProxyServices();
      else if (activeService) this.stateStore?.writeManagedProxyServices([activeService]);
      return skipStatusRefresh ? this.emptyStatus(config, port) : this.getStatus(config, port);
    } catch (error) {
      return { ...this.emptyStatus(config, port), error: formatExecError(error) };
    }
  }

  private emptyStatus(config: SysProxyConfig, port: number): SysProxyStatus {
    return { enabled: false, activeService: null, allServices: [], host: config.host, port, bypass: [], guardRunning: !!this.guard };
  }

  async getStatus(config: SysProxyConfig, port: number): Promise<SysProxyStatus> {
    const status = this.emptyStatus(config, port);
    try {
      Object.assign(status, await this.detect());
      if (!status.activeService) return { ...status, error: 'No active network service' };
      const [web, secureWeb, socks, bypass] = await Promise.all([
        this.network('-getwebproxy', status.activeService),
        this.network('-getsecurewebproxy', status.activeService).catch(() => ''),
        this.network('-getsocksfirewallproxy', status.activeService).catch(() => ''),
        this.network('-getproxybypassdomains', status.activeService)
      ]);
      const parsedWeb = parseProxy(web);
      const secondaryProxies = [secureWeb, socks]
        .filter((raw) => /^Enabled:/mi.test(raw))
        .map((raw) => parseProxy(raw));
      const allParsed = [parsedWeb, ...secondaryProxies];
      const matchesTarget = allParsed.every((p) => p.enabled && p.host === config.host && p.port === port);
      const foreign = allParsed.find((p) => p.enabled && (p.host !== config.host || p.port !== port) && p.host && p.port);
      const externalProxy = !matchesTarget && foreign ? `${foreign.host}:${foreign.port}` : undefined;
      return {
        ...status,
        enabled: matchesTarget,
        host: matchesTarget ? parsedWeb.host : config.host,
        port: matchesTarget ? parsedWeb.port : port,
        ...(externalProxy ? { externalProxy } : {}),
        bypass: bypass.split(/\r?\n/).map((line) => line.trim())
          .filter((line) => line && !line.startsWith("There aren't any"))
      };
    } catch (error) {
      return { ...status, error: String(error) };
    }
  }

  configureGuard(config: SysProxyConfig, port: number): void {
    this.stopGuard();
    if (!config.enable || !config.guard) return;
    const timer = setInterval(async () => {
      if (this.checking) return;
      this.checking = true;
      try {
        const status = await this.getStatus(config, port);
        if (this.guard === timer && status.activeService && !status.error
          && (!status.enabled || status.host !== config.host || status.port !== port)) {
          await this.apply(config, port, { allowElevation: false });
        }
      } finally {
        this.checking = false;
      }
    }, Math.max(5, config.guardIntervalSec) * 1000);
    this.guard = timer.unref();
  }

  stopGuard(): void {
    clearInterval(this.guard);
    this.guard = undefined;
  }
}
