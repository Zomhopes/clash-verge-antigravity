import { afterEach, expect, it, vi } from 'vitest';
import { ClashtoolApi, startTelemetryPolling } from '../packages/ui/src/api.js';
import type { TelemetryPayload } from '../packages/shared/src/index.js';

afterEach(() => { vi.useRealTimers(); });

it('skips overlapping telemetry ticks, recovers from errors and ignores late responses on cleanup', async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<TelemetryPayload>();
  const last = Promise.withResolvers<TelemetryPayload>();
  const read = vi.fn<() => Promise<TelemetryPayload>>()
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(last.promise);
  const commit = vi.fn();
  const stop = startTelemetryPolling(read, commit);
  await vi.advanceTimersByTimeAsync(3000);
  expect(read).toHaveBeenCalledOnce();
  first.resolve({ lastLogId: 1 } as TelemetryPayload);
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(3);
  stop();
  last.resolve({ lastLogId: 2 } as TelemetryPayload);
  await vi.advanceTimersByTimeAsync(3000);
  expect(commit).toHaveBeenCalledExactlyOnceWith({ lastLogId: 1 });
  expect(vi.getTimerCount()).toBe(0);
});

it('passes explicit null ports through the UI settings patch', async () => {
  const callServerTool = vi.fn().mockResolvedValue({ structuredContent: {} });
  const api = new ClashtoolApi({ callServerTool } as ConstructorParameters<typeof ClashtoolApi>[0]);
  await api.updateSettings({ httpPort: null, socksPort: null });
  expect(callServerTool).toHaveBeenCalledWith({
    name: 'app_settings_update', arguments: { patch: { httpPort: null, socksPort: null } }
  });
});
