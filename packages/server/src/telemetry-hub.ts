import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type {
  ConnectionItem, IpInfoResult, LogEntry, LogLevel, Settings, SiteTestResult, TelemetryPayload, TestSiteItem,
  TrafficPoint
} from '@clashtool/shared';
import WebSocket from 'ws';
import { isTcpPortListening } from './core-manager.js';
import { controllerAddress } from './mihomo-api.js';

const MAX_TRAFFIC_HISTORY = 60;
const MAX_CLOSED_CONNECTIONS = 200;
const MAX_LOGS = 500;
const DEFAULT_IDLE_DISCONNECT_MS = 15_000;
const RECONNECT_BACKOFF_MS = 2_000;

export interface ControllerEndpoint {
  host: string;
  port: number;
  secret: string;
}

export interface TelemetryPollOptions {
  sinceLogId?: number;
  logLevel?: LogLevel;
  clearLogs?: boolean;
  clearClosed?: boolean;
}

interface RawConnectionsMessage {
  downloadTotal?: number;
  uploadTotal?: number;
  connections?: ConnectionItem[] | null;
}

interface RawTrafficMessage {
  up?: number;
  down?: number;
}

interface RawMemoryMessage {
  inuse?: number;
}

interface RawLogMessage {
  type?: string;
  payload?: string;
}

interface HttpProbeResult {
  statusCode: number;
  body: string;
  delayMs: number;
}

const DEFAULT_IP_PROVIDERS = [
  'https://ipwho.is/',
  'https://ipapi.co/json/',
  'https://ipinfo.io/json'
] as const;

