import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SysProxyConfig, SysProxyStatus } from '@clash-verge/shared';

export interface ExecCommandFn {
  (command: string, args: string[]): Promise<{ stdout: string }>;
}

const exec = promisify(execFile);
const proxyKinds = ['webproxy', 'securewebproxy', 'socksfirewallproxy'] as const;

export function parseNetworkServices(output: string): string[] {
  return output.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('*') && !line.startsWith('An asterisk'));
}

export function resolveActiveService(route: string, hardware: string, services: string[]): string | null {
  const device = /^\s*interface:\s*(\S+)/m.exec(route)?.[1];
  const ports = [...hardware.matchAll(/^Hardware Port: (.+)\r?\nDevice: (\S+)/gm)];
  const port = ports.find((entry) => entry[2] === device)?.[1]?.trim();
  return (port && services.includes(port) ? port : services.find((name) => /wi-fi|ethernet/i.test(name))) ?? null;
}

function parseProxy(stdout: string): { enabled: boolean; host: string; port: number } {
  return {
    enabled: /^Enabled:\s*Yes\s*$/mi.test(stdout),
    host: /^Server:[ \t]*(.*)$/m.exec(stdout)?.[1]?.trim() ?? '',
    port: Number(/^Port:[ \t]*(\d+)/m.exec(stdout)?.[1] ?? 0)
  };
}

export function buildTerminalProxyCommand(host: string, port: number): string {
  return `export https_proxy=http://${host}:${port} http_proxy=http://${host}:${port} all_proxy=socks5://${host}:${port}`;
}

export class SysProxyManager {
  private previousService: string | null = null;
  private guard?: ReturnType<typeof setInterval>;
  private checking = false;

  constructor(private readonly run: ExecCommandFn = (command, args) => exec(command, args, { timeout: 5000 })) {}

  private async network(...args: string[]): Promise<string> {
    return (await this.run('networksetup', args)).stdout;
  }

  private async detect() {
    const [route, hardware, services] = await Promise.all([
      this.run('route', ['-n', 'get', 'default']).then(({ stdout }) => stdout, () => ''),
      this.network('-listallhardwareports'),
      this.network('-listallnetworkservices')
    ]);
    const allServices = parseNetworkServices(services);
    return { allServices, activeService: resolveActiveService(route, hardware, allServices) };
  }

  async apply(config: SysProxyConfig, port: number): Promise<SysProxyStatus> {
    try {
      const { activeService } = await this.detect();
      const previous = this.previousService;
      for (const service of new Set([!config.enable ? activeService : null, previous !== activeService ? previous : null])) {
        if (!service) continue;
        for (const kind of proxyKinds) await this.network(`-set${kind}state`, service, 'off');
        if (service === previous) this.previousService = null;
      }
      if (config.enable && activeService) {
        this.previousService = activeService;
        for (const kind of proxyKinds) {
          await this.network(`-set${kind}`, activeService, config.host, String(port));
          await this.network(`-set${kind}state`, activeService, 'on');
        }
        await this.network('-setproxybypassdomains', activeService, ...(config.bypass.length ? config.bypass : ['Empty']));
      }
      return this.getStatus(config, port);
    } catch (error) {
      return { ...this.emptyStatus(config, port), error: String(error) };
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
      const [web, bypass] = await Promise.all([
        this.network('-getwebproxy', status.activeService),
        this.network('-getproxybypassdomains', status.activeService)
      ]);
      const parsed = parseProxy(web);
      const matchesTarget = parsed.enabled && parsed.host === config.host && parsed.port === port;
      const externalProxy = parsed.enabled && !matchesTarget && parsed.host && parsed.port
        ? `${parsed.host}:${parsed.port}` : undefined;
      return {
        ...status,
        enabled: matchesTarget,
        host: matchesTarget ? parsed.host : config.host,
        port: matchesTarget ? parsed.port : port,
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
          await this.apply(config, port);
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
