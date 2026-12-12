import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { APP_WATCHER_LABEL } from '@clashtool/shared';
import type { AppPaths } from './paths.js';
import { PluginStore, writeFileAtomic } from './store.js';

const execFileAsync = promisify(execFile);
export const ANTIGRAVITY_BUNDLE_ID = 'com.google.antigravity';

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function resolveStableNodeBinary(): string {
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (existsSync(candidate)) return candidate;
  }
  return process.execPath;
}

const ANTIGRAVITY_MAIN_RE = /\/Antigravity\.app\/Contents\/MacOS\/Antigravity$/;

export function parseAntigravityPidsFromPs(stdout: string): number[] {
  const pids: number[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !ANTIGRAVITY_MAIN_RE.test(line)) continue;
    const match = /^(\d+)\s+/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

export async function findAntigravityPids(): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,comm='], {
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024
    });
    return parseAntigravityPidsFromPs(stdout);
  } catch {
    return [];
  }
}

export function generateWatcherPlist(nodePath: string, serverScriptPath: string, paths: AppPaths): string {
  const args = [
    nodePath,
    serverScriptPath,
    '--app-watcher',
    `--plugin-root=${paths.pluginRoot}`,
    `--data-dir=${paths.dataDir}`
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key><string>${xmlEscape(APP_WATCHER_LABEL)}</string>`,
    '  <key>ProgramArguments</key><array>',
    ...args.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    '  </array>',
    `  <key>WorkingDirectory</key><string>${xmlEscape(paths.dataDir)}</string>`,
    '  <key>EnvironmentVariables</key><dict>',
    '    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
    '    <key>NODE_USE_ENV_PROXY</key><string>0</string>',
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>ThrottleInterval</key><integer>2</integer>',
    `  <key>StandardOutPath</key><string>${xmlEscape(paths.watcherLog)}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(paths.watcherLog)}</string>`,
    '</dict></plist>',
    ''
  ].join('\n');
}

function launchctlDomain(): string {
  return `gui/${process.getuid?.() ?? 0}`;
}

function launchctlService(): string {
  return `${launchctlDomain()}/${APP_WATCHER_LABEL}`;
}

async function isWatcherLoaded(): Promise<boolean> {
  try {
    await execFileAsync('/bin/launchctl', ['print', launchctlService()], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function installAppWatcher(
  paths: AppPaths,
  serverScriptPath: string,
  options?: { forceRestart?: boolean }
): Promise<void> {
  if (process.platform !== 'darwin') return;
  const plist = generateWatcherPlist(resolveStableNodeBinary(), serverScriptPath, paths);
  let unchanged = false;
  try {
    unchanged = existsSync(paths.watcherPlist) && readFileSync(paths.watcherPlist, 'utf8') === plist;
  } catch {
    unchanged = false;
  }
  const loaded = await isWatcherLoaded();
  let scriptNewerThanWatcher = false;
  try {
    const lockFile = `${paths.dataDir}/app-watcher.lock`;
    if (existsSync(lockFile) && existsSync(serverScriptPath)) {
      const parsed = JSON.parse(readFileSync(lockFile, 'utf8')) as { startedAt?: number };
      if (typeof parsed.startedAt === 'number') {
        scriptNewerThanWatcher = statSync(serverScriptPath).mtimeMs > parsed.startedAt;
      }
    }
  } catch {
    scriptNewerThanWatcher = false;
  }
  if (unchanged && loaded && !options?.forceRestart && !scriptNewerThanWatcher) return;
  writeFileAtomic(paths.watcherPlist, plist);
  if (loaded) {
    let prevPid: number | undefined;
    try {
      const parsed = JSON.parse(readFileSync(`${paths.dataDir}/app-watcher.lock`, 'utf8')) as { pid?: number };
      if (typeof parsed.pid === 'number' && parsed.pid > 0) prevPid = parsed.pid;
    } catch {}
    await execFileAsync('/bin/launchctl', ['bootout', launchctlService()], { timeout: 3000 }).catch(() => {});
    const waitDeadline = Date.now() + 2500;
    while (Date.now() < waitDeadline) {
      const pidGone = !prevPid || !isPidAlive(prevPid);
      if (pidGone && !(await isWatcherLoaded())) break;
      await delay(25);
    }
  }
  await execFileAsync('/bin/launchctl', ['enable', launchctlService()], { timeout: 3000 }).catch(() => {});
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await execFileAsync('/bin/launchctl', ['bootstrap', launchctlDomain(), paths.watcherPlist], { timeout: 5000 });
      return;
    } catch {
      await execFileAsync('/bin/launchctl', ['bootout', launchctlService()], { timeout: 3000 }).catch(() => {});
      await delay(250);
    }
  }
}

export async function uninstallAppWatcher(paths: AppPaths): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('/bin/launchctl', ['bootout', launchctlService()], { timeout: 3000 }).catch(() => {});
  }
  try { rmSync(paths.watcherPlist, { force: true }); } catch {}
}

export interface WorkspaceAppEvent {
  type: 'willLaunch' | 'didLaunch' | 'didTerminate';
  pid: number;
}

function buildWorkspaceBridgeScript(bundleId: string): string {
  return `
ObjC.import("AppKit");
ObjC.import("Foundation");
ObjC.import("stdlib");
ObjC.import("unistd");
const stdout = $.NSFileHandle.fileHandleWithStandardOutput;
function emit(line) {
  stdout.writeData($(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
}
const targetBid = ${JSON.stringify(bundleId)};
ObjC.registerSubclass({
  name: "ClashAgyWorkspaceObserver",
  methods: {
    "onEvent:": {
      types: ["void", ["id"]],
      implementation: function(note) {
        const name = ObjC.unwrap(note.name);
        const info = note.userInfo;
        const app = info ? info.objectForKey($("NSWorkspaceApplicationKey")) : null;
        const bid = app ? ObjC.unwrap(app.bundleIdentifier) : "";
        if (bid === targetBid) {
          emit(name + " " + app.processIdentifier);
        }
      }
    },
    "checkParent:": {
      types: ["void", ["id"]],
      implementation: function() {
        if ($.getppid() <= 1) $.exit(0);
      }
    }
  }
});
const observer = $.ClashAgyWorkspaceObserver.alloc.init;
const nc = $.NSWorkspace.sharedWorkspace.notificationCenter;
for (const ev of [
  "NSWorkspaceWillLaunchApplicationNotification",
  "NSWorkspaceDidLaunchApplicationNotification",
  "NSWorkspaceDidTerminateApplicationNotification"
]) {
  nc.addObserverSelectorNameObject(observer, "onEvent:", $(ev), $());
}
$.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(5.0, observer, "checkParent:", $(), true);
emit("READY");
$.NSRunLoop.currentRunLoop.run();
`;
}

function startWorkspaceEventBridge(
  bundleId: string,
  onEvent: (event: WorkspaceAppEvent) => void,
  log?: (message: string) => void
): { stop: () => void } {
  let stopped = false;
  let child: ChildProcess | undefined;

  const launch = () => {
    if (stopped) return;
    try {
      const proc = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', buildWorkspaceBridgeScript(bundleId)], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      child = proc;
      if (proc.stdout) {
        const rl = createInterface({ input: proc.stdout });
        rl.on('line', (raw) => {
          const line = raw.trim();
          if (!line) return;
          if (line === 'READY') {
            log?.('NSWorkspace event bridge ready');
            return;
          }
          const [evName, pidText] = line.split(/\s+/);
          const pid = Number(pidText);
          const parsedPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
          if (evName === 'NSWorkspaceWillLaunchApplicationNotification') {
            onEvent({ type: 'willLaunch', pid: parsedPid });
          } else if (evName === 'NSWorkspaceDidLaunchApplicationNotification') {
            onEvent({ type: 'didLaunch', pid: parsedPid });
          } else if (evName === 'NSWorkspaceDidTerminateApplicationNotification') {
            onEvent({ type: 'didTerminate', pid: parsedPid });
          }
        });
      }
      proc.once('exit', () => {
        if (child === proc) child = undefined;
        if (!stopped) {
          setTimeout(launch, 2000).unref();
        }
      });
    } catch (error) {
      log?.(`NSWorkspace bridge failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  launch();
  return {
    stop() {
      stopped = true;
      if (child) {
        try { child.kill('SIGTERM'); } catch {}
        child = undefined;
      }
    }
  };
}

export interface AppWatcherLoopOptions {
  paths: AppPaths;
  store: PluginStore;
  serverScriptPath?: string;
  findAppPids?: () => Promise<number[]>;
  isAppPidAlive?: (pid: number) => boolean;
  onAppStarted: () => Promise<void>;
  onAppExited: () => Promise<void>;
  onSilentDaemonEnabled?: () => Promise<void>;
  pollIdleMs?: number;
  pollActiveMs?: number;
  confirmExitMs?: number;
  maxTicks?: number;
  checkInitialRunning?: boolean;
  enableWorkspaceEvents?: boolean;
  log?: (message: string) => void;
}

export async function runAppWatcherLoop(options: AppWatcherLoopOptions): Promise<void> {
  const {
    paths,
    store,
    serverScriptPath,
    findAppPids = findAntigravityPids,
    isAppPidAlive = isPidAlive,
    onAppStarted,
    onAppExited,
    onSilentDaemonEnabled,
    pollIdleMs = 1500,
    pollActiveMs = 1000,
    confirmExitMs = 250,
    maxTicks = Number.POSITIVE_INFINITY,
    checkInitialRunning = true,
    enableWorkspaceEvents = process.platform === 'darwin' && !options.findAppPids,
    log
  } = options;

  const lockWaitDeadline = Date.now() + 2500;
  while (true) {
    const existingWatcher = store.readWatcherPid();
    if (!existingWatcher || existingWatcher === process.pid) break;
    if (Date.now() >= lockWaitDeadline) return;
    await delay(50);
  }
  store.writeWatcherPid(process.pid);

  let activePid: number | null = null;
  let launchingAt = 0;
  let stopping = false;
  const stopController = new AbortController();
  const sleep = (ms: number): Promise<void> =>
    delay(ms, undefined, { signal: stopController.signal }).catch(() => {});
  let actionQueue: Promise<void> = Promise.resolve();
  let ticks = 0;

  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    const next = actionQueue.then(fn, fn);
    actionQueue = next.then(() => {}, () => {});
    return next;
  };

  const triggerStart = (source: string, pid: number) => enqueue(async () => {
    if (stopping || store.loadSettings().silentDaemon) return;
    if (activePid !== null && (pid <= 0 || pid === activePid)) return;
    if (launchingAt > 0 && Date.now() - launchingAt < 4000) {
      if (pid > 0) activePid = pid;
      return;
    }
    launchingAt = Date.now();
    if (pid > 0) activePid = pid;
    const startedAt = Date.now();
    log?.(`Antigravity ${source} (pid=${pid || 'pending'}), starting core and proxy`);
    await onAppStarted().catch((err) => {
      log?.(`start failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    log?.(`start sequence finished in ${Date.now() - startedAt}ms`);
    if (activePid === null) {
      const pids = await findAppPids();
      if (pids.length > 0) activePid = pids[0] ?? null;
    }
  });

  const triggerExitCheck = (source: string) => enqueue(async () => {
    if (stopping) return;
    const pids = await findAppPids();
    if (pids.length > 0) {
      activePid = pids[0] ?? null;
      return;
    }
    await delay(confirmExitMs);
    const recheckPids = await findAppPids();
    if (recheckPids.length > 0) {
      activePid = recheckPids[0] ?? null;
      log?.(`Antigravity restarted with pid=${activePid}`);
      return;
    }
    if (store.countAliveInstances() > 0) return;
    if (activePid === null && launchingAt === 0) return;
    activePid = null;
    launchingAt = 0;
    if (!store.loadSettings().silentDaemon) {
      const stoppedAt = Date.now();
      log?.(`Antigravity exited (${source}), stopping core and proxy`);
      await onAppExited().catch((err) => {
        log?.(`stop failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      log?.(`stop sequence finished in ${Date.now() - stoppedAt}ms`);
    }
  });

  const onSignal = () => {
    stopping = true;
    stopController.abort();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  const bridge = enableWorkspaceEvents
    ? startWorkspaceEventBridge(ANTIGRAVITY_BUNDLE_ID, (event) => {
      if (event.type === 'willLaunch') {
        void triggerStart('willLaunch', event.pid);
      } else if (event.type === 'didLaunch') {
        if (event.pid > 0 && launchingAt > 0) {
          activePid = event.pid;
        } else {
          void triggerStart('didLaunch', event.pid);
        }
      } else if (event.type === 'didTerminate') {
        void triggerExitCheck('didTerminate');
      }
    }, log)
    : undefined;

  try {
    if (checkInitialRunning) {
      const initialPids = await findAppPids();
      if (initialPids.length > 0) {
        activePid = initialPids[0] ?? null;
      }
    }
    log?.(`ready pid=${process.pid} initialAppPid=${activePid ?? 'none'} workspaceEvents=${!!bridge}`);

    while (!stopping && ticks < maxTicks) {
      ticks += 1;
      if (serverScriptPath && !existsSync(serverScriptPath)) {
        log?.('server script removed, uninstalling watcher');
        await uninstallAppWatcher(paths).catch(() => {});
        return;
      }
      const settings = store.loadSettings();
      if (settings.silentDaemon) {
        log?.('silentDaemon enabled, handing off to LaunchAgent');
        if (onSilentDaemonEnabled) await onSilentDaemonEnabled().catch(() => {});
        return;
      }

      if (activePid === null) {
        const pids = await findAppPids();
        if (pids.length > 0) {
          await triggerStart('launched', pids[0] ?? 0);
          await sleep(pollActiveMs);
          continue;
        }
        if (launchingAt > 0 && Date.now() - launchingAt >= 4000) {
          await triggerExitCheck('launch timeout');
        }
        await sleep(pollIdleMs);
      } else {
        if (isAppPidAlive(activePid)) {
          await sleep(pollActiveMs);
          continue;
        }
        await triggerExitCheck('poll');
        await sleep(activePid === null ? pollIdleMs : pollActiveMs);
      }
    }
    await actionQueue;
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    bridge?.stop();
    store.clearWatcherPid(process.pid);
  }
}