function httpProbe(
  targetUrl: URL,
  options: { proxyPort?: number; timeoutMs: number; readBody: boolean; redirectsLeft?: number }
): Promise<HttpProbeResult> {
  const startedAt = Date.now();
  const redirectsLeft = options.redirectsLeft ?? 3;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanups: Array<() => void> = [];
    const timer = setTimeout(() => finish(new Error(`Request timed out after ${options.timeoutMs} ms`)), options.timeoutMs);
    const finish = (error: Error | null, result?: HttpProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        for (const cleanup of cleanups) {
          try { cleanup(); } catch {}
        }
        reject(error);
      } else {
        resolve(result!);
      }
    };

    const handleResponse = (res: IncomingMessage) => {
      const statusCode = res.statusCode ?? 0;
      const location = res.headers.location;
      if (location && [301, 302, 303, 307, 308].includes(statusCode) && redirectsLeft > 0) {
        res.destroy();
        clearTimeout(timer);
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, targetUrl);
          if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
            throw new Error(`Unsupported redirect protocol: ${nextUrl.protocol}`);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const elapsed = Date.now() - startedAt;
        const remaining = options.timeoutMs - elapsed;
        if (remaining <= 0) {
          finish(new Error(`Request timed out after ${options.timeoutMs} ms`));
          return;
        }
        httpProbe(nextUrl, {
          ...options, timeoutMs: remaining, redirectsLeft: redirectsLeft - 1
        }).then(
          (next) => finish(null, { ...next, delayMs: Date.now() - startedAt }),
          (err: unknown) => finish(err instanceof Error ? err : new Error(String(err)))
        );
        return;
      }

      if (!options.readBody) {
        const delayMs = Date.now() - startedAt;
        res.destroy();
        for (const cleanup of cleanups) {
          try { cleanup(); } catch {}
        }
        finish(null, { statusCode, body: '', delayMs });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes <= 256 * 1024) chunks.push(chunk);
      });
      res.on('end', () => {
        finish(null, {
          statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
          delayMs: Date.now() - startedAt
        });
      });
      res.on('error', (err) => finish(err));
    };

    const headers = {
      'User-Agent': 'clashtool/1.0',
      Accept: options.readBody ? 'application/json,text/plain,*/*' : '*/*',
      Connection: 'close'
    };

    if (!options.proxyPort) {
      const reqFn = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = reqFn(targetUrl, { method: 'GET', headers }, handleResponse);
      cleanups.push(() => req.destroy());
      req.on('error', (err) => finish(err));
      req.end();
      return;
    }

    if (targetUrl.protocol === 'http:') {
      const req = httpRequest({
        host: '127.0.0.1',
        port: options.proxyPort,
        method: 'GET',
        path: targetUrl.href,
        headers: { ...headers, Host: targetUrl.host }
      }, handleResponse);
      cleanups.push(() => req.destroy());
      req.on('error', (err) => finish(err));
      req.end();
      return;
    }

    const targetPort = Number(targetUrl.port) || 443;
    const rawHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
    const connectReq = httpRequest({
      host: '127.0.0.1',
      port: options.proxyPort,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`
    });
    cleanups.push(() => connectReq.destroy());
    connectReq.on('connect', (res, socket) => {
      cleanups.push(() => socket.destroy());
      socket.on('error', (err) => finish(err));
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      try {
        const tlsSocket = tlsConnect({
          socket,
          ...(isIP(rawHost) === 0 ? { servername: rawHost } : { host: rawHost })
        });
        cleanups.push(() => tlsSocket.destroy());
        tlsSocket.on('error', (err) => finish(err));
        const req = httpsRequest({
          host: rawHost,
          port: targetPort,
          method: 'GET',
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: { ...headers, Host: targetUrl.host },
          createConnection: () => tlsSocket
        }, handleResponse);
        cleanups.push(() => req.destroy());
        req.on('error', (err) => {
          tlsSocket.destroy();
          finish(err);
        });
        req.end();
      } catch (err) {
        socket.destroy();
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    connectReq.on('error', (err) => finish(err));
    connectReq.end();
  });
}

function parseIpProviderPayload(raw: string): Omit<IpInfoResult, 'viaProxy' | 'checkedAt'> | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (data.success === false || typeof data.ip !== 'string' || !data.ip.trim()) return null;

  const conn = (data.connection && typeof data.connection === 'object')
    ? data.connection as Record<string, unknown>
    : undefined;
  const org = typeof data.org === 'string' ? data.org : undefined;
  const asnMatch = org ? /^(AS\d+)\s*(.*)$/i.exec(org.trim()) : null;
  const asn = typeof data.asn === 'string'
    ? data.asn
    : typeof conn?.asn === 'number'
      ? `AS${conn.asn}`
      : asnMatch?.[1];
  const isp = typeof conn?.isp === 'string'
    ? conn.isp
    : typeof conn?.org === 'string'
      ? conn.org
      : asnMatch?.[2] || org;

  const countryName = typeof data.country_name === 'string'
    ? data.country_name
    : typeof data.country === 'string'
      ? data.country
      : undefined;
  const countryCode = typeof data.country_code === 'string'
    ? data.country_code
    : (typeof data.country === 'string' && data.country.length === 2 ? data.country : undefined);

  return {
    ip: data.ip.trim(),
    country: countryName,
    countryCode,
    region: typeof data.region === 'string' ? data.region : undefined,
    city: typeof data.city === 'string' ? data.city : undefined,
    isp,
    asn
  };
}

export class TelemetryHub {
  private readonly idleDisconnectMs: number;
  private readonly sockets = new Map<'traffic' | 'memory' | 'connections' | 'logs', WebSocket>();
  private readonly lastConnectAttempt = new Map<string, number>();
  private endpointKey = '';
  private activeLogLevel: LogLevel = 'info';
  private idleTimer?: NodeJS.Timeout;
  private disposed = false;

  private traffic: TrafficPoint = { ts: 0, up: 0, down: 0 };
  private history: TrafficPoint[] = [];
  private memoryBytes = 0;
  private uploadTotal = 0;
  private downloadTotal = 0;
  private activeConnections = new Map<string, ConnectionItem>();
  private closedConnections: ConnectionItem[] = [];
  private logs: LogEntry[] = [];
  private nextLogId = 1;

  constructor(
    private readonly getEndpoint: () => ControllerEndpoint,
    options?: { idleDisconnectMs?: number }
  ) {
    this.idleDisconnectMs = options?.idleDisconnectMs ?? DEFAULT_IDLE_DISCONNECT_MS;
  }

  private buildWsUrl(endpoint: ControllerEndpoint, path: string, query?: Record<string, string>): string {
    const params = new URLSearchParams(query);
    const qs = params.toString();
    return `ws://${controllerAddress(endpoint.host, endpoint.port)}${path}${qs ? `?${qs}` : ''}`;
  }

  private disconnectAll(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    for (const socket of this.sockets.values()) {
      try {
        socket.removeAllListeners('message');
        socket.terminate();
      } catch {}
    }
    this.sockets.clear();
  }

  private refreshIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.disconnectAll();
    }, this.idleDisconnectMs);
    this.idleTimer.unref();
  }

  private openSocket(
    channel: 'traffic' | 'memory' | 'connections' | 'logs',
    endpoint: ControllerEndpoint,
    path: string,
    query: Record<string, string> | undefined,
    onMessage: (raw: string) => void
  ): void {
    const existing = this.sockets.get(channel);
    if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const now = Date.now();
    const lastTry = this.lastConnectAttempt.get(channel) ?? 0;
    if (now - lastTry < RECONNECT_BACKOFF_MS) return;
    this.lastConnectAttempt.set(channel, now);

    const headers: Record<string, string> = {};
    if (endpoint.secret) headers.Authorization = `Bearer ${endpoint.secret}`;
    const ws = new WebSocket(this.buildWsUrl(endpoint, path, query), {
      headers,
      handshakeTimeout: 4000
    });
    this.sockets.set(channel, ws);

    ws.on('message', (data) => {
      try {
        onMessage(typeof data === 'string' ? data : data.toString('utf8'));
      } catch {}
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (this.sockets.get(channel) === ws) this.sockets.delete(channel);
    });
  }

  private ensureConnected(logLevel: LogLevel): void {
    if (this.disposed) return;
    const endpoint = this.getEndpoint();
    const nextEndpointKey = `${endpoint.host}:${endpoint.port}:${endpoint.secret}`;
    if (this.endpointKey && this.endpointKey !== nextEndpointKey) {
      this.disconnectAll();
      this.lastConnectAttempt.clear();
      this.traffic = { ts: 0, up: 0, down: 0 };
      this.history = [];
      this.memoryBytes = 0;
      this.uploadTotal = 0;
      this.downloadTotal = 0;
      this.activeConnections.clear();
      this.closedConnections = [];
      this.logs = [];
    }
    this.endpointKey = nextEndpointKey;

    if (this.activeLogLevel !== logLevel) {
      const existingLogs = this.sockets.get('logs');
      if (existingLogs) {
        try {
          existingLogs.removeAllListeners('message');
          existingLogs.terminate();
        } catch {}
        this.sockets.delete('logs');
      }
      this.lastConnectAttempt.delete('logs');
      this.activeLogLevel = logLevel;
    }

    this.openSocket('traffic', endpoint, '/traffic', undefined, (raw) => {
      const parsed = JSON.parse(raw) as RawTrafficMessage;
      const point: TrafficPoint = {
        ts: Date.now(),
        up: Number(parsed.up) || 0,
        down: Number(parsed.down) || 0
      };
      this.traffic = point;
      this.history.push(point);
      if (this.history.length > MAX_TRAFFIC_HISTORY) {
        this.history.splice(0, this.history.length - MAX_TRAFFIC_HISTORY);
      }
    });

    this.openSocket('memory', endpoint, '/memory', undefined, (raw) => {
      const parsed = JSON.parse(raw) as RawMemoryMessage;
      this.memoryBytes = Number(parsed.inuse) || 0;
    });

    this.openSocket('connections', endpoint, '/connections', undefined, (raw) => {
      const parsed = JSON.parse(raw) as RawConnectionsMessage;
      this.uploadTotal = Number(parsed.uploadTotal) || 0;
      this.downloadTotal = Number(parsed.downloadTotal) || 0;
      const incoming = Array.isArray(parsed.connections) ? parsed.connections : [];
      const nextActive = new Map<string, ConnectionItem>();
      for (const conn of incoming) {
        if (conn && typeof conn.id === 'string') {
          nextActive.set(conn.id, conn);
        }
      }
      const closed: ConnectionItem[] = [];
      for (const [id, prev] of this.activeConnections) {
        if (!nextActive.has(id)) closed.push(prev);
      }
      if (closed.length) {
        const closedAt = Date.now();
        const recent: ConnectionItem[] = closed.slice(-MAX_CLOSED_CONNECTIONS).reverse()
          .map(item => ({ ...item, closedAt }));
        this.closedConnections = recent.concat(this.closedConnections.slice(0, MAX_CLOSED_CONNECTIONS - recent.length));
      }
      this.activeConnections = nextActive;
    });

    if (logLevel !== 'silent') {
      this.openSocket('logs', endpoint, '/logs', { level: logLevel }, (raw) => {
        const parsed = JSON.parse(raw) as RawLogMessage;
        const rawType = parsed.type === 'debug' || parsed.type === 'info'
          || parsed.type === 'warning' || parsed.type === 'error'
          ? parsed.type
          : 'info';
        const entry: LogEntry = {
          id: this.nextLogId++,
          ts: Date.now(),
          type: rawType,
          payload: typeof parsed.payload === 'string' ? parsed.payload : String(parsed.payload ?? '')
        };
        this.logs.push(entry);
        if (this.logs.length > MAX_LOGS) {
          this.logs.splice(0, this.logs.length - MAX_LOGS);
        }
      });
    }

    this.refreshIdleTimer();
  }

  poll(options?: TelemetryPollOptions): TelemetryPayload {
    if (options?.clearLogs) this.logs = [];
    if (options?.clearClosed) this.closedConnections = [];

    this.ensureConnected(options?.logLevel ?? this.activeLogLevel);

    const sinceLogId = options?.sinceLogId;
    const logs = sinceLogId !== undefined
      ? this.logs.filter((entry) => entry.id > sinceLogId)
      : [...this.logs];
    const lastLogId = this.logs.length > 0 ? this.logs[this.logs.length - 1]!.id : (sinceLogId ?? 0);

    return {
      traffic: { ...this.traffic },
      history: [...this.history],
      memoryBytes: this.memoryBytes,
      uploadTotal: this.uploadTotal,
      downloadTotal: this.downloadTotal,
      activeConnections: [...this.activeConnections.values()],
      closedConnections: [...this.closedConnections],
      logs,
      lastLogId
    };
  }

  getActiveSocketCount(): number {
    return this.sockets.size;
  }

  async testSites(sites: TestSiteItem[], settings: Settings, timeoutMs = 8000): Promise<SiteTestResult[]> {
    const results = new Array<SiteTestResult>(sites.length);
    const concurrency = 4;
    let cursor = 0;

    const worker = async () => {
      while (cursor < sites.length) {
        const index = cursor++;
        const site = sites[index]!;
        const testedAt = Date.now();
        try {
          const parsedUrl = new URL(site.url);
          if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            throw new Error('Only HTTP/HTTPS URLs are supported');
          }
          const probe = await httpProbe(parsedUrl, {
            proxyPort: settings.mixedPort,
            timeoutMs,
            readBody: false
          });
          results[index] = {
            id: site.id,
            name: site.name,
            url: site.url,
            ok: probe.statusCode >= 200 && probe.statusCode < 500,
            statusCode: probe.statusCode,
            delayMs: probe.delayMs,
            testedAt
          };
        } catch (error) {
          results[index] = {
            id: site.id,
            name: site.name,
            url: site.url,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            testedAt
          };
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, sites.length)) }, () => worker()));
    return results;
  }

  async testIp(
    settings: Settings,
    options?: { providers?: string[]; timeoutMs?: number }
  ): Promise<IpInfoResult> {
    const providers = options?.providers ?? [...DEFAULT_IP_PROVIDERS];
    const timeoutMs = options?.timeoutMs ?? 8000;
    const errors: string[] = [];

    const proxyReady = settings.mixedPort > 0
      ? await isTcpPortListening('127.0.0.1', settings.mixedPort, 300)
      : false;
    const modes = proxyReady ? [true, false] : [false];

    for (const viaProxy of modes) {
      for (const providerUrl of providers) {
        try {
          const probe = await httpProbe(new URL(providerUrl), {
            proxyPort: viaProxy ? settings.mixedPort : undefined,
            timeoutMs,
            readBody: true
          });
          if (probe.statusCode < 200 || probe.statusCode >= 300) {
            errors.push(`${providerUrl}: HTTP ${probe.statusCode}`);
            continue;
          }
          const parsed = parseIpProviderPayload(probe.body);
          if (parsed) {
            return { ...parsed, viaProxy, checkedAt: Date.now() };
          }
          errors.push(`${providerUrl}: invalid IP response`);
        } catch (error) {
          errors.push(`${providerUrl}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    throw new Error(`Unable to determine exit IP (${errors.slice(0, 2).join('; ')})`);
  }

  dispose(): void {
    this.disposed = true;
    this.disconnectAll();
  }
}
