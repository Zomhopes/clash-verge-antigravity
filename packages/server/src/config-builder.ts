import { randomUUID } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import type { ProfileItem, Settings } from '@clashtool/shared';
import { parse, stringify } from 'yaml';
import type { CoreManager } from './core-manager.js';
import { controllerAddress } from './mihomo-api.js';
import type { AppPaths } from './paths.js';
import { writeFileAtomic } from './store.js';

export type OverridePipelineHook = (
  config: Record<string, unknown>, context: { profile: ProfileItem | null; settings: Settings }
) => Promise<{ config: Record<string, unknown>; consoleLogs: string[] }>;

export function parseConfigMapping(source: string, label: string): Record<string, unknown> {
  const value: unknown = parse(source);
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${label} must be a YAML mapping`);
  }
  return value as Record<string, unknown>;
}

function isPlainMapping(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function buildDefaultDnsBlock(dns: Settings['dns']): Record<string, unknown> {
  return {
    enable: dns.enable,
    ipv6: dns.ipv6,
    'enhanced-mode': dns.enhancedMode,
    'fake-ip-range': dns.fakeIpRange,
    'fake-ip-filter': dns.fakeIpFilter,
    'default-nameserver': dns.defaultNameserver,
    nameserver: dns.nameserver,
    fallback: dns.fallback,
    'fallback-filter': { geoip: dns.fallbackFilterGeoip, 'geoip-code': dns.fallbackFilterGeoipCode }
  };
}

export async function buildRuntimeConfigObject(
  sourceYaml: string | null, settings: Settings, profile: ProfileItem | null, overrideHook?: OverridePipelineHook
): Promise<{ config: Record<string, unknown>; yamlText: string; consoleLogs: string[] }> {
  const source = sourceYaml?.trim() ? parseConfigMapping(sourceYaml, 'Clash config')
    : { proxies: [], 'proxy-groups': [], rules: ['MATCH,DIRECT'] };
  const overridden = overrideHook ? await overrideHook(source, { profile, settings }) : { config: source, consoleLogs: [] };
  const { dns, tun } = settings;
  const baseConfig: Record<string, unknown> = { ...overridden.config };
  // Strip unmanaged listener/controller keys from subscriptions so they cannot collide with local ports.
  if (settings.httpPort === undefined) delete baseConfig.port;
  if (settings.socksPort === undefined) delete baseConfig['socks-port'];
  delete baseConfig['external-controller-unix'];
  delete baseConfig['external-controller-tls'];

  const existingTun = isPlainMapping(baseConfig.tun) ? baseConfig.tun : {};
  const existingProfile = isPlainMapping(baseConfig.profile) ? baseConfig.profile : {};

  const config: Record<string, unknown> = {
    ...baseConfig,
    'mixed-port': settings.mixedPort,
    ...(settings.httpPort === undefined ? {} : { port: settings.httpPort }),
    ...(settings.socksPort === undefined ? {} : { 'socks-port': settings.socksPort }),
    'allow-lan': settings.allowLan,
    ipv6: settings.ipv6,
    mode: settings.mode,
    'log-level': settings.logLevel,
    'unified-delay': settings.unifiedDelay,
    'tcp-concurrent': settings.tcpConcurrent,
    'find-process-mode': settings.findProcessMode,
    'geodata-mode': settings.geodataMode,
    'external-controller': controllerAddress(settings.controllerHost, settings.controllerPort),
    secret: settings.controllerSecret,
    profile: {
      'store-selected': true,
      ...existingProfile
    },
    tun: {
      ...existingTun,
      enable: tun.enable, stack: tun.stack, device: tun.device, 'auto-route': tun.autoRoute,
      'strict-route': tun.strictRoute, 'auto-detect-interface': tun.autoDetectInterface,
      'dns-hijack': tun.dnsHijack, mtu: tun.mtu
    }
  };
  if (dns.override) {
    if (dns.rawYaml?.trim()) {
      const parsedDns = parseConfigMapping(dns.rawYaml, 'DNS override');
      config.dns = Object.keys(parsedDns).length === 1 && isPlainMapping(parsedDns.dns)
        ? parsedDns.dns
        : parsedDns;
    } else {
      config.dns = buildDefaultDnsBlock(dns);
    }
  } else if (tun.enable) {
    const existingDns = isPlainMapping(config.dns) ? config.dns : undefined;
    if (!existingDns || existingDns.enable !== true) {
      config.dns = {
        ...buildDefaultDnsBlock({ ...dns, enable: true }),
        ...(existingDns ?? {}),
        enable: true
      };
    }
  }
  return { config, yamlText: stringify(config), consoleLogs: overridden.consoleLogs };
}

export async function applyRuntimeConfig(
  paths: AppPaths, coreManager: CoreManager, settings: Settings, sourceYaml: string | null,
  profile: ProfileItem | null, overrideHook?: OverridePipelineHook
): Promise<{ ok: boolean; yamlText: string; validationOutput: string; error?: string }> {
  const candidate = `${paths.runtimeCandidateFile}.${randomUUID()}.yaml`;
  let yamlText = '';
  let validationOutput = '';
  try {
    ({ yamlText } = await buildRuntimeConfigObject(sourceYaml, settings, profile, overrideHook));
    writeFileAtomic(candidate, yamlText);
    const validation = await coreManager.validateConfig(candidate);
    validationOutput = validation.output;
    if (!validation.ok) throw new Error('Mihomo rejected the runtime config');
    renameSync(candidate, paths.runtimeConfigFile);
    return { ok: true, yamlText, validationOutput };
  } catch (error) {
    rmSync(candidate, { force: true });
    return { ok: false, yamlText, validationOutput, error: (error as Error).message };
  }
}
