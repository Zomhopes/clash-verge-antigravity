import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import quickJsVariant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import type { OverrideDryRunResult, OverrideItem, OverrideKind, ProfileItem } from '@clashtool/shared';
import { buildRuntimeConfigObject, parseConfigMapping, type OverridePipelineHook } from './config-builder.js';
import type { CoreManager } from './core-manager.js';
import type { AppPaths } from './paths.js';
import { PluginStore, writeFileAtomic } from './store.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CONSOLE_LOGS = 200;
const MAX_LOG_LENGTH = 2000;
const DEFAULT_SCRIPT_TIMEOUT_MS = 3000;

export interface SaveOverrideInput {
  id?: string;
  name: string;
  kind: OverrideKind;
  scope: 'global' | 'profile';
  enabled?: boolean;
  content: string;
}

export interface DryRunOverrideInput {
  profileId?: string;
  draft?: {
    id?: string;
    name?: string;
    kind: OverrideKind;
    scope: 'global' | 'profile';
    enabled?: boolean;
    content: string;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function safeFileName(file: string): string {
  const base = basename(file);
  if (!base || base !== file || base.includes('..')) {
    throw new Error(`Invalid override filename: ${file}`);
  }
  return base;
}

export function mergeYamlConfig(
  baseConfig: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const target: Record<string, unknown> = cloneJsonValue(baseConfig);
  const ancestors = new Set<object>();
  const applyObject = (dest: Record<string, unknown>, src: Record<string, unknown>): void => {
    if (ancestors.has(src)) throw new Error('Circular YAML merge alias');
    ancestors.add(src);
    for (const [key, value] of Object.entries(src)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (key.startsWith('prepend-') && Array.isArray(value)) {
        const field = key.slice('prepend-'.length);
        if (!field || FORBIDDEN_KEYS.has(field)) continue;
        const current = Array.isArray(dest[field]) ? dest[field] as unknown[] : [];
        dest[field] = [...cloneJsonValue(value), ...current];
        continue;
      }
      if (key.startsWith('append-') && Array.isArray(value)) {
        const field = key.slice('append-'.length);
        if (!field || FORBIDDEN_KEYS.has(field)) continue;
        const current = Array.isArray(dest[field]) ? dest[field] as unknown[] : [];
        dest[field] = [...current, ...cloneJsonValue(value)];
        continue;
      }
      if (isPlainObject(value)) {
        const existing = isPlainObject(dest[key]) ? dest[key] as Record<string, unknown> : {};
        const next: Record<string, unknown> = { ...existing };
        applyObject(next, value);
        dest[key] = next;
      } else {
        dest[key] = value === undefined ? undefined : cloneJsonValue(value);
      }
    }
    ancestors.delete(src);
  };
  applyObject(target, patch);
  return target;
}

const quickJs = await newQuickJSWASMModuleFromVariant(quickJsVariant);

function runGuest(source: string, timeoutMs: number, compileOnly = false): string {
  const context = quickJs.newContext();
  try {
    const deadline = Date.now() + timeoutMs;
    context.runtime.setMemoryLimit(64 * 1024 * 1024);
    context.runtime.setMaxStackSize(512 * 1024);
    context.runtime.setInterruptHandler(() => Date.now() >= deadline);
    const result = context.evalCode(source, 'clash-override.js', { type: 'global', compileOnly });
    try {
      if (Date.now() >= deadline) throw new Error('Override script timed out');
      if (result.error) {
        const message = context.getProp(result.error, 'message');
        try {
          throw new Error(context.typeof(message) === 'string' ? context.getString(message) : 'Override script failed');
        } finally {
          message.dispose();
        }
      }
      if (compileOnly) return '';
      if (context.typeof(result.value) !== 'string') throw new Error('Expected a serialized override result');
      return context.getString(result.value);
    } finally {
      result.dispose();
    }
  } finally {
    context.dispose();
  }
}

export function executeScriptOverride(
  config: Record<string, unknown>,
  scriptSource: string,
  profileName: string,
  timeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS
): { config: Record<string, unknown>; consoleLogs: string[] } {
  // A fresh WASM runtime per evaluation, with no host bindings or module loader.
  const wrappedSource = `
"use strict";
{
  const __inputJson = ${JSON.stringify(JSON.stringify(config))};
  const __profileName = ${JSON.stringify(profileName)};
  const deny = () => { throw new Error('Dynamic code generation is disabled'); };
  for (const fn of [function(){}, async function(){}, function*(){}, async function*(){}]) {
    Object.defineProperty(Object.getPrototypeOf(fn), 'constructor', { value: deny });
  }
  globalThis.eval = deny;
  globalThis.Function = new Proxy(Function, { apply: deny, construct: deny });
  const __ctLogs = [];
  const __ctStringify = JSON.stringify;
  const log = (level) => (...args) => {
    if (__ctLogs.length >= ${MAX_CONSOLE_LOGS}) return;
    const text = args.map(item => {
      if (item === null || typeof item !== 'object') return String(item);
      try { return __ctStringify(item); } catch { return String(item); }
    }).join(' ');
    const prefix = level === 'log' ? '' : '[' + level + '] ';
    __ctLogs.push(prefix + (text.length > ${MAX_LOG_LENGTH} ? text.slice(0, ${MAX_LOG_LENGTH}) + '…' : text));
  };
  globalThis.console = { log: log('log'), info: log('info'), warn: log('warn'), error: log('error') };
  try {
    ${scriptSource}
    ;if (typeof main !== 'function') {
      throw new Error('Override script must define a main(config, profileName) function');
    }
    const __ctOutput = main(JSON.parse(__inputJson), __profileName);
    if (__ctOutput instanceof Promise) {
      __ctOutput.catch(() => {});
      throw new Error('Override main must be synchronous');
    }
    __ctStringify({ config: __ctOutput, consoleLogs: __ctLogs });
  } catch (error) {
    __ctStringify({ error: String(error?.message ?? error) });
  }
}
`;

  const rawOutput = runGuest(wrappedSource, timeoutMs);
  const parsed = JSON.parse(rawOutput) as { config?: unknown; consoleLogs: string[]; error?: string };
  if (parsed.error !== undefined) throw new Error(parsed.error);
  if (!Array.isArray(parsed.consoleLogs) || parsed.consoleLogs.length > MAX_CONSOLE_LOGS
    || parsed.consoleLogs.some(line => typeof line !== 'string' || line.length > MAX_LOG_LENGTH + 10)) {
    throw new Error('Invalid override console output');
  }
  if (!isPlainObject(parsed.config)) {
    throw new Error('Override script must return a plain config object');
  }
  return { config: parsed.config, consoleLogs: parsed.consoleLogs };
}

export class OverrideEngine {
  private readonly scriptTimeoutMs: number;

  constructor(
    private readonly paths: AppPaths,
    private readonly store: PluginStore,
    private readonly coreManager: CoreManager,
    options?: { scriptTimeoutMs?: number }
  ) {
    this.scriptTimeoutMs = options?.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  }

  list(): OverrideItem[] {
    return this.store.loadOverrides();
  }

  private getItem(id: string): OverrideItem {
    const item = this.list().find((entry) => entry.id === id);
    if (!item) throw new Error(`Unknown override: ${id}`);
    return item;
  }

  private filePath(item: OverrideItem): string {
    return join(this.paths.overridesDir, safeFileName(item.file));
  }

  read(id: string): { item: OverrideItem; content: string } {
    const item = this.getItem(id);
    const path = this.filePath(item);
    const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
    return { item, content };
  }

  validateSource(kind: OverrideKind, content: string): void {
    if (kind === 'merge') {
      if (content.trim()) parseConfigMapping(content, 'Merge override');
      return;
    }
    runGuest(`"use strict";\n${content}`, this.scriptTimeoutMs, true);
  }

  save(input: SaveOverrideInput): OverrideItem {
    const trimmedName = input.name.trim();
    if (!trimmedName) throw new Error('Override name is required');
    this.validateSource(input.kind, input.content);

    const items = this.list();
    const existing = input.id ? items.find((entry) => entry.id === input.id) : undefined;
    if (input.id && !existing) throw new Error(`Unknown override: ${input.id}`);

    const id = existing?.id ?? randomUUID();
    const ext = input.kind === 'merge' ? 'yaml' : 'js';
    const nextFile = `${id}.${ext}`;
    const nextItem: OverrideItem = {
      id,
      name: trimmedName,
      kind: input.kind,
      scope: input.scope,
      file: nextFile,
      enabled: input.enabled ?? existing?.enabled ?? true,
      updatedAt: Date.now()
    };

    writeFileAtomic(this.filePath(nextItem), input.content);
    if (existing && existing.file !== nextFile) {
      rmSync(this.filePath(existing), { force: true });
    }
    const nextList = existing
      ? items.map((entry) => (entry.id === id ? nextItem : entry))
      : [...items, nextItem];
    this.store.saveOverrides(nextList);
    return nextItem;
  }

  restoreSnapshot(previousItems: OverrideItem[], previousFile: { path: string; content: string | null }): void {
    this.store.saveOverrides(previousItems);
    if (previousFile.content === null) {
      rmSync(previousFile.path, { force: true });
    } else {
      writeFileAtomic(previousFile.path, previousFile.content);
    }
  }

  remove(id: string): { removed: OverrideItem; affectedActive: boolean } {
    const items = this.list();
    const target = items.find((entry) => entry.id === id);
    if (!target) throw new Error(`Unknown override: ${id}`);

    this.store.saveOverrides(items.filter((entry) => entry.id !== id));
    rmSync(this.filePath(target), { force: true });

    const profilesState = this.store.loadProfiles();
    let affectedActive = target.scope === 'global' && target.enabled;
    let profilesChanged = false;
    const updatedProfiles = profilesState.items.map((profile) => {
      const clearMerge = profile.mergeOverrideId === id;
      const clearScript = profile.scriptOverrideId === id;
      if (!clearMerge && !clearScript) return profile;
      profilesChanged = true;
      if (profile.id === profilesState.activeProfileId) affectedActive = true;
      return {
        ...profile,
        ...(clearMerge ? { mergeOverrideId: undefined } : {}),
        ...(clearScript ? { scriptOverrideId: undefined } : {})
      };
    });
    if (profilesChanged) {
      this.store.saveProfiles({ ...profilesState, items: updatedProfiles });
    }
    return { removed: target, affectedActive };
  }

  private readContentFromDisk(item: OverrideItem): string {
    const path = this.filePath(item);
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  }

  private createHookWithOverrides(
    items: OverrideItem[],
    contentOverrides?: Map<string, string>,
    forcedProfileDraft?: { id: string; kind: OverrideKind }
  ): OverridePipelineHook {
    const getContent = (item: OverrideItem): string => {
      if (contentOverrides?.has(item.id)) return contentOverrides.get(item.id)!;
      return this.readContentFromDisk(item);
    };

    const applyMerge = (current: Record<string, unknown>, item: OverrideItem): Record<string, unknown> => {
      const source = getContent(item);
      if (!source.trim()) return current;
      const patch = parseConfigMapping(source, `Merge override "${item.name}"`);
      return mergeYamlConfig(current, patch);
    };

    const applyScript = (
      current: Record<string, unknown>,
      item: OverrideItem,
      profileName: string,
      logs: string[]
    ): Record<string, unknown> => {
      const source = getContent(item);
      if (!source.trim()) return current;
      const executed = executeScriptOverride(current, source, profileName, this.scriptTimeoutMs);
      for (const line of executed.consoleLogs) {
        logs.push(`[${item.name}] ${line}`);
      }
      return executed.config;
    };

    return async (config, { profile }) => {
      let current = cloneJsonValue(config);
      const consoleLogs: string[] = [];
      const profileName = profile?.name ?? 'Default';

      const appliedGlobalIds = new Set<string>();

      // 1. Global Merge overrides
      for (const item of items) {
        if (item.scope === 'global' && item.enabled && item.kind === 'merge') {
          current = applyMerge(current, item);
          appliedGlobalIds.add(item.id);
        }
      }

      // 2. Global JS Script overrides
      for (const item of items) {
        if (item.scope === 'global' && item.enabled && item.kind === 'script') {
          current = applyScript(current, item, profileName, consoleLogs);
          appliedGlobalIds.add(item.id);
        }
      }

      // 3. Profile-bound Merge override
      const mergeId = forcedProfileDraft?.kind === 'merge' ? forcedProfileDraft.id : profile?.mergeOverrideId;
      if (mergeId && !appliedGlobalIds.has(mergeId)) {
        const mergeItem = items.find((entry) => entry.id === mergeId && entry.kind === 'merge');
        if (mergeItem && (mergeItem.enabled || forcedProfileDraft?.id === mergeId)) {
          current = applyMerge(current, mergeItem);
        }
      }

      // 4. Profile-bound JS Script override
      const scriptId = forcedProfileDraft?.kind === 'script' ? forcedProfileDraft.id : profile?.scriptOverrideId;
      if (scriptId && !appliedGlobalIds.has(scriptId)) {
        const scriptItem = items.find((entry) => entry.id === scriptId && entry.kind === 'script');
        if (scriptItem && (scriptItem.enabled || forcedProfileDraft?.id === scriptId)) {
          current = applyScript(current, scriptItem, profileName, consoleLogs);
        }
      }

      return { config: current, consoleLogs };
    };
  }

  createHook(): OverridePipelineHook {
    return (config, context) => this.createHookWithOverrides(this.list())(config, context);
  }

  async dryRun(
    input: DryRunOverrideInput,
    readProfileYaml: (profile: ProfileItem) => string
  ): Promise<OverrideDryRunResult> {
    const settings = this.store.loadSettings();
    const profilesState = this.store.loadProfiles();
    const targetProfileId = input.profileId ?? profilesState.activeProfileId;
    const profile = targetProfileId
      ? profilesState.items.find((entry) => entry.id === targetProfileId) ?? null
      : null;

    let items = this.list();
    const contentOverrides = new Map<string, string>();
    let forcedProfileDraft: { id: string; kind: OverrideKind } | undefined;

    if (input.draft) {
      const draftId = input.draft.id || '__draft__';
      const draftItem: OverrideItem = {
        id: draftId,
        name: input.draft.name?.trim() || 'Draft',
        kind: input.draft.kind,
        scope: input.draft.scope,
        file: `${draftId}.${input.draft.kind === 'merge' ? 'yaml' : 'js'}`,
        enabled: input.draft.enabled ?? true,
        updatedAt: Date.now()
      };
      contentOverrides.set(draftId, input.draft.content);
      const exists = items.some((entry) => entry.id === draftId);
      items = exists
        ? items.map((entry) => (entry.id === draftId ? draftItem : entry))
        : [...items, draftItem];
      if (draftItem.scope === 'profile') {
        forcedProfileDraft = { id: draftId, kind: draftItem.kind };
      }
    }

    const hook = this.createHookWithOverrides(items, contentOverrides, forcedProfileDraft);
    const tempCandidate = `${this.paths.runtimeCandidateFile}.dryrun.${randomBytes(6).toString('hex')}.yaml`;
    let mergedYaml = '';
    let consoleLogs: string[] = [];

    try {
      if (targetProfileId && !profile) throw new Error(`Unknown profile: ${targetProfileId}`);
      const sourceYaml = profile ? readProfileYaml(profile) : null;
      const built = await buildRuntimeConfigObject(sourceYaml, settings, profile, hook);
      mergedYaml = built.yamlText;
      consoleLogs = built.consoleLogs;
      writeFileAtomic(tempCandidate, mergedYaml);
      const validation = await this.coreManager.validateConfig(tempCandidate);
      return {
        valid: validation.ok,
        mergedYaml,
        consoleLogs,
        validationOutput: validation.output,
        ...(validation.ok ? {} : { error: validation.output.trim() || 'Mihomo rejected the synthesized config' })
      };
    } catch (error) {
      return {
        valid: false,
        mergedYaml,
        consoleLogs,
        error: error instanceof Error ? error.message : String(error)
      };
    } finally {
      rmSync(tempCandidate, { force: true });
    }
  }
}
