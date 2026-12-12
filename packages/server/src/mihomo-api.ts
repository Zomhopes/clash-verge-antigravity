import type { ProxiesPayload, ProxyGroup, ProxyMode, ProxyNode, ProxyProvider, RuleItem, RuleProvider } from '@clashtool/shared';

export function controllerAddress(host: string, port: number): string {
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

export class MihomoApiClient {
  constructor(private readonly getEndpoint: () => { host: string; port: number; secret: string }) {}

  async request<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
    const { host, port, secret } = this.getEndpoint();
    const { timeoutMs = 8000, ...options } = init ?? {};
    const headers = new Headers(options.headers);
    if (secret) headers.set('Authorization', `Bearer ${secret}`);
    if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(`http://${controllerAddress(host, port)}${path}`, { ...options, headers, signal });
    const body = await response.text();
    if (!response.ok) {
      let message = body.trim() || response.statusText;
      try {
        message = JSON.parse(body)?.message ?? message;
      } catch {}
      throw new Error(`Mihomo HTTP ${response.status}: ${message}`);
    }
    return (body ? JSON.parse(body) : undefined) as T;
  }

  getVersion(timeoutMs?: number): Promise<{ version: string; meta?: boolean }> {
    return this.request('/version', { timeoutMs });
  }

  getConfigs(): Promise<Record<string, unknown>> {
    return this.request('/configs');
  }

  patchConfigs(patch: Record<string, unknown>): Promise<void> {
    return this.request('/configs', { method: 'PATCH', body: JSON.stringify(patch) });
  }

  reloadConfig(config: { path: string } | { payload: string }, force = true): Promise<void> {
    return this.request(`/configs?force=${force}`, { method: 'PUT', redirect: 'error', body: JSON.stringify(config) });
  }

  getProxies(): Promise<{ proxies: Record<string, ProxyNode> }> {
    return this.request('/proxies');
  }

  selectProxy(groupName: string, proxyName: string): Promise<void> {
    return this.request(`/proxies/${encodeURIComponent(groupName)}`, {
      method: 'PUT', body: JSON.stringify({ name: proxyName })
    });
  }

  async testProxyDelay(proxyName: string, url: string, timeoutMs: number): Promise<number> {
    const query = new URLSearchParams({ url, timeout: String(timeoutMs) });
    const result = await this.request<{ delay: number }>(`/proxies/${encodeURIComponent(proxyName)}/delay?${query}`, {
      timeoutMs: timeoutMs + 1000
    });
    return result.delay;
  }

  testGroupDelay(groupName: string, url: string, timeoutMs: number): Promise<Record<string, number>> {
    const query = new URLSearchParams({ url, timeout: String(timeoutMs) });
    return this.request(`/group/${encodeURIComponent(groupName)}/delay?${query}`, {
      timeoutMs: Math.max(timeoutMs * 2 + 3000, timeoutMs + 5000)
    });
  }

  getProxyProviders(): Promise<{ providers: Record<string, ProxyProvider> }> {
    return this.request('/providers/proxies');
  }

  updateProxyProvider(name: string): Promise<void> {
    return this.request(`/providers/proxies/${encodeURIComponent(name)}`, { method: 'PUT' });
  }

  getRules(): Promise<{ rules: RuleItem[] }> {
    return this.request('/rules');
  }

  getRuleProviders(): Promise<{ providers: Record<string, RuleProvider> }> {
    return this.request('/providers/rules');
  }

  updateRuleProvider(name: string): Promise<void> {
    return this.request(`/providers/rules/${encodeURIComponent(name)}`, { method: 'PUT' });
  }

  closeConnection(id: string): Promise<void> {
    return this.request(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  closeAllConnections(): Promise<void> {
    return this.request('/connections', { method: 'DELETE' });
  }
}

export function formatProxiesPayload(
  rawProxies: Record<string, ProxyNode>, rawProviders: Record<string, ProxyProvider>, mode: ProxyMode
): ProxiesPayload {
  const groupTypes = new Set(['selector', 'urltest', 'fallback', 'loadbalance', 'relay']);
  const globalOrder = new Map((rawProxies.GLOBAL?.all ?? []).map((name, index) => [name, index]));
  const groups = Object.values(rawProxies)
    .filter((node): node is ProxyNode & ProxyGroup => Array.isArray(node.all)
      && groupTypes.has(node.type.toLowerCase().replace(/[-_]/g, '')))
    .map((node) => ({
      name: node.name, type: node.type, now: node.now ?? '', all: node.all,
      icon: node.icon, hidden: node.hidden, testUrl: node.testUrl
    }));
  groups.sort((a, b) => {
    if (a.name === 'GLOBAL') return 1;
    if (b.name === 'GLOBAL') return -1;
    const orderA = globalOrder.get(a.name);
    const orderB = globalOrder.get(b.name);
    if (orderA !== undefined && orderB !== undefined) return orderA - orderB;
    if (orderA !== undefined) return -1;
    if (orderB !== undefined) return 1;
    return 0;
  });
  const providers = Object.fromEntries(
    Object.entries(rawProviders).filter(([, provider]) => provider.vehicleType?.toLowerCase() !== 'compatible')
  );
  return { mode, groups, nodes: rawProxies, providers };
}
