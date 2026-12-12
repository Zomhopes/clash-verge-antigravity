import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { basename, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import type { CoreStatus, ProfileItem, SubscriptionUserInfo } from '@clashtool/shared';
import { applyRuntimeConfig, buildRuntimeConfigObject, parseConfigMapping, type OverridePipelineHook } from './config-builder.js';
import type { CoreManager } from './core-manager.js';
import { MihomoApiClient } from './mihomo-api.js';
import type { AppPaths } from './paths.js';
import { PluginStore, writeFileAtomic } from './store.js';

type RemoteInput = {
  url: string; name?: string; userAgent?: string; updateIntervalHours?: number;
  useProxyForUpdate?: boolean; allowInsecure?: boolean;
};
type MetadataPatch = Partial<Pick<ProfileItem, 'name' | 'url' | 'updateIntervalHours' | 'useProxyForUpdate'
  | 'userAgent' | 'allowInsecure' | 'mergeOverrideId' | 'scriptOverrideId'>>;

export function parseSubscriptionUserInfo(header: string | null): SubscriptionUserInfo | undefined {
  if (!header) return undefined;
  const values = new Map<string, number>();
  for (const part of header.split(';')) {
    const match = /^\s*(upload|download|total|expire)\s*=\s*(\d+)\s*$/i.exec(part);
    if (match && Number.isSafeInteger(Number(match[2]))) values.set(match[1]!.toLowerCase(), Number(match[2]));
  }
  if (!values.size) return undefined;
  return {
    upload: values.get('upload') ?? 0, download: values.get('download') ?? 0, total: values.get('total') ?? 0,
    ...(values.has('expire') ? { expire: values.get('expire') } : {})
  };
}

function validateProfile(content: string): void {
  if (/^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(content)) {
    throw new Error('Subscription returned HTML instead of Clash YAML');
  }
  parseConfigMapping(content, 'Clash profile');
}

function subscriptionFilename(value: string | null): string | undefined {
  const encoded = /filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(value ?? '')?.[1]?.trim();
  if (encoded) {
    try { return decodeURIComponent(encoded); } catch { return encoded; }
  }
  return /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(value ?? '')?.slice(1).find(Boolean)?.trim();
}

export class ProfileManager {
  private readonly fetchFn: typeof fetch;
  private readonly overrideHook?: OverridePipelineHook;
  private pending = Promise.resolve();
  private schedulerTimer?: NodeJS.Timeout;
  private startupTimer?: NodeJS.Timeout;

  constructor(
    private readonly paths: AppPaths, private readonly store: PluginStore, private readonly coreManager: CoreManager,
    options?: { fetchFn?: typeof fetch; overrideHook?: OverridePipelineHook }
  ) {
    this.fetchFn = options?.fetchFn ?? fetch;
    this.overrideHook = options?.overrideHook;
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.pending.then(action);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  list(): ReturnType<PluginStore['loadProfiles']> {
    return this.store.loadProfiles();
  }

  private profile(id: string): ProfileItem {
    const item = this.list().items.find((profile) => profile.id === id);
    if (!item) throw new Error(`Unknown profile: ${id}`);
    return item;
  }

  private file(item: ProfileItem): string {
    return join(this.paths.profilesDir, basename(item.file));
  }

  private parseRedirectUrl(location: string, base: URL): URL {
    let next: URL;
    try {
      next = new URL(location, base);
    } catch {
      throw new Error('Invalid redirect location');
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new Error(`Blocked redirect to unsupported protocol: ${next.protocol}`);
    }
    return next;
  }

  private fetchDirectNode(
    targetUrl: URL, userAgent: string, allowInsecure: boolean, redirectsLeft = 5
  ): Promise<{ status: number; headers: Headers; body: string }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanups: Array<() => void> = [];
      const finish = (err: Error | null, res?: { status: number; headers: Headers; body: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (err) {
          for (const cleanup of cleanups) {
            try { cleanup(); } catch {}
          }
          reject(err);
        } else {
          resolve(res!);
        }
      };
      const timeout = setTimeout(() => finish(new Error('Subscription request timed out')), 15000);
      const reqFn = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = reqFn(targetUrl, {
        method: 'GET',
        headers: { 'User-Agent': userAgent, Connection: 'close' },
        ...(targetUrl.protocol === 'https:' ? { rejectUnauthorized: !allowInsecure } : {})
      }, (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (location && [301, 302, 303, 307, 308].includes(status) && redirectsLeft > 0) {
          res.destroy();
          clearTimeout(timeout);
          let nextUrl: URL;
          try {
            nextUrl = this.parseRedirectUrl(location, targetUrl);
          } catch (e) {
            finish(e instanceof Error ? e : new Error(String(e)));
            return;
          }
          this.fetchDirectNode(nextUrl, userAgent, allowInsecure, redirectsLeft - 1)
            .then((next) => finish(null, next), (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(', '));
          }
          finish(null, { status, headers, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (e) => finish(e));
      });
      cleanups.push(() => req.destroy());
      req.on('error', (e) => finish(e));
      req.end();
    });
  }

  private fetchViaLocalProxy(
    targetUrl: URL, proxyPort: number, userAgent: string, allowInsecure: boolean, redirectsLeft = 5
  ): Promise<{ status: number; headers: Headers; body: string }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanups: Array<() => void> = [];
      const finish = (err: Error | null, res?: { status: number; headers: Headers; body: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (err) {
          for (const cleanup of cleanups) {
            try { cleanup(); } catch {}
          }
          reject(err);
        } else {
          resolve(res!);
        }
      };
      const timeout = setTimeout(() => finish(new Error('Subscription proxy request timed out')), 15000);
      const collect = (res: import('node:http').IncomingMessage) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (location && [301, 302, 303, 307, 308].includes(status) && redirectsLeft > 0) {
          res.destroy();
          clearTimeout(timeout);
          let nextUrl: URL;
          try {
            nextUrl = this.parseRedirectUrl(location, targetUrl);
          } catch (e) {
            finish(e instanceof Error ? e : new Error(String(e)));
            return;
          }
          this.fetchViaLocalProxy(nextUrl, proxyPort, userAgent, allowInsecure, redirectsLeft - 1)
            .then((next) => finish(null, next), (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(', '));
          }
          finish(null, { status, headers, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (e) => finish(e));
      };
      if (targetUrl.protocol === 'http:') {
        const req = httpRequest({
          host: '127.0.0.1', port: proxyPort, method: 'GET', path: targetUrl.href,
          headers: { Host: targetUrl.host, 'User-Agent': userAgent, Connection: 'close' }
        }, collect);
        cleanups.push(() => req.destroy());
        req.on('error', (e) => finish(e));
        req.end();
        return;
      }
      const targetPort = Number(targetUrl.port) || 443;
      const rawHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
      const connectReq = httpRequest({
        host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: `${targetUrl.hostname}:${targetPort}`
      });
      cleanups.push(() => connectReq.destroy());
      connectReq.on('connect', (res, socket) => {
        cleanups.push(() => socket.destroy());
        socket.on('error', (e) => finish(e));
        if (res.statusCode !== 200) {
          socket.destroy();
          finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
          return;
        }
        try {
          const tlsSocket = tlsConnect({
            socket,
            ...(isIP(rawHost) === 0 ? { servername: rawHost } : { host: rawHost }),
            rejectUnauthorized: !allowInsecure
          });
          cleanups.push(() => tlsSocket.destroy());
          tlsSocket.on('error', (e) => finish(e));
          const req = httpsRequest({
            host: rawHost, port: targetPort, method: 'GET',
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: { Host: targetUrl.host, 'User-Agent': userAgent, Connection: 'close' },
            createConnection: () => tlsSocket
          }, collect);
          cleanups.push(() => req.destroy());
          req.on('error', (e) => {
            tlsSocket.destroy();
            finish(e);
          });
          req.end();
        } catch (err) {
          socket.destroy();
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
      connectReq.on('error', (e) => finish(e));
      connectReq.end();
    });
  }

  private async fetchProfile(url: string, userAgent: string, useProxy = false, allowInsecure = false) {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
      throw new Error('Subscription URL must use HTTP or HTTPS');
    }
    const ua = userAgent || 'clash-verge/v2';
    let status = 0;
    let headers: Headers;
    let content = '';
    if (useProxy && this.fetchFn === fetch) {
      const settings = this.store.loadSettings();
      const proxied = await this.fetchViaLocalProxy(endpoint, settings.mixedPort, ua, allowInsecure);
      status = proxied.status;
      headers = proxied.headers;
      content = proxied.body;
    } else if (allowInsecure && this.fetchFn === fetch) {
      const direct = await this.fetchDirectNode(endpoint, ua, true);
      status = direct.status;
      headers = direct.headers;
      content = direct.body;
    } else {
      const response = await this.fetchFn(endpoint.href, {
        headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(15000)
      });
      status = response.status;
      headers = response.headers;
      content = await response.text();
    }
    if (status < 200 || status >= 300) throw new Error(`Subscription request failed with HTTP ${status}`);
    validateProfile(content);
    return {
      content, name: subscriptionFilename(headers.get('content-disposition')) || endpoint.hostname,
      homeUrl: headers.get('profile-web-page-url') ?? undefined,
      userInfo: parseSubscriptionUserInfo(headers.get('subscription-userinfo'))
    };
  }

  private async apply(content: string | null, profile: ProfileItem | null): Promise<CoreStatus> {
    const settings = this.store.loadSettings();
    const runtime = this.paths.runtimeConfigFile;
    const previous = existsSync(runtime) ? readFileSync(runtime, 'utf8') : null;
    const result = await applyRuntimeConfig(this.paths, this.coreManager, settings, content, profile, this.overrideHook);
    if (!result.ok) throw new Error(result.validationOutput.trim() || result.error);
    let core: CoreStatus;
    try {
      core = await this.coreManager.reloadOrRestart(settings, false);
      if (!core.running || core.lastError) throw new Error(core.lastError || 'Mihomo did not start');
    } catch (error) {
      if (existsSync(runtime) && readFileSync(runtime, 'utf8') === result.yamlText) {
        if (previous === null) rmSync(runtime, { force: true });
        else writeFileAtomic(runtime, previous);
      }
      throw error;
    }
    const api = new MihomoApiClient(() => ({
      host: settings.controllerHost, port: settings.controllerPort, secret: settings.controllerSecret
    }));
    await Promise.allSettled(Object.entries(settings.selectedNodes).map(([group, node]) => api.selectProxy(group, node)));
    return core;
  }

  reapplyActive(): Promise<CoreStatus> {
    return this.serialize(async () => {
      const { items, activeProfileId } = this.list();
      const active = items.find((item) => item.id === activeProfileId) ?? null;
      return this.apply(active ? this.readFile(active.id) : null, active);
    });
  }

  async checkDueAutoUpdates(now = Date.now()): Promise<{ updated: string[]; failed: Array<{ id: string; error: string }> }> {
    const updated: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    const due = this.list().items.filter((item) =>
      item.type === 'remote' && !!item.url && item.updateIntervalHours > 0
      && now - item.updatedAt >= item.updateIntervalHours * 3600_000
    );
    for (const item of due) {
      try {
        await this.update(item.id);
        updated.push(item.id);
      } catch (error) {
        failed.push({ id: item.id, error: (error as Error).message });
      }
    }
    return { updated, failed };
  }

  startAutoUpdateScheduler(onError?: (error: unknown) => void, intervalMs = 5 * 60_000, startupDelayMs = 15_000): void {
    this.stopAutoUpdateScheduler();
    const runTick = () => {
      void this.checkDueAutoUpdates().catch((err) => onError?.(err));
    };
    this.startupTimer = setTimeout(runTick, startupDelayMs);
    this.startupTimer.unref();
    this.schedulerTimer = setInterval(runTick, intervalMs);
    this.schedulerTimer.unref();
  }

  stopAutoUpdateScheduler(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
  }

  private async add(item: ProfileItem, content: string): Promise<ProfileItem> {
    const activate = !this.list().activeProfileId;
    if (activate) await this.apply(content, item);
    writeFileAtomic(this.file(item), content);
    const state = this.list();
    this.store.saveProfiles({ activeProfileId: activate ? item.id : state.activeProfileId, items: [...state.items, item] });
    return item;
  }

  importUrl(input: RemoteInput): Promise<ProfileItem> {
    return this.serialize(async () => {
      const id = randomUUID();
      const userAgent = input.userAgent || 'clash-verge/v2';
      const remote = await this.fetchProfile(
        input.url, userAgent, input.useProxyForUpdate ?? false, input.allowInsecure ?? false
      );
      return this.add({
        id, type: 'remote', name: input.name || remote.name, url: input.url, file: `${id}.yaml`,
        updatedAt: Date.now(), updateIntervalHours: input.updateIntervalHours ?? 0, userAgent,
        useProxyForUpdate: input.useProxyForUpdate ?? false, allowInsecure: input.allowInsecure ?? false,
        userInfo: remote.userInfo, homeUrl: remote.homeUrl
      }, remote.content);
    });
  }

  importLocal(input: { name: string; content: string }): Promise<ProfileItem> {
    return this.serialize(async () => {
      validateProfile(input.content);
      const id = randomUUID();
      return this.add({
        id, type: 'local', name: input.name, file: `${id}.yaml`, updatedAt: Date.now(),
        updateIntervalHours: 0, userAgent: '', useProxyForUpdate: false, allowInsecure: false
      }, input.content);
    });
  }

  update(id: string): Promise<ProfileItem> {
    return this.serialize(async () => {
      const item = this.profile(id);
      if (item.type !== 'remote' || !item.url) throw new Error('Only remote profiles can be updated');
      const remote = await this.fetchProfile(item.url, item.userAgent, item.useProxyForUpdate, item.allowInsecure);
      if (this.list().activeProfileId === id) await this.apply(remote.content, item);
      writeFileAtomic(this.file(item), remote.content);
      const prev = this.profile(id);
      const next = {
        ...prev,
        updatedAt: Date.now(),
        userInfo: remote.userInfo ?? prev.userInfo,
        homeUrl: remote.homeUrl ?? prev.homeUrl
      };
      const state = this.list();
      this.store.saveProfiles({ ...state, items: state.items.map((profile) => profile.id === id ? next : profile) });
      return next;
    });
  }

  async updateAll(): Promise<{ updated: string[]; failed: Array<{ id: string; error: string }> }> {
    const updated: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const item of this.list().items.filter((profile) => profile.type === 'remote')) {
      try {
        await this.update(item.id);
        updated.push(item.id);
      } catch (error) {
        failed.push({ id: item.id, error: (error as Error).message });
      }
    }
    return { updated, failed };
  }

  select(id: string): Promise<{ activeProfileId: string; core: CoreStatus }> {
    return this.serialize(async () => {
      const item = this.profile(id);
      const core = await this.apply(readFileSync(this.file(item), 'utf8'), item);
      this.store.saveProfiles({ ...this.list(), activeProfileId: id });
      return { activeProfileId: id, core };
    });
  }

  editMeta(id: string, patch: MetadataPatch): ProfileItem {
    const next = { ...this.profile(id), ...patch };
    const state = this.list();
    this.store.saveProfiles({ ...state, items: state.items.map((profile) => profile.id === id ? next : profile) });
    return next;
  }

  readFile(id: string): string {
    return readFileSync(this.file(this.profile(id)), 'utf8');
  }

  saveFile(id: string, content: string): Promise<void> {
    return this.serialize(async () => {
      const item = this.profile(id);
      validateProfile(content);
      if (this.list().activeProfileId === id) await this.apply(content, item);
      writeFileAtomic(this.file(item), content);
    });
  }

  remove(id: string): Promise<void> {
    return this.serialize(async () => {
      const item = this.profile(id);
      const active = this.list().activeProfileId === id;
      let replacement: ProfileItem | undefined;
      if (active) {
        replacement = this.list().items.find((profile) => profile.id !== id);
        await this.apply(replacement ? this.readFile(replacement.id) : null, replacement ?? null);
      }
      const state = this.list();
      this.store.saveProfiles({
        activeProfileId: active ? replacement?.id ?? null : state.activeProfileId,
        items: state.items.filter((profile) => profile.id !== id)
      });
      rmSync(this.file(item), { force: true });
    });
  }

  async getRuntimePreview(id?: string): Promise<string> {
    if (!id && existsSync(this.paths.runtimeConfigFile)) return readFileSync(this.paths.runtimeConfigFile, 'utf8');
    const profileId = id ?? this.list().activeProfileId;
    const profile = profileId ? this.profile(profileId) : null;
    return (await buildRuntimeConfigObject(
      profile ? this.readFile(profile.id) : null, this.store.loadSettings(), profile, this.overrideHook
    )).yamlText;
  }
}
